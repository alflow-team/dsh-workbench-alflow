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
  steps: [{ id: 'a', title: '需求' }, { id: 'b', title: '开发' }],
  edges: [{ from: 'a', to: 'b' }],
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
  it('无 actorSessionId → workflow_caller_unidentified；非归属会话 → workflow_caller_project_mismatch；项目 main → 成功且活动带来源', async () => {
    const created = await command('project.create', { name: '面板编辑项目' })
    const projectId = (created.body.result as { id: string }).id
    expect(created.body.ok).toBe(true)
    expect((await command('workflow.import', flow)).body.ok).toBe(true)
    expect((await command('project.workflows', {
      projectId, workflowIds: ['t-panel-edit'], defaultWorkflowId: 't-panel-edit',
    })).body.ok).toBe(true)

    const operations = [{ op: 'rename_workflow', name: '面板编辑 v2' }]
    const noActor = await command('workflow.edit', { workflowId: 't-panel-edit', operations })
    expect(noActor.status).toBe(403)
    expect(noActor.body.error).toMatchObject({ code: 'workflow_caller_unidentified' })

    expect((await command('session.claimMain', { projectId, sessionId: 'host-main' })).body.ok).toBe(true)

    const stranger = await command('workflow.edit', {
      workflowId: 't-panel-edit', operations, actorSessionId: 'not-a-main',
    })
    expect(stranger.status).toBe(403)
    expect(stranger.body.error).toMatchObject({ code: 'workflow_caller_project_mismatch' })

    const allowed = await command('workflow.edit', {
      workflowId: 't-panel-edit', operations, actorSessionId: 'host-main',
    })
    expect(allowed.body.ok).toBe(true)

    const stateResponse = await routes.get('/api/alflow/state')!.fetch(new Request('http://localhost/api/alflow/state'))
    const stateBody = (await stateResponse.json()) as {
      state: { activities: Array<{ type: string; text: string; actorSessionId?: string }> }
    }
    const activity = stateBody.state.activities.find((item) => item.type === 'workflow' && item.text.includes('编辑流程模板'))
    expect(activity).toMatchObject({ actorSessionId: 'host-main' })
    expect(activity?.text).toContain('项目 main 会话 host-mai')
  })

  it('R3-M1 未登记模板：workflow.edit 照旧拒绝（不放宽校验）；走界面保存前的自动登记后同一调用成功', async () => {
    const created = await command('project.create', { name: '流程页项目' })
    const projectId = (created.body.result as { id: string }).id
    expect((await command('session.claimMain', { projectId, sessionId: 'ui-main' })).body.ok).toBe(true)
    // 新建模板但不勾「登记到当前项目」（旧弹窗默认值 / 用户主动取消）。
    expect((await command('workflow.import', { ...flow, templateId: 't-unregistered', name: '未登记模板' })).body.ok).toBe(true)
    const operations = [{ op: 'rename_workflow', name: '未登记模板 v2' }]

    const before = await command('workflow.edit', { workflowId: 't-unregistered', operations, actorSessionId: 'ui-main' })
    expect(before.status).toBe(403)
    expect(before.body.error).toMatchObject({ code: 'workflow_caller_project_mismatch' })

    // 界面保存前的自动登记：与 client/editor.tsx 的 save() 用同一个纯函数算入参。
    const stateResponse = await routes.get('/api/alflow/state')!.fetch(new Request('http://localhost/api/alflow/state'))
    const stateBody = (await stateResponse.json()) as {
      state: {
        workflows: WorkflowDef[]
        projects: Array<{ id: string; defaultWorkflowId?: string; workflowIds?: string[] }>
      }
    }
    const project = stateBody.state.projects.find((item) => item.id === projectId)!
    const auto = templateAutoRegisterInput(
      project,
      stateBody.state.workflows,
      't-unregistered',
    )
    expect(auto?.projectId).toBe(projectId)
    expect(auto?.workflowIds.at(-1)).toBe('t-unregistered')
    expect(auto?.defaultWorkflowId).toBeUndefined()
    expect((await command('project.workflows', auto!)).body.ok).toBe(true)
    // 再算一次：已经登记 → 不再产生写入。
    expect(templateAutoRegisterInput({ ...project, workflowIds: auto!.workflowIds }, stateBody.state.workflows, 't-unregistered')).toBeNull()

    const after = await command('workflow.edit', { workflowId: 't-unregistered', operations, actorSessionId: 'ui-main' })
    expect(after.body.ok).toBe(true)
    const stateAfter = await routes.get('/api/alflow/state')!.fetch(new Request('http://localhost/api/alflow/state'))
    const bodyAfter = (await stateAfter.json()) as { state: { workflows: Array<{ templateId: string; name: string }> } }
    expect(bodyAfter.state.workflows.find((item) => item.templateId === 't-unregistered')?.name).toBe('未登记模板 v2')
  })
})
