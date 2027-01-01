// #161 r2：代码审查 r1 阻断/重要项修复的回归测试。
// 覆盖：P0-1 validate 工具角色来源；P0-2 启动对齐不跨作用域；P0-3 跨工作区 get/edit/delete/import 授权；
//       P1-6 受保护节点语义改写；P1-7 同步入站 workspaceId 不可变 / 无归属拒绝；P2-9 导入审计；P2-10 迁移备份 fail-closed；
//       删除模板工具（引用保护 + 释放配额 + 审计）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStore, sanitizeStore } from '../src/store/json-store'
import { createSecretStore } from '../src/store/secrets'
import { WorkbenchService } from '../src/domain/service'
import { RoleRegistry } from '../src/roles/registry'
import { ALFLOW_TOOLS, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import { nodeAgentTools, NODE_AGENT_TOOLS, RELEASE_NODE_TOOLS } from '../src/host/tool-scope'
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

const rolesDir = fileURLToPath(new URL('../roles/', import.meta.url))
const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })
const tool = (name: (typeof ALFLOW_TOOLS)[number], tools: FakeTools) => {
  const t = tools.registered.get(name)
  if (!t) throw new Error(`tool not registered: ${name}`)
  return t
}

/** 正常开发流：入口 + 角色 + AI gate（有 reject 边）+ 用户验收 + 完成方式。 */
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

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let tools: FakeTools
let registry: RoleRegistry

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-r2-161-'))
  registry = RoleRegistry.loadBuiltinSync(rolesDir, join(root, 'roles', 'user.json'))
  store = createStore(root)
  service = new WorkbenchService(store)
  service.setRoles(registry)
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set())
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

describe('#161 P0-1 alflow_validate_workflow：角色从注册表读取', () => {
  it('正常模板（真实角色表）ok=true；不存在的角色报 role_unknown 且可定位；autoFix 清掉悬空边并返回 fixes', async () => {
    const ok = await tool('alflow_validate_workflow', tools).execute({ workflow: goodFlow }, exec('sess-1'))
    expect(ok.ok).toBe(true)
    expect(ok.errors).toEqual([])

    // 角色不在注册表（且角色表非空，不再因为读错 state.roles 把全部角色判非法）。
    const badRole = {
      ...goodFlow,
      steps: [{ ...goodFlow.steps[0]!, assigneeRole: 'ghost_role' }, ...goodFlow.steps.slice(1)],
    }
    const bad = await tool('alflow_validate_workflow', tools).execute({ workflow: badRole }, exec('sess-1'))
    expect(bad.ok).toBe(false)
    const roleError = bad.errors.find((e: { code: string; stepId?: string }) => e.code === 'role_unknown' && e.stepId === 'spec')
    expect(roleError).toBeTruthy()
    expect(roleError.severity).toBe('error')
    expect(String(roleError.message)).toContain('ghost_role')
    expect(String(roleError.suggestion)).toContain('product_manager')

    // 悬空边 + 自环 → autoFix 后 ok=true，并返回可读的 fixes。
    const broken = {
      ...goodFlow,
      edges: [
        ...goodFlow.edges,
        { from: 'dev', to: 'nowhere' },
        { from: 'dev', to: 'dev' },
      ],
    }
    const fixed = await tool('alflow_validate_workflow', tools).execute({ workflow: broken, autoFix: true }, exec('sess-1'))
    expect(fixed.ok).toBe(true)
    expect(fixed.workflow.edges.some((e: { to: string; from: string }) => e.to === 'nowhere')).toBe(false)
    expect(fixed.workflow.edges.some((e: { from: string; to: string }) => e.from === 'dev' && e.to === 'dev')).toBe(false)
    expect(fixed.fixes.length).toBeGreaterThanOrEqual(2)
    expect(fixed.workflow.steps.map((s: { id: string }) => s.id)).toEqual(['spec', 'dev', 'accept'])
  })
})

