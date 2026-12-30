// #130 消息治理核心：写入/生命周期/main 队列/API 过滤/存量迁移/ack 的回归测试。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { appendMessageToState, deterministicMessageId, trimInboxCapacity, validateMessageWrite } from '../src/domain/messages'
import { ACCEPTANCE_FACT, RELEASE_APPROVAL_FACT, STATUS_STABLE_WINDOW_MS, filterUserPendingInbox, reconcileMessagesInState } from '../src/domain/message-lifecycle'
import type { Activity, InboxEvent, Store, WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = {
  templateId: 't-msg-core',
  name: 'message-core',
  version: '1',
  steps: [
    { id: 'spec', title: '需求' },
    { id: 'review', title: '验收', approvalBy: 'user' },
    { id: 'shipped', title: '完成' },
  ],
  edges: [{ from: 'spec', to: 'review' }, { from: 'review', to: 'shipped' }],
}

let root: string
let clock: number
let service: WorkbenchService
let projectId: string
let ticketId: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-msg-core-'))
  clock = 2_000_000
  service = new WorkbenchService(createStore(root), () => clock)
  await service.importWorkflow(flow)
  const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-msg-core' })
  projectId = p.id
  const t = await service.createTicket({ projectId, title: '消息治理票' })
  ticketId = t.id
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

async function seedReviewStatus(): Promise<void> {
  const store = (service as any).store as ReturnType<typeof createStore>
  await store.update((s) => {
    const ticket = s.tickets.find((item) => item.id === ticketId)!
    ticket.status = 'review'
    ticket.updatedAt = clock
  })
}

describe('#130 统一写入：确定性 id / upsert / reopen / 容量', () => {
  const action = { label: '去确认', target: { focus: 'confirm' } }
  const write = (state: { inbox?: InboxEvent[] }, detail = '确认一下', extra: Record<string, unknown> = {}) =>
    appendMessageToState(state, {
      messageType: 'user.confirm', factKey: 'ticket:t1:confirm:review', ticketId: 't1', nodeId: 'review',
      whatUserMustDo: '确认是否按此继续', action, detail, actor: 'main', ...extra,
    }, clock)

  it('同 fact 不发生双记录；相同写入幂等；内容更新 revision++/mergedCount++；重开同一 id 且 read=false', () => {
    const state: { inbox?: InboxEvent[] } = {}
    const first = write(state)
    expect(first.id).toBe(deterministicMessageId('t1', 'ticket:t1:confirm:review'))
    expect(first.recipient).toBe('user')
    expect(first.status).toBe('pending')
    expect(first.revision).toBe(1)
    const idem = write(state)
    expect(state.inbox).toHaveLength(1)
    expect(idem.revision).toBe(1)
    const updated = write(state, '更新后的确认内容')
    expect(state.inbox).toHaveLength(1)
    expect(updated.revision).toBe(2)
    expect(updated.mergedCount).toBe(2)
    // 用户已读后内容再更新 → 重新提醒（read=false）
    updated.read = true
    const again = write(state, '第三次内容')
    expect(again.read).toBe(false)
    // 已关闭：低 revision/新写入不重开；显式 reopen 才重置 pending/read 并沿用同一 id
    state.inbox![0]!.status = 'resolved'
    state.inbox![0]!.resolutionReason = 'user_replied'
    const stale = write(state, '不应重开')
    expect(stale.status).toBe('resolved')
    const reopened = write(state, '新一轮确认', { reopen: true })
    expect(reopened.id).toBe(first.id)
    expect(reopened.status).toBe('pending')
    expect(reopened.read).toBe(false)
    expect(state.inbox).toHaveLength(1)
  })

  it('未登记 messageType / user 缺 whatUserMustDo / 非法 action 被拒绝', () => {
    expect(validateMessageWrite({ messageType: 'user.unknown', factKey: 'f', ticketId: 't', detail: 'x' }).ok).toBe(false)
    const noMust = validateMessageWrite({ messageType: 'user.confirm', factKey: 'f', ticketId: 't', detail: 'x', action })
    expect(noMust.errors.some((e) => e.code === 'what_user_must_do_required')).toBe(true)
    const badAction = validateMessageWrite({ messageType: 'user.confirm', factKey: 'f', ticketId: 't', detail: 'x', whatUserMustDo: '确认', action: { label: '去审批', target: { focus: 'release-approval' } } })
    expect(badAction.errors.some((e) => e.code === 'invalid_action')).toBe(true)
    expect(validateMessageWrite({ messageType: 'user.confirm', factKey: 'f', ticketId: 't', detail: 'x', whatUserMustDo: '确认', action }).ok).toBe(true)
  })

  it('容量淘汰只删 log/已关闭/最旧，pending user/main（即使 read=true）永不淘汰', () => {
    const events: InboxEvent[] = []
    for (let i = 0; i < 600; i += 1) {
      events.push({
        id: `log-${i}`, type: 'env_ready', messageType: 'log.env_ready', factKey: `log:${i}`, recipient: 'log', status: 'resolved',
        actor: 'host', detail: 'log', createdAt: i, updatedAt: i, read: true, revision: 1,
      } as InboxEvent)
    }
    events.push(
      { id: 'u1', type: 'user_action_required', messageType: 'user.question', factKey: 'q1', recipient: 'user', status: 'pending', actor: 'host', detail: 'q', createdAt: 1, read: true, revision: 1 } as InboxEvent,
      { id: 'm1', type: 'user_action_required', messageType: 'main.result_missing', factKey: 'm1', recipient: 'main', status: 'pending', actor: 'host', detail: 'm', createdAt: 2, read: true, revision: 1 } as InboxEvent,
    )
    const trimmed = trimInboxCapacity(events, 500)
    expect(trimmed).toHaveLength(500)
    expect(trimmed.some((e) => e.id === 'u1')).toBe(true)
    expect(trimmed.some((e) => e.id === 'm1')).toBe(true)
    expect(trimmed.some((e) => e.id === 'log-0')).toBe(false)
  })
})

describe('#130 生命周期与 host 事实', () => {
  it('当前用户验收 gate → 生成 user.acceptance；验收通过后关闭；幂等不反复加 revision', async () => {
    await seedReviewStatus()
    const first = await service.reconcileMessages()
    expect(first.generated).toBeGreaterThan(0)
    const all = async () => service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    const acc = (await all()).find((e) => e.messageType === 'user.acceptance' && e.factKey === ACCEPTANCE_FACT(ticketId))
    expect(acc).toBeTruthy()
    expect(acc!.recipient).toBe('user')
    expect(acc!.status).toBe('pending')
    expect(acc!.whatUserMustDo).toBeTruthy()
    expect(acc!.action?.target.surface).toBe('ticket')
    // 幂等：再次 reconcile 不增加 revision
    await service.reconcileMessages()
    const again = (await all()).find((e) => e.id === acc!.id)
    expect(again!.revision).toBe(acc!.revision)
    // 用户验收通过（测试无 worktree/预览，按 main 代用户通过并显式覆盖预览/功能测试门禁）→ 状态关闭、移出用户 pending
    await service.moveTicket({
      ticketId, to: 'shipped', actor: 'main', verdict: 'pass',
      mainOverrideReason: '测试场景：用户验收通过，跳过预览与功能测试门禁以验证消息生命周期',
    })
    await service.reconcileMessages()
    const after = (await all()).find((e) => e.id === acc!.id)
    expect(after!.status).toBe('resolved')
    expect(await service.listInbox()).toEqual([])
  })

  it('默认用户列表只返回 user pending；main 队列可见；main 标读不能碰 user；用户渠道读不关闭', async () => {
    await seedReviewStatus()
    await service.reconcileMessages()
    const acc = (await service.listInbox()).find((e) => e.messageType === 'user.acceptance')!
    expect(acc).toBeTruthy()
    // notifyResultMissing 归 main.result_missing，不出现在用户列表
    const missing = await service.notifyResultMissing(ticketId, 'review', 'dev-agent', { round: 1, reason: 'missing_result' })
    expect(missing?.recipient).toBe('main')
    expect(missing?.messageType).toBe('main.result_missing')
    expect(await service.listMainQueue()).toHaveLength(1)
    const userDefault = await service.listInbox()
    expect(userDefault.every((e) => e.recipient === 'user' && e.status === 'pending')).toBe(true)
    expect(userDefault.some((e) => e.messageType === 'main.result_missing')).toBe(false)
    expect((await service.listInbox({ recipient: 'main', unreadOnly: false }))[0]?.messageType).toBe('main.result_missing')
    // alflow_mark_inbox_read：main 本地记账生效；传 user id 被拒绝、未读不变
    const marked = await service.markInboxRead([missing!.id, acc.id])
    expect(marked.marked).toBe(1)
    expect(marked.rejected).toBe(1)
    expect((await service.listInbox()).find((e) => e.id === acc.id)?.read).toBe(false)
    // main 仍可见（不按 read 隐藏）
    expect(await service.listMainQueue()).toHaveLength(1)
    // 用户渠道读：只改 read，不关闭事实
    const userRead = await service.markUserInboxRead([acc.id])
    expect(userRead.marked).toBe(1)
    const afterRead = (await service.listInbox({ unreadOnly: false })).find((e) => e.id === acc.id)!
    expect(afterRead.read).toBe(true)
    expect(afterRead.status).toBe('pending')
    expect(await service.listInbox()).toEqual([])
  })

  it('user.release_result：仅用户显式 ack 关闭（TTL 兜底），误用其它类型报错', async () => {
    const msg = await service.pushMessage({
      messageType: 'user.release_result', factKey: `ticket:${ticketId}:release-result:p1`, ticketId, detail: '发布结果已上线', title: '发布结果',
    })
    expect(msg.recipient).toBe('user')
    expect(msg.resolveCondition).toBe('release.acknowledged')
    const acked = await service.ackUserMessage(msg.id)
    expect(acked.changed).toBe(true)
    expect(acked.message.status).toBe('resolved')
    expect(acked.message.resolutionReason).toBe('user_acknowledged')
    // 重复 ack 幂等
    const repeat = await service.ackUserMessage(msg.id)
    expect(repeat.changed).toBe(false)
    await expect(service.ackUserMessage('nope')).rejects.toMatchObject({ code: 'message_not_found' })
    const question = await service.pushMessage({ messageType: 'user.question', factKey: `ticket:${ticketId}:question:q1`, ticketId, detail: '一个问题' })
    await expect(service.ackUserMessage(question.id)).rejects.toMatchObject({ code: 'message_not_ackable' })
  })

  it('纯函数 reconcile：TTL 只对 ack 型生效；问题类不会因时间过期', () => {
    const now = 1_000_000_000
    const base = {
      schemaVersion: 1, projects: [{ id: 'p1', name: 'P', archived: false, defaultWorkflowId: 'x', mainSessionId: 'm' }], tickets: [], activities: [], workflows: [], roles: [],
    } as unknown as Store
    base.inbox = [
      { id: 'ack', type: 'agent_message', messageType: 'user.release_result', factKey: 'ticket:t1:release-result:p', recipient: 'user', status: 'pending', actor: 'host', detail: 'r', createdAt: now - 31 * 86400_000, updatedAt: now - 31 * 86400_000, read: false, revision: 1, projectId: 'p1' } as InboxEvent,
      { id: 'q', type: 'user_action_required', messageType: 'user.question', factKey: 'legacy:q', recipient: 'user', status: 'pending', actor: 'host', detail: 'q', createdAt: now - 365 * 86400_000, updatedAt: now - 365 * 86400_000, read: false, revision: 1, projectId: 'p1' } as InboxEvent,
      { id: 'm', type: 'user_action_required', messageType: 'main.result_missing', factKey: 'legacy:m', recipient: 'main', status: 'pending', actor: 'host', detail: 'm', createdAt: now - 365 * 86400_000, updatedAt: now - 365 * 86400_000, read: false, revision: 1, projectId: 'p1' } as InboxEvent,
    ]
    const rec = reconcileMessagesInState(base, { now, generate: false })
    void rec
    expect(base.inbox!.find((e) => e.id === 'ack')!.status).toBe('expired')
    expect(base.inbox!.find((e) => e.id === 'q')!.status).toBe('pending')
    expect(base.inbox!.find((e) => e.id === 'm')!.status).toBe('pending')
  })
})

describe('#130 审查 F1：main 在用户 gate 上留言并入 host 权威事实', () => {
  const userAction = { label: '回复', target: { focus: 'reply' } }

  it('验收 gate：notifyUser(review) 不抛 invalid_action，并入 user.acceptance 同 fact，字段以 host 为准', async () => {
    await seedReviewStatus()
    await service.bindSession(ticketId, 'main-s', { hostAuthorized: true })
    await service.reconcileMessages()
    const before = (await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false }))
      .filter((e) => e.messageType === 'user.acceptance')
    expect(before).toHaveLength(1)
    // #141：验收标题带任务标题摘要，不再只有「#N 等待你验收」。
    expect(before[0]!.title).toContain('消息治理票')
    const hostRevision = before[0]!.revision
    const r = await service.notifyUser(ticketId, {
      title: '验收请重点看 §8',
      message: 'PRD 在 docs/09；有异议请回复。',
      kind: 'review',
      whatUserMustDo: '查看 PRD 并回复',
      action: userAction,
    }, 'main-s')
    expect(r.inbox.messageType).toBe('user.acceptance')
    expect(r.inbox.factKey).toBe(ACCEPTANCE_FACT(ticketId))
    expect(r.inbox.recipient).toBe('user')
    // 权威字段取 host 事实（不是 main 传入的 回复/reply）
    expect(r.inbox.action).toMatchObject({ kind: 'acceptance', label: '去验收', target: { surface: 'ticket', ticketId, focus: 'acceptance' } })
    expect(r.inbox.whatUserMustDo).toBe('查看 #1 的验收交付物后通过或打回')
    expect(r.inbox.resolveCondition).toBe('acceptance.decided')
    // main 文案合并进 detail
    expect(r.inbox.detail).toContain('验收请重点看 §8')
    expect(r.inbox.detail).toContain('PRD 在 docs/09')
    expect(r.inbox.detail).toContain('处于用户验收节点')
    expect(r.merged).toBe(true)
    expect(r.inbox.revision).toBe((hostRevision ?? 1) + 1)
    // 同 fact 仍然只有一条，没有另起 user.review
    const all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    expect(all.filter((e) => e.messageType === 'user.acceptance' && e.status === 'pending')).toHaveLength(1)
    expect(all.some((e) => e.messageType === 'user.review' || e.messageType === 'user.confirm')).toBe(false)
    // 相同留言重复调用幂等，不再增加 revision
    const again = await service.notifyUser(ticketId, {
      title: '验收请重点看 §8',
      message: 'PRD 在 docs/09；有异议请回复。',
      kind: 'review',
      whatUserMustDo: '查看 PRD 并回复',
      action: userAction,
    }, 'main-s')
    expect(again.deduped).toBe(true)
    expect(again.inbox.revision).toBe(r.inbox.revision)
    // 仍只占一条 user pending，activity 照常记录
    expect((await service.listInbox()).filter((e) => e.messageType === 'user.acceptance')).toHaveLength(1)
  })

  it('发布审批 gate：notifyUser(feedback) 并入 user.release_approval 同 fact，action 固定为去审批', async () => {
    const releaseFlow: WorkflowDef = {
      templateId: 't-msg-release-gate',
      name: 'release-gate',
      version: '1',
      kind: 'release',
      steps: [
        { id: 'spec', title: '需求' },
        { id: 'release-approval', title: '发布审批', approvalBy: 'user', approvalKind: 'release' },
        { id: 'shipped', title: '完成' },
      ],
      edges: [{ from: 'spec', to: 'release-approval' }, { from: 'release-approval', to: 'shipped' }],
    }
    await service.importWorkflow(releaseFlow)
    await service.setProjectWorkflows({ projectId, workflowIds: ['t-msg-core', 't-msg-release-gate'] })
    const rt = await service.createTicket({ projectId, title: '发布审批票', workflowId: 't-msg-release-gate' })
    await service.bindSession(rt.id, 'main-release', { hostAuthorized: true })
    const store = (service as any).store as ReturnType<typeof createStore>
    await store.update((s) => {
      const ticket = s.tickets.find((item) => item.id === rt.id)!
      ticket.status = 'release-approval'
      ticket.release = {
        plan: { id: 'plan-r1', commit: 'abcdef0123456789abcdef0123456789abcdef01', createdAt: clock, hash: 'plan-hash-r1', targets: [] },
      }
    })
    await service.reconcileMessages()
    const queued = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    expect(queued.filter((e) => e.messageType === 'user.release_approval' && e.status === 'pending')).toHaveLength(1)
    const r = await service.notifyUser(rt.id, {
      title: '请确认发布计划',
      message: '计划见任务详情，同意请审批。',
      kind: 'feedback',
      whatUserMustDo: '确认是否按计划发布',
      action: { label: '去确认', target: { focus: 'confirm' } },
    }, 'main-release')
    expect(r.inbox.messageType).toBe('user.release_approval')
    expect(r.inbox.factKey).toBe(RELEASE_APPROVAL_FACT(rt.id, 'plan-r1'))
    // #141：发布审批标题带任务标题 + 计划摘要，不再只有「#N 等待你审批发布」。
    expect(r.inbox.title).toContain('发布审批票')
    expect(r.inbox.title).toContain('plan-r1')
    expect(r.inbox.action).toMatchObject({ kind: 'release-approval', label: '去审批', target: { surface: 'ticket', ticketId: rt.id, focus: 'release-approval' } })
    expect(r.inbox.whatUserMustDo).toBe('确认发布计划（commit abcdef0）后批准或驳回')
    expect(r.inbox.detail).toContain('请确认发布计划')
    expect(r.inbox.detail).toContain('ReleasePlan plan-r1')
    const all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    expect(all.filter((e) => e.messageType === 'user.release_approval' && e.status === 'pending')).toHaveLength(1)
    expect(all.some((e) => e.messageType === 'user.confirm' && e.ticketId === rt.id)).toBe(false)
  })
})

