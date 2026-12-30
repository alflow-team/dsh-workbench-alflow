// #80 宿主派发限流：并发闸门 + 429 独立退避（1/2/4/8 min）+ 连续 3 次熔断 + queued[] / 告警 / 设置。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { Ticket, WorkflowDef, WorkObligation } from '../src/domain/types'
import { STALE_GRACE_MS, STALE_RUNNING_EXPIRE_MS } from '../src/domain/types'
import { createWorkObligationWorker, countRunningNodeSubagents } from '../src/host/work-obligation-worker'
import type { AgentLike, AgentsLike, SubagentsLike } from '../src/host/platform-services'
import {
  DEFAULT_MAX_CONCURRENT_DISPATCHES,
  RATE_LIMIT_BACKOFF_MS,
  isRateLimitError,
  isRateLimitSignal,
  normalizeMaxConcurrentDispatches,
  rateLimitBackoffMs,
} from '../src/domain/rate-limit'
import { deriveRoundOutcome, isRateLimitedRound, type RoundEvent } from '../src/host/round-outcome'
import { createSettlementWatcher } from '../src/host/settlement'
import real429Events from './fixtures/rate-limit-429-events.json'

const flow: WorkflowDef = {
  templateId: 't-rate-limit',
  name: 'rate limit flow',
  version: '1',
  steps: [
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'qa', title: '质量验收', assigneeRole: 'tester', gate: true },
  ],
  edges: [{ from: 'dev', to: 'qa' }],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string
