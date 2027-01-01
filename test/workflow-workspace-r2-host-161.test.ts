// #161 r2：面板写路径（workflow.import / edit / delete / get）+ state 作用域过滤的回归测试。
// 代码审查 r1 P1-4：面板命令不能丢作用域（不得落无归属模板），且导入 / 保存必须强制跑 validator。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dsh/server'

type Route = { path: string; fetch(request: Request): Promise<Response> | Response }

let root: string
let routes: Map<string, Route>

const call = async (path: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> => {
  const route = routes.get(path.split('?')[0]!)
  if (!route) throw new Error(`route not registered: ${path}`)
  const response = await route.fetch(new Request(`http://localhost${path}`, init))
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}
const post = (path: string, payload: unknown) => call(path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(payload),
})
const command = (op: string, input: unknown) => post('/api/alflow/command', { op, input })

const validFlow = {
  templateId: 't-panel',
  name: '面板流程',
  version: '1',
  steps: [
    { id: 'spec', title: '需求', isStart: true, assigneeRole: 'product_manager' },
    { id: 'dev', title: '开发', assigneeRole: 'developer', gate: true },
    { id: 'accept', title: '验收', approvalBy: 'user', approvalKind: 'acceptance' },
  ],
  edges: [
    { from: 'spec', to: 'dev' },
    { from: 'dev', to: 'accept' },
    { from: 'dev', to: 'spec', kind: 'reject' },
    { from: 'accept', to: 'done' },
  ],
  completionModes: [{ id: 'done', name: '已完成' }],
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-r2-host-161-'))
  routes = new Map()
  const ctx = {
    connection: {
      fetch: {
        register(route: Route) {
          routes.set(route.path, route)
        },
      },
    },
  }
  apply(ctx as never, { root })
  await new Promise((resolve) => setTimeout(resolve, 60))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('#161 P1-4 面板 workflow.* 命令作用域 + 强制 validator', () => {
  it('无作用域（无 projectId / workspaceId）的导入 / 编辑 / 删除一律 workflow_scope_required；不落无归属模板', async () => {
    const project = await command('project.create', { name: '面板项目', workspaceId: 'ws-panel' })
    const projectId = (project.body.result as { id: string }).id

    const noScopeImport = await command('workflow.import', { ...validFlow })
    expect(noScopeImport.body).toMatchObject({ ok: false, error: { code: 'workflow_scope_required' } })

    // 合法导入（带工作区作用域）后，编辑 / 删除没有作用域同样被拒。
    const imported = await command('workflow.import', { ...validFlow, workspaceId: 'ws-panel' })
    expect(imported.body.ok).toBe(true)
    const noScopeEdit = await command('workflow.edit', {
      workflowId: 't-panel', operations: [{ op: 'rename_workflow', name: '无作用域编辑' }],
    })
    expect(noScopeEdit.body).toMatchObject({ ok: false, error: { code: 'workflow_scope_required' } })
    const noScopeDelete = await command('workflow.delete', { workflowId: 't-panel' })
    expect(noScopeDelete.body).toMatchObject({ ok: false, error: { code: 'workflow_scope_required' } })

    const state = (await call('/api/alflow/state')).body.state as { workflows: Array<{ templateId: string; workspaceId?: string }> }
    // 无作用域 state 不泄露任何模板；运行库里也没有无归属模板。
    expect(state.workflows).toEqual([])
    const exported = (await call('/api/alflow/export')).body.state as { workflows: Array<{ templateId: string; workspaceId?: string }> }
    expect(exported.workflows).toHaveLength(1)
    expect(exported.workflows[0]).toMatchObject({ templateId: 't-panel', workspaceId: 'ws-panel' })
    expect(projectId).toBeTruthy()
  })

  it('面板导入 / 保存强制跑 validator：坏模板被拒并给可定位错误；合法编辑成功', async () => {
    const project = await command('project.create', { name: '面板项目', workspaceId: 'ws-panel' })
    const projectId = (project.body.result as { id: string }).id

    // 缺角色绑定的节点 → role_missing（面板导入不再默认 strict=false 放行）。
    const badImport = await command('workflow.import', {
      templateId: 't-bad',
      name: '坏模板',
      version: '1',
      steps: [{ id: 'a', title: 'A' }],
      edges: [],
      workspaceId: 'ws-panel',
    })
    expect(badImport.body).toMatchObject({ ok: false, error: { code: 'role_missing' } })
    expect(JSON.stringify(badImport.body.error)).toContain('没有绑定负责角色')
    const afterBad = (await call('/api/alflow/state?workspaceId=ws-panel')).body.state as { workflows: unknown[] }
    expect(afterBad.workflows).toHaveLength(0)

    const imported = await command('workflow.import', { ...validFlow, workspaceId: 'ws-panel' })
    expect(imported.body.ok).toBe(true)
    const registered = await command('project.workflows', {
      projectId, workflowIds: ['t-panel'], defaultWorkflowId: 't-panel',
    })
    expect(registered.body.ok).toBe(true)

    // 面板保存把 dev 的角色去掉 → 编辑差异宽限仍拦截本次新引入的 role_missing（422），零写入。
    const badEdit = await command('workflow.edit', {
      workflowId: 't-panel',
      projectId,
      operations: [{ op: 'update_step', step_id: 'dev', fields: { assigneeRole: null } }],
    })
    expect(badEdit.body).toMatchObject({ ok: false, error: { code: 'role_missing' } })
    const state = (await call('/api/alflow/state?projectId=' + encodeURIComponent(projectId))).body.state as {
      workflows: Array<{ templateId: string; revision?: number; steps: Array<{ id: string; assigneeRole?: string }> }>
    }
    const wf = state.workflows.find((w) => w.templateId === 't-panel')!
    expect(wf.steps.find((s) => s.id === 'dev')!.assigneeRole).toBe('developer')
    expect(wf.revision).toBeUndefined()

    // 合法编辑（改名）带作用域 → 成功、revision+1。
    const okEdit = await command('workflow.edit', {
      workflowId: 't-panel',
      projectId,
      operations: [{ op: 'rename_workflow', name: '面板流程 v2' }],
    })
    expect(okEdit.body.ok).toBe(true)
    const after = (await call('/api/alflow/state?projectId=' + encodeURIComponent(projectId))).body.state as {
      workflows: Array<{ templateId: string; name: string; revision?: number }>
    }
    expect(after.workflows.find((w) => w.templateId === 't-panel')).toMatchObject({ name: '面板流程 v2', revision: 2 })
  })

  it('跨工作区模板按 state 作用域过滤（读不到 ws-other 的模板）', async () => {
    const imported = await command('workflow.import', { ...validFlow, templateId: 't-other', workspaceId: 'ws-other' })
    expect(imported.body.ok).toBe(true)
    const state = (await call('/api/alflow/state?workspaceId=ws-panel')).body.state as { workflows: unknown[] }
    expect(state.workflows).toEqual([])
    const other = (await call('/api/alflow/state?workspaceId=ws-other')).body.state as { workflows: Array<{ templateId: string; workspaceId?: string }> }
    expect(other.workflows).toHaveLength(1)
    expect(other.workflows[0]).toMatchObject({ templateId: 't-other', workspaceId: 'ws-other' })
  })
})
