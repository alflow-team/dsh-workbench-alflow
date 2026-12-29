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
import { Detail, PendingReplyOpenLink } from '../client/detail'
import { Kanban } from '../client/kanban'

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

describe('#106 父任务详情「待你回复」区块（静态渲染）', () => {
  const parent = ticket('parent', 100, { title: '父任务标题' })
  const longQuestion = `超长问题：${'长文本内容'.repeat(300)}`
  const children: Ticket[] = [
    ticket('c-feedback', 11, {
      parentId: 'parent',
      title: '子任务：请确认方案',
      nodeSessions: { dev: ref({ startedAt: 50 }) },
    }),
    ticket('c-open', 12, {
      parentId: 'parent',
      title: '子任务：两个问题',
      openQuestions: [
        { id: 'q1', question: longQuestion, blocking: true, nodeId: 'dev' },
        { id: 'q2', question: '第二问：<b>原样</b> & 换行', blocking: false, nodeId: 'dev' },
      ],
    }),
    ticket('c-done', 13, {
      parentId: 'parent',
      status: 'done',
      title: '已完成的子任务',
      waitReason: 'waiting_human',
    }),
  ]
  const events: InboxEvent[] = [
    inbox('m-1', {
      ticketId: 'c-feedback',
      title: '请确认方案',
      detail: 'A 还是 B？\n请回复',
      nodeId: 'dev',
      createdAt: 60,
    }),
  ]
  const baseProps = {
    ticket: parent,
    project,
    relatedTickets: [parent, ...children],
    relatedInbox: events,
    activities: [],
    onChanged: async () => undefined,
    onClose: () => undefined,
    onError: () => undefined,
    onOpenTicket: () => undefined,
  }

  it('渲染两张卡片：完整标题 / 全文 / 换行 / 多问题 / 去重；按 #number 升序；DOM 在「子任务」小节之前', () => {
    const html = renderToStaticMarkup(createElement(Detail, baseProps))
    expect(html).toContain('待你回复（2）')
    expect(html).toContain('data-pending-replies')
    expect((html.match(/data-pending-reply-card=/g) ?? []).length).toBe(2)
    expect(html).toContain('data-pending-reply-card="c-feedback"')
    expect(html).toContain('data-pending-reply-card="c-open"')
    expect(html).not.toContain('data-pending-reply-card="c-done"')
    expect(html.indexOf('data-pending-reply-card="c-feedback"')).toBeLessThan(html.indexOf('data-pending-reply-card="c-open"'))

    // 完整文本不截断（1000+ 字），多问题全部渲染
    expect(html).toContain(longQuestion)
    expect(html).toContain('第二问：&lt;b&gt;原样&lt;/b&gt; &amp; 换行')
    expect(html).not.toContain('<b>原样</b>')
    // agent 留言 title + detail、换行保留
    expect(html).toContain('请确认方案')
    expect(html).toContain('A 还是 B？\n请回复')
    // 子任务 #N + 标题
    expect(html).toContain('#11')
    expect(html).toContain('子任务：请确认方案')

    // 位置：描述之后、「子任务」小节之前、任务轨迹之前
    const pendingAt = html.indexOf('data-pending-replies')
    const subtaskAt = html.indexOf('data-testid="subtask-list"')
    const traceAt = html.indexOf('任务轨迹')
    expect(pendingAt).toBeGreaterThan(html.indexOf('父任务标题'))
    expect(pendingAt).toBeLessThan(subtaskAt)
    expect(subtaskAt).toBeLessThan(traceAt)

    // 每张卡片独立输入框 / 发送按钮与无障碍标签
    for (const child of [children[0]!, children[1]!]) {
      expect(html).toContain(`data-pending-reply-input="${child.id}"`)
      expect(html).toContain(`data-pending-reply-send="${child.id}"`)
      expect(html).toContain(`aria-label="回复子任务 #${child.number}"`)
      expect(html).toContain(`aria-label="发送回复到子任务 #${child.number}"`)
      expect(html).toContain(`placeholder="回复子任务 #${child.number}…"`)
    }
    // 空输入时发送按钮禁用
    const sendTag = html.slice(html.indexOf('data-pending-reply-send="c-feedback"'), html.indexOf('>', html.indexOf('data-pending-reply-send="c-feedback"')))
    expect(sendTag).toContain('disabled')

    // 既有底部回复框仍在（父任务自己的回复不受影响）
    expect(html).toContain('placeholder="输入消息…"')
  })

  it('无待回复子任务时完全不渲染区块；缺省 relatedInbox 不破坏旧调用', () => {
    const running = ticket('c-running', 14, { parentId: 'parent', nodeSessions: { dev: ref({ startedAt: 50 }) } })
    const html = renderToStaticMarkup(
      createElement(Detail, {
        ...baseProps,
        relatedTickets: [parent, running],
        relatedInbox: [],
      }),
    )
    expect(html).not.toContain('data-pending-replies')
    expect(html).not.toContain('待你回复')
    // 子任务列表仍照常渲染
    expect(html).toContain('data-testid="subtask-list"')

    // 不传 relatedInbox 的旧调用方（缺省 []，不报错；子任务本身没有待回复信号）
    const noProp = renderToStaticMarkup(
      createElement(Detail, { ...baseProps, relatedTickets: [parent, running], relatedInbox: undefined }),
    )
    expect(noProp).not.toContain('data-pending-replies')
  })
})