describe('#130 审查 r2 F4/F5：gate 可操作性与合并 detail 上限', () => {
  const reviewAction = { label: '回复', target: { focus: 'reply' } }
  const reviewInput = (title: string, message: string, kind: 'review' | 'feedback' = 'review') => ({
    title,
    message,
    kind,
    whatUserMustDo: '查看并回复',
    action: kind === 'review' ? reviewAction : { label: '去确认', target: { focus: 'confirm' } },
  })

  async function setupPreviewTicket(): Promise<{ tid: string; sessionId: string; store: ReturnType<typeof createStore> }> {
    const previewFlow: WorkflowDef = {
      templateId: 't-msg-preview-gate',
      name: 'preview-gate',
      version: '1',
      steps: [
        { id: 'spec', title: '需求' },
        { id: 'review', title: '验收', approvalBy: 'user', requiresPreview: true },
        { id: 'shipped', title: '完成' },
      ],
      edges: [{ from: 'spec', to: 'review' }, { from: 'review', to: 'shipped' }],
    }
    await service.importWorkflow(previewFlow)
    await service.setProjectWorkflows({ projectId, workflowIds: ['t-msg-core', 't-msg-preview-gate'] })
    const ticket = await service.createTicket({ projectId, title: '预览验收票', workflowId: 't-msg-preview-gate' })
    const sessionId = `main-f4-${ticket.id.slice(0, 8)}`
    await service.bindSession(ticket.id, sessionId, { hostAuthorized: true })
    const store = (service as any).store as ReturnType<typeof createStore>
    await store.update((s) => {
      const current = s.tickets.find((item) => item.id === ticket.id)!
      current.status = 'review'
      current.updatedAt = clock
    })
    return { tid: ticket.id, sessionId, store }
  }

  async function setupReleaseApprovalTicket(): Promise<{ tid: string; sessionId: string; store: ReturnType<typeof createStore> }> {
    const releaseFlow: WorkflowDef = {
      templateId: 't-msg-release-gate-r2',
      name: 'release-gate-r2',
      version: '1',
      kind: 'release',
      steps: [
        { id: 'spec', title: '需求' },
        { id: 'release-approval', title: '发布审批', approvalBy: 'user', approvalKind: 'release' },
        { id: 'shipped', title: '完成' },
      ],
      edges: [{ from: 'spec', to: 'release-approval' }, { from: 'release-approval', to: 'shipped' }],
    }
    await service.importWorkflow(releaseFlow)
    await service.setProjectWorkflows({ projectId, workflowIds: ['t-msg-core', 't-msg-release-gate-r2'] })
    const ticket = await service.createTicket({ projectId, title: '发布审批票', workflowId: 't-msg-release-gate-r2' })
    const sessionId = `main-f4-release-${ticket.id.slice(0, 8)}`
    await service.bindSession(ticket.id, sessionId, { hostAuthorized: true })
    const store = (service as any).store as ReturnType<typeof createStore>
    await store.update((s) => {
      const current = s.tickets.find((item) => item.id === ticket.id)!
      current.status = 'release-approval'
      current.updatedAt = clock
    })
    return { tid: ticket.id, sessionId, store }
  }

  it('F4 验收 gate：requiresPreview 环境未 active 时不产生 user.acceptance；环境 active 后可通知，释放后旧待办按条件关闭且不再重开', async () => {
    const { tid, sessionId, store } = await setupPreviewTicket()
    await service.reconcileMessages()
    let all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    expect(all.filter((e) => e.ticketId === tid && e.messageType === 'user.acceptance')).toHaveLength(0)

    // 不可操作：不创建 user 待办，只留 main/log 痕迹并说明原因
    const blocked = await service.notifyUser(tid, reviewInput('验收请重点看 §8', 'PRD 在 docs/09。'), sessionId)
    expect(blocked.inbox.recipient).toBe('log')
    expect(blocked.inbox.messageType).toBe('log.progress')
    expect(blocked.inbox.factKey).toContain('gate-not-actionable')
    expect(blocked.note).toContain('验收环境未就绪')
    all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    expect(all.filter((e) => e.ticketId === tid && e.messageType === 'user.acceptance')).toHaveLength(0)
    expect(all.some((e) => e.ticketId === tid && e.recipient === 'user' && e.status === 'pending')).toBe(false)
    expect(await service.listInbox({ recipient: 'user', ticketId: tid, unreadOnly: false })).toEqual([])

    // 环境就绪 → 当前验收事实出现，main 留言并入同 fact
    await store.update((s) => {
      const current = s.tickets.find((item) => item.id === tid)!
      current.env = { status: 'active', requestedAt: clock, acquiredAt: clock } as never
    })
    await service.reconcileMessages()
    all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    expect(all.filter((e) => e.ticketId === tid && e.messageType === 'user.acceptance' && e.status === 'pending')).toHaveLength(1)
    const ok = await service.notifyUser(tid, reviewInput('环境已就绪请验收', '环境已 active，请验收。'), sessionId)
    expect(ok.inbox.messageType).toBe('user.acceptance')
    expect(ok.inbox.recipient).toBe('user')
    expect(ok.inbox.action?.label).toBe('去验收')

    // 环境释放（票仍停在验收 gate）：notify 内 reconcile 关闭旧 pending，不重开、不产生假待办
    await store.update((s) => {
      const current = s.tickets.find((item) => item.id === tid)!
      current.env = { status: 'released', requestedAt: clock, releasedAt: clock } as never
    })
    const released = await service.notifyUser(tid, reviewInput('环境释放后的留言', '环境已释放。'), sessionId)
    expect(released.inbox.recipient).toBe('log')
    expect(released.note).toContain('验收环境未就绪')
    all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    const acceptance = all.filter((e) => e.ticketId === tid && e.messageType === 'user.acceptance')
    expect(acceptance).toHaveLength(1)
    expect(acceptance[0]!.status).toBe('resolved')
    expect(acceptance[0]!.resolutionReason).toBe('acceptance_not_actionable')
    expect(all.some((e) => e.ticketId === tid && e.messageType === 'user.acceptance' && e.status === 'pending')).toBe(false)

    // 再次留言仍不得重开已关闭的假待办
    const again = await service.notifyUser(tid, reviewInput('再次留言', '仍不可操作。'), sessionId)
    expect(again.inbox.recipient).toBe('log')
    all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    expect(all.filter((e) => e.ticketId === tid && e.messageType === 'user.acceptance' && e.status === 'pending')).toHaveLength(0)
  })

  it('F4 验收 gate：requiresEnv 节点环境未 active 同样不产生 user.acceptance', async () => {
    await service.importWorkflow({
      templateId: 't-msg-env-gate',
      name: 'env-gate',
      version: '1',
      steps: [
        { id: 'spec', title: '需求' },
        { id: 'review', title: '验收', approvalBy: 'user', requiresEnv: true },
        { id: 'shipped', title: '完成' },
      ],
      edges: [{ from: 'spec', to: 'review' }, { from: 'review', to: 'shipped' }],
    } as WorkflowDef)
    await service.setProjectWorkflows({ projectId, workflowIds: ['t-msg-core', 't-msg-env-gate'] })
    const ticket = await service.createTicket({ projectId, title: '环境验收票', workflowId: 't-msg-env-gate' })
    const sessionId = `main-f4-env-${ticket.id.slice(0, 8)}`
    await service.bindSession(ticket.id, sessionId, { hostAuthorized: true })
    const store = (service as any).store as ReturnType<typeof createStore>
    await store.update((s) => {
      const current = s.tickets.find((item) => item.id === ticket.id)!
      current.status = 'review'
      current.updatedAt = clock
    })
    await service.reconcileMessages()
    const r = await service.notifyUser(ticket.id, reviewInput('环境未就绪', '请稍后再验收。'), sessionId)
    expect(r.inbox.recipient).toBe('log')
    expect(r.note).toContain('验收环境未就绪')
    const all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    expect(all.filter((e) => e.ticketId === ticket.id && e.messageType === 'user.acceptance')).toHaveLength(0)
  })

  it('F4 发布审批 gate：无 plan 不产生 user.release_approval；有 plan 时并入；已审批后旧待办关闭且不重开', async () => {
    const { tid, sessionId, store } = await setupReleaseApprovalTicket()
    await service.reconcileMessages()
    let all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    expect(all.filter((e) => e.ticketId === tid && e.messageType === 'user.release_approval')).toHaveLength(0)
    const blocked = await service.notifyUser(tid, reviewInput('请确认发布计划', '计划待确认。', 'feedback'), sessionId)
    expect(blocked.inbox.recipient).toBe('log')
    expect(blocked.note).toContain('没有待审批的 ReleasePlan')
    all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    expect(all.some((e) => e.ticketId === tid && e.recipient === 'user' && e.status === 'pending')).toBe(false)

    await store.update((s) => {
      const current = s.tickets.find((item) => item.id === tid)!
      current.release = {
        plan: { id: 'plan-r2', commit: 'abcdef0123456789abcdef0123456789abcdef01', createdAt: clock, hash: 'plan-hash-r2', targets: [] },
      }
    })
    await service.reconcileMessages()
    all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    expect(all.filter((e) => e.ticketId === tid && e.messageType === 'user.release_approval' && e.status === 'pending')).toHaveLength(1)
    const ok = await service.notifyUser(tid, reviewInput('请确认发布计划', '请审批当前计划。', 'feedback'), sessionId)
    expect(ok.inbox.messageType).toBe('user.release_approval')
    expect(ok.inbox.recipient).toBe('user')
    expect(ok.inbox.action?.label).toBe('去审批')

    // 当前 plan 已审批（reconcile 关闭待办）→ main 再留言不得让它重新 pending
    await store.update((s) => {
      const current = s.tickets.find((item) => item.id === tid)!
      current.release = {
        ...current.release,
        approval: { planId: 'plan-r2', planHash: 'plan-hash-r2', decision: 'approved', decidedBy: 'user', decidedAt: clock },
      }
    })
    const closed = await service.notifyUser(tid, reviewInput('审批后的留言', '计划已审批。', 'feedback'), sessionId)
    expect(closed.inbox.recipient).toBe('log')
    expect(closed.note).toContain('已审批')
    all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    const approvals = all.filter((e) => e.ticketId === tid && e.messageType === 'user.release_approval')
    expect(approvals).toHaveLength(1)
    expect(approvals[0]!.status).toBe('resolved')
    expect(approvals[0]!.resolutionReason).toBe('release_approval_closed')
    expect(all.filter((e) => e.ticketId === tid && e.messageType === 'user.release_approval' && e.status === 'pending')).toHaveLength(0)
  })

  it('F5 验收 gate：960/990/1000 字 message 都成功，detail ≤1000、host 权威字段不变、按码点确定性截断', async () => {
    await seedReviewStatus()
    await service.bindSession(ticketId, 'main-f5', { hostAuthorized: true })
    await service.reconcileMessages()
    const before = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    const hostDetail = before.find((e) => e.messageType === 'user.acceptance')!.detail
    const title = '验收请重点看 §8'
    for (const len of [960, 990, 1000]) {
      const message = `${'字'.repeat(len - 1)}${len % 10}`
      expect([...message].length).toBe(len)
      const r = await service.notifyUser(ticketId, {
        title, message, kind: 'review', whatUserMustDo: '查看并回复', action: reviewAction,
      }, 'main-f5')
      expect(r.inbox.recipient).toBe('user')
      expect(r.inbox.messageType).toBe('user.acceptance')
      expect([...r.inbox.detail].length).toBeLessThanOrEqual(1000)
      expect(r.inbox.whatUserMustDo).toBe('查看 #1 的验收交付物后通过或打回')
      expect(r.inbox.action).toMatchObject({ kind: 'acceptance', label: '去验收' })
      expect(r.inbox.detail.startsWith(hostDetail)).toBe(true)
      expect(r.inbox.detail).toContain(title)
      const head = `${hostDetail}\n\n${title}\n\n`
      const full = `${head}${message}`
      if ([...full].length <= 1000) {
        expect(r.inbox.detail).toBe(full)
      } else {
        expect([...r.inbox.detail].length).toBe(1000)
        expect(r.inbox.detail.endsWith('…')).toBe(true)
        const kept = [...r.inbox.detail].slice([...head].length, -1).join('')
        expect(kept.length).toBeGreaterThan(0)
        expect(message.startsWith(kept)).toBe(true)
      }
      expect(r.merged || r.deduped).toBe(true)
    }
    // 40 字 title + 1000 字 message：仍成功，host 文案与 title 完整保留
    const longTitle = '长'.repeat(40)
    const longMessage = '文'.repeat(1000)
    const r = await service.notifyUser(ticketId, {
      title: longTitle, message: longMessage, kind: 'review', whatUserMustDo: '查看并回复', action: reviewAction,
    }, 'main-f5')
    expect([...r.inbox.detail].length).toBe(1000)
    expect(r.inbox.detail.startsWith(`${hostDetail}\n\n${longTitle}\n\n`)).toBe(true)
    expect(r.inbox.detail.endsWith('…')).toBe(true)
    const all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    expect(all.filter((e) => e.ticketId === ticketId && e.messageType === 'user.acceptance' && e.status === 'pending')).toHaveLength(1)
  })

  it('F5 发布审批 gate：message=1000 字成功，detail 收敛且 host 文案/action 仍为权威值', async () => {
    const { tid, sessionId, store } = await setupReleaseApprovalTicket()
    await store.update((s) => {
      const current = s.tickets.find((item) => item.id === tid)!
      current.release = {
        plan: { id: 'plan-f5', commit: 'abcdef0123456789abcdef0123456789abcdef01', createdAt: clock, hash: 'plan-hash-f5', targets: [] },
      }
    })
    await service.reconcileMessages()
    const before = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    const hostDetail = before.find((e) => e.messageType === 'user.release_approval')!.detail
    const title = '请确认发布计划'
    const message = '文'.repeat(1000)
    const r = await service.notifyUser(tid, {
      title, message, kind: 'feedback', whatUserMustDo: '确认发布计划', action: { label: '去确认', target: { focus: 'confirm' } },
    }, sessionId)
    expect(r.inbox.messageType).toBe('user.release_approval')
    expect(r.inbox.recipient).toBe('user')
    expect(r.inbox.action).toMatchObject({ kind: 'release-approval', label: '去审批' })
    expect(r.inbox.whatUserMustDo).toBe('确认发布计划（commit abcdef0）后批准或驳回')
    expect([...r.inbox.detail].length).toBeLessThanOrEqual(1000)
    expect(r.inbox.detail.startsWith(hostDetail)).toBe(true)
    expect(r.inbox.detail).toContain(title)
    expect(r.inbox.detail.endsWith('…')).toBe(true)
  })
})

