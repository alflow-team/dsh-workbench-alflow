// M13 的 agent 侧工具与 host RPC：
// - 工具：四个 env 工具注册、main 专属 guard、行为（模板 / 申请 / 排队 / 释放 / 状态）；
// - RPC：走 apply() 的 /api/alflow/command（真运行期，只用不落 shell 的「线上环境」模板，零副作用）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { createSecretStore } from '../src/store/secrets'
import { WorkbenchService } from '../src/domain/service'
import { ALFLOW_TOOLS, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import { apply } from '../dsh/server'
import { FakeRuntime } from './helpers/fake-env-runtime'
import type { WorkflowDef } from '../src/domain/types'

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
  templateId: 't-env-host',
  name: 'env host flow',
  version: '1',
  steps: [
    { id: 'todo', title: '待开始' },
    { id: 'executing', title: '进行中' },
  ],
  edges: [{ from: 'todo', to: 'executing' }],
}

const ENV_TOOLS = ['alflow_set_env_template', 'alflow_acquire_env', 'alflow_release_env', 'alflow_env_status'] as const
const exec = (sessionId = 'main-1') => ({ agent: { sessionId }, signal: new AbortController().signal })

describe('env 工具', () => {
  let root: string
  let service: WorkbenchService
  let tools: FakeTools
  let rt: FakeRuntime
  let projectId: string
  let ticketId: string
  let otherId: string

  const tool = (name: (typeof ALFLOW_TOOLS)[number]) => {
    const t = tools.registered.get(name)
    if (!t) throw new Error(`tool not registered: ${name}`)
    return t
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'alflow-env-tools-'))
    const clock = { t: 1_800_000_000_000 }
    const store = createStore(root)
    service = new WorkbenchService(store, () => clock.t)
    service.setPaths({ root })
    service.setSecretStore(createSecretStore(root))
    rt = new FakeRuntime(clock)
    service.setEnvRuntime(rt)
    await service.importWorkflow(flow)
    projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-env-host' })).id
    // #105：工具层按票所属项目校验调用方；本文件用 main-1 作为项目 main 调用 env 工具。
    ticketId = (await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'A' })).id
    otherId = (await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'B' })).id
    // 模板里的命令相对 worktree 执行，工具测试先给两张票挂上 worktree。
    await store.update((state) => {
      for (const [id, dir] of [
        [ticketId, 'wt-a'],
        [otherId, 'wt-b'],
      ] as const) {
        const ticket = state.tickets.find((t) => t.id === id)
        if (ticket) ticket.worktree = { path: join(root, dir), branch: 'alflow/t', base: 'main' }
      }
    })
    tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('四个 env 工具都注册；状态查询 / 申请 / 释放对任意普通会话开放（guard 放行，写操作按 owner）', () => {
    for (const name of ENV_TOOLS) {
      expect(ALFLOW_TOOLS).toContain(name)
      expect(tools.registered.has(name)).toBe(true)
      expect(tools.guardFn!({ name, agent: { sessionId: 'main-1' } })).toBeUndefined()
      if (name === 'alflow_env_status') {
        // 只读状态：launch prompt 会在环境排队时让节点子代理查询。
        expect(tools.guardFn!({ name, agent: { sessionId: 'stranger' } })).toBeUndefined()
      } else {
        expect(tools.guardFn!({ name, agent: { sessionId: 'stranger' } })).toBeUndefined()
      }
    }
  })

  it('#161 set_env_template：项目级模板会话直写（不再 host_confirmation_required）并留 actorSessionId；非法 invalid_env_template；任务级 owner 可设', async () => {
    const allowed = await tool('alflow_set_env_template').execute(
      { projectId, template: { portPool: { from: 8700, count: 4 } } },
      exec(),
    )
    expect(allowed).toMatchObject({ ok: true })
    const audit = (await service.read()).state.activities.filter((a) => a.projectId === projectId && a.type === 'env')
    expect(audit.some((a) => a.actorSessionId === 'main-1' && a.text.includes('测试环境模板'))).toBe(true)

    await expect(service.setProjectEnvTemplate(projectId, { portPool: { from: 1, count: 1 } }))
      .rejects.toMatchObject({ code: 'invalid_env_template' })
    const ok = await service.setProjectEnvTemplate(
      projectId,
      { portPool: { from: 8700, count: 4 }, services: [{ name: 'web', start: 'run --port ${PORT}', health: 'http://127.0.0.1:${PORT}/health' }] },
    )
    expect(ok.envTemplate?.services?.[0]?.name).toBe('web')

    // 任务级 envOverride 是票级写操作：owner 可直接调用。
    const scoped = await tool('alflow_set_env_template').execute(
      {
        projectId,
        ticketId,
        template: { services: [{ name: 'mobile', start: 'run mobile --port ${PORT}', health: 'http://127.0.0.1:${PORT}/' }] },
      },
      exec(),
    )
    expect(scoped.ok).toBe(true)
    expect(scoped.ticket.envOverride.services[0].name).toBe('mobile')
  })

  it('set_env_template(ticketId)：任务不属于 projectId / 解析后为空 → 拒绝且不改动已有覆盖', async () => {
    const ok = await tool('alflow_set_env_template').execute(
      { projectId, ticketId, template: { services: [{ name: 'mobile', start: 'run mobile --port ${PORT}' }] } },
      exec(),
    )
    expect(ok.ok).toBe(true)
    const otherProject = (await service.createProject({ name: '别的项目' })).id
    const mismatch = await tool('alflow_set_env_template').execute(
      { projectId: otherProject, ticketId, template: { services: [{ name: 'web', start: 'run --port ${PORT}' }] } },
      exec(),
    )
    expect(mismatch.ok).toBe(false)
    expect(mismatch.error.code).toBe('ticket_project_mismatch')
    const empty = await tool('alflow_set_env_template').execute({ projectId, ticketId, template: { services: [] } }, exec())
    expect(empty.ok).toBe(false)
    expect(empty.error.code).toBe('empty_env_override')
    const current = (await service.read()).state.tickets.find((t) => t.id === ticketId)
    expect(current?.envOverride?.services?.[0]?.name).toBe('mobile')
  })

  it('acquire_env：拿到端口 / 独立库；device 非法直接拒；真机被占时排队', async () => {
    await service.setProjectEnvTemplate(projectId, {
      portPool: { from: 8700, count: 4 },
      services: [{ name: 'web', start: 'run --port ${PORT}', health: 'http://127.0.0.1:${PORT}/health' }],
      db: { kind: 'command', create: 'createdb ${DB_NAME}', drop: 'dropdb ${DB_NAME}' },
      device: { kind: 'real' },
    })
    const bad = await tool('alflow_acquire_env').execute({ ticketId, device: 'emulator' }, exec())
    expect(bad.ok).toBe(false)
    expect(bad.error.code).toBe('invalid_device')

    const first = await tool('alflow_acquire_env').execute({ ticketId }, exec())
    expect(first.ok).toBe(true)
    expect(first.waiting).toBe(false)
    expect(first.lease.status).toBe('active')
    expect(first.lease.services[0].port).toBe(8700)
    expect(first.lease.db.name).toBe('alflow_t1')
    expect(first.lease.device.serial).toBe('FEC0219A18013970')

    const second = await tool('alflow_acquire_env').execute({ ticketId: otherId }, exec())
    expect(second.ok).toBe(true)
    expect(second.waiting).toBe(true)
    expect(second.queue).toEqual([{ resource: 'real-device', position: 1 }])
  })

  it('release_env / env_status：释放拆干净；状态给出端口池与排队', async () => {
    await service.setProjectEnvTemplate(projectId, {
      portPool: { from: 8700, count: 4 },
      services: [{ name: 'web', start: 'run --port ${PORT}', health: 'http://127.0.0.1:${PORT}/health' }],
      device: { kind: 'real' },
    })
    await tool('alflow_acquire_env').execute({ ticketId }, exec())
    await tool('alflow_acquire_env').execute({ ticketId: otherId }, exec())

    const status = await tool('alflow_env_status').execute({ projectId }, exec())
    expect(status.ok).toBe(true)
    expect(status.pool).toEqual({ from: 8700, count: 4, used: [8700] })
    expect(status.exclusive['real-device'].holder.ticketId).toBe(ticketId)
    expect(status.exclusive['real-device'].waiters.map((w: { ticketId: string }) => w.ticketId)).toEqual([otherId])
    expect(status.leases.map((l: { status: string }) => l.status)).toEqual(['active', 'waiting'])

    const released = await tool('alflow_release_env').execute({ ticketId }, exec())
    expect(released.ok).toBe(true)
    expect(released.released).toBe(true)
    expect(released.steps.some((s: { name: string }) => s.name === '真机不卸载 App')).toBe(true)
    const again = await tool('alflow_release_env').execute({ ticketId }, exec())
    expect(again.released).toBe(false)
  })
})