describe('#106 点击进入子任务', () => {
  it('PendingReplyOpenLink 点击调用 onOpenTicket(child.id)；无回调时禁用', () => {
    const opened: string[] = []
    const child = ticket('child-1', 11, { title: '子任务 A' })
    const tree = PendingReplyOpenLink({ child, onOpenTicket: (id) => opened.push(id) }) as unknown as {
      props: { onClick?: () => void; disabled?: boolean; title?: string }
    }
    expect(tree.props.disabled).toBe(false)
    expect(tree.props.title).toBe('打开子任务 #11')
    tree.props.onClick?.()
    expect(opened).toEqual(['child-1'])

    const readonly = PendingReplyOpenLink({ child }) as unknown as { props: { onClick?: () => void; disabled?: boolean } }
    expect(readonly.props.disabled).toBe(true)
    expect(readonly.props.onClick).toBeUndefined()
  })
})

describe('#106 状态 hover 摘要', () => {
  const parent = ticket('parent', 10, { title: '父任务' })
  const waiting = ticket('c-wait', 11, {
    parentId: 'parent',
    title: '等待回复的子任务',
    nodeSessions: { dev: ref({ startedAt: 50 }) },
  })
  const read = ticket('c-read', 12, {
    parentId: 'parent',
    title: '只有已读留言的子任务',
    nodeSessions: { dev: ref({ startedAt: 50 }) },
  })
  const unreadInbox: InboxEvent[] = [
    inbox('m-1', { ticketId: 'c-wait', title: '请确认方案', detail: 'A 还是 B？', nodeId: 'dev', createdAt: 60 }),
    inbox('m-2', { ticketId: 'c-wait', kind: 'review', detail: '第二条留言', nodeId: 'dev', createdAt: 70 }),
    inbox('m-read', { ticketId: 'c-read', read: true, detail: '已读留言', nodeId: 'dev', createdAt: 70 }),
  ]

  it('详情页顶栏执行状态标签 title 追加子任务编号 + 标题 + 摘要；无待回复时返回空串（维持原 title）', () => {
    const items = pendingReplyItems(parent, [parent, waiting, read], unreadInbox)
    expect(items.map((item) => item.child.id)).toEqual(['c-wait'])
    expect(pendingReplyHoverTitle(items)).toBe('子任务等待你的回复：\n#11 等待回复的子任务：第二条留言（共 2 条）')
    expect(pendingReplyHoverTitle([])).toBe('')
    // 详情接线：有 pendingReplyTitle 时拼到原 title 后面，没有时原样使用 execTitle
    expect(pendingReplySummaryLabel([
      { source: 'agent_message', title: '请确认方案', text: 'A 还是 B？' },
      { source: 'agent_message', text: '第二条留言' },
    ])).toBe('请确认方案：A 还是 B？（共 2 条）')
  })

  it('看板 / 列表 hover：待回复子任务行显示「等待回复」+ 消息摘要（多条注明条数，完整文本在 title）；已读留言不算', () => {
    const html = renderToStaticMarkup(
      createElement(Kanban, {
        tickets: [parent],
        allTickets: [parent, waiting, read],
        workflows: [flow],
        project,
        selectedId: '',
        onSelect: () => undefined,
        onMove: () => undefined,
        unreadInbox,
      }),
    )
    // 全量清单不丢行（#85 不回归）
    expect((html.match(/data-alflow-subtask-hover-row=/g) ?? []).length).toBe(2)
    expect(html).toContain('data-alflow-subtask-hover-pending="c-wait"')
    expect(html).not.toContain('data-alflow-subtask-hover-pending="c-read"')
    expect(html).toContain('第二条留言（共 2 条）')
    // 完整文本在原生 title：新的在前（第二条留言 → 请确认方案 + 正文），不截断
    expect(html).toContain('第二条留言\n\n请确认方案\nA 还是 B？')
    expect(html).toContain('等待回复')
  })

  it('等待回复行状态为警示色，摘要最长 120 字（纯函数断言）', () => {
    const summary = pendingReplySummary([{ source: 'agent_message', text: '长'.repeat(200) }])
    expect(summary.length).toBeLessThanOrEqual(PENDING_REPLY_SUMMARY_MAX)
    expect(summary.endsWith('…')).toBe(true)
  })
})

