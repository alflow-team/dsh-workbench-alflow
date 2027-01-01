// 换流程迁移（#33 A）：
// - 服务层 migrateTicketWorkflow：每条拒绝条件（失败时票完全不变）、快照替换、保留字段、活动流、调用方归属、幂等；
// - 只读建议 suggestTicketWorkflowMigration：同名节点建议 / 需要人工指定目标节点 / blockers 预检 / 不写任何东西；
// - 工具层 alflow_migrate_ticket_workflow / alflow_suggest_workflow_migration：必传调用会话 id、归属校验、描述口径。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { ALFLOW_TOOLS, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import { WORK_OBLIGATION_ENGINE_VERSION, type Ticket, type WorkflowDef } from '../src/domain/types'
import { seedOwnerTicket } from './helpers/owners'

type AnyTool = { name: string; description?: string; parameters?: unknown; execute(args: any, exec: any): Promise<any> }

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

/** 旧流程：多一个 legacy-only 节点（目标流程里没有），用来验证「旧节点名保留」。 */
const legacyFlow: WorkflowDef = {
  templateId: 'software-dev-standard',
  name: '旧流程',
  version: '1',
  steps: [
    { id: 'req-review', title: '需求评审', assigneeRole: 'product_manager' },
    { id: 'code-review', title: '代码审查', assigneeRole: 'code_reviewer' },
    { id: 'qa-testing', title: '测试', assigneeRole: 'tester' },
    { id: 'user-acceptance', title: '用户验收', approvalBy: 'user' },
    { id: 'merge', title: '合并', assigneeRole: 'developer' },
    { id: 'legacy-only', title: '旧流程专属' },
  ],
  edges: [
    { from: 'req-review', to: 'code-review' },
    { from: 'code-review', to: 'qa-testing' },
    { from: 'qa-testing', to: 'user-acceptance' },
    { from: 'user-acceptance', to: 'merge' },
    { from: 'merge', to: 'legacy-only' },
    { from: 'legacy-only', to: 'done' },
  ],
}

/** 新流程：与旧流程同名节点少一个（legacy-only），并声明完成方式。 */
const reqFlow: WorkflowDef = {
  templateId: 'req-flow',
  name: '新流程',
  version: '2',
  steps: [
    { id: 'req-review', title: '需求评审', assigneeRole: 'product_manager' },
    { id: 'code-review', title: '代码审查', assigneeRole: 'code_reviewer' },
    { id: 'qa-testing', title: '测试' },
    { id: 'user-acceptance', title: '用户验收', approvalBy: 'user' },
    { id: 'merge', title: '合并' },
  ],
  edges: [
    { from: 'req-review', to: 'code-review' },
    { from: 'code-review', to: 'qa-testing' },
    { from: 'qa-testing', to: 'user-acceptance' },
    { from: 'user-acceptance', to: 'merge' },
    { from: 'merge', to: 'done' },
  ],
  completionModes: [{ id: 'released', name: '已上线', requiresVersion: true }],
}

/** 存在但项目没登记的流程：用来区分 workflow_not_found 与 workflow_not_registered。 */
const unregisteredFlow: WorkflowDef = {
  templateId: 'other-flow',
  name: '没登记的流程',
  version: '1',
  steps: [{ id: 'only', title: '唯一节点' }],
  edges: [],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let tools: FakeTools
let projectId: string
let otherProjectId: string
let clock: number

const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })
const tool = (name: (typeof ALFLOW_TOOLS)[number]) => {
  const t = tools.registered.get(name)
  if (!t) throw new Error(`tool not registered: ${name}`)
  return t
}
const readTicket = async (id: string) => (await service.read()).state.tickets.find((t) => t.id === id)!
const readActivities = async (id: string) => (await service.read()).state.activities.filter((a) => a.ticketId === id)

/** 建一张旧流程票并直接摆到指定节点（fixture：绕过流转边，聚焦迁移本身）。 */
const legacyTicketAt = async (nodeId: string, patch: (ticket: Ticket) => void = () => undefined): Promise<string> => {
  const ticket = await service.createTicket({ creatorSessionId: 'main-p', projectId, title: `旧票@${nodeId}`, workflowId: 'software-dev-standard' })
  await store.update((state) => {
    const current = state.tickets.find((t) => t.id === ticket.id)!
    current.status = nodeId
    patch(current)
  })
  return ticket.id
}

const settledRound = {
  nodeId: 'req-review',
  agentName: 't-1-req-review-1',
  sessionId: 'child-settled',
  startedAt: 1,
  finishedAt: 2,
  round: 1,
  state: 'settled' as const,
  summary: '需求评审通过',
}

const runningRound = {
  agentName: 't-1-code-review-1',
  sessionId: 'child-running',
  startedAt: 3,
  round: 1,
  state: 'running' as const,
}

