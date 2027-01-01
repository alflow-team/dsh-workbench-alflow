// #161 代码审查 r2 B1 / B2：首会话自动加载 builder skill（AC-161-22 A–E）的真实宿主链路测试。
//
// 这里不是只测纯函数：真实 apply() 注册 tool runtime 与 ctx.on('agent/created') 监听，
// 用 fake ctx（on / inject / get workspaceRegistry）+ fake agent（捕获 inject / followup）跑通
// 「工具建项目 → injectBuilder」与「agent/created → maybeInjectBuilder」两条注入链路，
// 并跨 apply() 重启验证 builderOnboarding 持久化标记。
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dsh/server'
import { resolveBuilderInjectionPlan } from '../src/host/builder-onboarding'
import type { GuardExecution, ToolRuntimeLike } from '../src/tools'

type Route = { path: string; fetch(request: Request): Promise<Response> | Response }
type AnyTool = { name: string; execute(args: any, exec: any): Promise<any> }
type AnyAgent = {
  id: string
  status: 'idle'
  session: { header: Record<string, unknown> }
  inject(message: unknown): void
  followup(message: unknown): void
}

const BUILDER_TITLE = '【AlFlow 建模板引导 · alflow-workflow-builder 已自动加载】'
const BUILDER_BODY_MARK = '按用户任务现场设计流程、配置本工作区环境、诊断项目问题'

class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, AnyTool>()
  register(definition: unknown) {
    const tool = definition as AnyTool
    this.registered.set(tool.name, tool)
  }
  guard(_guard: (execution: GuardExecution) => string | undefined) {
    return () => undefined
  }
}

interface Host {
  registryRows: Array<{ workspaceId: string; sessionIds: string[] }>
  tools: FakeTools
  /** sessionId → 捕获到的 user message（inject / followup 都算注入）。 */
  injections: Map<string, unknown[]>
  agent(sessionId: string, options?: AgentOptions): AnyAgent
  fireAgentCreated(sessionId: string, options?: AgentOptions): Promise<void>
  command(op: string, input: unknown): Promise<Record<string, unknown>>
  state(): Promise<StateShape>
  dispose(): void
}

interface AgentOptions {
  workspaceId?: string
  cwd?: string | null
  origin?: string
  parentSession?: string
}

interface StateShape {
  projects: Array<{
    id: string
    workspaceId?: string
    creatorSessionId?: string
    builderOnboarding?: { sessionId?: string; deliveredAt: number } | null
    defaultWorkflowId?: string
  }>
  workflows: Array<{ templateId: string; workspaceId?: string }>
}

const hosts: Host[] = []
let root = ''