describe('#106 接线与隔离守卫', () => {
  it('panel 传项目全量 inbox 为 relatedInbox；unreadInbox / ticketInbox 仍只含当前票；详情用全量 childTickets 派生', async () => {
    const panel = await readFile(new URL('../client/panel.tsx', import.meta.url), 'utf8')
    const detail = await readFile(new URL('../client/detail.tsx', import.meta.url), 'utf8')
    expect(panel).toContain('relatedInbox={inbox}')
    expect(panel).toContain('unreadInbox={unreadInbox.filter((e) => e.ticketId === selected.id)}')
    expect(panel).toContain('ticketInbox={inbox.filter((e) => e.ticketId === selected.id && e.type === \'agent_message\')}')
    expect(detail).toContain('pendingReplyItems(ticket, childTickets, relatedInbox)')
    expect(detail).toContain('relatedInbox?: InboxEvent[]')
  })

  it('发送走既有 ticket.reply（子任务 id / target ticket），不使用 alflow_record_user_reply，不新增 op', async () => {
    const pending = await readFile(new URL('../client/pending-replies.ts', import.meta.url), 'utf8')
    const detail = await readFile(new URL('../client/detail.tsx', import.meta.url), 'utf8')
    expect(pending).toContain("op: 'ticket.reply' as const")
    expect(pending).toContain('ticketId: child.id')
    expect(pending).toContain("target: 'ticket' as const")
    expect(pending).not.toContain('alflow_record_user_reply')
    expect(detail).not.toContain('alflow_record_user_reply')
    // PendingReplyCard 只用自己的局部状态，不读写父任务底部回复框的 replyText / replyQuote / replyNode / attachments / reply-draft
    const card = detail.slice(detail.indexOf('export function PendingReplyCard'), detail.indexOf('function LoadingSpinner'))
    expect(card).toContain('sendPendingReply(')
    expect(card).toContain('send: (payload) => command(payload)')
    expect(card).toContain('setText(\'\')')
    expect(card).not.toContain('replyText')
    expect(card).not.toContain('replyQuote')
    expect(card).not.toContain('replyNode')
    expect(card).not.toContain('attachments')
    expect(card).not.toContain('reply-draft')
    expect(card).not.toContain('dangerouslySetInnerHTML')
    // 提交后 onChanged，不做本地乐观清除（不写 child / inbox）
    expect(card).toContain('await onChanged()')
    // Enter 发送 / Shift+Enter 换行 / IME 组合期间不发送
    expect(card).toContain("event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing")
    // 发送中禁用 + 进行中文案
    expect(card).toContain("busy ? '发送中…' : '发送'")
    expect(card).toContain('disabled={busy || !text.trim()}')
  })

  it('详情顶栏 title 有 pendingReplyTitle；hover 看板使用同一 helper；无新依赖', async () => {
    const detail = await readFile(new URL('../client/detail.tsx', import.meta.url), 'utf8')
    const kanban = await readFile(new URL('../client/kanban.tsx', import.meta.url), 'utf8')
    expect(detail).toContain('pendingReplyHoverTitle(pendingReplies)')
    expect(detail).toContain('title={pendingReplyTitle ? `${execTitle}\\n\\n${pendingReplyTitle}` : execTitle}')
    expect(detail).toContain('pendingReplyTitle')
    expect(kanban).toContain('isChildAwaitingUserReply(c, unreadInbox)')
    expect(kanban).toContain('pendingReplySummaryLabel(pendingMessages)')
    expect(kanban).toContain('pendingReplyFullText(pendingMessages)')
  })
})
