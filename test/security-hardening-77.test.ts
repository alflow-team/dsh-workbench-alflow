// #77 command API 调用方鉴权与 main 授予加固：
// R1 目标会话校验（404 session_not_found / subagent_session / automation_session）
// R2 main 变更活动（main）＋ 替换已有 main 的收件箱提醒（main_changed，30 分钟窗口合并）
//    ＋ 宿主改绑留痕（任务级 main 活动）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dsh/server'
import { buildTaskTrace } from '../client/task-trace'
import { createStore, sanitizeStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { Activity, InboxEvent, Store, WorkflowDef } from '../src/domain/types'

type Route = { path: string; fetch(request: Request): Promise<Response> | Response }
type Loose = Record<string, any>

interface TestAgent {
  id: string
  status: 'running'
  steer(...args: unknown[]): void
  followup(...args: unknown[]): void
  session: { id: string; header: Loose }
  ctx: { tools: { restrict(): () => void } }
}

const SIMPLE_FLOW: WorkflowDef = {
  templateId: 't-hardening-77',
  name: '加固测试流程',
  version: '1',
  steps: [{ id: 'dev', title: '开发' }],
  edges: [],
}

const AUTO_SESSION = 'auto-session-77'

/** 与 dsh/server.ts apply() 相同的 mock host：拿到所有注册路由、可动态增删宿主 agents。 */
async function createRouteHarness() {
  const root = await mkdtemp(join(tmpdir(), 'alflow-security-77-route-'))
  const routes = new Map<string, Route>()
  const agents = new Map<string, TestAgent>()
  const dispose = vi.fn()
  const restrict = vi.fn(() => dispose)
  let applied = false

  const addAgent = (id: string, header: Loose = {}): TestAgent => {
    const agent: TestAgent = {
      id,
      status: 'running',
      steer: () => undefined,
      followup: () => undefined,
      session: { id, header: { id, cwd: '/work/test', ...header } },
      ctx: { tools: { restrict } },
    }
    agents.set(id, agent)
    return agent
  }

  const tools = { register: vi.fn(), guard: vi.fn(() => () => undefined) }
  const skills = {
    registerProvider(create: (deps: { invalidate: () => void }) => unknown) {
      create({ invalidate: () => undefined })
      return () => undefined
    },
  }
  const services: Record<string, unknown> = {
    tools,
    skills,
    agents: {
      get: (id: string) => agents.get(id),
      list: () => [...agents.values()],
      currentInitiator: () => undefined,
    },
    sessionController: {
      resolveAgent: async (id: string) => (agents.has(id) ? { agent: agents.get(id) } : undefined),
    },
  }
  const ctx = {
    connection: { fetch: { register(route: Route) { routes.set(route.path, route) } } },
    get(name: string) { return services[name] },
    inject(_deps: string[], callback: (scoped: Record<string, unknown>) => void) {
      callback({ tools, skills, get: (name: string) => services[name] })
    },
  }

  const boot = async (): Promise<void> => {
    if (applied) return
    applied = true
    apply(ctx as never, { root })
    // 等内置模板异步灌入完成（与 host.test.ts 相同口径）。
    await new Promise((resolve) => setTimeout(resolve, 80))
  }

  const post = async (payload: unknown): Promise<{ status: number; body: Loose }> => {
    const route = routes.get('/api/alflow/command')
    if (!route) throw new Error('command route missing')
    const response = await route.fetch(new Request('http://localhost/api/alflow/command', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }))
    return { status: response.status, body: (await response.json()) as Loose }
  }

  const state = async (): Promise<Store> => {
    const route = routes.get('/api/alflow/state')
    if (!route) throw new Error('state route missing')
    const response = await route.fetch(new Request('http://localhost/api/alflow/state'))
    const body = (await response.json()) as { ok: boolean; state: Store }
    return body.state
  }

  // #130：宿主 state API 只给 user pending；main/log 留痕与 main 队列需读原始 store。
  const rawState = async (): Promise<Store> => (await createStore(root).read()).state

  const close = async (): Promise<void> => {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }

  return { root, routes, agents, addAgent, boot, post, state, rawState, close }
}

const mainActivities = (state: Store, projectId: string): Activity[] =>
  state.activities.filter((activity) => activity.projectId === projectId && activity.type === 'main')

const mainChangedEvents = (state: Store, projectId?: string): InboxEvent[] =>
  (state.inbox ?? []).filter((event) => event.type === 'main_changed' && (!projectId || event.projectId === projectId))