async function startHost(): Promise<Host> {
  const routes = new Map<string, Route>()
  const listeners = new Map<string, Array<(...args: any[]) => unknown>>()
  const disposers: Array<() => void> = []
  const provided = new Map<string, unknown>()
  const tools = new FakeTools()
  const injections = new Map<string, unknown[]>()
  // ws-x 是测试工作区；注册的会话 = 同工作区会话（dutybot / 面板会话）。
  const registryRows = [{ workspaceId: 'ws-x', sessionIds: [] as string[] }]
  const registry = {
    list: () => registryRows,
    get: (id: string) => registryRows.find((row) => row.workspaceId === id),
  }
  const serviceGet = (name: string): unknown => (name === 'workspaceRegistry' ? registry : undefined)
  const ctx = {
    connection: {
      fetch: {
        register(route: Route) {
          routes.set(route.path, route)
        },
      },
    },
    provide(name: string, value: unknown) {
      provided.set(name, value)
    },
    get: serviceGet,
    now: () => Date.now(),
    effect(fn: () => unknown) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup as () => void)
    },
    on(event: string, handler: (...args: any[]) => unknown) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {
        const current = listeners.get(event) ?? []
        const index = current.indexOf(handler)
        if (index >= 0) current.splice(index, 1)
      }
    },
    inject(deps: string[], callback: (scoped: unknown) => void) {
      // 只有 tools 注入块会注册 alflow 工具与 agent/created 钩子；skills 注入块缺 registry 时自行降级。
      callback({
        tools,
        get: serviceGet,
      })
    },
  }
  apply(ctx as never, { root })
  await new Promise((resolve) => setTimeout(resolve, 80))

  const call = async (path: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> => {
    const route = routes.get(path.split('?')[0]!)
    if (!route) throw new Error(`route not registered: ${path}`)
    const response = await route.fetch(new Request(`http://localhost${path}`, init))
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }
  const command = async (op: string, input: unknown): Promise<Record<string, unknown>> => {
    const response = await call('/api/alflow/command', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op, input }),
    })
    expect(response.status).toBe(200)
    return response.body
  }

  const agent = (sessionId: string, options?: AgentOptions): AnyAgent => {
    const workspaceId = options?.workspaceId ?? 'ws-x'
    const header: Record<string, unknown> = { id: sessionId }
    if (workspaceId) header.workspaceId = workspaceId
    if (options?.cwd) header.cwd = options.cwd
    if (options?.origin) header.origin = options.origin
    if (options?.parentSession) header.parentSession = options.parentSession
    let messages = injections.get(sessionId)
    if (!messages) {
      messages = []
      injections.set(sessionId, messages)
    }
    const captured = messages
    return {
      id: sessionId,
      status: 'idle',
      session: { header },
      inject(message: unknown) {
        captured.push(message)
      },
      followup(message: unknown) {
        captured.push(message)
      },
    }
  }

  const host: Host = {
    registryRows,
    tools,
    injections,
    agent,
    async fireAgentCreated(sessionId, options) {
      const created = agent(sessionId, options)
      for (const handler of [...(listeners.get('agent/created') ?? [])]) {
        await handler({ agent: created })
      }
    },
    command,
    async state() {
      const response = await call('/api/alflow/export')
      expect(response.status).toBe(200)
      return response.body.state as StateShape
    },
    dispose() {
      for (const cleanup of disposers.reverse()) {
        try {
          cleanup()
        } catch {
          // 已释放 / 未初始化完成的资源不阻塞测试清理。
        }
      }
      for (const value of provided.values()) {
        const candidate = value as { dispose?: () => void } | undefined
        try {
          candidate?.dispose?.()
        } catch {
          // 同上。
        }
      }
    },
  }
  hosts.push(host)
  return host
}

const createProject = async (host: Host, input: Record<string, unknown>): Promise<{ id: string }> => {
  const created = await host.command('project.create', input)
  expect(created.ok).toBe(true)
  return created.result as { id: string }
}

/** 正常开发流：入口 + 角色 + gate（有 reject 边）+ 用户验收 + 完成方式；导入到 ws-x 后项目可登记为就绪。 */
const validFlow = {
  templateId: 't-ws-x',
  name: '本工作区流程',
  version: '1',
  workspaceId: 'ws-x',
  steps: [
    { id: 'spec', title: '需求', isStart: true, assigneeRole: 'product_manager' },
    { id: 'dev', title: '开发', assigneeRole: 'developer', gate: true },
    { id: 'accept', title: '验收', approvalBy: 'user', approvalKind: 'acceptance', assigneeRole: 'tester' },
  ],
  edges: [
    { from: 'spec', to: 'dev' },
    { from: 'dev', to: 'accept' },
    { from: 'dev', to: 'spec', kind: 'reject' },
    { from: 'accept', to: 'done' },
  ],
  completionModes: [{ id: 'done', name: '已完成' }],
}

const builderMessageText = (messages: unknown[]): string => {
  const message = messages[0] as { role?: string; source?: { kind?: string }; content?: Array<{ type?: string; text?: string }> } | undefined
  expect(message?.role).toBe('user')
  expect(message?.source).toEqual({ kind: 'alflow-builder' })
  return message?.content?.map((part) => part.text ?? '').join('\n') ?? ''
}

afterEach(async () => {
  for (const host of hosts.splice(0)) host.dispose()
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  root = ''
})

