// #15 Host 侧页面操作工具集的纯服务测试：引用解析 / 卡片级状态 / 导航记账与失败码。
import { describe, expect, it, vi } from 'vitest'
import {
  AlflowWorkbenchService,
  DEFAULT_NEXT_WAIT_MS,
  MAX_NEXT_WAIT_MS,
  ROUND_STATE_LABEL,
  createAlflowWorkbenchService,
  fitStatusBudget,
  resolveTicketInState,
  ticketBindingOf,
  type NavigateResult,
  type TicketStatus,
  type TicketStatusResult,
} from '../src/host/alflow-workbench'
import type { Activity, InboxEvent, NodeRound, Project, Store, Ticket } from '../src/domain/types'

const STEPS = [
  { id: 'req-review', title: '需求评审' },
  { id: 'dev', title: '开发' },
]

let seq = 0

function makeTicket(overrides: Partial<Ticket> = {}): Ticket {
  seq += 1
  return {
    id: 'ticket-' + seq,
    projectId: 'p1',
    number: seq,
    title: '任务 ' + seq,
    description: '',
    status: 'req-review',
    priority: 'medium',
    workflowId: 'wf-1',
    workflowSteps: STEPS,
    workflowEdges: [{ from: 'req-review', to: 'dev' }],
    labels: [],
    version: 1,
    archived: false,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return { id: 'p1', name: '项目一', createdAt: 1, archived: false, ...overrides }
}

function makeStore(overrides: Partial<Store> = {}): Store {
  return {
    schemaVersion: 1,
    projects: [makeProject()],
    tickets: [],
    activities: [],
    workflows: [],
    roles: [],
    inbox: [],
    ...overrides,
  }
}

function round(nodeId: string, roundNumber: number, extra: Partial<NodeRound> = {}): NodeRound {
  return {
    nodeId,
    agentName: 'agent-' + roundNumber,
    sessionId: 'sess-' + nodeId + '-' + roundNumber,
    startedAt: 1000 + roundNumber * 10,
    round: roundNumber,
    state: 'settled',
    ...extra,
  }
}

function makeService(state: Store, extra: Partial<Parameters<typeof createAlflowWorkbenchService>[0]> = {}) {
  return createAlflowWorkbenchService({
    snapshot: async () => ({ state, revision: 7 }),
    ...extra,
  })
}

/** agent 路径握手：navigate 起头，客户端 next 拿到 intent，ack 成功。 */
async function agentNavigate(
  service: AlflowWorkbenchService,
  input: Parameters<AlflowWorkbenchService['navigate']>[0],
  client: Record<string, unknown> = {},
): Promise<NavigateResult> {
  const navigating = service.navigate(input, { waitMs: 1500 })
  const next = await service.nextNavigation({
    clientId: 'test-client',
    visible: true,
    focused: true,
    panelMounted: false,
    shell: 'sidebar',
    waitMs: 1500,
    ...client,
  })
  if (!next.ok) throw new Error('nextNavigation failed: ' + JSON.stringify(next.error))
  if (!next.intent) throw new Error('no intent delivered')
  await service.ackNavigation({ navId: next.intent.navId, ok: true })
  return await navigating
}

describe('resolveTicketInState（引用解析）', () => {
  const t1Id = '11111111-1111-4111-8111-111111111111'
  const t2Id = '22222222-2222-4222-8222-222222222222'
  const t3Id = '33333333-3333-4333-8333-333333333333'
  const archivedId = '44444444-4444-4444-8444-444444444444'
  const t1 = makeTicket({ id: t1Id, projectId: 'p1', number: 15, title: 'AlFlow 页面操作工具集', updatedAt: 5000 })
  const t2 = makeTicket({ id: t2Id, projectId: 'p2', number: 15, title: '页面操作工具集（另一个项目）', updatedAt: 4000 })
  const t3 = makeTicket({ id: t3Id, projectId: 'p1', number: 16, title: 'Deploy Checklist', updatedAt: 3000 })
  const archived = makeTicket({ id: archivedId, projectId: 'p1', number: 17, title: '已归档任务', archived: true })
  const state = makeStore({
    projects: [makeProject({ id: 'p1', name: '项目一' }), makeProject({ id: 'p2', name: '项目二' })],
    tickets: [t1, t2, t3, archived],
  })

  it('UUID / #编号 / 编号 / 标题 / 唯一子串都能解析到同一张票', () => {
    expect(resolveTicketInState(state, t1Id)).toMatchObject({ ok: true, ticket: { id: t1Id } })
    expect(resolveTicketInState(state, '#15', 'p1')).toMatchObject({ ok: true, ticket: { id: t1Id } })
    expect(resolveTicketInState(state, '15', 'p1')).toMatchObject({ ok: true, ticket: { id: t1Id } })
    expect(resolveTicketInState(state, '  alflow 页面操作工具集  ', 'p1')).toMatchObject({ ok: true, ticket: { id: t1Id } })
    expect(resolveTicketInState(state, 'deploy checklist')).toMatchObject({ ok: true, ticket: { id: t3Id } })
    const resolved = resolveTicketInState(state, '#15', 'p1')
    if (!resolved.ok) throw new Error('expected #15 resolved')
    expect(ticketBindingOf(resolved.ticket).kind).toBe('alflow-ticket')
    expect(ticketBindingOf(resolved.ticket).ticketId).toBe(t1Id)
  })

  it('跨项目同编号 / 多候选标题 → ambiguous_ticket（≤5 候选）', () => {
    const byNumber = resolveTicketInState(state, '#15')
    expect(byNumber.ok).toBe(false)
    if (!byNumber.ok) {
      expect(byNumber.error.code).toBe('ambiguous_ticket')
      expect(byNumber.error.candidates).toHaveLength(2)
    }
    const bySubstring = resolveTicketInState(state, '页面操作')
    expect(bySubstring.ok).toBe(false)
    if (!bySubstring.ok) expect(bySubstring.error.code).toBe('ambiguous_ticket')
  })

  it('归档 → ticket_archived，带 message/hint；找不到 → ticket_not_found 带引用', () => {
    const archivedResult = resolveTicketInState(state, '#17', 'p1')
    expect(archivedResult.ok).toBe(false)
    if (!archivedResult.ok) {
      expect(archivedResult.error.code).toBe('ticket_archived')
      expect(archivedResult.error.message).toContain('已归档')
      expect(archivedResult.error.hint).toContain('解除 item 绑定')
    }
    const missing = resolveTicketInState(state, '#9999')
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.error.code).toBe('ticket_not_found')
      expect(missing.error.message).toContain('#9999')
    }
  })

  it('project 支持 id / 名称精确 / 唯一子串；未知项目 → project_not_found', async () => {
    const service = makeService(state)
    const byName = await service.resolveTicket('#15', '项目一')
    expect(byName).toMatchObject({ ok: true, ticket: { id: t1Id } })
    const bySubstring = await service.resolveTicket('#15', '项目二')
    expect(bySubstring).toMatchObject({ ok: true, ticket: { id: t2Id } })
    const missing = await service.resolveTicket('#15', '不存在')
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.code).toBe('project_not_found')
  })
})

