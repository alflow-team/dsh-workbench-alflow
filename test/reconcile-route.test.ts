// #112：宿主对账驱动推进 + 建票即定路线（R0–R5 验收：AC-01–AC-35 中可单元化的部分）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService, ServiceError } from '../src/domain/service'
import { isIntakeBlockedTool, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import { createWorkObligationWorker } from '../src/host/work-obligation-worker'
import type { AgentLike, SubagentsLike } from '../src/host/platform-services'
import type { TicketRouteInput } from '../src/domain/route'
import type { NodeSessionRef, Ticket, TicketRoute, WorkflowDef } from '../src/domain/types'

type AnyTool = { name: string; execute(args: any, exec: any): Promise<any> }
class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, AnyTool>()
  guardFn?: (execution: GuardExecution) => string | undefined
  register(definition: unknown) {
    const tool = definition as AnyTool
    this.registered.set(tool.name, tool)
  }
  guard(guard: (execution: GuardExecution) => string | undefined) {
    this.guardFn = guard
    return () => undefined
  }
}

const flow: WorkflowDef = {
  templateId: 't-route',
  name: 'route flow',
  version: '1',
  steps: [
    { id: 'req-review', title: '需求评审', assigneeRole: 'product_manager' },
    { id: 'ui-design', title: 'UI 设计', assigneeRole: 'ui_designer' },
    { id: 'dev-frontend', title: '前端开发', assigneeRole: 'developer' },
    { id: 'dev-backend', title: '后端开发', assigneeRole: 'developer' },
    { id: 'code-review', title: '代码审查', assigneeRole: 'code_reviewer', gate: true },
    { id: 'qa-testing', title: '质量验收', assigneeRole: 'tester', gate: true },
    { id: 'user-acceptance', title: '待用户验收', approvalBy: 'user', approvalKind: 'acceptance' },
    { id: 'merge', title: '代码合并', assigneeRole: 'developer', opens_pr: true },
    { id: 'pending-release', title: '待发版', awaitingRelease: true },
  ],
  edges: [
    { from: 'req-review', to: 'ui-design' },
    { from: 'req-review', to: 'dev-frontend' },
    { from: 'req-review', to: 'dev-backend' },
    { from: 'ui-design', to: 'dev-frontend' },
    { from: 'ui-design', to: 'dev-backend' },
    { from: 'ui-design', to: 'req-review', kind: 'reject' },
    { from: 'dev-frontend', to: 'code-review' },
    { from: 'dev-backend', to: 'code-review' },
    { from: 'code-review', to: 'dev-frontend', kind: 'reject' },
    { from: 'code-review', to: 'dev-backend', kind: 'reject' },
    { from: 'code-review', to: 'ui-design', kind: 'reject' },
    { from: 'code-review', to: 'req-review', kind: 'reject' },
    { from: 'code-review', to: 'qa-testing' },
    { from: 'qa-testing', to: 'dev-frontend', kind: 'reject' },
    { from: 'qa-testing', to: 'dev-backend', kind: 'reject' },
    { from: 'qa-testing', to: 'ui-design', kind: 'reject' },
    { from: 'qa-testing', to: 'req-review', kind: 'reject' },
    { from: 'qa-testing', to: 'user-acceptance' },
    { from: 'user-acceptance', to: 'merge' },
    { from: 'merge', to: 'pending-release' },
    { from: 'pending-release', to: 'dev-backend', kind: 'reject' },
  ],
}