describe('#161 AC-161-22 首会话自动加载 builder —— 真实宿主注入链路', () => {
  it('A/C：会话建项目工具 → 创建者会话立即注入 builder 一次并落盘标记；重启后同一会话不再注入', async () => {
    root = await mkdtemp(join(tmpdir(), 'alflow-builder-host-161-'))
    const host = await startHost()
    host.registryRows[0]!.sessionIds.push('sess-creator')

    const creator = host.agent('sess-creator')
    const tool = host.tools.registered.get('alflow_create_project')
    expect(tool).toBeTruthy()
    const created = await tool!.execute({ name: '会话项目' }, { agent: creator, signal: new AbortController().signal })
    expect(created.ok).toBe(true)
    expect(created.project.creatorSessionId).toBe('sess-creator')
    expect(created.project.workspaceId).toBe('ws-x')
    const projectId = created.project.id as string

    // 工具路径（injectBuilder）已经给当前会话注入：下一轮模型请求前上下文含 builder 正文。
    expect(host.injections.get('sess-creator')).toHaveLength(1)
    const text = builderMessageText(host.injections.get('sess-creator')!)
    expect(text).toContain(BUILDER_TITLE)
    expect(text).toContain(BUILDER_BODY_MARK)
    expect(text).toContain('alflow-workflow-builder')

    // 首会话标记落盘：只记创建者会话。
    let project = (await host.state()).projects.find((p) => p.id === projectId)!
    expect(project.builderOnboarding?.sessionId).toBe('sess-creator')
    expect(typeof project.builderOnboarding?.deliveredAt).toBe('number')

    // agent/created 再次触发同一会话（首会话仍在运行 / 已注入过）：同一进程不重复塞第二段 builder。
    await host.fireAgentCreated('sess-creator')
    expect(host.injections.get('sess-creator')).toHaveLength(1)

    // 模拟重启：同一 store 目录重新 apply()（新进程内存 Set 清空，项目/标记从磁盘读回）。
    host.dispose()
    const restarted = await startHost()
    restarted.registryRows[0]!.sessionIds.push('sess-creator')
    await restarted.fireAgentCreated('sess-creator')
    expect(restarted.injections.get('sess-creator') ?? []).toHaveLength(0)

    // 重启后标记仍在磁盘（跨 store 重载）；项目仍然零模板。
    project = (await restarted.state()).projects.find((p) => p.id === projectId)!
    expect(project.builderOnboarding?.sessionId).toBe('sess-creator')
    expect((await restarted.state()).workflows).toHaveLength(0)
  })

  it('B/C：面板创建项目（无 creatorSessionId）→ 第一个关联会话注入并写标记；重启不重复、零流程期间其它会话仍注入', async () => {
    root = await mkdtemp(join(tmpdir(), 'alflow-builder-host-161-'))
    const host = await startHost()
    const project = await createProject(host, { name: '面板项目', workspaceId: 'ws-x' })
    expect((await host.state()).projects.find((p) => p.id === project.id)?.creatorSessionId).toBeUndefined()
    expect((await host.state()).projects.find((p) => p.id === project.id)?.builderOnboarding ?? null).toBeNull()

    // 第一个关联会话（面板 CTA 新开 / 同工作区首个会话）：注入一次完整 guide 并记为首会话。
    host.registryRows[0]!.sessionIds.push('sess-panel')
    await host.fireAgentCreated('sess-panel')
    expect(host.injections.get('sess-panel')).toHaveLength(1)
    const text = builderMessageText(host.injections.get('sess-panel')!)
    expect(text).toContain(BUILDER_TITLE)
    expect(text).toContain(BUILDER_BODY_MARK)
    let saved = (await host.state()).projects.find((p) => p.id === project.id)!
    expect(saved.builderOnboarding?.sessionId).toBe('sess-panel')
    expect(typeof saved.builderOnboarding?.deliveredAt).toBe('number')

    // 首会话引导完成后再触发（同一进程 / 重启）不重复完整引导。
    await host.fireAgentCreated('sess-panel')
    expect(host.injections.get('sess-panel')).toHaveLength(1)
    host.dispose()
    const restarted = await startHost()
    restarted.registryRows[0]!.sessionIds.push('sess-panel')
    await restarted.fireAgentCreated('sess-panel')
    expect(restarted.injections.get('sess-panel') ?? []).toHaveLength(0)

    // 项目仍无可用流程期间，别的会话（含 dutybot）仍自动加载 builder，但不改写首会话标记。
    restarted.registryRows[0]!.sessionIds.push('dutybot-1')
    await restarted.fireAgentCreated('dutybot-1')
    expect(restarted.injections.get('dutybot-1')).toHaveLength(1)
    expect(builderMessageText(restarted.injections.get('dutybot-1')!)).toContain(BUILDER_TITLE)
    saved = (await restarted.state()).projects.find((p) => p.id === project.id)!
    expect(saved.builderOnboarding?.sessionId).toBe('sess-panel')

    // A 的 agent/created 路径也走真实监听：同一工作区再开新会话 → 零流程期间自动加载。
    restarted.registryRows[0]!.sessionIds.push('sess-new')
    await restarted.fireAgentCreated('sess-new')
    expect(restarted.injections.get('sess-new')).toHaveLength(1)
    saved = (await restarted.state()).projects.find((p) => p.id === project.id)!
    expect(saved.builderOnboarding?.sessionId).toBe('sess-panel')
  })

  it('D：流程就绪后同工作区新会话不再自动注入；创建者首会话仍只引导一次（不依赖 slash）', async () => {
    root = await mkdtemp(join(tmpdir(), 'alflow-builder-host-161-'))
    const host = await startHost()
    host.registryRows[0]!.sessionIds.push('sess-creator')

    const imported = await host.command('workflow.import', { ...validFlow })
    expect(imported.ok).toBe(true)
    const project = await createProject(host, {
      name: '已就绪项目', workspaceId: 'ws-x', creatorSessionId: 'sess-creator', defaultWorkflowId: 't-ws-x',
    })
    expect((await host.state()).projects.find((p) => p.id === project.id)?.defaultWorkflowId).toBe('t-ws-x')

    // 建项目会话是首会话：即使项目已有可用流程，也一次性注入完整引导并记标记。
    await host.fireAgentCreated('sess-creator')
    expect(host.injections.get('sess-creator')).toHaveLength(1)
    expect(builderMessageText(host.injections.get('sess-creator')!)).toContain(BUILDER_TITLE)
    expect((await host.state()).projects.find((p) => p.id === project.id)?.builderOnboarding?.sessionId).toBe('sess-creator')

    // 项目流程就绪且首会话已引导：同工作区新会话 / dutybot 不再被自动塞 builder。
    host.registryRows[0]!.sessionIds.push('dutybot-ready')
    await host.fireAgentCreated('dutybot-ready')
    expect(restartedCount(host, 'dutybot-ready')).toBe(0)

    // 重启后同一创建者会话也不重复。
    host.dispose()
    const restarted = await startHost()
    restarted.registryRows[0]!.sessionIds.push('sess-creator', 'dutybot-ready')
    await restarted.fireAgentCreated('sess-creator')
    await restarted.fireAgentCreated('dutybot-ready')
    expect(restarted.injections.get('sess-creator') ?? []).toHaveLength(0)
    expect(restarted.injections.get('dutybot-ready') ?? []).toHaveLength(0)

    // 同工作区另有一个待初始化项目（零可用流程）：新建会话仍自动加载 builder（扩展 D），
    // 已就绪项目 p1 的首会话标记不被改写。
    const pending = await createProject(restarted, { name: '待初始化项目', workspaceId: 'ws-x' })
    restarted.registryRows[0]!.sessionIds.push('sess-after-reset')
    await restarted.fireAgentCreated('sess-after-reset')
    expect(restarted.injections.get('sess-after-reset')).toHaveLength(1)
    expect(builderMessageText(restarted.injections.get('sess-after-reset')!)).toContain(BUILDER_TITLE)
    const after = await restarted.state()
    expect(after.projects.find((p) => p.id === project.id)?.builderOnboarding?.sessionId).toBe('sess-creator')
    expect(after.projects.find((p) => p.id === pending.id)?.builderOnboarding?.sessionId).toBe('sess-after-reset')
  })

  it('E：注入发生在 agent/created（首轮模型请求前），不依赖用户输入 slash；子代理 / fork 不被注入', async () => {
    root = await mkdtemp(join(tmpdir(), 'alflow-builder-host-161-'))
    const host = await startHost()
    await createProject(host, { name: '零模板项目', workspaceId: 'ws-x', creatorSessionId: 'sess-root' })
    host.registryRows[0]!.sessionIds.push('sess-root')

    // agent/created 时没有任何用户消息 / slash：直接由宿主监听触发 inject。
    await host.fireAgentCreated('sess-root')
    expect(host.injections.get('sess-root')).toHaveLength(1)

    // 子代理（origin=subagent）与带 parentSession 的 fork 不注入 builder。
    await host.fireAgentCreated('sess-sub', { origin: 'subagent', parentSession: 'sess-root' })
    expect(host.injections.get('sess-sub') ?? []).toHaveLength(0)
    await host.fireAgentCreated('sess-fork', { parentSession: 'sess-root' })
    expect(host.injections.get('sess-fork') ?? []).toHaveLength(0)
  })
})