describe('ticketStatus 单票快照', () => {
  it('运行中票：node / execution / phase / round 与看板同源（deriveExecutionStatus）', async () => {
    const ticket = makeTicket({
      id: 'ts-running', number: 15, title: '在跑的任务', status: 'req-review',
      nodeSessions: {
        'req-review': {
          agentName: 'agent-1', sessionId: 'sess-1', startedAt: 2000, round: 2,
          state: 'running', summary: '正在读文档',
        },
      },
      updatedAt: 2000,
      version: 3,
    })
    const service = makeService(makeStore({ tickets: [ticket] }))
    const result = await service.ticketStatus({ ticket: '#15' })
    expect(result.ok).toBe(true)
    if (!result.ok || !('ticket' in result)) throw new Error('single expected')
    const status = result as TicketStatus & { ok: true }
    expect(status.ticket).toMatchObject({ id: 'ts-running', number: 15, projectName: '项目一', archived: false })
    expect(status.node).toEqual({ id: 'req-review', title: '需求评审', isGate: false, approvalByUser: false })
    expect(status.phase).toBe('active')
    expect(status.execution).toMatchObject({ kind: 'running', label: '运行中', detail: '执行中' })
    expect(status.round).toMatchObject({ node: 'req-review', round: 2, state: 'running' })
    expect(status.updatedAt).toBe(2000)
    expect(status.version).toBe(3)
  })

  it('waiting_human 票 → waiting_feedback + waitReason + needsYou（未读问题 / 留言 / user_action）', async () => {
    const ticket = makeTicket({
      id: 'ts-wait', number: 16, title: '等我回复', waitReason: 'waiting_human',
      openQuestions: [
        { id: 'q1', question: '选 A 还是 B？', blocking: true },
        { id: 'q2', question: '已回复的问题', blocking: true, repliedAt: 10, answer: 'A' },
      ],
      nodeSessions: {
        'req-review': { agentName: 'agent-1', sessionId: 'sess-16', startedAt: 2000, round: 1, finishedAt: 2100, state: 'settled', summary: '请确认' },
      },
    })
    const inbox: InboxEvent[] = [
      // #130：只有 canonical user pending 计入 needsYou；旧格式记录不自动成为用户待办。
      { id: 'e1', type: 'agent_message', messageType: 'user.review', recipient: 'user', status: 'pending', factKey: 'f1', ticketId: 'ts-wait', actor: 'agent', detail: '请你确认方案 docs/plan.md', createdAt: 2200, read: false, kind: 'feedback', title: '请确认方案' },
      { id: 'e2', type: 'user_action_required', messageType: 'user.question', recipient: 'user', status: 'pending', factKey: 'f2', ticketId: 'ts-wait', actor: 'host', detail: '等待用户决策：选 A 还是 B？', createdAt: 2201, read: false },
      { id: 'e3', type: 'agent_message', messageType: 'log.progress', recipient: 'log', status: 'resolved', factKey: 'f3', ticketId: 'ts-wait', actor: 'agent', detail: '已读进度', createdAt: 2202, read: true, kind: 'info' },
    ]
    const service = makeService(makeStore({ tickets: [ticket], inbox }))
    const result = await service.ticketStatus({ ticket: '#16' })
    expect(result.ok).toBe(true)
    if (!result.ok || !('ticket' in result)) throw new Error('single expected')
    const status = result as TicketStatus & { ok: true }
    expect(status.execution.kind).toBe('waiting_feedback')
    expect(status.waitReason?.code).toBe('waiting_human')
    expect(status.waitReason?.label).toBe('等待用户回复')
    expect(status.needsYou?.count).toBe(3)
    expect(status.needsYou?.items.map((item) => item.type).sort()).toEqual(['message', 'question', 'question'])
    expect(status.needsYou?.items.some((item) => item.inboxEventId === 'e1')).toBe(true)
  })

  it('blocked → phase blocked / node null / execution error_blocked；done 用 phase 表示', async () => {
    const blocked = makeTicket({ id: 'ts-blocked', number: 20, status: 'blocked' })
    const service = makeService(makeStore({ tickets: [blocked] }))
    const result = await service.ticketStatus({ ticket: '#20' })
    expect(result.ok).toBe(true)
    if (!result.ok || !('ticket' in result)) throw new Error('single expected')
    const status = result as TicketStatus & { ok: true }
    expect(status.phase).toBe('blocked')
    expect(status.node).toBeNull()
    expect(status.execution.kind).toBe('error_blocked')
  })

  it('documents 来自 description / message / round 三源，带 0-based index', async () => {
    const ticket = makeTicket({
      id: 'ts-docs', number: 21,
      description: 'PRD 见 [产品文档](docs/prd.md)，线上 https://example.com/a.md',
      nodeSessions: {
        'req-review': { agentName: 'a', sessionId: 's1', startedAt: 2000, round: 1, state: 'settled', summary: '证据 docs/round.md' },
      },
    })
    const inbox: InboxEvent[] = [
      { id: 'm1', type: 'agent_message', ticketId: 'ts-docs', actor: 'agent', detail: '留言 docs/msg.md', createdAt: 1, read: false, kind: 'info' },
    ]
    const service = makeService(makeStore({ tickets: [ticket], inbox }))
    const result = await service.ticketStatus({ ticket: '#21' })
    if (!result.ok || !('ticket' in result)) throw new Error('single expected')
    const status = result as TicketStatus & { ok: true }
    expect(status.documents.map((doc) => doc.source)).toEqual(['description', 'description', 'message', 'round'])
    expect(status.documents.map((doc) => doc.index)).toEqual([0, 1, 2, 3])
    expect(status.documents[0]?.href).toBe('docs/prd.md')
    expect(status.documents[0]?.title).toBe('产品文档')
  })

  it('deliveryTargets 带 status / environment；lastActivity 截断到 200 字', async () => {
    const ticket = makeTicket({
      id: 'ts-delivery', number: 22,
      delivery: { targets: { web1: { status: 'verified', version: '1.0.0' } } },
    })
    const project = makeProject({
      delivery: {
        projectType: 'web',
        targets: [{ id: 'web1', kind: 'web', label: '线上', url: 'https://prod.example.com', environment: 'production' }],
      },
    })
    const activities: Activity[] = [
      { id: 'a1', ticketId: 'ts-delivery', type: 'comment', actor: 'user', text: 'x'.repeat(300), at: 5000 },
    ]
    const service = makeService(makeStore({ tickets: [ticket], projects: [project], activities }))
    const result = await service.ticketStatus({ ticket: '#22' })
    if (!result.ok || !('ticket' in result)) throw new Error('single expected')
    const status = result as TicketStatus & { ok: true }
    expect(status.deliveryTargets).toEqual([
      { id: 'web1', label: '线上', url: 'https://prod.example.com', status: 'verified', environment: 'production' },
    ])
    expect(status.lastActivity.at).toBe(5000)
    expect(status.lastActivity.text.length).toBeLessThanOrEqual(200)
  })

  it('AC9：recentRounds ≤3、documents ≤20、needsYou.items ≤3，且单票 JSON ≤ 2048 字节', async () => {
    const nodeHistory: NodeRound[] = []
    for (let i = 1; i <= 9; i++) nodeHistory.push(round('req-review', i, { summary: '历史摘要 ' + i + ' ' + '字'.repeat(200) }))
    const ticket = makeTicket({
      id: 'ts-bounds', number: 23, description: Array.from({ length: 40 }, (_, i) => 'docs/doc-' + i + '.md').join(' '),
      nodeSessions: {
        'req-review': { agentName: 'a', sessionId: 's-latest', startedAt: 9999, round: 10, state: 'running', summary: '最新摘要 ' + '字'.repeat(500) },
      },
      nodeHistory,
      openQuestions: [1, 2, 3, 4, 5].map((i) => ({ id: 'q' + i, question: '问题 ' + i + ' ' + '长'.repeat(100), blocking: true })),
      updatedAt: 9999,
    })
    const service = makeService(makeStore({ tickets: [ticket] }))
    const result = await service.ticketStatus({ ticket: '#23' })
    if (!result.ok || !('ticket' in result)) throw new Error('single expected')
    const status = result as TicketStatus & { ok: true }
    expect(status.recentRounds.length).toBeLessThanOrEqual(3)
    expect(status.documents.length).toBeLessThanOrEqual(20)
    expect(status.needsYou?.items.length ?? 0).toBeLessThanOrEqual(3)
    expect(status.round?.summary?.length ?? 0).toBeLessThanOrEqual(300)
    expect(Buffer.byteLength(JSON.stringify(status), 'utf8')).toBeLessThanOrEqual(2048)
  })

  it('列表模式：needs_you 只返回有未读 needsYou 的票，按 updatedAt 倒序，受 limit 约束', async () => {
    const needs = [0, 1, 2].map((i) => makeTicket({
      id: 'list-needs-' + i, number: 30 + i, title: '需要你 ' + i, updatedAt: 1000 + i,
      waitReason: 'waiting_human', openQuestions: [{ id: 'q-' + i, question: '请回答', blocking: true }],
    }))
    const quiet = makeTicket({ id: 'list-quiet', number: 40, title: '不需要你', updatedAt: 9999, status: 'dev' })
    const service = makeService(makeStore({ tickets: [...needs, quiet] }))
    const list = await service.ticketStatus({ filter: 'needs_you' })
    expect(list.ok).toBe(true)
    if (!list.ok || !('tickets' in list)) throw new Error('list expected')
    expect(list.count).toBe(3)
    expect(list.tickets.map((ticket) => ticket.ticket.id)).toEqual(['list-needs-2', 'list-needs-1', 'list-needs-0'])
    const limited = await service.ticketStatus({ filter: 'needs_you', limit: 1 })
    if (!limited.ok || !('tickets' in limited)) throw new Error('list expected')
    expect(limited.tickets).toHaveLength(1)
    const invalid = await service.ticketStatus({ filter: 'bogus' })
    expect(invalid.ok).toBe(false)
  })

  it('列表模式 filter running / waiting_human / open 与 project 过滤', async () => {
    const running = makeTicket({
      id: 'f-running', number: 50, updatedAt: 5, status: 'req-review',
      nodeSessions: { 'req-review': { agentName: 'a', sessionId: 'sr', startedAt: 10, round: 1, state: 'running' } },
    })
    const waiting = makeTicket({ id: 'f-wait', number: 51, updatedAt: 6, waitReason: 'waiting_human' })
    const done = makeTicket({ id: 'f-done', number: 52, updatedAt: 7, status: 'done' })
    const otherProject = makeTicket({ id: 'f-other', number: 53, updatedAt: 8, projectId: 'p2', waitReason: 'waiting_human' })
    const service = makeService(makeStore({
      projects: [makeProject(), makeProject({ id: 'p2', name: '项目二' })],
      tickets: [running, waiting, done, otherProject],
    }))
    const run = await service.ticketStatus({ filter: 'running' })
    if (!run.ok || !('tickets' in run)) throw new Error('list expected')
    expect(run.tickets.map((s) => s.ticket.id)).toEqual(['f-running'])
    const wait = await service.ticketStatus({ filter: 'waiting_human', project: '项目一' })
    if (!wait.ok || !('tickets' in wait)) throw new Error('list expected')
    expect(wait.tickets.map((s) => s.ticket.id)).toEqual(['f-wait'])
    const open = await service.ticketStatus({ filter: 'open' })
    if (!open.ok || !('tickets' in open)) throw new Error('list expected')
    expect(open.tickets.map((s) => s.ticket.id)).not.toContain('f-done')
  })
})

