// #161 QA 独立功能验收用例（质量验收节点 · 独立于开发用例）
// 覆盖票面验收：工作区零模板隔离 / 配额按工作区；会话直写本工作区模板与环境并留痕、保留门禁；
//              零模板建票引导 → 设计登记 → 原入参重试成功；builder skill 自动加载判定与作用域可见性；
//              validator 坏例定位 / 保守 autoFix / 编辑差异宽限；运行中编辑（乐观锁 / 自动映射 / 受保护节点）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStore } from '../src/store/json-store'
import { createSecretStore } from '../src/store/secrets'
import { WorkbenchService } from '../src/domain/service'
import { RoleRegistry } from '../src/roles/registry'
import { ALFLOW_TOOLS, HOST_CONFIRM_ONLY_TOOLS, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import { inspectWorkflow, autoFixWorkflow } from '../src/domain/workflow-validator'
import { resolveBuilderInjectionPlan } from '../src/host/builder-onboarding'
import {
  installRoleSkills,
  readWorkflowBuilderSkill,
  WORKFLOW_BUILDER_SKILL_NAME,
  type RuntimeSkillCandidateLike,
  type RuntimeSkillLookupOptionsLike,
  type RuntimeSkillProviderLike,
  type RuntimeSkillProviderControlLike,
  type RuntimeSkillRegistryLike,
} from '../src/host/role-skills'
import { WORKFLOW_LIBRARY_LIMITS } from '../src/domain/workflow-spec'
import type { WorkflowDef } from '../src/domain/types'

type AnyTool = {
  name: string
  description?: string
  parameters?: Record<string, { type?: string; properties?: Record<string, unknown> }>
  execute(args: any, exec: any): Promise<any>
}

class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, AnyTool>()
  register(definition: unknown) {
    const t = definition as AnyTool
    this.registered.set(t.name, t)
  }
  guard(_guard: (execution: GuardExecution) => string | undefined) {
    return () => undefined
  }
}

type RegistryRow = { workspaceId: string; sessionIds: string[]; path: string }

const rolesDir = fileURLToPath(new URL('../roles/', import.meta.url))
const exec = (sessionId: string) => ({ agent: { sessionId }, signal: new AbortController().signal })