async function seedAutomationProject(root: string): Promise<string> {
  const store = createStore(root)
  const service = new WorkbenchService(store)
  await service.importWorkflow(SIMPLE_FLOW)
  const project = await service.createProject({ name: '自动化项目', defaultWorkflowId: SIMPLE_FLOW.templateId })
  await store.update((state) => {
    const target = state.projects.find((item) => item.id === project.id)!
    target.automations = [{ scheduleId: 'sch-77', sessionId: AUTO_SESSION }]
  })
  return project.id
}

describe('#77 R1：command 路由目标会话校验', () => {
  let h: Awaited<ReturnType<typeof createRouteHarness>>

  beforeEach(async () => {
    h = await createRouteHarness()
  })
  afterEach(async () => {
    await h.close()
  })

  it('AC-2 session.claimMain 目标不存在 → 404 session_not_found，mainSessionId / 活动 / 收件箱不变', async () => {
    await h.boot()
    const project = await h.post({ op: 'project.create', input: { name: 'P' } })
    const projectId = (project.body.result as Loose).id as string
    const before = await h.state()

    const res = await h.post({ op: 'session.claimMain', input: { projectId, sessionId: 'ghost-session-77' } })
    expect(res.status).toBe(404)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'session_not_found' } })

    const after = await h.state()
    expect(after.projects.find((item) => item.id === projectId)?.mainSessionId).toBeUndefined()
    expect(after.activities.length).toBe(before.activities.length)
    expect((after.inbox ?? []).length).toBe((before.inbox ?? []).length)
  })

  it('AC-9 session.bind 目标不存在 → 404 session_not_found，票的绑定与活动不变', async () => {
    await h.boot()
    const projectId = (await h.post({ op: 'project.create', input: { name: 'P' } })).body.result.id as string
    const created = await h.post({ op: 'ticket.create', input: { projectId, title: '待改绑票' } })
    const ticketId = (created.body.result as Loose).id as string
    const before = await h.state()
    const beforeTicket = before.tickets.find((item) => item.id === ticketId)!

    const res = await h.post({ op: 'session.bind', input: { ticketId, sessionId: 'ghost-session-77' } })
    expect(res.status).toBe(404)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'session_not_found' } })

    const after = await h.state()
    expect(after.tickets.find((item) => item.id === ticketId)?.sessionId).toBe(beforeTicket.sessionId)
    expect(after.activities.length).toBe(before.activities.length)
    expect((after.inbox ?? []).length).toBe((before.inbox ?? []).length)
  })

  it('空 sessionId 沿用服务层「sessionId 不能为空」的既有校验，不新增解绑语义', async () => {
    await h.boot()
    h.addAgent('main-77')
    const projectId = (await h.post({ op: 'project.create', input: { name: 'P' } })).body.result.id as string
    expect((await h.post({ op: 'session.claimMain', input: { projectId, sessionId: 'main-77' } })).body.ok).toBe(true)

    const res = await h.post({ op: 'session.claimMain', input: { projectId, sessionId: '' } })
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'bad_request' } })
    const state = await h.state()
    expect(state.projects.find((item) => item.id === projectId)?.mainSessionId).toBe('main-77')
  })

  it('AC-3 子代理 origin（store 无记录的派发中会话）→ 422 subagent_session（claimMain / bind）', async () => {
    await h.boot()
    const projectId = (await h.post({ op: 'project.create', input: { name: 'P' } })).body.result.id as string
    const ticketId = (await h.post({ op: 'ticket.create', input: { projectId, title: 'T' } })).body.result.id as string
    h.addAgent('main-77')
    h.addAgent('child-origin-77', { origin: 'subagent', parentSession: 'main-77' })
    h.addAgent('child-parent-only-77', { parentSession: 'main-77' })

    for (const sessionId of ['child-origin-77', 'child-parent-only-77']) {
      const claimed = await h.post({ op: 'session.claimMain', input: { projectId, sessionId } })
      expect(claimed.status).toBe(422)
      expect(claimed.body).toMatchObject({ ok: false, error: { code: 'subagent_session' } })
    }
    const bound = await h.post({ op: 'session.bind', input: { ticketId, sessionId: 'child-origin-77' } })
    expect(bound.status).toBe(422)
    expect(bound.body).toMatchObject({ ok: false, error: { code: 'subagent_session' } })

    const state = await h.state()
    expect(state.projects.find((item) => item.id === projectId)?.mainSessionId).toBeUndefined()
    expect(state.tickets.find((item) => item.id === ticketId)?.sessionId).toBeUndefined()
  })

  it('AC-4 已登记节点轮次会话（nodeSessions / nodeHistory）→ 422 subagent_session', async () => {
    await h.boot()
    const projectId = (await h.post({ op: 'project.create', input: { name: 'P' } })).body.result.id as string
    const ticketId = (await h.post({ op: 'ticket.create', input: { projectId, title: 'T' } })).body.result.id as string
    h.addAgent('node-session-77')
    h.addAgent('node-session-77b')

    expect((await h.post({
      op: 'node.record',
      input: { ticketId, nodeId: 'dev', agentName: 'dev', sessionId: 'node-session-77', round: 1 },
    })).body.ok).toBe(true)
    expect((await h.post({
      op: 'node.record',
      input: { ticketId, nodeId: 'dev', agentName: 'dev', sessionId: 'node-session-77b', round: 2 },
    })).body.ok).toBe(true)
    const recorded = await h.state()
    const ticket = recorded.tickets.find((item) => item.id === ticketId)!
    expect(ticket.nodeHistory?.some((round) => round.sessionId === 'node-session-77')).toBe(true)

    for (const sessionId of ['node-session-77', 'node-session-77b']) {
      const claimed = await h.post({ op: 'session.claimMain', input: { projectId, sessionId } })
      expect(claimed.status).toBe(422)
      expect(claimed.body).toMatchObject({ ok: false, error: { code: 'subagent_session' } })
      const bound = await h.post({ op: 'session.bind', input: { ticketId, sessionId } })
      expect(bound.status).toBe(422)
      expect(bound.body).toMatchObject({ ok: false, error: { code: 'subagent_session' } })
    }
    const state = await h.state()
    expect(state.projects.find((item) => item.id === projectId)?.mainSessionId).toBeUndefined()
    expect(state.tickets.find((item) => item.id === ticketId)?.sessionId).toBeUndefined()
  })

  it('AC-5 已登记的项目自动化会话 → 422 automation_session（claimMain / bind），文案与 #69 一致', async () => {
    const projectId = await seedAutomationProject(h.root)
    await h.boot()
    h.addAgent(AUTO_SESSION)
    const ticketId = (await h.post({ op: 'ticket.create', input: { projectId, title: 'T' } })).body.result.id as string

    const claimed = await h.post({ op: 'session.claimMain', input: { projectId, sessionId: AUTO_SESSION } })
    expect(claimed.status).toBe(422)
    expect(claimed.body).toMatchObject({
      ok: false,
      error: { code: 'automation_session', message: '这是项目自动化会话，不能登记为项目 main / 绑定到任务。' },
    })
    const bound = await h.post({ op: 'session.bind', input: { ticketId, sessionId: AUTO_SESSION } })
    expect(bound.status).toBe(422)
    expect(bound.body).toMatchObject({
      ok: false,
      error: { code: 'automation_session', message: '这是项目自动化会话，不能登记为项目 main / 绑定到任务。' },
    })

    const state = await h.state()
    expect(state.projects.find((item) => item.id === projectId)?.mainSessionId).toBeUndefined()
    expect(state.tickets.find((item) => item.id === ticketId)?.sessionId).toBeUndefined()
  })

  it('AC-6/7/8 面板正常 claim：首次只写 1 条 main 活动，替换 main 才发 main_changed，重复 claim 幂等', async () => {
    await h.boot()
    h.addAgent('main-first-77')
    h.addAgent('main-second-77')
    const projectId = (await h.post({ op: 'project.create', input: { name: '可见性项目' } })).body.result.id as string

    const first = await h.post({ op: 'session.claimMain', input: { projectId, sessionId: 'main-first-77' } })
    expect(first.status).toBe(200)
    expect(first.body.ok).toBe(true)
    let state = await h.state()
    expect(state.projects.find((item) => item.id === projectId)?.mainSessionId).toBe('main-first-77')
    let activities = mainActivities(state, projectId)
    expect(activities).toHaveLength(1)
    expect(activities[0]!.text).toContain('无')
    expect(activities[0]!.text).toContain('main-fir')
    expect(activities[0]!.text).toContain('工作台面板')
    expect(mainChangedEvents(state, projectId)).toHaveLength(0)

    // #70 A：租约有效期内换 main 是显式接管（工作台面板「接管」= force=true）；不带 force 的「打开会话」只返回 main_lease_held，不抢 main。
    const second = await h.post({ op: 'session.claimMain', input: { projectId, sessionId: 'main-second-77', force: true } })
    expect(second.body.ok).toBe(true)
    state = await h.state()
    activities = mainActivities(state, projectId)
    expect(activities).toHaveLength(2)
    expect(activities[1]!.text).toContain('main-fir')
    expect(activities[1]!.text).toContain('main-sec')
    const inbox = mainChangedEvents(await h.rawState(), projectId)
    expect(inbox).toHaveLength(1)
    // #130：main_changed 只留 log（不再进用户收件箱），宿主 state API 不返回。
    expect(inbox[0]).toMatchObject({ projectId, actor: 'host', messageType: 'log.main_changed', recipient: 'log', status: 'resolved' })
    expect(inbox[0]!.ticketId).toBeUndefined()
    expect(inbox[0]!.detail).toContain('main-fir')
    expect(inbox[0]!.detail).toContain('main-sec')
    expect(inbox[0]!.detail).toContain('如果不是你的操作')

    const again = await h.post({ op: 'session.claimMain', input: { projectId, sessionId: 'main-second-77' } })
    expect(again.body.ok).toBe(true)
    state = await h.state()
    expect(mainActivities(state, projectId)).toHaveLength(2)
    expect(mainChangedEvents(await h.rawState(), projectId)).toHaveLength(1)
  })

  it('AC-9 session.bind：跨项目仍 403；宿主改绑可越过原绑定并写 1 条任务级 main 活动，不写收件箱', async () => {
    await h.boot()
    h.addAgent('p-main-77')
    h.addAgent('q-main-77')
    h.addAgent('bound-new-77')
    const pId = (await h.post({ op: 'project.create', input: { name: 'P' } })).body.result.id as string
    const qId = (await h.post({ op: 'project.create', input: { name: 'Q' } })).body.result.id as string
    expect((await h.post({ op: 'session.claimMain', input: { projectId: pId, sessionId: 'p-main-77' } })).body.ok).toBe(true)
    expect((await h.post({ op: 'session.claimMain', input: { projectId: qId, sessionId: 'q-main-77' } })).body.ok).toBe(true)
    const ticketId = (await h.post({ op: 'ticket.create', input: { projectId: pId, title: '改绑票' } })).body.result.id as string

    const cross = await h.post({ op: 'session.bind', input: { ticketId, sessionId: 'q-main-77' } })
    expect(cross.status).toBe(403)
    expect(cross.body).toMatchObject({ ok: false, error: { code: 'claim_ticket_project_mismatch' } })
    expect((await h.state()).tickets.find((item) => item.id === ticketId)?.sessionId).toBe('p-main-77')

    const rebound = await h.post({ op: 'session.bind', input: { ticketId, sessionId: 'bound-new-77' } })
    expect(rebound.status).toBe(200)
    expect(rebound.body.ok).toBe(true)
    const state = await h.state()
    const ticket = state.tickets.find((item) => item.id === ticketId)!
    expect(ticket.sessionId).toBe('bound-new-77')
    const rebindActivities = state.activities.filter((activity) => activity.ticketId === ticketId && activity.type === 'main')
    expect(rebindActivities).toHaveLength(1)
    expect(rebindActivities[0]!.text).toContain('p-main-7')
    expect(rebindActivities[0]!.text).toContain('bound-ne')
    expect(rebindActivities[0]!.text).toContain('工作台面板')
    expect(mainChangedEvents(state)).toHaveLength(0)
  })

  it('AC-10 其它 command op 行为不变：project.create / ticket.move / ticket.comment', async () => {
    await h.boot()
    const project = await h.post({
      op: 'project.create',
      input: { name: '回归项目', defaultWorkflowId: 'software-dev-standard' },
    })
    expect(project.body.ok).toBe(true)
    const projectId = (project.body.result as Loose).id as string
    const created = await h.post({ op: 'ticket.create', input: { projectId, title: '回归票', actor: 'user' } })
    expect(created.body.ok).toBe(true)
    const ticket = created.body.result as Loose
    expect(ticket.status).toBe('req-review')

    const moved = await h.post({
      op: 'ticket.move',
      input: { ticketId: ticket.id as string, to: 'ui-design', actor: 'user', reason: 'PRD 通过' },
    })
    expect(moved.body.ok).toBe(true)
    expect((moved.body.result as Loose).ticket.status).toBe('ui-design')

    const commented = await h.post({
      op: 'ticket.comment',
      input: { ticketId: ticket.id as string, text: '回归评论', actor: 'user' },
    })
    expect(commented.body.ok).toBe(true)
    const state = await h.state()
    expect(state.tickets.find((item) => item.id === ticket.id)?.status).toBe('ui-design')
    expect(state.activities.some((activity) => (
      activity.ticketId === ticket.id && activity.type === 'comment' && activity.text.includes('回归评论')
    ))).toBe(true)
  })
})

