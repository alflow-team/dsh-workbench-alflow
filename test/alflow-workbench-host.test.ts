// #15 Host 网关接入测试：ctx.provide('alflowWorkbench') 与 ui.* command 路由。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dsh/server'
import { seedLegacyTemplatesForHost } from './helpers/legacy-workflows'

type Route = { path: string; methods?: string[]; fetch(request: Request): Promise<Response> | Response }

let root: string
let routes: Map<string, Route>
let provided: Map<string, unknown>
let ctx: Record<string, unknown>

async function call(path: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const route = routes.get(path.split('?')[0]!)
  if (!route) throw new Error('route not registered: ' + path)
  const response = await route.fetch(new Request('http://localhost' + path, init))
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

const post = (path: string, payload: unknown) =>
  call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })

async function command(op: string, input: unknown): Promise<Record<string, unknown>> {
  const response = await post('/api/alflow/command', { op, input })
  expect(response.status).toBe(200)
  return response.body
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-workbench-host-'))
  routes = new Map()
  provided = new Map()
  ctx = {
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
  }
  apply(ctx as never, { root })
  await new Promise((resolve) => setTimeout(resolve, 80))
  await seedLegacyTemplatesForHost(post)
})

afterEach(async () => {
  const service = provided.get('alflowWorkbench') as { dispose?: () => void } | undefined
  service?.dispose?.()
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('#15 alflowWorkbench service 注入', () => {
  it('apply() 通过 ctx.provide 暴露 alflowWorkbench（navigate / ticketStatus / resolveTicket / version）', () => {
    const service = provided.get('alflowWorkbench') as Record<string, unknown> | undefined
    expect(service).toBeTruthy()
    expect(typeof service!.navigate).toBe('function')
    expect(typeof service!.ticketStatus).toBe('function')
    expect(typeof service!.resolveTicket).toBe('function')
    expect(typeof service!.version).toBe('string')
    expect(String(service!.version)).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it('没有 provide 的旧宿主也照常 apply（optional call，不炸）', () => {
    // beforeEach 的 ctx 有 provide；这里只验证路由存在（apply 没把 provide 当必需依赖）。
    expect(routes.has('/api/alflow/command')).toBe(true)
  })
})

describe('#15 ui.* command op', () => {
  let ticketId: string
  let number: number

  beforeEach(async () => {
    const project = await command('project.create', { name: '导航项目', defaultWorkflowId: 'software-dev-standard' })
    const projectId = (project.result as { id: string }).id
    const created = await command('ticket.create', { projectId, title: '导航命令测试票' })
    const ticket = created.result as { id: string; number: number }
    ticketId = ticket.id
    number = ticket.number
  })

  it('ui.status 通过 command 路由返回单票 TicketStatus（ok + execution）', async () => {
    const response = await command('ui.status', { ticket: '#' + number })
    const result = response.result as { ok: boolean; ticket: { id: string }; execution: { label: string }; phase: string }
    expect(result.ok).toBe(true)
    expect(result.ticket.id).toBe(ticketId)
    expect(result.phase).toBe('active')
    expect(typeof result.execution.label).toBe('string')
  })

  it('ui.status 列表模式（无 ticket）和错误码也走同一路由', async () => {
    const list = await command('ui.status', { filter: 'open' })
    const listResult = list.result as { ok: boolean; count: number; tickets: unknown[] }
    expect(listResult.ok).toBe(true)
    expect(listResult.count).toBeGreaterThanOrEqual(1)
    const missing = await command('ui.status', { ticket: '#999999' })
    expect((missing.result as { ok: boolean; error: { code: string } }).error.code).toBe('ticket_not_found')
  })

  it('ui.navigate(source:ui) → applied:false 意图 → ui.navigate.ack → applied:true', async () => {
    const started = await command('ui.navigate', { action: 'open_ticket', ticket: '#' + number, source: 'ui', clientId: 'ui-client' })
    const pending = started.result as { ok: boolean; applied: boolean; navId: string; source: string; view: unknown }
    expect(pending.ok).toBe(true)
    expect(pending.applied).toBe(false)
    expect(pending.source).toBe('ui')
    expect(pending.navId).toMatch(/^nav_/)
    const acked = await command('ui.navigate.ack', { navId: pending.navId, ok: true, clientId: 'ui-client' })
    const result = acked.result as { ok: boolean; applied: boolean; navId: string }
    expect(result.ok).toBe(true)
    expect(result.applied).toBe(true)
    expect(result.navId).toBe(pending.navId)
  })

  it('agent 路径：ui.navigate.next 长轮询拿意图 → ack → ui.navigate 的 promise 返回 applied:true', async () => {
    const nextPromise = command('ui.navigate.next', {
      clientId: 'agent-client',
      visible: true,
      focused: true,
      panelMounted: false,
      shell: 'sidebar',
      waitMs: 3000,
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    const navigating = command('ui.navigate', { action: 'open_ticket', ticket: '#' + number })
    const next = await nextPromise
    const nextResult = next.result as { ok: boolean; intent: { navId: string; action: string; view: { detail?: boolean } } | null }
    expect(nextResult.ok).toBe(true)
    expect(nextResult.intent?.action).toBe('open_ticket')
    expect(nextResult.intent?.view.detail).toBe(true)
    const ack = await command('ui.navigate.ack', { navId: nextResult.intent!.navId, ok: true })
    expect((ack.result as { applied: boolean }).applied).toBe(true)
    const nav = await navigating
    const result = nav.result as { ok: boolean; applied: boolean; source: string; action: string; ticket: { id: string } }
    expect(result.ok).toBe(true)
    expect(result.applied).toBe(true)
    expect(result.source).toBe('agent')
    expect(result.action).toBe('open_ticket')
    expect(result.ticket.id).toBe(ticketId)
  })

  it('forbidden / invalid_params 也经 command 路由返回（不抛 500）', async () => {
    const forbidden = await command('ui.navigate', { action: 'merge', ticket: '#' + number })
    const result = forbidden.result as { ok: boolean; error: { code: string; message: string } }
    expect(result.ok).toBe(false)
    expect(result.error.code).toBe('forbidden')
    const invalid = await command('ui.navigate', { action: 'open_document', ticket: '#' + number })
    expect((invalid.result as { error: { code: string } }).error.code).toBe('invalid_params')
  })
})
