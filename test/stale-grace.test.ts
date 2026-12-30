// #148 子代理已完成但 record_result 延迟被误判 ended_no_result 并重派 —— F1 width grace / F2 recover 二次校验 /
// F3 完成证据 → decision / F4 提示词 / F5 拒绝留证。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService, shortSessionId } from '../src/domain/service'
import { STALE_GRACE_MS, STALE_RUNNING_EXPIRE_MS, type WorkflowDef } from '../src/domain/types'
import { createSettlementWatcher, type SubagentEndInfo } from '../src/host/settlement'
import { createWorkObligationWorker } from '../src/host/work-obligation-worker'
import type { AgentLike, AgentsLike, SubagentsLike } from '../src/host/platform-services'
import type { RoundEvent } from '../src/host/round-outcome'
import { registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'

const flow: WorkflowDef = {
  templateId: 't-148',
  name: '#148',
  version: '1',
  steps: [
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'qa', title: '质量验收', assigneeRole: 'tester', gate: true },
  ],
  edges: [{ from: 'dev', to: 'qa' }],
}

const indepFlow: WorkflowDef = {
  templateId: 't-148-indep',
  name: '#148 indep',
  version: '1',
  steps: [{ id: 'indep', title: '独立实现', assigneeRole: 'developer', independent: true }],
  edges: [],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string
let indepProjectId: string
let clock: { t: number }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-148-'))
  store = createStore(root)
  clock = { t: 1_800_000_000_000 }
  service = new WorkbenchService(store, () => clock.t)
  await service.importWorkflow(flow)
  await service.importWorkflow(indepFlow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-148' })).id
  indepProjectId = (await service.createProject({ name: 'I', defaultWorkflowId: 't-148-indep' })).id
})
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 20))
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
})

const idleAgent = (id: string): AgentLike => ({ id, status: 'idle', steer() {}, followup() {} })
const runningAgent = (id: string): AgentLike => ({ id, status: 'running', steer() {}, followup() {} })

/** 派发 dev 并绑定 childId；清掉其余工作项。ticket.createdAt 设得早于 startedAt，保证 currentRef 命中。 */
async function dispatchedAtDev(childId = 'child-148-aaaa1111') {
  const ticket = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: '票', autoDispatch: false })
  await store.update((s) => {
    const current = s.tickets.find((t) => t.id === ticket.id)!
    current.createdAt = clock.t - 60_000
  })
  await service.dispatch({ ticketId: ticket.id, nodeId: 'dev', orchestratorSessionId: 'main-1', actor: 'host' })
  await service.bindNodeChild(ticket.id, 'dev', childId)
  await store.update((s) => {
    s.obligations = []
  })
  return ticket
}

function fakeSubagents() {
  const activations: Array<{ name?: string }> = []
  const subagents: SubagentsLike = {
    async startActivation(spec) {
      activations.push(spec as unknown as { name?: string })
      return {
        childId: `child-new-${activations.length}`,
        name: spec.name ?? 'x',
        messageId: 'm',
        result: Promise.resolve({}),
        dispose: async () => undefined,
      }
    },
  }
  return { subagents, activations }
}

function makeWorker(options: {
  alive?: boolean
  readSession?: (sessionId: string) => Promise<{ events?: RoundEvent[] } | undefined>
  subagents?: SubagentsLike
  agents?: AgentsLike
  service?: WorkbenchService
} = {}) {
  const svc = options.service ?? service
  const agents: AgentsLike = options.agents ?? {
    get: (id) => (id === 'main-1' ? idleAgent(id) : options.alive && id.startsWith('child-') ? runningAgent(id) : undefined),
  }
  return createWorkObligationWorker({
    service: svc,
    getAgents: () => agents,
    getSessionController: () => ({ resolveAgent: async (id: string) => ({ agent: agents.get(id) ?? idleAgent(id) }) }),
    getSubagents: () => options.subagents,
    ...(options.readSession ? { readSession: options.readSession } : {}),
    now: () => clock.t,
    bootAfterMs: null,
    intervalMs: null,
    log: () => undefined,
    warn: () => undefined,
  })
}

const snapshot = async () => (await service.snapshot()).state
const currentRef = async (ticketId: string) => (await snapshot()).tickets.find((t) => t.id === ticketId)!.nodeSessions!.dev!
const activitiesWith = async (ticketId: string, text: string) =>
  (await snapshot()).activities.filter((a) => a.ticketId === ticketId && a.text.includes(text))

