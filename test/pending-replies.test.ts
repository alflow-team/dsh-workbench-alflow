// #106 子任务待用户回复消息透传父任务 + 父任务直接回复：纯函数、静态渲染、hover 摘要、发送 payload 与三态。
import { readFile } from 'node:fs/promises'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { InboxEvent, Project, Ticket, WorkflowDef } from '../src/domain/types'

// 静态渲染没有 hover：把 StatusBadge 换成始终展开的壳，直接暴露 children（kanban 的 childHover 清单）。
vi.mock('../client/status-badge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../client/status-badge')>()
  const { createElement: h } = await import('react')
  return {
    ...actual,
    StatusBadge: (props: { badge?: { label: string }; children?: ReactNode }) =>
      h('span', { 'data-test-mock-status-badge': '' }, props.badge?.label ?? '', props.children ?? null),
  }
})

import {
  PENDING_REPLY_SUMMARY_MAX,
  isChildAwaitingUserReply,
  pendingMessagesFor,
  pendingReplyCommand,
  pendingReplyFullText,
  pendingReplyHoverTitle,
  pendingReplyItems,
  pendingReplySummary,
  pendingReplySummaryLabel,
  sendPendingReply,
} from '../client/pending-replies'
import { Detail } from '../client/detail'
import { Kanban } from '../client/kanban'
import { confirmFactKey, runConfirmReply } from '../client/user-inbox'
import { MAIN_CLAIM_FORCE_REASON, mainClaimFailure, mainClaimRequest, mainClaimResponseFailure } from '../client/main-claim'

const flow: WorkflowDef = {
  templateId: 't',
  name: '标准流程',
  version: '1',
  steps: [{ id: 'dev', title: '开发' }, { id: 'accept', title: '验收', approvalBy: 'user' }],
  edges: [{ from: 'dev', to: 'accept' }],
}

const project = {
  id: 'p',
  name: 'P',
  defaultWorkflowId: 't',
  workflowIds: ['t'],
  createdAt: 1,
  archived: false,
} as Project

function ticket(id: string, number: number, patch: Partial<Ticket> = {}): Ticket {
  return {
    id,
    projectId: 'p',
    number,
    title: `任务 ${number}`,
    description: '',
    status: 'dev',
    priority: 'none',
    workflowId: 't',
    workflowSteps: flow.steps,
    workflowEdges: flow.edges,
    labels: [],
    version: 1,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  }
}

function inbox(id: string, patch: Partial<InboxEvent> & { ticketId: string }): InboxEvent {
  return {
    id,
    type: 'agent_message',
    kind: 'feedback',
    actor: 'agent',
    detail: '',
    createdAt: 100,
    read: false,
    ...patch,
  }
}

const ref = (patch: Partial<NonNullable<Ticket['nodeSessions']>[string]> = {}) => ({
  agentName: 'dev',
  sessionId: 's-1',
  startedAt: 50,
  round: 1,
  ...patch,
})

const gateSteps: Ticket['workflowSteps'] = [{ id: 'accept', title: '验收', approvalBy: 'user' }]