/** 拒绝时票、活動、store revision 都必须完全不变。 */
const expectRejectedUnchanged = async (ticketId: string, code: string, run: () => Promise<unknown>) => {
  const before = await readTicket(ticketId)
  const activitiesBefore = await readActivities(ticketId)
  const revisionBefore = (await service.read()).revision
  await expect(run()).rejects.toMatchObject({ code })
  expect(await readTicket(ticketId)).toEqual(before)
  expect(await readActivities(ticketId)).toEqual(activitiesBefore)
  expect((await service.read()).revision).toBe(revisionBefore)
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-migrate-'))
  clock = 1_000
  store = createStore(root)
  service = new WorkbenchService(store, () => clock++)
  await service.importWorkflow(legacyFlow)
  await service.importWorkflow(reqFlow)
  await service.importWorkflow(unregisteredFlow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 'software-dev-standard' })).id
  await service.setProjectWorkflows({ projectId, workflowIds: ['software-dev-standard', 'req-flow'] })
  otherProjectId = (await service.createProject({ name: 'Q', defaultWorkflowId: 'software-dev-standard' })).id
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(['main-p', 'main-q', 'bound-p', 'bound-q', 'stranger']))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('换流程迁移：成功路径', () => {
  it('快照换成目标模板、当前节点 / 版本 / needsMapping 更新；轮次历史、worktree、合并 / 验收 / 发布记录、完成方式、旧节点名保留', async () => {
    const ticketId = await legacyTicketAt('code-review', (t) => {
      t.needsMapping = true
      t.legacyStepLabels = { 'legacy-only': '旧流程专属（历史标签）' }
      t.nodeHistory = [settledRound]
      t.nodeSessions = { 'req-review': { ...settledRound } }
      t.worktree = { path: '/tmp/wt/t-1', branch: 'alflow/t-1', base: 'main' }
      t.repositoryWorktrees = { sub: { path: '/tmp/wt/t-1/sub', branch: 'alflow/t-1', base: 'main' } }
      t.mergedAt = 5
      t.mergedRev = 'abc1234'
      t.repositoryMerges = { sub: { mergedRev: 'def5678', mergedAt: 6, pushed: true, backupRef: 'refs/alflow/pre-merge/t-1' } }
      t.acceptance = { decision: 'accepted', commit: 'abc1234', decidedBy: 'user', decidedAt: 7 }
      t.releaseRecord = { version: '1.36.30', at: 8 }
      t.completion = { modeId: 'released', modeName: '已上线', version: '1.36.30', at: 9 }
    })
    const before = await readTicket(ticketId)
    expect(before.workflowCompletionModes).toBeUndefined()

    const { ticket, activity } = await service.migrateTicketWorkflow(
      ticketId,
      { targetWorkflowId: 'req-flow', targetNodeId: 'code-review', reason: '旧流程在本项目退役' },
      'main-p',
    )

    // 快照替换：全部来自目标模板。
    expect(ticket.workflowId).toBe('req-flow')
    expect(ticket.workflowVersion).toBe('2')
    expect(ticket.workflowSteps).toEqual(reqFlow.steps)
    // #112：票的路线会重新收敛到新快照的边上（selected 是路线标记，不是模板字段）。
    expect(ticket.workflowEdges.map(({ selected: _selected, ...edge }) => edge)).toEqual(reqFlow.edges)
    expect(ticket.workflowCompletionModes).toEqual([{ id: 'released', name: '已上线', requiresVersion: true }])
    expect(ticket.status).toBe('code-review')
    expect(ticket.needsMapping).toBe(false)
    expect(ticket.version).toBe(before.version + 1)

    // 保留：节点轮次历史 / 已结算轮次 / worktree / 合并 / 验收 / 发布 / 完成方式 / 旧节点名。
    expect(ticket.nodeHistory).toEqual(before.nodeHistory)
    expect(ticket.nodeSessions).toEqual(before.nodeSessions)
    expect(ticket.worktree).toEqual(before.worktree)
    expect(ticket.repositoryWorktrees).toEqual(before.repositoryWorktrees)
    expect(ticket.mergedAt).toBe(before.mergedAt)
    expect(ticket.mergedRev).toBe(before.mergedRev)
    expect(ticket.repositoryMerges).toEqual(before.repositoryMerges)
    expect(ticket.acceptance).toEqual(before.acceptance)
    expect(ticket.releaseRecord).toEqual(before.releaseRecord)
    expect(ticket.completion).toEqual(before.completion)
    // 已有标签不覆盖；只补目标流程里不存在的旧节点名。
    expect(ticket.legacyStepLabels).toEqual({ 'legacy-only': '旧流程专属（历史标签）' })

    // 落盘后仍然一致（不是只在返回值里对）。
    const after = await readTicket(ticketId)
    expect(after.workflowId).toBe('req-flow')
    expect(after.workflowSteps.map((s) => s.id)).toEqual(['req-review', 'code-review', 'qa-testing', 'user-acceptance', 'merge'])
    expect(after.status).toBe('code-review')
    expect(after.nodeHistory).toEqual(before.nodeHistory)
    expect(after.worktree).toEqual(before.worktree)

    // 活动流：原流程 → 目标流程、原节点 → 目标节点、理由、调用方来源。
    expect(activity.type).toBe('transition')
    expect(activity.from).toBe('code-review')
    expect(activity.to).toBe('code-review')
    expect(activity.actorSessionId).toBe('main-p')
    expect(activity.text).toContain('换流程迁移')
    expect(activity.text).toContain('旧流程')
    expect(activity.text).toContain('software-dev-standard')
    expect(activity.text).toContain('新流程')
    expect(activity.text).toContain('req-flow')
    expect(activity.text).toContain('节点 code-review → code-review')
    expect(activity.text).toContain('理由：旧流程在本项目退役')
    expect(activity.text).toContain('由票 #1 的 owner 会话 main-p 发起')
  })

  it('目标节点显式指定：负责角色跟着目标节点走；旧节点名补记；旧节点待办收口', async () => {
    const ticketId = await legacyTicketAt('legacy-only', (t) => {
      t.assigneeRole = 'developer'
    })
    // fixture：旧节点上一个待派发项、目标节点上一个待派发项。
    await store.update((state) => {
      state.obligations ??= []
      for (const nodeId of ['legacy-only', 'merge']) {
        state.obligations!.push({
          id: `ob-${nodeId}`,
          dedupeKey: `dispatch:${ticketId}:${nodeId}:fixture`,
          engineVersion: WORK_OBLIGATION_ENGINE_VERSION,
          ticketId,
          projectId,
          nodeId,
          kind: 'dispatch',
          state: 'pending',
          reason: 'fixture',
          attempts: 0,
          availableAt: 1,
          createdAt: 1,
          updatedAt: 1,
        })
      }
    })
    const { ticket, activity } = await service.migrateTicketWorkflow(
      ticketId,
      { targetWorkflowId: 'req-flow', targetNodeId: 'merge', reason: '迁到新流程的合并节点' },
      'main-p',
    )
    expect(ticket.status).toBe('merge')
    // 目标模板的 merge 没有配角色：保留当前角色；legacy-only 在目标流程里不存在 → 补记旧节点名。
    expect(ticket.assigneeRole).toBe('developer')
    expect(ticket.legacyStepLabels).toEqual({ 'legacy-only': '旧流程专属' })
    expect(activity.text).toContain('节点 legacy-only → merge')
    // 旧节点上的待办随迁移收口；目标节点上的不动。
    const obligations = (await service.read()).state.obligations ?? []
    expect(obligations.find((o) => o.id === 'ob-legacy-only')?.state).toBe('done')
    expect(obligations.find((o) => o.id === 'ob-merge')?.state).toBe('pending')
  })

  it('负责角色按目标节点同步，并在活动里留痕', async () => {
    const ticketId = await legacyTicketAt('merge', (t) => {
      t.assigneeRole = 'developer'
    })
    const { ticket, activity } = await service.migrateTicketWorkflow(
      ticketId,
      { targetWorkflowId: 'req-flow', targetNodeId: 'code-review' },
      'main-p',
    )
    expect(ticket.assigneeRole).toBe('code_reviewer')
    expect(activity.text).toContain('负责角色 developer → code_reviewer')
  })

  it('#56 blocked 的票可以迁移：保持 blocked，按 blockedFrom → 目标节点映射来源，waitReason / autoAdvance 不动', async () => {
    const ticketId = await legacyTicketAt('blocked', (t) => {
      t.blockedFrom = 'code-review'
      t.waitReason = 'waiting_human'
      t.autoAdvance = { fromNodeId: 'code-review', toNodeId: 'qa-testing', at: 1, deadlineAt: 2 }
      t.executionState = 'blocked'
    })
    const { ticket, activity } = await service.migrateTicketWorkflow(
      ticketId,
      { targetWorkflowId: 'req-flow', targetNodeId: 'user-acceptance' },
      'main-p',
    )
    expect(ticket.status).toBe('blocked')
    expect(ticket.blockedFrom).toBe('user-acceptance')
    expect(ticket.waitReason).toBe('waiting_human')
    expect(ticket.autoAdvance).toEqual({ fromNodeId: 'code-review', toNodeId: 'qa-testing', at: 1, deadlineAt: 2 })
    expect(ticket.executionState).toBe('blocked')
    expect(ticket.workflowId).toBe('req-flow')
    expect(ticket.workflowRevision).toBe(1)
    expect(ticket.needsMapping).toBe(false)
    expect(activity.from).toBe('blocked')
    expect(activity.to).toBe('blocked')
    expect(activity.text).toContain('阻塞票')
    expect(activity.text).toContain('来源节点 code-review → user-acceptance')
  })

  it('幂等：重复迁移到同一流程同一节点不产生第二条活动，也不改票', async () => {
    const ticketId = await legacyTicketAt('qa-testing')
    await service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'req-flow', targetNodeId: 'qa-testing' }, 'main-p')
    const activitiesAfterFirst = await readActivities(ticketId)
    const ticketAfterFirst = await readTicket(ticketId)
    expect(activitiesAfterFirst.filter((a) => a.text.includes('换流程迁移'))).toHaveLength(1)

    await expectRejectedUnchanged(ticketId, 'same_workflow', () =>
      service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'req-flow', targetNodeId: 'qa-testing' }, 'main-p'),
    )
    expect(await readActivities(ticketId)).toEqual(activitiesAfterFirst)
    expect(await readTicket(ticketId)).toEqual(ticketAfterFirst)
  })

  it('服务层不传 actorSessionId 时不做归属校验，活动里也不带来源（宿主面板 / 服务层直调口径）', async () => {
    const ticketId = await legacyTicketAt('merge')
    const { ticket, activity } = await service.migrateTicketWorkflow(ticketId, {
      targetWorkflowId: 'req-flow',
      targetNodeId: 'merge',
    })
    expect(ticket.workflowId).toBe('req-flow')
    expect(activity.actorSessionId).toBeUndefined()
    expect(activity.text).not.toContain('发起')
  })
})