/** 真机形状：assistant 正文没有块，结果块只在 send_message 的 tool/call 入参里。 */
function sendMessageBlockEvents(summary = '#148 子代理完成', verdict = 'pass'): RoundEvent[] {
  const message = `<<<ALFLOW_RESULT>>> ${JSON.stringify({ status: 'completed', summary, verdict })}`
  return [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '已完成本轮工作，结果通过 send_message 发给父会话。' }] } } },
    { type: 'tool/call', data: { name: 'send_message', arguments: JSON.stringify({ message }) } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]
}

async function until(cond: () => Promise<boolean> | boolean, timeoutMs = 3000): Promise<void> {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (await cond()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('until 超时')
}

class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, { name: string; execute(args: any, exec: any): Promise<any> }>()
  register(definition: unknown) {
    const tool = definition as { name: string; execute(args: any, exec: any): Promise<any> }
    this.registered.set(tool.name, tool)
  }
  guard(_guard: (execution: GuardExecution) => string | undefined) {
    return () => undefined
  }
}

const exec = (sessionId: string) => ({ agent: { sessionId }, signal: new AbortController().signal })

describe('#148 F1 陈旧判定按停止时长计时并保留 120s 宽限', () => {
  it('AC-1 完成消息含 send_message 结果块：120s 宽限内不判死/无 recover；60s 兜底自动结算 fallback；不重派', async () => {
    const childId = 'child-148-ac1111'
    const ticket = await dispatchedAtDev(childId)
    clock.t += STALE_RUNNING_EXPIRE_MS + 7 * 60_000 // 轮次年龄 17 分钟（>=10min）
    let handler: ((info: SubagentEndInfo) => void) | undefined
    const events = sendMessageBlockEvents('#148 自动兜底完成', 'pass')
    const watcher = createSettlementWatcher({
      service,
      graceMs: 20,
      sweepAfterMs: null,
      sweepEveryMs: null,
      on: (h) => { handler = h; return () => undefined },
      readSession: async () => ({ events }),
    })
    const worker = makeWorker()
    await worker.runOnce(0) // sync：首次观察到不存活 → 只记 notRunningSince
    let ref = await currentRef(ticket.id)
    expect(ref.state).toBe('running')
    expect(ref.notRunningSince).toBe(clock.t)
    expect(ref.round).toBe(1)
    expect((await activitiesWith(ticket.id, '不存活')).length).toBe(0)
    expect((await snapshot()).obligations!.filter((o) => o.ticketId === ticket.id && o.kind === 'recover')).toHaveLength(0)

    clock.t += 60_000
    await worker.runOnce(0)
    ref = await currentRef(ticket.id)
    expect(ref.state).toBe('running')
    expect((await activitiesWith(ticket.id, '不存活')).length).toBe(0)

    clock.t += 59_000
    await worker.runOnce(0)
    expect((await currentRef(ticket.id)).state).toBe('running')
    expect((await snapshot()).obligations!.filter((o) => o.ticketId === ticket.id && o.kind === 'recover')).toHaveLength(0)

    // subagent/end 到点 → readSession 读到 send_message 入参里的块 → +60s（测试用 20ms）自动 fallback 回写。
    handler?.({ id: childId, name: ref.agentName })
    await until(async () => !!((await currentRef(ticket.id)).finishedAt))
    ref = await currentRef(ticket.id)
    expect(ref.resultSource).toBe('fallback')
    expect(ref.resultStatus).toBe('completed')
    expect(ref.verdict).toBe('pass')
    expect(ref.summary).toBe('#148 自动兜底完成')
    expect(ref.round).toBe(1)
    expect(ref.supersededAt).toBeUndefined()
    expect((await activitiesWith(ticket.id, '已中断被取代')).length).toBe(0)

    // 结算后再跑 sync：只走 pushSettled（advance），绝不生成 recover / 新轮次。
    await worker.runOnce(0)
    expect((await snapshot()).obligations!.filter((o) => o.ticketId === ticket.id && o.kind === 'recover')).toHaveLength(0)
    expect((await currentRef(ticket.id)).round).toBe(1)
    watcher.dispose()
    worker.dispose()
  })

  it('AC-2 无块但本轮有 commit 完成证据：宽限后转 decision writeback，不生成 recover；main.result_missing 可代签', async () => {
    const childId = 'child-148-ac2222'
    const ticket = await dispatchedAtDev(childId)
    clock.t += STALE_RUNNING_EXPIRE_MS + 7 * 60_000
    const ref0 = await currentRef(ticket.id)
    await store.update((s) => {
      s.activities.push({
        id: randomUUID(),
        ticketId: ticket.id,
        type: 'commit',
        actor: ref0.agentName,
        text: '提交主仓库 alflow/t-148 abcdef123456（1 个文件）',
        at: clock.t + 1,
      })
    })
    const worker = makeWorker({ readSession: async () => ({ events: [{ type: 'turn/start' }, { type: 'turn/end' }] }) })
    await worker.runOnce(0) // notRunningSince
    clock.t += STALE_GRACE_MS
    await worker.runOnce(0) // 宽限到 → ended_no_result → F3 decision（不 recover）
    const st = await snapshot()
    const t = st.tickets.find((x) => x.id === ticket.id)!
    expect(t.nodeSessions!.dev!.state).toBe('ended_no_result')
    const recovers = st.obligations!.filter((o) => o.ticketId === ticket.id && o.kind === 'recover')
    expect(recovers).toHaveLength(0)
    const decision = st.obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'decision' && o.dedupeKey.endsWith(':writeback'))
    expect(decision).toBeTruthy()
    expect(decision!.reason).toContain('完成证据')
    expect(decision!.reason).toContain('alflow_record_node_result')
    expect(t.nodeSessions!.dev!.round).toBe(1)

    await worker.runOnce(1) // 处理 decision → notifyResultMissing(decision_required)
    const mainQ = await service.listMainQueue()
    expect(mainQ.some((m) => m.ticketId === ticket.id && m.messageType === 'main.result_missing' && m.reason === 'decision_required')).toBe(true)
    expect((await currentRef(ticket.id)).round).toBe(1)

    const signed = await service.recordResult(
      {
        ticketId: ticket.id,
        nodeId: 'dev',
        round: 1,
        status: 'completed',
        summary: '依据本轮 commit 活动，由 main 代签',
        onBehalfOf: { round: 1 },
        attestation: '本轮已产生 commit 活动但子代理未回写，依据 commit 证据代签。',
      },
      { source: 'main', actorSessionId: 'main-1' },
    )
    expect(signed.resultSource).toBe('main-attested')
    expect((await currentRef(ticket.id)).finishedAt).toBeDefined()
    worker.dispose()
  })

  it('AC-3 无块无完成证据：宽限满才 ended_no_result + recover → 自动重派（此前不判死）', async () => {
    const ticket = await dispatchedAtDev('child-148-ac3333')
    clock.t += STALE_RUNNING_EXPIRE_MS + 7 * 60_000
    const { subagents, activations } = fakeSubagents()
    const worker = makeWorker({ subagents, readSession: async () => ({ events: [{ type: 'turn/start' }, { type: 'turn/end' }] }) })
    await worker.runOnce(0)
    expect((await currentRef(ticket.id)).state).toBe('running')

    clock.t += STALE_GRACE_MS - 1
    await worker.runOnce(0)
    expect((await currentRef(ticket.id)).state).toBe('running')
    expect((await snapshot()).obligations!.filter((o) => o.ticketId === ticket.id && o.kind === 'recover')).toHaveLength(0)

    clock.t += 1
    await worker.runOnce(0)
    expect((await currentRef(ticket.id)).state).toBe('ended_no_result')
    expect((await activitiesWith(ticket.id, '宽限期')).length).toBe(1)
    const recover = (await snapshot()).obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover' && o.dedupeKey.endsWith(':stopped'))
    expect(recover).toBeTruthy()

    await worker.runOnce(1)
    expect(activations).toHaveLength(1)
    expect((await currentRef(ticket.id))).toMatchObject({ round: 2, state: 'running' })
    worker.dispose()
  })

  it('审查 r1-① 复活后再空闲：notRunningSince 重新起算，宽限内不生成 recover', async () => {
    const childId = 'child-148-revive1'
    const ticket = await dispatchedAtDev(childId)
    clock.t += STALE_RUNNING_EXPIRE_MS + 7 * 60_000 // 轮次年龄 17 分钟
    const { subagents, activations } = fakeSubagents()
    const deadWorker = makeWorker({ subagents })
    await deadWorker.runOnce(0)
    const firstSeen = (await currentRef(ticket.id)).notRunningSince
    expect(firstSeen).toBe(clock.t)

    // D3 在 60s 时先把轮次标成 ended_no_result（不是 stale 判死）。
    clock.t += 60_000
    await service.markNodeEndedNoResult(ticket.id, 'dev', { round: 1, reason: 'D3 先标 ended_no_result' })
    expect((await currentRef(ticket.id)).state).toBe('ended_no_result')
    await deadWorker.runOnce(0)
    expect((await snapshot()).obligations!.filter((o) => o.ticketId === ticket.id && o.kind === 'recover')).toHaveLength(0)

    // main 追问 → 子代理复活（isRunning=true）：notRunningSince 被清掉，state 仍是 ended_no_result。
    const aliveWorker = makeWorker({ alive: true, subagents })
    await aliveWorker.runOnce(0)
    let ref = await currentRef(ticket.id)
    expect(ref.notRunningSince).toBeUndefined()
    expect(ref.state).toBe('ended_no_result')

    // 再次空闲：重新记录 notRunningSince，宽限从此刻重新起算。
    await deadWorker.runOnce(0)
    ref = await currentRef(ticket.id)
    expect(ref.notRunningSince).toBe(clock.t)
    expect(ref.state).toBe('ended_no_result')
    expect((await snapshot()).obligations!.filter((o) => o.ticketId === ticket.id && o.kind === 'recover')).toHaveLength(0)

    clock.t += STALE_GRACE_MS - 1
    await deadWorker.runOnce(0)
    expect((await snapshot()).obligations!.filter((o) => o.ticketId === ticket.id && o.kind === 'recover')).toHaveLength(0)

    // 宽限满才生成 recover → 自动重派第 2 轮。
    clock.t += 1
    await deadWorker.runOnce(0)
    expect((await snapshot()).obligations!.filter((o) => o.ticketId === ticket.id && o.kind === 'recover')).toHaveLength(1)
    await deadWorker.runOnce(1)
    expect(activations).toHaveLength(1)
    expect(await currentRef(ticket.id)).toMatchObject({ round: 2, state: 'running' })
    aliveWorker.dispose()
    deadWorker.dispose()
  })
})