describe('navigate 校验与失败码（无客户端 / 无等待）', () => {
  const ticket = makeTicket({
    id: 'nav-ticket', number: 15, title: '导航测试', projectId: 'p1',
    description: 'docs/a.md',
    nodeSessions: {
      'req-review': { agentName: 'a', sessionId: 's1', startedAt: 2000, round: 2, state: 'running' },
    },
    nodeHistory: [round('req-review', 1)],
  })
  const state = makeStore({ tickets: [ticket] })
  const service = makeService(state)

  it('非白名单动作 → forbidden，带 PRD 文案；无 action → invalid_params', async () => {
    for (const action of ['accept', 'approve', 'merge', 'dispatch', 'move', 'mark_read']) {
      const result = await service.navigate({ action, ticket: '#15' }, { waitMs: 20 })
      expect(result.ok).toBe(false)
      expect(result.applied).toBe(false)
      expect(result.error?.code).toBe('forbidden')
      expect(result.error?.message).toContain('授权类 / 写操作只能由用户在工作台完成')
    }
    const missing = await service.navigate({}, { waitMs: 20 })
    expect(missing.error?.code).toBe('invalid_params')
  })

  it('open_ticket 缺 ticket / open_document 缺 document / open_board 坏 view → invalid_params', async () => {
    expect((await service.navigate({ action: 'open_ticket' }, { waitMs: 20 })).error?.code).toBe('invalid_params')
    expect((await service.navigate({ action: 'open_document', ticket: '#15' }, { waitMs: 20 })).error?.code).toBe('invalid_params')
    expect((await service.navigate({ action: 'open_board', view: 'grid' }, { waitMs: 20 })).error?.code).toBe('invalid_params')
    expect((await service.navigate({ action: 'open_round', ticket: '#15', round: 0 }, { waitMs: 20 })).error?.code).toBe('invalid_params')
  })

  it('ticket_not_found / ticket_archived', async () => {
    const missing = await service.navigate({ action: 'open_ticket', ticket: '#9999' }, { waitMs: 20 })
    expect(missing.error?.code).toBe('ticket_not_found')
    const archivedState = makeStore({ tickets: [makeTicket({ number: 99, archived: true })] })
    const archived = await makeService(archivedState).navigate({ action: 'open_ticket', ticket: '99' }, { waitMs: 20 })
    expect(archived.error?.code).toBe('ticket_archived')
  })

  it('open_round 按节点标题找到轮次；不存在的轮次给 round_not_found + candidates', async () => {
    const found = await agentNavigate(service, { action: 'open_round', ticket: '#15', node: '需求评审', round: 1 })
    expect(found.ok).toBe(true)
    expect(found.view?.round).toEqual({ node: 'req-review', round: 1, state: 'settled', label: ROUND_STATE_LABEL.settled })
    expect(found.view?.detail).toBe(true)

    const latest = await agentNavigate(service, { action: 'open_round', ticket: '#15' })
    expect(latest.view?.round?.round).toBe(2)

    const missingRound = await service.navigate({ action: 'open_round', ticket: '#15', node: 'req-review', round: 3 }, { waitMs: 20 })
    expect(missingRound.error?.code).toBe('round_not_found')
    expect(missingRound.error?.message).toContain('有第 1、2 轮')
    expect(missingRound.error?.candidates).toEqual([
      { node: 'req-review', round: 1 },
      { node: 'req-review', round: 2 },
    ])

    const unknownNode = await service.navigate({ action: 'open_round', ticket: '#15', node: '不存在节点' }, { waitMs: 20 })
    expect(unknownNode.error?.code).toBe('round_not_found')
  })

  it('open_document：index / href 命中同一文件；交付 URL 可开；/etc/passwd 与任意 URL → document_not_found', async () => {
    const byIndex = await agentNavigate(service, { action: 'open_document', ticket: '#15', document: '0' })
    const byHref = await agentNavigate(service, { action: 'open_document', ticket: '#15', document: 'docs/a.md' })
    expect(byIndex.view?.document).toMatchObject({ href: 'docs/a.md', openedAs: 'preview' })
    expect(byHref.view?.document).toEqual(byIndex.view?.document)

    const badPath = await service.navigate({ action: 'open_document', ticket: '#15', document: '/etc/passwd' }, { waitMs: 20 })
    expect(badPath.error?.code).toBe('document_not_found')
    const badUrl = await service.navigate({ action: 'open_document', ticket: '#15', document: 'https://example.com' }, { waitMs: 20 })
    expect(badUrl.error?.code).toBe('document_not_found')
  })

  it('open_inbox：event 命中 / 不存在 / 不属于项目 → event_not_found', async () => {
    const tick = makeTicket({ id: 'ev-ticket', number: 60, projectId: 'p1' })
    const inbox: InboxEvent[] = [
      { id: 'ev-1', type: 'user_action_required', ticketId: 'ev-ticket', projectId: 'p1', actor: 'host', detail: '待你决定', createdAt: 1, read: false },
      { id: 'ev-2', type: 'user_action_required', ticketId: 'other-ticket', projectId: 'p2', actor: 'host', detail: '别项目', createdAt: 2, read: false },
    ]
    const svc = makeService(makeStore({
      projects: [makeProject(), makeProject({ id: 'p2', name: '项目二' })],
      tickets: [tick],
      inbox,
    }))
    const hit = await agentNavigate(svc, { action: 'open_inbox', event: 'ev-1' })
    expect(hit.view).toMatchObject({ tab: 'inbox', event: { id: 'ev-1' } })
    const notFound = await svc.navigate({ action: 'open_inbox', event: 'nope' }, { waitMs: 20 })
    expect(notFound.error?.code).toBe('event_not_found')
    const wrongProject = await svc.navigate({ action: 'open_inbox', event: 'ev-2', project: '项目一' }, { waitMs: 20 })
    expect(wrongProject.error?.code).toBe('event_not_found')
  })

  it('open_board：ticket 不属于目标项目 → ticket_not_in_project；ticket 高亮 + view 取值', async () => {
    const other = makeTicket({ id: 'board-other', number: 70, projectId: 'p2', title: '别项目票' })
    const svc = makeService(makeStore({
      projects: [makeProject(), makeProject({ id: 'p2', name: '项目二' })],
      tickets: [other],
    }))
    const bad = await svc.navigate({ action: 'open_board', ticket: '70', project: 'p1' }, { waitMs: 20 })
    expect(bad.error?.code).toBe('ticket_not_in_project')
    const ok = await agentNavigate(svc, { action: 'open_board', ticket: '70', view: 'list' })
    expect(ok.view).toMatchObject({ tab: 'board', highlightTicket: 'board-other', boardView: 'list' })
    expect(ok.ticket?.id).toBe('board-other')
  })
})

