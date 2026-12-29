// #131 审查 r3 B6：session.claimMain 的真实宿主响应形状回归。
// host 的租约冲突是「外层 ok=true，result.ok=false, error.code=main_lease_held」，
// 面板必须同时检查两层，失败时不写成功文案、不 reload，并出现「确认强制接管」二次确认入口。
import { readFile } from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dsh/server'
import { mainClaimRequest, mainClaimResponseFailure, type MainClaimCommandResponse } from '../client/main-claim'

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

/** 与 dsh/server.ts apply() 相同的 mock host：拿到 command 路由、可动态增删宿主 agents。 */
async function createRouteHarness() {
  const root = await mkdtemp(join(tmpdir(), 'alflow-main-claim-response-'))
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

  const state = async (): Promise<{ projects: Array<{ id: string; mainSessionId?: string }> }> => {
    const route = routes.get('/api/alflow/state')
    if (!route) throw new Error('state route missing')
    const response = await route.fetch(new Request('http://localhost/api/alflow/state'))
    const body = (await response.json()) as { ok: boolean; state: { projects: Array<{ id: string; mainSessionId?: string }> } }
    return body.state
  }

  const close = async (): Promise<void> => {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }

  return { root, agents, addAgent, boot, post, state, close }
}

describe('#131 B6：session.claimMain 租约冲突的真实 host 响应（外层 ok + 内层 result）', () => {
  let h: Awaited<ReturnType<typeof createRouteHarness>>

  beforeEach(async () => {
    h = await createRouteHarness()
  })
  afterEach(async () => {
    await h.close()
  })

  async function seedProject(): Promise<string> {
    await h.boot()
    h.addAgent('main-A')
    h.addAgent('main-B')
    return (await h.post({ op: 'project.create', input: { name: 'P' } })).body.result.id as string
  }

  it('B 首次登记被 A 的有效租约拒绝：外层 ok=true、result.ok=false，判定为需二次确认且不误报成功', async () => {
    const projectId = await seedProject()
    const first = await h.post({ op: 'session.claimMain', input: { projectId, sessionId: 'main-A' } })
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ ok: true, result: { ok: true } })
    expect(mainClaimResponseFailure(first.body as MainClaimCommandResponse)).toBeNull()

    const second = await h.post({ op: 'session.claimMain', input: mainClaimRequest(projectId, 'main-B', false) })
    // 宿主命令通道的真实形状：HTTP 200 + 外层 ok=true，拒绝原因在内层。
    expect(second.status).toBe(200)
    expect(second.body.ok).toBe(true)
    expect(second.body.result).toMatchObject({ ok: false, error: { code: 'main_lease_held' } })

    // 面板处理函数（CommandResponse → MainClaimNotice）必须产出二次确认提示，绝不返回 null（成功）。
    const notice = mainClaimResponseFailure(second.body as MainClaimCommandResponse)
    expect(notice).not.toBeNull()
    expect(notice).toMatchObject({ busy: false, tone: 'error', needForce: true })
    expect(notice?.text).toContain('当前项目 main 租约由其它会话或设备持有') // 原错误信息保留
    expect(notice?.text).toContain('确认强制接管')

    // 首次请求确实没带 force，租约未被抢占。
    expect(mainClaimRequest(projectId, 'main-B', false)).toEqual({ projectId, sessionId: 'main-B' })
    const after = await h.state()
    expect(after.projects.find((p) => p.id === projectId)?.mainSessionId).toBe('main-A')
  })

  it('二次确认后带 force + reason 接管：两层都成功，main 落到 B，不再提示失败', async () => {
    const projectId = await seedProject()
    expect((await h.post({ op: 'session.claimMain', input: { projectId, sessionId: 'main-A' } })).body.result.ok).toBe(true)

    const forceBody = mainClaimRequest(projectId, 'main-B', true)
    expect(forceBody.force).toBe(true)
    expect(typeof forceBody.reason).toBe('string')
    const forced = await h.post({ op: 'session.claimMain', input: forceBody })
    expect(forced.status).toBe(200)
    expect(forced.body).toMatchObject({ ok: true, result: { ok: true } })
    expect(mainClaimResponseFailure(forced.body as MainClaimCommandResponse)).toBeNull()

    const after = await h.state()
    expect(after.projects.find((p) => p.id === projectId)?.mainSessionId).toBe('main-B')
  })

  it('其余响应形状 fail-closed：外层失败、result 缺失、result.ok 非 true 都不算成功', () => {
    const outer = mainClaimResponseFailure({ ok: false, error: { code: 'session_not_found', message: '目标会话不存在' } })
    expect(outer).toMatchObject({ tone: 'error' })
    expect(outer?.needForce).toBeUndefined()
    expect(outer?.text).toContain('目标会话不存在')

    for (const body of [
      { ok: true },
      { ok: true, result: null },
      { ok: true, result: {} },
      { ok: true, result: { error: { code: 'main_lease_held', message: 'x' } } },
    ]) {
      const notice = mainClaimResponseFailure(body)
      expect(notice, JSON.stringify(body)).not.toBeNull()
      expect(notice?.tone).toBe('error')
    }

    expect(mainClaimResponseFailure({ ok: true, result: { ok: true } })).toBeNull()
  })

  it('面板接线：失败分支在成功文案 / reload 之前 return，并使用内层判定', async () => {
    const panel = await readFile(new URL('../client/panel.tsx', import.meta.url), 'utf8')
    const flow = panel.slice(panel.indexOf('const claimCurrentSessionAsMain = async (force = false)'))
    const check = flow.indexOf('const failure = mainClaimResponseFailure(r)')
    const failSet = flow.indexOf('setMainClaim({ ...failure, projectId })')
    const success = flow.indexOf('当前会话已重新登记为项目 main')
    const reloadCall = flow.indexOf('await reload()', success)
    expect(check).toBeGreaterThan(-1)
    expect(failSet).toBeGreaterThan(check)
    expect(success).toBeGreaterThan(failSet)
    expect(reloadCall).toBeGreaterThan(success)
    // 失败分支在写成功文案之前 return：{ ...failure } 到成功文案之间必须出现 return。
    expect(flow.slice(failSet, success)).toContain('return')
    // 只有两层都成功（mainClaimResponseFailure 返回 null）才能进入成功文案。
    expect(flow).toContain('if (failure) {')
    expect(panel).toContain('command<MainClaimHostResult>')
  })
})