let clock: { t: number }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-rate-limit-'))
  store = createStore(root)
  clock = { t: 1_800_000_000_000 }
  service = new WorkbenchService(store, () => clock.t)
  await service.importWorkflow(flow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-rate-limit' })).id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const idleAgent = (id: string): AgentLike => ({ id, status: 'idle', steer() {}, followup() {} })
const runningAgent = (id: string): AgentLike => ({ id, status: 'running', steer() {}, followup() {} })

/** 一个「当前轮已派发、已绑定」的轮次（用于占并发名额 / 结算测试），不带自动派发工作项。 */
async function dispatchedTicket(title: string, childId?: string): Promise<Ticket> {
  const ticket = await service.createTicket({ projectId, title, creatorSessionId: 'main-1', autoDispatch: false })
  await service.dispatch({ ticketId: ticket.id, nodeId: 'dev', orchestratorSessionId: 'main-1', actor: 'host' })
  if (childId) await service.bindNodeChild(ticket.id, 'dev', childId)
  return ticket
}

function fakeSubagents(opts: { failWith?: Error } = {}) {
  const activations: Array<{ name?: string }> = []
  const subagents: SubagentsLike = {
    async startActivation(spec) {
      activations.push(spec as unknown as { name?: string })
      if (opts.failWith) throw opts.failWith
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
  agents?: AgentsLike
  subagents?: SubagentsLike
  readSession?: (sessionId: string) => Promise<{ events?: RoundEvent[] } | undefined>
} = {}) {
  const agents: AgentsLike = options.agents ?? { get: (id) => (id === 'main-1' ? idleAgent(id) : undefined) }
  return createWorkObligationWorker({
    service,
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

const obligationOf = async (ticketId: string, kind?: WorkObligation['kind']): Promise<WorkObligation> => {
  const state = (await service.read()).state
  const item = state.obligations!.find((entry) => entry.ticketId === ticketId && (!kind || entry.kind === kind))
  if (!item) throw new Error(`obligation not found: ${ticketId} ${kind ?? ''}`)
  return item
}

describe('#80 rate-limit 纯函数', () => {
  it('结构化契约：status / code / message 同时命中才判 429；「429 个用例通过」不误判', () => {
    expect(isRateLimitSignal({ status: 429 })).toBe(true)
    expect(isRateLimitSignal({ statusCode: 429 })).toBe(true)
    expect(isRateLimitSignal({ code: 'RATE_LIMIT' })).toBe(true)
    expect(isRateLimitSignal({ code: 'rate_limit' })).toBe(true)
    expect(isRateLimitSignal({ code: 'rate_limited' })).toBe(true)
    expect(isRateLimitSignal({ code: 'rate_limit_exceeded' })).toBe(true)
    expect(isRateLimitSignal({ code: 1302 })).toBe(true)
    expect(isRateLimitSignal({ message: '429 Too Many Requests' })).toBe(true)
    expect(isRateLimitSignal({ message: '429: quota exceeded' })).toBe(true)
    expect(isRateLimitSignal({ message: '429 个用例通过' })).toBe(false)
    expect(isRateLimitSignal({ message: 'rate limit exceeded' })).toBe(false)
    expect(isRateLimitSignal({ message: '普通失败' })).toBe(false)
    expect(isRateLimitSignal({ code: 'SERVER', status: 500, message: 'internal server error' })).toBe(false)
    expect(isRateLimitSignal({})).toBe(false)
    expect(isRateLimitSignal(undefined)).toBe(false)
  })

  it('isRateLimitError 只读结构化字段与 cause 链；错误文本里单独的 429 数字不误判', () => {
    expect(isRateLimitError(new Error('429 Too Many Requests'))).toBe(true)
    expect(isRateLimitError(new Error('429 个用例通过'))).toBe(false)
    expect(isRateLimitError(Object.assign(new Error('x'), { status: 429 }))).toBe(true)
    expect(isRateLimitError({ message: 'boom', cause: { code: 'RATE_LIMIT' } })).toBe(true)
    expect(isRateLimitError('boom')).toBe(false)
    expect(isRateLimitError(undefined)).toBe(false)
  })

  it('退避表 1/2/4/8 分钟（封顶 8）；并发上限校验 1–32 整数，默认 6', () => {
    expect([...RATE_LIMIT_BACKOFF_MS]).toEqual([60_000, 120_000, 240_000, 480_000])
    expect([1, 2, 3, 4, 5, 9].map(rateLimitBackoffMs)).toEqual([60_000, 120_000, 240_000, 480_000, 480_000, 480_000])
    expect(DEFAULT_MAX_CONCURRENT_DISPATCHES).toBe(6)
    expect(normalizeMaxConcurrentDispatches(1)).toBe(1)
    expect(normalizeMaxConcurrentDispatches(32)).toBe(32)
    for (const bad of [0, -1, 33, 1.5, '6', null, undefined, Number.NaN]) {
      expect(normalizeMaxConcurrentDispatches(bad)).toBeUndefined()
    }
  })
})

describe('#80 settings.maxConcurrentDispatches（AC-S1–S4）', () => {
  it('默认缺省 6；1–32 整数合法；null 恢复默认；落盘后重启仍在', async () => {
    expect((await service.getSettings()).maxConcurrentDispatches).toBeUndefined()
    for (const bad of [0, -1, 33, 1.5, '6']) {
      await expect(service.updateSettings({ maxConcurrentDispatches: bad as unknown as number })).rejects.toMatchObject({
        code: 'invalid_threshold',
        status: 422,
      })
    }
    expect(await service.updateSettings({ maxConcurrentDispatches: 1 })).toMatchObject({ maxConcurrentDispatches: 1 })
    expect(await service.updateSettings({ maxConcurrentDispatches: 32 })).toMatchObject({ maxConcurrentDispatches: 32 })
    expect(await service.updateSettings({ maxConcurrentDispatches: 4 })).toMatchObject({ maxConcurrentDispatches: 4 })

    const reopened = new WorkbenchService(createStore(root), () => clock.t)
    expect((await reopened.getSettings()).maxConcurrentDispatches).toBe(4)

    const cleared = await reopened.updateSettings({ maxConcurrentDispatches: null })
    expect(cleared.maxConcurrentDispatches).toBeUndefined()
    const reopenedAgain = new WorkbenchService(createStore(root), () => clock.t)
    expect((await reopenedAgain.getSettings()).maxConcurrentDispatches).toBeUndefined()
  })
})

describe('#80 并发闸门（AC-G1–G6）', () => {
  it('AC-G1/G3/G4 达上限：新 dispatch 不被领取、attempts 不增、无活动；queued[] 给 concurrency_limit；在跑数下降后自动继续', async () => {
    await service.updateSettings({ maxConcurrentDispatches: 2 })
    const a = await dispatchedTicket('在跑 A', 'child-a')
    const b = await dispatchedTicket('在跑 B', 'child-b')
    const c = await service.createTicket({ projectId, title: '等待派发 C', creatorSessionId: 'main-1' })
    const beforeRead = await service.read()
    const itemBefore = beforeRead.state.obligations!.find((o) => o.ticketId === c.id && o.kind === 'dispatch')!
    const activityCountBefore = beforeRead.state.activities.filter((x) => x.ticketId === c.id).length

    const agents1: AgentsLike = {
      get: (id) => (id === 'child-a' || id === 'child-b' ? runningAgent(id) : id === 'main-1' ? idleAgent(id) : undefined),
    }
    const worker1 = makeWorker({ agents: agents1 })
    await worker1.runOnce(2)
    worker1.dispose()

    const after = await service.read()
    const itemC = after.state.obligations!.find((o) => o.id === itemBefore.id)!
    expect(itemC.state).toBe('pending')
    expect(itemC.attempts).toBe(0)
    expect(itemC.availableAt).toBe(itemBefore.availableAt)
    expect(itemC.lastError).toBeUndefined()
    expect(itemC.gateSkip).toMatchObject({ reason: 'concurrency_limit', running: 2, limit: 2 })
    expect(after.state.activities.filter((x) => x.ticketId === c.id)).toHaveLength(activityCountBefore)
    expect((after.state.inbox ?? []).filter((e) => e.ticketId === c.id)).toEqual([])

    const snapshot = await service.orchestrationSnapshot({ projectId })
    const queued = snapshot.queued.find((q) => q.itemId === itemC.id)!
    expect(queued.reason).toBe('concurrency_limit')
    expect(queued.suggestedAction).toContain('当前 2')
    expect(queued.suggestedAction).toContain('上限 2')
    expect(queued.suggestedAction).toContain('maxConcurrentDispatches')

    // 在跑数下降（child-b 不再存活）→ 下一周期自动继续派发；不中断仍在跑的 child-a。
    const agents2: AgentsLike = {
      get: (id) => (id === 'child-a' ? runningAgent(id) : id === 'main-1' ? idleAgent(id) : undefined),
    }
    const { subagents, activations } = fakeSubagents()
    const worker2 = makeWorker({ agents: agents2, subagents })
    await worker2.runOnce(1)
    worker2.dispose()

    expect(activations).toHaveLength(1)
    const final = await service.read()
    expect(final.state.obligations!.find((o) => o.id === itemC.id)!.state).toBe('done')
    expect(final.state.obligations!.find((o) => o.id === itemC.id)!.gateSkip).toBeUndefined()
    expect(final.state.tickets.find((t) => t.id === c.id)!.nodeSessions?.dev?.sessionId).toBe('child-new-1')
    // 在跑的两个子代理没有被中断 / 取代。
    expect(final.state.tickets.find((t) => t.id === a.id)!.nodeSessions?.dev).toMatchObject({ state: 'running', sessionId: 'child-a' })
    expect(final.state.tickets.find((t) => t.id === b.id)!.nodeSessions?.dev).toMatchObject({ state: 'running', sessionId: 'child-b' })
  })

  it('AC-A1 闸门持续跳过 >10 分钟（gateSkip.since 起算）写一条 queue-stuck，detail 带当前并发数与上限，不重复', async () => {
    const c = await service.createTicket({ projectId, title: '闸门告警', creatorSessionId: 'main-1' })
    const before = (await service.read()).state.obligations!.find((o) => o.ticketId === c.id && o.kind === 'dispatch')!
    await store.update((state) => {
      const item = state.obligations!.find((o) => o.id === before.id)!
      item.gateSkip = { reason: 'concurrency_limit', since: clock.t - 600_001, lastSeenAt: clock.t - 5_000, running: 2, limit: 2 }
    })
    await service.syncWorkObligations({ now: clock.t, isRunning: () => true })
    await service.syncWorkObligations({ now: clock.t + 5_000, isRunning: () => true })
    const after = await service.read()
    const stuck = (after.state.inbox ?? []).filter((e) => e.dedupeKey === `queue-stuck:${before.id}`)
    expect(stuck).toHaveLength(1)
    expect(stuck[0]!.reason).toBe('queue_stuck')
    expect(stuck[0]!.detail).toContain('当前并发 2')
    expect(stuck[0]!.detail).toContain('上限 2')
    expect(after.state.obligations!.find((o) => o.id === before.id)!.alertedAt).toBe(clock.t)
    expect(after.state.obligations!.find((o) => o.id === before.id)!.attempts).toBe(0)
  })

  it('AC-G3 集成：15 个待派发工作项 + 上限 6 → 只派发 6 个，其余 9 个保持 pending、attempts=0、无失败记录', async () => {
    await service.updateSettings({ maxConcurrentDispatches: 6 })
    const tickets: Ticket[] = []
    for (let i = 0; i < 15; i++) {
      tickets.push(await service.createTicket({ projectId, title: `批量派发 ${i}`, creatorSessionId: 'main-1' }))
    }
    // 模拟平台的 live Agent 集合：startActivation 之后该 child 就「在跑」。
    const live = new Set<string>()
    const agents: AgentsLike = {
      get: (id) => (id === 'main-1' ? idleAgent(id) : live.has(id) ? runningAgent(id) : undefined),
    }
    const activations: Array<{ name?: string }> = []
    const subagents: SubagentsLike = {
      async startActivation(spec) {
        const childId = `child-${activations.length + 1}`
        activations.push(spec as unknown as { name?: string })
        live.add(childId)
        return { childId, name: spec.name ?? 'x', messageId: 'm', result: Promise.resolve({}), dispose: async () => undefined }
      },
    }
    const worker = makeWorker({ agents, subagents })
    await worker.runOnce(15)
    // 同周期继续调用（上限已满 → 不得再派）。
    await worker.runOnce(15)
    worker.dispose()

    expect(activations).toHaveLength(6)
    const state = (await service.read()).state
    const items = state.obligations!.filter((o) => tickets.some((t) => t.id === o.ticketId) && o.kind === 'dispatch')
    const done = items.filter((o) => o.state === 'done')
    const pending = items.filter((o) => o.state === 'pending')
    expect(done).toHaveLength(6)
    expect(pending).toHaveLength(9)
    for (const item of pending) {
      expect(item.attempts).toBe(0)
      expect(item.lastError).toBeUndefined()
      expect(item.gateSkip).toMatchObject({ reason: 'concurrency_limit', running: 6, limit: 6 })
    }
    // 没被派发的票没有失败记录（无 comment / error 活动、无收件箱）。
    const pendingTicketIds = new Set(pending.map((o) => o.ticketId))
    expect(state.activities.filter((a) => a.ticketId && pendingTicketIds.has(a.ticketId) && (a.type === 'comment' || a.type === 'error'))).toEqual([])
    expect((state.inbox ?? []).filter((e) => e.ticketId && pendingTicketIds.has(e.ticketId))).toEqual([])
  })

  it('AC-G5 force 不绕过闸门：达上限时 alflow_dispatch(force=true) 仍只排队、不启动', async () => {
    await service.updateSettings({ maxConcurrentDispatches: 1 })
    await dispatchedTicket('在跑', 'child-a')
    const c = await service.createTicket({ projectId, title: 'force 排队', creatorSessionId: 'main-1' })
    const queued = await service.queueDispatch({ ticketId: c.id, nodeId: 'dev', orchestratorSessionId: 'main-1', force: true })
    expect(queued.queued).toBe(true)

    const agents: AgentsLike = { get: (id) => (id === 'child-a' ? runningAgent(id) : id === 'main-1' ? idleAgent(id) : undefined) }
    const { subagents, activations } = fakeSubagents()
    const worker = makeWorker({ agents, subagents })
    await worker.runOnce(1)
    worker.dispose()

    expect(activations).toHaveLength(0)
    const item = await obligationOf(c.id, 'recover')
    expect(item.state).toBe('pending')
    expect(item.attempts).toBe(0)
    expect(item.force).toBe(true)
    expect(item.gateSkip).toBeTruthy()
  })

  it('AC-G2 达上限时 advance / decision 仍可领取（kind 过滤只挡 dispatch / recover）', async () => {
    await service.updateSettings({ maxConcurrentDispatches: 1 })
    await dispatchedTicket('在跑', 'child-a')
    const c = await service.createTicket({ projectId, title: '等决策', creatorSessionId: 'main-1' })
    await store.update((state) => {
      state.obligations!.push({
        id: 'decision-g2',
        dedupeKey: `decision:${c.id}:dev:test:g2`,
        engineVersion: 5,
        ticketId: c.id,
        projectId,
        nodeId: 'dev',
        kind: 'decision',
        state: 'pending',
        reason: '需要编排决定',
        attempts: 0,
        availableAt: clock.t,
        createdAt: clock.t,
        updatedAt: clock.t,
      })
    })
    const agents: AgentsLike = { get: (id) => (id === 'child-a' ? runningAgent(id) : id === 'main-1' ? idleAgent(id) : undefined) }
    const worker = makeWorker({ agents })
    await worker.runOnce(1)
    worker.dispose()

    const after = await service.read()
    const decision = after.state.obligations!.find((o) => o.id === 'decision-g2')!
    expect(decision.attempts).toBe(1)
    expect(decision.state).toBe('waiting_user')
    const dispatch = after.state.obligations!.find((o) => o.ticketId === c.id && o.kind === 'dispatch')!
    expect(dispatch.attempts).toBe(0)
    expect(dispatch.state).toBe('pending')
    expect(dispatch.gateSkip).toBeTruthy()
  })

  it('AC-G6 countRunningNodeSubagents 只数本机存活且未结算的 nodeSessions 轮次', () => {
    const state = {
      tickets: [
        {
          nodeSessions: {
            a: { sessionId: 'live-1', state: 'running' },
            b: { sessionId: 'live-2', state: 'running', finishedAt: 1 },
            c: { sessionId: 'live-3', state: 'superseded' },
            d: { sessionId: 'live-4', state: 'running', supersededAt: 1 },
            e: { sessionId: '', state: 'running' },
            f: { sessionId: 'gone', state: 'running' },
            g: { sessionId: 'live-5', state: 'running', interruptedAt: 1 },
          },
        },
        { nodeSessions: { h: { sessionId: 'idle-1', state: 'running' } } },
      ],
    } as unknown as { tickets: Array<{ nodeSessions: Record<string, Record<string, unknown>> }> }
    const agents: AgentsLike = {
      get: (id) => (id === 'live-1' || id === 'live-2' || id === 'live-3' || id === 'live-4' ? runningAgent(id) : id === 'idle-1' ? idleAgent(id) : undefined),
    }
    // interruptedAt 的轮次平台已经不存活（live-5 不在 agents 里）→ 不计；idle-1 不计；finished / superseded / 空 sessionId 不计。
    expect(countRunningNodeSubagents(state as unknown as Parameters<typeof countRunningNodeSubagents>[0], agents)).toBe(1)
  })
})

describe('#80 429 独立退避 + 连续 3 次熔断（AC-R1 / AC-B1–B3）', () => {
  it('派发期 429：1/2/4 min 退避（不是普通 1/5/15）→ 第 3 次熔断 blocked(waiting_host)，只写一条 comment', async () => {
    const ticket = await service.createTicket({ projectId, title: '派发期 429', creatorSessionId: 'main-1' })
    const { subagents } = fakeSubagents({ failWith: new Error('429 Too Many Requests: 5h limit exceeded') })
    const worker = makeWorker({ subagents })

    await worker.runOnce(1)
    let item = await obligationOf(ticket.id)
    expect(item.state).toBe('pending')
    expect(item.attempts).toBe(1)
    expect(item.availableAt - clock.t).toBe(60_000)
    expect(item.rateLimit).toMatchObject({ strike: 1 })
    expect(item.lastError).toContain('429')
    expect((await service.read()).state.tickets.find((t) => t.id === ticket.id)!.rateLimit?.strikes).toBe(1)

    clock.t = item.availableAt
    await worker.runOnce(1)
    item = await obligationOf(ticket.id)
    expect(item.state).toBe('pending')
    expect(item.attempts).toBe(2)
    expect(item.availableAt - clock.t).toBe(120_000)
    expect(item.rateLimit).toMatchObject({ strike: 2 })
    expect((await service.read()).state.tickets.find((t) => t.id === ticket.id)!.status).toBe('dev')

    clock.t = item.availableAt
    await worker.runOnce(1)
    worker.dispose()

    const after = await service.read()
    const blocked = after.state.tickets.find((t) => t.id === ticket.id)!
    expect(blocked.status).toBe('blocked')
    expect(blocked.blockedFrom).toBe('dev')
    expect(blocked.waitReason).toBe('waiting_host')
    expect(blocked.waitReason).not.toBe('waiting_human')
    expect(blocked.executionState).toBe('blocked')
    expect(blocked.rateLimit).toMatchObject({ nodeId: 'dev', strikes: 3 })
    expect(blocked.rateLimit?.blockedAt).toBe(clock.t)
    // 该节点活跃的 dispatch / recover 项全部关闭（closedReason=rate_limited），后续不再触发 queue-stuck。
    const closed = after.state.obligations!.filter((o) => o.ticketId === ticket.id)
    expect(closed).toHaveLength(1)
    expect(closed[0]).toMatchObject({ state: 'done', closedReason: 'rate_limited' })
    const comments = after.state.activities.filter(
      (x) => x.ticketId === ticket.id && x.type === 'comment' && x.text.includes('连续 3 次'),
    )
    expect(comments).toHaveLength(1)
    expect(comments[0]!.text).toContain('waiting_host')
    expect(comments[0]!.text).toContain('解除')
    expect(after.state.inbox?.filter((e) => e.ticketId === ticket.id && e.type === 'user_action_required') ?? []).toEqual([])
  })

  it('AC-B6 queueDispatch(force=true) 解除熔断：回 blockedFrom、计数清零、重新入队可用', async () => {
    const ticket = await service.createTicket({ projectId, title: 'force 解除', creatorSessionId: 'main-1' })
    await service.recordRateLimitStrike(ticket.id, 'dev', { now: clock.t })
    await service.recordRateLimitStrike(ticket.id, 'dev', { now: clock.t })
    await service.recordRateLimitStrike(ticket.id, 'dev', { now: clock.t })
    expect((await service.read()).state.tickets.find((t) => t.id === ticket.id)!.status).toBe('blocked')

    const forced = await service.queueDispatch({ ticketId: ticket.id, nodeId: 'dev', orchestratorSessionId: 'main-1', force: true })
    expect(forced.queued).toBe(true)
    const after = await service.read()
    const t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(t.status).toBe('dev')
    expect(t.blockedFrom).toBeUndefined()
    expect(t.rateLimit).toBeUndefined()
    expect(t.waitReason).toBeUndefined()
    const active = after.state.obligations!.filter((o) => o.ticketId === ticket.id && ['pending', 'leased'].includes(o.state))
    expect(active.some((o) => o.kind === 'recover')).toBe(true)
  })

  it('AC-B6 move_ticket 回 blockedFrom 解除熔断：计数清零，可重新派发', async () => {
    const ticket = await service.createTicket({ projectId, title: 'move 解除', creatorSessionId: 'main-1' })
    for (let i = 0; i < 3; i++) await service.recordRateLimitStrike(ticket.id, 'dev', { now: clock.t })
    const moved = await service.moveTicket({ ticketId: ticket.id, to: 'dev', actor: 'main', reason: '配额已缓解，解除限流熔断' })
    expect(moved.ticket.status).toBe('dev')
    expect(moved.ticket.rateLimit).toBeUndefined()
    // 回到 blockedFrom 后宿主的对账会重新生成 pending 的 dispatch 项（或 queueDispatch 幂等返回它）。
    const after = await service.read()
    const active = after.state.obligations!.filter(
      (o) => o.ticketId === ticket.id && (o.kind === 'dispatch' || o.kind === 'recover') && (o.state === 'pending' || o.state === 'leased'),
    )
    expect(active.length).toBe(1)
    expect(active[0]!.state).toBe('pending')
  })

  it('AC-B4/B5：连续计数落盘且重启仍在；非限流结算 / 非限流失败清零', async () => {
    const ticket = await dispatchedTicket('计数清零', 'child-reset')
    await service.recordRateLimitStrike(ticket.id, 'dev', { now: clock.t })
    await service.recordRateLimitStrike(ticket.id, 'dev', { now: clock.t })
    const reopened = new WorkbenchService(createStore(root), () => clock.t)
    expect((await reopened.read()).state.tickets.find((t) => t.id === ticket.id)!.rateLimit?.strikes).toBe(2)

    await service.recordResult({ ticketId: ticket.id, nodeId: 'dev', status: 'completed', summary: '普通成功结算' })
    expect((await service.read()).state.tickets.find((t) => t.id === ticket.id)!.rateLimit).toBeUndefined()
  })

  it('AC-R3 普通失败仍走原退避表且不标 rateLimit，并清零既有连续计数', async () => {
    const ticket = await service.createTicket({ projectId, title: '普通失败', creatorSessionId: 'main-1' })
    await service.recordRateLimitStrike(ticket.id, 'dev', { now: clock.t })
    const { subagents } = fakeSubagents({ failWith: new Error('startActivation 模拟普通失败') })
    const worker = makeWorker({ subagents })
    await worker.runOnce(1)
    worker.dispose()
    const item = await obligationOf(ticket.id)
    expect(item.state).toBe('pending')
    expect(item.attempts).toBe(1)
    expect(item.availableAt - clock.t).toBe(60_000)
    expect(item.rateLimit).toBeUndefined()
    expect((await service.read()).state.tickets.find((t) => t.id === ticket.id)!.rateLimit).toBeUndefined()
    expect(item.lastError).toContain('普通失败')
  })
})

describe('#80 轮次结算路径（AC-R2 / AC-R4 / AC-R5）', () => {
  it('AC-R2：settlement 读到 turn/end 的结构化 429 → recover 带独立退避 + 限流标记；无 decision:writeback / notifyResultMissing', async () => {
    const ticket = await dispatchedTicket('轮次 429', 'child-429')
    const events = real429Events as unknown as RoundEvent[]
    expect(isRateLimitedRound(events)).toBe(true)
    expect(deriveRoundOutcome(events)).toMatchObject({ status: 'failed', rateLimit: true })

    const watcher = createSettlementWatcher({ service, graceMs: 20, sweepAfterMs: null, sweepEveryMs: null })
    await watcher.settle('child-429', undefined, { events })
    watcher.dispose()

    const after = await service.read()
    const t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(t.rateLimit).toMatchObject({ nodeId: 'dev', strikes: 1 })
    expect(t.nodeSessions!.dev!.resultStatus).toBe('failed')
    const recover = after.state.obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover')!
    expect(recover.availableAt).toBe(clock.t + 60_000)
    expect(recover.rateLimit).toMatchObject({ strike: 1, retryAt: clock.t + 60_000 })
    expect(recover.attempts).toBe(0)
    expect(after.state.obligations!.some((o) => o.ticketId === ticket.id && o.dedupeKey.includes(':writeback'))).toBe(false)
    expect(after.state.inbox?.filter((e) => e.ticketId === ticket.id && e.type === 'user_action_required') ?? []).toEqual([])

    // 同一个已结算轮次再次兜底：fallback 幂等，不重复计次。
    const watcher2 = createSettlementWatcher({ service, graceMs: 20, sweepAfterMs: null, sweepEveryMs: null })
    await watcher2.settle('child-429', undefined, { events })
    watcher2.dispose()
    expect((await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!.rateLimit?.strikes).toBe(1)
  })

  it('AC-R4/R5 负对照：正文 / summary / 票面里的 429 与 rate limit 不判为限流；纯数字 429 也不判', () => {
    const chatter: RoundEvent[] = [
      { type: 'turn/start', data: { turn: 1 } },
      {
        type: 'assistant/message',
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '429 rate limit 限流 quota 这些都只是正文' }] } },
      },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    expect(isRateLimitedRound(chatter)).toBe(false)
    expect(deriveRoundOutcome(chatter, '票面描述里也有 429 与 rate limit').rateLimit).toBeUndefined()

    const numeric: RoundEvent[] = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: '429 个用例通过' } } } },
    ]
    expect(isRateLimitedRound(numeric)).toBe(false)
    expect(deriveRoundOutcome(numeric)).toMatchObject({ status: 'failed' })
    expect(deriveRoundOutcome(numeric).rateLimit).toBeUndefined()

    const structured: RoundEvent[] = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: '请求失败', code: 'RATE_LIMIT', status: 429 } } } },
    ]
    expect(isRateLimitedRound(structured)).toBe(true)
    expect(deriveRoundOutcome(structured).rateLimit).toBe(true)
  })
})