describe('#161 P0-3 跨工作区授权：projectId 只作消歧', () => {
  it('会话仅关联 ws-a：传 ws-b 的 projectId 读写模板全部拒绝且零写入；不传 projectId 也看不到 ws-b 模板', async () => {
    const pA = await service.createProject({ name: 'A', workspaceId: 'ws-a', creatorSessionId: 'sess-a' })
    const pB = await service.createProject({ name: 'B', workspaceId: 'ws-b', creatorSessionId: 'sess-b' })
    const wfB = await service.importWorkflow({ ...goodFlow, templateId: 't-b' }, { workspaceId: 'ws-b', actorSessionId: 'sess-b', strict: true })
    const before = JSON.stringify((await service.read()).state.workflows)

    const get = await tool('alflow_get_workflow', tools).execute({ workflowId: wfB.templateId, projectId: pB.id }, exec('sess-a'))
    expect(get).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    const edit = await tool('alflow_edit_workflow', tools).execute(
      { workflowId: wfB.templateId, projectId: pB.id, operations: [{ op: 'rename_workflow', name: '越权' }] },
      exec('sess-a'),
    )
    expect(edit).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    const del = await tool('alflow_delete_workflow', tools).execute({ workflowId: wfB.templateId, projectId: pB.id }, exec('sess-a'))
    expect(del).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    const imp = await tool('alflow_import_workflow', tools).execute(
      { workflow: { ...goodFlow, templateId: 't-evil' }, projectId: pB.id },
      exec('sess-a'),
    )
    expect(imp).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    expect(JSON.stringify((await service.read()).state.workflows)).toBe(before)

    // 不传 projectId：按会话真实工作区 ws-a 解析，看不到 / 读不到 ws-b 的模板。
    const list = await tool('alflow_get_workflow', tools).execute({}, exec('sess-a'))
    expect(list.ok).toBe(true)
    expect(list.workflows.map((w: { templateId: string }) => w.templateId)).not.toContain(wfB.templateId)
    const byId = await tool('alflow_get_workflow', tools).execute({ workflowId: wfB.templateId }, exec('sess-a'))
    expect(byId).toMatchObject({ ok: false, error: { code: 'workflow_other_workspace' } })
    // 本工作区模板可读写（不再 host_confirmation_required）。
    const wfA = await tool('alflow_import_workflow', tools).execute(
      { workflow: { ...goodFlow, templateId: 't-a' }, projectId: pA.id },
      exec('sess-a'),
    )
    expect(wfA).toMatchObject({ ok: true, workspaceId: 'ws-a' })
  })
})

describe('#161 AC-13 工具层直写表驱动：本工作区成功 + actorSessionId；跨工作区 / 项目拒绝且零写入', () => {
  it('set_project_env / set_env_template / bind_automation / set_project_workflows / set_env_secret', async () => {
    service.setSecretStore(createSecretStore(root))
    const pA = await service.createProject({ name: 'A', workspaceId: 'ws-a', creatorSessionId: 'sess-a' })
    const pB = await service.createProject({ name: 'B', workspaceId: 'ws-b', creatorSessionId: 'sess-b' })
    const beforeB = JSON.stringify((await service.read()).state.projects.find((p) => p.id === pB.id))
    const activityCountB = (await service.read()).state.activities.filter((a) => a.projectId === pB.id).length

    type Call = { name: string; args: Record<string, unknown>; code: string }
    const calls: Call[] = [
      { name: 'alflow_set_project_env', args: { setupCommands: ['echo hi'] }, code: 'workflow_caller_project_mismatch' },
      { name: 'alflow_set_env_template', args: { template: { portPool: { from: 8800, count: 2 } } }, code: 'workflow_caller_project_mismatch' },
      { name: 'alflow_bind_automation', args: { scheduleId: 'sch-1', title: '班车' }, code: 'automation_caller_project_mismatch' },
      { name: 'alflow_set_project_workflows', args: { workflowIds: [] }, code: 'workflow_caller_project_mismatch' },
      { name: 'alflow_set_env_secret', args: { key: 'TOKEN', value: 'fake-tool-value-161' }, code: 'secret_caller_project_mismatch' },
    ]
    // 跨工作区：sess-a 对 ws-b 的项目一律拒绝，项目与活动零变化（不再 host_confirmation_required）。
    for (const call of calls) {
      const r = await tool(call.name as (typeof ALFLOW_TOOLS)[number], tools).execute(
        { ...call.args, projectId: pB.id },
        exec('sess-a'),
      )
      expect(r, call.name).toMatchObject({ ok: false })
      expect(r.error.code, call.name).toBe(call.code)
      expect(JSON.stringify(r)).not.toContain('fake-tool-value-161')
    }
    const afterDenied = (await service.read()).state
    expect(JSON.stringify(afterDenied.projects.find((p) => p.id === pB.id))).toBe(beforeB)
    expect(afterDenied.activities.filter((a) => a.projectId === pB.id)).toHaveLength(activityCountB)

    // 本工作区：sess-a 对 ws-a 的项目直接执行成功，活动带 actorSessionId（敏感值不回显）。
    for (const call of calls) {
      const r = await tool(call.name as (typeof ALFLOW_TOOLS)[number], tools).execute(
        { ...call.args, projectId: pA.id },
        exec('sess-a'),
      )
      expect(r, call.name).toMatchObject({ ok: true })
      expect(JSON.stringify(r)).not.toContain('fake-tool-value-161')
    }
    const state = (await service.read()).state
    const audit = state.activities.filter((a) => a.projectId === pA.id && a.actorSessionId === 'sess-a')
    expect(audit.some((a) => a.text.includes('更新项目配置'))).toBe(true)
    expect(audit.some((a) => a.type === 'env' && a.text.includes('测试环境模板'))).toBe(true)
    expect(audit.some((a) => a.text.includes('自动化绑定：sch-1'))).toBe(true)
    expect(audit.some((a) => a.type === 'secret' && a.text.includes('TOKEN'))).toBe(true)
    expect(audit.some((a) => a.text.includes('项目流程登记'))).toBe(true)
    expect(JSON.stringify(state)).not.toContain('fake-tool-value-161')
  })
})

