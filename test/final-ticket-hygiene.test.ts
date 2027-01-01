// #102：终态票异常状态自动结算（superseded 轮次） + remoteExecutionStatus 终态清理。
// 验收：PRD §5.1 A1–A4 / §5.2 B1–B3、B5、B6 / §5.3 C1–C2。
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { Ticket, WorkflowDef } from '../src/domain/types'
import { applyRemoteExecutionStatus } from '../src/domain/execution-records'
import { roundStatusColor } from '../client/api'

const flow: WorkflowDef = {
  templateId: 't-hygiene',
  name: 'hygiene',
  version: '1',
  steps: [
    { id: 'dev', title: '开发' },
    { id: 'review', title: '审查', gate: true },
  ],
  edges: [
    { from: 'dev', to: 'review' },
    { from: 'review', to: 'done' },
    { from: 'review', to: 'dev', kind: 'reject' },
  ],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let ticketId: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-final-hygiene-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(flow)
  const project = await service.createProject({ name: 'P', defaultWorkflowId: 't-hygiene' })
  ticketId = (await service.createTicket({ projectId: project.id, title: '票' })).id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const getTicket = async (): Promise<Ticket> =>
  (await service.read()).state.tickets.find((item) => item.id === ticketId)!

const dispatch = async (nodeId: string, child: string) => {
  await service.dispatch({ ticketId, nodeId, orchestratorSessionId: 'main-1' })
  await service.bindNodeChild(ticketId, nodeId, child)
}

const supersedeOpenDevRound = async () => {
  await dispatch('dev', 'child-1')
  return service.moveTicket({
    ticketId,
    to: 'done',
    actor: 'main',
    skipRemaining: true,
    skipReason: '本地交付，不需要审查',
  })
}

describe('A · superseded 轮次自动结算', () => {
  it('A1：main 对 superseded 最新轮 recordResult → 只补结算时间，settledAs=superseded，内容不写', async () => {
    await supersedeOpenDevRound()
    const before = (await getTicket()).nodeSessions!.dev!
    expect(before.state).toBe('superseded')
    expect(before.finishedAt).toBe(before.supersededAt)
    expect(before.settledAt).toBe(before.supersededAt)
    expect(before.resultStatus).toBeUndefined()
    const summaryBefore = before.summary

    const r = await service.recordResult({
      ticketId,
      nodeId: 'dev',
      round: before.round,
      status: 'completed',
      summary: '迟到的结果',
      verdict: 'pass',
    }, { source: 'main' })
    expect(r.settledAs).toBe('superseded')
    expect(r.skipped).toBeUndefined()
    const after = (await getTicket()).nodeSessions!.dev!
    expect(after.state).toBe('superseded')
    expect(after.supersededAt).toBe(before.supersededAt)
    expect(after.finishedAt).toBe(before.finishedAt)
    expect(after.settledAt).toBe(before.settledAt)
    expect(after.summary).toBe(summaryBefore)
    expect(after.verdict).toBeUndefined()
    expect(after.resultStatus).toBeUndefined()
    expect(after.resultSource).toBeUndefined()

    // 幂等：再调一次时间戳不变
    const again = await service.recordResult({ ticketId, nodeId: 'dev', round: before.round, status: 'completed', summary: '再来一次' }, { source: 'main' })
    expect(again.settledAs).toBe('superseded')
    const third = (await getTicket()).nodeSessions!.dev!
    expect(third.finishedAt).toBe(after.finishedAt)
    expect(third.settledAt).toBe(after.settledAt)
  })

  it('A1b：带 onBehalfOf + attestation 也走只结算状态（不要求 attestation，不写内容）', async () => {
    await supersedeOpenDevRound()
    const before = (await getTicket()).nodeSessions!.dev!
    const r = await service.recordResult({
      ticketId,
      nodeId: 'dev',
      round: before.round,
      status: 'completed',
      summary: '代签结算',
      onBehalfOf: { round: before.round },
      attestation: '被取代轮次只补结算时间，不写内容结论，依据宿主自动 supersede 记录。',
    }, { source: 'main' })
    expect(r.settledAs).toBe('superseded')
    expect((await getTicket()).nodeSessions!.dev!.summary).toBe(before.summary)
  })

  it('A2：source=node 的 superseded 会话仍 round_superseded；source=fallback 仍 skipped', async () => {
    await supersedeOpenDevRound()
    await expect(service.recordResult(
      { ticketId, nodeId: 'dev', status: 'completed', summary: '迟到的结果' },
      { source: 'node', actorSessionId: 'child-1' },
    )).rejects.toMatchObject({ code: 'round_superseded' })
    const fallback = await service.recordResult(
      { ticketId, nodeId: 'dev', status: 'completed', summary: '兜底结果' },
      { source: 'fallback' },
    )
    expect(fallback.skipped).toBe(true)
    expect((await getTicket()).nodeSessions!.dev!.state).toBe('superseded')
  })

  it('A3：skipRemaining 带走 open round → supersededAt / finishedAt / settledAt 都有，state=superseded', async () => {
    const moved = await supersedeOpenDevRound()
    const ref = moved.ticket.nodeSessions!.dev!
    expect(ref.state).toBe('superseded')
    expect(ref.supersededAt).toBeDefined()
    expect(ref.finishedAt).toBe(ref.supersededAt)
    expect(ref.settledAt).toBe(ref.supersededAt)
    expect(ref.settledAt!).toBeGreaterThanOrEqual(ref.supersededAt!)
  })

  it('A3：allowOpenRound 迁走 / blocked / redispatchNode 同样补齐 finishedAt、settledAt', async () => {
    await dispatch('dev', 'child-1')
    const moved = await service.moveTicket({ ticketId, to: 'review', actor: 'main', allowOpenRound: true, reason: '人工确认' })
    const a = moved.ticket.nodeSessions!.dev!
    expect(a.state).toBe('superseded')
    expect(a.finishedAt).toBe(a.supersededAt)
    expect(a.settledAt).toBe(a.supersededAt)

    // blocked 带走 open round（此时 review 是当前节点，重新派一轮）
    await dispatch('review', 'child-2')
    const blocked = await service.moveTicket({ ticketId, to: 'blocked', blockedReport: { where: '测试阻塞', tried: [{ attempt: '已有尝试', outcome: '未能解决' }], why: '测试原因', whatYouMustDo: '请处理' }, actor: 'main', reason: '先阻塞' })
    const b = blocked.ticket.nodeSessions!.review!
    expect(b.state).toBe('superseded')
    expect(b.finishedAt).toBe(b.supersededAt)
    expect(b.settledAt).toBe(b.supersededAt)

    // redispatchNode 取代当前轮
    await service.moveTicket({ ticketId, to: 'dev', actor: 'main', mainOverrideReason: '解除阻塞回到开发' })
    await dispatch('dev', 'child-3')
    const re = await service.redispatchNode(ticketId, 'dev', 'user')
    const c = re.ticket.nodeSessions!.dev!
    expect(c.state).toBe('superseded')
    expect(c.finishedAt).toBe(c.supersededAt)
    expect(c.settledAt).toBe(c.supersededAt)
  })

  it('A4：加载 #71 形态存量 state → 规范化补齐 finishedAt / settledAt（幂等，不覆盖已有值）', async () => {
    await dispatch('dev', 'child-1')
    await store.update((state) => {
      const t = state.tickets.find((item) => item.id === ticketId)!
      t.status = 'done'
      t.nodeSessions = {
        'code-review': { agentName: 'a', sessionId: 's1', startedAt: 1, round: 6, state: 'superseded', supersededAt: 1000 },
        'qa-testing': { agentName: 'b', sessionId: 's2', startedAt: 1, round: 1, state: 'superseded', supersededAt: 2000 },
        'merge': { agentName: 'c', sessionId: 's3', startedAt: 1, round: 13, state: 'superseded', supersededAt: 3000, finishedAt: 3500 },
      }
      t.nodeHistory = [{ nodeId: 'dev', agentName: 'd', sessionId: 's4', startedAt: 1, round: 1, state: 'superseded', supersededAt: 4000 }]
    })
    // 重新创建 store（模拟升级后第一次加载）
    const reopened = createStore(root)
    const loaded = (await reopened.snapshot()).state.tickets.find((item) => item.id === ticketId)!
    const cr = loaded.nodeSessions!['code-review']!
    const qa = loaded.nodeSessions!['qa-testing']!
    const mg = loaded.nodeSessions!['merge']!
    expect(cr.finishedAt).toBe(1000)
    expect(cr.settledAt).toBe(1000)
    expect(qa.finishedAt).toBe(2000)
    expect(qa.settledAt).toBe(2000)
    expect(mg.finishedAt).toBe(3500) // 已有值不改写
    expect(mg.settledAt).toBe(3500)
    expect(loaded.nodeHistory![0]!.finishedAt).toBe(4000)
    expect(loaded.nodeHistory![0]!.settledAt).toBe(4000)
    // 幂等：再加载一次不变
    const twice = (await createStore(root).snapshot()).state.tickets.find((item) => item.id === ticketId)!
    expect(twice.nodeSessions!['code-review']!.finishedAt).toBe(1000)
  })

})

describe('B · remoteExecutionStatus 终态清理', () => {
  const remote = { deviceId: 'device-a', deviceName: 'Mac A', kind: 'running' as const, label: '运行中', detail: '节点 dev 正在执行', nodeId: 'dev', round: 1, updatedAt: 5000 }

  it('B1：moveTicket → done / cancelled 清掉 remoteExecutionStatus', async () => {
    await dispatch('dev', 'child-1')
    await store.update((state) => {
      const t = state.tickets.find((item) => item.id === ticketId)!
      t.remoteExecutionStatus = remote
    })
    expect((await getTicket()).remoteExecutionStatus).toBeDefined()
    const moved = await service.moveTicket({ ticketId, to: 'done', actor: 'main', skipRemaining: true, skipReason: '收口' })
    expect(moved.ticket.remoteExecutionStatus).toBeUndefined()
    expect((await getTicket()).remoteExecutionStatus).toBeUndefined()
  })

  it('B1：cancelled 同样清掉', async () => {
    await store.update((state) => {
      state.tickets.find((item) => item.id === ticketId)!.remoteExecutionStatus = remote
    })
    const moved = await service.moveTicket({ ticketId, to: 'cancelled', actor: 'main', reason: '不做' })
    expect(moved.ticket.remoteExecutionStatus).toBeUndefined()
  })

  it('B2：applyRemoteExecutionStatus 对 done / cancelled 返回 false；非终态不变', async () => {
    const finalTicket = { ...(await getTicket()), status: 'done' as const }
    expect(applyRemoteExecutionStatus(finalTicket, remote)).toBe(false)
    expect(finalTicket.remoteExecutionStatus).toBeUndefined()
    const cancelled = { ...(await getTicket()), status: 'cancelled' as const }
    expect(applyRemoteExecutionStatus(cancelled, remote)).toBe(false)
    const open = { ...(await getTicket()), status: 'dev' }
    expect(applyRemoteExecutionStatus(open, remote)).toBe(true)
    expect(open.remoteExecutionStatus).toMatchObject({ kind: 'running' })
  })

  it('B3：加载终态票丢弃 remoteExecutionStatus；非终态票保留', async () => {
    await store.update((state) => {
      const t = state.tickets.find((item) => item.id === ticketId)!
      t.status = 'done'
      t.remoteExecutionStatus = remote
    })
    const loaded = (await createStore(root).snapshot()).state.tickets.find((item) => item.id === ticketId)!
    expect(loaded.remoteExecutionStatus).toBeUndefined()
  })

  it('B3：非终态票的 remoteExecutionStatus 规范化后保留', async () => {
    await store.update((state) => {
      state.tickets.find((item) => item.id === ticketId)!.remoteExecutionStatus = remote
    })
    const loaded = (await createStore(root).snapshot()).state.tickets.find((item) => item.id === ticketId)!
    expect(loaded.remoteExecutionStatus).toMatchObject({ kind: 'running' })
  })

  it('B5：done 打回重开后，新到的 execution.status 能重新写入（按当前票态判定）', async () => {
    await supersedeOpenDevRound()
    const doneTicket = await getTicket()
    expect(doneTicket.remoteExecutionStatus).toBeUndefined()
    await service.moveTicket({ ticketId, to: 'dev', actor: 'main', mainOverrideReason: '打回重开（测试）' })
    const changed = await service.recordRemoteExecutionStatus(ticketId, remote)
    expect(changed).toBe(true)
    expect((await getTicket()).remoteExecutionStatus?.kind).toBe('running')
  })

})

describe('C · 详情页执行记录配色', () => {
  const base = { isStuck: false, isSuperseded: false, isInterrupted: false, isStopped: false, isRunning: false, isUnbound: false, isRecordOnly: false }

  it('C1：done / cancelled 票的执行记录状态标签一律中性色', () => {
    for (const ticketStatus of ['done', 'cancelled']) {
      expect(roundStatusColor({ ...base, ticketStatus, isSuperseded: true })).toBe('var(--af-text-2)')
      expect(roundStatusColor({ ...base, ticketStatus, isInterrupted: true })).toBe('var(--af-text-2)')
      expect(roundStatusColor({ ...base, ticketStatus, isStopped: true })).toBe('var(--af-text-2)')
      expect(roundStatusColor({ ...base, ticketStatus, isStuck: true })).toBe('var(--af-text-2)')
    }
  })

  it('C2：非终态票配色不变（superseded / interrupted warn、stuck danger）', () => {
    expect(roundStatusColor({ ...base, ticketStatus: 'dev', isSuperseded: true })).toBe('var(--af-warn)')
    expect(roundStatusColor({ ...base, ticketStatus: 'dev', isInterrupted: true })).toBe('var(--af-warn)')
    expect(roundStatusColor({ ...base, ticketStatus: 'dev', isStuck: true })).toBe('var(--af-danger)')
    expect(roundStatusColor({ ...base, ticketStatus: 'dev', isRunning: true })).toBe('var(--af-accent)')
  })
})
