// #90 安全审查 r2：宿主写桥整体拆除。`ctx.alflowWorkbench` 只保留 #15 的只读契约
// （resolveTicket / navigate / ticketStatus）与 QA r1 只读 projectInfo，不再有任何令牌 / 宿主写方法。
// 写操作只能由用户在 AlFlow 原生界面触发，或由有资格会话通过 alflow_* 工具层完成。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dsh/server'

type Route = { path: string; methods?: string[]; fetch(request: Request): Promise<Response> | Response }

let root: string
let routes: Map<string, Route>
let provided: Map<string, unknown>
let service: Record<string, unknown>

async function call(path: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const route = routes.get(path.split('?')[0]!)
  if (!route) throw new Error('route not registered: ' + path)
  const response = await route.fetch(new Request('http://localhost' + path, init))
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}
const post = (path: string, payload: unknown) => call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-workbench-no-host-write-'))
  routes = new Map()
  provided = new Map()
  // #77 R1-1：session.claimMain 要求目标会话可解析（PlatformServices.agents(ctx).get），
  // 这里登记一个 root 会话，供「面板登记 main 后 projectInfo 只读出 mainSessionId」的用例使用。
  const agents = { get: (id: string) => (id === 'main-session-1' ? { id, session: { header: {} } } : undefined) }
  const ctx = {
    connection: { fetch: { register(route: Route) { routes.set(route.path, route) } } },
    provide(name: string, value: unknown) { provided.set(name, value) },
    get(name: string) { return name === 'agents' ? agents : undefined },
    registry: { values: () => [] },
  }
  apply(ctx as never, { root })
  await new Promise((resolve) => setTimeout(resolve, 80))
  service = provided.get('alflowWorkbench') as Record<string, unknown>
})

afterEach(async () => {
  const svc = provided.get('alflowWorkbench') as { dispose?: () => void } | undefined
  svc?.dispose?.()
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('#90 host write bridge is gone', () => {
  it('exposes only the #15 read-only contract on ctx.alflowWorkbench', () => {
    for (const name of ['resolveTicket', 'navigate', 'ticketStatus', 'projectInfo']) {
      expect(typeof service[name]).toBe('function')
    }
    // 写桥 / 令牌 / 宿主写方法一个都不能留在共享服务上。
    for (const name of [
      'requestBridgeToken',
      'revokeBridgeToken',
      'verifyBridgeCaller',
      'hostProjectInfo',
      'hostClaimMain',
      'hostBindTicket',
      'hostCreateTicket',
      'hostTicketSession',
      'hostRecordUserReply',
      'hostDecideAcceptance',
      'hostDecideReleaseApproval',
    ]) {
      expect(service[name]).toBeUndefined()
    }
    expect(Object.keys(service).filter((key) => /^host[A-Z]/.test(key) || /BridgeToken/.test(key))).toEqual([])
  })

  it('a caller holding the service object cannot obtain a write capability (methods do not exist)', async () => {
    const request = service.requestBridgeToken as undefined | ((input: unknown) => unknown)
    const create = service.hostCreateTicket as undefined | ((input: unknown, auth?: unknown) => Promise<unknown>)
    expect(request).toBeUndefined()
    expect(create).toBeUndefined()
    // 页面操作契约原样：写动作仍然 forbidden（零写入）。
    const refused = await post('/api/alflow/command', { op: 'ui.navigate', input: { action: 'ticket.create', title: '写桥已拆除', source: 'ui' } })
    const result = (refused.body as { result?: { ok?: boolean; error?: { code?: string } } }).result
    expect(result?.ok).toBe(false)
    expect(result?.error?.code).toBe('forbidden')
  })

  it('projectInfo is read-only: returns the project + registered mainSessionId without mutating state', async () => {
    const created = await post('/api/alflow/command', { op: 'project.create', input: { name: '只读项目' } })
    const projectId = (created.body as { result?: { id?: string } }).result?.id
    expect(projectId).toBeTruthy()

    const info = (service.projectInfo as (projectId: string) => Promise<Record<string, unknown>>).bind(service)
    const before = await call('/api/alflow/state')
    const first = await info(projectId!)
    expect(first).toMatchObject({ ok: true, project: { id: projectId, name: '只读项目', mainSessionId: null } })
    expect(await call('/api/alflow/state')).toEqual(before)

    // 用户在面板显式登记 main（宿主命令）之后，projectInfo 只读出 mainSessionId。
    const claimed = await post('/api/alflow/command', { op: 'session.claimMain', input: { projectId, sessionId: 'main-session-1' } })
    expect(claimed.body.ok).toBe(true)
    const afterClaim = await call('/api/alflow/state')
    const second = await info(projectId!)
    expect(second).toMatchObject({ ok: true, project: { id: projectId, mainSessionId: 'main-session-1' } })
    expect(await call('/api/alflow/state')).toEqual(afterClaim)

    const missing = await info('no-such-project')
    expect(missing).toMatchObject({ ok: false, error: { code: 'project_not_found' } })
  })

  it('the ui.navigate HTTP path still refuses every non-read-only action', async () => {
    for (const action of ['ticket.create', 'ticket.move', 'project.create', 'ticket.bind', 'ui.claimMain']) {
      const response = await post('/api/alflow/command', { op: 'ui.navigate', input: { action, source: 'ui' } })
      expect(response.status).toBe(200)
      const result = (response.body as { result?: { ok?: boolean; error?: { code?: string } } }).result
      expect(result?.ok).toBe(false)
      expect(result?.error?.code).toBe('forbidden')
    }
  })
})
