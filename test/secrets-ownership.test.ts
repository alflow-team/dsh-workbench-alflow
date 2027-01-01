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


  ticketP = (await service.createTicket({ creatorSessionId: 'main-p', projectId: projectP, title: 'P 票', autoDispatch: false })).id
  ticketQ = (await service.createTicket({ creatorSessionId: 'main-q', projectId: projectQ, title: 'Q 票', autoDispatch: false })).id
  ticketR = (await service.createTicket({ creatorSessionId: 'main-r', projectId: projectR, title: '归档项目 R 的票', autoDispatch: false })).id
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

describe('secrets 工具：#142 读按 owner、写一律宿主确认', () => {
  const WRITE_TOOLS = ['alflow_set_env_secret', 'alflow_delete_env_secret', 'alflow_export_secrets', 'alflow_import_secrets'] as const

  it('list_env_secrets（只读）：目标项目 owner / 绑定同项目未归档票的会话可读', async () => {
    // ticketP 在 beforeEach 已改绑给 bound-p；再给 main-p 一张自己拥有的票（建票即 owner）。
    await service.createTicket({ projectId: projectP, title: 'main-p 的票', creatorSessionId: 'main-p', autoDispatch: false })
    for (const caller of ['main-p', 'bound-p']) {
      const list = await tool('alflow_list_env_secrets').execute({ projectId: projectP }, exec(caller))
      expect(list.ok, caller).toBe(true)
      expect(list.keys, caller).toEqual(expect.arrayContaining(['API_TOKEN', 'OTHER_TOKEN']))
      expect(JSON.stringify(list)).not.toContain(VALUE_P)
    }
  })

  it('list_env_secrets：别的项目 / 解析不出 / 归档项目 / 绑归档票 → 各自错误码且零副作用', async () => {
    const before = await sideEffects(projectP)
    for (const caller of ['main-q', 'main-r', 'stranger']) {
      const r = await tool('alflow_list_env_secrets').execute({ projectId: projectP }, exec(caller))
      expect(r, caller).toMatchObject({ ok: false, error: { code: 'secret_caller_project_mismatch' } })
    }
    const unidentified = await tool('alflow_list_env_secrets').execute({ projectId: projectP }, exec())
    expect(unidentified).toMatchObject({ ok: false, error: { code: 'secret_caller_unidentified' } })
    const archived = await tool('alflow_list_env_secrets').execute({ projectId: projectR }, exec('main-r'))
    expect(archived).toMatchObject({ ok: false, error: { code: 'project_archived' } })

    const archivedTicket = await service.createTicket({ creatorSessionId: 'main-p', projectId: projectP, title: '归档票', autoDispatch: false })
    await service.bindSession(archivedTicket.id, 'bound-archived-ticket', { hostAuthorized: true })
    await service.setTicketArchived(archivedTicket.id, true)
    const fromArchivedTicket = await tool('alflow_list_env_secrets').execute({ projectId: projectP }, exec('bound-archived-ticket'))
    expect(fromArchivedTicket).toMatchObject({ ok: false, error: { code: 'secret_caller_project_mismatch' } })
    expect(await sideEffects(projectP)).toEqual(before)
  })

  it('#161 写工具会话直写本工作区：本项目会话成功并留 actorSessionId、明文不回显；跨项目 / 身份不明被拒且零副作用', async () => {
    const fileP = (await service.exportSecrets(projectP, PASSPHRASE)).file
    const before = await sideEffects(projectP)
    const writes = [
      { name: 'alflow_set_env_secret', args: { projectId: projectP, key: 'NEW_TOKEN', value: 'fake-cross-value-000' } },
      { name: 'alflow_delete_env_secret', args: { projectId: projectP, key: 'API_TOKEN' } },
      { name: 'alflow_export_secrets', args: { projectId: projectP, passphrase: PASSPHRASE } },
      { name: 'alflow_import_secrets', args: { file: fileP, passphrase: PASSPHRASE } },
    ]
    // 跨项目 / 未识别：拒绝且零副作用；不再 host_confirmation_required。
    for (const caller of ['main-q', 'bound-q', 'stranger', undefined]) {
      for (const call of writes) {
        const r = await tool(call.name).execute(call.args, exec(caller))
        expect(r, `${call.name} by ${String(caller)}`).toMatchObject({ ok: false })
        expect(r.error.code, `${call.name} by ${String(caller)}`).toBe(caller === undefined ? 'secret_caller_unidentified' : 'secret_caller_project_mismatch')
        expect(JSON.stringify(r)).not.toContain(VALUE_P)
      }
    }
    expect(await sideEffects(projectP)).toEqual(before)

    // 本项目会话（main-p）直写 set：成功、值不回显、审计带 actorSessionId。
    const set = await tool('alflow_set_env_secret').execute(
      { projectId: projectP, key: 'NEW_TOKEN', value: 'fake-workspace-value-000' },
      exec('bound-p'),
    )
    expect(set).toMatchObject({ ok: true })
    expect(JSON.stringify(set)).not.toContain('fake-workspace-value-000')
    const afterSet = (await service.read()).state
    expect(afterSet.activities.some((a) => (
      a.type === 'secret' && a.projectId === projectP && a.actorSessionId === 'bound-p' && a.text.includes('NEW_TOKEN')
    ))).toBe(true)
    expect(JSON.stringify(afterSet)).not.toContain('fake-workspace-value-000')

    // 绑定同项目票的编排会话（bound-p）可直接删除并留痕。
    const del = await tool('alflow_delete_env_secret').execute({ projectId: projectP, key: 'NEW_TOKEN' }, exec('bound-p'))
    expect(del).toMatchObject({ ok: true })
    expect(del.keys).not.toContain('NEW_TOKEN')

    // 导出 / 导入：本项目会话直写；passphrase / 明文不泄露。
    const exported = await tool('alflow_export_secrets').execute({ projectId: projectP, passphrase: PASSPHRASE }, exec('bound-p'))
    expect(exported).toMatchObject({ ok: true })
    expect(JSON.stringify(exported)).not.toContain(PASSPHRASE)
    const imported = await tool('alflow_import_secrets').execute({ file: exported.file, passphrase: PASSPHRASE }, exec('bound-p'))
    expect(imported).toMatchObject({ ok: true })
    expect(JSON.stringify(imported)).not.toContain(VALUE_P)
    const audit = (await service.read()).state.activities.filter((a) => a.type === 'secret' && a.projectId === projectP)
    expect(audit.some((a) => a.actorSessionId === 'bound-p')).toBe(true)
    expect(audit.every((a) => a.actorSessionId !== 'main-q' && a.actorSessionId !== 'stranger')).toBe(true)
  })

  it('宿主命令路径（service，面板 secrets.* / 面板确认）保持写入 / 0600 导出 / 删除 / 导入恢复，且不泄露明文', async () => {
    const value = 'fake-secret-value-leak-987'
    const pass = 'fake-passphrase-leak-321'
    const added = await service.setEnvSecrets(projectP, { LEAK_TOKEN: value }, 'user')
    expect(added.keys).toContain('LEAK_TOKEN')
    const exported = await service.exportSecrets(projectP, pass)
    expect((await stat(exported.file)).mode & 0o777).toBe(0o600)
    expect(JSON.stringify(exported)).not.toContain(pass)
    const deleted = await service.setEnvSecrets(projectP, { LEAK_TOKEN: null, API_TOKEN: null }, 'user')
    expect(deleted.keys).not.toContain('LEAK_TOKEN')
    const imported = await service.importSecrets(exported.file, pass, 'user')
    expect(imported.keys).toContain('LEAK_TOKEN')
    expect(JSON.stringify(imported)).not.toContain(value)
    expect(JSON.stringify(imported)).not.toContain(pass)

    const { state } = await service.read()
    const serialized = JSON.stringify(state)
    for (const secret of [VALUE_P, VALUE_P2, VALUE_R, value, pass]) expect(serialized).not.toContain(secret)
    for (const activity of state.activities.filter((a) => a.type === 'secret')) {
      for (const secret of [VALUE_P, VALUE_P2, VALUE_R, value, pass]) expect(activity.text).not.toContain(secret)
    }
    const raw = await readSecretFile()
    expect(raw).toContain(value)
    expect(raw).not.toContain(pass)
  })

  it('宿主 currentInitiator 解析出目标项目 owner 时 list 放行；解析不出 / 子代理被拒', async () => {
    await service.createTicket({ projectId: projectP, title: 'main-p 的票', creatorSessionId: 'main-p', autoDispatch: false })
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
    // 子代理会话不因 parentSession 是已授权会话放行（与 #23 N3-1 同口径）。
    expect(child).toMatchObject({ ok: false, error: { code: 'secret_caller_project_mismatch' } })
  })

  it('#161 工具口径：read 写明归属与错误码；secrets 四写工具已移出 HOST_CONFIRM_ONLY_TOOLS（本工作区直写并留痕）', async () => {
    const { HOST_CONFIRM_ONLY_TOOLS } = await import('../src/tools')
    const listDesc = tools.registered.get('alflow_list_env_secrets')?.description ?? ''
    // S-3（安全审查 r1）：口径改为本工作区（工作区成员资格即 secrets 信任边界），不再写「仅票 owner」。
    expect(listDesc).toContain('本工作区任意 AlFlow 会话')
    expect(listDesc).toContain('同一工作区成员资格即 secrets 信任边界')
    expect(listDesc).not.toContain('该票的 owner 会话')
    expect(listDesc).toContain('secret_caller_project_mismatch')
    expect(listDesc).toContain('secret_caller_unidentified')
    expect(listDesc).toContain('project_archived')
    for (const name of WRITE_TOOLS) {
      expect(HOST_CONFIRM_ONLY_TOOLS.has(name), name).toBe(false)
      expect(tools.registered.get(name)?.description ?? '', name).not.toContain('host_confirmation_required')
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