describe('#106 待回复判定与消息拼装（纯函数）', () => {
  it('并集判据：waiting_human / openQuestions / 未读 feedback·review / blocked 轮次 questions / 用户 gate 都进入，按 #number 升序', () => {
    const parent = ticket('parent', 100, { title: '父任务' })
    const children: Ticket[] = [
      ticket('c-gate', 15, { parentId: 'parent', status: 'accept', workflowSteps: gateSteps }),
      ticket('c-blocked-q', 14, { parentId: 'parent', nodeSessions: { dev: ref({ resultStatus: 'blocked', questions: ['阻塞的问题'] }) } }),
      ticket('c-agent', 13, { parentId: 'parent', nodeSessions: { dev: ref() } }),
      ticket('c-open', 12, { parentId: 'parent', openQuestions: [{ id: 'q1', question: '开放问题全文', blocking: true, nodeId: 'dev' }] }),
      ticket('c-human', 11, { parentId: 'parent', waitReason: 'waiting_human' }),
    ]
    const events: InboxEvent[] = [
      inbox('m-1', { ticketId: 'c-agent', detail: '请确认：A 还是 B？', nodeId: 'dev', createdAt: 60 }),
    ]
    const items = pendingReplyItems(parent, [parent, ...children], events)
    expect(items.map((item) => item.child.id)).toEqual(['c-human', 'c-open', 'c-agent', 'c-blocked-q', 'c-gate'])
    // 各来源消息
    expect(items.find((i) => i.child.id === 'c-human')?.messages).toEqual([{ source: 'fallback', text: '等待你的确认或回复' }])
    expect(items.find((i) => i.child.id === 'c-open')?.messages).toEqual([{ source: 'open_question', text: '开放问题全文' }])
    expect(items.find((i) => i.child.id === 'c-agent')?.messages).toEqual([{ source: 'agent_message', text: '请确认：A 还是 B？' }])
    expect(items.find((i) => i.child.id === 'c-blocked-q')?.messages).toEqual([{ source: 'round_question', text: '阻塞的问题' }])
    expect(items.find((i) => i.child.id === 'c-gate')?.messages).toEqual([
      { source: 'gate', text: '当前节点需要你确认验收通过 / 不通过' },
    ])
  })

  it('排除：已读 / info / 旧节点 / 旧轮次留言，done / cancelled / blocked / verdict=fail / archived 子任务，非本父任务', () => {
    const parent = ticket('parent', 100)
    const staleRef = ref({ startedAt: 100 })
    const children: Ticket[] = [
      // 只有已读 / info / 旧节点 / 旧轮次留言 → 都不算待回复
      ticket('c-read', 11, { parentId: 'parent', nodeSessions: { dev: staleRef } }),
      ticket('c-info', 12, { parentId: 'parent', nodeSessions: { dev: staleRef } }),
      ticket('c-old-node', 13, { parentId: 'parent', nodeSessions: { dev: staleRef } }),
      ticket('c-old-round', 14, { parentId: 'parent', nodeSessions: { dev: staleRef } }),
      // 终态 / 阻塞 / verdict=fail / 归档
      ticket('c-done', 15, { parentId: 'parent', status: 'done', waitReason: 'waiting_human' }),
      ticket('c-cancelled', 16, { parentId: 'parent', status: 'cancelled', waitReason: 'waiting_human' }),
      ticket('c-blocked', 17, { parentId: 'parent', status: 'blocked', waitReason: 'waiting_human' }),
      ticket('c-fail', 18, { parentId: 'parent', nodeSessions: { dev: ref({ finishedAt: 60, verdict: 'fail' }) }, waitReason: 'waiting_human' }),
      ticket('c-archived', 19, { parentId: 'parent', archived: true, waitReason: 'waiting_human' }),
      ticket('other-child', 20, { parentId: 'other-parent', waitReason: 'waiting_human' }),
    ]
    const events: InboxEvent[] = [
      inbox('m-read', { ticketId: 'c-read', read: true, nodeId: 'dev', createdAt: 120 }),
      inbox('m-info', { ticketId: 'c-info', kind: 'info', nodeId: 'dev', createdAt: 120 }),
      inbox('m-old-node', { ticketId: 'c-old-node', nodeId: 'old-node', createdAt: 120 }),
      inbox('m-old-round', { ticketId: 'c-old-round', nodeId: 'dev', createdAt: 99 }),
    ]
    expect(pendingReplyItems(parent, [parent, ...children], events)).toEqual([])
    // isChildAwaitingUserReply 是单票判据（不含父子关系），非本父任务的子任务由 pendingReplyItems 过滤。
    for (const child of children.filter((c) => c.parentId === 'parent')) {
      expect(isChildAwaitingUserReply(child, events)).toBe(false)
    }
  })

  it('仅未读 agent 留言（普通 running 子任务）也算待回复，且 replyTo 取最新一条相关留言 id', () => {
    const parent = ticket('parent', 100)
    const child = ticket('c-1', 11, { parentId: 'parent', nodeSessions: { dev: ref({ startedAt: 50 }) } })
    const events: InboxEvent[] = [
      inbox('m-old', { ticketId: 'c-1', kind: 'review', detail: '旧留言', nodeId: 'dev', createdAt: 60 }),
      inbox('m-new', { ticketId: 'c-1', kind: 'feedback', detail: '新留言', nodeId: 'dev', createdAt: 80 }),
      // 其他票的留言不能串过来
      inbox('m-other', { ticketId: 'c-2', kind: 'feedback', detail: '别的票', createdAt: 90 }),
    ]
    expect(isChildAwaitingUserReply(child, events)).toBe(true)
    const items = pendingReplyItems(parent, [parent, child], events)
    expect(items).toHaveLength(1)
    expect(items[0]!.replyTo).toBe('m-new')
    expect(items[0]!.messages.map((m) => m.source)).toEqual(['agent_message', 'agent_message'])
    expect(items[0]!.messages.map((m) => m.text)).toEqual(['新留言', '旧留言'])
  })

  it('完整文本：多条 openQuestion 全部展示、不截断；ask_user 的 user_action_required 不重复；user_action 前缀剥掉', () => {
    const longQuestion = `很长的开放问题：${'内容'.repeat(600)}`
    const multi = ticket('c-multi', 11, {
      openQuestions: [
        { id: 'q1', question: longQuestion, blocking: true, nodeId: 'dev' },
        { id: 'q2', question: '第二个问题', blocking: false, nodeId: 'dev' },
        { id: 'q-done', question: '已回答的问题', blocking: false, nodeId: 'dev', repliedAt: 5 },
        { id: 'q-resolved', question: '已解决的问题', blocking: false, nodeId: 'dev', resolvedAt: 5 },
        { id: 'q-old-node', question: '旧节点的问题', blocking: false, nodeId: 'old' },
      ],
    })
    const events: InboxEvent[] = [
      inbox('ua', { ticketId: 'c-multi', type: 'user_action_required', detail: `等待用户决策：${longQuestion}`, nodeId: 'dev', createdAt: 9 }),
    ]
    const messages = pendingMessagesFor(multi, events)
    expect(messages.map((m) => m.source)).toEqual(['open_question', 'open_question'])
    expect(messages[0]!.text).toBe(longQuestion)
    expect(messages[1]!.text).toBe('第二个问题')
    // openQuestion 全文优先，user_action 的截断副本不再出现
    expect(messages.some((m) => m.source === 'user_action_required')).toBe(false)

    // 只有 user_action_required 时展示去前缀后的正文
    const onlyAction = ticket('c-action', 12)
    const actionMessages = pendingMessagesFor(onlyAction, [
      inbox('ua-2', { ticketId: 'c-action', type: 'user_action_required', detail: '等待用户回复：登录回调用哪个？', createdAt: 9 }),
    ])
    expect(actionMessages).toEqual([{ source: 'user_action_required', text: '登录回调用哪个？' }])
  })

  it('agent 留言 title + detail 都保留、换行保留；重复文本去重；无文本回退 gate / 兜底', () => {
    const child = ticket('c-1', 11, {
      openQuestions: [{ id: 'q1', question: 'A 还是 B？', blocking: true, nodeId: 'dev' }],
    })
    const events: InboxEvent[] = [
      inbox('m-1', { ticketId: 'c-1', title: '请确认方案', detail: 'A 还是 B？\n请回复', createdAt: 70 }),
      inbox('m-2', { ticketId: 'c-1', detail: 'A 还是 B？', createdAt: 60 }),
    ]
    const messages = pendingMessagesFor(child, events)
    expect(messages).toEqual([
      { source: 'agent_message', title: '请确认方案', text: 'A 还是 B？\n请回复' },
      // m-2 文本与 openQuestion 相同，后出现者去重
      { source: 'agent_message', text: 'A 还是 B？' },
    ])
    expect(messages.some((m) => m.source === 'open_question')).toBe(false)
  })

  it('摘要：压缩空白、最多 120 字含省略号、多条加「（共 N 条）」；完整文本不截断', () => {
    const longText = '很长的消息'.repeat(40)
    const single = [{ source: 'agent_message' as const, title: '请确认', text: '第一行\n  第二行  ' }]
    expect(pendingReplySummary(single)).toBe('请确认：第一行 第二行')
    const clipped = pendingReplySummary([{ source: 'agent_message' as const, text: longText }])
    expect(clipped).toHaveLength(PENDING_REPLY_SUMMARY_MAX)
    expect(clipped.endsWith('…')).toBe(true)
    const two = [
      { source: 'agent_message' as const, title: '请确认', text: 'A 还是 B？' },
      { source: 'open_question' as const, text: '第二个问题' },
    ]
    expect(pendingReplySummaryLabel(two)).toBe('请确认：A 还是 B？（共 2 条）')
    expect(pendingReplySummaryLabel(two.slice(0, 1))).toBe('请确认：A 还是 B？')
    expect(pendingReplyFullText(two)).toBe('请确认\nA 还是 B？\n\n第二个问题')
    expect(pendingReplyFullText([{ source: 'open_question', text: longText }])).toBe(longText)
  })
})