describe('#148 F2 recover 执行前二次校验', () => {
  it('AC-4a recover 已创建、执行前轮次被结算 → closedReason=settled，不 dispatch', async () => {
    const ticket = await dispatchedAtDev('child-148-ac4a1')
    clock.t += STALE_RUNNING_EXPIRE_MS + 7 * 60_000
    const { subagents, activations } = fakeSubagents()
    const worker = makeWorker({ subagents })
    await worker.runOnce(0)
    clock.t += STALE_GRACE_MS
    await worker.runOnce(0)
    const recover = (await snapshot()).obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover')
    expect(recover).toBeTruthy()

    await service.recordResult(
      { ticketId: ticket.id, nodeId: 'dev', status: 'completed', summary: 'main 已先行结算' },
      { source: 'main', actorSessionId: 'main-1' },
    )
    await worker.runOnce(1)
    const item = (await snapshot()).obligations!.find((o) => o.id === recover!.id)!
    expect(item.state).toBe('done')
    expect(item.closedReason).toBe('settled')
    expect(activations).toHaveLength(0)
    expect((await currentRef(ticket.id)).round).toBe(1)
    worker.dispose()
  })

  it('AC-4b recover 已创建、未结算但会话事件有可解析结果块 → 先兜底结算再关闭，不 dispatch', async () => {
    const ticket = await dispatchedAtDev('child-148-ac4b1')
    clock.t += STALE_RUNNING_EXPIRE_MS + 7 * 60_000
    const { subagents, activations } = fakeSubagents()
    const events = sendMessageBlockEvents('#148 AC-4b 兜底')
    const worker = makeWorker({ subagents, readSession: async () => ({ events }) })
    await worker.runOnce(0)
    clock.t += STALE_GRACE_MS
    await worker.runOnce(0) // 无失败证据信号 → recover 已创建
    expect((await snapshot()).obligations!.some((o) => o.ticketId === ticket.id && o.kind === 'recover')).toBe(true)

    await worker.runOnce(1) // 领取 recover → F2 二次校验 → fallback 结算 → closedReason=settled
    const ref = await currentRef(ticket.id)
    expect(ref.finishedAt).toBeDefined()
    expect(ref.resultSource).toBe('fallback')
    expect(ref.summary).toBe('#148 AC-4b 兜底')
    const item = (await snapshot()).obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover')!
    expect(item.state).toBe('done')
    expect(item.closedReason).toBe('settled')
    expect(activations).toHaveLength(0)
    expect(ref.round).toBe(1)
    worker.dispose()
  })

  it('审查 r1-② F2 二次校验抛错后当前轮已结算 → 复核 finishedAt，closedReason=settled，不 dispatch', async () => {
    const ticket = await dispatchedAtDev('child-148-f2catch')
    clock.t += STALE_RUNNING_EXPIRE_MS + 7 * 60_000
    const { subagents, activations } = fakeSubagents()
    const worker = makeWorker({ subagents, readSession: async () => ({ events: sendMessageBlockEvents('#148 F2 catch') }) })
    await worker.runOnce(0)
    clock.t += STALE_GRACE_MS
    await worker.runOnce(0) // 无完成证据 → recover 已创建
    expect((await snapshot()).obligations!.some((o) => o.ticketId === ticket.id && o.kind === 'recover')).toBe(true)

    // 模拟 F2 在 recordResult 阶段因并发抛错：结算其实已经落盘（finishedAt 已置）。
    const spy = vi.spyOn(service, 'settleRoundFromSessionIfPossible').mockImplementationOnce(async () => {
      await service.recordResult(
        { ticketId: ticket.id, nodeId: 'dev', status: 'completed', summary: '并发结算已落盘' },
        { source: 'main', actorSessionId: 'main-1' },
      )
      throw new Error('并发结算冲突（模拟）')
    })
    await worker.runOnce(1)
    const item = (await snapshot()).obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover')!
    expect(item.state).toBe('done')
    expect(item.closedReason).toBe('settled')
    expect(activations).toHaveLength(0)
    expect((await currentRef(ticket.id)).round).toBe(1)
    spy.mockRestore()
    worker.dispose()
  })
})