describe('#161 P0-2 启动对齐不再跨作用域补默认', () => {
  it('ws-a 有模板、ws-b 零模板：alignAllProjects 不给 ws-b 项目写 default，保持待初始化且不报错', async () => {
    const pA = await service.createProject({ name: 'A', workspaceId: 'ws-a' })
    const pB = await service.createProject({ name: 'B', workspaceId: 'ws-b' })
    const wf = await service.importWorkflow(goodFlow, { workspaceId: 'ws-a', strict: true })
    await service.setProjectWorkflows({ projectId: pA.id, workflowIds: [wf.templateId], defaultWorkflowId: wf.templateId })

    const result = await service.alignAllProjects()
    const state = (await service.read()).state
    const projectB = state.projects.find((p) => p.id === pB.id)!
    expect(projectB.defaultWorkflowId).toBeUndefined()
    expect(projectB.workflowIds).toBeUndefined()
    expect(state.workflows.every((w) => w.workspaceId === 'ws-a')).toBe(true)
    expect(result.find((r) => r.projectId === pB.id)?.error).toBeUndefined()
    // ws-a 项目保持自己的默认。
    expect(state.projects.find((p) => p.id === pA.id)!.defaultWorkflowId).toBe(wf.templateId)
  })
})

describe('#161 P1-6 受保护节点语义改写', () => {
  it('票停在用户验收节点时：去掉 approvalBy / approvalKind 被 409 protected_node_in_use 拒绝且零写入；改标题仍允许', async () => {
    const p = await service.createProject({ name: 'P', workspaceId: 'ws-prot', creatorSessionId: 'sess-p' })
    const wf = await service.importWorkflow({ ...goodFlow, templateId: 't-prot' }, { workspaceId: 'ws-prot', strict: true })
    await service.setProjectWorkflows({ projectId: p.id, workflowIds: [wf.templateId], defaultWorkflowId: wf.templateId })
    const t = await service.createTicket({ projectId: p.id, title: '验收中', creatorSessionId: 'sess-p' })
    // 直接置到用户验收节点（跳过预览 / 功能测试门禁；这里只验证模板编辑保护）。
    await store.update((state) => {
      state.tickets.find((x) => x.id === t.id)!.status = 'accept'
    })
    expect((await service.read()).state.tickets[0]!.status).toBe('accept')

    const before = JSON.stringify((await service.read()).state.workflows)
    await expect(service.editWorkflow(wf.templateId, [
      { op: 'update_step', step_id: 'accept', fields: { approvalBy: undefined } },
    ], { workspaceId: 'ws-prot', strict: true })).rejects.toMatchObject({ code: 'protected_node_in_use', status: 409 })
    expect(JSON.stringify((await service.read()).state.workflows)).toBe(before)
    // 覆盖导入同样不能去掉验收语义。
    await expect(service.importWorkflow({
      ...goodFlow,
      templateId: wf.templateId,
      steps: goodFlow.steps.map((s) => (s.id === 'accept' ? { id: 'accept', title: '验收', assigneeRole: 'tester' } : s)),
    }, { workspaceId: 'ws-prot', overwrite: true, strict: true })).rejects.toMatchObject({ code: 'protected_node_in_use' })

    // 只改标题 / 角色等展示与分工字段不受影响。
    const ok = await service.editWorkflow(wf.templateId, [
      { op: 'rename_step', step_id: 'accept', name: '用户验收' },
    ], { workspaceId: 'ws-prot', strict: true })
    expect(ok.workflow.steps.find((s) => s.id === 'accept')!.name).toBe('用户验收')
    expect((await service.read()).state.tickets[0]!.status).toBe('accept')
  })
})