describe('#130 审查 N1/N6：用户收件箱作用域与 context-closed revision', () => {
  it('listInbox user 分支遵守 projectId / ticketId / messageType 过滤', async () => {
    const other = await service.createTicket({ projectId, title: '第二张票' })
    const push = (ticket: string, factKey: string, messageType: string) => service.pushMessage({
      messageType,
      factKey,
      ticketId: ticket,
      detail: `消息 ${factKey}`,
      ...(messageType === 'user.review'
        ? { whatUserMustDo: '查看交付物并回复', action: { label: '回复', target: { focus: 'reply' } } }
        : {}),
    })
    await push(ticketId, `ticket:${ticketId}:review:spec`, 'user.review')
    await push(other.id, `ticket:${other.id}:review:spec`, 'user.review')
    await push(ticketId, `ticket:${ticketId}:acceptance`, 'user.acceptance')
    const byTicket = await service.listInbox({ recipient: 'user', ticketId, unreadOnly: false })
    expect(byTicket).toHaveLength(2)
    expect(byTicket.every((e) => e.ticketId === ticketId)).toBe(true)
    const byType = await service.listInbox({ recipient: 'user', ticketId, messageType: 'user.acceptance', unreadOnly: false })
    expect(byType.map((e) => e.messageType)).toEqual(['user.acceptance'])
    const byProject = await service.listInbox({ recipient: 'user', projectId, unreadOnly: false })
    expect(byProject).toHaveLength(3)
    const byOtherProject = await service.listInbox({ recipient: 'user', projectId: 'nope', unreadOnly: false })
    expect(byOtherProject).toEqual([])
  })

  it('context-closed（终态票上的 main 留言）关闭时 revision++；重复调用幂等不再加 revision', async () => {
    await service.bindSession(ticketId, 'main-s', { hostAuthorized: true })
    const store = (service as any).store as ReturnType<typeof createStore>
    await store.update((s) => {
      const ticket = s.tickets.find((item) => item.id === ticketId)!
      ticket.status = 'done'
    })
    const input = {
      title: '已完成任务上的留言', message: '补一句说明', kind: 'review' as const,
      whatUserMustDo: '查看交付物并回复', action: { label: '回复', target: { focus: 'reply' } },
    }
    const first = await service.notifyUser(ticketId, input, 'main-s')
    expect(first.inbox.messageType).toBe('user.review')
    expect(first.inbox.recipient).toBe('user')
    expect(first.inbox.status).toBe('withdrawn')
    expect(first.inbox.resolutionReason).toBe('legacy_context_closed')
    expect(first.inbox.revision).toBe(2)
    expect(first.inbox.read).toBe(false)
    // 用户态默认列表看不到已关闭项
    expect(await service.listInbox()).toEqual([])
    // 重复调用：append 不再 reopen 已关闭项，状态/原因/revision 不变
    const second = await service.notifyUser(ticketId, input, 'main-s')
    expect(second.inbox.status).toBe('withdrawn')
    expect(second.inbox.revision).toBe(2)
    expect(second.deduped).toBe(true)
  })
})