const bareFlow: WorkflowDef = {
  templateId: 't-bare',
  name: 'bare flow',
  version: '1',
  steps: [
    { id: 'req-review', title: '需求评审', assigneeRole: 'product_manager' },
    { id: 'dev-backend', title: '后端开发', assigneeRole: 'developer' },
    { id: 'code-review', title: '代码审查', assigneeRole: 'code_reviewer', gate: true },
  ],
  edges: [
    { from: 'req-review', to: 'dev-backend' },
    { from: 'dev-backend', to: 'code-review' },
    { from: 'code-review', to: 'dev-backend' },
  ],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string
let bareProjectId: string
let clock: number

const backendRoute = (uiDesign = false): TicketRoute => ({ uiDesign, devKind: 'backend', source: 'create' })

const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-reconcile-'))
  store = createStore(root)
  clock = 2_000_000
  service = new WorkbenchService(store, () => clock)
  await service.importWorkflow(flow)
  await service.importWorkflow(bareFlow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-route' })).id
  bareProjectId = (await service.createProject({ name: 'Bare', defaultWorkflowId: 't-bare' })).id
  await service.setMainSession(projectId, 'main-1', { hostAuthorized: true })
  await service.setMainSession(bareProjectId, 'main-bare', { hostAuthorized: true })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

async function readTicket(id: string) {
  return (await service.read()).state.tickets.find((ticket) => ticket.id === id)!
}
async function readState() {
  return (await service.read()).state
}
async function obligations(id: string) {
  return ((await readState()).obligations ?? []).filter((item) => item.ticketId === id)
}
async function active(id: string, kind?: string) {
  return (await obligations(id)).filter((item) =>
    (item.state === 'pending' || item.state === 'leased' || item.state === 'waiting_user')
    && (!kind || item.kind === kind))
}

/** 建票 + 清空建票时生成的工作项，便于单独测试对账。 */
async function makeTicket(title: string, route: TicketRoute | undefined, extra: Record<string, unknown> = {}) {
  const created = await service.createTicket({
    projectId,
    title,
    creatorSessionId: 'main-1',
    ...(route ? { route: { uiDesign: route.uiDesign, devKind: route.devKind } } : {}),
    ...extra,
  })
  await store.update((state) => { state.obligations = [] })
  return created
}

/** 把票直接放到某节点并写入第 1 轮（默认 completed）；清空旧工作项。 */
async function putAt(ticketId: string, nodeId: string, ref: Partial<NodeSessionRef> = {}, patch: (ticket: any) => void = () => undefined) {
  await store.update((state) => {
    const ticket = state.tickets.find((entry) => entry.id === ticketId)!
    ticket.status = nodeId
    const base: NodeSessionRef = {
      agentName: `t-${ticket.number}-${nodeId}-1`,
      sessionId: `child-${nodeId}`,
      startedAt: clock + 100,
      finishedAt: clock + 200,
      round: 1,
      state: 'settled',
      resultStatus: 'completed',
      ...ref,
    }
    ticket.nodeSessions = { [nodeId]: base }
    patch(ticket)
    state.obligations = (state.obligations ?? []).filter((item) => item.ticketId !== ticketId)
  })
}

async function addTransition(ticketId: string, from: string, to: string, at = clock + 50) {
  await store.update((state) => {
    state.activities.push({
      id: `tr-${from}-${to}-${at}`,
      ticketId,
      type: 'transition',
      from,
      to,
      actor: 'host',
      text: `${from} → ${to}`,
      at,
    })
  })
}

describe('#112 R0 建票即定路线', () => {
  it('AC-01：工具建票不带 route → 422 route_required，不建票、不写活动', async () => {
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    const create = tools.registered.get('alflow_create_ticket')!
    const before = await readState()
    const result = await create.execute({ projectId, title: '没路线' }, exec('main-1'))
    expect(result).toMatchObject({ ok: false, error: { code: 'route_required' } })
    const after = await readState()
    expect(after.tickets).toHaveLength(before.tickets.length)
    expect(after.activities).toHaveLength(before.activities.length)
  })

  it('AC-01 / AC-03：工具显式 route 落盘 source=create，fullstack 顺序链路收敛正确', async () => {
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    const create = tools.registered.get('alflow_create_ticket')!
    const result = await create.execute({
      projectId,
      title: '全栈',
      route: { uiDesign: true, devKind: 'fullstack' },
    }, exec('main-1'))
    expect(result.ok).toBe(true)
    const ticket = await readTicket(result.ticket.id)
    expect(ticket.route).toMatchObject({ uiDesign: true, devKind: 'fullstack', source: 'create' })
    const selected = ticket.workflowEdges.filter((edge) => edge.selected === true)
    const pair = selected.map((edge) => `${edge.from}>${edge.to}`)
    expect(pair).toEqual(expect.arrayContaining(['req-review>ui-design', 'ui-design>dev-frontend', 'dev-frontend>dev-backend', 'dev-backend>code-review']))
    expect(pair).not.toContain('dev-frontend>code-review')
  })

  it('AC-02：子任务不带 route 继承父票路线（source 同父票）', async () => {
    const parent = await service.createTicket({
      projectId,
      title: '父票',
      creatorSessionId: 'main-1',
      route: { uiDesign: true, devKind: 'frontend' },
    })
    const child = await service.createTicket({
      projectId,
      title: '子票',
      parentId: parent.id,
      creatorSessionId: 'main-1',
    })
    expect(child.route).toEqual(parent.route)
    expect(child.route).toMatchObject({ uiDesign: true, devKind: 'frontend', source: 'create' })
  })

  it('AC-03：fullstack 路线评审→设计→前端→后端→代码审查，全程自动推进无需 main', async () => {
    const ticket = await makeTicket('全栈推进', { uiDesign: true, devKind: 'fullstack', source: 'create' })
    const sequence: Array<[string, string]> = [
      ['req-review', 'ui-design'],
      ['ui-design', 'dev-frontend'],
      ['dev-frontend', 'dev-backend'],
      ['dev-backend', 'code-review'],
    ]
    for (const [nodeId, target] of sequence) {
      await putAt(ticket.id, nodeId)
      const result = await service.syncWorkObligations({ now: clock + 1000 })
      expect(result.created).toBe(1)
      const advance = (await active(ticket.id, 'advance'))[0]
      expect(advance).toMatchObject({ targetNodeId: target })
      expect(await active(ticket.id, 'decision')).toHaveLength(0)
    }
  })

  it('AC-04：纯后端路线评审完成直接进 dev-backend，不经过 ui-design', async () => {
    const ticket = await makeTicket('纯后端', backendRoute())
    await putAt(ticket.id, 'req-review')
    await service.syncWorkObligations({ now: clock + 1000 })
    expect((await active(ticket.id, 'advance'))[0]).toMatchObject({ targetNodeId: 'dev-backend' })
    const state = await readState()
    expect(Object.keys(state.tickets.find((entry) => entry.id === ticket.id)?.nodeSessions ?? {})).not.toContain('ui-design')
  })

  it('AC-05 / AC-06：setTicketRoute 更新路线 + 写活动 + 重新收敛；当前节点脱线 → decision 不自动 move', async () => {
    const ticket = await makeTicket('改路线', backendRoute())
    const updated = await service.setTicketRoute(ticket.id, { uiDesign: true, devKind: 'frontend' }, '评审发现需要界面', 'main-1')
    expect(updated.route).toMatchObject({ uiDesign: true, devKind: 'frontend', source: 'changed', reason: '评审发现需要界面' })
    const edge = updated.workflowEdges.find((item) => item.from === 'req-review' && item.to === 'ui-design')
    expect(edge?.selected).toBe(true)
    const old = updated.workflowEdges.find((item) => item.from === 'req-review' && item.to === 'dev-backend')
    expect(old?.selected === true).toBe(false)
    const state = await readState()
    const activity = state.activities.find((item) => item.ticketId === ticket.id && item.text.includes('路线变更'))
    expect(activity?.text).toContain('前：')
    expect(activity?.text).toContain('后：')
    expect(activity?.text).toContain('理由：评审发现需要界面')

    // 把票放到 dev-backend 后改路线为只前端：dev-backend 不在新路线里 → decision，不自动 move。
    await putAt(ticket.id, 'dev-backend')
    const moved = await service.setTicketRoute(ticket.id, { uiDesign: true, devKind: 'frontend' }, '切前端', 'main-1')
    expect(moved.status).toBe('dev-backend')
    const decision = (await active(ticket.id, 'decision'))[0]
    expect(decision?.reason).toContain('当前节点 dev-backend 不在新路线')
  })


  it('AC-07：route 与边 selected 落盘往返保留', async () => {
    const ticket = await makeTicket('落盘', { uiDesign: true, devKind: 'fullstack', source: 'create' })
    const reloaded = new WorkbenchService(createStore(root)).read()
    const state = (await reloaded).state
    const stored = state.tickets.find((entry) => entry.id === ticket.id)!
    expect(stored.route).toEqual(ticket.route)
    expect(stored.workflowEdges.find((edge) => edge.from === 'req-review' && edge.to === 'ui-design')?.selected).toBe(true)
    expect(stored.workflowEdges.find((edge) => edge.from === 'dev-frontend' && edge.to === 'dev-backend')?.selected).toBe(true)
  })
})

describe('#112 安全审查 r1（B-1）：set_ticket_route 调用方 / 项目归属', () => {
  const routeChange: TicketRouteInput = { uiDesign: true, devKind: 'frontend' }

  /** 零副作用快照：票面（含 route / selected 边 / updatedAt）、活动、工作项、收件箱。 */
  async function snapshot() {
    const state = await readState()
    return {
      tickets: JSON.stringify(state.tickets),
      activities: JSON.stringify(state.activities),
      obligations: JSON.stringify(state.obligations ?? []),
      inbox: JSON.stringify(state.inbox),
    }
  }
  function expectZeroSideEffect(
    before: Awaited<ReturnType<typeof snapshot>>,
    after: Awaited<ReturnType<typeof snapshot>>,
  ) {
    expect(after.tickets).toBe(before.tickets)
    expect(after.activities).toBe(before.activities)
    expect(after.obligations).toBe(before.obligations)
    expect(after.inbox).toBe(before.inbox)
  }

  it('B-1：别的项目 main / 绑了他项目票的会话 → ticket_caller_project_mismatch，票 / 边 / 活动 / 工作项零变化', async () => {
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1', 'main-bare', 'bound-p', 'bound-bare', 'node-qa']))
    const setRoute = tools.registered.get('alflow_set_ticket_route')!

    const pTicket = await makeTicket('P 票', backendRoute())
    const qTicket = await service.createTicket({
      projectId: bareProjectId,
      title: 'Q 票',
      creatorSessionId: 'main-bare',
      route: { uiDesign: false, devKind: 'backend' },
    })
    // 绑票会话：bound-p 绑在 P 票上、bound-bare 绑在 Q 票上（同项目允许）。
    await service.bindSession(pTicket.id, 'bound-p', { hostAuthorized: true })
    await service.bindSession(qTicket.id, 'bound-bare', { hostAuthorized: true })

    // ① P 的 main 改 Q 票；② 绑在 P 票上的会话改 Q 票；③ 绑在 Q 票上的会话改 P 票。
    for (const [caller, target] of [
      ['main-1', qTicket.id],
      ['bound-p', qTicket.id],
      ['bound-bare', pTicket.id],
    ] as const) {
      const before = await snapshot()
      const denied = await setRoute.execute({ ticketId: target, route: routeChange, reason: `越权：${caller}` }, exec(caller))
      expect(denied).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
      expectZeroSideEffect(before, await snapshot())
    }

    // 服务层纵深：绕过工具直接调 setTicketRoute，跨项目同样被拒且零副作用。
    const beforeService = await snapshot()
    await expect(service.setTicketRoute(pTicket.id, routeChange, '服务层跨项目', 'main-bare'))
      .rejects.toMatchObject({ code: 'ticket_caller_project_mismatch' })
    expectZeroSideEffect(beforeService, await snapshot())
  })

  it('B-1：无身份 / 仅 parent 信封 → ticket_caller_unidentified，零副作用（工具层 + 服务层）', async () => {
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    const setRoute = tools.registered.get('alflow_set_ticket_route')!
    const ticket = await makeTicket('无身份', backendRoute())
    const before = await snapshot()

    const noAgent = await setRoute.execute({ ticketId: ticket.id, route: routeChange, reason: '无身份' }, exec())
    expect(noAgent).toMatchObject({ ok: false, error: { code: 'ticket_caller_unidentified' } })
    const parentOnly = await setRoute.execute(
      { ticketId: ticket.id, route: routeChange, reason: '仅 parent 信封' },
      { parent: { tool: 'run_code' }, signal: new AbortController().signal },
    )
    expect(parentOnly).toMatchObject({ ok: false, error: { code: 'ticket_caller_unidentified' } })
    await expect(service.setTicketRoute(ticket.id, routeChange, '服务层无身份')).rejects.toMatchObject({ code: 'ticket_caller_unidentified' })
    expectZeroSideEffect(before, await snapshot())
  })

  it('B-1：本项目 main 改本项目票 → 放行，活动记 actorSessionId 与 main 来源', async () => {
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    const setRoute = tools.registered.get('alflow_set_ticket_route')!
    const ticket = await makeTicket('本项目 main', backendRoute())
    const ok = await setRoute.execute({ ticketId: ticket.id, route: routeChange, reason: '本项目 main 改' }, exec('main-1'))
    expect(ok.ok).toBe(true)
    expect(ok.ticket.route).toMatchObject({ uiDesign: true, devKind: 'frontend', source: 'changed', reason: '本项目 main 改' })
    const state = await readState()
    const activity = state.activities.filter((item) => item.ticketId === ticket.id && item.text.includes('路线变更')).pop()
    expect(activity?.actorSessionId).toBe('main-1')
    expect(activity?.text).toContain('（由项目 main 会话 main-1 发起）')
  })

  it('B-1：绑定在本项目票上的编排会话 → 放行，活动来源写明绑票', async () => {
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['bound-p']))
    const setRoute = tools.registered.get('alflow_set_ticket_route')!
    const ticket = await makeTicket('绑票会话改路线', backendRoute())
    await service.bindSession(ticket.id, 'bound-p', { hostAuthorized: true })
    const before = (await readState()).activities.length
    const ok = await setRoute.execute({ ticketId: ticket.id, route: routeChange, reason: '绑票会话改' }, exec('bound-p'))
    expect(ok.ok).toBe(true)
    const state = await readState()
    const activity = state.activities
      .slice(before)
      .find((item) => item.ticketId === ticket.id && item.text.includes('路线变更'))
    expect(activity?.actorSessionId).toBe('bound-p')
    expect(activity?.text).toContain(`（由绑定在 #${ticket.number} 的会话 bound-p 发起）`)
  })

  it('B-1：节点子代理被 guard 挡住且无该工具；归档项目 / 归档票 → 拒绝且零副作用', async () => {
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    const setRoute = tools.registered.get('alflow_set_ticket_route')!

    // 节点子代理不在 main 集合：guard 挡住；该工具仍在澄清阶段禁用清单里。
    expect(tools.guardFn!({ name: 'alflow_set_ticket_route', agent: { sessionId: 'node-qa' } })).toMatch(/只能由项目的 main 会话/)
    expect(tools.guardFn!({ name: 'alflow_set_ticket_route', agent: { sessionId: 'main-1' } })).toBeUndefined()
    expect(isIntakeBlockedTool('alflow_set_ticket_route')).toBe(true)

    const ticket = await makeTicket('归档项目票', backendRoute())
    // 绕过 guard 直接 execute：节点子代理既不是项目 main 也没绑定票 → mismatch，零副作用。
    const beforeDirect = await snapshot()
    const direct = await setRoute.execute({ ticketId: ticket.id, route: routeChange, reason: '节点子代理' }, exec('node-qa'))
    expect(direct).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
    expectZeroSideEffect(beforeDirect, await snapshot())

    await service.setProjectArchived(projectId, true)
    const beforeArchived = await snapshot()
    const archivedProject = await setRoute.execute({ ticketId: ticket.id, route: routeChange, reason: '归档项目' }, exec('main-1'))
    expect(archivedProject).toMatchObject({ ok: false, error: { code: 'project_archived' } })
    expectZeroSideEffect(beforeArchived, await snapshot())

    await service.setProjectArchived(projectId, false)
    await store.update((state) => {
      state.tickets.find((item) => item.id === ticket.id)!.archived = true
    })
    const beforeArchivedTicket = await snapshot()
    const archivedTicket = await setRoute.execute({ ticketId: ticket.id, route: routeChange, reason: '归档票' }, exec('main-1'))
    expect(archivedTicket).toMatchObject({ ok: false, error: { code: 'ticket_archived' } })
    expectZeroSideEffect(beforeArchivedTicket, await snapshot())
  })

  it('B-1 同批：create_ticket / create_subtask 的 route 入参不可跨项目（零写入）；本项目绑票会话显式 route 允许', async () => {
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1', 'main-bare', 'bound-q', 'bound-p']))
    const createTicket = tools.registered.get('alflow_create_ticket')!
    const createSubtask = tools.registered.get('alflow_create_subtask')!

    // 别的项目 main 带 route 在 P 建票 → 拒绝，不建票 / 不写活动。
    const beforeCreate = await snapshot()
    const deniedCreate = await createTicket.execute(
      { projectId, title: '越权路线建票', route: routeChange },
      exec('main-bare'),
    )
    expect(deniedCreate).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
    expectZeroSideEffect(beforeCreate, await snapshot())

    // 绑在 Q 票上的会话带显式 route 在 P 建子任务 → 拒绝，不建子票。
    const qTicket = await service.createTicket({
      projectId: bareProjectId,
      title: 'Q 绑定票',
      creatorSessionId: 'main-bare',
      route: { uiDesign: false, devKind: 'backend' },
    })
    await service.bindSession(qTicket.id, 'bound-q', { hostAuthorized: true })
    const parent = await makeTicket('P 父票', backendRoute())
    const beforeSub = await snapshot()
    const deniedSub = await createSubtask.execute(
      { parentTicketId: parent.id, title: '越权子票', route: routeChange },
      exec('bound-q'),
    )
    expect(deniedSub).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
    expectZeroSideEffect(beforeSub, await snapshot())
    const deniedSubByOtherMain = await createSubtask.execute(
      { parentTicketId: parent.id, title: '越权子票 2', route: routeChange },
      exec('main-bare'),
    )
    expect(deniedSubByOtherMain).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })

    // 同项目绑票会话显式 route 建子任务：允许，route 按传入值（source=create）。
    const pOther = await service.createTicket({
      projectId,
      title: 'P 另一票',
      creatorSessionId: 'main-1',
      route: { uiDesign: false, devKind: 'backend' },
    })
    await service.bindSession(pOther.id, 'bound-p', { hostAuthorized: true })
    const allowed = await createSubtask.execute(
      { parentTicketId: parent.id, title: '同项目显式路线子票', route: routeChange },
      exec('bound-p'),
    )
    expect(allowed.ok).toBe(true)
    expect(allowed.ticket.route).toMatchObject({ uiDesign: true, devKind: 'frontend', source: 'create' })
  })

  it('B-1：改路线只收口本票当前节点旧 advance；路由内 held 与其它票工作项不被误关', async () => {
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    const setRoute = tools.registered.get('alflow_set_ticket_route')!
    const held = await service.createTicket({
      projectId,
      title: 'route 内 held',
      creatorSessionId: 'main-1',
      autoDispatch: false,
      route: { uiDesign: false, devKind: 'backend' },
    })
    const other = await service.createTicket({
      projectId,
      title: '另一票 held',
      creatorSessionId: 'main-1',
      autoDispatch: false,
      route: { uiDesign: false, devKind: 'backend' },
    })
    expect(await active(held.id, 'held')).toHaveLength(1)
    const otherBefore = JSON.stringify(await obligations(other.id))
    const ok = await setRoute.execute(
      { ticketId: held.id, route: routeChange, reason: '节点仍在路线内' },
      exec('main-1'),
    )
    expect(ok.ok).toBe(true)
    expect((await readTicket(held.id)).status).toBe('req-review')
    // req-review 仍在新路线内 → held 保持 pending，不被当作旧路线派发项关闭。
    expect(await active(held.id, 'held')).toHaveLength(1)
    expect((await obligations(held.id)).some((item) => item.closedReason === 'route_updated')).toBe(false)
    // 其它票的工作项原样保留。
    expect(JSON.stringify(await obligations(other.id))).toBe(otherBefore)
  })
})

