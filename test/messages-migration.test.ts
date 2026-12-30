// #130 存量迁移：legacy-8-types fixtures、producer 分类、当前事实补齐、read 保留、报告与幂等。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { ACCEPTANCE_FACT, QUESTION_FACT, RELEASE_APPROVAL_FACT, RELEASE_RESULT_FACT } from '../src/domain/message-lifecycle'
import type { InboxEvent, WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = {
  templateId: 't-msg-migrate',
  name: 'message-migration',
  version: '1',
  steps: [
    { id: 'spec', title: '需求' },
    { id: 'acceptance', title: '验收', approvalBy: 'user' },
    { id: 'ship', title: '发布' },
    { id: 'finished', title: '完成' },
  ],
  edges: [
    { from: 'spec', to: 'acceptance' },
    { from: 'acceptance', to: 'ship' },
    { from: 'ship', to: 'finished' },
  ],
}

let root: string
let clock: number
let service: WorkbenchService
let projectId: string
let ticketId: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-msg-migrate-'))
  clock = 3_000_000
  service = new WorkbenchService(createStore(root), () => clock)
  await service.importWorkflow(flow)
  const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-msg-migrate' })
  projectId = p.id
  const t = await service.createTicket({ projectId, title: '迁移票' })
  ticketId = t.id
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

const storeOf = () => (service as any).store as ReturnType<typeof createStore>
const legacy = (over: Partial<InboxEvent> & { id: string; type: InboxEvent['type'] }): InboxEvent => ({
  actor: 'host', detail: '', createdAt: clock, read: false, ...over,
}) as InboxEvent

describe('#130 存量迁移 fixtures', () => {
  it('8 类 legacy 与主要 producer 按附录 B 保守分类：用户待办只保留真实问题/当前留言', async () => {
    const store = storeOf()
    await store.update((s) => {
      const ticket = s.tickets.find((t) => t.id === ticketId)!
      ticket.openQuestions = [{ id: 'q-legacy', question: '要不要做 X？', blocking: true, nodeId: 'spec' }]
      ticket.env = { status: 'failed', requestedAt: clock, error: '开通失败' }
      s.inbox = [
        legacy({ id: 'legacy-q', type: 'user_action_required', ticketId, projectId, detail: '等待用户决策：要不要做 X？', read: true }),
        legacy({ id: 'legacy-env', type: 'env_ready', ticketId, projectId, detail: '环境就绪' }),
        legacy({ id: 'legacy-env-failed', type: 'env_failed', ticketId, projectId, detail: '环境开通失败' }),
        legacy({ id: 'legacy-disk', type: 'disk_usage', projectId, detail: 'worktree 超阈值' }),
        legacy({ id: 'legacy-main-changed', type: 'main_changed' as never, projectId, detail: 'main 已变更' }),
        legacy({ id: 'legacy-stuck', type: 'task_stuck', ticketId, projectId, detail: '很久没动' }),
        legacy({ id: 'legacy-stuck-degraded', type: 'task_stuck', degradedFrom: 'main_changed', ticketId, projectId, detail: '退化事件' }),
        legacy({ id: 'legacy-unknown', type: 'weird_legacy_type' as InboxEvent['type'], ticketId, projectId, detail: '未知类型' }),
        legacy({ id: 'legacy-review-old', type: 'agent_message', kind: 'review', actor: 'main', ticketId, projectId, title: '旧留言', detail: '旧内容', createdAt: clock - 10, read: true }),
        legacy({ id: 'legacy-review', type: 'agent_message', kind: 'review', actor: 'main', ticketId, projectId, title: '最新留言', detail: '请看交付物', createdAt: clock + 10 }),
        legacy({ id: 'legacy-info', type: 'agent_message', kind: 'info', actor: 'host', ticketId, projectId, title: '进展', detail: '里程碑：模块完成' }),
        legacy({ id: 'legacy-resume', type: 'user_action_required', ticketId, projectId, detail: '节点「开发」的自动续跑已停止：原因' }),
        legacy({ id: 'legacy-env-contention', type: 'user_action_required', ticketId, projectId, detail: '测试环境：被别的票占用' }),
        legacy({ id: 'legacy-flap', type: 'user_action_required', ticketId, projectId, detail: '两台设备间来回覆盖', dedupeKey: 'status_flap:ticket:1' }),
        legacy({ id: 'legacy-result-missing', type: 'user_action_required', ticketId, projectId, detail: '子代理结束但没有可解析的 ALFLOW_RESULT', reason: 'missing_result' }),
      ]
    })
    const r1 = await service.migrateInbox({ now: clock + 1 })
    expect(r1.report.totalLegacy).toBe(15)
    expect(r1.report.movedToMain).toBeGreaterThanOrEqual(6)
    expect(r1.report.movedToLog).toBeGreaterThanOrEqual(6)
    expect(r1.report.keptUser).toBeGreaterThanOrEqual(1)
    expect(r1.report.unknown).toBeGreaterThanOrEqual(2)

    const all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    const byId = new Map(all.map((e) => [e.id, e]))

    // 真实问题：与当前 openQuestion 生成的事实收敛为恰好一条 pending。
    const pendingQuestions = all.filter((e) => e.messageType === 'user.question' && e.status === 'pending')
    expect(pendingQuestions).toHaveLength(1)
    expect(pendingQuestions[0]!.factKey).toBe(QUESTION_FACT(ticketId, 'q-legacy'))
    expect(byId.get('legacy-q')!.factKey).toBe(QUESTION_FACT(ticketId, 'q-legacy'))
    expect(byId.get('legacy-q')!.read).toBe(true) // 历史 read 不丢
    // #141：存量迁移的 user.question 也按真实问题文本补齐 title / whatUserMustDo，不留空占位。
    expect(byId.get('legacy-q')!.title).toContain('要不要做 X')
    expect(byId.get('legacy-q')!.whatUserMustDo).toBe('回复：要不要做 X？')

    // 运维/系统类 → 非用户。
    expect(byId.get('legacy-env')!.messageType).toBe('log.env_ready')
    expect(byId.get('legacy-env')!.status).toBe('resolved')
    expect(byId.get('legacy-env-failed')!.messageType).toBe('main.env_failed')
    expect(byId.get('legacy-env-failed')!.recipient).toBe('main')
    expect(byId.get('legacy-env-failed')!.status).toBe('pending')
    expect(byId.get('legacy-disk')!.messageType).toBe('main.disk_usage')
    expect(byId.get('legacy-disk')!.recipient).toBe('main')
    expect(byId.get('legacy-disk')!.status).toBe('pending')
    expect(byId.get('legacy-main-changed')!.messageType).toBe('log.unknown_legacy')
    expect(byId.get('legacy-main-changed')!.status).toBe('resolved')
    expect(byId.get('legacy-stuck')!.messageType).toBe('log.unknown_legacy')
    expect(byId.get('legacy-stuck')!.recipient).toBe('log')
    expect(byId.get('legacy-stuck-degraded')!.degradedFrom).toBe('main_changed')
    expect(byId.get('legacy-stuck-degraded')!.recipient).toBe('log')
    expect(byId.get('legacy-unknown')!.messageType).toBe('log.unknown_legacy')
    // store 读取清洗把未知类型退化为 task_stuck（#103），原始类型保留在 degradedFrom。
    expect(byId.get('legacy-unknown')!.degradedFrom).toBe('weird_legacy_type')
    expect(byId.get('legacy-unknown')!.recipient).toBe('log')
    expect(byId.get('legacy-resume')!.messageType).toBe('main.resume_blocked')
    expect(byId.get('legacy-resume')!.recipient).toBe('main')
    expect(byId.get('legacy-resume')!.status).toBe('pending')
    expect(byId.get('legacy-env-contention')!.messageType).toBe('main.env_contention')
    expect(byId.get('legacy-env-contention')!.recipient).toBe('main')
    expect(byId.get('legacy-flap')!.messageType).toBe('main.status_conflict')
    expect(byId.get('legacy-flap')!.recipient).toBe('main')
    expect(byId.get('legacy-result-missing')!.messageType).toBe('main.result_missing')
    expect(byId.get('legacy-result-missing')!.recipient).toBe('main')

    // agent_message：info → log.progress；旧 review 被后续未读取代 → withdrawn 且保留 read；
    // 最新未读 review → user.review pending，补齐 whatUserMustDo / action / resolveCondition。
    expect(byId.get('legacy-info')!.messageType).toBe('log.progress')
    expect(byId.get('legacy-info')!.status).toBe('resolved')
    expect(byId.get('legacy-review-old')!.status).toBe('withdrawn')
    expect(byId.get('legacy-review-old')!.read).toBe(true)
    const latest = byId.get('legacy-review')!
    expect(latest.messageType).toBe('user.review')
    expect(latest.recipient).toBe('user')
    expect(latest.status).toBe('pending')
    expect(latest.whatUserMustDo).toBeTruthy()
    expect(latest.action?.target.surface).toBe('ticket')
    expect(latest.resolveCondition).toBe('user.replied')
    expect(latest.legacyMigratedAt).toBeTruthy()
    expect(latest.migratedFrom).toBe('agent_message')

    // 用户态默认列表只含 user pending；所有 user pending 都有必填字段。
    const userList = await service.listInbox({ unreadOnly: false, scope: 'all' })
    expect(userList.every((e) => e.recipient === 'user' && e.status === 'pending')).toBe(true)
    expect(userList.every((e) => !!e.whatUserMustDo && !!e.action && !!e.factKey && !!e.resolveCondition)).toBe(true)
    expect(userList.some((e) => e.id === 'legacy-env' || e.id === 'legacy-disk' || e.id === 'legacy-info')).toBe(false)

    // 报告持久化在 store，可审计。
    const snapshot = await store.snapshot()
    expect(snapshot.state.inboxMigrationVersion).toBe(1)
    expect(snapshot.state.inboxMigrationReport?.totalLegacy).toBe(15)
    expect(snapshot.state.inboxMigrationReport?.at).toBe(clock + 1)

    // 幂等：第二次 migration 0 变更，不新增/不重写 revision。
    const before = all.map((e) => `${e.id}:${e.revision ?? 1}:${e.status ?? ''}`).sort()
    const r2 = await service.migrateInbox({ now: clock + 100 })
    expect(r2.report.totalLegacy).toBe(0)
    const after = (await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false }))
      .map((e) => `${e.id}:${e.revision ?? 1}:${e.status ?? ''}`).sort()
    expect(after).toEqual(before)
  })

  it('当前事实补齐：用户 gate / ReleasePlan / 正式发布结果 / unknown effect 各生成一条；重复执行不加 revision', async () => {
    const store = storeOf()
    await store.update((s) => {
      const ticket = s.tickets.find((t) => t.id === ticketId)!
      ticket.status = 'acceptance'
      ticket.release = {
        plan: { id: 'plan-1', commit: '0123456789abcdef0123456789abcdef01234567', createdAt: clock, hash: 'plan-hash-1', targets: [] },
        approval: { planId: 'plan-1', planHash: 'plan-hash-1', decision: 'approved', decidedBy: 'user', decidedAt: clock - 1 },
      }
    })
    const r1 = await service.migrateInbox({
      now: clock + 1,
      unknownEffects: [{ effectId: 'eff-1', ticketId, summary: '执行了外部部署命令' }],
    })
    const all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    const acceptance = all.find((e) => e.messageType === 'user.acceptance')
    expect(acceptance).toBeTruthy()
    expect(acceptance!.factKey).toBe(ACCEPTANCE_FACT(ticketId))
    expect(acceptance!.status).toBe('pending')
    expect(acceptance!.recipient).toBe('user')
    expect(r1.report.generatedUserFacts).toBeGreaterThanOrEqual(2)

    const effect = all.find((e) => e.messageType === 'user.effect_confirm' && e.factKey === 'effect:eff-1')
    expect(effect).toBeTruthy()
    expect((effect!.action!.target as { focus?: string }).focus).toBe('effect-confirm')
    expect(effect!.whatUserMustDo).toBeTruthy()

    // 正式发布结果：只由正式发布结果事实生成（live）。
    await store.update((s) => {
      const t = s.tickets.find((x) => x.id === ticketId)!
      t.status = 'ship'
      t.release!.execution = { planId: 'plan-1', planHash: 'plan-hash-1', status: 'live', startedAt: clock, completedAt: clock, targets: [] }
    })
    await service.reconcileMessages({ now: clock + 2, unknownEffects: [] })
    const after = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    const result = after.find((e) => e.messageType === 'user.release_result')
    expect(result).toBeTruthy()
    expect(result!.factKey).toBe(RELEASE_RESULT_FACT(ticketId, 'plan-1'))
    expect(result!.recipient).toBe('user')
    expect(result!.status).toBe('pending')
    expect(result!.action?.label).toBe('查看发布记录')
    expect((result!.action!.target as { focus?: string }).focus).toBe('release-record')
    // effect 事实消失 → user.effect_confirm 关闭；release_result 不因节点变化被关闭。
    expect(after.find((e) => e.id === effect!.id)!.status).toBe('resolved')
    const acceptanceClosed = after.find((e) => e.id === acceptance!.id)!
    expect(acceptanceClosed.status).toBe('resolved')

    // 重复 reconcile 不产生第二条 / 不增加 revision。
    const before = after.map((e) => `${e.id}:${e.revision ?? 1}`).sort()
    await service.reconcileMessages({ now: clock + 3 })
    const again = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    expect(again.map((e) => `${e.id}:${e.revision ?? 1}`).sort()).toEqual(before)
  })

  it('当前 ReleasePlan 待用户审批 → user.release_approval（同一 plan 一条，批准后关闭）', async () => {
    const store = storeOf()
    await store.update((s) => {
      const t = s.tickets.find((x) => x.id === ticketId)!
      t.status = 'ship'
      t.release = {
        plan: { id: 'plan-2', commit: 'abcdef0123456789abcdef0123456789abcdef01', createdAt: clock, hash: 'plan-hash-2', targets: [] },
      }
    })
    await service.migrateInbox({ now: clock + 1 })
    let all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    const approval = all.filter((e) => e.messageType === 'user.release_approval' && e.status === 'pending')
    expect(approval).toHaveLength(1)
    expect(approval[0]!.factKey).toBe(RELEASE_APPROVAL_FACT(ticketId, 'plan-2'))
    expect(approval[0]!.action?.label).toBe('去审批')
    await service.reconcileMessages({ now: clock + 2 })
    all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    expect(all.filter((e) => e.messageType === 'user.release_approval' && e.status === 'pending')).toHaveLength(1)
    // 当前 plan 已批准 → 条件关闭。
    await store.update((s) => {
      const t = s.tickets.find((x) => x.id === ticketId)!
      t.release!.approval = { planId: 'plan-2', planHash: 'plan-hash-2', decision: 'approved', decidedBy: 'user', decidedAt: clock + 3 }
    })
    await service.reconcileMessages({ now: clock + 4 })
    all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    expect(all.find((e) => e.id === approval[0]!.id)!.status).toBe('resolved')
  })

  it('归档项目 / 终态票的旧记录被关闭，不成为用户待办（read 不被用来代替关闭）', async () => {
    const store = storeOf()
    await store.update((s) => {
      const t = s.tickets.find((x) => x.id === ticketId)!
      t.archived = true
      s.inbox = [
        legacy({ id: 'archived-review', type: 'agent_message', kind: 'feedback', actor: 'main', ticketId, projectId, detail: '确认方向', title: '请确认' }),
        legacy({ id: 'archived-q', type: 'user_action_required', ticketId, projectId, detail: '等待用户决策：还要做吗？' }),
      ]
    })
    const r = await service.migrateInbox({ now: clock + 1 })
    expect(r.report.totalLegacy).toBe(2)
    const all = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    for (const id of ['archived-review', 'archived-q']) {
      const e = all.find((x) => x.id === id)!
      expect(e.status).not.toBe('pending')
      expect(e.read).toBe(false) // 迁移不把关闭做成“标已读”
    }
    expect(r.report.keptUser).toBe(0)
  })
})