describe('navigate 投递 / 结算 / 幂等（agent 路径）', () => {
  const ticket = makeTicket({
    id: 'n-ticket', number: 15, title: '导航投递', projectId: 'p1', description: 'docs/a.md',
    nodeSessions: { 'req-review': { agentName: 'a', sessionId: 's1', startedAt: 2000, round: 1, state: 'running' } },
  })
  const state = makeStore({ tickets: [ticket] })

  it('完整握手：next 拿 intent → ack → result applied:true / panel / view / status', async () => {
    const service = makeService(state)
    const result = await agentNavigate(service, { action: 'open_ticket', ticket: '#15' })
    expect(result).toMatchObject({
      ok: true, applied: true, source: 'agent', action: 'open_ticket', panel: 'sidebar',
      projectSwitched: false, view: { tab: 'board', detail: true },
      ticket: { id: 'n-ticket', number: 15 }, status: { execution: { kind: 'running' } },
    })
    expect(result.navId).toMatch(/^nav_/)
  })

  it('没有任何客户端的超时 → client_timeout；有窗口但无 ack 也 client_timeout', async () => {
    const service = makeService(state)
    const result = await service.navigate({ action: 'open_ticket', ticket: '#15' }, { waitMs: 60 })
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('client_timeout')
    expect(result.error?.message).toContain('没有可用的 DSH 窗口')

    const waiting = service.nextNavigation({ clientId: 'idle-client', shell: 'sidebar', waitMs: 300 })
    const noAck = await service.navigate({ action: 'open_ticket', ticket: '#15' }, { waitMs: 100 })
    expect(noAck.error?.code).toBe('client_timeout')
    const timedOut = await waiting
    expect(timedOut.ok).toBe(true)
  })

  it('被选客户端 1.5s（测试 20ms）不 ack → 改投另一个客户端；panel 用最终 ack 者', async () => {
    const service = createAlflowWorkbenchService({ snapshot: async () => ({ state, revision: 7 }), offerTimeoutMs: 20 })
    const first = service.nextNavigation({ clientId: 'slow-a', focused: true, visible: true, shell: 'sidebar', waitMs: 1000 })
    const second = service.nextNavigation({ clientId: 'fast-b', shell: 'workbench', panelMounted: true, waitMs: 1000 })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const navigating = service.navigate({ action: 'open_ticket', ticket: '#15' }, { waitMs: 1000 })
    const firstIntent = await first
    if (!firstIntent.ok || !firstIntent.intent) throw new Error('first should get intent')
    const secondIntent = await second
    if (!secondIntent.ok || !secondIntent.intent) throw new Error('second should get intent')
    expect(secondIntent.intent.navId).toBe(firstIntent.intent.navId)
    const acked = await service.ackNavigation({ navId: firstIntent.intent.navId, ok: true, clientId: 'fast-b' })
    const result = await navigating
    expect(acked.ok).toBe(true)
    expect(result.panel).toBe('workbench')
    expect(result.applied).toBe(true)
  })

  it('旧壳（workbench）面板没打开 → panel_unavailable（带 hint）', async () => {
    const service = makeService(state)
    const pendingNext = service.nextNavigation({ clientId: 'old-shell', shell: 'workbench', panelMounted: false, waitMs: 200 })
    const result = await service.navigate({ action: 'open_ticket', ticket: '#15' }, { waitMs: 500 })
    expect(result.error?.code).toBe('panel_unavailable')
    expect(result.error?.hint).toContain('请先打开 AlFlow 工作台')
    await pendingNext
  })

  it('ack ok:false → apply_failed；已结算 navId 再 ack 返回同一结算结果（幂等）', async () => {
    const service = makeService(state)
    const navigating = service.navigate({ action: 'open_ticket', ticket: '#15' }, { waitMs: 500 })
    const next = await service.nextNavigation({ clientId: 'c1', shell: 'sidebar', waitMs: 500 })
    if (!next.ok || !next.intent) throw new Error('intent expected')
    const failed = await service.ackNavigation({ navId: next.intent.navId, ok: false, error: '页面组件崩了' })
    expect(failed.ok).toBe(false)
    expect(failed.applied).toBe(false)
    expect(failed.error?.code).toBe('apply_failed')
    expect(failed.error?.message).toBe('页面组件崩了')
    expect((await navigating).error?.code).toBe('apply_failed')

    const again = await service.ackNavigation({ navId: next.intent.navId, ok: true })
    expect(again.ok).toBe(false)
    expect(again.error?.code).toBe('apply_failed')
  })

  it('同一 navId 重复 ack 成功 → 返回同一结算结果', async () => {
    const service = makeService(state)
    const navigating = service.navigate({ action: 'open_ticket', ticket: '#15' }, { waitMs: 500 })
    const next = await service.nextNavigation({ clientId: 'c2', shell: 'sidebar', waitMs: 500 })
    if (!next.ok || !next.intent) throw new Error('intent expected')
    const first = await service.ackNavigation({ navId: next.intent.navId, ok: true })
    const second = await service.ackNavigation({ navId: next.intent.navId, ok: true })
    expect(second).toEqual(first)
    await navigating
  })

  it('UI 路径：navigate(source:ui) 返回 applied:false 的意图；ack 后 applied:true 且 source=ui', async () => {
    const service = makeService(state)
    const started = await service.navigate({ action: 'open_ticket', ticket: '#15' }, { source: 'ui', clientId: 'ui-1' })
    expect(started).toMatchObject({ ok: true, applied: false, source: 'ui', view: { tab: 'board', detail: true } })
    expect(started.navId).toMatch(/^nav_/)
    expect(started.status?.execution.kind).toBe('running')
    const acked = await service.ackNavigation({ navId: started.navId, ok: true, clientId: 'ui-1' })
    expect(acked).toMatchObject({ ok: true, applied: true, source: 'ui' })
    const again = await service.ackNavigation({ navId: started.navId, ok: true })
    expect(again.ok).toBe(true)
  })

  it('projectSwitched：客户端当前项目与目标项目不同 → true', async () => {
    const service = makeService(state)
    const result = await agentNavigate(service, { action: 'open_ticket', ticket: '#15' }, { projectId: 'p2' })
    expect(result.projectSwitched).toBe(true)
    const same = await agentNavigate(service, { action: 'open_ticket', ticket: '#15' }, { projectId: 'p1' })
    expect(same.projectSwitched).toBe(false)
  })

  it('零写入：导航与状态读取前后 store 不变（revision 不变）', async () => {
    const before = JSON.stringify(state)
    const service = makeService(state)
    await agentNavigate(service, { action: 'open_ticket', ticket: '#15' })
    await agentNavigate(service, { action: 'open_board' })
    await agentNavigate(service, { action: 'open_inbox' })
    await agentNavigate(service, { action: 'open_round', ticket: '#15' })
    await agentNavigate(service, { action: 'open_document', ticket: '#15', document: '0' })
    await service.ticketStatus({ ticket: '#15' })
    await service.ticketStatus({ filter: 'open' })
    const after = JSON.stringify(state)
    expect(after).toBe(before)
  })

  it('F1：成功结果带目标 projectId / workspaceId（source:ui 与 ack 均一致）', async () => {
    const p2 = makeProject({ id: 'p2', name: '项目二', workspaceId: 'ws-2' })
    const other = makeTicket({ id: 'ws-ticket', number: 150, title: '跨项目票', projectId: 'p2' })
    const svc = makeService(makeStore({ projects: [makeProject(), p2], tickets: [other] }))

    const board = await svc.navigate({ action: 'open_board', project: 'p2' }, { source: 'ui' })
    expect(board.ok).toBe(true)
    expect(board.projectId).toBe('p2')
    expect(board.workspaceId).toBe('ws-2')
    const boardAck = await svc.ackNavigation({ navId: board.navId, ok: true, clientId: 'ui-f1' })
    expect(boardAck.projectId).toBe('p2')
    expect(boardAck.workspaceId).toBe('ws-2')

    const opened = await svc.navigate({ action: 'open_ticket', ticket: '#150' }, { source: 'ui' })
    expect(opened.projectId).toBe('p2')
    expect(opened.workspaceId).toBe('ws-2')
    const openedAck = await svc.ackNavigation({ navId: opened.navId, ok: true })
    expect(openedAck.projectId).toBe('p2')
    expect(openedAck.workspaceId).toBe('ws-2')
  })

  it('F2：单客户端无 waiter 并发两次导航 → FIFO 两条都投递（不覆盖），两个都 applied:true', async () => {
    const service = createAlflowWorkbenchService({ snapshot: async () => ({ state, revision: 7 }) })
    const idle = await service.nextNavigation({ clientId: 'one-client', shell: 'sidebar', waitMs: 50 })
    expect(idle).toEqual({ ok: true, intent: null })

    const firstNav = service.navigate({ action: 'open_ticket', ticket: '#15' }, { waitMs: 1500 })
    const secondNav = service.navigate({ action: 'open_board' }, { waitMs: 1500 })
    // 等两个 navigate 进入 pending 并完成投递：此时客户端没有 waiter（两次长轮询之间）。
    await new Promise((resolve) => setTimeout(resolve, 20))
    const firstNext = await service.nextNavigation({ clientId: 'one-client', shell: 'sidebar', waitMs: 500 })
    expect(firstNext.ok).toBe(true)
    if (!firstNext.ok || !firstNext.intent) throw new Error('first intent expected')
    expect((await service.ackNavigation({ navId: firstNext.intent.navId, ok: true })).applied).toBe(true)

    const secondNext = await service.nextNavigation({ clientId: 'one-client', shell: 'sidebar', waitMs: 500 })
    expect(secondNext.ok).toBe(true)
    if (!secondNext.ok || !secondNext.intent) throw new Error('second intent expected')
    expect((await service.ackNavigation({ navId: secondNext.intent.navId, ok: true })).applied).toBe(true)

    const [first, second] = await Promise.all([firstNav, secondNav])
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(first.applied).toBe(true)
    expect(second.applied).toBe(true)
    expect(new Set([first.navId, second.navId]).size).toBe(2)
    expect(new Set([firstNext.intent.action, secondNext.intent.action])).toEqual(new Set(['open_ticket', 'open_board']))
  })

  it('F3：navigate / ticketStatus 内部异常 → ok:false + service_unavailable（不抛）', async () => {
    const broken = createAlflowWorkbenchService({
      snapshot: async () => ({ state, revision: 7 }),
      localDeviceId: async () => { throw new Error('identity unreadable') },
    })
    const nav = await broken.navigate({ action: 'open_ticket', ticket: '#15' }, { waitMs: 50 })
    expect(nav.ok).toBe(false)
    expect(nav.applied).toBe(false)
    expect(nav.error?.code).toBe('service_unavailable')
    expect(nav.error?.message).toContain('AlFlow 页面操作服务内部错误')
    expect(nav.error?.message).toContain('identity unreadable')
    expect(nav.navId).toMatch(/^nav_/)
    expect(nav.action).toBe('open_ticket')
    expect(nav.source).toBe('agent')

    const status = await broken.ticketStatus({ ticket: '#15' })
    expect(status.ok).toBe(false)
    if (!status.ok) expect(status.error.code).toBe('service_unavailable')

    const brokenSnapshot = createAlflowWorkbenchService({
      snapshot: async () => { throw new Error('store down') },
    })
    const snapshotFailed = await brokenSnapshot.ticketStatus({ ticket: '#15' })
    expect(snapshotFailed.ok).toBe(false)
    if (!snapshotFailed.ok) expect(snapshotFailed.error.code).toBe('service_unavailable')
  })

  it('G3：ack ok:true 的 warnings → 逐条 ≤120 字并透传到最终 result（重复 ack 幂等）', async () => {
    const service = makeService(state)
    const started = await service.navigate({ action: 'open_board' }, { source: 'ui', clientId: 'ui-w' })
    const acked = await service.ackNavigation({
      navId: started.navId,
      ok: true,
      clientId: 'ui-w',
      warnings: [' 未切换项目：仍在「项目一」 ', '', 'x'.repeat(200)],
    })
    expect(acked.ok).toBe(true)
    expect(acked.applied).toBe(true)
    expect(acked.warnings).toHaveLength(2)
    expect(acked.warnings?.[0]).toBe('未切换项目：仍在「项目一」')
    expect(acked.warnings?.[1]?.length).toBeLessThanOrEqual(120)
    const again = await service.ackNavigation({ navId: started.navId, ok: true, warnings: ['改后'] })
    expect(again).toEqual(acked)

    const failedStart = await service.navigate({ action: 'open_board' }, { source: 'ui' })
    const failed = await service.ackNavigation({ navId: failedStart.navId, ok: false, error: 'boom', warnings: ['ignored'] })
    expect(failed.ok).toBe(false)
    expect(failed.error?.code).toBe('apply_failed')
    expect(failed.warnings).toBeUndefined()
  })
})