describe('env RPC（host）', () => {
  type Route = { path: string; methods?: string[]; fetch(request: Request): Promise<Response> | Response }
  let root: string
  let routes: Map<string, Route>
  let ctx: { connection: { fetch: { register(route: Route): unknown } } }
  let projectId: string
  let ticketId: string

  const post = async (payload: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const route = routes.get('/api/alflow/command')
    if (!route) throw new Error('路由未注册')
    const response = await route.fetch(
      new Request('http://localhost/api/alflow/command', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    )
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'alflow-env-rpc-'))
    routes = new Map()
    ctx = { connection: { fetch: { register: (route: Route) => routes.set(route.path, route) } } }
    apply(ctx as never, { root })
    await new Promise((r) => setTimeout(r, 50))
    const project = await post({ op: 'project.create', input: { name: 'RPC 项目' } })
    projectId = (project.body.result as { id: string }).id
    // #161：新工作区零模板；先在本项目作用域建一套流程并登记默认，再建票。
    const imported = await post({
      op: 'workflow.import',
      input: {
        templateId: 't-env-rpc',
        name: 'RPC 流程',
        version: '1',
        steps: [{ id: 'a', title: '开发', isStart: true, assigneeRole: 'developer' }],
        edges: [{ from: 'a', to: 'done' }],
        completionModes: [{ id: 'done', name: '已完成' }],
        projectId,
      },
    })
    expect(imported.body.ok).toBe(true)
    const registered = await post({
      op: 'project.workflows',
      input: { projectId, workflowIds: ['t-env-rpc'], defaultWorkflowId: 't-env-rpc' },
    })
    expect(registered.body.ok).toBe(true)
    const ticket = await post({ op: 'ticket.create', input: { projectId, title: 'RPC 票', actor: 'user' } })
    ticketId = (ticket.body.result as { id: string }).id
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('project.setEnvTemplate：非法 422，合法写入', async () => {
    const bad = await post({ op: 'project.setEnvTemplate', input: { projectId, template: { db: { kind: 'mysql' } } } })
    expect(bad.status).toBe(422)
    expect((bad.body.error as { code: string }).code).toBe('invalid_env_template')
    const ok = await post({ op: 'project.setEnvTemplate', input: { projectId, template: { online: { name: 'staging', baseUrl: 'https://staging.example.com' } } } })
    expect(ok.body.ok).toBe(true)
    expect((ok.body.result as { envTemplate: { online: { name: string } } }).envTemplate.online.name).toBe('staging')
  })

  it('ticket.setEnvTemplate：只写当前任务覆盖，不改变项目模板', async () => {
    const scoped = await post({
      op: 'ticket.setEnvTemplate',
      input: {
        ticketId,
        template: {
          services: [{ name: 'mobile', start: 'run mobile --port ${PORT}', health: 'http://127.0.0.1:${PORT}/' }],
        },
      },
    })
    expect(scoped.body.ok).toBe(true)
    expect((scoped.body.result as { envOverride: { services: { name: string }[] } }).envOverride.services[0]?.name).toBe('mobile')
  })

  it('env.acquire / status / keep / release / scan 全走 RPC（线上环境，零副作用）', async () => {
    await post({ op: 'project.setEnvTemplate', input: { projectId, template: { online: { name: 'staging', baseUrl: 'https://staging.example.com' } } } })
    const acquired = await post({ op: 'env.acquire', input: { ticketId, online: true } })
    expect(acquired.body.ok).toBe(true)
    const lease = (acquired.body.result as { lease: { status: string; online: { name: string } } }).lease
    expect(lease.status).toBe('active')
    expect(lease.online.name).toBe('staging')

    const status = await post({ op: 'env.status', input: { projectId } })
    const result = status.body.result as { exclusive: { online: { holder?: { ticketId: string } } }; leases: { status: string }[] }
    expect(result.exclusive.online.holder?.ticketId).toBe(ticketId)
    expect(result.leases.map((l) => l.status)).toEqual(['active'])

    const kept = await post({ op: 'env.keep', input: { ticketId, keep: true } })
    expect((kept.body.result as { env: { keep: boolean } }).env.keep).toBe(true)

    const scan = await post({ op: 'env.scan', input: {} })
    expect(scan.body.ok).toBe(true)
    expect((scan.body.result as { released: string[] }).released).toEqual([])

    const released = await post({ op: 'env.release', input: { ticketId } })
    expect((released.body.result as { released: boolean }).released).toBe(true)
  })
})