describe('#80 queued[] rate_limited（AC-Q1 / Q2 / A2）', () => {
  it('rate_limited 优先于通用 backoff，带建议动作；退避中不写 queue-stuck', async () => {
    const ticket = await service.createTicket({ projectId, title: '限流退避可见', creatorSessionId: 'main-1' })
    const createdAt = clock.t - 11 * 60_000
    await store.update((state) => {
      state.obligations = [{
        id: 'rl',
        dedupeKey: 'test:rl',
        engineVersion: 5,
        ticketId: ticket.id,
        projectId,
        nodeId: 'dev',
        kind: 'recover',
        state: 'pending',
        reason: '当前轮执行失败',
        attempts: 2,
        availableAt: clock.t + 60_000,
        createdAt,
        updatedAt: createdAt,
        rateLimit: { at: clock.t - 5_000, strike: 2, retryAt: clock.t + 60_000 },
      }]
    })
    const snapshot = await service.orchestrationSnapshot({ projectId })
    const queued = snapshot.queued.find((q) => q.itemId === 'rl')!
    expect(queued.reason).toBe('rate_limited')
    expect(queued.suggestedAction).toContain('重试')
    expect(queued.suggestedAction).toContain('blocked(waiting_host)')
    expect((snapshot.counts.queued as Record<string, number>).rate_limited).toBe(1)

    await service.syncWorkObligations({ now: clock.t })
    expect((await service.read()).state.inbox?.some((e) => e.dedupeKey === 'queue-stuck:rl') ?? false).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 代码审查 r2 修复（M1 / M2 / M3 / m1）：2026-12-28 第 2 轮
// ---------------------------------------------------------------------------
describe('#80 r2 M1：结构化 429 在 unknown / aborted|disposed / runtimeInterrupted 分支不丢', () => {
  const retry429 = { type: 'llm/retry', data: { retry: 1, failure: { message: '429 Too Many Requests', code: 'RATE_LIMIT', status: 429 } } }

  it('M1-a：turn/start + llm/retry(429) + turn/end(completed) 无 goal/sentinel → failed+rateLimit → 退避 recover', async () => {
    const events: RoundEvent[] = [
      { type: 'turn/start', data: { turn: 1 } },
      retry429,
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    expect(isRateLimitedRound(events)).toBe(true)
    expect(deriveRoundOutcome(events)).toMatchObject({ status: 'failed', rateLimit: true })

    const ticket = await dispatchedTicket('M1 unknown 429', 'child-m1-a')
    const watcher = createSettlementWatcher({ service, graceMs: 20, sweepAfterMs: null, sweepEveryMs: null })
    await watcher.settle('child-m1-a', undefined, { events })
    watcher.dispose()

    const after = await service.read()
    const t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(t.rateLimit).toMatchObject({ nodeId: 'dev', strikes: 1 })
    expect(t.nodeSessions!.dev!.resultStatus).toBe('failed')
    expect(t.nodeSessions!.dev!.finishedAt).toBe(clock.t)
    expect(t.nodeSessions!.dev!.interruptedAt).toBeUndefined()
    const recover = after.state.obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover')!
    expect(recover.availableAt).toBe(clock.t + 60_000)
    expect(recover.rateLimit).toMatchObject({ strike: 1 })
    expect(after.state.obligations!.some((o) => o.ticketId === ticket.id && o.dedupeKey.includes(':writeback'))).toBe(false)
    expect(after.state.inbox?.filter((e) => e.ticketId === ticket.id && e.type === 'user_action_required') ?? []).toEqual([])
  })

  it('M1-b：llm/retry(429) + turn/end(disposed) → runtimeInterrupted+rateLimit；不 resume、不标 interrupted，走退避', async () => {
    const events: RoundEvent[] = [
      { type: 'turn/start', data: { turn: 1 } },
      retry429,
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'disposed' } } },
    ]
    expect(deriveRoundOutcome(events)).toMatchObject({ status: 'failed', runtimeInterrupted: true, rateLimit: true })

    const ticket = await dispatchedTicket('M1 disposed 429', 'child-m1-b')
    let resumed = 0
    const watcher = createSettlementWatcher({
      service,
      graceMs: 20,
      sweepAfterMs: null,
      sweepEveryMs: null,
      resume: async () => { resumed++ },
    })
    await watcher.settle('child-m1-b', undefined, { events })
    watcher.dispose()

    expect(resumed).toBe(0)
    const after = await service.read()
    const t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(t.rateLimit).toMatchObject({ nodeId: 'dev', strikes: 1 })
    expect(t.nodeSessions!.dev!.interruptedAt).toBeUndefined()
    expect(t.nodeSessions!.dev!.resultStatus).toBe('failed')
    const recover = after.state.obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover')!
    expect(recover.availableAt).toBe(clock.t + 60_000)
    expect(recover.rateLimit).toMatchObject({ strike: 1 })
  })

  it('M1-c：turn/end error="inactive context" + llm/retry(429) → 不再先 markNodeInterrupted + resume', async () => {
    const events: RoundEvent[] = [
      { type: 'turn/start', data: { turn: 1 } },
      retry429,
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'inactive context' } } } },
    ]
    expect(deriveRoundOutcome(events)).toMatchObject({ status: 'failed', runtimeInterrupted: true, rateLimit: true })

    const ticket = await dispatchedTicket('M1 inactive context 429', 'child-m1-c')
    let resumed = 0
    const watcher = createSettlementWatcher({
      service,
      graceMs: 20,
      sweepAfterMs: null,
      sweepEveryMs: null,
      resume: async () => { resumed++ },
    })
    await watcher.settle('child-m1-c', undefined, { events })
    watcher.dispose()

    expect(resumed).toBe(0)
    const after = await service.read()
    const t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(t.rateLimit).toMatchObject({ nodeId: 'dev', strikes: 1 })
    expect(t.nodeSessions!.dev!.interruptedAt).toBeUndefined()
    const recover = after.state.obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover')!
    expect(recover.availableAt).toBe(clock.t + 60_000)
  })
})