describe('#77 R2：服务层留痕 / 30 分钟去重 / sanitize 往返', () => {
  let root: string
  let store: ReturnType<typeof createStore>
  let service: WorkbenchService
  let projectId: string
  let clock: number

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'alflow-security-77-service-'))
    clock = 1_700_000_000_000
    store = createStore(root)
    service = new WorkbenchService(store, () => clock)
    await service.importWorkflow(SIMPLE_FLOW)
    projectId = (await service.createProject({ name: '加固项目', defaultWorkflowId: SIMPLE_FLOW.templateId })).id
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  it('AC-7/8 首次登记只写 main 活动；替换已有 main 写 1 条 main_changed；重复 claim 同一会话不写；sanitizeStore 类型不丢', async () => {
    await service.setMainSession(projectId, 'main-first-77', { hostAuthorized: true })
    let state = (await service.read()).state
    expect(mainActivities(state, projectId)).toHaveLength(1)
    expect(mainActivities(state, projectId)[0]!.text).toContain('无')
    expect(mainActivities(state, projectId)[0]!.text).toContain('main-fir')
    expect(mainChangedEvents(state, projectId)).toHaveLength(0)

    await service.setMainSession(projectId, 'main-second-77', { hostAuthorized: true })
    state = (await service.read()).state
    expect(mainActivities(state, projectId)).toHaveLength(2)
    const events = mainChangedEvents(state, projectId)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ projectId, read: false, actor: 'host' })
    expect(events[0]!.detail).toContain('main-fir')
    expect(events[0]!.detail).toContain('main-sec')
    expect(events[0]!.detail).toContain('如果不是你的操作')

    await service.setMainSession(projectId, 'main-second-77', { hostAuthorized: true })
    state = (await service.read()).state
    expect(mainActivities(state, projectId)).toHaveLength(2)
    expect(mainChangedEvents(state, projectId)).toHaveLength(1)

    const clean = sanitizeStore(JSON.parse(JSON.stringify(state)) as unknown)
    expect(clean.activities.filter((activity) => activity.projectId === projectId && activity.type === 'main')).toHaveLength(2)
    const cleanEvent = (clean.inbox ?? []).find((event) => event.type === 'main_changed')
    expect(cleanEvent).toMatchObject({ projectId, read: false })
    expect(cleanEvent!.detail).toContain('如果不是你的操作')
  })

  it('AC-8 30 分钟窗口内不新增 log.main_changed：detail 更新为最新变更、createdAt 不变；窗口外新增', async () => {
    await service.setMainSession(projectId, 'main-a77', { hostAuthorized: true })
    clock += 60_000
    await service.setMainSession(projectId, 'main-b77', { hostAuthorized: true })
    let state = (await service.read()).state
    const first = mainChangedEvents(state, projectId)[0]!
    expect(first.createdAt).toBe(clock)
    // #130：main_changed 是 log，main 本地已读（markInboxRead）不作用于它。
    expect(await service.markInboxRead('all')).toEqual({ marked: 0, rejected: 0, skipped: 0 })
    state = (await service.read()).state
    expect(mainChangedEvents(state, projectId)[0]).toMatchObject({ read: false, messageType: 'log.main_changed', recipient: 'log' })

    clock += 10 * 60_000
    await service.setMainSession(projectId, 'main-c77', { hostAuthorized: true })
    state = (await service.read()).state
    let events = mainChangedEvents(state, projectId)
    expect(events).toHaveLength(1)
    expect(events[0]!.createdAt).toBe(first.createdAt)
    expect(events[0]!.detail).toContain('main-b77'.slice(0, 8))
    expect(events[0]!.detail).toContain('main-c77'.slice(0, 8))
    expect(mainActivities(state, projectId)).toHaveLength(3)

    clock = first.createdAt + 30 * 60_000 + 1
    await service.setMainSession(projectId, 'main-d77', { hostAuthorized: true })
    state = (await service.read()).state
    events = mainChangedEvents(state, projectId)
    expect(events).toHaveLength(2)
    expect(events[1]!.createdAt).toBe(clock)
    expect(events[1]!.detail).toContain('main-c77'.slice(0, 8))
    expect(events[1]!.detail).toContain('main-d77'.slice(0, 8))
    expect(mainActivities(state, projectId)).toHaveLength(4)
  })

  it('AC-9 宿主改绑替换已有绑定写 1 条任务级 main 活动；首次绑定 / 自助绑定不写；重复绑定幂等', async () => {
    const ticket = await service.createTicket({ projectId, title: '改绑票' })
    expect(ticket.sessionId).toBeUndefined()
    const taskMainActivities = async () => (await service.read()).state.activities
      .filter((activity) => activity.ticketId === ticket.id && activity.type === 'main')
    expect(await taskMainActivities()).toHaveLength(0)

    await service.bindSession(ticket.id, 'bound-first-77', { hostAuthorized: true })
    expect(await taskMainActivities()).toHaveLength(0)
    await service.bindSession(ticket.id, 'bound-second-77', { hostAuthorized: true })
    const activities = await taskMainActivities()
    expect(activities).toHaveLength(1)
    expect(activities[0]!.text).toContain('bound-fi')
    expect(activities[0]!.text).toContain('bound-se')
    expect(activities[0]!.text).toContain('工作台面板')
    expect((await service.read()).state.tickets.find((item) => item.id === ticket.id)?.sessionId).toBe('bound-second-77')
    expect(mainChangedEvents((await service.read()).state)).toHaveLength(0)
    // 任务级 main 活动进入任务轨迹（AC-12 的最小客户端展示：不是只看得到 store 里的死数据）。
    const trace = buildTaskTrace({
      ticket: (await service.read()).state.tickets.find((item) => item.id === ticket.id)!,
      executionRecords: [],
      rounds: [],
      messages: [],
      activities: (await service.read()).state.activities,
    })
    expect(trace.main.events.some((event) => event.id === activities[0]!.id)).toBe(true)

    await service.bindSession(ticket.id, 'bound-second-77', { hostAuthorized: true })
    expect(await taskMainActivities()).toHaveLength(1)

    // 自助绑定（非宿主授权，项目 main 收票 / 首次绑定）不写任务级活动。
    const selfTicket = await service.createTicket({ projectId, title: '自助绑票' })
    await service.setMainSession(projectId, 'project-main-77', { hostAuthorized: true })
    await service.bindSession(selfTicket.id, 'project-main-77')
    const selfActivities = (await service.read()).state.activities
      .filter((activity) => activity.ticketId === selfTicket.id && activity.type === 'main')
    expect(selfActivities).toHaveLength(0)
    expect((await service.read()).state.tickets.find((item) => item.id === selfTicket.id)?.sessionId).toBe('project-main-77')
  })

  it('AC-5 服务层兜底：自动化会话不能 setMainSession / bindSession（422 automation_session），sanitize 保留 sessionId', async () => {
    await store.update((state) => {
      state.projects.find((item) => item.id === projectId)!.automations = [
        { scheduleId: 'sch-77', sessionId: AUTO_SESSION },
      ]
    })
    await expect(service.setMainSession(projectId, AUTO_SESSION, { hostAuthorized: true }))
      .rejects.toMatchObject({ status: 422, code: 'automation_session' })
    expect((await service.read()).state.projects.find((item) => item.id === projectId)?.mainSessionId).toBeUndefined()

    const ticket = await service.createTicket({ projectId, title: '自动化绑定票' })
    await expect(service.bindSession(ticket.id, AUTO_SESSION, { hostAuthorized: true }))
      .rejects.toMatchObject({ status: 422, code: 'automation_session' })
    expect((await service.read()).state.tickets.find((item) => item.id === ticket.id)?.sessionId).toBeUndefined()

    const state = (await service.read()).state
    const clean = sanitizeStore(JSON.parse(JSON.stringify(state)) as unknown)
    expect(clean.projects.find((item) => item.id === projectId)?.automations?.[0]?.sessionId).toBe(AUTO_SESSION)
  })
})
