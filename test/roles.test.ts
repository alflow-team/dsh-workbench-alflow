// A 角色注册表：内置加载 / 别名 / 自定义 CRUD 持久化 / 内置保护 / TaskEnvelope 注入 / 工具。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RoleRegistry } from '../src/roles/registry'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { ALFLOW_TOOLS, registerAlflowTools, type ToolRuntimeLike } from '../src/tools'
import { applyRoleModelToSession, readPlatformModelCatalog } from '../src/host/agent-session'
import { handleAgentCreatedForRoleModel } from '../src/host/role-model-hook'
import { NODE_AGENT_TOOLS } from '../src/host/tool-scope'
import type { WorkflowDef } from '../src/domain/types'

const rolesDir = fileURLToPath(new URL('../roles/', import.meta.url))
const flow: WorkflowDef = {
  templateId: 't-roles', name: 'r', version: '1',
  steps: [{ id: 'a', title: 'A', assigneeRole: 'developer' }, { id: 'b', title: 'B', assigneeRole: 'qa' }, { id: 'c', title: 'C', assigneeRole: 'no-such-role' }],
  edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }],
}

let root: string
let userFile: string
let registry: RoleRegistry

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-roles-'))
  userFile = join(root, 'roles', 'user.json')
  registry = RoleRegistry.loadBuiltinSync(rolesDir, userFile)
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('RoleRegistry', () => {
  it('内置角色提示词写明「必须自己调用 record 回写、块仅兜底」，不含过期工具/状态（#148 F4）', async () => {
    for (const r of await registry.list('software-development')) {
      expect(r.systemPrompt).toContain('alflow_record_node_result')
      expect(r.systemPrompt).toContain('必须先调用')
      expect(r.systemPrompt).toContain('兜底')
      expect(r.systemPrompt).not.toContain('编排会话据此回写结果')
      expect(r.systemPrompt).not.toMatch(/产出：/)
      expect(r.systemPrompt).not.toMatch(/getTask|transitionTask|in_review|handoff/)
    }
    const main = await registry.get('main')
    expect(main?.systemPrompt).not.toMatch(/<<<ALFLOW_RESULT>>>/)
    expect(main?.systemPrompt).toMatch(/alflow_dispatch/)
    expect(main?.systemPrompt).toContain('alflow-role-main')
    expect(main?.systemPrompt).toContain('lead 工程师')
    expect(main?.systemPrompt).toContain('alflow_probe_runtime')
    expect(main?.systemPrompt).toContain('alflow_update_task_context.evidence')
    expect(main?.systemPrompt).not.toContain('不要自己写代码、写测试或执行部署')
    // #162：main systemPrompt 的澄清口径与 alflow-role-main 对齐，去掉「反复和用户澄清」。
    expect(main?.systemPrompt).toContain('只问没有清晰答案')
    expect(main?.systemPrompt).toContain('按默认处理并简短说明')
    expect(main?.systemPrompt).toContain('不逐项确认')
    expect(main?.systemPrompt).toContain('2～3 句复述')
    expect(main?.systemPrompt).toContain('用户明确确认前不建票')
    expect(main?.systemPrompt).toContain('只有必须用户拍板的产品 / 业务取舍才问')
    expect(main?.systemPrompt).not.toContain('反复和用户澄清')
  })

  it('内置角色默认自主推进，不再用“不确定就 blocked”兜底', async () => {
    const developer = await registry.get('developer')
    expect(developer?.systemPrompt).toContain('按最合理的解释继续')
    expect(developer?.systemPrompt).not.toContain('不要猜')
    const pm = await registry.get('product_manager')
    expect(pm?.systemPrompt).toContain('可执行的默认方案')
    expect(pm?.systemPrompt).not.toContain('不要替用户拍板')
    const main = await registry.get('main')
    expect(main?.systemPrompt).toContain('默认自主推进')
  })

  it('M25 pruneTestRoles 只删已知测试角色，重新加载后仍删', async () => {
    await registry.create({ role: 'marker_reviewer', label: '标记审查员', projectTypeId: 'software-development', systemPrompt: 'x' })
    await registry.create({ role: 'keep_me', label: '保留', projectTypeId: 'software-development', systemPrompt: 'y' })
    const removed = await registry.pruneTestRoles(['security_reviewer', 'marker_reviewer', 'm13_smoke_role'])
    expect(removed).toEqual(['marker_reviewer'])
    expect(await registry.get('marker_reviewer')).toBeUndefined()
    expect(await registry.get('keep_me')).toBeTruthy()
    const again = RoleRegistry.loadBuiltinSync(rolesDir, userFile)
    expect(await again.get('marker_reviewer')).toBeUndefined()
  })

  it('加载内置：8 个软件开发角色（含 ui_designer）+ main，别名可查', async () => {
    const all = await registry.list()
    expect(all.filter((r) => r.projectTypeId === 'software-development').map((r) => r.role).sort()).toEqual(
      ['architect', 'code_reviewer', 'developer', 'ops', 'product_manager', 'senior_developer', 'tester', 'ui_designer'],
    )
    expect(all.find((r) => r.role === 'main')?.isSystem).toBe(true)
    expect((await registry.get('dev'))?.role).toBe('developer')
    expect((await registry.get('qa'))?.role).toBe('tester')
    expect((await registry.get('PM'))?.role).toBe('product_manager')
    expect((await registry.get('ui'))?.role).toBe('ui_designer')
    expect((await registry.get('ux'))?.role).toBe('ui_designer')
    expect((await registry.get('ui_designer'))?.permissions).toEqual(['read_task', 'write_design_doc'])
    expect(await registry.get('nope')).toBeUndefined()
    expect((await registry.list('software-development')).every((r) => r.projectTypeId === 'software-development')).toBe(true)
    const tpl = JSON.parse(await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8')) as WorkflowDef
    expect(tpl.steps.find((s) => s.id === 'ui-design')?.assigneeRole).toBe('ui_designer')
  })

  it('自定义角色 CRUD 持久化到 user.json，重新加载仍在', async () => {
    const ok = await registry.create({ role: 'security_reviewer', label: '安全审查员', projectTypeId: 'software-development', systemPrompt: '你是安全审查员', aliases: ['sec'] })
    expect(ok.role).toBe('security_reviewer')
    expect(ok.isSystem).toBe(false)
    const raw = JSON.parse(await readFile(userFile, 'utf8')) as { version: number; roles: { role: string }[] }
    expect(raw.version).toBe(1)
    expect(raw.roles.map((r) => r.role)).toContain('security_reviewer')
    // 新实例重新加载
    const again = RoleRegistry.loadBuiltinSync(rolesDir, userFile)
    expect((await again.get('sec'))?.role).toBe('security_reviewer')
    // 重复 id 拒绝
    await expect(registry.create({ role: 'security_reviewer', label: 'x', projectTypeId: 'software-development', systemPrompt: '' })).rejects.toThrow(/已存在/)
    await expect(registry.create({ role: 'developer', label: 'x', projectTypeId: 'software-development', systemPrompt: '' })).rejects.toThrow(/已存在/)
  })

  it('内置角色可覆盖但不可删除；自定义角色可改可删', async () => {
    const overridden = await registry.update('developer', {
      label: '研发部（覆盖）',
      systemPrompt: '你是覆盖后的研发部，只保留稳定职责。',
    })
    expect(overridden.isSystem).toBe(true)
    expect(overridden.label).toBe('研发部（覆盖）')
    expect(overridden.systemPrompt).toBe('你是覆盖后的研发部，只保留稳定职责。')
    const again = RoleRegistry.loadBuiltinSync(rolesDir, userFile)
    expect((await again.get('developer'))?.label).toBe('研发部（覆盖）')
    expect((await again.get('developer'))?.systemPrompt).toBe('你是覆盖后的研发部，只保留稳定职责。')
    await expect(registry.delete('developer')).rejects.toThrow(/内置角色不能删除/)
    await registry.create({ role: 'sre', label: 'SRE', projectTypeId: 'software-development', systemPrompt: 'a' })
    const upd = await registry.update('sre', { label: '运维 SRE', systemPrompt: 'b', permissions: ['read_task'] })
    expect(upd.label).toBe('运维 SRE')
    expect(upd.systemPrompt).toBe('b')
    expect(upd.permissions).toEqual(['read_task'])
    await registry.delete('sre')
    expect(await registry.get('sre')).toBeUndefined()
    await expect(registry.delete('sre')).rejects.toThrow(/不存在/)
  })
})

describe('service + TaskEnvelope', () => {
  it('dispatch 注入 assigneeRole 对应的 rolePrompt 和 role 标识；未知角色不注入', async () => {
    const service = new WorkbenchService(createStore(root))
    service.setRoles(registry)
    await service.importWorkflow(flow)
    const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-roles' })
    const t = await service.createTicket({ creatorSessionId: 'main-1', projectId: p.id, title: 'x' })
    const a = await service.dispatch({ ticketId: t.id, nodeId: 'a' })
    expect(a.task.context.role).toEqual({ id: 'developer', label: '研发部' })
    expect(a.task.context.rolePrompt).toMatch(/研发部/)
    expect(a.task.context.rolePrompt?.length).toBeGreaterThan(20)
    const b = await service.dispatch({ ticketId: t.id, nodeId: 'b' })
    expect(b.task.context.role?.id).toBe('tester')
    const c = await service.dispatch({ ticketId: t.id, nodeId: 'c' })
    expect(c.task.context.role).toBeUndefined()
    expect(c.task.context.rolePrompt).toBeUndefined()
  })

  it('dispatch 使用内置角色的覆盖提示词', async () => {
    await registry.update('developer', { systemPrompt: '【覆盖】只保留稳定职责。' })
    const service = new WorkbenchService(createStore(root))
    service.setRoles(registry)
    await service.importWorkflow(flow)
    const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-roles' })
    const t = await service.createTicket({ creatorSessionId: 'main-1', projectId: p.id, title: 'x' })
    const a = await service.dispatch({ ticketId: t.id, nodeId: 'a' })
    expect(a.task.context.rolePrompt).toBe('【覆盖】只保留稳定职责。')
  })

  it('工具 alflow_list_roles 开放且按项目类型筛选；角色写工具仍是全局配置门禁（host_confirmation_required）', async () => {
    class FakeTools implements ToolRuntimeLike {
      registered = new Map<string, { name: string; execute(args: any, exec: any): Promise<any> }>()
      guardFn?: (e: any) => string | undefined
      register(d: unknown) {
        const t = d as { name: string; execute: any }
        this.registered.set(t.name, t as never)
      }
      guard(g: (e: any) => string | undefined) {
        this.guardFn = g
        return () => undefined
      }
    }
    const tools = new FakeTools()
    const service = new WorkbenchService(createStore(join(root, 'data')))
    service.setRoles(registry)
    registerAlflowTools(tools, service, new Set(['main-1']))
    expect(tools.guardFn!({ name: 'alflow_list_roles' })).toBeUndefined()
    const ctx = { agent: { sessionId: 'main-1' }, signal: new AbortController().signal }
    const r = await tools.registered.get('alflow_list_roles')!.execute({ projectTypeId: 'software-development' }, ctx)
    expect(r.ok).toBe(true)
    expect(r.roles).toHaveLength(8)
    expect(r.roles.map((x: { role: string }) => x.role)).toContain('code_reviewer')
    expect(r.roles.map((x: { role: string }) => x.role)).toContain('ui_designer')

    // #142 规则 8：角色 / 模型配置属于全局配置，会话工具层一律 host_confirmation_required；
    // 真正执行只走面板确认后的宿主命令（roles.*）。
    for (const [name, args] of [
      ['alflow_create_role', { role: 'data_analyst', label: '数据分析师', systemPrompt: '负责指标分析' }],
      ['alflow_update_role', { id: 'data_analyst', label: '资深数据分析师' }],
      ['alflow_set_role_model', { id: 'ui_designer', provider: 'deepseek-official', model: 'deepseek-v4-pro' }],
      ['alflow_delete_role', { id: 'data_analyst' }],
    ] as const) {
      const denied = await tools.registered.get(name)!.execute(args, ctx)
      expect(denied, name).toMatchObject({ ok: false, error: { code: 'host_confirmation_required' } })
    }
    expect(await registry.get('data_analyst')).toBeUndefined()
    expect((await registry.get('ui_designer'))?.model).toBeUndefined()
  })

  it('内置与自定义角色都可配置专属大模型并持久化，清空后恢复默认', async () => {
    const updated = await registry.setModel('developer', { provider: 'deepseek', model: 'deepseek-v4.1-flash', effort: 'high' })
    expect(updated.model).toEqual({ provider: 'deepseek', model: 'deepseek-v4.1-flash', effort: 'high' })
    const custom = await registry.create({
      role: 'arch',
      label: '架构师',
      projectTypeId: 'software-development',
      systemPrompt: '你是架构师',
      model: { provider: 'openai', model: 'gpt-5', effort: 'medium' },
    })
    expect(custom.model).toEqual({ provider: 'openai', model: 'gpt-5', effort: 'medium' })

    // 重新加载确认持久化生效
    const reloaded = RoleRegistry.loadBuiltinSync(new URL('../roles', import.meta.url).pathname, join(root, 'roles/user.json'))
    expect((await reloaded.get('developer'))?.model).toEqual({ provider: 'deepseek', model: 'deepseek-v4.1-flash', effort: 'high' })
    expect((await reloaded.get('arch'))?.model).toEqual({ provider: 'openai', model: 'gpt-5', effort: 'medium' })

    await reloaded.setModel('developer', null)
    expect((await reloaded.get('developer'))?.model).toBeUndefined()
  })

  it('dispatch 透传角色模型；alflow_bind_node_child 自动调用 agent.model.select 切换模型', async () => {
    await registry.setModel('developer', { provider: 'deepseek', model: 'deepseek-v4.1-pro', effort: 'high' })
    const service = new WorkbenchService(createStore(join(root, 'data-model')))
    service.setRoles(registry)
    await service.importWorkflow(flow)
    const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-roles' })
    // #105：bind_node_child 工具按票所属项目校验调用方。
    const t = await service.createTicket({ creatorSessionId: 'main-1', projectId: p.id, title: '按角色选模型' })
    const d = await service.dispatch({ ticketId: t.id, nodeId: 'a', orchestratorSessionId: 'main-1' })
    expect(d.launch.model).toEqual({ provider: 'deepseek', model: 'deepseek-v4.1-pro', effort: 'high' })

    const selected: unknown[] = []
    const fakeHost = {
      get(name: string) {
        if (name === 'agents') {
          return {
            get(id: string) {
              if (id !== 'child-dev-99') return undefined
              return {
                id,
                status: 'running',
                steer() {},
                followup() {},
                model: { select: (s: unknown) => selected.push(s) },
              }
            },
          }
        }
        if (name === 'sessionController') {
          return {
            async modelCatalog() {
              return {
                groups: [
                  {
                    id: 'deepseek',
                    name: 'DeepSeek',
                    models: [{ id: 'deepseek-v4.1-pro', name: 'DeepSeek V4.1 Pro', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }],
                  },
                ],
                default: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
              }
            },
          }
        }
        return undefined
      },
    }

    class FakeTools implements ToolRuntimeLike {
      registered = new Map<string, { name: string; execute(args: any, exec: any): Promise<any> }>()
      register(def: unknown) {
        const tool = def as { name: string; execute: any }
        this.registered.set(tool.name, tool as never)
      }
      guard() {
        return () => undefined
      }
    }
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']), fakeHost)
    const bound = await tools.registered.get('alflow_bind_node_child')!.execute(
      { ticketId: t.id, nodeId: 'a', childSessionId: 'child-dev-99' },
      { agent: { sessionId: 'main-1' }, signal: new AbortController().signal },
    )
    expect(bound.ok).toBe(true)
    expect(bound.modelApplied).toMatchObject({ ok: true, applied: { provider: 'deepseek', model: 'deepseek-v4.1-pro', effort: 'high' } })
    expect(selected).toEqual([{ provider: 'deepseek', model: 'deepseek-v4.1-pro', reasoningEffort: 'high' }])

    // 模型不在目录里时平滑降级回退，不抛错
    const miss = await applyRoleModelToSession({
      sessionId: 'child-dev-99',
      model: { provider: 'other', model: 'missing-model' },
      services: { agents: fakeHost.get('agents') as any, sessionController: fakeHost.get('sessionController') as any },
    })
    expect(miss).toMatchObject({ ok: false, fallback: 'model_not_found' })

    // modelCatalog 规范化
    const cat = await readPlatformModelCatalog(fakeHost.get('sessionController') as any)
    expect(cat.providers).toHaveLength(1)
    expect(cat.providers[0]!.models[0]!.efforts).toEqual([{ id: 'high', name: 'High' }])
    expect(cat.defaultModel).toEqual({ provider: 'deepseek', model: 'deepseek-v4.1-flash' })
  })

  it('DSH 0.3+ 模型目录：兼容 modelController.catalog 与 ctx.llm，并能给没有 live agent 的新会话选模型', async () => {
    const modelController = {
      async catalog() {
        return {
          groups: [{
            id: 'deepseek-account',
            name: 'DeepSeek Account',
            models: [{
              id: 'deepseek-v4',
              name: 'DeepSeek V4',
              reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
            }],
          }],
          default: { provider: 'deepseek-account', model: 'deepseek-v4', reasoningEffort: 'high' },
        }
      },
    }
    const view = await readPlatformModelCatalog(undefined, { modelController })
    expect(view).toMatchObject({
      providers: [{
        id: 'deepseek-account',
        models: [{ id: 'deepseek-v4', efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' }],
      }],
      defaultModel: { provider: 'deepseek-account', model: 'deepseek-v4', effort: 'high' },
    })

    const llm = {
      listProviders: () => [{ id: 'openai', name: 'OpenAI' }],
      listModels: async () => [{ id: 'gpt-5', name: 'GPT-5' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'medium', name: 'Medium' }] } }),
    }
    const fallback = await readPlatformModelCatalog(undefined, {
      llm,
      agentDefaultModel: { currentSelection: () => ({ provider: 'openai', model: 'gpt-5', reasoningEffort: 'medium' }) },
    })
    expect(fallback.providers[0]).toMatchObject({
      id: 'openai',
      models: [{ id: 'gpt-5', efforts: [{ id: 'medium', name: 'Medium' }] }],
    })
    expect(fallback.defaultModel).toEqual({ provider: 'openai', model: 'gpt-5', effort: 'medium' })

    const selected: unknown[] = []
    const applied = await applyRoleModelToSession({
      sessionId: 'new-main',
      model: { provider: 'deepseek-account', model: 'deepseek-v4', effort: 'high' },
      services: {
        modelController,
        sessionController: {
          async selectModel(request) {
            selected.push(request)
            return { selected: request }
          },
        },
      },
    })
    expect(applied).toMatchObject({
      ok: true,
      via: 'session.selectModel',
      applied: { provider: 'deepseek-account', model: 'deepseek-v4', effort: 'high' },
    })
    expect(selected).toEqual([{
      sessionId: 'new-main',
      provider: 'deepseek-account',
      model: 'deepseek-v4',
      reasoningEffort: 'high',
    }])
  })

  it('editWorkflow 改节点角色后立即同步未完成票；agent/created 在首轮请求前切模型（含 agent.ctx 兜底与失败留痕）', async () => {
    await registry.setModel('ui_designer', { provider: 'minimax', model: 'MiniMax-M4', effort: 'high' })
    const service = new WorkbenchService(createStore(join(root, 'data-created-hook')))
    service.setRoles(registry)
    await service.importWorkflow({
      templateId: 'wf-ui-sync',
      name: 'ui sync',
      version: '1',
      steps: [
        { id: 'req-review', title: '需求评审', assigneeRole: 'product_manager' },
        { id: 'ui-design', title: 'UI 设计', assigneeRole: 'developer' },
      ],
      edges: [{ from: 'req-review', to: 'ui-design' }],
    })
    const p = await service.createProject({ name: 'P', defaultWorkflowId: 'wf-ui-sync' })
    const t = await service.createTicket({ projectId: p.id, title: '老票 #54 场景', creatorSessionId: 'main-ui' })
    await service.moveTicket({ ticketId: t.id, to: 'ui-design', actor: 'main' })
    expect((await service.read()).state.tickets.find((x) => x.id === t.id)?.assigneeRole).toBe('developer')

    // 1) 编辑流程把 ui-design 角色改成 ui_designer → 存量未完成票立即同步，不再卡在 developer
    await service.editWorkflow('wf-ui-sync', [{ op: 'update_step', step_id: 'ui-design', fields: { assigneeRole: 'ui_designer' } }])
    const synced = (await service.read()).state.tickets.find((x) => x.id === t.id)!
    expect(synced.assigneeRole).toBe('ui_designer')
    expect(synced.workflowSteps.find((s) => s.id === 'ui-design')?.assigneeRole).toBe('ui_designer')

    // 2) 派发后未 bind 之前，DSH 触发 agent/created → 直接在首轮前切到 MiniMax-M4 并写活动留痕
    await service.dispatch({ ticketId: t.id, nodeId: 'ui-design', orchestratorSessionId: 'main-ui' })
    const selected: unknown[] = []
    const restricted: unknown[] = []
    const catalogCtrl = {
      async modelCatalog() {
        return {
          groups: [{ id: 'minimax', name: 'minimax', models: [{ id: 'MiniMax-M4', name: 'MiniMax-M4', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }] }],
        }
      },
    }
    const r1 = await handleAgentCreatedForRoleModel(
      { service, getSessionController: () => catalogCtrl },
      {
        agent: {
          id: 'child-ui-1',
          status: 'idle',
          steer() {},
          followup() {},
          session: { id: 'child-ui-1', header: { origin: 'subagent', parentSession: 'main-ui' } },
          model: { select: (s) => selected.push(s) },
          ctx: { tools: { restrict: (filter: unknown) => restricted.push(filter) } },
        },
      },
    )
    expect(r1.matched).toBe(true)
    expect(r1.result).toMatchObject({ ok: true, via: 'model.select', applied: { provider: 'minimax', model: 'MiniMax-M4', effort: 'high' } })
    expect(selected).toEqual([{ provider: 'minimax', model: 'MiniMax-M4', reasoningEffort: 'high' }])
    expect((await service.read()).state.tickets.find((x) => x.id === t.id)?.nodeSessions?.['ui-design']?.sessionId).toBe('child-ui-1')
    // 首轮请求前把工具集裁到节点子代理需要的范围（57 个 → 10 个）。
    expect(restricted).toContainEqual({ allow: NODE_AGENT_TOOLS })
    const acts1 = (await service.read()).state.activities.filter((a) => a.ticketId === t.id)
    expect(acts1.at(-1)?.text).toContain('角色模型已生效')
    expect(acts1.at(-1)?.text).toContain('minimax/MiniMax-M4')

    // 3) 若子代理没有 agent.model.select，兜底用 agent.ctx.on('agent/request') 改写请求路由
    const t2 = await service.createTicket({ projectId: p.id, title: '老票 #54 fallback', creatorSessionId: 'main-ui' })
    await service.moveTicket({ ticketId: t2.id, to: 'ui-design', actor: 'main' })
    await service.dispatch({ ticketId: t2.id, nodeId: 'ui-design', orchestratorSessionId: 'main-ui' })
    const listeners = new Map<string, (...args: any[]) => any>()
    const r2 = await handleAgentCreatedForRoleModel(
      { service, getSessionController: () => catalogCtrl },
      {
        agent: {
          id: 'child-ui-2',
          status: 'idle',
          steer() {},
          followup() {},
          session: { id: 'child-ui-2', header: { origin: 'subagent', parentSession: 'main-ui' } },
          ctx: {
            on(ev: string, fn: (...args: any[]) => any) {
              listeners.set(ev, fn)
              return () => listeners.delete(ev)
            },
          },
        },
      },
    )
    expect(r2.result).toMatchObject({ ok: true, via: 'agent.request' })
    const reqFn = listeners.get('agent/request')!
    const routed = await reqFn({}, async () => ({ provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' }))
    expect(routed).toEqual({ provider: 'minimax', model: 'MiniMax-M4', reasoningEffort: 'high' })

    // 4) 若模型不在目录中，写入明确的失败回退活动记录
    const t3 = await service.createTicket({ projectId: p.id, title: '老票 #54 not-found', creatorSessionId: 'main-ui' })
    await service.moveTicket({ ticketId: t3.id, to: 'ui-design', actor: 'main' })
    await service.dispatch({ ticketId: t3.id, nodeId: 'ui-design', orchestratorSessionId: 'main-ui' })
    const emptyCtrl = { async modelCatalog() { return { groups: [{ id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'Flash' }] }] } } }
    const r3 = await handleAgentCreatedForRoleModel(
      { service, getSessionController: () => emptyCtrl },
      {
        agent: {
          id: 'child-ui-3',
          status: 'idle',
          steer() {},
          followup() {},
          session: { id: 'child-ui-3', header: { origin: 'subagent', parentSession: 'main-ui' } },
          model: { select() {} },
        },
      },
    )
    expect(r3.result).toMatchObject({ ok: false, fallback: 'model_not_found' })
    const acts3 = (await service.read()).state.activities.filter((a) => a.ticketId === t3.id)
    expect(acts3.at(-1)?.text).toContain('角色模型切换失败')
    expect((await service.read()).state.tickets.find((x) => x.id === t3.id)?.nodeSessions?.['ui-design']?.sessionId).toBe('child-ui-3')
  })
})
