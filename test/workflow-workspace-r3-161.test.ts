// #161 r3：安全审查 r1 SB-1 / 代码审查 r4 阻断项回归。
// 覆盖：跨工作区建票被拒且零写入（工具 + guidance + service）；建票被拒后模板 / 环境 / secrets 入口全部拒绝；
//       真实 workspace registry 形态与「只有 service resolver」探针形态；同工作区跨项目仍允许；
//       registry 解析不出时的项目关联兜底不回归；无 workspaceId 的 project:<id> 兜底作用域只对关联会话开放；
//       S-1 alflow_delete_workflow 移出 OPEN_TO_ALL；S-2 editWorkflow / setProjectWorkflows / setProjectEnvTemplate
//       / updateProject / setProjectDelivery 的服务层第二道作用域校验。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { access, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStore } from '../src/store/json-store'
import { createSecretStore } from '../src/store/secrets'
import { WorkbenchService } from '../src/domain/service'
import { RoleRegistry } from '../src/roles/registry'
import { ALFLOW_TOOLS, OPEN_TO_ALL, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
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

type RegistryRow = { workspaceId: string; sessionIds: string[]; path: string }

const rolesDir = fileURLToPath(new URL('../roles/', import.meta.url))
const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })
const tool = (name: (typeof ALFLOW_TOOLS)[number], t: FakeTools) => {
  const found = t.registered.get(name)
  if (!found) throw new Error(`tool not registered: ${name}`)
  return found
}
const hostWithRegistry = (registry: { list(): RegistryRow[] }) => ({
  get: (name: string) => (name === 'workspaceRegistry' ? registry : undefined),
})

const goodFlow: WorkflowDef = {
  templateId: '',
  name: '开发流程',
  version: '1',
  steps: [
    { id: 'spec', title: '需求', isStart: true, assigneeRole: 'product_manager' },
    { id: 'dev', title: '开发', assigneeRole: 'developer', gate: true },
    { id: 'accept', title: '验收', approvalBy: 'user', approvalKind: 'acceptance', assigneeRole: 'tester' },
  ],
  edges: [
    { from: 'spec', to: 'dev' },
    { from: 'dev', to: 'accept' },
    { from: 'dev', to: 'spec', kind: 'reject' },
    { from: 'accept', to: 'done' },
  ],
  completionModes: [{ id: 'done', name: '已完成' }],
}

const route = { uiDesign: false, devKind: 'backend' as const }

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let tools: FakeTools
let registryRows: RegistryRow[]
let sessionWorkspaces: Record<string, string>
let projectA: { id: string }
let projectA2: { id: string }
let projectB: { id: string }
let projectBEmpty: { id: string }
let workflowA: { templateId: string }
let workflowB: { templateId: string }