describe('#80 r2 M2：工作项 rateLimit 标记在领取 / 普通失败 / 复活时清除', () => {
  it('M2：429 退避到期后普通失败 → 旧 rateLimit 标记清除，queued[] 不是 rate_limited，且能写 queue-stuck', async () => {
    const ticket = await service.createTicket({ projectId, title: 'M2 陈旧标记', creatorSessionId: 'main-1' })
    let failure: Error = new Error('429 Too Many Requests: quota exceeded')
    const subagents: SubagentsLike = {
      async startActivation() {
        throw failure
      },
    }
    const worker = makeWorker({ subagents })
    await worker.runOnce(1)
    let item = await obligationOf(ticket.id)
    expect(item.rateLimit).toBeTruthy()
    expect(item.availableAt - clock.t).toBe(60_000)

    clock.t = item.availableAt
    failure = new Error('启动失败：普通错误')
    await worker.runOnce(1)
    worker.dispose()

    item = await obligationOf(ticket.id)
    expect(item.state).toBe('pending')
    expect(item.attempts).toBe(2)
    expect(item.rateLimit).toBeUndefined()
    expect(item.availableAt - clock.t).toBe(300_000) // 普通失败表第 2 档 5 min，不是限流 2 min
    const snapshot = await service.orchestrationSnapshot({ projectId })
    const queued = snapshot.queued.find((q) => q.itemId === item.id)
    expect(queued?.reason).not.toBe('rate_limited')
    expect(queued?.reason).toBe('backoff')

    // 退避到期后仍无人领取 >10 分钟 → queue-stuck 必须能写（旧行为会被残留的 rateLimit 抑制）。
    clock.t = item.availableAt + 600_001
    await service.syncWorkObligations({ now: clock.t, isRunning: () => false })
    const stuck = (await service.read()).state.inbox?.filter((e) => e.dedupeKey === `queue-stuck:${item.id}`) ?? []
    expect(stuck).toHaveLength(1)
    expect(stuck[0]!.reason).toBe('queue_stuck')
  })

  it('M2：领取 / 普通失败都清掉工作项上的 rateLimit 标记（claim 前仍在，claim 后消失）', async () => {
    const ticket = await service.createTicket({ projectId, title: 'M2 claim 清标记', creatorSessionId: 'main-1' })
    const item0 = await obligationOf(ticket.id)
    await store.update((state) => {
      const item = state.obligations!.find((o) => o.id === item0.id)!
      item.rateLimit = { at: clock.t - 60_000, strike: 1, retryAt: clock.t - 1_000 }
      item.availableAt = clock.t - 1_000
    })
    const claimed = await service.claimWorkObligation('w1', { now: clock.t, kinds: ['dispatch'] })
    expect(claimed?.id).toBe(item0.id)
    expect(claimed?.rateLimit).toBeUndefined()
    const stored = (await service.read()).state.obligations!.find((o) => o.id === item0.id)!
    expect(stored.rateLimit).toBeUndefined()

    await service.failWorkObligation(item0.id, '普通失败（非 429）', { now: clock.t })
    const failed = (await service.read()).state.obligations!.find((o) => o.id === item0.id)!
    expect(failed.rateLimit).toBeUndefined()
    // 直接调用未传 availableAt / retryMs → 普通失败的默认 15s × attempts（与限流 1/2/4/8 独立）。
    expect(failed.availableAt - clock.t).toBe(15_000)
  })

  it('M2：waiting_user → pending 复活时也清掉旧 rateLimit 标记', async () => {
    const ticket = await service.createTicket({ projectId, title: 'M2 复活清标记', creatorSessionId: 'main-1' })
    const initial = await obligationOf(ticket.id)
    // 先让首个（旧格式）工作项离开 active，syncWorkObligations 才会生成带 :none:v5 的当前格式 dispatch 项。
    await store.update((state) => {
      state.obligations!.find((o) => o.id === initial.id)!.state = 'waiting_user'
    })
    await service.syncWorkObligations({ now: clock.t, isRunning: () => false })
    const synced = (await service.read()).state.obligations!.find(
      (o) => o.ticketId === ticket.id && o.kind === 'dispatch' && o.dedupeKey.includes(':none:v'),
    )!
    await store.update((state) => {
      const item = state.obligations!.find((o) => o.id === synced.id)!
      item.state = 'waiting_user'
      item.availableAt = clock.t + 60_000
      item.rateLimit = { at: clock.t - 60_000, strike: 1, retryAt: clock.t + 60_000 }
    })
    await service.syncWorkObligations({ now: clock.t, isRunning: () => false })
    const item = (await service.read()).state.obligations!.find((o) => o.id === synced.id)!
    expect(item.state).toBe('pending')
    expect(item.rateLimit).toBeUndefined()
    expect(item.availableAt).toBe(clock.t)
  })
})