describe('#130 审查 N2/N3：status.stable / env_template.updated / env_failed 重开', () => {
  it('main.status_conflict 在稳定窗口内保持 pending，窗口过后关闭（status.stable）', () => {
    const now = 10_000_000
    const state = {
      schemaVersion: 1, projects: [{ id: 'p1', archived: false }], tickets: [{ id: 't1', projectId: 'p1', status: 'dev', archived: false }],
      activities: [], workflows: [], roles: [],
    } as unknown as Store
    state.inbox = [{
      id: 'conflict', type: 'user_action_required', messageType: 'main.status_conflict',
      factKey: 'ticket:t1:status-conflict', ticketId: 't1', recipient: 'main', status: 'pending',
      actor: 'host', detail: '两台设备间来回覆盖', createdAt: now - 1000, updatedAt: now - 1000,
      read: false, revision: 1,
    } as InboxEvent]
    state.activities = [{
      id: 'a1', ticketId: 't1', type: 'transition', actor: 'main', from: 'dev', to: 'review', text: 'x', at: now - 1000,
    } as Activity]
    reconcileMessagesInState(state, { now, generate: false })
    expect(state.inbox![0]!.status).toBe('pending')
    reconcileMessagesInState(state, { now: now - 1000 + STATUS_STABLE_WINDOW_MS + 1, generate: false })
    expect(state.inbox![0]!.status).toBe('resolved')
    expect(state.inbox![0]!.resolutionReason).toBe('status.stable')
  })

  it('generate:false 只做条件复核，不因空 activeKeys 误关 user.acceptance', () => {
    const state = {
      schemaVersion: 1, projects: [{ id: 'p1', archived: false }], tickets: [{ id: 't1', projectId: 'p1', status: 'dev', archived: false }],
      activities: [], workflows: [], roles: [],
    } as unknown as Store
    state.inbox = [{
      id: 'acc', type: 'user_action_required', messageType: 'user.acceptance', factKey: 'ticket:t1:acceptance',
      ticketId: 't1', recipient: 'user', status: 'pending', actor: 'host', detail: '验收', createdAt: 1, updatedAt: 1,
      read: false, revision: 1, whatUserMustDo: '验收当前交付物或打回',
      action: { kind: 'acceptance', label: '去验收', target: { surface: 'ticket', ticketId: 't1', focus: 'acceptance' } },
    } as InboxEvent]
    reconcileMessagesInState(state, { now: 5_000_000, generate: false })
    expect(state.inbox![0]!.status).toBe('pending')
  })

  it('main.env_template_hint 在项目/任务模板更新后关闭（env_template.updated），节点流转不再误关', async () => {
    const store = (service as any).store as ReturnType<typeof createStore>
    await store.update((s) => {
      const ticket = s.tickets.find((item) => item.id === ticketId)!
      ticket.updatedAt = clock
    })
    const hint1 = await service.pushMessage({
      messageType: 'main.env_template_hint', factKey: `ticket:${ticketId}:env-template-hint-a`,
      ticketId, detail: '环境模板可能配置错误', title: '环境模板可能配置错误', actor: 'host', createdAt: clock,
    })
    clock += 1000
    await service.setProjectEnvTemplate(projectId, {})
    let current = (await service.listInbox({ recipient: 'main', scope: 'all', unreadOnly: false })).find((e) => e.id === hint1.id)!
    expect(current.status).toBe('resolved')
    expect(current.resolutionReason).toBe('env_template.updated')

    const hint2 = await service.pushMessage({
      messageType: 'main.env_template_hint', factKey: `ticket:${ticketId}:env-template-hint-b`,
      ticketId, detail: '环境模板可能配置错误', title: '环境模板可能配置错误', actor: 'host', createdAt: clock,
    })
    clock += 1000
    await service.setTicketEnvTemplate(ticketId, {})
    current = (await service.listInbox({ recipient: 'main', scope: 'all', unreadOnly: false })).find((e) => e.id === hint2.id)!
    expect(current.status).toBe('resolved')
    expect(current.resolutionReason).toBe('env_template.updated')

    // 审查 N9：无关 env 活动（申请环境 / 就绪 / 释放等）不得误关 hint；只有模板更新才关闭。
    const hint3 = await service.pushMessage({
      messageType: 'main.env_template_hint', factKey: `ticket:${ticketId}:env-template-hint-c`,
      ticketId, detail: '环境模板可能配置错误', title: '环境模板可能配置错误', actor: 'host', createdAt: clock,
    })
    clock += 1000
    await store.update((s) => {
      s.activities!.push({
        id: 'env-unrelated-activity', ticketId, type: 'env', actor: 'host', text: '申请测试环境（端口 3000）', at: clock,
      } as Activity)
    })
    await service.reconcileMessages()
    current = (await service.listInbox({ recipient: 'main', scope: 'all', unreadOnly: false })).find((e) => e.id === hint3.id)!
    expect(current.status).toBe('pending')
    clock += 1000
    await service.setProjectEnvTemplate(projectId, {})
    current = (await service.listInbox({ recipient: 'main', scope: 'all', unreadOnly: false })).find((e) => e.id === hint3.id)!
    expect(current.status).toBe('resolved')
    expect(current.resolutionReason).toBe('env_template.updated')
  })

  it('main.env_failed 失败→环境恢复关闭→再次失败：同一 fact 重开（pending、revision++、read=false）', async () => {
    const store = (service as any).store as ReturnType<typeof createStore>
    await store.update((s) => {
      const ticket = s.tickets.find((item) => item.id === ticketId)!
      ticket.env = { status: 'failed', requestedAt: clock, error: '首次失败' } as never
    })
    const failed = await service.pushMessage({
      messageType: 'main.env_failed', factKey: `ticket:${ticketId}:env-failed`, ticketId,
      detail: '首次失败', title: '环境开通失败', actor: 'host',
    })
    expect(failed.status).toBe('pending')
    // 环境恢复（released）→ reconcile 关闭（env.available）
    await store.update((s) => {
      const ticket = s.tickets.find((item) => item.id === ticketId)!
      ticket.env = { status: 'released', requestedAt: clock } as never
    })
    await service.reconcileMessages()
    const closed = (await service.listInbox({ recipient: 'main', scope: 'all', unreadOnly: false })).find((e) => e.id === failed.id)!
    expect(closed.status).toBe('resolved')
    expect(closed.resolutionReason).toBe('env.available')
    // 再次失败 → 统一写入重开同一记录
    clock += 1000
    await store.update((s) => {
      const ticket = s.tickets.find((item) => item.id === ticketId)!
      ticket.env = { status: 'failed', requestedAt: clock, error: '再次失败' } as never
      ;(service as any).reopenEnvFailed(s, ticketId, '再次开通失败：端口被占用')
    })
    const reopened = (await service.listInbox({ recipient: 'main', scope: 'all', unreadOnly: false })).find((e) => e.id === failed.id)!
    expect(reopened.messageType).toBe('main.env_failed')
    expect(reopened.status).toBe('pending')
    expect(reopened.read).toBe(false)
    expect(reopened.detail).toBe('再次开通失败：端口被占用')
    expect(reopened.revision).toBe((closed.revision ?? 1) + 1)
    expect(reopened.mergedCount).toBe(2)
    // main 队列能看到重开的提醒
    expect((await service.listMainQueue()).some((e) => e.id === failed.id)).toBe(true)
  })
})

