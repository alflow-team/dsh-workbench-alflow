// 执行模式属于 Agent 决策：系统不按节点标题、action 或角色自动猜测。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = {
  templateId: 't-agent-mode',
  name: 'agent-owned mode flow',
  version: '1',
  steps: [
    { id: 'req-review', title: '需求评审', action: '写 PRD 并评审', requiresWorktree: true },
    { id: 'ui-design', title: 'UI/UX 设计', action: '输出高保真设计', requiresWorktree: true },
    { id: 'dev-frontend', title: '前端开发', action: '实现页面', requiresWorktree: true },
    { id: 'code-review', title: '代码审查', action: '审查代码', requiresWorktree: true },
  ],
  edges: [
    { from: 'req-review', to: 'ui-design' },
    { from: 'ui-design', to: 'dev-frontend' },
    { from: 'dev-frontend', to: 'code-review' },
  ],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string
let ticketId: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-agent-mode-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(flow)
  const project = await service.createProject({ name: 'P', defaultWorkflowId: 't-agent-mode' })
  projectId = project.id
  const ticket = await service.createTicket({ projectId, title: '登录页' })
  ticketId = ticket.id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('执行模式由 Agent 显式选择', () => {
  it('需求、设计、评审和开发节点都不会再被标题或 action 自动设成 plan/goal', async () => {
    const first = await service.dispatch({ ticketId, nodeId: 'req-review', orchestratorSessionId: 'main-1' })
    expect(first.ticket.execMode).toBeUndefined()
    const second = await service.dispatch({ ticketId, nodeId: 'ui-design', orchestratorSessionId: 'main-1' })
    expect(second.ticket.execMode).toBeUndefined()
    const third = await service.dispatch({ ticketId, nodeId: 'dev-frontend', orchestratorSessionId: 'main-1' })
    expect(third.ticket.execMode).toBeUndefined()
    const state = (await service.read()).state
    expect(state.activities.filter((item) => item.ticketId === ticketId && item.type === 'mode')).toEqual([])
  })

  it('main 显式传 goal 和目标时，原样保存并记录为 main 的选择', async () => {
    const result = await service.dispatch({
      ticketId,
      nodeId: 'ui-design',
      orchestratorSessionId: 'main-1',
      actor: 'main',
      execMode: 'goal',
      execObjective: '完成官网六页高保真设计、截图与设计规范，所有产出写入任务 worktree。',
    })
    expect(result.ticket).toMatchObject({
      execMode: 'goal',
      execObjective: '完成官网六页高保真设计、截图与设计规范，所有产出写入任务 worktree。',
    })
    const activity = (await service.read()).state.activities.find((item) =>
      item.ticketId === ticketId && item.type === 'mode')
    expect(activity).toMatchObject({
      actor: 'main',
      text: '执行模式：目标模式；目标：完成官网六页高保真设计、截图与设计规范，所有产出写入任务 worktree。',
    })
  })

  it('宿主队列保留 Agent 显式选择的模式和目标，后续 worker 可按原选择派发', async () => {
    // #41 B2：只能对票当前节点入队（这里是 req-review）；对别的节点会被 node_not_current 拒绝。
    const queued = await service.queueDispatch({
      ticketId,
      nodeId: 'req-review',
      orchestratorSessionId: 'main-1',
      actor: 'main',
      execMode: 'goal',
      execObjective: '完成可执行的设计修订并验证全部页面状态。',
    })
    expect(queued.queued).toBe(true)
    const obligation = (await service.read()).state.obligations?.find((item) => item.dedupeKey === queued.dedupeKey)
    expect(obligation).toMatchObject({
      execMode: 'goal',
      execObjective: '完成可执行的设计修订并验证全部页面状态。',
    })
  })

  it('不传模式时沿用任务当前显式模式；goalObjective 必须和 goal 一起使用', async () => {
    await service.setTicketMode(ticketId, 'goal', 'main', '由 main 根据本次任务定义的明确目标。')
    const dispatched = await service.dispatch({ ticketId, nodeId: 'req-review', orchestratorSessionId: 'main-1' })
    expect(dispatched.ticket.execMode).toBe('goal')
    expect(dispatched.ticket.execObjective).toBe('由 main 根据本次任务定义的明确目标。')

    await expect(service.dispatch({
      ticketId,
      nodeId: 'ui-design',
      execMode: 'plan',
      execObjective: '不应接受的 objective',
    })).rejects.toMatchObject({ code: 'goal_objective_requires_goal', status: 422 })
    await expect(service.setTicketMode(ticketId, 'goal', 'main'))
      .rejects.toMatchObject({ code: 'goal_objective_required', status: 422 })
    await expect(service.setTicketMode(ticketId, 'plan', 'main', '不应接受的 objective'))
      .rejects.toMatchObject({ code: 'goal_objective_requires_goal', status: 422 })
  })
})