describe('#161 P2-9 / P2-10 / 删除模板', () => {
  it('新建模板导入写审计活动（作用域内项目活动带 actorSessionId）；全新工作区无项目时写工作区级审计活动', async () => {
    const p = await service.createProject({ name: 'P', workspaceId: 'ws-audit', creatorSessionId: 'sess-a' })
    const r = await service.importWorkflow({ ...goodFlow, templateId: 't-audit' }, {
      workspaceId: 'ws-audit', actorSessionId: 'sess-a', strict: true,
    })
    expect(r.workspaceId).toBe('ws-audit')
    const audit = (await service.read()).state.activities.find((a) => (
      a.type === 'workflow' && a.projectId === p.id && a.text.includes('流程模板导入：')
    ))
    expect(audit?.actorSessionId).toBe('sess-a')
    expect(audit?.text).toContain('t-audit')
    expect(audit?.text).toContain('ws-audit')

    // 作用域内还没有项目：写一条工作区级审计活动（带 workspaceId），不因没有 projectId 被丢。
    // 工作区会话由 DSH workspace registry 解析（这里注入 resolver 模拟）。
    service.setSessionWorkspaceResolver((sessionId) => (sessionId === 'sess-empty' ? 'ws-empty' : undefined))
    await service.importWorkflow({ ...goodFlow, templateId: 't-audit-log' }, {
      workspaceId: 'ws-empty', actorSessionId: 'sess-empty', strict: true,
    })
    const wsAudit = (await service.read()).state.activities.find((a) => (
      a.type === 'workflow' && a.workspaceId === 'ws-empty' && a.text.includes('t-audit-log')
    ))
    expect(wsAudit).toBeTruthy()
    expect(wsAudit?.actorSessionId).toBe('sess-empty')
    // 审计落盘后可查（sanitizeStore 保留 workspaceId 活动）。
    const sanitized = sanitizeStore(JSON.parse(JSON.stringify((await service.read()).state)))
    expect(sanitized.activities.some((a) => a.workspaceId === 'ws-empty' && a.type === 'workflow')).toBe(true)
  })

  it('删除模板工具：被引用 409 workflow_in_use 含项目引用与指引；无引用删除并留审计；跨工作区拒绝', async () => {
    const p = await service.createProject({ name: 'P', workspaceId: 'ws-del', creatorSessionId: 'sess-del' })
    const inUse = await service.importWorkflow({ ...goodFlow, templateId: 't-del' }, { workspaceId: 'ws-del', strict: true })
    await service.setProjectWorkflows({ projectId: p.id, workflowIds: [inUse.templateId], defaultWorkflowId: inUse.templateId })
    const free = await service.importWorkflow({ ...goodFlow, templateId: 't-del-free' }, { workspaceId: 'ws-del', strict: true })

    const refused = await tool('alflow_delete_workflow', tools).execute({ workflowId: inUse.templateId, projectId: p.id }, exec('sess-del'))
    expect(refused).toMatchObject({ ok: false, error: { code: 'workflow_in_use' } })
    expect(String(refused.error.message)).toContain('项目引用')
    expect(String(refused.error.message)).toContain('迁移')

    const cross = await tool('alflow_delete_workflow', tools).execute({ workflowId: free.templateId, projectId: p.id }, exec('sess-other'))
    expect(cross).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    expect((await service.read()).state.workflows.some((w) => w.templateId === free.templateId)).toBe(true)

    const deleted = await tool('alflow_delete_workflow', tools).execute({ workflowId: free.templateId, projectId: p.id }, exec('sess-del'))
    expect(deleted).toMatchObject({ ok: true, templateId: free.templateId, deleted: true })
    const state = (await service.read()).state
    expect(state.workflows.some((w) => w.templateId === free.templateId)).toBe(false)
    const audit = state.activities.find((a) => a.type === 'workflow' && a.projectId === p.id && a.text.includes(`删除流程模板`))
    expect(audit?.actorSessionId).toBe('sess-del')
  })

  it('迁移前备份失败 → fail-closed（workflow_migration_backup_failed），模板 / 引用 / 版本标记一律不写', async () => {
    const p = await service.createProject({ name: '迁移项目' })
    await store.update((state) => {
      state.workflows = [{ ...goodFlow, templateId: 'legacy-x', workspaceId: undefined } as WorkflowDef]
      state.projects.find((item) => item.id === p.id)!.defaultWorkflowId = 'legacy-x'
    })
    const before = JSON.stringify((await service.read()).state.workflows)
    vi.spyOn(store, 'backup').mockRejectedValueOnce(new Error('disk full'))
    await expect(service.migrateWorkflowWorkspaces()).rejects.toMatchObject({
      code: 'workflow_migration_backup_failed', status: 503,
    })
    const after = (await service.read()).state
    expect(JSON.stringify(after.workflows)).toBe(before)
    expect(after.settings?.workflowWorkspaceMigrationVersion).toBeUndefined()
    expect(after.projects.find((item) => item.id === p.id)!.defaultWorkflowId).toBe('legacy-x')
  })
})

