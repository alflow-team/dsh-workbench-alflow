// #78（安全审查 H1）：secrets 五件套项目归属校验。
// 工具层 + service 层：本项目 main / 绑定本项目未归档票放行；跨项目 main、解析不出、归档项目被拒且零副作用。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { createSecretStore } from '../src/store/secrets'
import { WorkbenchService } from '../src/domain/service'
import { registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { WorkflowDef } from '../src/domain/types'

type AnyTool = { name: string; description?: string; execute(args: any, exec: any): Promise<any> }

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
  templateId: 't-secret-own',
  name: 'secrets 归属',
  version: '1',
  steps: [{ id: 'a', title: 'A' }],
  edges: [],
}

// 只用明显假的占位值；真实密钥不进入测试夹具。
const PASSPHRASE = 'fake-passphrase-for-test-123'
const VALUE_P = 'fake-secret-p-value-123'
const VALUE_P2 = 'fake-secret-p-value-456'
const VALUE_R = 'fake-secret-r-value-789'

const FIVE_TOOLS = [
  'alflow_list_env_secrets',
  'alflow_set_env_secret',
  'alflow_delete_env_secret',
  'alflow_export_secrets',
  'alflow_import_secrets',
] as const

let root: string
let service: WorkbenchService
let tools: FakeTools
let mainSessions: Set<string>
let projectP: string
let projectQ: string
let projectR: string
let ticketP: string
let ticketQ: string
let ticketR: string

const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })
const ptcExec = () => ({ parent: { tool: 'run_code' }, signal: new AbortController().signal })
const hostWithAgents = (agents: unknown) => ({ get: (name: string) => (name === 'agents' ? agents : undefined) })
const tool = (name: string, registry: FakeTools = tools) => {
  const t = registry.registered.get(name)
  if (!t) throw new Error(`tool not registered: ${name}`)
  return t
}

const readSecretFile = () => readFile(join(root, 'secrets.json'), 'utf8')
const secretActivityCount = async (projectId: string) =>
  (await service.read()).state.activities.filter((a) => a.type === 'secret' && a.projectId === projectId).length
const exportFiles = async () => (await readdir(join(root, 'exports')).catch(() => [] as string[])).sort()

/** 零副作用快照：secrets.json 字节、目标项目 secret 活动条数、导出目录文件清单。 */
const sideEffects = async (projectId: string) => ({
  bytes: await readSecretFile(),
  activities: await secretActivityCount(projectId),
  files: await exportFiles(),
})