describe('#80 r2 m1：限流计数清零按 nodeId 归属（别的节点结算不清 dev 的计数）', () => {
  it('dev 2 次 strike → qa 结算完成 → dev 计数仍在；dev 自己结算才清零', async () => {
    const ticket = await dispatchedTicket('m1 按节点清零', 'child-m1-node')
    await service.recordRateLimitStrike(ticket.id, 'dev', { now: clock.t })
    await service.recordRateLimitStrike(ticket.id, 'dev', { now: clock.t })
    expect((await service.read()).state.tickets.find((t) => t.id === ticket.id)!.rateLimit?.strikes).toBe(2)

    await store.update((state) => {
      const t = state.tickets.find((entry) => entry.id === ticket.id)!
      t.status = 'qa'
      t.nodeSessions = {
        ...t.nodeSessions,
        qa: { round: 1, agentName: 'qa-agent', sessionId: 'child-qa-1', startedAt: clock.t },
      }
    })
    await service.recordResult({
      ticketId: ticket.id, nodeId: 'qa', status: 'completed', summary: 'qa 通过', verdict: 'pass',
    })
    expect((await service.read()).state.tickets.find((t) => t.id === ticket.id)!.rateLimit?.strikes).toBe(2)

    await store.update((state) => {
      const t = state.tickets.find((entry) => entry.id === ticket.id)!
      t.status = 'dev'
      t.nodeSessions = {
        ...t.nodeSessions,
        dev: { round: 2, agentName: 'dev-agent', sessionId: 'child-dev-2', startedAt: clock.t },
      }
    })
    await service.recordResult({ ticketId: ticket.id, nodeId: 'dev', status: 'completed', summary: 'dev 交付' })
    expect((await service.read()).state.tickets.find((t) => t.id === ticket.id)!.rateLimit).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// 代码审查 r4/r5 修复（B1 / B2 / S1 / N1 / N4）：2026-12-28 第 3 轮
// ---------------------------------------------------------------------------
describe('#80 r4/r5 B1：goal / conflict / sentinel-blocked + 429 也按限流结算（不立即重派）', () => {
  const retry429: RoundEvent = {
    type: 'llm/retry',
    data: { retry: 1, failure: { message: '429 Too Many Requests', code: 'RATE_LIMIT', status: 429 } },
  }
  const goalRound = (phase: 'active' | 'blocked'): RoundEvent[] => [
    { type: 'goal/change', data: { operation: 'update', goal: { phase, objective: 'do x' } } },
    { type: 'turn/start', data: { turn: 1 } },
    retry429,
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const sentinelMessage = (status: string): RoundEvent => ({
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: `<<<ALFLOW_RESULT>>> {"status":"${status}","summary":"s"}` }] } },
  })
  const settleWith = async (sessionId: string, events: RoundEvent[]) => {
    const watcher = createSettlementWatcher({ service, graceMs: 20, sweepAfterMs: null, sweepEveryMs: null })
    await watcher.settle(sessionId, undefined, { events })
    watcher.dispose()
  }

  it('B1 goal active + 429 → failed+rateLimit：strike 1、recover +60s、无 user_action_required', async () => {
    const events = goalRound('active')
    expect(deriveRoundOutcome(events)).toMatchObject({ status: 'failed', rateLimit: true })
    const ticket = await dispatchedTicket('B1 goal active', 'child-b1-active')
    await settleWith('child-b1-active', events)
    const after = await service.read()
    const t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(t.rateLimit).toMatchObject({ nodeId: 'dev', strikes: 1 })
    expect(t.nodeSessions!.dev!.resultStatus).toBe('failed')
    expect(t.nodeSessions!.dev!.state).toBe('settled')
    const recover = after.state.obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover')!
    expect(recover.availableAt).toBe(clock.t + 60_000)
    expect(recover.rateLimit).toMatchObject({ strike: 1 })
    expect(after.state.inbox?.filter((e) => e.ticketId === ticket.id && e.type === 'user_action_required') ?? []).toEqual([])
    expect(after.state.obligations!.some((o) => o.ticketId === ticket.id && o.dedupeKey.includes(':writeback'))).toBe(false)
  })

  it('B1 goal blocked + 429 → 同样 failed+rateLimit，不再走 blocked 缺结果路径', async () => {
    const events = goalRound('blocked')
    expect(deriveRoundOutcome(events)).toMatchObject({ status: 'failed', rateLimit: true })
    const ticket = await dispatchedTicket('B1 goal blocked', 'child-b1-blocked')
    await settleWith('child-b1-blocked', events)
    const after = await service.read()
    const t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(t.rateLimit).toMatchObject({ nodeId: 'dev', strikes: 1 })
    expect(t.nodeSessions!.dev!.resultStatus).toBe('failed')
    const recover = after.state.obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover')!
    expect(recover.availableAt).toBe(clock.t + 60_000)
    expect(after.state.inbox?.filter((e) => e.ticketId === ticket.id && e.type === 'user_action_required') ?? []).toEqual([])
  })

  it('B1 goal blocked + 429 连续 3 次 → 第 3 次 blocked(waiting_host)，全程无 user_action_required', async () => {
    const ticket = await dispatchedTicket('B1 连续 3 次', 'child-b1-c1')
    for (let i = 1; i <= 3; i++) {
      if (i > 1) {
        const prior = (await service.read()).state.obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover')!
        clock.t = prior.availableAt
        await service.dispatch({ ticketId: ticket.id, nodeId: 'dev', orchestratorSessionId: 'main-1', actor: 'host' })
        await service.bindNodeChild(ticket.id, 'dev', `child-b1-c${i}`)
      }
      await settleWith(`child-b1-c${i}`, goalRound('blocked'))
      const t = (await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!
      expect(t.rateLimit?.strikes).toBe(i)
      if (i < 3) expect(t.status).toBe('dev')
    }
    const after = await service.read()
    const blocked = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(blocked.status).toBe('blocked')
    expect(blocked.blockedFrom).toBe('dev')
    expect(blocked.waitReason).toBe('waiting_host')
    expect(blocked.rateLimit).toMatchObject({ nodeId: 'dev', strikes: 3 })
    expect(blocked.rateLimit?.blockedAt).toBe(clock.t)
    expect(after.state.inbox?.filter((e) => e.ticketId === ticket.id && e.type === 'user_action_required') ?? []).toEqual([])
  })

  it('B1 conflict + 429：保留 sentinel 人工确认，但 strike 1 + recover 不立即可用', async () => {
    const events: RoundEvent[] = [
      { type: 'goal/change', data: { operation: 'update', goal: { phase: 'complete' } } },
      { type: 'turn/start', data: { turn: 1 } },
      retry429,
      sentinelMessage('failed'),
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    expect(deriveRoundOutcome(events)).toMatchObject({ status: 'failed', conflict: true, rateLimit: true })
    const ticket = await dispatchedTicket('B1 conflict 429', 'child-b1-conflict')
    await settleWith('child-b1-conflict', events)
    let after = await service.read()
    let t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(t.rateLimit).toMatchObject({ nodeId: 'dev', strikes: 1 })
    expect(t.nodeSessions!.dev!.state).toBe('ended_no_result')
    // #130：notifyResultMissing 统一落 main.result_missing（factKey 带原因），不再用 legacy reason 区分。
    expect(after.state.inbox?.some((e) => e.ticketId === ticket.id && e.messageType === 'main.result_missing' && e.factKey?.includes(':result_conflict'))).toBe(true)

    // #148 审查 r1-①：ended_no_result 也记 notRunningSince 并等满宽限，之后才生成既有 429 退避的 recover。
    await service.syncWorkObligations({ now: clock.t, isRunning: () => false })
    expect((await service.read()).state.obligations!.some((o) => o.ticketId === ticket.id && o.kind === 'recover')).toBe(false)
    clock.t += STALE_RUNNING_EXPIRE_MS + STALE_GRACE_MS
    await service.syncWorkObligations({ now: clock.t, isRunning: () => false })
    after = await service.read()
    t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    const recover = after.state.obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover')!
    expect(recover.availableAt).toBe(clock.t + 60_000)
    expect(recover.rateLimit).toMatchObject({ strike: 1 })
  })

  it('B1 sentinel blocked + 429：保持人工确认（agent_yielded），仍计 strike 且 recover 带退避', async () => {
    const events: RoundEvent[] = [
      { type: 'turn/start', data: { turn: 1 } },
      retry429,
      sentinelMessage('blocked'),
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    expect(deriveRoundOutcome(events)).toMatchObject({ status: 'blocked', rateLimit: true, hasSentinel: true })
    const ticket = await dispatchedTicket('B1 sentinel blocked 429', 'child-b1-sentinel')
    await settleWith('child-b1-sentinel', events)
    let after = await service.read()
    let t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(t.rateLimit).toMatchObject({ nodeId: 'dev', strikes: 1 })
    // sentinel blocked 不写 recordResult（保留人工确认），落到 ended_no_result 待回写。
    expect(t.nodeSessions!.dev!.state).toBe('ended_no_result')
    // #130：notifyResultMissing 统一落 main.result_missing（factKey 带原因）。
    expect(after.state.inbox?.some((e) => e.ticketId === ticket.id && e.messageType === 'main.result_missing' && e.factKey?.includes(':agent_yielded'))).toBe(true)

    // #148 审查 r1-①：ended_no_result 也记 notRunningSince 并等满宽限，之后才生成既有 429 退避的 recover。
    await service.syncWorkObligations({ now: clock.t, isRunning: () => false })
    expect((await service.read()).state.obligations!.some((o) => o.ticketId === ticket.id && o.kind === 'recover')).toBe(false)
    clock.t += STALE_RUNNING_EXPIRE_MS + STALE_GRACE_MS
    await service.syncWorkObligations({ now: clock.t, isRunning: () => false })
    after = await service.read()
    t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    const recover = after.state.obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover')!
    expect(recover.availableAt).toBe(clock.t + 60_000)
    expect(recover.rateLimit).toMatchObject({ strike: 1 })
  })
})

describe('#80 r4/r5 B2：陈旧 running 先读事件判定 429（不再 ended_no_result → 立即重派）', () => {
  const stale429: RoundEvent[] = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'llm/retry', data: { retry: 1, failure: { message: '429 Too Many Requests', code: 'RATE_LIMIT', status: 429 } } },
    // 会话在 turn 中途被打死：没有 turn/end → settlement 的 sessionFinished=false 不会结算，只能靠陈旧路径。
  ]

  it('B2 陈旧 running + 结构化 429 事件 → strike 1 + recover +60s + 无 user_action_required', async () => {
    const ticket = await dispatchedTicket('B2 陈旧 429', 'child-stale-429')
    clock.t += 10 * 60_000 + 1_000
    const worker = makeWorker({ readSession: async () => ({ events: stale429 }) })
    await worker.runOnce(0)
    worker.dispose()
    const after = await service.read()
    const t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(t.rateLimit).toMatchObject({ nodeId: 'dev', strikes: 1 })
    expect(t.nodeSessions!.dev!.resultStatus).toBe('failed')
    expect(t.nodeSessions!.dev!.state).toBe('settled')
    const recover = after.state.obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover')!
    expect(recover.availableAt).toBe(clock.t + 60_000)
    expect(recover.rateLimit).toMatchObject({ strike: 1 })
    expect(after.state.inbox?.filter((e) => e.ticketId === ticket.id && e.type === 'user_action_required') ?? []).toEqual([])
  })

  it('B2 陈旧 running + 无 429 事件 → 仍 ended_no_result + 原立即 recover（回归）', async () => {
    const ticket = await dispatchedTicket('B2 陈旧无429', 'child-stale-plain')
    clock.t += 10 * 60_000 + 1_000
    const worker = makeWorker({ readSession: async () => ({ events: [{ type: 'turn/start', data: { turn: 1 } }] }) })
    await worker.runOnce(0)
    // #148 F1：首次 sync 只记 notRunningSince；宽限未满不判死。等满 STALE_GRACE_MS 后才走原 ended_no_result 路径。
    expect((await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!.nodeSessions!.dev!.state).toBe('running')
    clock.t += STALE_GRACE_MS
    await worker.runOnce(0)
    worker.dispose()
    const after = await service.read()
    const t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(t.rateLimit).toBeUndefined()
    expect(t.nodeSessions!.dev!.state).toBe('ended_no_result')
    const recover = after.state.obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover')!
    expect(recover.availableAt).toBe(clock.t)
    expect(recover.rateLimit).toBeUndefined()
  })

  it('B2 事件读不到 + 已有 strike 记录 → 纵深防御：recover 带 availableAt（不立即可用）', async () => {
    const ticket = await dispatchedTicket('B2 读不到事件', 'child-stale-noread')
    await service.recordRateLimitStrike(ticket.id, 'dev', { now: clock.t })
    clock.t += 10 * 60_000 + 1_000
    const worker = makeWorker({ readSession: async () => { throw new Error('session log unavailable') } })
    await worker.runOnce(0)
    // #148 F1：宽限未满不判死；等满 STALE_GRACE_MS 才走原 ended_no_result 路径。
    clock.t += STALE_GRACE_MS
    await worker.runOnce(0)
    worker.dispose()
    const after = await service.read()
    const t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(t.nodeSessions!.dev!.state).toBe('ended_no_result')
    expect(t.rateLimit?.strikes).toBe(1)
    const recover = after.state.obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover')!
    expect(recover.availableAt).toBe(clock.t + 60_000)
    expect(recover.rateLimit).toMatchObject({ strike: 1 })
  })

  it('R7-1 waiting_human 无阻塞依据 + 陈旧 running + 429 → 仍计 strike 1、recover +60s（不立即重派）', async () => {
    const ticket = await dispatchedTicket('R7-1 waiting_human 陈旧 429', 'child-r71-429')
    await service.setWaitReason(ticket.id, 'waiting_human', '人工标记的等待（无未决问题 / 无收件箱动作）', 'user')
    clock.t += 10 * 60_000 + 1_000
    const worker = makeWorker({ readSession: async () => ({ events: stale429 }) })
    await worker.runOnce(0)
    worker.dispose()
    const after = await service.read()
    const t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(t.rateLimit).toMatchObject({ nodeId: 'dev', strikes: 1 })
    expect(t.nodeSessions!.dev!.resultStatus).toBe('failed')
    expect(t.nodeSessions!.dev!.state).toBe('settled')
    expect(t.waitReason).not.toBe('waiting_human')
    const recover = after.state.obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover')!
    expect(recover.availableAt).toBe(clock.t + 60_000)
    expect(recover.rateLimit).toMatchObject({ strike: 1 })
    expect(after.state.inbox?.filter((e) => e.ticketId === ticket.id && e.type === 'user_action_required') ?? []).toEqual([])
  })

  it('R7-1 waiting_human 有未决问题 + 陈旧 running + 429 → 预检与 sync 同口径跳过：不计数、保持等待人工', async () => {
    const ticket = await dispatchedTicket('R7-1 waiting_human 阻塞', 'child-r71-blocked')
    await service.askUser(ticket.id, '需要用户确认后再继续', 'main')
    clock.t += 10 * 60_000 + 1_000
    const worker = makeWorker({ readSession: async () => ({ events: stale429 }) })
    await worker.runOnce(0)
    worker.dispose()
    const after = await service.read()
    const t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(t.rateLimit).toBeUndefined()
    expect(t.waitReason).toBe('waiting_human')
    expect(t.nodeSessions!.dev!.finishedAt).toBeUndefined()
    expect(after.state.obligations!.some((o) => o.ticketId === ticket.id && o.kind === 'recover')).toBe(false)
  })
})

describe('#80 r4/r5 S1：字符串兜底只对 dispatch / recover 生效', () => {
  it('S1 decision 连续失败（错误文案含 429 + quota）→ 不计 strike、不熔断、仍走普通退避', async () => {
    const ticket = await dispatchedTicket('S1 decision', 'child-s1')
    await service.requestOrchestrationDecision({
      ticketId: ticket.id, nodeId: 'dev', dedupeKey: 'decision:probe:s1', reason: 'probe', now: clock.t,
    })
    const item = (await service.read()).state.obligations!.find((o) => o.dedupeKey === 'decision:probe:s1')!
    for (let i = 0; i < 3; i++) {
      await service.failWorkObligation(item.id, '业务错误：上游接口返回 429 Too Many Requests（与账号限流无关）', {
        now: clock.t, maxAttempts: 5,
      })
    }
    const after = await service.read()
    const t = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(t.rateLimit).toBeUndefined()
    expect(t.status).toBe('dev')
    const failed = after.state.obligations!.find((o) => o.id === item.id)!
    expect(failed.state).toBe('pending')
    expect(failed.rateLimit).toBeUndefined()
    expect(failed.availableAt).toBe(clock.t + 15_000)
  })

  it('S1 advance 失败文案含 429 → 同样不计 strike', async () => {
    const ticket = await dispatchedTicket('S1 advance', 'child-s1-adv')
    await store.update((state) => {
      state.obligations!.push({
        id: 'adv-s1', dedupeKey: 'advance:s1', engineVersion: 5, ticketId: ticket.id, projectId, nodeId: 'dev',
        kind: 'advance', state: 'pending', reason: 'test', attempts: 0, availableAt: clock.t, createdAt: clock.t, updatedAt: clock.t,
      })
    })
    await service.failWorkObligation('adv-s1', '业务错误：上游返回 429 Too Many Requests', { now: clock.t, maxAttempts: 5 })
    const after = await service.read()
    expect(after.state.tickets.find((entry) => entry.id === ticket.id)!.rateLimit).toBeUndefined()
    expect(after.state.obligations!.find((o) => o.id === 'adv-s1')!.rateLimit).toBeUndefined()
  })

  it('S1 回归：dispatch 的字符串最小契约兜底仍有效（kind 限定的 dispatch/recover 保留）', async () => {
    const ticket = await service.createTicket({ projectId, title: 'S1 dispatch 回归', creatorSessionId: 'main-1' })
    const item = await obligationOf(ticket.id)
    const out = await service.failWorkObligation(item.id, '429 Too Many Requests: quota exceeded', { now: clock.t })
    expect(out.rateLimited).toBe(true)
    expect((await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!.rateLimit?.strikes).toBe(1)
  })
})

describe('#80 r4/r5 N1 / N4：main 补写不清零计数；done 项清 rateLimit 标记', () => {
  it('N1 429 自动结算后 main 补写 failed → 计数仍为 1；completed 才清零', async () => {
    const events: RoundEvent[] = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'llm/retry', data: { retry: 1, failure: { message: '429 Too Many Requests', code: 'RATE_LIMIT', status: 429 } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const ticket = await dispatchedTicket('N1 补写', 'child-n1')
    const watcher = createSettlementWatcher({ service, graceMs: 20, sweepAfterMs: null, sweepEveryMs: null })
    await watcher.settle('child-n1', undefined, { events })
    watcher.dispose()
    expect((await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!.rateLimit?.strikes).toBe(1)

    await service.recordResult(
      { ticketId: ticket.id, nodeId: 'dev', status: 'failed', summary: '429 限流，main 补写' },
      { source: 'main' },
    )
    expect((await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!.rateLimit?.strikes).toBe(1)

    await service.recordResult(
      { ticketId: ticket.id, nodeId: 'dev', status: 'completed', summary: '复核后确认本轮成功' },
      { source: 'main' },
    )
    expect((await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!.rateLimit).toBeUndefined()
  })

  it('N2 settlement 的 recordResult 带 round：迟到 fallback 只匹配旧轮（幂等跳过），不结算最新一轮', async () => {
    const ticket = await dispatchedTicket('N2 迟到结算', 'child-n2-1')
    const watcher = createSettlementWatcher({ service, graceMs: 20, sweepAfterMs: null, sweepEveryMs: null })
    await watcher.settle('child-n2-1', undefined, {
      events: [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'llm/retry', data: { retry: 1, failure: { message: '429 Too Many Requests', code: 'RATE_LIMIT', status: 429 } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ],
    })
    watcher.dispose()
    expect((await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!.nodeSessions!.dev!.round).toBe(1)

    await service.dispatch({ ticketId: ticket.id, nodeId: 'dev', orchestratorSessionId: 'main-1', actor: 'host' })
    await service.bindNodeChild(ticket.id, 'dev', 'child-n2-2')
    const late = await service.recordResult(
      { ticketId: ticket.id, nodeId: 'dev', round: 1, status: 'failed', summary: '迟到的第 1 轮 429 结算' },
      { source: 'fallback', rateLimit: true },
    )
    expect(late.skipped).toBe(true)
    const t = (await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!
    expect(t.nodeSessions!.dev!.round).toBe(2)
    expect(t.nodeSessions!.dev!.finishedAt).toBeUndefined()
    expect(t.nodeSessions!.dev!.state).toBe('running')
    expect(t.rateLimit?.strikes).toBe(1)
  })

  it('N4 工作项 done / 熔断关闭后不再残留 rateLimit 标记', async () => {
    const ticket = await service.createTicket({ projectId, title: 'N4 done 清标记', creatorSessionId: 'main-1' })
    const item = await obligationOf(ticket.id)
    await store.update((state) => {
      state.obligations!.find((o) => o.id === item.id)!.rateLimit = { at: clock.t - 60_000, strike: 1, retryAt: clock.t - 1_000 }
    })
    await service.completeWorkObligation(item.id, clock.t)
    expect((await service.read()).state.obligations!.find((o) => o.id === item.id)!.rateLimit).toBeUndefined()

    const ticket2 = await service.createTicket({ projectId, title: 'N4 熔断清标记', creatorSessionId: 'main-1' })
    const item2 = await obligationOf(ticket2.id)
    await store.update((state) => {
      state.obligations!.find((o) => o.id === item2.id)!.rateLimit = { at: clock.t - 60_000, strike: 2, retryAt: clock.t + 1_000 }
    })
    for (let i = 0; i < 3; i++) await service.recordRateLimitStrike(ticket2.id, 'dev', { now: clock.t })
    const after2 = await service.read()
    expect(after2.state.tickets.find((entry) => entry.id === ticket2.id)!.status).toBe('blocked')
    expect(after2.state.obligations!.find((o) => o.id === item2.id)!.rateLimit).toBeUndefined()
  })
})