describe('#112 R1 对账驱动推进', () => {
  it('AC-08：开发节点 completed（无 verdict）→ 下一个对账周期自动进 code-review', async () => {
    const ticket = await makeTicket('开发完成', backendRoute())
    await putAt(ticket.id, 'dev-backend')
    await service.syncWorkObligations({ now: clock + 1000 })
    expect((await active(ticket.id, 'advance'))[0]).toMatchObject({ targetNodeId: 'code-review', kind: 'advance' })
    expect((await active(ticket.id, 'decision'))).toHaveLength(0)
  })

  it('AC-09：QA fail 且由 dev-backend 进入 → 按来路打回 dev-backend，活动/工作项写明规则', async () => {
    const ticket = await makeTicket('QA 打回', backendRoute())
    await putAt(ticket.id, 'qa-testing', { verdict: 'fail', resultStatus: 'completed' })
    await addTransition(ticket.id, 'dev-backend', 'qa-testing')
    await service.syncWorkObligations({ now: clock + 1000 })
    const advance = (await active(ticket.id, 'advance'))[0]
    expect(advance).toMatchObject({ targetNodeId: 'dev-backend', verdict: 'fail' })
    expect(advance?.reason).toContain('按来路打回')
    expect(advance?.reason).toContain('候选打回边')
  })

  it('AC-10：QA fail 来路是审查节点 → 按 devKind 沿路线打回 dev-backend', async () => {
    const ticket = await makeTicket('QA 沿路线打回', backendRoute())
    await putAt(ticket.id, 'qa-testing', { verdict: 'fail', resultStatus: 'completed' })
    await addTransition(ticket.id, 'code-review', 'qa-testing')
    await service.syncWorkObligations({ now: clock + 1000 })
    const advance = (await active(ticket.id, 'advance'))[0]
    expect(advance).toMatchObject({ targetNodeId: 'dev-backend', verdict: 'fail' })
    expect(advance?.reason).toContain('沿路线打回')
  })

  it('AC-11：frontend 路线 code-review fail 且来路不可用 → 打回 dev-frontend', async () => {
    const ticket = await makeTicket('前端打回', { uiDesign: true, devKind: 'frontend', source: 'create' })
    await putAt(ticket.id, 'code-review', { verdict: 'fail', resultStatus: 'completed' })
    await service.syncWorkObligations({ now: clock + 1000 })
    const advance = (await active(ticket.id, 'advance'))[0]
    expect(advance).toMatchObject({ targetNodeId: 'dev-frontend', verdict: 'fail' })
    expect(advance?.reason).toContain('沿路线打回')
  })

  it('AC-12：来路与路线都取不到 → decision，reason 列出候选', async () => {
    const created = await service.createTicket({
      projectId: bareProjectId,
      title: '无路可回',
      creatorSessionId: 'main-bare',
      route: { uiDesign: false, devKind: 'backend' },
    })
    await store.update((state) => { state.obligations = [] })
    await store.update((state) => {
      const ticket = state.tickets.find((entry) => entry.id === created.id)!
      ticket.status = 'code-review'
      // 人工构造：没有 reject 边（候选为空）也没有可用来路。
      ticket.workflowEdges = ticket.workflowEdges.map((edge) => ({ ...edge, kind: edge.kind === 'reject' ? 'forward' : edge.kind }))
      ticket.workflowEdges = ticket.workflowEdges.filter((edge) => edge.from !== 'code-review' || edge.to === 'code-review' || edge.to === null)
      ticket.nodeSessions = {
        'code-review': { agentName: 'a', sessionId: 'c', startedAt: clock + 100, finishedAt: clock + 200, round: 1, state: 'settled', resultStatus: 'completed', verdict: 'fail' },
      }
    })
    await service.syncWorkObligations({ now: clock + 1000 })
    const decision = (await active(created.id, 'decision'))[0]
    expect(decision?.reason).toContain('无法沿路线打回')
    expect(decision?.reason).toContain('候选')
  })

  it('AC-13：resultStatus=failed 且限流标记 → recover（不是 advance / 打回），带退避', async () => {
    const ticket = await makeTicket('限流恢复', backendRoute())
    await putAt(ticket.id, 'dev-backend', { resultStatus: 'failed', state: 'settled' }, (item) => {
      item.rateLimit = { nodeId: 'dev-backend', strikes: 1, firstAt: clock + 150, lastAt: clock + 160 }
    })
    await service.syncWorkObligations({ now: clock + 10_000 })
    const recover = (await active(ticket.id, 'recover'))[0]
    expect(recover).toBeTruthy()
    expect(recover?.availableAt).toBeGreaterThan(clock + 10_000)
    expect(await active(ticket.id, 'advance')).toHaveLength(0)
  })

  it('AC-14：存量票停在 code-review、completed、无工作项 → 恰好 1 条 advance；重复对账幂等', async () => {
    const ticket = await makeTicket('存量', backendRoute())
    // 审查 r1 必修：质量门（code-review）completed 必须带显式 verdict='pass' 才能自动推进。
    await putAt(ticket.id, 'code-review', { verdict: 'pass' })
    await service.syncWorkObligations({ now: clock + 1000 })
    expect(await active(ticket.id, 'advance')).toHaveLength(1)
    await service.syncWorkObligations({ now: clock + 2000 })
    await service.syncWorkObligations({ now: clock + 3000 })
    expect(await active(ticket.id, 'advance')).toHaveLength(1)
  })

  it('AC-14 / 审查 r1 必修：gate 节点 completed 无 verdict → decision，不自动跨过质量门；带 verdict=pass 才推进', async () => {
    const blocked = await makeTicket('质量门缺 verdict', backendRoute())
    await putAt(blocked.id, 'code-review')
    const passed = await makeTicket('质量门通过', backendRoute())
    await putAt(passed.id, 'code-review', { verdict: 'pass' })
    await service.syncWorkObligations({ now: clock + 1000 })
    const decision = (await active(blocked.id, 'decision'))[0]
    expect(decision).toBeTruthy()
    expect(decision?.reason).toContain('质量门')
    expect(decision?.reason).toContain("verdict='pass'")
    expect(await active(blocked.id, 'advance')).toHaveLength(0)
    expect(await active(blocked.id, 'dispatch')).toHaveLength(0)
    const advance = (await active(passed.id, 'advance'))[0]
    expect(advance).toMatchObject({ targetNodeId: 'qa-testing' })
  })

  it('AC-15：存量票无 route、当前在 ui-design → 对账补全 fullstack 并写活动，之后不改写', async () => {
    const ticket = await makeTicket('存量推断', backendRoute())
    await putAt(ticket.id, 'ui-design', {}, (item) => { delete item.route })
    await service.syncWorkObligations({ now: clock + 1000 })
    const after = await readTicket(ticket.id)
    expect(after.route).toMatchObject({ uiDesign: true, devKind: 'fullstack', source: 'inferred' })
    const inferredAt = after.route?.changedAt
    const activity = (await readState()).activities.find((item) => item.ticketId === ticket.id && item.text.includes('对账补全路线'))
    expect(activity?.text).toContain('对账补全路线')
    await service.syncWorkObligations({ now: clock + 2000 })
    const again = await readTicket(ticket.id)
    expect(again.route).toEqual(after.route)
    expect(again.route?.changedAt).toBe(inferredAt)
  })

  it('审查 r1 #2：他票的 ui-design / dev-frontend 历史不污染本票路线推断（建票 / 存量 / 打回兜底）', async () => {
    // 票 A 有经过 UI / 前端的完整历史。
    const foreign = await makeTicket('界面票', { uiDesign: true, devKind: 'fullstack', source: 'create' })
    await addTransition(foreign.id, 'req-review', 'ui-design', clock + 10)
    await addTransition(foreign.id, 'ui-design', 'dev-frontend', clock + 20)
    // 票 B：面板 / 服务层建票不带 route，描述为纯后端 —— 只能按自身推断。
    const created = await service.createTicket({
      projectId,
      title: '纯后端接口改造',
      description: '只改服务端 API 与数据库',
      creatorSessionId: 'main-1',
    })
    expect(created.route).toMatchObject({ uiDesign: false, devKind: 'backend', source: 'inferred' })
    await store.update((state) => { state.obligations = [] })
    // 票 C：无 route 的存量票 code-review fail；打回兜底（resolveRejectTarget 内部 inferRoute）
    // 也必须只按本票描述推断 backend，而不是被票 A 的 dev-frontend 历史带成 frontend。
    const legacy = await makeTicket('存量后端修复', backendRoute())
    await putAt(legacy.id, 'code-review', { verdict: 'fail' }, (ticket) => { delete ticket.route })
    await service.syncWorkObligations({ now: clock + 1000 })
    const advance = (await active(legacy.id, 'advance'))[0]
    expect(advance).toMatchObject({ targetNodeId: 'dev-backend', verdict: 'fail' })
    // 本票自己的 transition 历史仍然生效（只按本票过滤，不丢本票数据）：
    // 存量票只有本票 req-review → dev-frontend 的历史 → 推断 frontend（若被票 A 的 ui-design 污染会变成 fullstack）。
    const legacyUi = await makeTicket('存量界面票', { uiDesign: true, devKind: 'fullstack', source: 'create' })
    await addTransition(legacyUi.id, 'req-review', 'dev-frontend', clock + 30)
    await store.update((state) => {
      const ticket = state.tickets.find((entry) => entry.id === legacyUi.id)!
      delete ticket.route
      state.obligations = []
    })
    await service.syncWorkObligations({ now: clock + 2000 })
    expect((await readTicket(legacyUi.id)).route).toMatchObject({ uiDesign: false, devKind: 'frontend', source: 'inferred' })
  })
})