describe('#131 代码审查 r2 修复守卫（B5 过程记录 / N8 N9 confirm / N10 N11 main 登记）', () => {
  const parent = ticket('parent-r2', 400, { title: 'r2 守卫父任务' })
  const base = {
    ticket: parent,
    project,
    relatedTickets: [parent],
    activities: [],
    onChanged: async () => undefined,
    onClose: () => undefined,
    onError: () => undefined,
  }

  it('B5：notify_user 的「📨 给用户留言」main 活动回到任务轨迹（只读、无未读计数 / 全部已读）', () => {
    const notify = {
      id: 'a-notify',
      ticketId: 'parent-r2',
      type: 'comment',
      actor: 'main',
      text: '📨 给用户留言（待你确认）：确认方案',
      at: 20,
    }
    const html = renderToStaticMarkup(createElement(Detail, { ...base, activities: [notify] as never }))
    expect(html).toContain('给用户留言')
    expect(html).toContain('确认方案')
    expect(html).not.toContain('未读互动')
    expect(html).not.toContain('全部已读')
  })

  it('B5：task-trace 不再按文案排除 notify 活动；main 互动白名单保留，inbox 仍不重放', async () => {
    const trace = await readFile(new URL('../client/task-trace.ts', import.meta.url), 'utf8')
    expect(trace).not.toContain("startsWith('📨")
    expect(trace).not.toContain("startsWith(\"📨")
    expect(trace).toContain("activity.actor === 'user' || activity.actor === 'main' || activity.actor === 'log'")
    const detail = await readFile(new URL('../client/detail.tsx', import.meta.url), 'utf8')
    expect(detail).toContain('messages: [],')
    expect(detail).not.toContain('AgentMessageCard')
    expect(detail).not.toContain('未读互动')
  })

  it('N8：runConfirmReply 吞掉命令异常并转成就地报错；调整原因必填且不发送；失败不改写原因', async () => {
    const sent: string[] = []
    const thrown = await runConfirmReply('confirm', '', async () => {
      throw new Error('网络断开')
    })
    expect(thrown.ok).toBe(false)
    expect(thrown.text).toContain('没有提交成功')
    expect(thrown.text).toContain('网络断开')
    const rejected = await runConfirmReply('adjust', '  原因  ', async (text) => {
      sent.push(text)
      return { ok: false, error: { message: '宿主拒绝' } }
    })
    expect(sent).toEqual(['原因'])
    expect(rejected).toEqual({ ok: false, text: '没有提交成功，请检查网络后重试（宿主拒绝）' })
    const empty = await runConfirmReply('adjust', '   ', async (text) => {
      sent.push(text)
      return { ok: true }
    })
    expect(empty).toEqual({ ok: false, text: '请写明需要调整什么' })
    expect(sent).toEqual(['原因'])
    const ok = await runConfirmReply('confirm', '', async () => ({ ok: true }))
    expect(ok).toEqual({ ok: true, text: '确认，按此继续' })
    // detail：失败只 setConfirmError，不清空 confirmReason / 收起调整表单；成功才置 confirmDone 并清原因。
    const detail = await readFile(new URL('../client/detail.tsx', import.meta.url), 'utf8')
    const flow = detail.slice(detail.indexOf('const sendConfirmReply'), detail.indexOf('const pendingReplyCount'))
    expect(flow).toContain('runConfirmReply')
    expect(flow).toContain('if (!outcome.ok)')
    expect(flow).toContain('setConfirmError({ key, text: outcome.text })')
    expect(flow.indexOf('setConfirmError({ key, text: outcome.text })')).toBeLessThan(flow.indexOf('setConfirmReason(\'\')'))
  })

  it('N9：已确认 / 报错键 = id + revision；重开后旧确认不残留（SSR 仍提供确认 / 调整入口）', async () => {
    expect(confirmFactKey('u-confirm', 1)).toBe('u-confirm:1')
    expect(confirmFactKey('u-confirm', 2)).toBe('u-confirm:2')
    expect(confirmFactKey('u-confirm', 1)).not.toBe(confirmFactKey('u-confirm', 2))
    expect(confirmFactKey('u-confirm', undefined)).toBe('u-confirm')
    const detail = await readFile(new URL('../client/detail.tsx', import.meta.url), 'utf8')
    expect(detail).toContain('confirmFactKey(todo.id, todo.revision)')
    expect(detail).toContain('sendConfirmReply(todo.id, todo.revision, ')
    expect(detail).not.toContain('confirmDone[todo.id]')
    expect(detail).not.toContain('confirmError?.id === todo.id')
    expect(detail).not.toContain('confirmAdjustId === todo.id')
  })

  it('N10：首次点击不带 force；main_lease_held 明确提示并需二次确认；确认后才带 force + reason 接管', async () => {
    const first = mainClaimRequest('p', 's-1', false)
    expect(first).toEqual({ projectId: 'p', sessionId: 's-1' })
    expect('force' in first).toBe(false)
    const second = mainClaimRequest('p', 's-1', true)
    expect(second).toEqual({ projectId: 'p', sessionId: 's-1', force: true, reason: MAIN_CLAIM_FORCE_REASON })
    const held = mainClaimFailure({ code: 'main_lease_held', message: '租约由其它设备持有，剩余 600 秒' })
    expect(held.tone).toBe('error')
    expect(held.needForce).toBe(true)
    expect(held.text).toContain('租约由其它设备持有')
    expect(held.text).toContain('确认强制接管')
    const other = mainClaimFailure({ code: 'session_not_found', message: '目标会话不存在' })
    expect(other.needForce).toBeUndefined()
    expect(other.text).toContain('重新登记 main 失败')
    const panel = await readFile(new URL('../client/panel.tsx', import.meta.url), 'utf8')
    expect(panel).toContain('const claimCurrentSessionAsMain = async (force = false)')
    expect(panel).toContain('mainClaimRequest(projectId, sessionId, force)')
    expect(panel).toContain('data-testid="force-main"')
    expect(panel).toContain('claimCurrentSessionAsMain(true)')
    // 审查 r3 B6：必须同时看外层 r.ok 与 host 内层 result.ok（租约冲突为 {ok:true,result:{ok:false}}）。
    expect(panel).toContain('const failure = mainClaimResponseFailure(r)')
    expect(panel).not.toContain('mainClaimFailure(r.error)')
    expect(mainClaimResponseFailure({ ok: true, result: { ok: false, error: { code: 'main_lease_held', message: '租约被占' } } }))
      .toMatchObject({ tone: 'error', needForce: true })
    expect(mainClaimResponseFailure({ ok: true, result: { ok: true } })).toBeNull()
  })

  it('N11：mainClaim 反馈绑定 projectId，切换项目不显示上一个项目的成功 / 失败文案', async () => {
    const panel = await readFile(new URL('../client/panel.tsx', import.meta.url), 'utf8')
    expect(panel).toContain("mainClaim.projectId === project.id && mainClaim.needForce")
    expect(panel).toContain('mainClaim.text && mainClaim.projectId === project.id')
    expect(panel).toContain('setMainClaim({ ...failure, projectId })')
    expect(panel).toContain('if (failure) {')
    expect(panel).toContain('mainClaimResponseFailure(r)')
    expect(panel).toContain("setMainClaim({ busy: true, text: force ? '正在接管 main…' : '', tone: '', projectId })")
  })
})