describe('#130 AC-130-11 合成场景（端到端数据层）', () => {
  it('场景 A：旧数据迁移后用户态只剩当前有效 user 事实各一条，main 队列有旧运维项，日志关闭，第二次迁移无变更', async () => {
    const store = (service as any).store as ReturnType<typeof createStore>
    await store.update((s) => {
      const ticket = s.tickets.find((item) => item.id === ticketId)!
      ticket.status = 'review'
      ticket.waitReason = undefined
      ticket.openQuestions = [{ id: 'q-a', question: '选 A 还是 B？', nodeId: 'review', blocking: true }]
      ticket.env = { status: 'failed', requestedAt: clock, error: '环境开通失败' } as never
      ticket.release = {
        plan: { id: 'plan-a', commit: '0123456789abcdef0123456789abcdef01234567', createdAt: clock, hash: 'plan-hash-a', targets: [] },
      }
      s.inbox = [
        ...(s.inbox ?? []),
        // 旧数据：env_ready / disk_usage / env_failed / main_changed / 已读旧留言 / 旧问题 / 旧验收提醒 / 未知类型
        { id: 'a-env-ready', type: 'env_ready', ticketId, projectId, actor: 'host', detail: '环境就绪', createdAt: clock, read: false } as InboxEvent,
        { id: 'a-disk', type: 'disk_usage', projectId, actor: 'host', detail: 'worktree 超阈值', createdAt: clock, read: false } as InboxEvent,
        { id: 'a-env-failed', type: 'env_failed', ticketId, projectId, actor: 'host', detail: '环境开通失败', createdAt: clock, read: false } as InboxEvent,
        { id: 'a-main-changed', type: 'main_changed', projectId, actor: 'host', detail: 'main 已变更', createdAt: clock, read: false } as unknown as InboxEvent,
        { id: 'a-review-read', type: 'agent_message', kind: 'review', actor: 'main', ticketId, projectId, title: '旧留言', detail: '旧内容', createdAt: clock - 10, read: true } as InboxEvent,
        { id: 'a-question', type: 'user_action_required', ticketId, projectId, actor: 'host', detail: '等待用户决策：选 A 还是 B？', createdAt: clock, read: true } as InboxEvent,
        { id: 'a-acceptance', type: 'user_action_required', ticketId, projectId, actor: 'host', detail: '任务等待用户验收', reason: 'user_acceptance', createdAt: clock, read: false } as InboxEvent,
        { id: 'a-weird', type: 'weird_type' as InboxEvent['type'], ticketId, projectId, actor: 'host', detail: '未知', createdAt: clock, read: false } as InboxEvent,
      ]
    })
    const r1 = await service.migrateInbox({ now: clock + 1, unknownEffects: [{ effectId: 'eff-a', ticketId, summary: '执行了外部部署命令' }] })
    expect(r1.report.totalLegacy).toBe(8)
    expect(r1.report.keptUser).toBeGreaterThanOrEqual(1)
    expect(r1.report.movedToMain).toBeGreaterThanOrEqual(2)
    expect(r1.report.movedToLog).toBeGreaterThanOrEqual(3)

    // 用户态 API（listInbox 默认筛选 + state API 同一个 filterUserPendingInbox）只含当前有效 user 事实且各一条。
    const userDefault = await service.listInbox({ unreadOnly: false })
    expect(userDefault.map((e) => e.messageType).sort()).toEqual([
      'user.acceptance', 'user.effect_confirm', 'user.question', 'user.release_approval',
    ])
    for (const type of ['user.acceptance', 'user.effect_confirm', 'user.question', 'user.release_approval']) {
      expect(userDefault.filter((e) => e.messageType === type)).toHaveLength(1)
    }
    expect(userDefault.every((e) => e.recipient === 'user' && e.status === 'pending'
      && !!e.whatUserMustDo && !!e.action && !!e.factKey && !!e.resolveCondition)).toBe(true)
    const snapshot = await store.snapshot()
    expect(filterUserPendingInbox(snapshot.state.inbox).map((e) => e.id).sort()).toEqual(userDefault.map((e) => e.id).sort())

    // main 队列有旧运维项（disk_usage / env_failed），且不混入用户待办。
    const mainQueue = await service.listMainQueue()
    expect(mainQueue.some((e) => e.messageType === 'main.disk_usage')).toBe(true)
    expect(mainQueue.some((e) => e.messageType === 'main.env_failed')).toBe(true)
    expect(userDefault.some((e) => e.recipient !== 'user')).toBe(false)
    // log 留痕已关闭（不进用户/main 队列）。
    const all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    for (const id of ['a-env-ready', 'a-main-changed', 'a-weird']) {
      const record = all.find((e) => e.id === id)!
      expect(record.recipient).toBe('log')
      expect(record.status).toBe('resolved')
    }
    // 旧问题与当前 openQuestion 收敛为一条；旧问题 read 保留。
    expect(all.find((e) => e.id === 'a-question')!.read).toBe(true)
    expect(all.find((e) => e.messageType === 'log.unknown_legacy')!.status).toBe('resolved')
    // 数据流口径一致：迁移后所有记录都已是 canonical（无 messageType / recipient 缺失），旧 worker 不会收到 main/log。
    expect(all.every((e) => !!e.messageType && !!e.recipient)).toBe(true)

    // 第二次迁移无变更（幂等）。
    const before = all.map((e) => `${e.id}:${e.revision ?? 1}:${e.status ?? ''}`).sort()
    const r2 = await service.migrateInbox({ now: clock + 100 })
    expect(r2.report.totalLegacy).toBe(0)
    const after = (await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false }))
      .map((e) => `${e.id}:${e.revision ?? 1}:${e.status ?? ''}`).sort()
    expect(after).toEqual(before)
  })

  it('场景 C：进入用户 gate → user.acceptance 一条 → main review 合并同 fact → 用户通过关闭移出待办 → 历史可查 → 重开同 fact 重新 pending', async () => {
    await service.bindSession(ticketId, 'main-s', { hostAuthorized: true })
    await seedReviewStatus()
    await service.reconcileMessages()
    let all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    let acceptance = all.filter((e) => e.messageType === 'user.acceptance')
    expect(acceptance).toHaveLength(1)
    const acceptanceId = acceptance[0]!.id

    const merged = await service.notifyUser(ticketId, {
      title: '请验收交付物', message: '交付物在 docs/09', kind: 'review',
      whatUserMustDo: '查看交付物并回复', action: { label: '回复', target: { focus: 'reply' } },
    }, 'main-s')
    expect(merged.inbox.id).toBe(acceptanceId)
    expect(merged.inbox.messageType).toBe('user.acceptance')
    expect(merged.inbox.detail).toContain('交付物在 docs/09')
    all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    acceptance = all.filter((e) => e.messageType === 'user.acceptance')
    expect(acceptance).toHaveLength(1)

    // 用户通过（main 代行验收并覆盖预览/功能测试门禁，仅验证消息生命周期）
    await service.moveTicket({
      ticketId, to: 'shipped', actor: 'main', verdict: 'pass',
      mainOverrideReason: '场景 C：验证用户验收通过后消息按条件关闭',
    })
    await service.reconcileMessages()
    all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    const closed = all.find((e) => e.id === acceptanceId)!
    expect(closed.status).toBe('resolved')
    expect(closed.resolutionReason).toBe('acceptance_not_actionable')
    // 默认用户列表（= user pending）已移出，历史仍可查
    expect(await service.listInbox()).toEqual([])
    expect(all.some((e) => e.id === acceptanceId)).toBe(true)

    // 重开（新的 gate 周期）：同 fact/id 重新 pending、read=false、revision++
    const store = (service as any).store as ReturnType<typeof createStore>
    const beforeRevision = closed.revision
    await store.update((s) => {
      const ticket = s.tickets.find((item) => item.id === ticketId)!
      ticket.status = 'review'
    })
    await service.reconcileMessages()
    const reopened = (await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })).find((e) => e.id === acceptanceId)!
    expect(reopened.messageType).toBe('user.acceptance')
    expect(reopened.status).toBe('pending')
    expect(reopened.read).toBe(false)
    expect(reopened.revision).toBe((beforeRevision ?? 1) + 1)
    expect((await service.listInbox()).filter((e) => e.messageType === 'user.acceptance')).toHaveLength(1)
  })
})