describe('流程节点语义只认结构化字段', () => {
  it('自定义用户确认节点进入后是 waiting_human，不依赖 user-acceptance 这个固定 ID', async () => {
    await service.importWorkflow({
      templateId: 't-custom-gate',
      name: '自定义确认流程',
      version: '1',
      steps: [
        { id: 'intake', title: '接单' },
        { id: 'boss-signoff', title: '自定义确认', approvalBy: 'user', gate: true },
      ],
      edges: [{ from: 'intake', to: 'boss-signoff' }],
    })
    const project = await service.createProject({ name: '自定义门禁', defaultWorkflowId: 't-custom-gate' })
    const ticket = await service.createTicket({ projectId: project.id, title: '等待老板确认' })
    const moved = await service.moveTicket({
      ticketId: ticket.id,
      to: 'boss-signoff',
      actor: 'main',
      mainOverrideReason: '这是仅验证自定义用户门禁状态的结构化测试，用户已在会话里确认。',
    })
    expect(moved.ticket.status).toBe('boss-signoff')
    expect(moved.ticket.executionState).toBe('waiting_human')
  })

  it('自定义正式发布节点确认目标 live 时只认 deploymentScope / release 字段', async () => {
    await service.importWorkflow({
      templateId: 't-custom-release',
      name: '自定义发布流程',
      version: '1',
      steps: [
        {
          id: 'ship-to-users',
          title: '交付到用户',
          evidence: 'release',
          deploymentScope: 'production',
          requiresReleaseApproval: true,
          requiresReleaseLive: true,
        },
      ],
      edges: [],
    })
    const project = await service.createProject({ name: '自定义发布', defaultWorkflowId: 't-custom-release' })
    const ticket = await service.createTicket({ projectId: project.id, title: '确认商店发布' })
    await store.update((state) => {
      const current = state.tickets.find((item) => item.id === ticket.id)!
      current.release = {
        plan: {
          id: 'plan-1',
          commit: 'abc123',
          hash: 'hash-1',
          createdAt: 1,
          targets: [{
            targetId: 'store-app',
            kind: 'android',
            label: 'App',
            environment: 'production',
            releaseMode: 'store',
            commit: 'abc123',
          }],
        },
        execution: {
          planId: 'plan-1',
          planHash: 'hash-1',
          status: 'waiting_external',
          startedAt: 1,
          targets: [{ targetId: 'store-app', status: 'waiting_external', at: 1 }],
        },
      }
    })
    const confirmed = await service.confirmReleaseTarget(ticket.id, 'store-app', 'live', '商店已上架')
    expect(confirmed.release?.execution).toMatchObject({
      status: 'live',
      targets: [{ targetId: 'store-app', status: 'live' }],
    })
  })
})

describe('默认模式不空转', () => {
  it('会话没开 plan / 没 active goal：不发 /plan off，记 noop', async () => {
    const { applyModeToTicket } = await import('../src/host/ticket-session')
    const ticket = await service.createTicket({ projectId, title: 'x' })
    await service.recordNodeSession(ticket.id, 'req-review', { agentName: 'a', sessionId: 's-1', round: 1 })
    await service.setTicketMode(ticket.id, 'default')
    const commands = {
      lines: [] as string[],
      execute: async (_a: unknown, line: string) => {
        commands.lines.push(line)
        return { commandId: 'c', result: { kind: 'success' as const, text: 'ok' } }
      },
    }
    const ctx = {
      get: (name: string) =>
        name === 'agents' ? { get: () => ({ id: 's-1', status: 'idle', steer() {}, followup() {} }) }
          : name === 'commands' ? commands
            : name === 'goals' ? { get: () => undefined }
              : name === 'sessionQuery' ? { readSession: async () => ({ events: [{ type: 'plan/mode', data: { active: false } }] }) }
                : undefined,
    }
    const applied = await applyModeToTicket({ service, ctx } as never, { ticketId: ticket.id, force: true })
    expect(applied[0]?.application).toMatchObject({ ok: true, result: 'noop' })
    expect(commands.lines).toEqual([])
  })
})