/** 五个工具对某个目标项目的一组调用；导入用合法导出文件。 */
const fiveCalls = (projectId: string, file: string) => [
  { name: 'alflow_list_env_secrets', args: { projectId } },
  { name: 'alflow_set_env_secret', args: { projectId, key: 'NEW_TOKEN', value: 'fake-cross-value-000' } },
  { name: 'alflow_delete_env_secret', args: { projectId, key: 'API_TOKEN' } },
  { name: 'alflow_export_secrets', args: { projectId, passphrase: PASSPHRASE } },
  { name: 'alflow_import_secrets', args: { file, passphrase: PASSPHRASE } },
]

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-secret-own-'))
  service = new WorkbenchService(createStore(root))
  service.setPaths({ root })
  service.setSecretStore(createSecretStore(root))
  await service.importWorkflow(flow)

  projectP = (await service.createProject({ name: 'P', defaultWorkflowId: 't-secret-own' })).id
  projectQ = (await service.createProject({ name: 'Q', defaultWorkflowId: 't-secret-own' })).id
  projectR = (await service.createProject({ name: '归档项目 R', defaultWorkflowId: 't-secret-own' })).id

  await service.setMainSession(projectP, 'main-p', { hostAuthorized: true })
  await service.setMainSession(projectQ, 'main-q', { hostAuthorized: true })
  await service.setMainSession(projectR, 'main-r', { hostAuthorized: true })

  ticketP = (await service.createTicket({ projectId: projectP, title: 'P 票', autoDispatch: false })).id
  ticketQ = (await service.createTicket({ projectId: projectQ, title: 'Q 票', autoDispatch: false })).id
  ticketR = (await service.createTicket({ projectId: projectR, title: '归档项目 R 的票', autoDispatch: false })).id
  await service.bindSession(ticketP, 'bound-p', { hostAuthorized: true })
  await service.bindSession(ticketQ, 'bound-q', { hostAuthorized: true })
  await service.bindSession(ticketR, 'bound-r', { hostAuthorized: true })
  await service.setProjectArchived(projectR, true)

  // 宿主无会话路径（D3）：面板 / handoff 仍可写入，归档项目宿主路径也保持原行为。
  await service.setEnvSecrets(projectP, { API_TOKEN: VALUE_P, OTHER_TOKEN: VALUE_P2 }, 'user')
  await service.setEnvSecrets(projectR, { ARCHIVED_TOKEN: VALUE_R }, 'user')

  mainSessions = new Set(['main-p', 'main-q', 'main-r', 'bound-p', 'bound-q', 'bound-r'])
  tools = new FakeTools()
  registerAlflowTools(tools, service, mainSessions)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('secrets 五件套工具：项目归属矩阵', () => {
  it('目标项目 main 五个工具全部放行：list / set / export(0600) / delete / import 恢复', async () => {
    const main = exec('main-p')
    const list = await tool('alflow_list_env_secrets').execute({ projectId: projectP }, main)
    expect(list.ok).toBe(true)
    expect(list.keys).toEqual(expect.arrayContaining(['API_TOKEN', 'OTHER_TOKEN']))

    const set = await tool('alflow_set_env_secret').execute({ projectId: projectP, key: 'ADDED_TOKEN', value: 'fake-added-value-123' }, main)
    expect(set.ok).toBe(true)
    expect(set.keys).toContain('ADDED_TOKEN')
    expect(JSON.stringify(set)).not.toContain('fake-added-value-123')

    const exported = await tool('alflow_export_secrets').execute({ projectId: projectP, passphrase: PASSPHRASE }, main)
    expect(exported.ok).toBe(true)
    expect((await stat(exported.file)).mode & 0o777).toBe(0o600)
    expect(JSON.stringify(exported)).not.toContain(PASSPHRASE)

    const deleted = await tool('alflow_delete_env_secret').execute({ projectId: projectP, key: 'API_TOKEN' }, main)
    expect(deleted.ok).toBe(true)
    expect(deleted.keys).not.toContain('API_TOKEN')

    const imported = await tool('alflow_import_secrets').execute({ file: exported.file, passphrase: PASSPHRASE }, main)
    expect(imported.ok).toBe(true)
    expect(imported.keys).toContain('API_TOKEN')
    expect(JSON.stringify(imported)).not.toContain(VALUE_P)
    expect(JSON.stringify(imported)).not.toContain(PASSPHRASE)
  })

  it('绑定在目标项目未归档票上的编排会话五个工具全部放行', async () => {
    const bound = exec('bound-p')
    const list = await tool('alflow_list_env_secrets').execute({ projectId: projectP }, bound)
    expect(list.ok).toBe(true)
    expect(list.keys).toContain('API_TOKEN')

    const set = await tool('alflow_set_env_secret').execute({ projectId: projectP, key: 'BOUND_TOKEN', value: 'fake-bound-value-123' }, bound)
    expect(set.ok).toBe(true)

    const exported = await tool('alflow_export_secrets').execute({ projectId: projectP, passphrase: PASSPHRASE }, bound)
    expect(exported.ok).toBe(true)
    expect((await stat(exported.file)).mode & 0o777).toBe(0o600)

    const deleted = await tool('alflow_delete_env_secret').execute({ projectId: projectP, key: 'OTHER_TOKEN' }, bound)
    expect(deleted.ok).toBe(true)
    expect(deleted.keys).not.toContain('OTHER_TOKEN')

    const imported = await tool('alflow_import_secrets').execute({ file: exported.file, passphrase: PASSPHRASE }, bound)
    expect(imported.ok).toBe(true)
    expect(imported.keys).toContain('OTHER_TOKEN')
  })

  it('其他项目 main（含归档项目 main）操作目标项目：五个工具均 secret_caller_project_mismatch 且零副作用', async () => {
    const fileP = (await service.exportSecrets(projectP, PASSPHRASE)).file
    const before = await sideEffects(projectP)
    for (const caller of ['main-q', 'main-r']) {
      for (const call of fiveCalls(projectP, fileP)) {
        const r = await tool(call.name).execute(call.args, exec(caller))
        expect(r.ok, `${call.name} by ${caller}`).toBe(false)
        expect(r.error.code, `${call.name} by ${caller}`).toBe('secret_caller_project_mismatch')
        expect(JSON.stringify(r)).not.toContain(VALUE_P)
      }
    }
    expect(await sideEffects(projectP)).toEqual(before)
  })

  it('解析不出调用方（无身份 / 仅 parent 信封）：五个工具均 secret_caller_unidentified 且零副作用', async () => {
    const fileP = (await service.exportSecrets(projectP, PASSPHRASE)).file
    const before = await sideEffects(projectP)
    for (const [label, execution] of [['无身份', exec()], ['仅 parent 信封', ptcExec()]] as const) {
      for (const call of fiveCalls(projectP, fileP)) {
        const r = await tool(call.name).execute(call.args, execution)
        expect(r.ok, `${call.name} (${label})`).toBe(false)
        expect(r.error.code, `${call.name} (${label})`).toBe('secret_caller_unidentified')
      }
    }
    expect(await sideEffects(projectP)).toEqual(before)
  })

  it('目标项目归档：其 main / 绑票会话五个工具均 project_archived 且零副作用', async () => {
    const fileR = (await service.exportSecrets(projectR, PASSPHRASE)).file
    const before = await sideEffects(projectR)
    for (const caller of ['main-r', 'bound-r']) {
      for (const call of fiveCalls(projectR, fileR)) {
        const r = await tool(call.name).execute(call.args, exec(caller))
        expect(r.ok, `${call.name} by ${caller}`).toBe(false)
        expect(r.error.code, `${call.name} by ${caller}`).toBe('project_archived')
      }
    }
    expect(await sideEffects(projectR)).toEqual(before)
  })

  it('绑定在归档票上的会话不算有效归属：五个工具均 secret_caller_project_mismatch 且零副作用', async () => {
    const archived = await service.createTicket({ projectId: projectP, title: '归档票', autoDispatch: false })
    await service.bindSession(archived.id, 'bound-archived-ticket', { hostAuthorized: true })
    await service.setTicketArchived(archived.id, true)
    const fileP = (await service.exportSecrets(projectP, PASSPHRASE)).file
    const before = await sideEffects(projectP)
    for (const call of fiveCalls(projectP, fileP)) {
      const r = await tool(call.name).execute(call.args, exec('bound-archived-ticket'))
      expect(r.ok, call.name).toBe(false)
      expect(r.error.code, call.name).toBe('secret_caller_project_mismatch')
    }
    expect(await sideEffects(projectP)).toEqual(before)
  })

  it('宿主 currentInitiator 解析出目标项目 main 时 PTC 嵌套调用放行；解析不出 / 子代理 initiator 被拒', async () => {
    const ptcHost = hostWithAgents({ currentInitiator: () => ({ id: 'main-p' }), get: () => undefined })
    const ptcTools = new FakeTools()
    registerAlflowTools(ptcTools, service, mainSessions, ptcHost as never)
    const allowed = await tool('alflow_list_env_secrets', ptcTools).execute({ projectId: projectP }, ptcExec())
    expect(allowed.ok).toBe(true)
    expect(allowed.keys).toContain('API_TOKEN')

    const noInitiatorHost = hostWithAgents({ currentInitiator: () => undefined, get: () => undefined })
    const noInitiatorTools = new FakeTools()
    registerAlflowTools(noInitiatorTools, service, mainSessions, noInitiatorHost as never)
    const unidentified = await tool('alflow_list_env_secrets', noInitiatorTools).execute({ projectId: projectP }, ptcExec())
    expect(unidentified).toMatchObject({ ok: false, error: { code: 'secret_caller_unidentified' } })

    const childHost = hostWithAgents({
      currentInitiator: () => ({ id: 'ptc-child', session: { header: { origin: 'subagent', parentSession: 'main-p' } } }),
      get: () => undefined,
    })
    const childTools = new FakeTools()
    registerAlflowTools(childTools, service, mainSessions, childHost as never)
    const child = await tool('alflow_list_env_secrets', childTools).execute({ projectId: projectP }, ptcExec())
    // 子代理会话不因 parentSession 是 main-p 放行（与 #23 N3-1 同口径）。
    expect(child).toMatchObject({ ok: false, error: { code: 'secret_caller_project_mismatch' } })
  })

  it('返回值 / 错误 / 活动流 / state 不含 secret 值与 passphrase，值只在 secrets.json', async () => {
    const value = 'fake-secret-value-leak-987'
    const crossValue = 'fake-cross-value-leak-654'
    const pass = 'fake-passphrase-leak-321'

    const set = await tool('alflow_set_env_secret').execute({ projectId: projectP, key: 'LEAK_TOKEN', value }, exec('main-p'))
    expect(set.ok).toBe(true)
    expect(JSON.stringify(set)).not.toContain(value)

    const exported = await tool('alflow_export_secrets').execute({ projectId: projectP, passphrase: pass }, exec('main-p'))
    expect(exported.ok).toBe(true)
    expect(JSON.stringify(exported)).not.toContain(pass)

    const cross = await tool('alflow_set_env_secret').execute(
      { projectId: projectP, key: 'CROSS_TOKEN', value: crossValue },
      exec('main-q'),
    )
    expect(cross).toMatchObject({ ok: false, error: { code: 'secret_caller_project_mismatch' } })
    expect(JSON.stringify(cross)).not.toContain(crossValue)

    const { state } = await service.read()
    const serialized = JSON.stringify(state)
    for (const secret of [VALUE_P, VALUE_P2, VALUE_R, value, crossValue, pass]) {
      expect(serialized).not.toContain(secret)
    }
    const secretActivities = state.activities.filter((a) => a.type === 'secret')
    expect(secretActivities.length).toBeGreaterThan(0)
    for (const activity of secretActivities) {
      for (const secret of [VALUE_P, VALUE_P2, VALUE_R, value, crossValue, pass]) {
        expect(activity.text).not.toContain(secret)
      }
    }
    const raw = await readSecretFile()
    expect(raw).toContain(value)
    expect(raw).not.toContain(pass)

    await tool('alflow_delete_env_secret').execute({ projectId: projectP, key: 'LEAK_TOKEN' }, exec('main-p'))
    const imported = await tool('alflow_import_secrets').execute({ file: exported.file, passphrase: pass }, exec('main-p'))
    expect(imported.ok).toBe(true)
    expect(JSON.stringify(imported)).not.toContain(value)
    expect(JSON.stringify(imported)).not.toContain(pass)
  })

  it('五个工具 description 写明项目归属限制与错误码', () => {
    for (const name of FIVE_TOOLS) {
      const description = tools.registered.get(name)?.description ?? ''
      expect(description, name).toContain('该项目的 main 会话')
      expect(description, name).toContain('绑定了该项目某张任务的编排会话')
      expect(description, name).toContain('secret_caller_project_mismatch')
      expect(description, name).toContain('secret_caller_unidentified')
      expect(description, name).toContain('project_archived')
    }
    expect(tools.registered.get('alflow_export_secrets')?.description).toContain('导出路径由服务生成')
    expect(tools.registered.get('alflow_import_secrets')?.description).toContain('本机绝对路径')
  })
})

