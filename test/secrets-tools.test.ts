// M11-B：secrets 的 agent 侧工具。权限、审计只记 key、值不泄露、delete 后 envKeys 同步、RPC 与工具共用入口。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { createSecretStore } from '../src/store/secrets'
import { WorkbenchService } from '../src/domain/service'
import { ALFLOW_TOOLS, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import { apply } from '../dsh/server'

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

const flow = {
  templateId: 't-sec',
  name: 'sec',
  version: '1',
  steps: [{ id: 'a', title: 'A' }],
  edges: [],
}

let root: string
let service: WorkbenchService
let tools: FakeTools
let projectId: string
let ticketId: string

const exec = (sessionId = 'main-1') => ({ agent: { sessionId }, signal: new AbortController().signal })
const tool = (name: (typeof ALFLOW_TOOLS)[number]) => {
  const t = tools.registered.get(name)
  if (!t) throw new Error(`tool not registered: ${name}`)
  return t
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-secret-'))
  service = new WorkbenchService(createStore(root))
  service.setPaths({ root })
  service.setSecretStore(createSecretStore(root))
  await service.importWorkflow(flow)
  const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-sec' })
  projectId = p.id
  // #78：secrets 工具按目标项目校验调用方归属，夹具需把 main-1 登记为项目 main。
  // #105：dispatch 工具按票所属项目校验调用方。
  ticketId = (await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 't' })).id
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(['main-1']))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('secrets 工具', () => {
  it('#161 两个写工具注册在案；会话直写本工作区项目，不再 host_confirmation_required（未识别会话仍是结构化错误）', async () => {
    for (const name of ['alflow_set_env_secret', 'alflow_delete_env_secret'] as const) {
      expect(tools.guardFn!({ name, agent: { sessionId: 'stranger' } })).toBeUndefined()
      expect(tools.guardFn!({ name, agent: { sessionId: 'main-1' } })).toBeUndefined()
      // 未识别会话（无 sessionId）被拒，但错误码是身份类而非 host_confirmation_required。
      const unidentified = await tool(name).execute({ projectId, key: 'K', value: 'v' }, { agent: undefined, signal: new AbortController().signal })
      expect(unidentified).toMatchObject({ ok: false, error: { code: 'secret_caller_unidentified' } })
    }
    expect(ALFLOW_TOOLS).toContain('alflow_set_env_secret')
    expect(ALFLOW_TOOLS).toContain('alflow_delete_env_secret')
  })

  it('#161 会话工具层 set 直接写入本工作区：只回 key、审计不记值且带 actorSessionId、dispatch 的 envKeys 带上', async () => {
    const r = await tool('alflow_set_env_secret').execute({ projectId, key: 'API_TOKEN', value: 'super-secret-value-123' }, exec())
    expect(r).toMatchObject({ ok: true })
    expect(r.keys).toEqual(['API_TOKEN'])
    expect(JSON.stringify(r)).not.toContain('super-secret-value-123')
    const { state } = await service.read()
    const audit = state.activities.filter((a) => a.type === 'secret')
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ projectId, actor: 'main', actorSessionId: 'main-1' })
    expect(audit[0]?.ticketId).toBeUndefined()
    expect(audit[0]?.text).toContain('API_TOKEN')
    expect(JSON.stringify(state)).not.toContain('super-secret-value-123')
    expect(await readFile(join(root, 'secrets.json'), 'utf8')).toContain('super-secret-value-123')

    const d = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'a' }, exec())
    expect(d.ok).toBe(true)
    const env = JSON.parse(d.launch.prompt.slice(d.launch.prompt.indexOf('{')))
    expect(env.context.envKeys).toEqual(['API_TOKEN'])
    expect(JSON.stringify(d)).not.toContain('super-secret-value-123')
  })

  it('#161 delete：会话工具层直接删除本工作区 secret；key 从列表移除，dispatch 不再带该 key，审计带 actorSessionId', async () => {
    await service.setEnvSecrets(projectId, { A: '1', B: '2' }, 'user')
    const r = await tool('alflow_delete_env_secret').execute({ projectId, key: 'A' }, exec())
    expect(r).toMatchObject({ ok: true })
    expect(r.keys).toEqual(['B'])
    const { state } = await service.read()
    const audit = state.activities.filter((a) => a.type === 'secret')
    expect(audit.at(-1)?.text).toContain('删除 A')
    expect(audit.at(-1)?.text).not.toContain('删除 B')
    expect(audit.at(-1)).toMatchObject({ actorSessionId: 'main-1' })
    const d = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'a' }, exec())
    const env = JSON.parse(d.launch.prompt.slice(d.launch.prompt.indexOf('{')))
    expect(env.context.envKeys).toEqual(['B'])
  })

  it('#161 非法 key / 不存在的项目 → 结构化错误（工具层与宿主命令同一口径）；空操作拒绝', async () => {
    const invalid = await tool('alflow_set_env_secret').execute({ projectId, key: '1bad', value: 'x' }, exec())
    expect(invalid).toMatchObject({ ok: false, error: { code: 'invalid_secret' } })
    await expect(service.setEnvSecrets(projectId, { '1bad': 'x' }, 'user')).rejects.toMatchObject({ code: 'invalid_secret' })
    await expect(service.setEnvSecrets('nope', { K: 'x' }, 'user')).rejects.toMatchObject({ code: 'project_not_found' })
    await expect(service.setEnvSecrets(projectId, {}, 'user')).rejects.toMatchObject({ code: 'empty_secrets' })
  })
})

describe('RPC 与工具共用入口', () => {
  it('POST secrets.set 走 service，活动流出现只记 key 的审计', async () => {
    const routes = new Map<string, { path: string; fetch(request: Request): Promise<Response> }>()
    apply(
      {
        connection: { fetch: { register: (route: { path: string; fetch(request: Request): Promise<Response> }) => void routes.set(route.path, route) } },
      } as never,
      { root },
    )
    const route = routes.get('/api/alflow/command')!
    const response = await route.fetch(
      new Request('http://localhost/api/alflow/command', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'secrets.set', input: { projectId, values: { FROM_UI: 'ui-value' } } }),
      }),
    )
    const body = (await response.json()) as { ok: boolean; result: { keys: string[] } }
    expect(body.ok).toBe(true)
    expect(body.result.keys).toEqual(['FROM_UI'])
    // 路由用的是 apply() 自己的 service 实例（独立缓存），从磁盘新建实例读。
    const { state } = await new WorkbenchService(createStore(root)).read()
    const audit = state.activities.find((a) => a.type === 'secret' && a.actor === 'user')
    expect(audit?.text).toContain('FROM_UI')
    expect(JSON.stringify(state)).not.toContain('ui-value')
    // apply() 的内置模板灌入是异步的，等它落完再让 afterEach 删目录。
    await new Promise((r) => setTimeout(r, 80))
  })
})