describe('ui.navigate.next 长轮询等待上限（DSH Desktop 官方更新 update-tasks lock 10s 排空）', () => {
  it('DEFAULT_NEXT_WAIT_MS / MAX_NEXT_WAIT_MS 都 ≤ 5000，且默认值不超过上限', () => {
    // DSH Desktop 安装官方更新前 update-tasks lock 以 10s 为上限排空全部在途 /api 请求；
    // 客户端入口层常驻的这条长轮询必须远小于 10s，否则官方更新报 task inspection timed out 永远装不上。
    expect(MAX_NEXT_WAIT_MS).toBeLessThanOrEqual(5000)
    expect(DEFAULT_NEXT_WAIT_MS).toBeLessThanOrEqual(MAX_NEXT_WAIT_MS)
    expect(MAX_NEXT_WAIT_MS).toBe(5000)
    expect(DEFAULT_NEXT_WAIT_MS).toBe(5000)
  })

  it('客户端传 waitMs: 30000 → nextNavigation 最多挂起 5s：4999ms 仍未返回，5000ms 返回 intent:null', async () => {
    vi.useFakeTimers()
    try {
      const service = makeService(makeStore())
      const startedAt = Date.now()
      let settled = false
      const pending = service.nextNavigation({ clientId: 'greedy-client', shell: 'sidebar', waitMs: 30000 })
      void pending.then(() => { settled = true })
      await vi.advanceTimersByTimeAsync(4999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await expect(pending).resolves.toEqual({ ok: true, intent: null })
      expect(settled).toBe(true)
      expect(Date.now() - startedAt).toBe(5000)
      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('fitStatusBudget（AC9 预算）', () => {
  it('超过 2048 字节时收缩文本并丢尾部文档，仍保留核心字段', () => {
    const big: TicketStatus = {
      ticket: { id: 'x', number: 1, title: '标题', projectId: 'p', projectName: '项目', archived: false },
      node: { id: 'n', title: '节点', isGate: false, approvalByUser: false },
      phase: 'active',
      execution: { kind: 'running', label: '运行中', detail: '执行中' },
      recentRounds: [1, 2, 3].map((i) => ({ node: 'n', round: i, label: '已完成', at: i, summary: '长'.repeat(200) })),
      progress: { stepsDone: 0, stepsTotal: 1 },
      documents: Array.from({ length: 20 }, (_, i) => ({ index: i, href: 'docs/' + '很长的文件名称'.repeat(5) + i + '.md', title: '文档 ' + i, source: 'description' as const })),
      deliveryTargets: [],
      lastActivity: { type: 'comment', at: 1, text: '长'.repeat(200) },
      updatedAt: 1,
      version: 1,
    }
    expect(Buffer.byteLength(JSON.stringify(big), 'utf8')).toBeGreaterThan(2048)
    const fitted = fitStatusBudget(big)
    expect(Buffer.byteLength(JSON.stringify(fitted), 'utf8')).toBeLessThanOrEqual(2048)
    expect(fitted.ticket.id).toBe('x')
    expect(fitted.execution.kind).toBe('running')
    expect(fitted.documents.length).toBeLessThan(20)
  })
})

describe('ticketBindingOf（item ↔ ticket 绑定键）', () => {
  it('固定 kind/source 与 ticket 的四个字段', () => {
    expect(ticketBindingOf({ id: 't1', projectId: 'p1', number: 15, title: 'x' })).toEqual({
      kind: 'alflow-ticket', ticketId: 't1', projectId: 'p1', number: 15, title: 'x', source: 'alflow',
    })
  })
})