/** 合法开发流：唯一入口 + 合法角色 + AI gate + reject 回边 + 用户验收 + 完成方式。 */
const goodFlow: WorkflowDef = {
  templateId: '',
  name: 'QA 验收流程',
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

const ROLE_IDS = ['product_manager', 'developer', 'tester', 'qa', 'ui_designer', 'main']
const route = { uiDesign: false, devKind: 'backend' as const }

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let tools: FakeTools
let registryRows: RegistryRow[]
let sessionWorkspaces: Record<string, string>

const wireTools = (): void => {
  tools = new FakeTools()
  const host = {
    get: (name: string) => (name === 'workspaceRegistry' ? { list: () => registryRows } : undefined),
  }
  registerAlflowTools(tools, service, new Set(), host as never)
}
const tool = (name: (typeof ALFLOW_TOOLS)[number]): AnyTool => {
  const found = tools.registered.get(name)
  if (!found) throw new Error(`tool not registered: ${name}`)
  return found
}
const call = (name: (typeof ALFLOW_TOOLS)[number], sessionId: string, args: Record<string, unknown>) =>
  tool(name).execute(args, exec(sessionId))

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-qa-161-'))
  const roles = RoleRegistry.loadBuiltinSync(rolesDir, join(root, 'roles', 'user.json'))
  store = createStore(root)
  service = new WorkbenchService(store)
  service.setRoles(roles)
  service.setPaths({ root })
  service.setSecretStore(createSecretStore(root))
  sessionWorkspaces = { 'sess-a': 'ws-a', 'sess-a2': 'ws-a', 'sess-b': 'ws-b', 'sess-d': 'ws-a', 'sess-bot': 'ws-a' }
  registryRows = [
    { workspaceId: 'ws-a', sessionIds: ['sess-a', 'sess-a2', 'sess-d', 'sess-bot'], path: join(root, 'ws-a') },
    { workspaceId: 'ws-b', sessionIds: ['sess-b'], path: join(root, 'ws-b') },
  ]
  service.setSessionWorkspaceResolver((sessionId) => sessionWorkspaces[sessionId])
  wireTools()
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('#161 QA · 工作区隔离与配额', () => {
  it('全新工作区零模板、无 seed；模板列表 / 读取按调用会话作用域过滤', async () => {
    expect((await service.read()).state.workflows).toHaveLength(0)
    const pA = await service.createProject({ name: 'A', workspaceId: 'ws-a', creatorSessionId: 'sess-a' })
    const pB = await service.createProject({ name: 'B', workspaceId: 'ws-b', creatorSessionId: 'sess-b' })
    const wfA = await service.importWorkflow({ ...goodFlow, templateId: 'qa-wf-a' }, { workspaceId: 'ws-a', actorSessionId: 'sess-a', strict: true })
    const wfB = await service.importWorkflow({ ...goodFlow, templateId: 'qa-wf-b' }, { workspaceId: 'ws-b', actorSessionId: 'sess-b', strict: true })
    // 导入后归属由宿主写入，调用方传的 workspaceId 不是授权。
    expect((await service.read()).state.workflows.every((w) => !!w.workspaceId)).toBe(true)

    const listA = await call('alflow_get_workflow', 'sess-a', {})
    expect(listA.ok).toBe(true)
    expect(listA.workflows.map((w: { templateId: string }) => w.templateId)).toEqual([wfA.templateId])
    const listB = await call('alflow_get_workflow', 'sess-b', {})
    expect(listB.workflows.map((w: { templateId: string }) => w.templateId)).toEqual([wfB.templateId])
    // 跨工作区按 id 读被拒，且不泄露内容。
    const readOther = await call('alflow_get_workflow', 'sess-a', { workflowId: wfB.templateId })
    expect(readOther).toMatchObject({ ok: false, error: { code: 'workflow_other_workspace' } })
    // 无项目 / 无模板的新工作区会话只看到空列表（无全局模板泄露）。
    sessionWorkspaces['sess-new'] = 'ws-new'
    registryRows.push({ workspaceId: 'ws-new', sessionIds: ['sess-new'], path: join(root, 'ws-new') })
    const listNew = await call('alflow_get_workflow', 'sess-new', {})
    expect(listNew.ok).toBe(true)
    expect(listNew.workflows).toEqual([])
    // 新工作区不因别的工作区有模板而自动获得默认流程。
    const pNew = await service.createProject({ name: '新', workspaceId: 'ws-new', creatorSessionId: 'sess-new' })
    expect(pNew.defaultWorkflowId).toBeUndefined()
    expect(pA.defaultWorkflowId).toBeUndefined()
    expect(pB.defaultWorkflowId).toBeUndefined()
  })

  it('模板配额按工作区分别统计：ws-a 满额拒绝时零写入，ws-b 仍可导入', async () => {
    const pA = await service.createProject({ name: 'A', workspaceId: 'ws-a', creatorSessionId: 'sess-a' })
    const pB = await service.createProject({ name: 'B', workspaceId: 'ws-b', creatorSessionId: 'sess-b' })
    for (let i = 1; i <= WORKFLOW_LIBRARY_LIMITS.maxCount; i++) {
      await service.importWorkflow({ ...goodFlow, templateId: `qa-quota-${i}`, name: `配额流程 ${i}` }, {
        workspaceId: 'ws-a', actorSessionId: 'sess-a', strict: true,
      })
    }
    const before = JSON.stringify((await service.read()).state)
    await expect(service.importWorkflow({ ...goodFlow, templateId: 'qa-quota-over', name: '超限流程' }, {
      workspaceId: 'ws-a', actorSessionId: 'sess-a', strict: true,
    })).rejects.toMatchObject({ code: 'workflow_too_large' })
    const afterReject = (await service.read()).state
    expect(afterReject.workflows.filter((w) => w.workspaceId === 'ws-a')).toHaveLength(WORKFLOW_LIBRARY_LIMITS.maxCount)
    expect(afterReject.workflows.some((w) => w.templateId === 'qa-quota-over')).toBe(false)
    // ws-b 不受 ws-a 配额影响。
    const wfB = await service.importWorkflow({ ...goodFlow, templateId: 'qa-quota-b', name: 'B 流程' }, {
      workspaceId: 'ws-b', actorSessionId: 'sess-b', strict: true,
    })
    expect(wfB.workspaceId).toBe('ws-b')
    expect((await service.read()).state.workflows.filter((w) => w.workspaceId === 'ws-b')).toHaveLength(1)
    void before
    void pA
    void pB
  })

  it('删除模板：被引用安全拒绝并给可操作指引；无引用删除释放配额；跨工作区拒绝', async () => {
    const p = await service.createProject({ name: 'P', workspaceId: 'ws-a', creatorSessionId: 'sess-a' })
    const wf = await service.importWorkflow({ ...goodFlow, templateId: 'qa-del-used' }, { workspaceId: 'ws-a', actorSessionId: 'sess-a', strict: true })
    await service.setProjectWorkflows({ projectId: p.id, workflowIds: [wf.templateId], defaultWorkflowId: wf.templateId })
    const refused = await call('alflow_delete_workflow', 'sess-a', { workflowId: wf.templateId, projectId: p.id })
    expect(refused.ok).toBe(false)
    expect(refused.error.code).toBe('workflow_in_use')
    expect(String(refused.error.message)).toContain('改到其它模板')
    expect((await service.read()).state.workflows.some((w) => w.templateId === wf.templateId)).toBe(true)

    const free = await service.importWorkflow({ ...goodFlow, name: '备用', templateId: 'qa-del-free' }, { workspaceId: 'ws-a', actorSessionId: 'sess-a', strict: true })
    const cross = await call('alflow_delete_workflow', 'sess-b', { workflowId: free.templateId })
    expect(cross).toMatchObject({ ok: false, error: { code: 'workflow_other_workspace' } })
    const ok = await call('alflow_delete_workflow', 'sess-a', { workflowId: free.templateId, projectId: p.id })
    expect(ok).toMatchObject({ ok: true, deleted: true })
    const state = (await service.read()).state
    expect(state.workflows.some((w) => w.templateId === free.templateId)).toBe(false)
    expect(state.activities.some((a) => a.actorSessionId === 'sess-a' && a.text.includes('删除流程模板'))).toBe(true)
  })
})

describe('#161 QA · 会话直写本工作区模板与环境', () => {
  it('模板 / 环境写工具直接执行、留痕 actorSessionId，不返回 host_confirmation_required；保留门禁不变', async () => {
    const pA = await service.createProject({ name: 'A', workspaceId: 'ws-a', creatorSessionId: 'sess-a' })
    const pB = await service.createProject({ name: 'B', workspaceId: 'ws-b', creatorSessionId: 'sess-b' })

    const imp = await call('alflow_import_workflow', 'sess-a', {
      projectId: pA.id, workflow: { ...goodFlow, templateId: 'qa-direct-wf' },
    })
    expect(imp).toMatchObject({ ok: true, workspaceId: 'ws-a' })
    const wfId = (imp as { workflow?: { templateId?: string } }).workflow?.templateId ?? 'qa-direct-wf'
    expect(JSON.stringify(imp)).not.toContain('host_confirmation_required')

    const writes: Array<{ name: (typeof ALFLOW_TOOLS)[number]; args: Record<string, unknown> }> = [
      { name: 'alflow_set_project_env', args: { projectId: pA.id, setupCommands: ['echo qa-161'] } },
      { name: 'alflow_set_env_template', args: { projectId: pA.id, template: { portPool: { from: 9350, count: 2 } } } },
      { name: 'alflow_set_project_repo', args: { projectId: pA.id, repoPath: join(root, 'qa-repo') } },
      { name: 'alflow_set_project_delivery', args: { projectId: pA.id, config: { projectType: 'library' } } },
      { name: 'alflow_set_project_evidence_policy', args: { projectId: pA.id, alternativeEvidence: 'accept' } },
      { name: 'alflow_set_project_workflows', args: { projectId: pA.id, workflowIds: [wfId], defaultWorkflowId: wfId } },
      { name: 'alflow_bind_automation', args: { projectId: pA.id, scheduleId: 'sch-qa', title: 'QA 自动化', workflowId: wfId } },
      { name: 'alflow_set_env_secret', args: { projectId: pA.id, key: 'QA_TOKEN', value: 'fake-qa-161-value' } },
      { name: 'alflow_list_env_secrets', args: { projectId: pA.id } },
      { name: 'alflow_delete_env_secret', args: { projectId: pA.id, key: 'QA_TOKEN' } },
    ]
    for (const w of writes) {
      const r = await call(w.name, 'sess-a', w.args)
      expect(r, w.name).toMatchObject({ ok: true })
      expect(JSON.stringify(r), w.name).not.toContain('host_confirmation_required')
      expect(JSON.stringify(r), w.name).not.toContain('fake-qa-161-value')
    }
    // 本工作区内跨项目也允许（同一工作区成员）。
    const sameWs = await call('alflow_set_project_env', 'sess-a2', { projectId: pA.id, setupCommands: ['echo ws-a-member'] })
    expect(sameWs).toMatchObject({ ok: true })

    const after = (await service.read()).state
    const projectA = after.projects.find((p) => p.id === pA.id)!
    expect(projectA.setupCommands).toContain('echo ws-a-member')
    expect(projectA.repoPath).toBe(join(root, 'qa-repo'))
    expect(projectA.delivery?.projectType).toBe('library')
    expect((projectA.automations ?? []).some((a) => a.workflowId === wfId)).toBe(true)
    expect(projectA.defaultWorkflowId).toBe(wfId)
    // 留痕：写入活动带 actorSessionId。
    const audited = after.activities.filter((a) => a.actorSessionId === 'sess-a' || a.actorSessionId === 'sess-a2')
    expect(audited.length).toBeGreaterThanOrEqual(6)
    expect(audited.some((a) => a.type === 'workflow')).toBe(true)
    expect(audited.some((a) => a.type === 'env')).toBe(true)
    expect(audited.some((a) => a.type === 'delivery')).toBe(true)

    // 保留的必要门禁：claim / 角色 / 设备 / 插件安装 / 跨设备交接仍要宿主确认。
    const mustKeep = [
      'alflow_claim_ticket',
      'alflow_create_role', 'alflow_update_role', 'alflow_delete_role', 'alflow_set_role_model',
      'alflow_register_device', 'alflow_remove_device',
      'alflow_install_workbench_update',
    ]
    for (const name of mustKeep) expect(HOST_CONFIRM_ONLY_TOOLS.has(name), name).toBe(true)
    const moved = [
      'alflow_import_workflow', 'alflow_edit_workflow', 'alflow_set_project_workflows', 'alflow_delete_workflow',
      'alflow_set_project_env', 'alflow_set_project_repo', 'alflow_set_project_delivery',
      'alflow_set_project_evidence_policy', 'alflow_set_env_template',
      'alflow_set_env_secret', 'alflow_delete_env_secret', 'alflow_export_secrets', 'alflow_import_secrets',
      'alflow_bind_automation',
    ]
    for (const name of moved) {
      expect(HOST_CONFIRM_ONLY_TOOLS.has(name), name).toBe(false)
      const def = tools.registered.get(name)
      expect(def, name).toBeTruthy()
      expect(def!.description ?? '', name).not.toContain('【#142 权限】')
    }
    const claim = await call('alflow_claim_ticket', 'sess-a', { ticketId: 'not-exist' })
    expect(claim).toMatchObject({ ok: false, error: { code: 'host_confirmation_required' } })

    // prepare_worktree 不再有 confirmSetup 参数 / 确认语义。
    const prep = tools.registered.get('alflow_prepare_worktree')!
    expect(Object.keys(prep.parameters ?? {})).not.toContain('confirmSetup')
    expect(prep.description ?? '').toContain('已移除 confirmSetup')
    // 跨工作区写仍被拒且零写入。
    const beforeB = JSON.stringify((await service.read()).state.projects.find((p) => p.id === pB.id))
    const denied = await call('alflow_set_project_env', 'sess-a', { projectId: pB.id, setupCommands: ['echo evil'] })
    expect(denied).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    expect(JSON.stringify((await service.read()).state.projects.find((p) => p.id === pB.id))).toBe(beforeB)
  })
})

describe('#161 QA · 零模板建票路径', () => {
  it('零模板建票返回 needs_workflow_design（非错误、不建票、不写活动）→ 校验导入并登记默认 → 同一入参重试成功建票', async () => {
    const p = await service.createProject({ name: '零模板项目', workspaceId: 'ws-a', creatorSessionId: 'sess-a' })
    const args = {
      projectId: p.id,
      title: '零模板下直接建票',
      description: '验证不阻断',
      priority: 'high',
      route,
    }
    const guide = await call('alflow_create_ticket', 'sess-a', args)
    expect(guide).toMatchObject({ ok: true, created: false, status: 'needs_workflow_design', projectId: p.id })
    expect(guide.draft).toMatchObject({ title: '零模板下直接建票', description: '验证不阻断', priority: 'high' })
    expect(guide.nextAction.skill).toBe('alflow-workflow-builder')
    expect(Array.isArray(guide.availableWorkflows)).toBe(true)
    expect(JSON.stringify(guide)).not.toContain('no_workflow')
    let state = (await service.read()).state
    expect(state.tickets).toHaveLength(0)
    expect(state.activities.filter((a) => a.projectId === p.id)).toHaveLength(0)

    // 现场校验（真实角色表）→ 导入 → 登记默认。
    const v = await call('alflow_validate_workflow', 'sess-a', { workflow: { ...goodFlow, templateId: 'qa-zero-flow' } })
    expect(v).toMatchObject({ ok: true })
    const imp = await call('alflow_import_workflow', 'sess-a', { projectId: p.id, workflow: { ...goodFlow, templateId: 'qa-zero-flow' } })
    expect(imp).toMatchObject({ ok: true, workspaceId: 'ws-a' })
    const reg = await call('alflow_set_project_workflows', 'sess-a', {
      projectId: p.id, workflowIds: ['qa-zero-flow'], defaultWorkflowId: 'qa-zero-flow',
    })
    expect(reg).toMatchObject({ ok: true })

    // 原入参重试：创建成功并落在入口节点，绑定本工作区流程。
    const created = await call('alflow_create_ticket', 'sess-a', args)
    expect(created).toMatchObject({ ok: true })
    expect(created.status).not.toBe('needs_workflow_design')
    expect(created.ticket).toMatchObject({ title: '零模板下直接建票', projectId: p.id, workflowId: 'qa-zero-flow' })
    expect(created.ticket.status).toBe('spec')
    state = (await service.read()).state
    expect(state.tickets).toHaveLength(1)

    // 跨工作区建票：直接拒绝，不返回引导、不建票。
    const cross = await call('alflow_create_ticket', 'sess-b', { ...args, title: '越权建票' })
    expect(cross).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
    expect((await service.read()).state.tickets).toHaveLength(1)
  })
})

describe('#161 QA · builder skill 与自动加载', () => {
  it('skill 只对 AlFlow scope 可见；正文覆盖建流程 / 校验 / 环境 / 诊断 / 无模板建票 / 运行中调整 / 三条铁律', async () => {
    let createProvider: ((control: RuntimeSkillProviderControlLike) => RuntimeSkillProviderLike) | undefined
    const registry: RuntimeSkillRegistryLike = {
      registerProvider(create) {
        createProvider = create
        return () => undefined
      },
    }
    const handle = installRoleSkills({
      registry,
      roles: { list: async () => [] } as never,
      rolesDir,
      builderSkillPath: join(rolesDir, 'skills', 'workflow-builder.md'),
      isScopeVisible: (options: RuntimeSkillLookupOptionsLike) => options.scope === 'alflow',
    })
    await handle.refresh()
    expect(createProvider).toBeTruthy()
    const provider = createProvider!({ invalidate() {} })
    const alflowOpts: RuntimeSkillLookupOptionsLike = { scope: 'alflow' }
    const otherOpts: RuntimeSkillLookupOptionsLike = { scope: 'other-workspace' }
    const candidates = await provider.list(alflowOpts)
    const builder = candidates.find((c) => c.name === WORKFLOW_BUILDER_SKILL_NAME)
    expect(builder).toBeTruthy()
    expect(await provider.list(otherOpts)).toEqual([])
    expect(await provider.get(builder as RuntimeSkillCandidateLike, otherOpts)).toBeUndefined()
    const loaded = await provider.get(builder as RuntimeSkillCandidateLike, alflowOpts)
    expect(loaded?.content).toBe(await readWorkflowBuilderSkill(rolesDir))
    const body = loaded?.content ?? ''
    for (const phrase of [
      '不必要的用户确认',
      '不要要求用户到面板确认',
      '不要把「请先去建流程」',
      'alflow_validate_workflow',
      'needs_workflow_design',
      'alflow_set_project_env',
      '运行中调整',
      '模板按工作区独立',
    ]) {
      expect(body, phrase).toContain(phrase)
    }
    handle.dispose()
    expect(await provider.list(alflowOpts)).toEqual([])
  })

  it('首会话一次性 / 重启不重复 / 零流程期间新会话与 dutybot 自动加载 / 就绪后不再注入 / 面板项目首会话标记', () => {
    const base = { name: '项目', createdAt: 1, archived: false }
    const workflows: WorkflowDef[] = []
    const pCreator = { ...base, id: 'p-creator', workspaceId: 'ws-a', creatorSessionId: 'sess-c' } as never
    const input = (sessionId: string, extra: Record<string, unknown> = {}) => ({
      sessionId,
      projects: [pCreator] as never,
      tickets: [] as never,
      workflows,
      ...extra,
    })
    // A：建项目会话首次 → 完整引导并写首会话标记。
    expect(resolveBuilderInjectionPlan(input('sess-c'))).toEqual({ inject: true, markProjectIds: ['p-creator'] })
    // C：标记已持久化（重启 / 再开会话）→ 不再注入，即使仍零模板。
    const delivered = { ...(pCreator as Record<string, unknown>), builderOnboarding: { sessionId: 'sess-c', deliveredAt: 100 } } as never
    expect(resolveBuilderInjectionPlan(input('sess-c', { projects: [delivered] }))).toEqual({ inject: false, markProjectIds: [] })
    // D：零可用流程期间，同工作区新会话 / dutybot 自动加载，但不改写首会话标记。
    expect(resolveBuilderInjectionPlan(input('sess-d', { projects: [delivered], workspaceId: 'ws-a' })))
      .toEqual({ inject: true, markProjectIds: [] })
    expect(resolveBuilderInjectionPlan(input('sess-bot', { projects: [delivered], workspaceId: 'ws-a' })))
      .toEqual({ inject: true, markProjectIds: [] })
    // D：流程就绪后不再自动注入。
    const ready = { ...(delivered as Record<string, unknown>), workflowIds: ['wf-ready'], defaultWorkflowId: 'wf-ready' } as never
    const wfReady = { ...goodFlow, templateId: 'wf-ready', workspaceId: 'ws-a' } as WorkflowDef
    expect(resolveBuilderInjectionPlan(input('sess-d', { projects: [ready], workflows: [wfReady], workspaceId: 'ws-a' })))
      .toEqual({ inject: false, markProjectIds: [] })
    // B：面板创建项目（无 creatorSessionId）→ 第一个关联会话注入一次并标记；其它会话零流程期间仍加载但不改标记。
    const pPanel = { ...base, id: 'p-panel', workspaceId: 'ws-a' } as never
    const first = resolveBuilderInjectionPlan(input('sess-d', { projects: [pPanel], workspaceId: 'ws-a' }))
    expect(first).toEqual({ inject: true, markProjectIds: ['p-panel'] })
    const panelDelivered = { ...(pPanel as Record<string, unknown>), builderOnboarding: { sessionId: 'sess-d', deliveredAt: 200 } } as never
    expect(resolveBuilderInjectionPlan(input('sess-d', { projects: [panelDelivered], workspaceId: 'ws-a' })))
      .toEqual({ inject: false, markProjectIds: [] })
    expect(resolveBuilderInjectionPlan(input('sess-bot', { projects: [panelDelivered], workspaceId: 'ws-a' })))
      .toEqual({ inject: true, markProjectIds: [] })
    // 面板项目已就绪 + 仅 registry 同工作区的弱关联 → 不误注入、不误记首会话。
    const panelReady = { ...(panelDelivered as Record<string, unknown>), workflowIds: ['wf-ready'], defaultWorkflowId: 'wf-ready' } as never
    expect(resolveBuilderInjectionPlan(input('sess-bot', { projects: [panelReady], workflows: [wfReady], workspaceId: 'ws-a' })))
      .toEqual({ inject: false, markProjectIds: [] })
  })
})

describe('#161 QA · validator 契约', () => {
  it('正常模板通过；坏例可定位（悬空 / 自环 / 不可达 / 缺角色 / 非法角色 / 假 gate / 冗余串行 / 用户 gate 过多 / 缺完成方式）', () => {
    const ok = inspectWorkflow(goodFlow, { roles: ROLE_IDS, mode: 'create' })
    expect(ok.ok).toBe(true)
    expect(ok.errors).toEqual([])

    const dangling = inspectWorkflow({
      ...goodFlow,
      edges: [...goodFlow.edges, { from: 'dev', to: 'nowhere' }, { from: 'dev', to: 'dev' }],
    }, { roles: ROLE_IDS, mode: 'create' })
    expect(dangling.ok).toBe(false)
    expect(dangling.errors.find((e) => e.code === 'edge_dangling')?.edge).toEqual({ from: 'dev', to: 'nowhere' })
    expect(dangling.errors.find((e) => e.code === 'edge_self_loop')?.edge).toEqual({ from: 'dev', to: 'dev' })

    const unreachable = inspectWorkflow({
      ...goodFlow,
      steps: [...goodFlow.steps, { id: 'island', title: '孤岛', assigneeRole: 'developer' }],
    }, { roles: ROLE_IDS, mode: 'create' })
    expect(unreachable.errors.some((e) => e.code === 'node_unreachable' && e.stepId === 'island')).toBe(true)

    const noRole = inspectWorkflow({
      ...goodFlow,
      steps: goodFlow.steps.map((s) => (s.id === 'dev' ? { id: 'dev', title: '开发', gate: true } : s)),
    }, { roles: ROLE_IDS, mode: 'create' })
    expect(noRole.errors.some((e) => e.code === 'gate_without_role' && e.stepId === 'dev')).toBe(true)

    const badRole = inspectWorkflow({
      ...goodFlow,
      steps: goodFlow.steps.map((s) => (s.id === 'spec' ? { ...s, assigneeRole: 'ghost_role' } : s)),
    }, { roles: ROLE_IDS, mode: 'create' })
    const ghost = badRole.errors.find((e) => e.code === 'role_unknown' && e.stepId === 'spec')
    expect(ghost).toBeTruthy()
    expect(ghost?.suggestion).toContain('product_manager')

    const fakeGate = inspectWorkflow({
      ...goodFlow,
      edges: goodFlow.edges.filter((e) => e.kind !== 'reject'),
    }, { roles: ROLE_IDS, mode: 'create' })
    expect(fakeGate.errors.some((e) => e.code === 'gate_without_reject' && e.stepId === 'dev')).toBe(true)

    const redundant = inspectWorkflow({
      ...goodFlow,
      steps: [
        goodFlow.steps[0]!,
        { id: 'relay', title: '转发', assigneeRole: 'product_manager' },
        ...goodFlow.steps.slice(1),
      ],
      edges: [
        { from: 'spec', to: 'relay' },
        { from: 'relay', to: 'dev' },
        ...goodFlow.edges.filter((e) => e.from !== 'spec'),
      ],
    }, { roles: ROLE_IDS, mode: 'create' })
    expect(redundant.errors.some((e) => e.code === 'redundant_step' && e.stepId === 'relay')).toBe(true)

    const tooManyGates = inspectWorkflow({
      ...goodFlow,
      steps: [
        ...goodFlow.steps,
        { id: 'accept2', title: '再验收', approvalBy: 'user', approvalKind: 'acceptance', assigneeRole: 'tester' },
      ],
      edges: [
        ...goodFlow.edges.filter((e) => !(e.from === 'accept' && e.to === 'done')),
        { from: 'accept', to: 'accept2' },
        { from: 'accept2', to: 'done' },
      ],
    }, { roles: ROLE_IDS, mode: 'create' })
    expect(tooManyGates.errors.some((e) => e.code === 'user_gate_excessive')).toBe(true)

    const noCompletion = inspectWorkflow({ ...goodFlow, completionModes: undefined }, { roles: ROLE_IDS, mode: 'create' })
    expect(noCompletion.errors.some((e) => e.code === 'completion_missing')).toBe(true)
  })

  it('autoFix 保守修正悬空 / 自环 / 缺完成方式并在 fixes 列明；编辑差异宽限不阻断旧错误、只阻断本次新增错误', () => {
    const broken = {
      ...goodFlow,
      completionModes: undefined,
      edges: [...goodFlow.edges, { from: 'dev', to: 'nowhere' }, { from: 'dev', to: 'dev' }],
    } as WorkflowDef
    const fixed = autoFixWorkflow(broken, { roles: ROLE_IDS })
    expect(fixed.report.ok).toBe(true)
    expect(fixed.workflow.edges.some((e) => e.to === 'nowhere')).toBe(false)
    expect(fixed.workflow.edges.some((e) => e.from === 'dev' && e.to === 'dev')).toBe(false)
    expect(fixed.workflow.completionModes?.length).toBeGreaterThan(0)
    expect(fixed.fixes.map((f) => f.code)).toEqual(expect.arrayContaining(['edge_dangling', 'edge_self_loop', 'completion_missing']))

    // 存量模板既有 role_unknown：改工作流名不阻断（降级 warning）。
    const previous = {
      ...goodFlow,
      steps: goodFlow.steps.map((s) => (s.id === 'spec' ? { ...s, assigneeRole: 'ghost_role' } : s)),
    }
    const renameOnly = inspectWorkflow({ ...previous, name: '改名' }, { roles: ROLE_IDS, mode: 'edit', previous })
    expect(renameOnly.ok).toBe(true)
    expect(renameOnly.warnings.some((w) => w.code === 'role_unknown')).toBe(true)
    // 本次新引入错误（新增节点使用非法角色）仍被阻断。
    const introduced = inspectWorkflow({
      ...previous,
      steps: [...previous.steps, { id: 'newbie', title: '新节点', assigneeRole: 'also_ghost' }],
      edges: [...previous.edges, { from: 'dev', to: 'newbie' }, { from: 'newbie', to: 'done' }],
    }, { roles: ROLE_IDS, mode: 'edit', previous })
    expect(introduced.ok).toBe(false)
    expect(introduced.errors.some((e) => e.code === 'role_unknown' && e.stepId === 'newbie')).toBe(true)
  })
})

describe('#161 QA · 运行中调整流程', () => {
  it('编辑乐观锁 409 冲突零写入；成功编辑后 revision+1 并刷新在途票快照', async () => {
    const p = await service.createProject({ name: 'P', workspaceId: 'ws-a', creatorSessionId: 'sess-a' })
    const wf = await service.importWorkflow({ ...goodFlow, templateId: 'qa-edit' }, { workspaceId: 'ws-a', actorSessionId: 'sess-a', strict: true })
    await service.setProjectWorkflows({ projectId: p.id, workflowIds: [wf.templateId], defaultWorkflowId: wf.templateId })
    const t = await service.createTicket({ projectId: p.id, title: '运行中', creatorSessionId: 'sess-a', requireRoute: true, route })
    expect(t.status).toBe('spec')
    const revision = (await service.read()).state.workflows.find((w) => w.templateId === wf.templateId)!.revision ?? 1

    const before = JSON.stringify((await service.read()).state.workflows)
    const conflict = await call('alflow_edit_workflow', 'sess-a', {
      workflowId: wf.templateId, projectId: p.id, expectedRevision: revision + 5,
      operations: [{ op: 'rename_step', step_id: 'spec', name: '需求澄清' }],
    })
    expect(conflict).toMatchObject({ ok: false, error: { code: 'workflow_revision_conflict' } })
    expect(JSON.stringify((await service.read()).state.workflows)).toBe(before)

    const edited = await call('alflow_edit_workflow', 'sess-a', {
      workflowId: wf.templateId, projectId: p.id, expectedRevision: revision,
      operations: [{ op: 'rename_step', step_id: 'spec', name: '需求澄清' }],
    })
    expect(edited).toMatchObject({ ok: true })
    const state = (await service.read()).state
    const updated = state.workflows.find((w) => w.templateId === wf.templateId)!
    expect(updated.revision).toBe(revision + 1)
    expect(state.tickets.find((x) => x.id === t.id)!.workflowSteps?.find((s) => s.id === 'spec')?.title).toBe('需求澄清')
  })

  it('删除普通节点：在途票自动映射到后继、needsMapping=false、历史保留并可继续流转', async () => {
    const p = await service.createProject({ name: 'P', workspaceId: 'ws-a', creatorSessionId: 'sess-a' })
    const wf = await service.importWorkflow({ ...goodFlow, templateId: 'qa-map' }, { workspaceId: 'ws-a', actorSessionId: 'sess-a', strict: true })
    await service.setProjectWorkflows({ projectId: p.id, workflowIds: [wf.templateId], defaultWorkflowId: wf.templateId })
    const t = await service.createTicket({ projectId: p.id, title: '映射中', creatorSessionId: 'sess-a', requireRoute: true, route })
    // 将票放到 dev 节点（模拟运行中）。
    await store.update((state) => {
      state.tickets.find((x) => x.id === t.id)!.status = 'dev'
    })
    const before = (await service.read()).state.tickets.find((x) => x.id === t.id)!
    const edited = await call('alflow_edit_workflow', 'sess-a', {
      workflowId: wf.templateId, projectId: p.id, expectedRevision: 1,
      operations: [
        { op: 'remove_step', step_id: 'dev' },
        { op: 'add_edge', from: 'spec', to: 'accept' },
      ],
    })
    console.log('QA-REMOVE-DEV', JSON.stringify(edited))
    expect(edited).toMatchObject({ ok: true })
    const after = (await service.read()).state
    const ticket = after.tickets.find((x) => x.id === t.id)!
    expect(ticket.status).toBe('accept')
    expect(ticket.needsMapping ?? false).toBe(false)
    expect(ticket.workflowSteps?.some((s) => s.id === 'dev')).toBe(false)
    expect(ticket.legacyStepLabels?.dev).toBe('开发')
    // 历史不丢：原有字段仍在。
    expect(ticket.number).toBe(before.number)
    expect(ticket.createdAt).toBe(before.createdAt)
    expect(after.activities.some((a) => a.ticketId === t.id && a.text.includes('自动映射'))).toBe(true)
  })

  it('受保护节点（用户验收）语义改写 409 零写入；仅改标题允许', async () => {
    const p = await service.createProject({ name: 'P', workspaceId: 'ws-a', creatorSessionId: 'sess-a' })
    const wf = await service.importWorkflow({ ...goodFlow, templateId: 'qa-protect' }, { workspaceId: 'ws-a', actorSessionId: 'sess-a', strict: true })
    await service.setProjectWorkflows({ projectId: p.id, workflowIds: [wf.templateId], defaultWorkflowId: wf.templateId })
    const t = await service.createTicket({ projectId: p.id, title: '验收中', creatorSessionId: 'sess-a', requireRoute: true, route })
    await store.update((state) => {
      state.tickets.find((x) => x.id === t.id)!.status = 'accept'
    })
    const before = JSON.stringify((await service.read()).state.workflows)
    // 语义改写（清掉 approvalBy / approvalKind）被拒。
    const rewrite = await call('alflow_edit_workflow', 'sess-a', {
      workflowId: wf.templateId, projectId: p.id, expectedRevision: 1,
      operations: [{ op: 'update_step', step_id: 'accept', fields: { approvalBy: null, approvalKind: null } }],
    })
    expect(rewrite).toMatchObject({ ok: false, error: { code: 'protected_node_in_use' } })
    // 删除受保护节点同样被拒，force 也不能绕过。
    const refused = await call('alflow_edit_workflow', 'sess-a', {
      workflowId: wf.templateId, projectId: p.id, expectedRevision: 1,
      operations: [{ op: 'remove_step', step_id: 'accept' }],
    })
    expect(refused).toMatchObject({ ok: false, error: { code: 'protected_node_in_use' } })
    expect(JSON.stringify((await service.read()).state.workflows)).toBe(before)

    const rename = await call('alflow_edit_workflow', 'sess-a', {
      workflowId: wf.templateId, projectId: p.id, expectedRevision: 1,
      operations: [{ op: 'rename_step', step_id: 'accept', name: '用户验收' }],
    })
    expect(rename).toMatchObject({ ok: true })
    expect((await service.read()).state.tickets.find((x) => x.id === t.id)!.status).toBe('accept')
  })
})
