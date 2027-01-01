// #24 第 7 轮收口：面板命令 workflow.edit 也必须带调用方，走与 alflow_edit_workflow 相同的归属校验。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dsh/server'
import { templateAutoRegisterInput } from '../client/flow-templates'
import type { WorkflowDef } from '../src/domain/types'

type Route = { path: string; fetch(request: Request): Promise<Response> | Response }

let root: string
let routes: Map<string, Route>

const post = async (payload: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
  const route = routes.get('/api/alflow/command')
  if (!route) throw new Error('command route missing')
  const response = await route.fetch(new Request('http://localhost/api/alflow/command', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }))
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}
const command = (op: string, input: unknown) => post({ op, input })

const flow = {
  templateId: 't-panel-edit',
  name: '面板编辑',
  version: '1',
  // #161：面板导入 / 保存现在强制跑 validator（角色绑定、入口、完成方式等）。
  steps: [
    { id: 'a', title: '需求', isStart: true, assigneeRole: 'product_manager' },
    { id: 'b', title: '开发', assigneeRole: 'developer' },
  ],
  edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'done' }],
  completionModes: [{ id: 'done', name: '已完成' }],
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-robustness-24-host-'))
  routes = new Map()
  const ctx = {
    connection: {
      fetch: {
        register(route: Route) {
          routes.set(route.path, route)
        },
      },
    },
    // #103 基线整合：#77 起宿主 command 校验目标会话可解析（不存在 / 已结束 → 404 session_not_found）。
    // 本文件来自 main 的 #24，早于该校验，需把 claimMain 用到的会话登记进 mock 宿主 agents
    // （同 security-hardening-23-host.test.ts 的夹具口径）。
    get(name: string) {
      if (name !== 'agents') return undefined
      const ids = ['host-main', 'ui-main']
      return { get: (id: string) => ids.includes(id) ? { session: { header: { id } } } : undefined }
    },
  }
  apply(ctx as never, { root })
  // 等内置模板异步灌入完成（同 security-hardening-23-host.test.ts）。
  await new Promise((resolve) => setTimeout(resolve, 80))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('#24 第 7 轮：面板 workflow.edit 的调用方归属', () => {
  it('#142 面板 workflow.edit 由宿主用户确认执行，不再依赖会话身份', async () => {
    const created = await command('project.create', { name: '面板编辑项目' })
    const projectId = (created.body.result as { id: string }).id
    expect(created.body.ok).toBe(true)
    // #161：面板导入 / 编辑必须带作用域（项目或工作区），不再落无归属模板。
    expect((await command('workflow.import', { ...flow, projectId })).body.ok).toBe(true)
    expect((await command('project.workflows', {
      projectId, workflowIds: ['t-panel-edit'], defaultWorkflowId: 't-panel-edit',
    })).body.ok).toBe(true)

    const operations = [{ op: 'rename_workflow', name: '面板编辑 v2' }]
    // 无 actorSessionId / 带任意会话 id 都按宿主用户确认执行（不再查 main / 归属）。
    const noActor = await command('workflow.edit', { workflowId: 't-panel-edit', operations, projectId })
    expect(noActor.body.ok).toBe(true)
    const allowed = await command('workflow.edit', {
      workflowId: 't-panel-edit', operations: [{ op: 'rename_workflow', name: '面板编辑 v3' }], actorSessionId: 'not-a-main', projectId,
    })
    expect(allowed.body.ok).toBe(true)

  })

})
