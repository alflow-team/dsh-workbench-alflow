// #162 新会话统一加载 alflow-role-main：纯逻辑 + 宿主装配（mock ctx + apply）单测。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dsh/server'
import {
  activeProjectsForWorkspace,
  buildIntakeSeedForProjects,
  createIntakeSeedLedger,
  isBlankIntakeSession,
  isIntakeSeedEligible,
  multiProjectSeedText,
  newTaskSeedText,
  promptIntakeSeed,
  resolveIntakeWorkspaceId,
  sortIntakeProjects,
  type IntakeSeedProject,
} from '../src/host/intake-seed'
import type { WorkspaceRegistryLike } from '../src/host/platform-services'

type Route = { path: string; methods?: string[]; fetch(request: Request): Promise<Response> | Response }
type Handler = (...args: any[]) => any

interface Harness {
  routes: Map<string, Route>
  handlers: Map<string, Handler[]>
  services: Record<string, unknown>
  prompt: ReturnType<typeof vi.fn>
  trigger(event: string, ...args: unknown[]): void
  invoke(event: string, ...args: unknown[]): Promise<unknown>
  post(payload: unknown): Promise<{ status: number; body: Record<string, unknown> }>
  command(op: string, input: unknown): Promise<any>
  flush(ms?: number): Promise<void>
  dispose(): Promise<void>
}

async function createHarness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'alflow-intake-seed-'))
  const routes = new Map<string, Route>()
  const handlers = new Map<string, Handler[]>()
  const disposers: Array<() => void> = []
  const provided = new Map<string, unknown>()
  const services: Record<string, unknown> = {}
  const prompt = vi.fn(async (_request: unknown, _signal: AbortSignal) => ({ accepted: true }))
  services.sessionController = { prompt }
  services.agents = {
    get: () => undefined,
    list: () => [],
    turnBoundaryOf: (session: any) => session?.__boundary ?? { openTurnStartSeq: null, lastTurn: 0 },
  }
  const workspaces: Array<{ id: string; workspaceId?: string; path?: string; sessionIds: string[] }> = [
    { id: 'ws-a', path: '/work/a', sessionIds: [] },
  ]
  services.workspaceRegistry = { list: () => workspaces }

  const ctx: any = {
    connection: { fetch: { register(route: Route) { routes.set(route.path, route) } } },
    get(name: string) { return services[name] ?? provided.get(name) },
    provide(name: string, value: unknown) { provided.set(name, value) },
    inject(_deps: string[], callback: (scoped: unknown) => unknown) { callback(ctx) },
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {
        const current = handlers.get(event) ?? []
        const index = current.indexOf(handler)
        if (index >= 0) current.splice(index, 1)
      }
    },
    effect(fn: () => unknown) {
      const result = fn()
      if (typeof result === 'function') disposers.push(result as () => void)
    },
    tools: {
      register: vi.fn(() => () => {}),
      guard: vi.fn(() => () => {}),
    },
  }
  apply(ctx as never, { root })
  await new Promise((resolve) => setTimeout(resolve, 60))

  const harness: Harness = {
    routes,
    handlers,
    services,
    prompt,
    trigger(event, ...args) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(...args)
    },
    async invoke(event, ...args) {
      const handler = handlers.get(event)?.[0]
      return handler ? await handler(...args) : undefined
    },
    async post(payload) {
      const route = routes.get('/api/alflow/command')
      if (!route) throw new Error('command 路由未注册')
      const response = await route.fetch(new Request('http://localhost/api/alflow/command', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }))
      return { status: response.status, body: await response.json() as Record<string, unknown> }
    },
    async command(op, input) {
      const response = await harness.post({ op, input })
      expect(response.status, JSON.stringify(response.body)).toBe(200)
      return response.body.result
    },
    async flush(ms = 40) {
      await new Promise((resolve) => setTimeout(resolve, ms))
    },
    async dispose() {
      for (const dispose of [...disposers].reverse()) {
        try { dispose() } catch {}
      }
      const service = provided.get('alflowWorkbench') as { dispose?: () => void } | undefined
      try { service?.dispose?.() } catch {}
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    },
  }
  return harness
}

function sessionOf(id: string, options: {
  workspaceId?: string
  cwd?: string
  header?: Record<string, unknown>
  boundary?: { openTurnStartSeq: number | null; lastTurn: number }
  seq?: number
} = {}) {
  return {
    id,
    seq: options.seq ?? 0,
    header: {
      id,
      ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.header ?? {}),
    },
    ...(options.boundary ? { __boundary: options.boundary } : {}),
  }
}