describe('#106 父任务直接回复：payload 与三态', () => {
  it('ticket.reply 精确 payload：ticketId=子任务 id、target=ticket、text 去首尾空白、带 replyTo；不含父任务 / nodeId / round / attachments', () => {
    const child = ticket('child-1', 11, { parentId: 'parent' })
    const payload = pendingReplyCommand(child, '  好的，用 A 方案  ', 'm-latest')
    expect(payload).toEqual({
      op: 'ticket.reply',
      input: { ticketId: 'child-1', text: '好的，用 A 方案', target: 'ticket', replyTo: 'm-latest' },
    })
    expect(JSON.stringify(payload)).not.toContain('parent')
    expect(payload.input).not.toHaveProperty('nodeId')
    expect(payload.input).not.toHaveProperty('round')
    expect(payload.input).not.toHaveProperty('attachments')
    expect(pendingReplyCommand(child, '纯文本')).toEqual({
      op: 'ticket.reply',
      input: { ticketId: 'child-1', text: '纯文本', target: 'ticket' },
    })
  })

  it('成功：调用注入的 send（收到的正是该 payload），返回已发送提示', async () => {
    const child = ticket('child-1', 11)
    const sent: unknown[] = []
    const outcome = await sendPendingReply({
      child,
      text: '  好的  ',
      replyTo: 'm-1',
      send: async (payload) => {
        sent.push(payload)
        return { ok: true, result: {} }
      },
    })
    expect(outcome).toEqual({ ok: true, notice: '已发送，等待子任务处理…' })
    expect(sent).toEqual([pendingReplyCommand(child, '好的', 'm-1')])
  })

  it('queued 也算成功：复用执行设备显示名提示，不判失败', async () => {
    const outcome = await sendPendingReply({
      child: ticket('child-1', 11),
      text: '请稍后处理',
      send: async () => ({ ok: true, result: { queued: true, executionDeviceId: 'd-1', executionDeviceName: '备用机' } }),
      deviceNames: { 'd-1': '办公室 Mac' },
    })
    expect(outcome.ok).toBe(true)
    if (outcome.ok) expect(outcome.notice).toContain('已排队')
    if (outcome.ok) expect(outcome.notice).toContain('办公室 Mac')
  })

  it('失败 / 抛错 / 空文本：返回错误信息、不发送、不清文本（由调用方保留）', async () => {
    const send = vi.fn(async () => ({ ok: false, error: { message: 'no_orchestrator' } }))
    const failed = await sendPendingReply({ child: ticket('child-1', 11), text: '回复', send })
    expect(failed).toEqual({ ok: false, error: 'no_orchestrator' })
    expect(send).toHaveBeenCalledTimes(1)

    const thrown = await sendPendingReply({
      child: ticket('child-1', 11),
      text: '回复',
      send: async () => {
        throw new Error('网络错误')
      },
    })
    expect(thrown).toEqual({ ok: false, error: '网络错误' })

    const emptySend = vi.fn(async () => ({ ok: true }))
    const empty = await sendPendingReply({ child: ticket('child-1', 11), text: '   ', send: emptySend })
    expect(empty.ok).toBe(false)
    expect(emptySend).not.toHaveBeenCalled()
  })
})