describe('#161 P1-5 发版语义按 kind / 节点字段（不再固定 templateId）', () => {
  it('新 kind:release 模板（任意 id）发版节点授予 RELEASE_NODE_TOOLS；非 kind:release 模板不授予', async () => {
    const custom: WorkflowDef = {
      templateId: 'ship-my-way',
      name: '我的发版流程',
      version: '1',
      kind: 'release',
      steps: [
        { id: 'build', title: '构建', isStart: true, assigneeRole: 'developer' },
        { id: 'go-live', title: '上线', evidence: 'deploy', deploymentScope: 'production', assigneeRole: 'ops' },
        { id: 'verify', title: '线上验证', gate: true, assigneeRole: 'tester' },
      ],
      edges: [
        { from: 'build', to: 'go-live' },
        { from: 'go-live', to: 'verify' },
        { from: 'verify', to: 'done' },
        { from: 'verify', to: 'go-live', kind: 'reject' },
      ],
      completionModes: [{ id: 'published', name: '已发布', requiresVersion: true }],
    }
    const p = await service.createProject({ name: '发版项目', workspaceId: 'ws-rel', creatorSessionId: 'sess-rel' })
    await service.importWorkflow(custom, { workspaceId: 'ws-rel', strict: true })
    await service.setProjectWorkflows({ projectId: p.id, workflowIds: ['ship-my-way'], defaultWorkflowId: 'ship-my-way' })
    const t = await service.createTicket({ projectId: p.id, title: '发版票', releaseVersion: '1.0.0', creatorSessionId: 'sess-rel', autoDispatch: false })
    expect(t.releaseTicket).toBe(true)
    const { state } = await service.read()
    const ticket = state.tickets.find((x) => x.id === t.id)!
    const goLiveTools = nodeAgentTools(ticket, 'go-live', state.workflows)
    for (const name of ['alflow_record_deploy', 'alflow_record_merge']) expect(goLiveTools).toContain(name)
    expect(goLiveTools).toEqual(expect.arrayContaining([...RELEASE_NODE_TOOLS]))
    // 普通流程（无 kind:release）即使有 evidence:deploy 的同名节点也不授予发版工具（按模板 kind 判定，不看 templateId 字符串）。
    await service.importWorkflow({ ...custom, templateId: 'plain-flow', kind: undefined }, { workspaceId: 'ws-rel' })
    const p2 = await service.createProject({ name: '普通项目', workspaceId: 'ws-rel', creatorSessionId: 'sess-rel' })
    await service.setProjectWorkflows({ projectId: p2.id, workflowIds: ['plain-flow'], defaultWorkflowId: 'plain-flow' })
    const plainTicket = await service.createTicket({ projectId: p2.id, title: '普通票', creatorSessionId: 'sess-rel', autoDispatch: false })
    const state2 = (await service.read()).state
    const plainTools = nodeAgentTools(state2.tickets.find((x) => x.id === plainTicket.id)!, 'go-live', state2.workflows)
    expect(plainTools).toEqual([...NODE_AGENT_TOOLS])
    expect(plainTools).not.toContain('alflow_record_deploy')
  })
})