describe('换流程迁移：拒绝条件（失败时票完全不变）', () => {
  it('票已归档 → ticket_archived', async () => {
    // 归档票不算项目归属来源；另建一张 live 票让 main-p 仍具备该项目 owner 身份，才能走到 ticket_archived 判定。
    await seedOwnerTicket(service, projectId, 'main-p')
    const ticketId = await legacyTicketAt('code-review', (t) => {
      t.archived = true
    })
    await expectRejectedUnchanged(ticketId, 'ticket_archived', () =>
      service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'req-flow', targetNodeId: 'code-review' }, 'main-p'),
    )
  })

  it('终态 done / cancelled → final_status', async () => {
    for (const status of ['done', 'cancelled'] as const) {
      const ticketId = await legacyTicketAt(status)
      await expectRejectedUnchanged(ticketId, 'final_status', () =>
        service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'req-flow', targetNodeId: 'merge' }, 'main-p'),
      )
    }
  })

  it('当前节点有未结算轮次 → node_round_open', async () => {
    const ticketId = await legacyTicketAt('code-review', (t) => {
      t.nodeSessions = { 'code-review': { ...runningRound } }
    })
    await expectRejectedUnchanged(ticketId, 'node_round_open', () =>
      service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'req-flow', targetNodeId: 'code-review' }, 'main-p'),
    )
  })

  it('已结算 / 已中断 / 已取代的轮次不算未结算', async () => {
    const settled = await legacyTicketAt('code-review', (t) => {
      t.nodeSessions = { 'code-review': { ...runningRound, finishedAt: 4, state: 'settled' } }
    })
    await expect(
      service.migrateTicketWorkflow(settled, { targetWorkflowId: 'req-flow', targetNodeId: 'code-review' }, 'main-p'),
    ).resolves.toMatchObject({ ticket: { workflowId: 'req-flow' } })

    const interrupted = await legacyTicketAt('code-review', (t) => {
      t.nodeSessions = { 'code-review': { ...runningRound, interruptedAt: 4, state: 'interrupted' } }
    })
    await expect(
      service.migrateTicketWorkflow(interrupted, { targetWorkflowId: 'req-flow', targetNodeId: 'code-review' }, 'main-p'),
    ).resolves.toMatchObject({ ticket: { workflowId: 'req-flow' } })

    const superseded = await legacyTicketAt('code-review', (t) => {
      t.nodeSessions = { 'code-review': { ...runningRound, supersededAt: 4, state: 'superseded' } }
    })
    await expect(
      service.migrateTicketWorkflow(superseded, { targetWorkflowId: 'req-flow', targetNodeId: 'code-review' }, 'main-p'),
    ).resolves.toMatchObject({ ticket: { workflowId: 'req-flow' } })
  })

  it('目标流程就是当前流程 → same_workflow', async () => {
    const ticketId = await legacyTicketAt('code-review')
    await expectRejectedUnchanged(ticketId, 'same_workflow', () =>
      service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'software-dev-standard', targetNodeId: 'merge' }, 'main-p'),
    )
  })

  it('目标模板不存在 → workflow_not_found；存在但项目没登记 → workflow_not_registered', async () => {
    const ticketId = await legacyTicketAt('code-review')
    await expectRejectedUnchanged(ticketId, 'workflow_not_found', () =>
      service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'no-such-flow', targetNodeId: 'merge' }, 'main-p'),
    )
    await expectRejectedUnchanged(ticketId, 'workflow_not_registered', () =>
      service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'other-flow', targetNodeId: 'only' }, 'main-p'),
    )
    // 登记之后同一张票就能迁了（拒绝不是永久的）。
    await service.setProjectWorkflows({ projectId, workflowIds: ['software-dev-standard', 'req-flow', 'other-flow'] })
    await expect(
      service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'other-flow', targetNodeId: 'only' }, 'main-p'),
    ).resolves.toMatchObject({ ticket: { workflowId: 'other-flow', status: 'only' } })
  })

  it('目标节点不在目标模板里 / 不传目标节点 → unknown_target（不自动映射）', async () => {
    const ticketId = await legacyTicketAt('legacy-only')
    // legacy-only 在旧流程里有、在目标流程里没有：必须拒绝，不能悄悄落到同名或入口节点。
    await expectRejectedUnchanged(ticketId, 'unknown_target', () =>
      service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'req-flow', targetNodeId: 'legacy-only' }, 'main-p'),
    )
    await expectRejectedUnchanged(ticketId, 'unknown_target', () =>
      service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'req-flow', targetNodeId: '' }, 'main-p'),
    )
    // 系统态不是模板节点，不能作为迁移目标。
    await expectRejectedUnchanged(ticketId, 'unknown_target', () =>
      service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'req-flow', targetNodeId: 'done' }, 'main-p'),
    )
  })

  it('调用方不是该项目 main 会话 / 绑在别的项目票上的会话 → workflow_caller_project_mismatch', async () => {
    const ticketId = await legacyTicketAt('code-review')
    const otherTicket = await service.createTicket({ creatorSessionId: 'main-q', projectId: otherProjectId, title: 'Q 的票' })
    await service.bindSession(otherTicket.id, 'bound-q', { hostAuthorized: true })
    for (const sessionId of ['main-q', 'bound-q', 'stranger']) {
      await expectRejectedUnchanged(ticketId, 'workflow_caller_project_mismatch', () =>
        service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'req-flow', targetNodeId: 'code-review' }, sessionId),
      )
    }
  })

  it('被取代轮次的会话不能发起迁移 → round_superseded', async () => {
    const ticketId = await legacyTicketAt('code-review', (t) => {
      t.nodeHistory = [settledRound]
    })
    await expectRejectedUnchanged(ticketId, 'round_superseded', () =>
      service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'req-flow', targetNodeId: 'code-review' }, 'child-settled'),
    )
  })
})