describe('#131 父任务「待你回复」单条入口（静态渲染）', () => {
  const parent = ticket('parent', 100, { title: '父任务标题' })
  const children: Ticket[] = [
    ticket('c-question', 11, { parentId: 'parent', title: '子任务：请确认方案' }),
    ticket('c-second', 12, { parentId: 'parent', title: '子任务：另一个问题' }),
    ticket('c-done', 13, { parentId: 'parent', status: 'done', title: '已完成的子任务' }),
  ]
  const todo = (id: string, ticketId: string, over: Record<string, unknown> = {}) => ({
    id,
    messageType: 'user.question',
    recipient: 'user',
    status: 'pending',
    read: false,
    title: '子任务提问',
    detail: '这条正文只应在收件箱 / 处理区出现',
    whatUserMustDo: '请回复确认',
    action: { label: '去回复', target: { surface: 'ticket', ticketId, focus: 'reply' } },
    ticketId,
    ticketNumber: 11,
    projectId: 'p-1',
    createdAt: 60,
    updatedAt: 60,
    revision: 1,
    ...over,
  })
  const baseProps = {
    ticket: parent,
    project,
    relatedTickets: [parent, ...children],
    activities: [],
    onChanged: async () => undefined,
    onClose: () => undefined,
    onError: () => undefined,
    onOpenTicket: () => undefined,
    onOpenPendingReplies: () => undefined,
  }

  it('只保留单条入口：N = 子任务 user pending user.question 去重；不渲染正文列表 / 内嵌回复框', () => {
    const userTodos = [
      todo('q-1', 'c-question'),
      todo('q-1', 'c-question', { revision: 2 }), // 同事实更新，去重
      todo('q-2', 'c-second'),
      todo('q-accept', 'c-question', { messageType: 'user.acceptance', action: { label: '去验收', target: { surface: 'ticket', ticketId: 'c-question', focus: 'acceptance' } } }),
      todo('q-main', 'c-question', { recipient: 'main', whatUserMustDo: undefined, action: undefined }),
      todo('q-resolved', 'c-question', { status: 'resolved' }),
    ]
    const html = renderToStaticMarkup(createElement(Detail, { ...baseProps, userTodos: userTodos as never }))
    expect(html).toContain('data-pending-replies')
    expect(html).toContain('data-pending-replies-count="2"')
    expect(html).toContain('子任务有 2 项待你回复')
    expect(html).toContain('去收件箱处理')
    expect(html).toContain('data-testid="open-pending-replies"')
    // 不再有第二份正文 / 内嵌回复框 / 逐条卡片
    expect(html).not.toContain('data-pending-reply-card')
    expect(html).not.toContain('data-pending-reply-input')
    expect(html).not.toContain('data-pending-reply-send')
    expect(html).not.toContain('这条正文只应在收件箱 / 处理区出现')
    // 位置：描述之后、「子任务」小节之前
    expect(html.indexOf('data-pending-replies')).toBeLessThan(html.indexOf('data-testid="subtask-list"'))
    // 父任务自己的底部回复框不受影响
    expect(html).toContain('placeholder="输入消息…"')
  })

  it('无 user.question / 仅 main-only / 仅已关闭时完全不渲染入口；子任务列表仍正常', () => {
    const mainOnly = [todo('q-main', 'c-question', { recipient: 'main', whatUserMustDo: undefined, action: undefined })]
    const closed = [todo('q-resolved', 'c-question', { status: 'resolved' })]
    for (const userTodos of [[], mainOnly, closed]) {
      const html = renderToStaticMarkup(createElement(Detail, { ...baseProps, userTodos: userTodos as never }))
      expect(html).not.toContain('data-pending-replies')
      expect(html).not.toContain('项目待你回复')
      expect(html).toContain('data-testid="subtask-list"')
    }
  })

  it('旧 unreadInbox / relatedInbox 不再进入详情：类型与源码均无残留（去重守卫）', async () => {
    const detail = await readFile(new URL('../client/detail.tsx', import.meta.url), 'utf8')
    expect(detail).not.toContain('pendingReplyItems(')
    expect(detail).not.toContain('PendingReplyCard')
    expect(detail).not.toContain('unreadInbox')
    expect(detail).not.toContain('inboxBanner')
  })
})

