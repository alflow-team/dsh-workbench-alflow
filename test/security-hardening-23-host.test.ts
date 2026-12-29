// #23 安全审查 r1 跟进：宿主命令层用例（代码审查 r1 低-2）
// —— session.claimMain / session.bind / automation.setActive / ticket.bindCreator 是唯一能改
// main 登记、改绑、启停定时任务 / 绑定创建者的入口，之前只有 service / tool 层用例。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dsh/server'

type Route = { path: string; fetch(request: Request): Promise<Response> | Response }

let root: string
let routes: Map<string, Route>
let ctx: { connection: { fetch: { register(route: Route): unknown } }; get?(name: string): unknown }

async function post(payload: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const route = routes.get('/api/alflow/command')
  if (!route) throw new Error('command route missing')
  const response = await route.fetch(new Request('http://localhost/api/alflow/command', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }))
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

async function readState(): Promise<{
  projects: Array<{ id: string; mainSessionId?: string }>
  tickets: Array<{ id: string; sessionId?: string; creatorSessionId?: string }>
}> {
  const route = routes.get('/api/alflow/state')
  if (!route) throw new Error('state route missing')
  const response = await route.fetch(new Request('http://localhost/api/alflow/state'))
  const body = (await response.json()) as { state: { projects: Array<{ id: string; mainSessionId?: string }>; tickets: Array<{ id: string; sessionId?: string; creatorSessionId?: string }> } }
  return body.state
}

const command = (op: string, input: unknown) => post({ op, input })
const resultOf = <T,>(body: Record<string, unknown>) => body.result as T

/**
 * #103 基线整合：#77 起宿主 command 校验目标会话可解析（不存在 / 已结束 → 404 session_not_found）。
 * 本文件是 #23 的宿主命令层夹具，早于该校验，需把用到的会话登记进 mock 宿主 agents。
 */
