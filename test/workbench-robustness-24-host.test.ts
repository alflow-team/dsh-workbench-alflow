// #24 第 7 轮收口：面板命令 workflow.edit 也必须带调用方，走与 alflow_edit_workflow 相同的归属校验。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dsh/server'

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
})