describe('#131 接线与隔离守卫', () => {
  it('panel 传 canonical userTodos 与待回复入口；旧 relatedInbox / 详情 unreadInbox 已移除', async () => {
    const panel = await readFile(new URL('../client/panel.tsx', import.meta.url), 'utf8')
    const detail = await readFile(new URL('../client/detail.tsx', import.meta.url), 'utf8')
    expect(panel).toContain('userTodos={userInbox}')
    expect(panel).toContain('onOpenPendingReplies={() => {')
    expect(panel).toContain("setInboxFilter('reply')")
    expect(panel).toContain("setTab('inbox')")
    expect(panel).toContain('inbox={userInbox}')
    expect(panel).not.toContain('relatedInbox={')
    expect(panel).not.toContain('unreadInbox={unreadInbox.filter((e) => e.ticketId === selected.id)}')
    expect(detail).toContain('pendingUserQuestions(ticket.id, relatedTickets, safeUserTodos)')
    expect(detail).toContain('userTodos?: UserMessageRecord[]')
  })

  it('父任务入口不再使用旧 sendPendingReply / 内嵌输入框；发送统一走收件箱处理区', async () => {
    const detail = await readFile(new URL('../client/detail.tsx', import.meta.url), 'utf8')
    expect(detail).not.toContain('sendPendingReply')
    expect(detail).not.toContain('data-pending-reply-input')
    expect(detail).toContain('onOpenPendingReplies?.()')
    // 发送仍走既有 ticket.reply（回复输入框，不改语义）
    expect(detail).toContain("op: 'ticket.reply'")
    // #116：详情页底部回复框 / 节点轮次回复框统一走 enter-submit（IME 组合中回车只上屏；Shift+Enter 换行）。
    // 父任务「待你回复」卡片已随 #131 移入收件箱处理区，不再单独接 IME 保护。
    expect(detail).toContain('const replyEnter = useEnterSubmit(() => void sendReply(), { allowShiftNewline: true, enabled: !replyBusy })')
    expect(detail).toContain('const nodeReplyEnter = useEnterSubmit(() => void sendNodeReply(), { allowShiftNewline: true, enabled: !nodeReplyBusy })')
    expect(detail).toContain('{...replyEnter}')
    expect(detail).toContain('{...nodeReplyEnter}')
    expect(detail).not.toContain('isComposing')
    expect(detail).not.toContain('PendingReplyCard')
  })

  it('详情锚点齐全且停止状态条只给入口（不复制正文）', async () => {
    const detail = await readFile(new URL('../client/detail.tsx', import.meta.url), 'utf8')
    expect(detail).toContain('data-focus="reply"')
    expect(detail).toContain('data-focus="effect-confirm"')
    expect(detail).toContain('data-focus="deliverable"')
    expect(detail).toContain('data-focus="release-record"')
    // #131 审查 N6：confirm 是真实处理区（待办卡即锚点，含 确认 / 需要调整 表单），不再是隐藏 span。
    expect(detail).toContain("data-focus={todo.messageType === 'user.confirm' ? 'confirm' : undefined}")
    expect(detail).toContain("id={todo.messageType === 'user.confirm' ? 'focus-confirm' : undefined}")
    expect(detail).toContain('data-testid="confirm-accept"')
    expect(detail).toContain('data-testid="confirm-adjust"')
    expect(detail).not.toContain('aria-hidden="true" style={{ display: \'none\' }}')
    expect(detail).toContain('data-focus-highlight')
    // 顶部导航 helper 仍被看板复用
    const kanban = await readFile(new URL('../client/kanban.tsx', import.meta.url), 'utf8')
    expect(kanban).toContain('isChildAwaitingUserReply(c, unreadInbox)')
  })
})

