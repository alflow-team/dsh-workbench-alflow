import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = {
  templateId: 't-round',
  name: 'round',
  version: '1',
  steps: [
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'review', title: '审查', assigneeRole: 'marker_reviewer', gate: true },
  ],
  edges: [
    { from: 'dev', to: 'review', label: '开发完成' },
    { from: 'review', to: 'done', label: '审查通过' },
    { from: 'review', to: 'dev', label: '审查打回', kind: 'reject' },
  ],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let ticketId: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-round-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(flow)
  const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-round' })
  ticketId = (await service.createTicket({ projectId: p.id, title: '票' })).id
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const dispatch = async (nodeId: string, child: string) => {
  const d = await service.dispatch({ ticketId, nodeId, orchestratorSessionId: 'main-1' })
  await service.bindNodeChild(ticketId, nodeId, child)
  return d
}

describe('轮次状态与流转守卫', () => {
  it('当前节点有未结算轮次：moveTicket 返回 node_round_open；record_result 后可流转', async () => {
    await dispatch('dev', 'child-1')
    await expect(service.moveTicket({ ticketId, to: 'review', actor: 'main' })).rejects.toMatchObject({ code: 'node_round_open' })
    await service.recordResult({ ticketId, nodeId: 'dev', status: 'completed', summary: '开发完成' })
    const moved = await service.moveTicket({ ticketId, to: 'review', actor: 'main' })
    expect(moved.ticket.status).toBe('review')
  })

  it('未绑定轮次的 node_round_open 提示去绑定，而不是 record_result', async () => {
    await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    await expect(service.moveTicket({ ticketId, to: 'review', actor: 'main' })).rejects.toMatchObject({
      code: 'node_round_open',
      message: expect.stringContaining('alflow_bind_node_child'),
    })
  })

  it('skipRemaining 带走未结算轮次：标 superseded 并写活动，不再参与结算', async () => {
    await dispatch('dev', 'child-1')
    const moved = await service.moveTicket({
      ticketId,
      to: 'done',
      actor: 'main',
      skipRemaining: true,
      skipReason: '本地交付，不需要审查',
    })
    expect(moved.ticket.status).toBe('done')
    const ref = moved.ticket.nodeSessions!.dev!
    expect(ref.state).toBe('superseded')
    expect(ref.supersededAt).toBeDefined()
    expect(ref.finishedAt).toBe(ref.supersededAt)
    expect(ref.settledAt).toBe(ref.supersededAt)
    const again = await service.recordResult({ ticketId, nodeId: 'dev', status: 'completed', summary: '迟到的结果' })
    // #102：main 对 superseded 轮次的回写不再 skipped——只补结算时间，不写内容。
    expect(again.settledAs).toBe('superseded')
    expect(again.skipped).toBeUndefined()
    expect(again.ticket.nodeSessions!.dev!.summary).toContain('本地交付')
    expect(again.ticket.nodeSessions!.dev!.summary).not.toContain('迟到的结果')
  })

  it('allowOpenRound=true 也能带走未结算轮次，并标 superseded', async () => {
    await dispatch('dev', 'child-1')
    const moved = await service.moveTicket({ ticketId, to: 'review', actor: 'main', allowOpenRound: true, reason: '人工确认' })
    expect(moved.ticket.status).toBe('review')
    expect(moved.ticket.nodeSessions!.dev!.state).toBe('superseded')
  })

  it('done 时其它节点还有 open round：一并标 superseded', async () => {
    await dispatch('dev', 'child-1')
    await service.recordResult({ ticketId, nodeId: 'dev', status: 'completed', summary: '开发完成' })
    await service.moveTicket({ ticketId, to: 'review', actor: 'main' })
    await dispatch('review', 'child-2')
    // 人为造一个「别的节点还有 open round」的历史状态。
    await store.update((state) => {
      const t = state.tickets.find((x) => x.id === ticketId)!
      t.nodeSessions = {
        ...t.nodeSessions,
        dev: { agentName: 't-1-dev-9', sessionId: 'child-old', startedAt: Date.now() - 1000, round: 9, state: 'running' },
      }
    })
    await service.moveTicket({ ticketId, to: 'done', actor: 'main', allowOpenRound: true, skipRemaining: true, skipReason: '收口' })
    const after = (await service.read()).state.tickets.find((x) => x.id === ticketId)!
    expect(after.status).toBe('done')
    expect(after.nodeSessions!.dev!.state).toBe('superseded')
    expect(after.nodeSessions!.review!.state).toBe('superseded')
  })

  it('record_result 按 round 落到旧轮次，不覆盖新一轮', async () => {
    await dispatch('dev', 'child-1')
    await service.recordResult({ ticketId, nodeId: 'dev', status: 'completed', summary: '第一轮' })
    await dispatch('dev', 'child-2') // 第二轮；第一轮进 nodeHistory
    const r = await service.recordResult({
      ticketId,
      nodeId: 'dev',
      round: 1,
      status: 'completed',
      summary: '第一轮迟到结果',
    })
    expect(r.skipped).toBeUndefined()
    const t = (await service.read()).state.tickets.find((x) => x.id === ticketId)!
    expect(t.nodeHistory!.find((h) => h.round === 1)!.summary).toBe('第一轮迟到结果')
    expect(t.nodeSessions!.dev!.round).toBe(2)
    expect(t.nodeSessions!.dev!.summary).toBeUndefined()
  })

  it('dispatch 新轮次 state=running；上一轮进历史并保留状态', async () => {
    await dispatch('dev', 'child-1')
    const first = (await service.read()).state.tickets.find((x) => x.id === ticketId)!.nodeSessions!.dev!
    expect(first.state).toBe('running')
    await service.recordResult({ ticketId, nodeId: 'dev', status: 'completed', summary: '第一轮' })
    await dispatch('dev', 'child-2')
    const t = (await service.read()).state.tickets.find((x) => x.id === ticketId)!
    expect(t.nodeSessions!.dev!.state).toBe('running')
    expect(t.nodeHistory!.find((h) => h.round === 1)!.state).toBe('settled')
  })

  it('bindNodeChild 短名：不写 sessionId，标 bindPending；unbound 列表能看到', async () => {
    const d = await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    const bound = await service.bindNodeChild(ticketId, 'dev', d.agentName)
    expect(bound.nodeSessions!.dev!.sessionId).toBe('')
    expect(bound.nodeSessions!.dev!.bindPending).toBe(true)
    expect(await service.listUnboundNodeSessions()).toMatchObject([{ ticketId, nodeId: 'dev', ref: { round: 1, bindPending: true } }])
  })

  it('bindNodeChildByAgentName 短名：标 bindPending 并返回 false', async () => {
    const d = await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    expect(await service.bindNodeChildByAgentName(d.agentName, d.agentName)).toBe(false)
    const ref = (await service.read()).state.tickets.find((x) => x.id === ticketId)!.nodeSessions!.dev!
    expect(ref.sessionId).toBe('')
    expect(ref.bindPending).toBe(true)
  })

  it('markNodeStuck：标 stuck + 原因 + 活动；重复调用幂等', async () => {
    await dispatch('dev', 'child-1')
    const first = await service.markNodeStuck(ticketId, 'dev', { reason: 'turn 已开始 20 分钟未结束' })
    expect(first).toEqual({ marked: true, round: 1 })
    const ref = (await service.read()).state.tickets.find((x) => x.id === ticketId)!.nodeSessions!.dev!
    expect(ref.state).toBe('stuck')
    expect(ref.stuckReason).toContain('20 分钟')
    expect((await service.read()).state.activities.at(-1)).toMatchObject({ type: 'comment', from: 'dev', round: 1 })
    expect(await service.markNodeStuck(ticketId, 'dev', { reason: '再判一次' })).toEqual({ marked: false })
  })

  it('markNodeEndedNoResult：标 ended_no_result；结算 / 重派后恢复', async () => {
    await dispatch('dev', 'child-1')
    expect(await service.markNodeEndedNoResult(ticketId, 'dev', { reason: 'unknown' })).toEqual({ marked: true, round: 1 })
    const ref = (await service.read()).state.tickets.find((x) => x.id === ticketId)!.nodeSessions!.dev!
    expect(ref.state).toBe('ended_no_result')
    expect((await service.read()).state.activities.at(-1)).toMatchObject({ type: 'comment', from: 'dev', round: 1 })
    expect(await service.markNodeEndedNoResult(ticketId, 'dev', { reason: 'unknown' })).toEqual({ marked: false })
    await service.recordResult({ ticketId, nodeId: 'dev', status: 'completed', summary: '补回写' })
    expect((await service.read()).state.tickets.find((x) => x.id === ticketId)!.nodeSessions!.dev!.state).toBe('settled')
  })

  it('orchestrationSnapshot：默认只给 needs_decision；all 才包含 running；带 suggestedAction', async () => {
    await dispatch('dev', 'child-1')
    await service.markNodeStuck(ticketId, 'dev', { reason: 'turn 已开始 20 分钟未结束' })
    const running = await service.createTicket({ projectId: (await service.read()).state.tickets[0]!.projectId, title: '运行中' })
    await service.dispatch({ ticketId: running.id, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    await service.bindNodeChild(running.id, 'dev', 'child-running')
    const unbound = await service.createTicket({ projectId: (await service.read()).state.tickets[0]!.projectId, title: '未绑定' })
    await service.dispatch({ ticketId: unbound.id, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    const ended = await service.createTicket({ projectId: (await service.read()).state.tickets[0]!.projectId, title: '已结束待回写' })
    await service.dispatch({ ticketId: ended.id, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    await service.bindNodeChild(ended.id, 'dev', 'child-ended')
    await service.markNodeEndedNoResult(ended.id, 'dev', { reason: 'unknown' })

    const decision = await service.orchestrationSnapshot()
    expect(decision.items.map((i) => i.reason).sort()).toEqual(['ended_no_result', 'stuck', 'unbound'])
    expect(decision.items.find((i) => i.reason === 'stuck')?.suggestedAction).toContain('alflow_interrupt_node')
    expect(decision.items.find((i) => i.reason === 'ended_no_result')?.suggestedAction).toContain('alflow_record_result')
    const all = await service.orchestrationSnapshot({ filter: 'all' })
    expect(all.items.map((i) => i.reason).sort()).toEqual(['ended_no_result', 'running', 'stuck', 'unbound'])
    expect(all.counts).toMatchObject({ stuck: 1, unbound: 1, running: 1, ended_no_result: 1 })
  })

  it('orchestrationSnapshot：auto-resume 失败的 interrupted 轮次进决策队列', async () => {
    await dispatch('dev', 'child-1')
    await service.markNodeInterrupted(ticketId, 'dev', { reason: 'mid_turn' })
    // auto-resume 还在投递（requested）：由它负责，不进决策队列，避免 main 重复派发。
    expect((await service.orchestrationSnapshot()).items.map((i) => i.reason)).not.toContain('interrupted')
    await service.markAutoResumeFailed(ticketId, 'dev', 'boom')
    const snap = await service.orchestrationSnapshot()
    expect(snap.items.map((i) => i.reason)).toContain('interrupted')
    expect(snap.items.find((i) => i.reason === 'interrupted')?.suggestedAction).toContain('alflow_dispatch')
  })

  it('repairLegacyRounds：终态 open round 标 superseded，短名清空并标 bindPending', async () => {
    const t = await service.createTicket({ projectId: (await service.read()).state.tickets[0]!.projectId, title: '历史票' })
    await service.dispatch({ ticketId: t.id, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    await service.bindNodeChild(t.id, 'dev', 'child-old')
    await store.update((state) => {
      const ticket = state.tickets.find((x) => x.id === t.id)!
      ticket.status = 'done'
      ticket.nodeSessions!.dev!.sessionId = 't-1-dev-1'
    })
    const repaired = await service.repairLegacyRounds()
    expect(repaired).toMatchObject({ superseded: 1, unbound: 1 })
    const after = (await service.read()).state.tickets.find((x) => x.id === t.id)!
    expect(after.nodeSessions!.dev!.state).toBe('superseded')
    expect(after.nodeSessions!.dev!.sessionId).toBe('')
    expect(after.nodeSessions!.dev!.bindPending).toBe(true)
  })

  it('磁盘可用空间不足：dispatch 直接拒绝 disk_low', async () => {
    service.setPaths({ root })
    service.setDiskProbe(async () => 1)
    await expect(service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' })).rejects.toMatchObject({ code: 'disk_low' })
  })

  it('并行派发轮次（#55 场景）：在当前状态生效后派发的其它节点，重启修复不标 superseded，不误当孤儿', async () => {
    // 票停在 dev，流转之后并行派发 review 节点
    await dispatch('review', 'child-parallel')
    const repaired = await service.repairLegacyRounds()
    expect(repaired.superseded).toBe(0)
    const after = (await service.read()).state.tickets.find((x) => x.id === ticketId)!
    expect(after.nodeSessions?.review?.supersededAt).toBeUndefined()
    expect((await service.listUnsettledNodeSessions()).map((x) => x.nodeId)).toContain('review')
    expect((await service.listOrphanNodeSessions()).map((x) => x.nodeId)).not.toContain('review')
  })

  it('真正的历史旧轮次：流转离开前派发且未结算的轮次，重启修复仍清理为 superseded', async () => {
    await dispatch('dev', 'child-old-dev')
    // 模拟历史老数据：在 dev 派发之后票迁到了 review，但 dev 轮次留成了未结算
    await store.update((state) => {
      const t = state.tickets.find((x) => x.id === ticketId)!
      t.nodeSessions!.dev!.startedAt = 1000
      t.status = 'review'
      state.activities.push({ id: 'tr-1', ticketId, type: 'transition', from: 'dev', to: 'review', actor: 'main', text: 'dev → review', at: 2000 })
    })
    const repaired = await service.repairLegacyRounds()
    expect(repaired.superseded).toBe(1)
    const after = (await service.read()).state.tickets.find((x) => x.id === ticketId)!
    expect(after.nodeSessions?.dev?.state).toBe('superseded')
  })

  it('当前节点已经完成后，之后才错序补派的旧节点轮次也必须标 superseded', async () => {
    await store.update((state) => {
      const t = state.tickets.find((x) => x.id === ticketId)!
      t.status = 'review'
      t.nodeSessions = {
        review: {
          agentName: 't-1-review-1', sessionId: 'review-pass', startedAt: 1000, finishedAt: 2000,
          round: 1, state: 'settled', verdict: 'pass',
        },
        dev: {
          agentName: 't-1-dev-late', sessionId: 'dev-late', startedAt: 3000,
          round: 2, state: 'ended_no_result',
        },
      }
    })
    const repaired = await service.repairLegacyRounds()
    expect(repaired.superseded).toBe(1)
    const after = (await service.read()).state.tickets.find((x) => x.id === ticketId)!
    expect(after.nodeSessions?.review?.state).toBe('settled')
    expect(after.nodeSessions?.dev?.state).toBe('superseded')
    expect(after.nodeSessions?.dev?.supersededAt).toBeDefined()
  })

  it('bindNodeChild 成功后清掉同一轮的「未绑定」提醒，但保留其它待处理提醒', async () => {
    const d = await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    const unbound = await service.notifyResultMissing(ticketId, 'dev', d.agentName, {
      round: 1,
      reason: 'unbound',
      detail: `子代理「${d.agentName}」已派发但还没绑定真实会话`,
    })
    const other = await service.notifyResultMissing(ticketId, 'review', 'review-1', {
      round: 1,
      reason: 'missing_result',
      detail: '另一轮的待处理提醒',
    })
    expect(unbound).toBeDefined()
    expect(other).toBeDefined()
    await service.bindNodeChild(ticketId, 'dev', 'child-real')
    const inbox = (await service.read()).state.inbox ?? []
    // #130：绑定成功后按条件关闭 main 队列提醒（status），不代用户改 read。
    expect(inbox.find((event) => event.id === unbound!.id)).toMatchObject({ status: 'resolved', read: false })
    expect(inbox.find((event) => event.id === other!.id)).toMatchObject({ status: 'pending', read: false })
  })

})