describe('#112 R2 held（autoDispatch=false）', () => {
  it('AC-16：建票 autoDispatch=false → held 项 availableAt=createdAt+10min；到期前不可领取', async () => {
    const ticket = await service.createTicket({
      projectId,
      title: '暂缓派发',
      creatorSessionId: 'main-1',
      autoDispatch: false,
      route: { uiDesign: false, devKind: 'backend' },
    })
    const items = await obligations(ticket.id)
    const held = items.find((item) => item.kind === 'held')
    expect(held).toMatchObject({
      nodeId: 'req-review',
      state: 'pending',
      availableAt: ticket.createdAt + 600_000,
    })
    expect(await service.claimWorkObligation('worker-test', { now: clock + 1 })).toBeUndefined()
    expect(await active(ticket.id, 'held')).toHaveLength(1)
  })

  it('AC-17：第 9 分钟显式派发 → held 项 closedReason=released_by_main，只留 1 条 dispatch', async () => {
    const ticket = await service.createTicket({
      projectId,
      title: '提前派发',
      creatorSessionId: 'main-1',
      autoDispatch: false,
      route: { uiDesign: false, devKind: 'backend' },
    })
    const held = (await active(ticket.id, 'held'))[0]
    expect(held).toBeTruthy()
    await service.queueDispatch({ ticketId: ticket.id, nodeId: 'req-review', actor: 'main', orchestratorSessionId: 'main-1' })
    const all = await obligations(ticket.id)
    expect(all.find((item) => item.id === held!.id)).toMatchObject({ state: 'done', closedReason: 'released_by_main' })
    expect(all.filter((item) => item.kind === 'dispatch' && (item.state === 'pending' || item.state === 'leased'))).toHaveLength(1)
    expect((await readTicket(ticket.id)).autoDispatch).toBeUndefined()
  })

  it('AC-18：到期后领取 held → 转 dispatch，写「main 未在 10 分钟内派发，宿主按默认派发」活动', async () => {
    const ticket = await service.createTicket({
      projectId,
      title: '到期放行',
      creatorSessionId: 'main-1',
      autoDispatch: false,
      route: { uiDesign: false, devKind: 'backend' },
    })
    const due = ticket.createdAt + 600_000
    expect(await service.claimWorkObligation('worker-test', { now: due - 1 })).toBeUndefined()
    const claimed = await service.claimWorkObligation('worker-test', { now: due })
    expect(claimed).toMatchObject({ ticketId: ticket.id, kind: 'dispatch', nodeId: 'req-review', state: 'leased' })
    expect(claimed?.reason).toContain('main 未在 10 分钟内派发，宿主按默认派发')
    const state = await readState()
    expect(state.activities.some((item) => item.ticketId === ticket.id && item.text.includes('main 未在 10 分钟内派发，宿主按默认派发'))).toBe(true)
    expect(state.tickets.find((item) => item.id === ticket.id)?.autoDispatch).toBeUndefined()
  })
})