function project(id: string, name: string, extra: Partial<IntakeSeedProject> = {}): IntakeSeedProject {
  return { id, name, createdAt: 1, ...extra }
}

describe('intake-seed 纯逻辑', () => {
  it('种子文本：单项目点名；多项目列候选并提示建票前确认；都以 /alflow-role-main 开头', () => {
    expect(newTaskSeedText('alflow-docs')).toBe(
      '/alflow-role-main\n\n开始一个新的 AlFlow 会话：项目「alflow-docs」。',
    )
    expect(multiProjectSeedText(['A', 'B'])).toBe(
      '/alflow-role-main\n\n开始一个新的 AlFlow 会话（本工作区绑定了多个 AlFlow 项目：A、B；建票前先确认目标项目）。',
    )
    expect(buildIntakeSeedForProjects([])).toBeUndefined()
    expect(buildIntakeSeedForProjects([project('p1', '唯一项目')])).toBe(newTaskSeedText('唯一项目'))
    expect(buildIntakeSeedForProjects([
      project('b', 'B', { createdAt: 2 }),
      project('a', 'A', { createdAt: 2 }),
      project('archived', '归档', { archived: true }),
    ])).toBe(multiProjectSeedText(['A', 'B']))
  })

  it('候选排序确定性：createdAt 升序、id 升序；归档与其它 workspace 不计入', () => {
    const projects = [
      project('p-c', 'C', { workspaceId: 'ws-a', createdAt: 2 }),
      project('p-b', 'B', { workspaceId: 'ws-a', createdAt: 1 }),
      project('p-a', 'A', { workspaceId: 'ws-a', createdAt: 2 }),
      project('p-archived', '归档', { workspaceId: 'ws-a', archived: true, createdAt: 99 }),
      project('p-other', '别的', { workspaceId: 'ws-b', createdAt: 99 }),
    ]
    expect(sortIntakeProjects(projects).map((p) => p.id)).toEqual([
      'p-b', 'p-a', 'p-c', 'p-archived', 'p-other',
    ])
    const active = activeProjectsForWorkspace(projects, 'ws-a')
    expect(active.map((p) => p.id)).toEqual(['p-b', 'p-a', 'p-c'])
    expect(buildIntakeSeedForProjects(active)).toBe(multiProjectSeedText(['B', 'A', 'C']))
    expect(activeProjectsForWorkspace(projects, 'ws-none')).toEqual([])
    expect(activeProjectsForWorkspace(projects, undefined)).toEqual([])
  })

  it('资格：普通顶层空白才投；子代理 / side / rewind / fork / 子代理深度 / 已知节点会话 / 已开始 turn 都不投', () => {
    const plain = sessionOf('s-plain')
    expect(isIntakeSeedEligible(plain)).toBe(true)
    for (const header of [
      { origin: 'subagent' },
      { origin: 'side' },
      { origin: 'rewind' },
      { parentSession: 'main-0' },
      { delegationDepth: 1 },
      { isSeeded: true },
    ]) {
      expect(isIntakeSeedEligible(sessionOf('s-x', { header })), JSON.stringify(header)).toBe(false)
    }
    expect(isIntakeSeedEligible(plain, { knownNodeSessions: new Set(['s-plain']) })).toBe(false)
    // 恢复过的空白会话：seq 可能是 1（session/end-seed），但 turnBoundary 仍判空白 → 可投一次。
    expect(isBlankIntakeSession(sessionOf('s-restored', { seq: 1 }), { openTurnStartSeq: null, lastTurn: 0 })).toBe(true)
    expect(isIntakeSeedEligible(sessionOf('s-restored', { seq: 1 }), {
      boundary: { openTurnStartSeq: null, lastTurn: 0 },
    })).toBe(true)
    expect(isIntakeSeedEligible(sessionOf('s-talked'), {
      boundary: { openTurnStartSeq: null, lastTurn: 1 },
    })).toBe(false)
    expect(isIntakeSeedEligible(sessionOf('s-open-turn'), {
      boundary: { openTurnStartSeq: 2, lastTurn: 0 },
    })).toBe(false)
    // 旧宿主没有 turnBoundaryOf → 回退 seq === 0。
    expect(isIntakeSeedEligible(sessionOf('s-old-seq-1', { seq: 1 }))).toBe(false)
    expect(isIntakeSeedEligible(sessionOf('s-old-seq-0', { seq: 0 }))).toBe(true)
    expect(isIntakeSeedEligible(undefined)).toBe(false)
    expect(isIntakeSeedEligible({ header: {} })).toBe(false)
  })

  it('workspace 解析顺序：header.workspaceId → registry.sessionIds → cwd 精确匹配；子目录 / 缺失不投', () => {
    const registry: WorkspaceRegistryLike = {
      list: () => [
        { id: 'ws-cwd', path: '/work/cwd', sessionIds: [] },
        { id: 'ws-member', sessionIds: ['s-member'] },
      ],
    }
    expect(resolveIntakeWorkspaceId({
      sessionId: 's-header',
      headerWorkspaceId: 'ws-header',
      cwd: '/work/cwd',
      registry,
    })).toBe('ws-header')
    expect(resolveIntakeWorkspaceId({
      sessionId: 's-member',
      cwd: '/work/other',
      registry,
    })).toBe('ws-member')
    expect(resolveIntakeWorkspaceId({
      sessionId: 's-cwd',
      cwd: '/work/cwd',
      registry,
    })).toBe('ws-cwd')
    expect(resolveIntakeWorkspaceId({
      sessionId: 's-cwd-trailing',
      cwd: '/work/cwd/',
      registry,
    })).toBe('ws-cwd')
    expect(resolveIntakeWorkspaceId({
      sessionId: 's-subdir',
      cwd: '/work/cwd/sub',
      registry,
    })).toBeUndefined()
    expect(resolveIntakeWorkspaceId({ sessionId: 's-none', cwd: '/work/elsewhere', registry })).toBeUndefined()
    expect(resolveIntakeWorkspaceId({ sessionId: 's-no-registry' })).toBeUndefined()
  })

  it('去重账本：投递前占位；accepted 后保留；确定未投出去才释放', () => {
    const ledger = createIntakeSeedLedger()
    expect(ledger.has('s1')).toBe(false)
    expect(ledger.claim('s1')).toBe(true)
    expect(ledger.has('s1')).toBe(true)
    expect(ledger.isPending('s1')).toBe(true)
    expect(ledger.isSent('s1')).toBe(false)
    // 并发 / 重复事件：占位期间不能再次占位。
    expect(ledger.claim('s1')).toBe(false)
    ledger.release('s1')
    expect(ledger.has('s1')).toBe(false)
    expect(ledger.claim('s1')).toBe(true)
    ledger.confirm('s1')
    expect(ledger.isSent('s1')).toBe(true)
    expect(ledger.isPending('s1')).toBe(false)
    expect(ledger.claim('s1')).toBe(false)
    ledger.release('s1')
    // 已确认 accepted 的不能被释放后重投。
    expect(ledger.has('s1')).toBe(true)
  })

  it('投递重试：accepted=false / 普通抛错按 5×200ms 重试；确定性错误（会话不存在）不重试', async () => {
    const wait = vi.fn(async () => {})
    const requestIds: string[] = []
    const seen: Array<{ sessionId: string; mode: string; text: string }> = []
    let calls = 0
    const ok = await promptIntakeSeed({
      sessionId: 's1',
      text: newTaskSeedText('P'),
      makeRequestId: () => 'req-1',
      wait,
      prompt: async (request) => {
        calls += 1
        requestIds.push(request.requestId)
        seen.push({ sessionId: request.sessionId, mode: request.mode, text: request.content[0]!.text })
        if (calls < 3) throw new Error('会话暂不可用')
        return { accepted: true }
      },
    })
    expect(ok).toMatchObject({ accepted: true, attempts: 3, requestId: 'req-1' })
    expect(requestIds).toEqual(['req-1', 'req-1', 'req-1'])
    expect(seen[0]).toEqual({ sessionId: 's1', mode: 'queue', text: newTaskSeedText('P') })
    expect(wait).toHaveBeenCalledTimes(2)
    expect(wait).toHaveBeenCalledWith(200)

    wait.mockClear()
    let falseCalls = 0
    const exhausted = await promptIntakeSeed({
      sessionId: 's2',
      text: newTaskSeedText('P'),
      makeRequestId: () => 'req-2',
      wait,
      prompt: async () => {
        falseCalls += 1
        return { accepted: false }
      },
    })
    expect(exhausted).toMatchObject({ accepted: false, attempts: 5 })
    expect(falseCalls).toBe(5)
    expect(wait).toHaveBeenCalledTimes(4)

    wait.mockClear()
    let definitiveCalls = 0
    const definitive = await promptIntakeSeed({
      sessionId: 's-missing',
      text: newTaskSeedText('P'),
      makeRequestId: () => 'req-3',
      wait,
      prompt: async () => {
        definitiveCalls += 1
        throw Object.assign(new Error('nope'), { code: 'session/not-found' })
      },
    })
    expect(definitive).toMatchObject({ accepted: false, attempts: 1, definitive: true })
    expect(definitiveCalls).toBe(1)
    expect(wait).not.toHaveBeenCalled()

    const unavailable = await promptIntakeSeed({
      sessionId: 's4',
      text: newTaskSeedText('P'),
      makeRequestId: () => 'req-4',
    })
    expect(unavailable).toMatchObject({ accepted: false, attempts: 0 })
  })
})