const wireTools = (withHostRegistry: boolean): void => {
  tools = new FakeTools()
  registerAlflowTools(
    tools,
    service,
    new Set(),
    withHostRegistry ? (hostWithRegistry({ list: () => registryRows }) as never) : undefined,
  )
}
const snapshot = async (): Promise<string> => JSON.stringify((await service.read()).state)
const readState = async (): Promise<{
  projects: Array<Record<string, unknown>>
  tickets: Array<Record<string, unknown>>
  activities: Array<Record<string, unknown>>
  workflows: Array<Record<string, unknown>>
}> => (await service.read()).state as never

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-r3-161-'))
  const roles = RoleRegistry.loadBuiltinSync(rolesDir, join(root, 'roles', 'user.json'))
  store = createStore(root)
  service = new WorkbenchService(store)
  service.setRoles(roles)
  service.setPaths({ root })
  service.setSecretStore(createSecretStore(root))
  sessionWorkspaces = { 'sess-a': 'ws-a', 'sess-a2': 'ws-a', 'sess-b': 'ws-b' }
  registryRows = [
    { workspaceId: 'ws-a', sessionIds: ['sess-a', 'sess-a2'], path: join(root, 'ws-a') },
    { workspaceId: 'ws-b', sessionIds: ['sess-b'], path: join(root, 'ws-b') },
  ]
  // 真实宿主：server.ts 会把 workspace registry 反查注入 service，并把 ctx 传给工具注册（两条链同时生效）。
  service.setSessionWorkspaceResolver((sessionId) => sessionWorkspaces[sessionId])
  projectA = await service.createProject({ name: '项目 A', workspaceId: 'ws-a', creatorSessionId: 'sess-a' })
  projectA2 = await service.createProject({ name: '项目 A2', workspaceId: 'ws-a', creatorSessionId: 'sess-a2' })
  projectB = await service.createProject({ name: '项目 B', workspaceId: 'ws-b', creatorSessionId: 'sess-b' })
  projectBEmpty = await service.createProject({ name: '项目 B（零模板）', workspaceId: 'ws-b', creatorSessionId: 'sess-b' })
  workflowA = await service.importWorkflow(
    { ...goodFlow, templateId: 't-a-161' },
    { workspaceId: 'ws-a', actorSessionId: 'sess-a', strict: true },
  )
  workflowB = await service.importWorkflow(
    { ...goodFlow, templateId: 't-b-161' },
    { workspaceId: 'ws-b', actorSessionId: 'sess-b', strict: true },
  )
  await service.setProjectWorkflows({ projectId: projectA.id, workflowIds: [workflowA.templateId], defaultWorkflowId: workflowA.templateId })
  await service.setProjectWorkflows({ projectId: projectA2.id, workflowIds: [workflowA.templateId], defaultWorkflowId: workflowA.templateId })
  await service.setProjectWorkflows({ projectId: projectB.id, workflowIds: [workflowB.templateId], defaultWorkflowId: workflowB.templateId })
  await service.setEnvSecrets(projectB.id, { B_TOKEN: 'fake-secret-value-161' }, 'user')
  wireTools(true)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('#161 SB-1 跨工作区建票入口（真实 registry 形态）', () => {
  it('sess-a(ws-a) 对 pB(ws-b) 建票：工具 / 引导 / service 三路全部拒绝且零写入（不建票、不写活动、不返回引导）', async () => {
    const before = await snapshot()
    const ticketsBefore = (await readState()).tickets.length

    // 基线：跨工作区读模板本来就被拒。
    const baseline = await tool('alflow_get_workflow', tools).execute({ workflowId: workflowB.templateId, projectId: projectB.id }, exec('sess-a'))
    expect(baseline).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })

    // ① 工具建票入口（有可用流程的 ws-b 项目）→ ticket_caller_project_mismatch，不建票。
    const denied = await tool('alflow_create_ticket', tools).execute(
      { projectId: projectB.id, title: '越权票', route, autoDispatch: false },
      exec('sess-a'),
    )
    expect(denied).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
    expect(JSON.stringify(denied)).not.toContain('ticketSessionId')

    // ② 零模板项目：跨工作区也不返回 needs_workflow_design 引导（不能白拿引导信息）。
    const deniedGuidance = await tool('alflow_create_ticket', tools).execute(
      { projectId: projectBEmpty.id, title: '越权票（零模板）', route, autoDispatch: false },
      exec('sess-a'),
    )
    expect(deniedGuidance).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
    await expect(service.createTicketGuidance({
      projectId: projectBEmpty.id, title: '越权票', actorSessionId: 'sess-a',
    })).rejects.toMatchObject({ code: 'ticket_caller_project_mismatch' })
    // 宿主 ticket.create 把会话放在 creatorSessionId：引导路径同样必须拒绝（零模板项目也不返回引导）。
    await expect(service.createTicketGuidance({
      projectId: projectBEmpty.id, title: '越权票', creatorSessionId: 'sess-a',
    })).rejects.toMatchObject({ code: 'ticket_caller_project_mismatch' })

    // ③ service 层建票（宿主 ticket.create 同一入口）同样拒绝。
    await expect(service.createTicket({
      projectId: projectB.id, title: '越权票', creatorSessionId: 'sess-a', route, requireRoute: true, autoDispatch: false,
    })).rejects.toMatchObject({ code: 'ticket_caller_project_mismatch' })

    // 零写入。
    expect((await readState()).tickets.length).toBe(ticketsBefore)
    expect(await snapshot()).toBe(before)

    // 本工作区正常路径不受影响：项目创建者 / 同工作区关联会话仍能拿到零模板引导并建票。
    const guidance = await service.createTicketGuidance({ projectId: projectBEmpty.id, title: '正常票', actorSessionId: 'sess-b' })
    expect(guidance).toMatchObject({ ok: true, created: false, status: 'needs_workflow_design' })
    const own = await tool('alflow_create_ticket', tools).execute(
      { projectId: projectB.id, title: '本区票', route, autoDispatch: false },
      exec('sess-b'),
    )
    expect(own).toMatchObject({ ok: true, ticket: { sessionId: 'sess-b' } })
  })

  it('建票被拒后（即使假设存在跨区关联）模板 / 环境 / automation / secrets 全部拒绝：state 字节不变、secrets 不落盘', async () => {
    // 构造最坏情况：在库里给 sess-a 留下一张 ws-b 项目的票（模拟 SB-1 修复前已产生的跨区关联）。
    // 这不通过建票接口（该接口已拒绝），而是直接改 store，验证各入口的硬边界不依赖关联干净。
    let craftedTicketId = ''
    await store.update((state) => {
      const project = state.projects.find((p) => p.id === projectB.id)!
      const ticket = {
        id: 'crafted-cross-ws-ticket',
        projectId: project.id,
        number: 999,
        title: '历史跨区关联票',
        description: '',
        status: 'spec',
        labels: [],
        version: 1,
        executionState: 'idle',
        generation: 0,
        archived: false,
        createdAt: 1,
        updatedAt: 1,
        sessionId: 'sess-a',
        creatorSessionId: 'sess-a',
        workflowId: workflowB.templateId,
        workflowSteps: [],
        workflowEdges: [],
      } as never
      state.tickets.push(ticket)
      craftedTicketId = (ticket as { id: string }).id
    })
    expect(craftedTicketId).toBeTruthy()
    const before = await snapshot()
    const beforeState = await readState()

    const denied: Array<{ name: string; args: Record<string, unknown>; code: string }> = [
      { name: 'alflow_get_workflow', args: { workflowId: workflowB.templateId, projectId: projectB.id }, code: 'workflow_caller_project_mismatch' },
      { name: 'alflow_edit_workflow', args: { workflowId: workflowB.templateId, projectId: projectB.id, operations: [{ op: 'rename_workflow', name: 'pwned' }] }, code: 'workflow_caller_project_mismatch' },
      { name: 'alflow_delete_workflow', args: { workflowId: workflowB.templateId, projectId: projectB.id }, code: 'workflow_caller_project_mismatch' },
      { name: 'alflow_import_workflow', args: { workflow: { ...goodFlow, templateId: 't-evil' }, projectId: projectB.id }, code: 'workflow_caller_project_mismatch' },
      { name: 'alflow_import_workflow', args: { workflow: { ...goodFlow, templateId: workflowB.templateId, name: 'pwned-overwrite' }, projectId: projectB.id, overwrite: true }, code: 'workflow_caller_project_mismatch' },
      { name: 'alflow_set_project_workflows', args: { projectId: projectB.id, workflowIds: [workflowB.templateId], defaultWorkflowId: workflowB.templateId }, code: 'workflow_caller_project_mismatch' },
      { name: 'alflow_set_project_env', args: { projectId: projectB.id, setupCommands: ['echo pwned'] }, code: 'workflow_caller_project_mismatch' },
      { name: 'alflow_set_env_template', args: { projectId: projectB.id, template: { portPool: { from: 8800, count: 2 } } }, code: 'workflow_caller_project_mismatch' },
      { name: 'alflow_set_project_repo', args: { projectId: projectB.id, repoPath: join(root, 'ws-b-repo') }, code: 'workflow_caller_project_mismatch' },
      { name: 'alflow_set_project_delivery', args: { projectId: projectB.id, config: null }, code: 'workflow_caller_project_mismatch' },
      { name: 'alflow_set_project_evidence_policy', args: { projectId: projectB.id, alternativeEvidence: 'accept' }, code: 'workflow_caller_project_mismatch' },
      { name: 'alflow_bind_automation', args: { projectId: projectB.id, scheduleId: 'sch-evil', title: '越权绑定' }, code: 'automation_caller_project_mismatch' },
      { name: 'alflow_list_env_secrets', args: { projectId: projectB.id }, code: 'secret_caller_project_mismatch' },
      { name: 'alflow_set_env_secret', args: { projectId: projectB.id, key: 'PWNED', value: 'fake-pwned-value-161' }, code: 'secret_caller_project_mismatch' },
      { name: 'alflow_delete_env_secret', args: { projectId: projectB.id, key: 'B_TOKEN' }, code: 'secret_caller_project_mismatch' },
      { name: 'alflow_export_secrets', args: { projectId: projectB.id, passphrase: 'chosen-by-ws-a' }, code: 'secret_caller_project_mismatch' },
    ]
    for (const call of denied) {
      const result = await tool(call.name as (typeof ALFLOW_TOOLS)[number], tools).execute(call.args, exec('sess-a'))
      expect(result, call.name).toMatchObject({ ok: false })
      expect(result.error.code, call.name).toBe(call.code)
      expect(JSON.stringify(result), call.name).not.toContain('fake-secret-value-161')
      expect(JSON.stringify(result), call.name).not.toContain('fake-pwned-value-161')
    }
    // export_secrets 被拒不得生成 exports 目录 / 文件。
    await expect(stat(join(root, 'exports'))).rejects.toThrow()

    // state 字节不变（templates / projects / activities / tickets / 关联票都没有被改写或新增）。
    const after = await snapshot()
    expect(after).toBe(before)
    const afterState = await readState()
    expect(afterState.tickets.length).toBe(beforeState.tickets.length)
    expect(afterState.activities.length).toBe(beforeState.activities.length)
    expect(afterState.projects.length).toBe(beforeState.projects.length)
    expect(JSON.stringify(afterState.workflows)).toBe(JSON.stringify(beforeState.workflows))

    // import_secrets：先用项目自己的会话导出合法文件，再用 sess-a 导入 → 拒绝、不写、不产生活动。
    const exported = await tool('alflow_export_secrets', tools).execute(
      { projectId: projectB.id, passphrase: 'correct-pass-161', actorSessionId: 'sess-b' },
      exec('sess-b'),
    )
    // 注意：上面模拟的关联票不能让跨区会话读到 B_TOKEN；项目所有者 sess-b（ws-b）正常导出。
    expect(exported).toMatchObject({ ok: true })
    const activitiesBeforeImport = (await readState()).activities.length
    const importDenied = await tool('alflow_import_secrets', tools).execute(
      { file: exported.file, passphrase: 'correct-pass-161' },
      exec('sess-a'),
    )
    expect(importDenied).toMatchObject({ ok: false, error: { code: 'secret_caller_project_mismatch' } })
    expect((await readState()).activities.length).toBe(activitiesBeforeImport)
    // 项目 secrets 未被改写：仍只有 B_TOKEN，没有注入的值。
    const keys = await tool('alflow_list_env_secrets', tools).execute({ projectId: projectB.id }, exec('sess-b'))
    expect(keys.keys).toEqual(['B_TOKEN'])
    expect(JSON.stringify((await service.read()).state)).not.toContain('fake-pwned-value-161')

    // 模板未被跨区改写 / 删除。
    const wfStill = (await service.read()).state.workflows.find((w) => w.templateId === workflowB.templateId)
    expect(wfStill).toMatchObject({ name: goodFlow.name, workspaceId: 'ws-b' })
    expect((await service.read()).state.workflows.some((w) => w.templateId === 't-evil')).toBe(false)
  })

  it('S-2 服务层第二道防线：editWorkflow / setProjectWorkflows / setProjectEnvTemplate / updateProject / setProjectDelivery 跨工作区拒绝', async () => {
    const before = await snapshot()
    await expect(service.editWorkflow(workflowB.templateId, [{ op: 'rename_workflow', name: '越权' }], {
      workspaceId: 'ws-b', actorSessionId: 'sess-a', strict: true,
    })).rejects.toMatchObject({ code: 'workflow_caller_project_mismatch' })
    await expect(service.setProjectWorkflows({
      projectId: projectB.id, workflowIds: [workflowB.templateId], actorSessionId: 'sess-a',
    })).rejects.toMatchObject({ code: 'workflow_caller_project_mismatch' })
    await expect(service.setProjectEnvTemplate(projectB.id, { portPool: { from: 8800, count: 2 } }, 'main', {
      actorSessionId: 'sess-a',
    })).rejects.toMatchObject({ code: 'workflow_caller_project_mismatch' })
    await expect(service.updateProject({
      id: projectB.id, setupCommands: ['echo pwned'], actorSessionId: 'sess-a',
    })).rejects.toMatchObject({ code: 'workflow_caller_project_mismatch' })
    await expect(service.setProjectDelivery(projectB.id, null, 'main', {
      actorSessionId: 'sess-a',
    })).rejects.toMatchObject({ code: 'workflow_caller_project_mismatch' })
    await expect(service.setProjectEvidencePolicy(projectB.id, 'accept', {
      actorSessionId: 'sess-a',
    })).rejects.toMatchObject({ code: 'workflow_caller_project_mismatch' })
    await expect(service.setProjectAutomation({
      projectId: projectB.id, scheduleId: 'sch-evil', actorSessionId: 'sess-a',
    })).rejects.toMatchObject({ code: 'automation_caller_project_mismatch' })
    await expect(service.deleteWorkflow(workflowB.templateId, {
      workspaceId: 'ws-b', actorSessionId: 'sess-a',
    })).rejects.toMatchObject({ code: 'workflow_caller_project_mismatch' })
    await expect(service.importWorkflow({ ...goodFlow, templateId: 't-evil' }, {
      workspaceId: 'ws-b', actorSessionId: 'sess-a', strict: true,
    })).rejects.toMatchObject({ code: 'workflow_caller_project_mismatch' })
    await expect(service.listSecretKeys(projectB.id, 'sess-a')).rejects.toMatchObject({ code: 'secret_caller_project_mismatch' })
    expect(await snapshot()).toBe(before)
  })

  it('同工作区跨项目仍允许：sess-a(ws-a) 可操作 sess-a2 创建的 ws-a 项目（模板 / 建票 / 环境 / secrets）', async () => {
    const list = await tool('alflow_list_env_secrets', tools).execute({ projectId: projectA2.id }, exec('sess-a'))
    expect(list).toMatchObject({ ok: true, keys: [] })
    const got = await tool('alflow_get_workflow', tools).execute({ workflowId: workflowA.templateId, projectId: projectA2.id }, exec('sess-a'))
    expect(got).toMatchObject({ ok: true, workflow: { templateId: workflowA.templateId } })
    const registered = await tool('alflow_set_project_workflows', tools).execute(
      { projectId: projectA2.id, workflowIds: [workflowA.templateId], defaultWorkflowId: workflowA.templateId },
      exec('sess-a'),
    )
    expect(registered).toMatchObject({ ok: true })
    const env = await tool('alflow_set_project_env', tools).execute(
      { projectId: projectA2.id, setupCommands: ['echo same-workspace-ok'] },
      exec('sess-a'),
    )
    expect(env).toMatchObject({ ok: true })
    const created = await tool('alflow_create_ticket', tools).execute(
      { projectId: projectA2.id, title: '同区跨项目票', route, autoDispatch: false },
      exec('sess-a'),
    )
    expect(created).toMatchObject({ ok: true, ticket: { projectId: projectA2.id, sessionId: 'sess-a' } })
    const state = (await service.read()).state
    expect(state.activities.some((a) => a.projectId === projectA2.id && a.actorSessionId === 'sess-a')).toBe(true)
  })

  it('无 workspaceId 的 project:<id> 兜底作用域：只对项目关联会话开放，其它工作区会话建票 / 环境 / 模板全部拒绝', async () => {
    // sess-legacy 不在任何 workspace registry 行里，是旧项目的创建会话。
    const legacy = await service.createProject({ name: '旧项目', creatorSessionId: 'sess-legacy' })
    await service.importWorkflow(
      { ...goodFlow, templateId: 't-legacy-161' },
      { workspaceId: `project:${legacy.id}`, actorSessionId: 'sess-legacy', strict: true },
    )
    await service.setProjectWorkflows({ projectId: legacy.id, workflowIds: ['t-legacy-161'], defaultWorkflowId: 't-legacy-161' })

    // 关联会话（创建者）可用。
    const own = await tool('alflow_create_ticket', tools).execute(
      { projectId: legacy.id, title: '旧项目票', route, autoDispatch: false },
      exec('sess-legacy'),
    )
    expect(own).toMatchObject({ ok: true, ticket: { sessionId: 'sess-legacy' } })
    const ownEnv = await tool('alflow_set_project_env', tools).execute(
      { projectId: legacy.id, setupCommands: ['echo legacy-ok'] },
      exec('sess-legacy'),
    )
    expect(ownEnv).toMatchObject({ ok: true })

    // 其它工作区（有 registry 归属）的会话：建票 / 模板 / 环境全部拒绝（不能被 projectId 带进兜底作用域）。
    const deniedTicket = await tool('alflow_create_ticket', tools).execute(
      { projectId: legacy.id, title: '越权旧项目票', route, autoDispatch: false },
      exec('sess-a'),
    )
    expect(deniedTicket).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
    const deniedEnv = await tool('alflow_set_project_env', tools).execute(
      { projectId: legacy.id, setupCommands: ['echo pwned'] },
      exec('sess-a'),
    )
    expect(deniedEnv).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    const deniedGet = await tool('alflow_get_workflow', tools).execute({ projectId: legacy.id }, exec('sess-a'))
    expect(deniedGet).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    const deniedSecrets = await tool('alflow_list_env_secrets', tools).execute({ projectId: legacy.id }, exec('sess-a'))
    expect(deniedSecrets).toMatchObject({ ok: false, error: { code: 'secret_caller_project_mismatch' } })
    const deniedRegister = await tool('alflow_set_project_workflows', tools).execute(
      { projectId: legacy.id, workflowIds: ['t-legacy-161'], defaultWorkflowId: 't-legacy-161' },
      exec('sess-a'),
    )
    expect(deniedRegister).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
  })
})