const makeAgents = (ids: string[], extraHeaders: Record<string, Record<string, unknown>> = {}) => ({
  get(id: string) {
    if (!ids.includes(id) && !(id in extraHeaders)) return undefined
    return { session: { header: { id, ...(extraHeaders[id] ?? {}) } } }
  },
})

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-hardening-23-host-'))
  routes = new Map()
  ctx = {
    connection: {
      fetch: {
        register(route: Route) {
          routes.set(route.path, route)
        },
      },
    },
  }
  apply(ctx as never, { root })
  // 等内置模板异步灌入完成
  await new Promise((r) => setTimeout(r, 80))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('#23 宿主命令层（低-2）', () => {
  it('session.claimMain 是唯一 main 登记入口：用户命令成功；header=subagent 的会话 → subagent_session 422', async () => {
    const created = await command('project.create', { name: '宿主授权项目' })
    expect(created.body.ok).toBe(true)
    const projectId = resultOf<{ id: string }>(created.body).id

    ctx.get = (name: string) => name === 'agents'
      ? makeAgents(['host-main'], { 'subagent-x': { origin: 'subagent', parentSession: 'host-main' } })
      : undefined
    const claimed = await command('session.claimMain', { projectId, sessionId: 'host-main' })
    expect(claimed.status).toBe(200)
    expect(claimed.body.ok).toBe(true)
    expect((await readState()).projects.find((p) => p.id === projectId)?.mainSessionId).toBe('host-main')

    // 子代理 origin：按宿主 Agent header 判据（store 里没有任何记录）→ 拒绝，原 main 不变
    const denied = await command('session.claimMain', { projectId, sessionId: 'subagent-x' })
    expect(denied.status).toBe(422)
    expect(denied.body.error).toMatchObject({ code: 'subagent_session' })
    expect((await readState()).projects.find((p) => p.id === projectId)?.mainSessionId).toBe('host-main')
  })

  it('session.bind 跨项目 → 403 claim_ticket_project_mismatch；宿主显式改绑可越过原绑定冲突', async () => {
    const a = await command('project.create', { name: '项目 A' })
    const b = await command('project.create', { name: '项目 B' })
    const aId = resultOf<{ id: string }>(a.body).id
    const bId = resultOf<{ id: string }>(b.body).id
    ctx.get = (name: string) => name === 'agents' ? makeAgents(['host-main-a', 'host-b-1', 'host-b-2']) : undefined
    expect((await command('session.claimMain', { projectId: aId, sessionId: 'host-main-a' })).body.ok).toBe(true)
    const created = await command('ticket.create', { projectId: bId, title: 'B 的未绑定票' })
    const ticketId = resultOf<{ id: string }>(created.body).id
    expect((await readState()).tickets.find((t) => t.id === ticketId)?.sessionId).toBeUndefined()

    const cross = await command('session.bind', { ticketId, sessionId: 'host-main-a' })
    expect(cross.status).toBe(403)
    expect(cross.body.error).toMatchObject({ code: 'claim_ticket_project_mismatch' })
    expect((await readState()).tickets.find((t) => t.id === ticketId)?.sessionId).toBeUndefined()

    // 宿主显式改绑（hostAuthorized）：先绑到 host-b-1；再显式改绑到 host-b-2（越过 ticket_already_bound）
    expect((await command('session.bind', { ticketId, sessionId: 'host-b-1' })).body.ok).toBe(true)
    expect((await command('session.bind', { ticketId, sessionId: 'host-b-2' })).body.ok).toBe(true)
    expect((await readState()).tickets.find((t) => t.id === ticketId)?.sessionId).toBe('host-b-2')
  })

  it('automation.setActive：跨项目 / 未绑定 → 422 schedule_not_bound 且不调 remoteEdit；未知错误码按失败返回', async () => {
    const project = await command('project.create', { name: '自动化项目' })
    const projectId = resultOf<{ id: string }>(project.body).id
    const other = await command('project.create', { name: '其它项目' })
    const otherId = resultOf<{ id: string }>(other.body).id
    await command('automation.bind', { projectId, scheduleId: 's1' })
    await command('automation.bind', { projectId: otherId, scheduleId: 's2' })

    const calls: unknown[] = []
    let reply: unknown = { id: 's1', status: 'active' }
    ctx.get = (name: string) => name === 'schedule'
      ? { remoteEdit: async (request: unknown) => { calls.push(request); return reply } }
      : undefined

    const ok = await command('automation.setActive', { projectId, scheduleId: 's1', active: true })
    expect(ok.status).toBe(200)
    expect(resultOf<{ ok: boolean }>(ok.body).ok).toBe(true)
    expect(calls).toHaveLength(1)

    // 绑定在别的项目（跨项目） → 422 schedule_not_bound，不调用宿主
    const cross = await command('automation.setActive', { projectId, scheduleId: 's2', active: true })
    expect(cross.status).toBe(422)
    expect(cross.body.error).toMatchObject({ code: 'schedule_not_bound' })
    expect(calls).toHaveLength(1)

    const missing = await command('automation.setActive', { projectId, scheduleId: 'no-such-schedule', active: true })
    expect(missing.status).toBe(422)
    expect(missing.body.error).toMatchObject({ code: 'schedule_not_bound' })
    expect(calls).toHaveLength(1)

    // 未知错误码 → 按失败处理（ok:false + code），不能当成功
    reply = { code: 'host_unknown_error' }
    const unknown = await command('automation.setActive', { projectId, scheduleId: 's1', active: true })
    expect(unknown.status).toBe(200)
    expect(resultOf<{ ok: boolean; code?: string }>(unknown.body)).toMatchObject({ ok: false, code: 'host_unknown_error' })

    const noProject = await command('automation.setActive', { projectId: 'no-such-project', scheduleId: 's1', active: true })
    expect(noProject.status).toBe(404)
    expect(noProject.body.error).toMatchObject({ code: 'project_not_found' })
  })

  it('ticket.bindCreator 面板路径复用 bindSession：跨项目会话 → 403；未绑定票可用宿主授权绑定当前会话', async () => {
    const a = await command('project.create', { name: '项目 A' })
    const b = await command('project.create', { name: '项目 B' })
    const aId = resultOf<{ id: string }>(a.body).id
    const bId = resultOf<{ id: string }>(b.body).id
    ctx.get = (name: string) => name === 'agents' ? makeAgents(['host-main-a', 'host-current']) : undefined
    await command('session.claimMain', { projectId: aId, sessionId: 'host-main-a' })
    const created = await command('ticket.create', { projectId: bId, title: 'B 的未绑定票' })
    const ticketId = resultOf<{ id: string }>(created.body).id
    expect((await readState()).tickets.find((t) => t.id === ticketId)?.sessionId).toBeUndefined()

    const cross = await command('ticket.bindCreator', { ticketId, sessionId: 'host-main-a' })
    expect(cross.status).toBe(403)
    expect(cross.body.error).toMatchObject({ code: 'claim_ticket_project_mismatch' })
    expect((await readState()).tickets.find((t) => t.id === ticketId)?.sessionId).toBeUndefined()

    const ok = await command('ticket.bindCreator', { ticketId, sessionId: 'host-current' })
    expect(ok.status).toBe(200)
    expect(ok.body.ok).toBe(true)
    const ticket = (await readState()).tickets.find((t) => t.id === ticketId)
    expect(ticket?.sessionId).toBe('host-current')
    expect(ticket?.creatorSessionId).toBe('host-current')
  })
})
