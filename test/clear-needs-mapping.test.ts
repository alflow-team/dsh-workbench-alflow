// #56 R7 / A9 / A10：alflow_clear_needs_mapping 工具 + alflow_move_ticket 自动清标。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { ALFLOW_TOOLS, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { Ticket, WorkflowDef } from '../src/domain/types'

type AnyTool = { name: string; description?: string; execute(args: any, exec: any): Promise<any> }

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

const flow: WorkflowDef = {
  templateId: 't-clear',
  name: '清标流程',
  version: '1',
  revision: 5,
  steps: [
    { id: 'a', title: '需求', assigneeRole: 'pm' },
    { id: 'b', title: '开发', assigneeRole: 'dev' },
    { id: 'c', title: '测试', assigneeRole: 'dev' },
    { id: 'd', title: '发布' },
  ],
  edges: [
    { from: 'a', to: 'b' },
    { from: 'b', to: 'c' },
    { from: 'c', to: 'd' },
  ],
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
  const found = tools.registered.get(name)
  if (!found) throw new Error(`tool not registered: ${name}`)
  return found
}
const ticketOf = async (id: string): Promise<Ticket> => {
  const found = (await service.read()).state.tickets.find((ticket) => ticket.id === id)
  if (!found) throw new Error(`ticket not found: ${id}`)
  return found
}

async function seedNeedsMappingInbox(ticketId: string): Promise<void> {
  const ticket = await ticketOf(ticketId)
  await store.update((state) => {
    state.inbox ??= []
    state.inbox.push({
      id: `inbox-${ticketId}`,
      type: 'user_action_required',
      ticketId,
      ticketNumber: ticket.number,
      projectId: ticket.projectId,
      actor: 'host',
      detail: '当前节点不存在，等待映射',
      createdAt: 1,
      read: false,
      dedupeKey: `needs_mapping:${ticketId}`,
    })
  })
}