describe('换流程迁移：调用方归属放行', () => {
  it('项目 main 会话与绑定在该项目票上的编排会话都能迁移，活动里记来源', async () => {
    const viaMain = await legacyTicketAt('code-review')
    const mainResult = await service.migrateTicketWorkflow(
      viaMain,
      { targetWorkflowId: 'req-flow', targetNodeId: 'code-review' },
      'main-p',
    )
    expect(mainResult.activity.text).toContain('由票 #1 的 owner 会话 main-p 发起')

    const viaBound = await legacyTicketAt('merge')
    await service.bindSession(viaBound, 'bound-p', { hostAuthorized: true })
    const boundResult = await service.migrateTicketWorkflow(
      viaBound,
      { targetWorkflowId: 'req-flow', targetNodeId: 'merge' },
      'bound-p',
    )
    expect(boundResult.ticket.workflowId).toBe('req-flow')
    expect(boundResult.activity.actorSessionId).toBe('bound-p')
    expect(boundResult.activity.text).toMatch(/由票 #\d+ 的 owner 会话 bound-p 发起/)
  })
})

describe('换流程迁移：只读建议', () => {
  it('目标模板有同名节点：给建议但不执行', async () => {
    const ticketId = await legacyTicketAt('code-review')
    const revisionBefore = (await service.read()).revision
    const suggestion = await service.suggestTicketWorkflowMigration(ticketId, 'req-flow', 'main-p')
    expect(suggestion.suggestedNodeId).toBe('code-review')
    expect(suggestion.requiresManualTarget).toBe(false)
    expect(suggestion.canMigrate).toBe(true)
    expect(suggestion.blockers).toEqual([])
    expect(suggestion.currentWorkflowId).toBe('software-dev-standard')
    expect(suggestion.targetWorkflowId).toBe('req-flow')
    expect(suggestion.targetRegistered).toBe(true)
    expect(suggestion.candidates.map((c) => c.nodeId)).toEqual(['req-review', 'code-review', 'qa-testing', 'user-acceptance', 'merge'])
    expect(suggestion.candidates.filter((c) => c.sameId).map((c) => c.nodeId)).toEqual(['code-review'])
    expect(suggestion.message).toContain('建议')
    // 只读：不写任何东西。
    expect((await service.read()).revision).toBe(revisionBefore)
    expect((await readTicket(ticketId)).workflowId).toBe('software-dev-standard')
  })

  it('目标模板没有同名节点：明确返回「需要人工指定目标节点」', async () => {
    const ticketId = await legacyTicketAt('legacy-only')
    const suggestion = await service.suggestTicketWorkflowMigration(ticketId, 'req-flow', 'main-p')
    expect(suggestion.suggestedNodeId).toBeNull()
    expect(suggestion.requiresManualTarget).toBe(true)
    expect(suggestion.message).toContain('需要人工指定目标节点')
    expect(suggestion.message).toContain('legacy-only')
  })

  it('#56 票停在系统态（blocked）：按 blockedFrom 匹配目标模板同名节点并给建议', async () => {
    const ticketId = await legacyTicketAt('blocked', (t) => {
      t.blockedFrom = 'code-review'
    })
    const suggestion = await service.suggestTicketWorkflowMigration(ticketId, 'req-flow', 'main-p')
    expect(suggestion.currentNodeId).toBe('code-review')
    expect(suggestion.suggestedNodeId).toBe('code-review')
    expect(suggestion.requiresManualTarget).toBe(false)
    expect(suggestion.message).toContain('阻塞票迁移后保持阻塞')
  })

  it('blockers 与迁移拒绝码同口径', async () => {
    const open = await legacyTicketAt('code-review', (t) => {
      t.nodeSessions = { 'code-review': { ...runningRound } }
    })
    expect((await service.suggestTicketWorkflowMigration(open, 'req-flow', 'main-p')).blockers.map((b) => b.code)).toEqual([
      'node_round_open',
    ])

    const same = await legacyTicketAt('code-review')
    expect((await service.suggestTicketWorkflowMigration(same, 'software-dev-standard', 'main-p')).blockers.map((b) => b.code)).toEqual([
      'same_workflow',
    ])

    const unregistered = await legacyTicketAt('code-review')
    expect((await service.suggestTicketWorkflowMigration(unregistered, 'other-flow', 'main-p')).blockers.map((b) => b.code)).toEqual([
      'workflow_not_registered',
    ])

    const missing = await legacyTicketAt('code-review')
    const missingSuggestion = await service.suggestTicketWorkflowMigration(missing, 'no-such-flow', 'main-p')
    expect(missingSuggestion.blockers.map((b) => b.code)).toEqual(['workflow_not_found'])
    expect(missingSuggestion.requiresManualTarget).toBe(true)

    const archived = await legacyTicketAt('code-review', (t) => {
      t.archived = true
    })
    expect((await service.suggestTicketWorkflowMigration(archived, 'req-flow', 'main-p')).blockers.map((b) => b.code)).toEqual([
      'ticket_archived',
    ])

    const finished = await legacyTicketAt('done')
    expect((await service.suggestTicketWorkflowMigration(finished, 'req-flow', 'main-p')).blockers.map((b) => b.code)).toEqual([
      'final_status',
    ])
  })

  it('只读建议同样按项目归属校验调用方', async () => {
    const ticketId = await legacyTicketAt('code-review')
    await expect(service.suggestTicketWorkflowMigration(ticketId, 'req-flow', 'main-q')).rejects.toMatchObject({
      code: 'workflow_caller_project_mismatch',
    })
    await expect(service.suggestTicketWorkflowMigration(ticketId, 'req-flow', 'stranger')).rejects.toMatchObject({
      code: 'workflow_caller_project_mismatch',
    })
    // 服务层不传会话 id 时不做归属校验（#18 口径）。
    await expect(service.suggestTicketWorkflowMigration(ticketId, 'req-flow')).resolves.toMatchObject({ canMigrate: true })
  })
})

describe('换流程迁移：工具层', () => {
  it('main 用 alflow_migrate_ticket_workflow 迁移；返回迁移后的票与活动', async () => {
    const ticketId = await legacyTicketAt('user-acceptance')
    const result = await tool('alflow_migrate_ticket_workflow').execute(
      { ticketId, targetWorkflowId: 'req-flow', targetNodeId: 'user-acceptance', reason: '旧流程退役' },
      exec('main-p'),
    )
    expect(result.ok).toBe(true)
    expect(result.ticket).toMatchObject({ id: ticketId, workflowId: 'req-flow', status: 'user-acceptance', needsMapping: false })
    expect(result.activity.text).toContain('换流程迁移')
    expect((await readTicket(ticketId)).workflowId).toBe('req-flow')
  })

  it('解析不出调用会话 → workflow_caller_unidentified；非 owner → ticket_not_owner；都不写任何东西', async () => {
    const ticketId = await legacyTicketAt('code-review')
    const before = await readTicket(ticketId)
    const activitiesBefore = await readActivities(ticketId)
    const revisionBefore = (await service.read()).revision

    const anonymous = await tool('alflow_migrate_ticket_workflow').execute(
      { ticketId, targetWorkflowId: 'req-flow', targetNodeId: 'code-review' },
      exec(),
    )
    expect(anonymous).toMatchObject({ ok: false, error: { code: 'workflow_caller_unidentified' } })

    // #142：票级写工具非 owner 一律 ticket_not_owner（含别的项目的会话 / 未拥有该票的会话）。
    const stranger = await tool('alflow_migrate_ticket_workflow').execute(
      { ticketId, targetWorkflowId: 'req-flow', targetNodeId: 'code-review' },
      exec('stranger'),
    )
    expect(stranger).toMatchObject({ ok: false, error: { code: 'ticket_not_owner' } })

    const otherMain = await tool('alflow_migrate_ticket_workflow').execute(
      { ticketId, targetWorkflowId: 'req-flow', targetNodeId: 'code-review' },
      exec('main-q'),
    )
    expect(otherMain).toMatchObject({ ok: false, error: { code: 'ticket_not_owner' } })

    const missingNode = await tool('alflow_migrate_ticket_workflow').execute(
      { ticketId, targetWorkflowId: 'req-flow', targetNodeId: 'legacy-only' },
      exec('main-p'),
    )
    expect(missingNode).toMatchObject({ ok: false, error: { code: 'unknown_target' } })

    expect(await readTicket(ticketId)).toEqual(before)
    expect(await readActivities(ticketId)).toEqual(activitiesBefore)
    expect((await service.read()).revision).toBe(revisionBefore)
  })

  it('alflow_suggest_workflow_migration：只读返回建议；解析不出会话即拒', async () => {
    const ticketId = await legacyTicketAt('qa-testing')
    const ok = await tool('alflow_suggest_workflow_migration').execute({ ticketId, targetWorkflowId: 'req-flow' }, exec('main-p'))
    expect(ok).toMatchObject({ ok: true, suggestedNodeId: 'qa-testing', requiresManualTarget: false, canMigrate: true })
    expect((await readTicket(ticketId)).workflowId).toBe('software-dev-standard')

    const anonymous = await tool('alflow_suggest_workflow_migration').execute({ ticketId, targetWorkflowId: 'req-flow' }, exec())
    expect(anonymous).toMatchObject({ ok: false, error: { code: 'workflow_caller_unidentified' } })

    const otherMain = await tool('alflow_suggest_workflow_migration').execute({ ticketId, targetWorkflowId: 'req-flow' }, exec('main-q'))
    expect(otherMain).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
  })

  it('工具描述写明拒绝条件与「不自动映射节点」；两个工具都在 ALFLOW_TOOLS 里、只给 main 会话', () => {
    expect(ALFLOW_TOOLS).toContain('alflow_migrate_ticket_workflow')
    expect(ALFLOW_TOOLS).toContain('alflow_suggest_workflow_migration')
    const description = tool('alflow_migrate_ticket_workflow').description ?? ''
    expect(description).toContain('不自动映射节点')
    for (const code of [
      'ticket_archived',
      'final_status',
      'node_round_open',
      'same_workflow',
      'workflow_not_found',
      'workflow_not_registered',
      'unknown_target',
      'workflow_caller_project_mismatch',
      'workflow_caller_unidentified',
    ]) {
      expect(description).toContain(code)
    }
    expect(tool('alflow_suggest_workflow_migration').description ?? '').toContain('需要人工指定目标节点')
    // #142：普通会话 guard 放行，写操作在 handler 内按发版票 / 目标票 owner 校验。
    expect(tools.guardFn!({ name: 'alflow_migrate_ticket_workflow', agent: { sessionId: 's-other' } })).toBeUndefined()
    expect(tools.guardFn!({ name: 'alflow_suggest_workflow_migration', agent: { sessionId: 's-other' } })).toBeUndefined()
  })
})

describe('换流程迁移：终态票（allowFinal）', () => {
  it('默认仍被拒：done / cancelled → final_status，票 / 活动 / revision 完全不变', async () => {
    for (const status of ['done', 'cancelled'] as const) {
      const ticketId = await legacyTicketAt(status)
      await expectRejectedUnchanged(ticketId, 'final_status', () =>
        service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'req-flow', targetNodeId: 'merge' }, 'main-p'),
      )
    }
  })

  it('allowFinal=true：只换流程快照，状态保持 done；角色 / 等待态 / 轮次历史 / worktree / 发布记录 / 完成方式一律不动；活动留痕', async () => {
    const ticketId = await legacyTicketAt('done', (t) => {
      t.nodeHistory = [settledRound]
      t.nodeSessions = { 'req-review': { ...settledRound } }
      t.worktree = { path: '/tmp/wt/t-9', branch: 'alflow/t-9', base: 'main' }
      t.mergedAt = 5
      t.mergedRev = 'abc1234'
      t.releaseRecord = { version: '1.36.31', at: 8 }
      t.completion = { modeId: 'released', modeName: '已上线', version: '1.36.31', at: 9 }
      t.assigneeRole = 'developer'
      t.executionState = 'done'
      t.blockedFrom = 'merge'
      t.waitReason = 'waiting_human'
    })
    const before = await readTicket(ticketId)

    const { ticket, activity } = await service.migrateTicketWorkflow(
      ticketId,
      { targetWorkflowId: 'req-flow', allowFinal: true, reason: '旧流程在本项目退役' },
      'main-p',
    )

    // 快照换成目标模板。
    expect(ticket.workflowId).toBe('req-flow')
    expect(ticket.workflowVersion).toBe('2')
    expect(ticket.workflowSteps).toEqual(reqFlow.steps)
    // #112：票的路线会重新收敛到新快照的边上（selected 是路线标记，不是模板字段）。
    expect(ticket.workflowEdges.map(({ selected: _selected, ...edge }) => edge)).toEqual(reqFlow.edges)
    expect(ticket.workflowCompletionModes).toEqual(reqFlow.completionModes)
    expect(ticket.needsMapping).toBe(false)
    expect(ticket.version).toBe(before.version + 1)
    // 状态保持终态；终态票的其余字段一律不动。
    expect(ticket.status).toBe('done')
    expect(ticket.assigneeRole).toBe('developer')
    expect(ticket.executionState).toBe('done')
    expect(ticket.blockedFrom).toBe('merge')
    expect(ticket.waitReason).toBe('waiting_human')
    expect(ticket.nodeHistory).toEqual(before.nodeHistory)
    expect(ticket.nodeSessions).toEqual(before.nodeSessions)
    expect(ticket.worktree).toEqual(before.worktree)
    expect(ticket.mergedAt).toBe(before.mergedAt)
    expect(ticket.mergedRev).toBe(before.mergedRev)
    expect(ticket.releaseRecord).toEqual(before.releaseRecord)
    expect(ticket.completion).toEqual(before.completion)
    // 旧节点名补记（目标流程里没有 legacy-only）。
    expect(ticket.legacyStepLabels).toEqual({ 'legacy-only': '旧流程专属' })

    const after = await readTicket(ticketId)
    expect(after.workflowId).toBe('req-flow')
    expect(after.status).toBe('done')

    expect(activity.type).toBe('transition')
    expect(activity.from).toBe('done')
    expect(activity.to).toBe('done')
    expect(activity.actorSessionId).toBe('main-p')
    expect(activity.text).toContain('终态票')
    expect(activity.text).toContain('状态保持 done')
    expect(activity.text).toContain('理由：旧流程在本项目退役')
    expect(activity.text).toContain('由票 #1 的 owner 会话 main-p 发起')
  })

  it('cancelled 票同样保持 cancelled', async () => {
    const ticketId = await legacyTicketAt('cancelled')
    const { ticket } = await service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'req-flow', allowFinal: true }, 'main-p')
    expect(ticket.workflowId).toBe('req-flow')
    expect(ticket.status).toBe('cancelled')
  })

  it('allowFinal=true 仍受其它拒绝条件约束：同流程 / 模板不存在 / 未登记 / 未知目标节点 / 归档 / 调用方归属', async () => {
    const same = await legacyTicketAt('done')
    await expectRejectedUnchanged(same, 'same_workflow', () =>
      service.migrateTicketWorkflow(same, { targetWorkflowId: 'software-dev-standard', allowFinal: true }, 'main-p'),
    )
    const missing = await legacyTicketAt('done')
    await expectRejectedUnchanged(missing, 'workflow_not_found', () =>
      service.migrateTicketWorkflow(missing, { targetWorkflowId: 'no-such-flow', allowFinal: true }, 'main-p'),
    )
    const unregistered = await legacyTicketAt('done')
    await expectRejectedUnchanged(unregistered, 'workflow_not_registered', () =>
      service.migrateTicketWorkflow(unregistered, { targetWorkflowId: 'other-flow', allowFinal: true }, 'main-p'),
    )
    const unknownNode = await legacyTicketAt('done')
    await expectRejectedUnchanged(unknownNode, 'unknown_target', () =>
      service.migrateTicketWorkflow(unknownNode, { targetWorkflowId: 'req-flow', targetNodeId: 'legacy-only', allowFinal: true }, 'main-p'),
    )
    await seedOwnerTicket(service, projectId, 'main-p')
    const archived = await legacyTicketAt('done', (t) => {
      t.archived = true
    })
    await expectRejectedUnchanged(archived, 'ticket_archived', () =>
      service.migrateTicketWorkflow(archived, { targetWorkflowId: 'req-flow', allowFinal: true }, 'main-p'),
    )
    const stranger = await legacyTicketAt('done')
    await expectRejectedUnchanged(stranger, 'workflow_caller_project_mismatch', () =>
      service.migrateTicketWorkflow(stranger, { targetWorkflowId: 'req-flow', allowFinal: true }, 'main-q'),
    )
  })

  it('幂等：终态票重复迁移到同一流程 → same_workflow，不产生第二条活动', async () => {
    const ticketId = await legacyTicketAt('done')
    await service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'req-flow', allowFinal: true }, 'main-p')
    const activitiesAfterFirst = await readActivities(ticketId)
    const ticketAfterFirst = await readTicket(ticketId)
    expect(activitiesAfterFirst.filter((a) => a.text.includes('换流程迁移'))).toHaveLength(1)
    await expectRejectedUnchanged(ticketId, 'same_workflow', () =>
      service.migrateTicketWorkflow(ticketId, { targetWorkflowId: 'req-flow', allowFinal: true }, 'main-p'),
    )
    expect(await readActivities(ticketId)).toEqual(activitiesAfterFirst)
    expect(await readTicket(ticketId)).toEqual(ticketAfterFirst)
  })

  it('工具层透传 allowFinal；不传时终态票仍被拒', async () => {
    const ticketId = await legacyTicketAt('done')
    const refused = await tool('alflow_migrate_ticket_workflow').execute(
      { ticketId, targetWorkflowId: 'req-flow', targetNodeId: 'merge' },
      exec('main-p'),
    )
    expect(refused).toMatchObject({ ok: false, error: { code: 'final_status' } })
    expect((await readTicket(ticketId)).workflowId).toBe('software-dev-standard')

    const ok = await tool('alflow_migrate_ticket_workflow').execute(
      { ticketId, targetWorkflowId: 'req-flow', allowFinal: true, reason: '旧流程退役' },
      exec('main-p'),
    )
    expect(ok.ok).toBe(true)
    expect(ok.ticket).toMatchObject({ id: ticketId, workflowId: 'req-flow', status: 'done' })
    expect(ok.activity.text).toContain('终态票')
    expect((await readTicket(ticketId)).workflowId).toBe('req-flow')
  })
})