describe('#130 存量迁移', () => {
  it('保守分类 8 类旧记录、同 fact 收敛一条、旧 read 保留、幂等并输出报告', async () => {
    // 当前有一个未回答 openQuestion（askUser 已生成 canonical user.question）
    await service.askUser(ticketId, '要不要做 X？', 'main')
    const store = (service as any).store as ReturnType<typeof createStore>
    const now = clock
    await store.update((s) => {
      s.inbox = [
        ...(s.inbox ?? []),
        { id: 'legacy-q', type: 'user_action_required', ticketId, projectId, actor: 'host', detail: '等待用户决策：旧的同一问题', createdAt: now, read: true } as InboxEvent,
        { id: 'legacy-env', type: 'env_ready', ticketId, projectId, actor: 'host', detail: '环境就绪', createdAt: now, read: false } as InboxEvent,
        { id: 'legacy-disk', type: 'disk_usage', projectId, actor: 'host', detail: 'worktree 超阈值', createdAt: now, read: false } as InboxEvent,
        { id: 'legacy-old-review', type: 'agent_message', kind: 'review', actor: 'main', title: '旧留言', detail: '旧内容', ticketId, projectId, createdAt: now - 10, read: true } as InboxEvent,
        { id: 'legacy-review', type: 'agent_message', kind: 'review', actor: 'main', title: '最新留言', detail: '请看交付物', ticketId, projectId, createdAt: now + 10, read: false } as InboxEvent,
        { id: 'legacy-resume', type: 'user_action_required', ticketId, projectId, actor: 'host', detail: '节点「开发」的自动续跑已停止：原因', createdAt: now, read: false } as InboxEvent,
        { id: 'legacy-weird', type: 'not_a_real_type', ticketId, projectId, actor: 'host', detail: '未知', createdAt: now, read: false } as unknown as InboxEvent,
      ]
    })
    const r1 = await service.migrateInbox({ now: now + 100 })
    expect(r1.report.totalLegacy).toBeGreaterThanOrEqual(7)
    expect(r1.report.keptUser).toBeGreaterThanOrEqual(1)
    expect(r1.report.movedToMain).toBeGreaterThanOrEqual(2)
    expect(r1.report.movedToLog).toBeGreaterThanOrEqual(2)
    const all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    const byId = new Map(all.map((e) => [e.id, e]))
    // 旧环境就绪 → log 已关闭；未知类型 → log.unknown_legacy；磁盘 → main pending；续跑阻断 → main pending
    for (const id of ['legacy-env', 'legacy-weird']) {
      expect(byId.get(id)!.status).not.toBe('pending')
      expect(byId.get(id)!.recipient).toBe('log')
    }
    for (const id of ['legacy-disk', 'legacy-resume']) {
      expect(byId.get(id)!.status).toBe('pending')
      expect(byId.get(id)!.recipient).toBe('main')
    }
    expect(byId.get('legacy-env')!.messageType).toBe('log.env_ready')
    expect(byId.get('legacy-disk')!.messageType).toBe('main.disk_usage')
    expect(byId.get('legacy-resume')!.messageType).toBe('main.resume_blocked')
    expect(byId.get('legacy-env')!.legacyMigratedAt).toBeTruthy()
    // 旧 review：被后续留言取代 → withdrawn；最新未读 review → 保留 pending user.review（带字段）
    expect(byId.get('legacy-old-review')!.status).toBe('withdrawn')
    expect(byId.get('legacy-old-review')!.read).toBe(true)
    const latest = byId.get('legacy-review')!
    expect(latest.recipient).toBe('user')
    expect(latest.messageType).toBe('user.review')
    expect(latest.status).toBe('pending')
    expect(latest.whatUserMustDo).toBeTruthy()
    expect(latest.action).toBeTruthy()
    // 同一 openQuestion fact 只保留一条 user pending（askUser 的 canonical 记录），旧记录保留为历史
    const questionPending = all.filter((e) => e.messageType === 'user.question' && e.status === 'pending')
    expect(questionPending).toHaveLength(1)
    expect(byId.get('legacy-q')!.read).toBe(true)
    // 用户态默认列表只含 user pending
    const userList = await service.listInbox({ unreadOnly: false })
    expect(userList.every((e) => e.recipient === 'user' && e.status === 'pending')).toBe(true)
    expect(userList.some((e) => e.id === 'legacy-env')).toBe(false)
    // 第二次迁移幂等：无旧记录、无新增
    const before = all.map((e) => `${e.id}:${e.revision}:${e.status}`).sort()
    const r2 = await service.migrateInbox({ now: now + 200 })
    expect(r2.backfilled).toBe(0)
    expect(r2.report.totalLegacy).toBe(0)
    const after = (await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })).map((e) => `${e.id}:${e.revision}:${e.status}`).sort()
    expect(after).toEqual(before)
  })
})
