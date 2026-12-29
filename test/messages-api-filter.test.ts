// #130 代码审查 F2：宿主 /api/alflow/state 的所有视图（默认 / view=board）只返回 user pending；
// #131 已移除 view=notify 轮询裁剪（OS 通知下线），未知 view 回退默认视图，同样只返回 user pending。
// main 队列、log 留痕与已关闭消息不得通过用户态接口下发。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dsh/server'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { Store, WorkflowDef } from '../src/domain/types'

type Route = { path: string; fetch(request: Request): Promise<Response> | Response }

let root: string
let routes: Map<string, Route>
let projectId: string
let ticketId: string

const flow: WorkflowDef = {
  templateId: 't-msg-api-filter',
  name: 'api-filter',
  version: '1',
  steps: [
    { id: 'dev', title: '开发' },
    { id: 'shipped', title: '完成' },
  ],
  edges: [{ from: 'dev', to: 'shipped' }],
}

const call = async (path: string): Promise<{ state: Store; revision: number }> => {
  const route = routes.get('/api/alflow/state')
  if (!route) throw new Error('state route missing')
  const response = await route.fetch(new Request(`http://localhost${path}`))
  const body = (await response.json()) as { ok: boolean; revision: number; state: Store }
  expect(body.ok).toBe(true)
  return { state: body.state, revision: body.revision }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-msg-api-'))
  const store = createStore(root)
  const service = new WorkbenchService(store, () => 1000)
  await service.importWorkflow(flow)
  const project = await service.createProject({ name: '过滤项目', defaultWorkflowId: flow.templateId })
  projectId = project.id
  const ticket = await service.createTicket({ projectId, title: '过滤票' })
  ticketId = ticket.id
  await service.bindSession(ticketId, 'main-api', { hostAuthorized: true })
  // user pending：main 留言（同票同节点，保持 pending）
  await service.notifyUser(ticketId, {
    title: '用户待办', message: '需要你看一下', kind: 'review',
    whatUserMustDo: '查看交付物并回复', action: { label: '回复', target: { focus: 'reply' } },
  }, 'main-api')
  // main 队列 pending
  await service.pushMessage({
    messageType: 'main.result_missing', factKey: `ticket:${ticketId}:result-missing:dev:latest:missing_result`,
    ticketId, detail: '子代理未回写', title: 'main 队列项', actor: 'host',
  })
  // log 留痕
  await service.pushMessage({
    messageType: 'log.env_ready', factKey: `log:env-ready:${ticketId}`, ticketId, detail: '环境就绪', title: 'log 留痕', actor: 'host',
  })
  // user 已关闭：无 openQuestion 的 question 事实会被 reconcile 关闭（question_answered）
  await service.pushMessage({
    messageType: 'user.question', factKey: `ticket:${ticketId}:question:closed-q`,
    ticketId, detail: '等待用户决策：已过期问题', actor: 'host',
  })
  await service.reconcileMessages()
  routes = new Map()
  const ctx = {
    connection: { fetch: { register(route: Route) { routes.set(route.path, route) } } },
  }
  apply(ctx as never, { root })
  await new Promise((resolve) => setTimeout(resolve, 80))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('#130 审查 F2：state API 所有视图只返回 user pending', () => {
  it('默认视图只返回 user pending，不含 main/log/已关闭', async () => {
    const { state } = await call('/api/alflow/state')
    expect(state.inbox?.map((e) => e.messageType)).toEqual(['user.review'])
  })

  it('view=notify 裁剪已移除（#131）：回退默认视图，仍只返回 user pending', async () => {
    const { state } = await call('/api/alflow/state?view=notify')
    expect(state.inbox?.map((e) => e.messageType)).toEqual(['user.review'])
    expect(state.inbox?.every((e) => e.recipient === 'user' && e.status === 'pending')).toBe(true)
    expect(state.inbox?.some((e) => e.recipient === 'main' || e.recipient === 'log')).toBe(false)
  })

  it('view=board（带 projectId）同样只返回 user pending；revision 命中时 unchanged', async () => {
    const first = await call(`/api/alflow/state?view=board&projectId=${projectId}`)
    expect(first.state.inbox?.map((e) => e.messageType)).toEqual(['user.review'])
    const second = await call(`/api/alflow/state?view=board&projectId=${projectId}&revision=${first.revision}`)
    expect(second).toMatchObject({ revision: first.revision })
  })
})