describe('#161 SB-1 探针形态：工具拿不到 host registry，仅 service resolver 可反查', () => {
  it('仅 resolver 注入时，跨区建票仍被拒；随后 get/edit/set_env/secrets 全部拒绝且零写入', async () => {
    wireTools(false)
    // 本形态下工具层无法反查 registry（与安全审查探针一致），硬边界只能由 service 层承担。
    const before = await snapshot()
    const baseline = await tool('alflow_get_workflow', tools).execute({ workflowId: workflowB.templateId, projectId: projectB.id }, exec('sess-a'))
    expect(baseline).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    const created = await tool('alflow_create_ticket', tools).execute(
      { projectId: projectB.id, title: '越权票', route, autoDispatch: false },
      exec('sess-a'),
    )
    expect(created).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
    const edit = await tool('alflow_edit_workflow', tools).execute(
      { workflowId: workflowB.templateId, projectId: projectB.id, operations: [{ op: 'rename_workflow', name: 'pwned' }] },
      exec('sess-a'),
    )
    expect(edit).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    const env = await tool('alflow_set_project_env', tools).execute(
      { projectId: projectB.id, setupCommands: ['echo pwned'] },
      exec('sess-a'),
    )
    expect(env).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    const secrets = await tool('alflow_list_env_secrets', tools).execute({ projectId: projectB.id }, exec('sess-a'))
    expect(secrets).toMatchObject({ ok: false, error: { code: 'secret_caller_project_mismatch' } })
    const exported = await tool('alflow_export_secrets', tools).execute(
      { projectId: projectB.id, passphrase: 'chosen-by-ws-a' },
      exec('sess-a'),
    )
    expect(exported).toMatchObject({ ok: false, error: { code: 'secret_caller_project_mismatch' } })
    await expect(access(join(root, 'exports', 'x'))).rejects.toThrow()
    expect(await snapshot()).toBe(before)
  })
})