describe('service 层：直传 actorSessionId 的项目归属校验', () => {
  it('跨项目调用方直接调用 service：五个入口均 secret_caller_project_mismatch 且零副作用', async () => {
    const fileP = (await service.exportSecrets(projectP, PASSPHRASE)).file
    const before = await sideEffects(projectP)
    const mismatch = { code: 'secret_caller_project_mismatch', status: 403 }
    await expect(service.listSecretKeys(projectP, 'main-q')).rejects.toMatchObject(mismatch)
    await expect(service.setEnvSecrets(projectP, { CROSS_TOKEN: 'fake-cross-service-123' }, 'main', 'main-q')).rejects.toMatchObject(mismatch)
    await expect(service.deleteEnvSecrets(projectP, 'main', 'main-q')).rejects.toMatchObject(mismatch)
    await expect(service.exportSecrets(projectP, PASSPHRASE, 'main-q')).rejects.toMatchObject(mismatch)
    await expect(service.importSecrets(fileP, PASSPHRASE, 'main', 'main-q')).rejects.toMatchObject(mismatch)
    expect(await sideEffects(projectP)).toEqual(before)
  })

  it('空字符串调用方按未识别拒绝：五个入口均 secret_caller_unidentified 且零副作用', async () => {
    const fileP = (await service.exportSecrets(projectP, PASSPHRASE)).file
    const before = await sideEffects(projectP)
    const unidentified = { code: 'secret_caller_unidentified', status: 403 }
    await expect(service.listSecretKeys(projectP, '')).rejects.toMatchObject(unidentified)
    await expect(service.setEnvSecrets(projectP, { BLANK_TOKEN: 'fake-blank-service-123' }, 'main', '')).rejects.toMatchObject(unidentified)
    await expect(service.deleteEnvSecrets(projectP, 'main', '')).rejects.toMatchObject(unidentified)
    await expect(service.exportSecrets(projectP, PASSPHRASE, '')).rejects.toMatchObject(unidentified)
    await expect(service.importSecrets(fileP, PASSPHRASE, 'main', '')).rejects.toMatchObject(unidentified)
    expect(await sideEffects(projectP)).toEqual(before)
  })

  it('归档项目：传了调用方就 project_archived（含其 main / 绑票会话），空字符串仍按未识别，零副作用', async () => {
    const fileR = (await service.exportSecrets(projectR, PASSPHRASE)).file
    const before = await sideEffects(projectR)
    const archived = { code: 'project_archived', status: 422 }
    for (const caller of ['main-r', 'bound-r']) {
      await expect(service.listSecretKeys(projectR, caller)).rejects.toMatchObject(archived)
      await expect(service.setEnvSecrets(projectR, { X_TOKEN: 'fake-x-service-123' }, 'main', caller)).rejects.toMatchObject(archived)
      await expect(service.deleteEnvSecrets(projectR, 'main', caller)).rejects.toMatchObject(archived)
      await expect(service.exportSecrets(projectR, PASSPHRASE, caller)).rejects.toMatchObject(archived)
      await expect(service.importSecrets(fileR, PASSPHRASE, 'main', caller)).rejects.toMatchObject(archived)
    }
    await expect(service.listSecretKeys(projectR, '')).rejects.toMatchObject({ code: 'secret_caller_unidentified' })
    expect(await sideEffects(projectR)).toEqual(before)
  })

  it('不传 actorSessionId 的宿主路径保持兼容（RPC / handoff / 清理 / 归档项目宿主路径）', async () => {
    expect(await service.listSecretKeys(projectP)).toEqual(expect.arrayContaining(['API_TOKEN', 'OTHER_TOKEN']))

    await service.setEnvSecrets(projectP, { HOST_ADDED: 'fake-host-value-123' }, 'user')
    expect(await service.listSecretKeys(projectP)).toContain('HOST_ADDED')

    const exported = await service.exportSecrets(projectP, PASSPHRASE)
    expect((await stat(exported.file)).mode & 0o777).toBe(0o600)

    await service.deleteEnvSecrets(projectP, 'user')
    expect(await service.listSecretKeys(projectP)).toEqual([])

    const imported = await service.importSecrets(exported.file, PASSPHRASE, 'user')
    expect(imported.keys).toContain('API_TOKEN')

    // D2/D3：归档口径只作用于 secrets 的带会话校验；面板 / handoff 的无会话宿主路径行为不变。
    await service.setEnvSecrets(projectR, { HOST_ARCHIVED: 'fake-host-archived-123' }, 'user')
    expect(await service.listSecretKeys(projectR)).toContain('HOST_ARCHIVED')
  })
})