describe('#148 F1 边界 / 重启持久化', () => {
  it('AC-6 轮次年龄 <10min 且 isRunning=false 不判死（记 notRunningSince）；再次存活即清空', async () => {
    const childId = 'child-148-ac6666'
    const ticket = await dispatchedAtDev(childId)
    clock.t += 5 * 60_000
    const deadWorker = makeWorker()
    await deadWorker.runOnce(0)
    let ref = await currentRef(ticket.id)
    expect(ref.state).toBe('running')
    expect(ref.notRunningSince).toBe(clock.t)
    expect((await activitiesWith(ticket.id, '不存活')).length).toBe(0)
    expect((await snapshot()).obligations!.filter((o) => o.ticketId === ticket.id && o.kind === 'recover')).toHaveLength(0)

    const aliveWorker = makeWorker({ alive: true })
    await aliveWorker.runOnce(0)
    ref = await currentRef(ticket.id)
    expect(ref.notRunningSince).toBeUndefined()
    expect(ref.state).toBe('running')

    // 轮次满 10 分钟前（即使 notRunningSince 早已记下）仍不判死：staleEligibleAt 取二者较晚者。
    clock.t = clock.t + 5 * 60_000 - 1
    await deadWorker.runOnce(0)
    expect((await currentRef(ticket.id)).state).toBe('running')
    deadWorker.dispose()
    aliveWorker.dispose()
  })

  it('AC-7 宽限期内重启：notRunningSince 持久化；重启后剩余宽限仍被尊重，启动补扫能结算该轮', async () => {
    const ticket = await dispatchedAtDev('child-148-ac7777')
    clock.t += STALE_RUNNING_EXPIRE_MS + 7 * 60_000
    const workerA = makeWorker()
    await workerA.runOnce(0)
    const seenAt = (await currentRef(ticket.id)).notRunningSince
    expect(seenAt).toBe(clock.t)
    workerA.dispose()

    // 模拟宿主重启：用同一个 store 目录重新创建 service。
    const store2 = createStore(root)
    const service2 = new WorkbenchService(store2, () => clock.t)
    const restored = (await service2.snapshot()).state.tickets.find((t) => t.id === ticket.id)!.nodeSessions!.dev!
    expect(restored.notRunningSince).toBe(seenAt)

    clock.t += 60_000 // 剩一半宽限
    const workerB = makeWorker({ service: service2 })
    await workerB.runOnce(0)
    const mid = (await service2.snapshot()).state.tickets.find((t) => t.id === ticket.id)!.nodeSessions!.dev!
    expect(mid.state).toBe('running')
    expect(mid.notRunningSince).toBe(seenAt)
    workerB.dispose()

    // 启动补扫（默认 15s；测试用 20ms）：readSession 读到 send_message 结果块 → 自动 fallback 结算。
    const events = sendMessageBlockEvents('#148 重启补扫')
    const watcher = createSettlementWatcher({
      service: service2,
      graceMs: 0,
      sweepAfterMs: 20,
      sweepEveryMs: null,
      readSession: async () => ({ events }),
    })
    await until(async () => !!((await service2.snapshot()).state.tickets.find((t) => t.id === ticket.id)!.nodeSessions!.dev!.finishedAt))
    const done = (await service2.snapshot()).state.tickets.find((t) => t.id === ticket.id)!.nodeSessions!.dev!
    expect(done.resultSource).toBe('fallback')
    expect(done.summary).toBe('#148 重启补扫')
    watcher.dispose()
  })
})