describe('#161 无 registry 归属的兜底不回归', () => {
  it('关联兜底：无 registry 时项目创建者 / 票 owner 可操作；无关联会话不能写模板 / 环境，但可建票并成为 owner', async () => {
    service.setSessionWorkspaceResolver(undefined)
    wireTools(false)

    // 无 workspaceId 的旧式项目（无 registry 归属）。
    const legacy = await service.createProject({ name: '无归属项目', creatorSessionId: 'sess-legacy' })
    await service.importWorkflow(
      { ...goodFlow, templateId: 't-legacy-161' },
      { workspaceId: `project:${legacy.id}`, actorSessionId: 'sess-legacy', strict: true },
    )
    await service.setProjectWorkflows({ projectId: legacy.id, workflowIds: ['t-legacy-161'], defaultWorkflowId: 't-legacy-161' })

    // 创建者（关联）可以写环境。
    const env = await tool('alflow_set_project_env', tools).execute(
      { projectId: legacy.id, setupCommands: ['echo legacy-ok'] },
      exec('sess-legacy'),
    )
    expect(env).toMatchObject({ ok: true })

    // 无关联会话不能写模板 / 环境（project:<id> 作用域要求项目关联）。
    const deniedEnv = await tool('alflow_set_project_env', tools).execute(
      { projectId: legacy.id, setupCommands: ['echo stranger'] },
      exec('sess-stranger'),
    )
    expect(deniedEnv).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    const deniedImport = await tool('alflow_import_workflow', tools).execute(
      { workflow: { ...goodFlow, templateId: 't-stranger' }, projectId: legacy.id },
      exec('sess-stranger'),
    )
    expect(deniedImport).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })

    // #142 既有语义：任意已识别会话都可建票并成为 owner（双方都无 registry 归属）。
    const anySession = await tool('alflow_create_ticket', tools).execute(
      { projectId: legacy.id, title: '任意会话票', route, autoDispatch: false },
      exec('sess-stranger'),
    )
    expect(anySession).toMatchObject({ ok: true, ticket: { sessionId: 'sess-stranger' } })

    // 真实工作区项目（ws-a）：无 registry 时只认项目创建者 / 票 owner 关联，陌生人不能借建票进入。
    const deniedWorkspaceTicket = await tool('alflow_create_ticket', tools).execute(
      { projectId: projectA.id, title: '陌生人进工作区', route, autoDispatch: false },
      exec('sess-stranger'),
    )
    expect(deniedWorkspaceTicket).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
    const ownerTicket = await tool('alflow_create_ticket', tools).execute(
      { projectId: projectA.id, title: '创建者票', route, autoDispatch: false },
      exec('sess-a'),
    )
    expect(ownerTicket).toMatchObject({ ok: true, ticket: { sessionId: 'sess-a' } })
  })
})

describe('#161 S-1 alflow_delete_workflow 移出 OPEN_TO_ALL', () => {
  it('不在全开放集合；匿名 / 子代理来源被守卫拒绝，普通会话仍可调用（由 handler 按作用域鉴权）', () => {
    expect(OPEN_TO_ALL.has('alflow_delete_workflow')).toBe(false)
    expect(ALFLOW_TOOLS).toContain('alflow_delete_workflow')
    // 匿名调用（无会话身份）：销毁性工具不应放行。
    expect(tools.guardFn!({ name: 'alflow_delete_workflow' })).toBeTruthy()
    // 普通会话：守卫放行，交给 handler 的 callerWorkspaceContext + assertCallerInScope 做作用域校验。
    expect(tools.guardFn!({ name: 'alflow_delete_workflow', agent: { sessionId: 'sess-a' } })).toBeUndefined()
    // 未登记节点放行表的子代理来源：不放行。
    expect(tools.guardFn!({
      name: 'alflow_delete_workflow',
      agent: { sessionId: 'sess-a', session: { header: { origin: 'subagent', parentSession: 'root-session' } } },
    } as never)).toBeTruthy()
  })
})
