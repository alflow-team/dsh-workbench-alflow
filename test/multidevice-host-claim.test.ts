import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dsh/server'
import { ALFLOW_TOOLS, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { RuntimeSkillProviderLike, RuntimeSkillRegistryLike } from '../src/host/role-skills'

type Route = { path: string; fetch(request: Request): Promise<Response> | Response }

let root: string
let routes: Map<string, Route>
let provider: RuntimeSkillProviderLike | undefined
let agent: {
  id: string
  session: { id: string; header: { id: string; cwd: string } }
  ctx: { tools: { restrict: ReturnType<typeof vi.fn> } }
}
let agent2: typeof agent
let guardFn: ((execution: GuardExecution) => string | undefined) | undefined
let toolDefs: Map<string, { name: string; execute(args: any, exec: any): Promise<any> }>

async function post(payload: unknown): Promise<Record<string, unknown>> {
  const route = routes.get('/api/alflow/command')
  if (!route) throw new Error('command route missing')
  const response = await route.fetch(new Request('http://localhost/api/alflow/command', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }))
  return (await response.json()) as Record<string, unknown>
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-md-host-claim-'))
  routes = new Map()
  provider = undefined
  guardFn = undefined
  toolDefs = new Map()
  const makeAgent = (id: string) => ({
    id,
    session: { id, header: { id, cwd: '/work/other' } },
    ctx: { tools: { restrict: vi.fn(() => () => undefined) } },
  })
  agent = makeAgent('main-1')
  agent2 = makeAgent('main-2')
  const tools: ToolRuntimeLike = {
    register: vi.fn((definition: unknown) => {
      const tool = definition as { name: string; execute(args: any, exec: any): Promise<any> }
      toolDefs.set(tool.name, tool)
      return undefined
    }),
    guard: vi.fn((fn: (execution: GuardExecution) => string | undefined) => {
      guardFn = fn
      return () => undefined
    }),
  }
  const skills: RuntimeSkillRegistryLike = {
    registerProvider(create) {
      provider = create({ invalidate: vi.fn() })
      return vi.fn()
    },
  }
  const allAgents = [agent, agent2]
  const services: Record<string, unknown> = {
    tools,
    skills,
    agents: {
      get: (id: string) => allAgents.find((item) => item.id === id),
      list: () => allAgents,
    },
    sessionController: {
      resolveAgent: async (id: string) => {
        const found = allAgents.find((item) => item.id === id)
        return found ? { agent: found } : undefined
      },
    },
  }
  const ctx = {
    connection: {
      fetch: {
        register(route: Route) {
          routes.set(route.path, route)
        },
      },
    },
    get(name: string) {
      return services[name]
    },
    inject(_deps: string[], callback: (scoped: Record<string, unknown>) => void) {
      callback({
        tools,
        skills,
        get: (name: string) => services[name],
      })
    },
  }
  apply(ctx as never, { root })
  await new Promise((resolve) => setTimeout(resolve, 80))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('#70 r2 session.claimMain 被拒路径', () => {
  it('租约有效期内另一会话 claim → 外层命令不抛错，result.ok=false + main_lease_held + lease；宿主 force 接管可换 main（#23 授权 + A 租约）', async () => {
    expect(ALFLOW_TOOLS.length).toBeGreaterThan(0)
    const project = await post({
      op: 'project.create',
      input: { name: '多 main 项目', workspaceId: 'ws-new' },
    })
    const projectId = (project.result as { id: string }).id
    const claimed = await post({ op: 'session.claimMain', input: { projectId, sessionId: agent.id } })
    expect(claimed.ok).toBe(true)
    expect((claimed.result as { ok?: boolean }).ok).toBe(true)

    // 第二个会话的 claim 被拒：不是 HTTP / 命令错误，result 里返回 main_lease_held + lease。
    const rejected = await post({ op: 'session.claimMain', input: { projectId, sessionId: agent2.id } })
    expect(rejected.ok).toBe(true)
    const result = rejected.result as { ok: boolean; error?: { code?: string; message?: string }; lease?: Record<string, unknown> }
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('main_lease_held')
    expect(result.lease?.sessionId).toBe(agent.id)
    expect(Number(result.lease?.remainingMs)).toBeGreaterThan(0)

    // 再次用原持有者 claim 仍成功（幂等续期），证明被拒会话没有破坏既有租约。
    const again = await post({ op: 'session.claimMain', input: { projectId, sessionId: agent.id } })
    expect((again.result as { ok?: boolean }).ok).toBe(true)
    // guard 已注册，第二个会话（非 main、非绑定票）依旧不能调用 main 专属工具。
    expect(guardFn?.({ name: 'alflow_release_main', agent: { sessionId: agent2.id } } as never)).toBeTruthy()

    // ── #23：alflow_claim_main 工具仍只接受「已是该项目 main」的会话；非 main 用 force=true 也不能自封 main。
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(guardFn?.({ name: 'alflow_move_ticket', agent: { sessionId: agent.id } } as never)).toBeUndefined()
    const claimTool = toolDefs.get('alflow_claim_main')
    expect(claimTool).toBeTruthy()
    const denied = await claimTool!.execute({ projectId, force: true }, {
      agent: { sessionId: agent2.id },
      signal: new AbortController().signal,
    })
    expect(denied).toMatchObject({ ok: false, error: { code: 'main_session_unauthorized' } })

    // ── mainSessions 随 store 变更重建：main-1 是当前租约持有者 → mock 守卫放行它；
    //    宿主通道 session.claimMain(force=true)（等价面板接管按钮）让 main-2 接管后，
    //    store.onChange 触发 resyncMainSessions → main-1 不再被 guard 放行（旧 main 失效），main-2 放行。
    const forced = await post({ op: 'session.claimMain', input: { projectId, sessionId: agent2.id, force: true } })
    expect(forced.ok).toBe(true)
    expect((forced.result as { ok?: boolean }).ok).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 60))
    const oldMainDenied = guardFn?.({ name: 'alflow_move_ticket', agent: { sessionId: agent.id } } as never)
    expect(typeof oldMainDenied).toBe('string')
    expect(oldMainDenied).toContain('只能由')
    expect(guardFn?.({ name: 'alflow_move_ticket', agent: { sessionId: agent2.id } } as never)).toBeUndefined()
  })

  it('#70 N1（r5）：租约自然过期（无写盘 / 无 store 变化）后 guard 按当前时间立即拒绝旧 main', async () => {
    const project = await post({ op: 'project.create', input: { name: '租约自然过期项目', workspaceId: 'ws-new' } })
    const projectId = (project.result as { id: string }).id
    expect((await post({ op: 'session.claimMain', input: { projectId, sessionId: agent.id } })).ok).toBe(true)
    expect(guardFn?.({ name: 'alflow_move_ticket', agent: { sessionId: agent.id } } as never)).toBeUndefined()
    // 不调用任何命令、不写 store：只让 Date 时钟越过 24h TTL（只假 Date，setTimeout 保持真实）。
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000 + 1_000)
      const denied = guardFn?.({ name: 'alflow_move_ticket', agent: { sessionId: agent.id } } as never)
      expect(typeof denied).toBe('string')
      expect(denied).toContain('只能由')
    } finally {
      vi.useRealTimers()
    }
  })
})