async function makeNeedsMapping(status = 'ghost-node', legacyLabel?: string): Promise<string> {
  const ticket = await service.createTicket({ projectId, creatorSessionId: 'main-p', title: '待映射票' })
  await store.update((state) => {
    const current = state.tickets.find((item) => item.id === ticket.id)!
    current.status = status
    current.needsMapping = true
    if (legacyLabel) current.legacyStepLabels = { [status]: legacyLabel }
  })
  await seedNeedsMappingInbox(ticket.id)
  return ticket.id
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-clear-mapping-'))
  clock = 1_000
  store = createStore(root)
  service = new WorkbenchService(store, () => clock++)
  await service.importWorkflow(flow)
  // importWorkflow 不认入参 revision（防客户端伪造）；测试里显式把模板置为 revision 5。
  await store.update((state) => {
    state.workflows.find((item) => item.templateId === 't-clear')!.revision = 5
  })
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-clear' })).id
  // #142：没有项目级 main；调用方是该票（或同项目某张票）的 owner 即可。给两个项目各准备一张 owner 锚点票。
  await service.createTicket({ projectId, title: '锚点 P', creatorSessionId: 'main-p' })
  otherProjectId = (await service.createProject({ name: 'Q', defaultWorkflowId: 't-clear' })).id
  await service.createTicket({ projectId: otherProjectId, title: '锚点 Q', creatorSessionId: 'main-q' })
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(['main-p', 'main-q', 'bound-p', 'bound-q', 'stranger']))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('alflow_clear_needs_mapping（#56 A9）', () => {
  it('传 to：采用现行模板快照 + workflowRevision、status=to、version+1、transition 活动含理由、收件箱标已读', async () => {
    const ticketId = await makeNeedsMapping()
    const before = await ticketOf(ticketId)

    const result = await tool('alflow_clear_needs_mapping').execute(
      { ticketId, to: 'c', reason: '旧节点已废弃，改到测试节点' },
      exec('main-p'),
    )
    expect(result.ok).toBe(true)
    expect(result.changed).toBe(true)
    expect(result.ticket).toMatchObject({
      id: ticketId,
      status: 'c',
      needsMapping: false,
      workflowId: 't-clear',
      workflowVersion: '1',
      workflowRevision: 5,
      version: before.version + 1,
      assigneeRole: 'dev',
    })
    expect(result.ticket.workflowSteps.map((step: { id: string }) => step.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(result.activity).toMatchObject({ type: 'transition', from: 'ghost-node', to: 'c' })
    expect(result.activity.text).toContain('清除待映射')
    expect(result.activity.text).toContain('旧节点已废弃，改到测试节点')

    const state = (await service.read()).state
    const inbox = state.inbox!.find((event) => event.ticketId === ticketId && event.dedupeKey === `needs_mapping:${ticketId}`)!
    expect(inbox.read).toBe(true)
  })

  it('省略 to 且 status 在模板里：只清标记，不换快照 / 不改 status / 不 bump version，写 comment 活动', async () => {
    const ticket = await service.createTicket({ projectId, creatorSessionId: 'main-p', title: '陈旧标记' })
    await store.update((state) => {
      state.tickets.find((item) => item.id === ticket.id)!.needsMapping = true
    })
    await seedNeedsMappingInbox(ticket.id)
    const before = await ticketOf(ticket.id)
    const activityBefore = (await service.read()).state.activities.length

    const result = await tool('alflow_clear_needs_mapping').execute(
      { ticketId: ticket.id, reason: '节点在现行模板里仍然存在' },
      exec('main-p'),
    )
    expect(result.ok).toBe(true)
    expect(result.changed).toBe(true)
    const after = await ticketOf(ticket.id)
    expect(after.needsMapping).toBe(false)
    expect(after.status).toBe('a')
    expect(after.version).toBe(before.version)
    expect(after.workflowSteps).toEqual(before.workflowSteps)
    expect(result.activity.type).toBe('comment')
    expect(result.activity.text).toContain('清除待映射')
    expect(result.activity.text).toContain('节点在现行模板里仍然存在')
    expect((await service.read()).state.activities.length).toBe(activityBefore + 1)
    const inbox = (await service.read()).state.inbox!.find((event) => event.ticketId === ticket.id)!
    expect(inbox.read).toBe(true)
  })

  it('未知目标 / 省略 to 且节点不存在 → unknown_target + candidates，票不变', async () => {
    const ticketId = await makeNeedsMapping('ghost-node', '开发')
    const before = await ticketOf(ticketId)
    const activityBefore = (await service.read()).state.activities.length

    const badTarget = await tool('alflow_clear_needs_mapping').execute(
      { ticketId, to: 'zz', reason: '试着清掉待映射标记' },
      exec('main-p'),
    )
    expect(badTarget).toMatchObject({ ok: false, error: { code: 'unknown_target' } })
    expect(Array.isArray(badTarget.candidates)).toBe(true)
    expect(badTarget.candidates.map((candidate: { nodeId: string }) => candidate.nodeId)).toContain('b')
    expect(badTarget.candidates.some((candidate: { reason: string }) => candidate.reason === 'entry')).toBe(true)
    expect(await ticketOf(ticketId)).toEqual(before)

    const noTarget = await tool('alflow_clear_needs_mapping').execute(
      { ticketId, reason: '省略目标看看是否报错' },
      exec('main-p'),
    )
    expect(noTarget).toMatchObject({ ok: false, error: { code: 'unknown_target' } })
    expect(noTarget.candidates.map((candidate: { nodeId: string }) => candidate.nodeId)).toContain('b')
    expect(await ticketOf(ticketId)).toEqual(before)
    expect((await service.read()).state.activities.length).toBe(activityBefore)
  })

  it('reason 缺失或 < 5 字 → 422 reason_required；票不变', async () => {
    const ticketId = await makeNeedsMapping('a', '需求')
    const before = await ticketOf(ticketId)
    const missing = await tool('alflow_clear_needs_mapping').execute({ ticketId, to: 'b' }, exec('main-p'))
    expect(missing).toMatchObject({ ok: false, error: { code: 'reason_required' } })
    const short = await tool('alflow_clear_needs_mapping').execute(
      { ticketId, to: 'b', reason: '  1234  ' },
      exec('main-p'),
    )
    expect(short).toMatchObject({ ok: false, error: { code: 'reason_required' } })
    expect(await ticketOf(ticketId)).toEqual(before)
  })

  it('权限：解析不出会话 → workflow_caller_unidentified；别的项目 main → workflow_caller_project_mismatch；非 main 被守卫拒绝', async () => {
    const ticketId = await makeNeedsMapping('a', '需求')
    const anonymous = await tool('alflow_clear_needs_mapping').execute(
      { ticketId, to: 'b', reason: '权限测试足够长的理由' },
      exec(),
    )
    expect(anonymous).toMatchObject({ ok: false, error: { code: 'workflow_caller_unidentified' } })
    const otherMain = await tool('alflow_clear_needs_mapping').execute(
      { ticketId, to: 'b', reason: '权限测试足够长的理由' },
      exec('main-q'),
    )
    expect(otherMain).toMatchObject({ ok: false, error: { code: 'workflow_caller_project_mismatch' } })
    // #142 之后普通会话 guard 放行，由 handler 按票 owner 拒绝。
    expect(tools.guardFn!({ name: 'alflow_clear_needs_mapping', agent: { sessionId: 's-other' } })).toBeUndefined()
    expect(ALFLOW_TOOLS).toContain('alflow_clear_needs_mapping')
    expect(tool('alflow_clear_needs_mapping').description ?? '').toContain('reason_required')
  })

  it('票本就不待映射且省略 to → 幂等 no-op：changed:false、不写活动', async () => {
    const ticket = await service.createTicket({ projectId, creatorSessionId: 'main-p', title: '无需映射' })
    const before = await ticketOf(ticket.id)
    const activityBefore = (await service.read()).state.activities.length
    const result = await tool('alflow_clear_needs_mapping').execute(
      { ticketId: ticket.id, reason: '本来就无需清除标记' },
      exec('main-p'),
    )
    expect(result).toMatchObject({ ok: true, changed: false, ticket: { id: ticket.id, needsMapping: false } })
    expect(result.activity).toBeUndefined()
    expect(await ticketOf(ticket.id)).toEqual(before)
    expect((await service.read()).state.activities.length).toBe(activityBefore)
  })
})

describe('alflow_move_ticket 自动清标（#56 A10）', () => {
  it('needsMapping=true 的票 move_ticket 到快照内真实节点 → needsMapping=false，迁移活动追加「已清除待映射」', async () => {
    const ticketId = await makeNeedsMapping('a')
    const result = await tool('alflow_move_ticket').execute(
      { ticketId, to: 'b', reason: '落回真实节点' },
      exec('main-p'),
    )
    expect(result.ok).toBe(true)
    expect(result.ticket.status).toBe('b')
    expect(result.ticket.needsMapping).toBe(false)
    expect(result.activity.text).toContain('已清除待映射')
    expect((await ticketOf(ticketId)).needsMapping).toBe(false)
  })
})

describe('#56 复审修复 H3 / H4', () => {
  it('H3 blocked 票传 to：保持 blocked、blockedFrom 映射到 to、快照前进、waitReason / executionState 保留', async () => {
    const ticketId = await makeNeedsMapping('blocked')
    await store.update((state) => {
      const current = state.tickets.find((item) => item.id === ticketId)!
      current.blockedFrom = 'ghost'
      current.waitReason = 'waiting_human'
      current.executionState = 'waiting_human'
    })
    const before = await ticketOf(ticketId)
    const result = await tool('alflow_clear_needs_mapping').execute(
      { ticketId, to: 'c', reason: '阻塞来源节点已废弃，改到测试节点' },
      exec('main-p'),
    )
    expect(result.ok).toBe(true)
    expect(result.ticket).toMatchObject({
      status: 'blocked',
      blockedFrom: 'c',
      needsMapping: false,
      workflowRevision: 5,
      waitReason: 'waiting_human',
      executionState: 'waiting_human',
      version: before.version + 1,
    })
    expect(result.activity).toMatchObject({ type: 'transition', from: 'blocked', to: 'blocked' })
    expect(result.activity.text).toContain('清除待映射（阻塞票）')
    expect(result.activity.text).toContain('状态保持 blocked')
    expect((await ticketOf(ticketId)).status).toBe('blocked')
  })

  it('H4 不待映射的票传 to → 422 not_needs_mapping、票完全不变', async () => {
    const ticket = await service.createTicket({ projectId, creatorSessionId: 'main-p', title: '正常在途票' })
    const before = await ticketOf(ticket.id)
    const activityBefore = (await service.read()).state.activities.length
    const result = await tool('alflow_clear_needs_mapping').execute(
      { ticketId: ticket.id, to: 'c', reason: '只想清个标记顺手挪个节点' },
      exec('main-p'),
    )
    expect(result).toMatchObject({ ok: false, error: { code: 'not_needs_mapping' } })
    expect(await ticketOf(ticket.id)).toEqual(before)
    expect((await service.read()).state.activities.length).toBe(activityBefore)
  })

  it('H4 to 路径：未结算轮次 409 node_round_open；待办收口、executionState 重算、waitReason 清空', async () => {
    // SEC-3 起 to 路径只对「当前节点确实不在现行模板」的票生效，所以用 ghost-node 构造真待映射。
    const ticketId = await makeNeedsMapping('ghost-node')
    await store.update((state) => {
      const current = state.tickets.find((item) => item.id === ticketId)!
      current.executionState = 'waiting_human'
      current.waitReason = 'waiting_human'
      current.nodeSessions = {
        'ghost-node': { agentName: 'dev-a', sessionId: 's-open', startedAt: 1, round: 1, state: 'running' },
      }
      state.obligations ??= []
      state.obligations.push({
        id: 'ob-a',
        dedupeKey: 'ob-a',
        engineVersion: 1,
        ticketId,
        projectId,
        nodeId: 'ghost-node',
        kind: 'dispatch',
        state: 'pending',
        reason: 'test',
        attempts: 0,
        availableAt: 1,
        createdAt: 1,
        updatedAt: 1,
      })
    })
    const rejected = await tool('alflow_clear_needs_mapping').execute(
      { ticketId, to: 'c', reason: '旧节点已废弃，改到测试节点' },
      exec('main-p'),
    )
    expect(rejected).toMatchObject({ ok: false, error: { code: 'node_round_open' } })
    expect((await ticketOf(ticketId)).needsMapping).toBe(true)

    await store.update((state) => {
      const ref = state.tickets.find((item) => item.id === ticketId)!.nodeSessions!['ghost-node']!
      ref.finishedAt = 10
      ref.state = 'settled'
      ref.verdict = 'pass'
    })
    const result = await tool('alflow_clear_needs_mapping').execute(
      { ticketId, to: 'c', reason: '旧节点已废弃，改到测试节点' },
      exec('main-p'),
    )
    expect(result.ok).toBe(true)
    expect(result.ticket).toMatchObject({ status: 'c', executionState: 'idle', needsMapping: false })
    expect(result.ticket.waitReason).toBeUndefined()
    const state = (await service.read()).state
    expect(state.obligations?.find((obligation) => obligation.id === 'ob-a')).toMatchObject({ state: 'done' })
  })
})

describe('安全审查 r1 修复（SEC-1 / SEC-2 / SEC-3）', () => {
  it('SEC-1 终态票传 to → 422 final_status，票逐字段不变', async () => {
    const ticket = await service.createTicket({ projectId, creatorSessionId: 'main-p', title: '终态待映射' })
    await store.update((state) => {
      state.tickets.find((item) => item.id === ticket.id)!.needsMapping = true
    })
    await service.moveTicket({ ticketId: ticket.id, to: 'done', actor: 'main', skipRemaining: true, skipReason: '安全审查探针' })
    const terminal = await ticketOf(ticket.id)
    expect(terminal.status).toBe('done')
    // A10 自动清标只对模板里的真实节点生效，done 不是节点 → needsMapping 仍是 true（安全审查实跑路径）。
    expect(terminal.needsMapping).toBe(true)
    const before = await ticketOf(ticket.id)
    const activityBefore = (await service.read()).state.activities.length

    const result = await tool('alflow_clear_needs_mapping').execute(
      { ticketId: ticket.id, to: 'a', reason: '试图把终态票拉回活跃节点' },
      exec('main-p'),
    )
    expect(result).toMatchObject({ ok: false, error: { code: 'final_status' } })
    expect(await ticketOf(ticket.id)).toEqual(before)
    expect((await service.read()).state.activities.length).toBe(activityBefore)
  })

  it('SEC-2 归档票传 to / 省略 to → 422 ticket_archived，票逐字段不变', async () => {
    const ticketId = await makeNeedsMapping('ghost-node')
    await store.update((state) => {
      state.tickets.find((item) => item.id === ticketId)!.archived = true
    })
    const before = await ticketOf(ticketId)
    const activityBefore = (await service.read()).state.activities.length

    const withTo = await tool('alflow_clear_needs_mapping').execute(
      { ticketId, to: 'c', reason: '归档票不能改节点' },
      exec('main-p'),
    )
    expect(withTo).toMatchObject({ ok: false, error: { code: 'ticket_archived' } })
    expect(await ticketOf(ticketId)).toEqual(before)

    const withoutTo = await tool('alflow_clear_needs_mapping').execute(
      { ticketId, reason: '归档票也不能只清标记' },
      exec('main-p'),
    )
    expect(withoutTo).toMatchObject({ ok: false, error: { code: 'ticket_archived' } })
    expect(await ticketOf(ticketId)).toEqual(before)
    expect((await service.read()).state.activities.length).toBe(activityBefore)
  })

  it('SEC-3 当前节点仍在模板里（陈旧标记）传 to → 422 not_needs_mapping，非 main 绑定会话也不能跳门禁', async () => {
    const ticket = await service.createTicket({ projectId, creatorSessionId: 'main-p', title: '陈旧待映射' })
    await store.update((state) => {
      state.tickets.find((item) => item.id === ticket.id)!.needsMapping = true
    })
    // #142：已有 owner 的票只能由用户在面板改绑；这里直接建一张 bound-p 拥有的票作为调用方归属锚点。
    await service.createTicket({ projectId, creatorSessionId: 'bound-p', title: '锚点票' })
    const before = await ticketOf(ticket.id)
    const activityBefore = (await service.read()).state.activities.length

    const asBound = await tool('alflow_clear_needs_mapping').execute(
      { ticketId: ticket.id, to: 'd', reason: '用陈旧标记跳过门禁节点' },
      exec('bound-p'),
    )
    expect(asBound).toMatchObject({ ok: false, error: { code: 'not_needs_mapping' } })
    expect(await ticketOf(ticket.id)).toEqual(before)
    expect((await service.read()).state.activities.length).toBe(activityBefore)

    const asMain = await tool('alflow_clear_needs_mapping').execute(
      { ticketId: ticket.id, to: 'd', reason: 'main 也不能借陈旧标记跳门禁' },
      exec('main-p'),
    )
    expect(asMain).toMatchObject({ ok: false, error: { code: 'not_needs_mapping' } })
    expect(await ticketOf(ticket.id)).toEqual(before)
    expect((await service.read()).state.activities.length).toBe(activityBefore)
  })

  it('SEC-3 blocked 票的 blockedFrom 仍在模板里 → to 同样 422 not_needs_mapping', async () => {
    const ticketId = await makeNeedsMapping('blocked')
    await store.update((state) => {
      state.tickets.find((item) => item.id === ticketId)!.blockedFrom = 'a'
    })
    const before = await ticketOf(ticketId)
    const result = await tool('alflow_clear_needs_mapping').execute(
      { ticketId, to: 'c', reason: '阻塞来源节点还在模板里' },
      exec('main-p'),
    )
    expect(result).toMatchObject({ ok: false, error: { code: 'not_needs_mapping' } })
    expect(await ticketOf(ticketId)).toEqual(before)
  })
})