/** 读取会话累计注入数（未 inject 过视为 0）。 */
function restartedCount(host: Host, sessionId: string): number {
  return (host.injections.get(sessionId) ?? []).length
}

describe('#161 builder 注入判定纯函数边界', () => {
  const baseProject = {
    id: 'p1', name: 'P1', workspaceId: 'ws-x', createdAt: 1, archived: false,
  } as const
  const flow = {
    templateId: 't', workspaceId: 'ws-x', name: '流程', version: '1',
    steps: [{ id: 'a', title: 'A', isStart: true, assigneeRole: 'developer' }],
    edges: [{ from: 'a', to: 'done' }],
  } as never

  it('创建者首会话：未送达才注入并标记；已送达即使零流程也不再重复', () => {
    const first = resolveBuilderInjectionPlan({
      sessionId: 's1', projects: [{ ...baseProject, creatorSessionId: 's1' } as never], tickets: [], workflows: [],
    })
    expect(first).toEqual({ inject: true, markProjectIds: ['p1'] })
    const again = resolveBuilderInjectionPlan({
      sessionId: 's1',
      projects: [{ ...baseProject, creatorSessionId: 's1', builderOnboarding: { sessionId: 's1', deliveredAt: 1 } } as never],
      tickets: [],
      workflows: [],
    })
    expect(again).toEqual({ inject: false, markProjectIds: [] })
  })

  it('首会话之外：零可用流程注入但不改标记；流程就绪后不注入', () => {
    const project = { ...baseProject, creatorSessionId: 's1', builderOnboarding: { sessionId: 's1', deliveredAt: 1 } } as never
    const zero = resolveBuilderInjectionPlan({
      sessionId: 's2', projects: [project], tickets: [], workflows: [], workspaceId: 'ws-x',
    })
    expect(zero).toEqual({ inject: true, markProjectIds: [] })
    const readyProject = { ...baseProject, creatorSessionId: 's1', builderOnboarding: { sessionId: 's1', deliveredAt: 1 }, defaultWorkflowId: 't' } as never
    const ready = resolveBuilderInjectionPlan({
      sessionId: 's2', projects: [readyProject], tickets: [], workflows: [flow], workspaceId: 'ws-x',
    })
    expect(ready).toEqual({ inject: false, markProjectIds: [] })
  })

  it('面板创建项目：第一个关联 / 同工作区会话注入并记为首会话；已就绪项目的弱关联不误记', () => {
    const first = resolveBuilderInjectionPlan({
      sessionId: 's-panel', projects: [baseProject as never], tickets: [], workflows: [], workspaceId: 'ws-x',
    })
    expect(first).toEqual({ inject: true, markProjectIds: ['p1'] })
    // 已被别的会话记为首会话 → 第二个会话零流程时仍注入但不覆盖标记。
    const second = resolveBuilderInjectionPlan({
      sessionId: 's-other',
      projects: [{ ...baseProject, builderOnboarding: { sessionId: 's-panel', deliveredAt: 1 } } as never],
      tickets: [], workflows: [], workspaceId: 'ws-x',
    })
    expect(second).toEqual({ inject: true, markProjectIds: [] })
    // 面板项目已就绪：仅同工作区弱关联的首个会话不注入（不把无关会话记成首会话）。
    const ready = resolveBuilderInjectionPlan({
      sessionId: 's-other',
      projects: [{ ...baseProject, defaultWorkflowId: 't' } as never],
      tickets: [], workflows: [flow], workspaceId: 'ws-x',
    })
    expect(ready).toEqual({ inject: false, markProjectIds: [] })
  })

  it('面板创建项目：通过票归属 / 显式 projectId 关联的首会话，即使项目已就绪也一次性引导', () => {
    const viaTicket = resolveBuilderInjectionPlan({
      sessionId: 's-owner',
      projects: [{ ...baseProject, defaultWorkflowId: 't' } as never],
      tickets: [{ projectId: 'p1', archived: false, sessionId: 's-owner' } as never],
      workflows: [flow],
    })
    expect(viaTicket).toEqual({ inject: true, markProjectIds: ['p1'] })
    const viaForced = resolveBuilderInjectionPlan({
      sessionId: 's-tool',
      projects: [{ ...baseProject, defaultWorkflowId: 't' } as never],
      tickets: [], workflows: [flow], forcedProjectId: 'p1',
    })
    expect(viaForced).toEqual({ inject: true, markProjectIds: ['p1'] })
  })
})