describe('#131 详情用户待办摘要与发布结果 ack', () => {
  const parent = ticket('parent-ack', 200, { title: '父任务' })
  const base = {
    ticket: parent,
    project,
    relatedTickets: [parent],
    activities: [],
    onChanged: async () => undefined,
    onClose: () => undefined,
    onError: () => undefined,
  }
  const fact = {
    id: 'u-release',
    messageType: 'user.release_result',
    recipient: 'user',
    status: 'pending',
    read: false,
    title: 'v1.36.50 已上线',
    detail: '发布记录摘要：3 个目标全部成功',
    whatUserMustDo: '查看发布记录并确认已知悉',
    action: { label: '查看发布记录', target: { surface: 'ticket', ticketId: 'parent-ack', focus: 'release-record' } },
    ticketId: 'parent-ack',
    ticketNumber: 200,
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
  }

  it('处理区摘要只渲染一次 whatUserMustDo/detail；user.release_result 有显式“知道了”ack 控件', () => {
    const html = renderToStaticMarkup(createElement(Detail, { ...base, userTodos: [fact] as never }))
    expect(html).toContain('data-testid="user-todo-summary"')
    expect(html).toContain('查看发布记录并确认已知悉')
    expect(html).toContain('发布记录摘要：3 个目标全部成功')
    expect((html.match(/发布记录并确认已知悉/g) ?? []).length).toBe(1)
    expect(html).toContain('data-testid="release-result-ack"')
    expect(html).toContain('知道了')
    // 非发布结果待办不出现 ack 控件
    const acceptance = { ...fact, id: 'u-accept', messageType: 'user.acceptance', action: { label: '去验收', target: { surface: 'ticket', ticketId: 'parent-ack', focus: 'acceptance' } } }
    const html2 = renderToStaticMarkup(createElement(Detail, { ...base, userTodos: [acceptance] as never }))
    expect(html2).not.toContain('data-testid="release-result-ack"')
    expect(html2).toContain('去验收')
  })

  it('main-only / 缺字段 / 已关闭不进摘要（fail-closed）；ack 不读 legacy type', async () => {
    const mainOnly = { ...fact, id: 'm-1', recipient: 'main' }
    const closed = { ...fact, id: 'c-1', status: 'resolved' }
    const html = renderToStaticMarkup(createElement(Detail, { ...base, userTodos: [mainOnly, closed] as never }))
    expect(html).not.toContain('data-testid="user-todo-summary"')
    expect(html).not.toContain('data-testid="release-result-ack"')
    const detail = await readFile(new URL('../client/detail.tsx', import.meta.url), 'utf8')
    expect(detail).toContain("op: 'inbox.ack'")
    // 显式 ack 才关闭：调用 #130 用户 ack 接口，不在前端本地移除 / 不乐观更新
    expect(detail).toContain('acknowledgeRelease(todo.id)')
  })
})