describe('宿主 session/created 种子投递（mock ctx + apply）', () => {
  let harness: Harness | undefined

  afterEach(async () => {
    await harness?.dispose()
    harness = undefined
  })

  it('AC-4/AC-10：活跃项目工作区的普通顶层空白新会话 → 恰投一次种子、进 intake、首轮拦截，turn/end 后恢复', async () => {
    harness = await createHarness()
    const h = harness
    await h.command('project.create', { name: 'alflow-docs', workspaceId: 'ws-a' })
    const session = sessionOf('main-native-1', { workspaceId: 'ws-a' })

    h.trigger('session/created', session)
    await vi.waitFor(() => expect(h.prompt).toHaveBeenCalledTimes(1), { timeout: 2000 })
    expect(h.prompt).toHaveBeenCalledWith(
      {
        sessionId: 'main-native-1',
        requestId: expect.any(String),
        mode: 'queue',
        content: [{ type: 'text', text: newTaskSeedText('alflow-docs') }],
      },
      expect.any(AbortSignal),
    )

    // 同一空白会话复用 / 重复 session/created：不重复投递。
    h.trigger('session/created', session)
    await h.flush(80)
    expect(h.prompt).toHaveBeenCalledTimes(1)

    const call = { name: 'alflow_create_ticket', arguments: '{}', agent: { id: 'main-native-1' } }
    const blocked = await h.invoke('tools/execute', call, async () => ({ ok: true })) as {
      isError?: boolean
      error?: { info?: { code?: string } }
    }
    expect(blocked).toMatchObject({
      isError: true,
      error: { info: { code: 'alflow_intake_clarification_required' } },
    })

    h.trigger('session/event', session, { type: 'turn/end' })
    const allowed = await h.invoke('tools/execute', call, async () => ({ ok: true }))
    expect(allowed).toEqual({ ok: true })
  })

  it('AC-6：子代理 / side / rewind / fork / 已开始 turn / 非 AlFlow 工作区 / 归档项目工作区都不投、不进 intake', async () => {
    harness = await createHarness()
    const h = harness
    await h.command('project.create', { name: '活跃项目', workspaceId: 'ws-a' })
    const archived = await h.command('project.create', { name: '归档项目', workspaceId: 'ws-archived' })
    await h.command('project.archive', { projectId: archived.id, archived: true })
    ;(h.services.workspaceRegistry as WorkspaceRegistryLike).list = () => [
      { id: 'ws-a', path: '/work/a', sessionIds: [] },
      { id: 'ws-archived', path: '/work/archived', sessionIds: [] },
    ]

    const sessions = [
      sessionOf('s-subagent', { workspaceId: 'ws-a', header: { origin: 'subagent', parentSession: 'main-x' } }),
      sessionOf('s-side', { workspaceId: 'ws-a', header: { origin: 'side' } }),
      sessionOf('s-rewind', { workspaceId: 'ws-a', header: { origin: 'rewind', parentSession: 'main-y' } }),
      sessionOf('s-fork', { workspaceId: 'ws-a', header: { parentSession: 'main-z' } }),
      sessionOf('s-depth', { workspaceId: 'ws-a', header: { delegationDepth: 1 } }),
      sessionOf('s-seeded', { workspaceId: 'ws-a', header: { isSeeded: true } }),
      sessionOf('s-talked', { workspaceId: 'ws-a', boundary: { openTurnStartSeq: null, lastTurn: 1 } }),
      sessionOf('s-non-alflow', { cwd: '/work/other' }),
      sessionOf('s-archived', { workspaceId: 'ws-archived' }),
    ]
    for (const session of sessions) h.trigger('session/created', session)
    await h.flush(120)
    expect(h.prompt).not.toHaveBeenCalled()

    // 不进 intake：这些会话的 alflow_create_ticket 不被首轮门禁拦截。
    for (const session of sessions) {
      const result = await h.invoke(
        'tools/execute',
        { name: 'alflow_create_ticket', arguments: '{}', agent: { id: session.id } },
        async () => ({ ok: true }),
      )
      expect(result).toEqual({ ok: true })
    }

    // 对照：普通空白顶层会话正常投递（证明上面的 0 次不是监听没装上）。
    h.trigger('session/created', sessionOf('s-valid', { workspaceId: 'ws-a' }))
    await vi.waitFor(() => expect(h.prompt).toHaveBeenCalledTimes(1), { timeout: 2000 })
  })

  it('AC-6：旧宿主没有 turnBoundaryOf 时回退 seq===0；已开始过 turn 的恢复会话不投', async () => {
    harness = await createHarness()
    const h = harness
    await h.command('project.create', { name: '活跃项目', workspaceId: 'ws-a' })
    h.services.agents = { get: () => undefined, list: () => [] }

    h.trigger('session/created', sessionOf('s-seq-1', { workspaceId: 'ws-a', seq: 1 }))
    await h.flush(80)
    expect(h.prompt).not.toHaveBeenCalled()

    h.trigger('session/created', sessionOf('s-seq-0', { workspaceId: 'ws-a', seq: 0 }))
    await vi.waitFor(() => expect(h.prompt).toHaveBeenCalledTimes(1), { timeout: 2000 })
  })

  it('AC-7：session/created 已接受后再触发 / 再走 platform.promptSession 都不重复；promptSession 先接受的也不被创建事件重投', async () => {
    harness = await createHarness()
    const h = harness
    await h.command('project.create', { name: '去重项目', workspaceId: 'ws-a' })
    const seed = newTaskSeedText('去重项目')

    // 路径一：宿主先投，之后其它路径再来同一个种子 → 幂等成功、不再投。
    h.trigger('session/created', sessionOf('main-host-first', { workspaceId: 'ws-a' }))
    await vi.waitFor(() => expect(h.prompt).toHaveBeenCalledTimes(1), { timeout: 2000 })
    const deduped = await h.post({
      op: 'platform.promptSession',
      input: { sessionId: 'main-host-first', text: seed },
    })
    expect(deduped.status).toBe(200)
    expect(deduped.body).toMatchObject({ ok: true, result: { ok: true, sessionId: 'main-host-first', deduped: true } })
    h.trigger('session/created', sessionOf('main-host-first', { workspaceId: 'ws-a' }))
    await h.flush(80)
    expect(h.prompt).toHaveBeenCalledTimes(1)

    // 路径二：老的 platform.promptSession 先投种子，随后 session/created → 不再投。
    const legacy = await h.post({
      op: 'platform.promptSession',
      input: { sessionId: 'main-legacy', text: seed },
    })
    expect(legacy.status).toBe(200)
    expect(h.prompt).toHaveBeenCalledTimes(2)
    h.trigger('session/created', sessionOf('main-legacy', { workspaceId: 'ws-a' }))
    await h.flush(80)
    expect(h.prompt).toHaveBeenCalledTimes(2)

    // 非种子文本的 promptSession 行为不变（不写种子去重集合）。
    const other = await h.post({
      op: 'platform.promptSession',
      input: { sessionId: 'main-other', text: '现在只回复：要做什么？' },
    })
    expect(other.status).toBe(200)
    expect(h.prompt).toHaveBeenCalledTimes(3)
  })

  it('AC-9：accepted=false 重试后成功；始终失败只 warn、不进 intake、会话创建不报错；释放后复用可重试', async () => {
    harness = await createHarness()
    const h = harness
    await h.command('project.create', { name: '重试项目', workspaceId: 'ws-a' })

    let attempts = 0
    h.prompt.mockImplementation(async () => {
      attempts += 1
      return { accepted: attempts >= 3 }
    })
    const retrySession = sessionOf('main-retry', { workspaceId: 'ws-a' })
    // session/created 监听器同步返回、不抛错（抛错会否决创建）。
    expect(() => h.trigger('session/created', retrySession)).not.toThrow()
    await vi.waitFor(() => expect(h.prompt).toHaveBeenCalledTimes(3), { timeout: 3000 })
    // 接受后立刻进 intake（首轮门禁生效）。
    await vi.waitFor(async () => {
      const blocked = await h.invoke(
        'tools/execute',
        { name: 'alflow_create_ticket', arguments: '{}', agent: { id: 'main-retry' } },
        async () => ({ ok: true }),
      ) as { isError?: boolean; error?: { info?: { code?: string } } }
      expect(blocked?.error?.info?.code).toBe('alflow_intake_clarification_required')
    }, { timeout: 2000 })

    h.prompt.mockClear()
    h.prompt.mockImplementation(async () => ({ accepted: false }))
    const failSession = sessionOf('main-fail', { workspaceId: 'ws-a' })
    expect(() => h.trigger('session/created', failSession)).not.toThrow()
    await vi.waitFor(() => expect(h.prompt).toHaveBeenCalledTimes(5), { timeout: 3000 })
    await h.flush(50)
    // 失败不进 intake。
    const notBlocked = await h.invoke(
      'tools/execute',
      { name: 'alflow_create_ticket', arguments: '{}', agent: { id: 'main-fail' } },
      async () => ({ ok: true }),
    )
    expect(notBlocked).toEqual({ ok: true })

    // 释放占位：同一空白会话下次复用（再次 session/created）允许重试并成功。
    h.prompt.mockClear()
    h.prompt.mockImplementation(async () => ({ accepted: true }))
    h.trigger('session/created', failSession)
    await vi.waitFor(() => expect(h.prompt).toHaveBeenCalledTimes(1), { timeout: 2000 })
  })

  it('AC-8：多项目共用工作区 → 列候选（createdAt 升序）不指定目标；归档项目不计入；无活跃项目不投', async () => {
    harness = await createHarness()
    const h = harness
    await h.command('project.create', { name: '甲项目', workspaceId: 'ws-multi' })
    await new Promise((resolve) => setTimeout(resolve, 12))
    await h.command('project.create', { name: '乙项目', workspaceId: 'ws-multi' })
    const archived = await h.command('project.create', { name: '归档项目', workspaceId: 'ws-multi' })
    await h.command('project.archive', { projectId: archived.id, archived: true })
    ;(h.services.workspaceRegistry as WorkspaceRegistryLike).list = () => [
      { id: 'ws-a', path: '/work/a', sessionIds: [] },
      { id: 'ws-multi', path: '/work/multi', sessionIds: [] },
      { id: 'ws-empty', path: '/work/empty', sessionIds: [] },
    ]

    h.trigger('session/created', sessionOf('main-multi', { workspaceId: 'ws-multi' }))
    await vi.waitFor(() => expect(h.prompt).toHaveBeenCalledTimes(1), { timeout: 2000 })
    expect(h.prompt.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 'main-multi',
      content: [{ type: 'text', text: multiProjectSeedText(['甲项目', '乙项目']) }],
    })

    h.trigger('session/created', sessionOf('main-empty', { workspaceId: 'ws-empty' }))
    await h.flush(80)
    expect(h.prompt).toHaveBeenCalledTimes(1)
  })

  it('workspace 解析三种来源（header / registry.sessionIds / cwd 精确匹配）都能投；cwd 子目录不投', async () => {
    harness = await createHarness()
    const h = harness
    await h.command('project.create', { name: '解析项目', workspaceId: 'ws-a' })
    const registry = h.services.workspaceRegistry as WorkspaceRegistryLike
    registry.list = () => [
      { id: 'ws-a', path: '/work/a', sessionIds: ['main-by-member'] },
    ]

    h.trigger('session/created', sessionOf('main-by-header', { workspaceId: 'ws-a' }))
    await vi.waitFor(() => expect(h.prompt).toHaveBeenCalledTimes(1), { timeout: 2000 })

    h.trigger('session/created', sessionOf('main-by-member', { cwd: '/work/elsewhere' }))
    await vi.waitFor(() => expect(h.prompt).toHaveBeenCalledTimes(2), { timeout: 2000 })

    h.trigger('session/created', sessionOf('main-by-cwd', { cwd: '/work/a' }))
    await vi.waitFor(() => expect(h.prompt).toHaveBeenCalledTimes(3), { timeout: 2000 })

    h.trigger('session/created', sessionOf('main-by-subdir', { cwd: '/work/a/sub' }))
    await h.flush(80)
    expect(h.prompt).toHaveBeenCalledTimes(3)
  })
})