describe('#112 R2 held 到期竞态（AC-19）', () => {
  type ActivationSpec = Parameters<NonNullable<SubagentsLike['startActivation']>>[0]

  const makeWorker = (activations: ActivationSpec[]) => {
    const parent: AgentLike = { id: 'main-1', status: 'idle', steer() {}, followup() {} }
    return createWorkObligationWorker({
      service,
      getAgents: () => ({
        get: (id: string) => {
          if (id === 'main-1') return parent
          if (id.startsWith('child-')) return { id, status: 'running' as const, steer() {}, followup() {} }
          return undefined
        },
      }),
      getSessionController: () => ({ resolveAgent: async () => ({ agent: parent }) }),
      getSubagents: () => ({
        async startActivation(spec) {
          activations.push(spec)
          return {
            childId: `child-${activations.length}`,
            name: spec.name ?? 'unnamed',
            messageId: 'msg-1',
            result: Promise.resolve({ ok: true }),
            dispose: async () => undefined,
          }
        },
      }),
      now: () => clock,
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
  }

  it('AC-19：到期前 1 秒显式派发 + 到期 worker tick → 只启动 1 个子代理', async () => {
    const ticket = await service.createTicket({
      projectId,
      title: '竞态-显式先到',
      creatorSessionId: 'main-1',
      autoDispatch: false,
      route: { uiDesign: false, devKind: 'backend' },
    })
    const due = ticket.createdAt + 600_000
    const activations: ActivationSpec[] = []
    clock = due - 500
    await service.queueDispatch({ ticketId: ticket.id, nodeId: 'req-review', orchestratorSessionId: 'main-1' })
    const worker = makeWorker(activations)
    clock = due
    await worker.runOnce(1)
    await worker.runOnce(1)
    clock = due + 500
    await expect(service.queueDispatch({ ticketId: ticket.id, nodeId: 'req-review', orchestratorSessionId: 'main-1' }))
      .rejects.toMatchObject({ code: 'node_already_running' })
    worker.dispose()
    expect(activations).toHaveLength(1)
    const after = await readTicket(ticket.id)
    expect(after.nodeSessions?.['req-review']).toMatchObject({ state: 'running', sessionId: 'child-1' })
    expect(after.nodeSessions?.['req-review']?.finishedAt).toBeUndefined()
    expect(after.nodeHistory ?? []).toHaveLength(0)
  })

  it('AC-19：到期 worker tick 先放行 + 到期后 1 秒显式派发 → 只启动 1 个子代理', async () => {
    const ticket = await service.createTicket({
      projectId,
      title: '竞态-自动先到',
      creatorSessionId: 'main-1',
      autoDispatch: false,
      route: { uiDesign: false, devKind: 'backend' },
    })
    const due = ticket.createdAt + 600_000
    const activations: ActivationSpec[] = []
    clock = due
    const worker = makeWorker(activations)
    await worker.runOnce(1)
    // 到期 held 项已被领取并转成 dispatch 执行完毕。
    expect((await obligations(ticket.id)).find((item) => item.dedupeKey.startsWith('held:'))).toMatchObject({
      kind: 'dispatch',
      state: 'done',
    })
    clock = due + 500
    await expect(service.queueDispatch({ ticketId: ticket.id, nodeId: 'req-review', orchestratorSessionId: 'main-1' }))
      .rejects.toMatchObject({ code: 'node_already_running' })
    await worker.runOnce(1)
    worker.dispose()
    expect(activations).toHaveLength(1)
    const after = await readTicket(ticket.id)
    expect(after.nodeSessions?.['req-review']).toMatchObject({ state: 'running', sessionId: 'child-1' })
    expect((await readState()).activities.some((item) => item.ticketId === ticket.id
      && item.text.includes('main 未在 10 分钟内派发，宿主按默认派发'))).toBe(true)
  })
})

describe('#112 R4 轮次结算兜底', () => {
  it('AC-20 / AC-23：interrupted 且会话不存活 → superseded + 活动；无更早结果时重新 dispatch', async () => {
    const ticket = await makeTicket('中断结算', backendRoute())
    await putAt(ticket.id, 'dev-backend', {
      state: 'interrupted', interruptedAt: clock + 250, finishedAt: undefined, resultStatus: undefined,
    })
    await service.syncWorkObligations({ now: clock + 1000, isRunning: () => false })
    const after = await readTicket(ticket.id)
    expect(after.nodeSessions?.['dev-backend']?.supersededAt).toBe(clock + 1000)
    expect(after.nodeSessions?.['dev-backend']?.state).toBe('superseded')
    const state = await readState()
    expect(state.activities.some((item) => item.ticketId === ticket.id
      && item.text.includes('自动结算为 superseded'))).toBe(true)
    expect(await active(ticket.id, 'dispatch')).toHaveLength(1)
  })

  it('AC-21：orphan 且会话不存活 → superseded（snapshot 不再列该轮）', async () => {
    const ticket = await makeTicket('孤儿结算', backendRoute())
    await putAt(ticket.id, 'dev-backend', {
      state: 'orphan', finishedAt: undefined, resultStatus: undefined, sessionId: 'child-orphan',
    })
    // 显式 orphan 状态（老数据 / 外部写入）也应被自动结算。
    await store.update((state) => {
      const ref = state.tickets.find((item) => item.id === ticket.id)!.nodeSessions!['dev-backend']!
      ;(ref as { state?: string }).state = 'orphan'
    })
    await service.syncWorkObligations({ now: clock + 1000, isRunning: () => false })
    const after = await readTicket(ticket.id)
    expect(after.nodeSessions?.['dev-backend']?.supersededAt).toBe(clock + 1000)
    const snapshot = await service.orchestrationSnapshot({ filter: 'all' })
    expect(snapshot.items.some((item) => item.ticketId === ticket.id && item.reason === 'orphan')).toBe(false)
  })

  it('AC-22：interrupted 但会话仍存活 → 不改', async () => {
    const ticket = await makeTicket('活着的中断', backendRoute())
    await putAt(ticket.id, 'dev-backend', {
      state: 'interrupted', interruptedAt: clock + 250, finishedAt: undefined, resultStatus: undefined,
    })
    await service.syncWorkObligations({ now: clock + 1000, isRunning: () => true })
    const after = await readTicket(ticket.id)
    expect(after.nodeSessions?.['dev-backend']?.supersededAt).toBeUndefined()
    expect(after.nodeSessions?.['dev-backend']?.state).toBe('interrupted')
  })

  it('审查 r1 #1：R4 自动结算幂等——连续 3 次对账只写 1 条活动、updatedAt 不再刷新（interrupted + orphan）', async () => {
    const ticket = await makeTicket('自动结算幂等', backendRoute())
    await putAt(ticket.id, 'dev-backend', {
      state: 'interrupted', interruptedAt: clock + 250, finishedAt: undefined, resultStatus: undefined,
      sessionId: 'child-interrupted',
    })
    await store.update((state) => {
      const current = state.tickets.find((entry) => entry.id === ticket.id)!
      // 非当前节点上的 orphan 轮次同样会被 R4 扫到，也必须幂等。
      current.nodeSessions!['qa-testing'] = {
        agentName: 't-qa-orphan-1',
        sessionId: 'child-orphan',
        startedAt: clock + 150,
        round: 1,
        state: 'orphan',
      }
    })
    const countAutoSettled = async () => (await readState()).activities.filter((item) =>
      item.ticketId === ticket.id && item.text.includes('自动结算为 superseded')).length
    await service.syncWorkObligations({ now: clock + 1000, isRunning: () => false })
    const first = await readTicket(ticket.id)
    expect(first.nodeSessions?.['dev-backend']?.supersededAt).toBe(clock + 1000)
    expect(first.nodeSessions?.['qa-testing']?.supersededAt).toBe(clock + 1000)
    expect(await countAutoSettled()).toBe(2)
    const settledAt = first.updatedAt
    await service.syncWorkObligations({ now: clock + 2000, isRunning: () => false })
    await service.syncWorkObligations({ now: clock + 3000, isRunning: () => false })
    const after = await readTicket(ticket.id)
    expect(await countAutoSettled()).toBe(2)
    expect(after.updatedAt).toBe(settledAt)
    expect(after.nodeSessions?.['dev-backend']?.supersededAt).toBe(clock + 1000)
    // 当前节点已按 R1 重新生成 dispatch，只留 1 条。
    expect(await active(ticket.id, 'dispatch')).toHaveLength(1)
  })

  it('审查 r1 #3：人工门禁（用户验收 / blocked / 等用户回答）上的死中断轮次 → 零动作', async () => {
    const acceptance = await makeTicket('门禁-用户验收', backendRoute())
    await putAt(acceptance.id, 'user-acceptance', {
      state: 'interrupted', interruptedAt: clock + 250, finishedAt: undefined, resultStatus: undefined,
      sessionId: 'child-dead-acceptance',
    })
    const blocked = await makeTicket('门禁-阻塞', backendRoute())
    await putAt(blocked.id, 'dev-backend', {
      state: 'interrupted', interruptedAt: clock + 250, finishedAt: undefined, resultStatus: undefined,
      sessionId: 'child-dead-blocked',
    })
    await store.update((state) => {
      state.tickets.find((entry) => entry.id === blocked.id)!.status = 'blocked'
    })
    const question = await makeTicket('门禁-等用户回答', backendRoute())
    await putAt(question.id, 'dev-backend', {
      state: 'interrupted', interruptedAt: clock + 250, finishedAt: undefined, resultStatus: undefined,
      sessionId: 'child-dead-question',
    })
    await store.update((state) => {
      const current = state.tickets.find((entry) => entry.id === question.id)!
      current.waitReason = 'waiting_human'
      current.openQuestions = [{ id: 'q1', nodeId: 'dev-backend', question: '怎么选？', blocking: true }]
    })
    const beforeState = await readState()
    const before = new Map([acceptance.id, blocked.id, question.id].map((id) => {
      const ticket = beforeState.tickets.find((entry) => entry.id === id)!
      return [id, {
        updatedAt: ticket.updatedAt,
        version: ticket.version,
        status: ticket.status,
        activities: beforeState.activities.filter((item) => item.ticketId === id).length,
      }]
    }))
    await service.syncWorkObligations({ now: clock + 1000, isRunning: () => false })
    const afterState = await readState()
    for (const [id, nodeId] of [
      [acceptance.id, 'user-acceptance'],
      [blocked.id, 'dev-backend'],
      [question.id, 'dev-backend'],
    ] as const) {
      const ticket = afterState.tickets.find((entry) => entry.id === id)!
      expect(ticket.nodeSessions?.[nodeId]?.supersededAt).toBeUndefined()
      expect(ticket.nodeSessions?.[nodeId]?.state).toBe('interrupted')
      expect({
        updatedAt: ticket.updatedAt,
        version: ticket.version,
        status: ticket.status,
        activities: afterState.activities.filter((item) => item.ticketId === id).length,
      }).toEqual(before.get(id))
      expect((afterState.obligations ?? []).filter((item) => item.ticketId === id)).toHaveLength(0)
    }
  })
})

describe('#112 R5 人工门禁红线 / 可观测', () => {
  it('AC-24：approvalBy=user 节点 completed → 零动作', async () => {
    const ticket = await makeTicket('用户验收', backendRoute())
    await putAt(ticket.id, 'user-acceptance')
    const before = await readTicket(ticket.id)
    await service.syncWorkObligations({ now: clock + 1000 })
    const after = await readTicket(ticket.id)
    expect(await obligations(ticket.id)).toHaveLength(0)
    expect(after.status).toBe(before.status)
    expect(after.version).toBe(before.version)
    const snapshot = await service.orchestrationSnapshot()
    expect(snapshot.waiting_user.find((item) => item.ticketId === ticket.id)?.gateKind).toBe('acceptance')
    expect(snapshot.stalled.some((item) => item.ticketId === ticket.id)).toBe(false)
  })

  it('AC-25：waiting_human + 未决问题 → 零动作；snapshot 列入 waiting_user（question）', async () => {
    const ticket = await makeTicket('等用户回答', backendRoute())
    await putAt(ticket.id, 'dev-backend', { finishedAt: undefined, resultStatus: undefined, state: 'running', sessionId: 'child-run' }, (item) => {
      item.waitReason = 'waiting_human'
      item.openQuestions = [{ id: 'q1', nodeId: 'dev-backend', question: '怎么选？', createdAt: clock }]
    })
    await service.syncWorkObligations({ now: clock + 1000, isRunning: () => true })
    expect(await obligations(ticket.id)).toHaveLength(0)
    const snapshot = await service.orchestrationSnapshot()
    expect(snapshot.waiting_user.find((item) => item.ticketId === ticket.id)?.gateKind).toBe('question')
    expect(snapshot.stalled.some((item) => item.ticketId === ticket.id)).toBe(false)
  })

  it('AC-26：blocked（人工原因）→ 对账不扫；snapshot waiting_user（blocked）', async () => {
    const ticket = await makeTicket('阻塞', backendRoute())
    await store.update((state) => {
      const item = state.tickets.find((entry) => entry.id === ticket.id)!
      item.status = 'blocked'
      item.nodeSessions = {}
    })
    await service.syncWorkObligations({ now: clock + 1000 })
    expect(await obligations(ticket.id)).toHaveLength(0)
    const snapshot = await service.orchestrationSnapshot()
    expect(snapshot.waiting_user.find((item) => item.ticketId === ticket.id)?.gateKind).toBe('blocked')
    expect(snapshot.stalled.some((item) => item.ticketId === ticket.id)).toBe(false)
  })

  it('AC-27：status=merge 且有未读「等待用户决策」→ 零动作', async () => {
    const ticket = await makeTicket('等用户决策', backendRoute())
    await putAt(ticket.id, 'merge', {}, (item) => { item.acceptance = { decision: 'accepted', commit: 'abc', decidedBy: 'user', decidedAt: clock } })
    await store.update((state) => {
      state.inbox ??= []
      state.inbox.push({
        id: 'waiting-decision', type: 'user_action_required', ticketId: ticket.id, ticketNumber: ticket.number,
        nodeId: 'merge', actor: 'host', detail: '等待用户决策：是否合并', createdAt: clock, read: false,
      })
    })
    await service.syncWorkObligations({ now: clock + 1000 })
    expect(await obligations(ticket.id)).toHaveLength(0)
    const snapshot = await service.orchestrationSnapshot()
    expect(snapshot.waiting_user.find((item) => item.ticketId === ticket.id)?.gateKind).toBe('irreversible')
  })

  it('AC-28：awaitingRelease 节点 → 零动作（release）', async () => {
    const ticket = await makeTicket('待发版', backendRoute())
    await putAt(ticket.id, 'pending-release')
    await service.syncWorkObligations({ now: clock + 1000 })
    expect(await obligations(ticket.id)).toHaveLength(0)
    const snapshot = await service.orchestrationSnapshot()
    expect(snapshot.waiting_user.find((item) => item.ticketId === ticket.id)?.gateKind).toBe('release')
  })

  it('AC-29：假 waiting_human（问题已回复、无未读 action）→ 既有清理后正常生成 dispatch', async () => {
    const ticket = await makeTicket('假等待', backendRoute())
    await putAt(ticket.id, 'dev-backend', {}, (item) => {
      item.nodeSessions = {}
      item.waitReason = 'waiting_human'
      item.openQuestions = [{ id: 'q1', nodeId: 'dev-backend', question: '已回复', createdAt: clock, repliedAt: clock + 1, answer: '好的' }]
    })
    await service.syncWorkObligations({ now: clock + 1000, isRunning: () => false })
    const after = await readTicket(ticket.id)
    expect(after.waitReason).toBeUndefined()
    expect(await active(ticket.id, 'dispatch')).toHaveLength(1)
  })

  it('AC-30：snapshot 在生成前给出 stalled(completed_without_advance)，生成后清空', async () => {
    const ticket = await makeTicket('停滞可观测', backendRoute())
    await putAt(ticket.id, 'code-review')
    const before = await service.orchestrationSnapshot()
    expect(before.stalled.find((item) => item.ticketId === ticket.id)).toMatchObject({
      nodeId: 'code-review',
      reason: 'completed_without_advance',
    })
    expect(before.waiting_user.some((item) => item.ticketId === ticket.id)).toBe(false)
    await service.syncWorkObligations({ now: clock + 1000 })
    const after = await service.orchestrationSnapshot()
    expect(after.stalled.some((item) => item.ticketId === ticket.id)).toBe(false)
  })

  it('AC-31：非人工门禁停留 >10 分钟 → 恰好 1 条 queue-stuck（alertedAt 去重）；人工门禁不告警', async () => {
    const stalled = await makeTicket('长期停滞', backendRoute())
    await putAt(stalled.id, 'code-review', {}, (item) => { item.updatedAt = clock - 700_000 })
    const gate = await makeTicket('人工门禁久等', backendRoute())
    await putAt(gate.id, 'user-acceptance', {}, (item) => { item.updatedAt = clock - 700_000 })
    const queueStuck = async () => ((await readState()).inbox ?? []).filter((event) =>
      event.ticketId === stalled.id && event.dedupeKey?.startsWith('queue-stuck:'))
    await service.syncWorkObligations({ now: clock + 1000 })
    expect(await queueStuck()).toHaveLength(1)
    expect((await queueStuck())[0]).toMatchObject({ type: 'user_action_required', read: false })
    await service.syncWorkObligations({ now: clock + 2000 })
    expect(await queueStuck()).toHaveLength(1)
    expect(((await readState()).inbox ?? []).some((event) =>
      event.ticketId === gate.id && event.dedupeKey?.startsWith('queue-stuck:'))).toBe(false)
  })

  it('AC-35：executionDeviceId ≠ 本机 → 不建项、不结算轮次、不写活动', async () => {
    const ticket = await makeTicket('别的设备', backendRoute())
    await putAt(ticket.id, 'dev-backend', {
      state: 'interrupted', interruptedAt: clock + 250, finishedAt: undefined, resultStatus: undefined,
    })
    await store.update((state) => {
      state.tickets.find((entry) => entry.id === ticket.id)!.executionDeviceId = 'device-other'
    })
    const activityCount = (await readState()).activities.length
    await service.syncWorkObligations({ now: clock + 1000, isRunning: () => false, localDeviceId: 'device-mine' })
    const after = await readTicket(ticket.id)
    expect(after.nodeSessions?.['dev-backend']?.supersededAt).toBeUndefined()
    expect(await obligations(ticket.id)).toHaveLength(0)
    expect((await readState()).activities.length).toBe(activityCount)
  })

  it('AC-32 子集：存量 A/B/C/D 票一次对账各得正确工作项，人工门禁零动作', async () => {
    const a = await makeTicket('A 开发完成', backendRoute())
    await putAt(a.id, 'dev-backend')
    const b = await makeTicket('B QA fail', backendRoute())
    await putAt(b.id, 'qa-testing', { verdict: 'fail', resultStatus: 'completed' })
    await addTransition(b.id, 'dev-backend', 'qa-testing')
    const c = await service.createTicket({
      projectId, title: 'C 暂缓派发', creatorSessionId: 'main-1', autoDispatch: false,
      route: { uiDesign: false, devKind: 'backend' },
    })
    const d = await makeTicket('D 孤儿轮', backendRoute())
    await putAt(d.id, 'dev-backend', { state: 'interrupted', interruptedAt: clock + 250, finishedAt: undefined, resultStatus: undefined })
    const gate = await makeTicket('人工门禁', backendRoute())
    await putAt(gate.id, 'user-acceptance')

    await service.syncWorkObligations({ now: clock + 1000, isRunning: () => false })
    expect(await active(a.id, 'advance')).toHaveLength(1)
    expect((await active(b.id, 'advance'))[0]).toMatchObject({ targetNodeId: 'dev-backend', verdict: 'fail' })
    expect(await active(c.id, 'held')).toHaveLength(1)
    expect(await active(d.id, 'dispatch')).toHaveLength(1)
    expect(await obligations(gate.id)).toHaveLength(0)
    const snapshot = await service.orchestrationSnapshot()
    expect(snapshot.waiting_user.some((item) => item.ticketId === gate.id)).toBe(true)
    expect(snapshot.stalled.some((item) => item.ticketId === gate.id)).toBe(false)
  })

  it('AC-32 完整集成：A×3 + B×4 + C×5 + D×1 + 9 张人工门禁，重启后首个 worker tick 全部得到工作项 / 门禁零动作', async () => {
    // A：本轮已回写 completed 但没人流转（开发 / 评审 / QA 通过）。
    const a1 = await makeTicket('A1 开发完成', backendRoute())
    await putAt(a1.id, 'dev-backend')
    const a2 = await makeTicket('A2 评审完成', backendRoute())
    await putAt(a2.id, 'req-review')
    const a3 = await makeTicket('A3 QA 通过', backendRoute())
    await putAt(a3.id, 'qa-testing', { verdict: 'pass', resultStatus: 'completed' })
    // B：不通过 / 执行失败（两条打回 + 两条退避重试）。
    const b1 = await makeTicket('B1 QA fail', backendRoute())
    await putAt(b1.id, 'qa-testing', { verdict: 'fail', resultStatus: 'completed' })
    await addTransition(b1.id, 'dev-backend', 'qa-testing')
    const b2 = await makeTicket('B2 审查 fail', backendRoute())
    await putAt(b2.id, 'code-review', { verdict: 'fail', resultStatus: 'completed' })
    await addTransition(b2.id, 'dev-backend', 'code-review')
    const b3 = await makeTicket('B3 执行失败', backendRoute())
    await putAt(b3.id, 'dev-backend', { resultStatus: 'failed', state: 'settled' })
    const b4 = await makeTicket('B4 限流失败', backendRoute())
    await putAt(b4.id, 'dev-backend', { resultStatus: 'failed', state: 'settled' }, (ticket) => {
      ticket.rateLimit = { nodeId: 'dev-backend', strikes: 1, firstAt: clock + 150, lastAt: clock + 160 }
    })
    // C：从未派发（3 张普通 + 2 张 autoDispatch=false）。
    const c1 = await makeTicket('C1 从未派发', backendRoute())
    const c2 = await makeTicket('C2 从未派发', backendRoute())
    const c3 = await makeTicket('C3 从未派发', backendRoute())
    const c4 = await makeTicket('C4 暂缓派发', backendRoute(), { autoDispatch: false })
    const c5 = await makeTicket('C5 暂缓派发', backendRoute(), { autoDispatch: false })
    // D：残留 interrupted 轮次、会话不存活。
    const d = await makeTicket('D 孤儿轮', backendRoute())
    await putAt(d.id, 'dev-backend', {
      state: 'interrupted', interruptedAt: clock + 250, finishedAt: undefined, resultStatus: undefined,
      sessionId: 'child-dead',
    })
    // 9 张人工门禁：acceptance ×2、release ×2、question ×2、blocked ×2、irreversible（merge 等决策）×1。
    const g1 = await makeTicket('G1 用户验收', backendRoute())
    await putAt(g1.id, 'user-acceptance')
    const g2 = await makeTicket('G2 用户验收', backendRoute())
    await putAt(g2.id, 'user-acceptance')
    const g3 = await makeTicket('G3 待发版', backendRoute())
    await putAt(g3.id, 'pending-release')
    const g4 = await makeTicket('G4 待发版', backendRoute())
    await putAt(g4.id, 'pending-release')
    const g5 = await makeTicket('G5 等用户回答', backendRoute())
    await putAt(g5.id, 'dev-backend', {
      state: 'running', finishedAt: undefined, resultStatus: undefined, sessionId: 'child-gate-5',
    }, (ticket) => {
      ticket.waitReason = 'waiting_human'
      ticket.openQuestions = [{ id: 'q1', nodeId: 'dev-backend', question: '怎么选？', createdAt: clock }]
    })
    const g6 = await makeTicket('G6 等用户回答', backendRoute())
    await putAt(g6.id, 'dev-backend', {
      state: 'running', finishedAt: undefined, resultStatus: undefined, sessionId: 'child-gate-6',
    }, (ticket) => {
      ticket.waitReason = 'waiting_human'
      ticket.openQuestions = [{ id: 'q1', nodeId: 'dev-backend', question: '怎么选？', createdAt: clock }]
    })
    const g7 = await makeTicket('G7 阻塞', backendRoute())
    const g8 = await makeTicket('G8 阻塞', backendRoute())
    await store.update((state) => {
      for (const id of [g7.id, g8.id]) {
        const ticket = state.tickets.find((entry) => entry.id === id)!
        ticket.status = 'blocked'
        ticket.nodeSessions = {}
      }
    })
    const g9 = await makeTicket('G9 等用户决策', backendRoute())
    await putAt(g9.id, 'merge', {}, (ticket) => {
      ticket.acceptance = { decision: 'accepted', commit: 'abc', decidedBy: 'user', decidedAt: clock }
    })
    await store.update((state) => {
      state.inbox ??= []
      state.inbox.push({
        id: 'waiting-decision-ac32', type: 'user_action_required', ticketId: g9.id, ticketNumber: g9.number,
        nodeId: 'merge', actor: 'host', detail: '等待用户决策：是否合并', createdAt: clock, read: false,
      })
    })
    const gateIds = [g1.id, g2.id, g3.id, g4.id, g5.id, g6.id, g7.id, g8.id, g9.id]
    const ticketShape = (ticket: Ticket) => ({
      status: ticket.status,
      version: ticket.version,
      updatedAt: ticket.updatedAt,
      waitReason: ticket.waitReason,
      nodeSessions: JSON.parse(JSON.stringify(ticket.nodeSessions ?? {})),
      route: ticket.route,
      openQuestions: ticket.openQuestions,
    })
    const beforeState = await readState()
    const beforeGates = new Map(gateIds.map((id) => {
      const ticket = beforeState.tickets.find((entry) => entry.id === id)!
      return [id, {
        shape: ticketShape(ticket),
        activities: beforeState.activities.filter((item) => item.ticketId === id).length,
        inbox: (beforeState.inbox ?? []).filter((item) => item.ticketId === id).length,
      }]
    }))

    // 模拟宿主被杀重启：从同一磁盘目录重建 store / service，再跑重启后的第一个 worker tick（对账阶段）。
    store = createStore(root)
    service = new WorkbenchService(store, () => clock)
    const restartNow = clock + 1000
    const parent: AgentLike = { id: 'main-1', status: 'idle', steer() {}, followup() {} }
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => ({
        get: (id: string) => (id === 'main-1' || id === 'main-bare' ? { ...parent, id } : undefined),
      }),
      getSessionController: () => ({ resolveAgent: async () => ({ agent: parent }) }),
      getSubagents: () => undefined,
      now: () => restartNow,
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
    const tick = await worker.runOnce(0)
    worker.dispose()
    expect(tick.processed).toBe(0)

    // 13 张形态票：A → advance；B → advance(fail) / recover；C → dispatch / held；D → superseded + dispatch。
    expect((await active(a1.id, 'advance'))[0]).toMatchObject({ targetNodeId: 'code-review' })
    expect((await active(a2.id, 'advance'))[0]).toMatchObject({ targetNodeId: 'dev-backend' })
    expect((await active(a3.id, 'advance'))[0]).toMatchObject({ targetNodeId: 'user-acceptance' })
    const b1Advance = (await active(b1.id, 'advance'))[0]
    expect(b1Advance).toMatchObject({ targetNodeId: 'dev-backend', verdict: 'fail' })
    expect(b1Advance?.reason).toContain('按来路打回')
    const b2Advance = (await active(b2.id, 'advance'))[0]
    expect(b2Advance).toMatchObject({ targetNodeId: 'dev-backend', verdict: 'fail' })
    expect(b2Advance?.reason).toContain('按来路打回')
    expect(await active(b3.id, 'recover')).toHaveLength(1)
    const b4Recover = (await active(b4.id, 'recover'))[0]
    expect(b4Recover).toBeTruthy()
    expect(b4Recover!.availableAt).toBeGreaterThan(restartNow)
    for (const ticket of [c1, c2, c3]) expect(await active(ticket.id, 'dispatch')).toHaveLength(1)
    for (const ticket of [c4, c5]) {
      const held = (await active(ticket.id, 'held'))[0]
      expect(held).toBeTruthy()
      expect(held!.availableAt).toBeGreaterThanOrEqual(restartNow + 599_000)
    }
    const dAfter = await readTicket(d.id)
    expect(dAfter.nodeSessions?.['dev-backend']?.state).toBe('superseded')
    expect(dAfter.nodeSessions?.['dev-backend']?.supersededAt).toBe(restartNow)
    expect(await active(d.id, 'dispatch')).toHaveLength(1)

    // 9 张人工门禁：票面、活动、收件箱、工作项全部零变化。
    const afterState = await readState()
    for (const id of gateIds) {
      const ticket = afterState.tickets.find((entry) => entry.id === id)!
      const before = beforeGates.get(id)!
      expect(ticketShape(ticket)).toEqual(before.shape)
      expect(afterState.activities.filter((item) => item.ticketId === id)).toHaveLength(before.activities)
      expect((afterState.inbox ?? []).filter((item) => item.ticketId === id)).toHaveLength(before.inbox)
      expect((afterState.obligations ?? []).filter((item) => item.ticketId === id)).toHaveLength(0)
    }
  })
})