describe('#131 代码审查 r1 修复守卫（B2 过程记录 / N5 main-settings / N6 confirm）', () => {
  const parent = ticket('parent-guard', 300, { title: '守卫父任务' })
  const base = {
    ticket: parent,
    project,
    relatedTickets: [parent],
    activities: [],
    onChanged: async () => undefined,
    onClose: () => undefined,
    onError: () => undefined,
  }
  const confirmTodo = {
    id: 'u-confirm',
    messageType: 'user.confirm',
    recipient: 'user',
    status: 'pending',
    read: false,
    title: '确认方案',
    detail: '确认是否按预览环境复用模式继续',
    whatUserMustDo: '确认是否按此继续',
    action: { label: '去确认', target: { surface: 'ticket', ticketId: 'parent-guard', focus: 'confirm' } },
    ticketId: 'parent-guard',
    ticketNumber: 300,
    createdAt: 10,
    updatedAt: 10,
    revision: 1,
  }

  it('B2：过程记录只读——不统计未读互动 / 不提供全部已读，不重放 inbox 留言；活动历史仍渲染', async () => {
    const detail = await readFile(new URL('../client/detail.tsx', import.meta.url), 'utf8')
    expect(detail).not.toContain('UnreadMessageActions')
    expect(detail).not.toContain('未读互动')
    expect(detail).not.toContain('AgentMessageCard')
    expect(detail).not.toContain('inbox.markRead')
    expect(detail).not.toContain('ticketInbox')
    expect(detail).not.toContain('inbox.markRead')
    // 过程记录输入只给活动 + 执行记录
    expect(detail).toContain('messages: [],')
    expect(detail).toContain('activities: shownActivities')
    expect(detail).toContain('executionRecords: executionRecords ?? []')
    // panel 不再按 legacy type 过滤 inbox 喂详情；死变量清理
    const panel = await readFile(new URL('../client/panel.tsx', import.meta.url), 'utf8')
    expect(panel).not.toContain('ticketInbox=')
    expect(panel).not.toContain('const unreadInbox')
    // 运行期：活动（含 main/log 留痕）仍出现在任务轨迹，且没有未读计数 / 全部已读
    const logActivity = {
      id: 'a-log',
      ticketId: 'parent-guard',
      type: 'comment',
      actor: 'log',
      text: '内部留痕：main 与 log 的历史记录',
      at: 5,
    }
    const html = renderToStaticMarkup(createElement(Detail, { ...base, activities: [logActivity] as never }))
    expect(html).toContain('main 与 log 的历史记录')
    expect(html).not.toContain('未读互动')
    expect(html).not.toContain('全部已读')
  })

  it('N5：project + main-settings 有真实落点（设置区块 + 重新登记 main），不再只 setNotice', async () => {
    const panel = await readFile(new URL('../client/panel.tsx', import.meta.url), 'utf8')
    expect(panel).toContain('data-focus="main-settings"')
    expect(panel).toContain('id="focus-main-settings"')
    expect(panel).toContain('claimCurrentSessionAsMain')
    expect(panel).toContain("op: 'session.claimMain'")
    expect(panel).toContain("if (focus === 'main-settings') void claimCurrentSessionAsMain()")
    expect(panel).not.toContain('请在项目设置里查看当前 main 会话')
    expect(panel).toContain('重新设为 main')
  })

  it('N6：confirm 是真实处理区——锚点在待办卡，确认 / 需要调整（原因必填）走 ticket.reply；不再与回复框共用', () => {
    const html = renderToStaticMarkup(createElement(Detail, { ...base, userTodos: [confirmTodo] as never }))
    expect(html).toContain('data-focus="confirm"')
    expect(html).toContain('id="focus-confirm"')
    expect(html).toContain('data-testid="confirm-accept"')
    expect(html).toContain('data-testid="confirm-adjust"')
    expect(html).toContain('确认')
    expect(html).toContain('需要调整')
    // 待办摘要的 action.label 不再作为第二个同名按钮出现（确认 / 需要调整 是唯一操作入口）
    expect(html).not.toContain('去确认')
  })
})