describe('#148 F5 record_* 全拒绝留证', () => {
  const newTools = () => {
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    return tools
  }

  it('AC-9 record_round_mismatch / round_superseded / self_review_not_allowed 各留一条含错误码的 host 活动且同轮同码去重', async () => {
    const tools = newTools()
    const tool = (name: string) => tools.registered.get(name)!

    // 1) record_round_mismatch
    const childA = 'child-148-mismatch-a'
    const t1 = await dispatchedAtDev(childA)
    const args1 = { ticketId: t1.id, nodeId: 'dev', round: 99, status: 'completed', summary: 'x' }
    const r1 = await tool('alflow_record_node_result').execute(args1, exec(childA))
    expect(r1.error.code).toBe('record_round_mismatch')
    let comments = (await snapshot()).activities.filter((a) => a.ticketId === t1.id && a.actor === 'host' && a.type === 'comment' && a.text.includes('record_round_mismatch'))
    expect(comments).toHaveLength(1)
    expect(comments[0]!.text).toContain('调用方会话 ' + childA.slice(0, 8))
    expect(comments[0]!.text).toContain('解析来源')
    expect(comments[0]!.text).toContain('目标轮次 99')
    expect(comments[0]!.text).toContain('本轮绑定会话 ' + childA.slice(0, 8))
    await tool('alflow_record_node_result').execute(args1, exec(childA))
    comments = (await snapshot()).activities.filter((a) => a.ticketId === t1.id && a.text.includes('record_round_mismatch'))
    expect(comments).toHaveLength(1)

    // 2) round_superseded
    const childB = 'child-148-superseded-b'
    const t2 = await dispatchedAtDev(childB)
    await service.dispatch({ ticketId: t2.id, nodeId: 'dev', orchestratorSessionId: 'main-1', force: true })
    const r2 = await tool('alflow_record_result').execute({ ticketId: t2.id, nodeId: 'dev', status: 'completed', summary: 'x' }, exec(childB))
    expect(r2.error.code).toBe('round_superseded')
    const comments2 = (await snapshot()).activities.filter((a) => a.ticketId === t2.id && a.actor === 'host' && a.type === 'comment' && a.text.includes('round_superseded'))
    expect(comments2).toHaveLength(1)
    expect(comments2[0]!.text).toContain(shortSessionId(childB))
    await tool('alflow_record_result').execute({ ticketId: t2.id, nodeId: 'dev', status: 'completed', summary: 'x' }, exec(childB))
    expect((await snapshot()).activities.filter((a) => a.ticketId === t2.id && a.text.includes('round_superseded'))).toHaveLength(1)

    // 3) self_review_not_allowed：独立节点不能由 main 无 attestation 代签
    const t3 = await service.createTicket({ creatorSessionId: 'main-1', projectId: indepProjectId, title: '独立票', autoDispatch: false })
    await store.update((s) => {
      const current = s.tickets.find((t) => t.id === t3.id)!
      current.createdAt = clock.t - 60_000
    })
    await service.dispatch({ ticketId: t3.id, nodeId: 'indep', orchestratorSessionId: 'main-1', actor: 'host' })
    await service.bindNodeChild(t3.id, 'indep', 'child-148-independent-c')
    await store.update((s) => { s.obligations = [] })
    const r3 = await tool('alflow_record_result').execute({ ticketId: t3.id, nodeId: 'indep', status: 'completed', summary: 'x' }, exec('main-1'))
    expect(r3.error.code).toBe('self_review_not_allowed')
    const comments3 = (await snapshot()).activities.filter((a) => a.ticketId === t3.id && a.actor === 'host' && a.type === 'comment' && a.text.includes('self_review_not_allowed'))
    expect(comments3).toHaveLength(1)
    expect(comments3[0]!.text).toContain('解析来源')
    await tool('alflow_record_result').execute({ ticketId: t3.id, nodeId: 'indep', status: 'completed', summary: 'x' }, exec('main-1'))
    expect((await snapshot()).activities.filter((a) => a.ticketId === t3.id && a.text.includes('self_review_not_allowed'))).toHaveLength(1)
  })
})
