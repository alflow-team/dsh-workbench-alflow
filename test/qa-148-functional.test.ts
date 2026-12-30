// #148 功能测试（QA）：子代理已完成但未回写不再被误判 ended_no_result 并重派。
// 与开发用例（stale-grace.test.ts：假时钟 + 手动 runOnce）互补 —— 这里用**真实定时器 + 真实 worker 周期循环 +
// 真实 settlement watcher** 复刻票面事故时序，断言值直接取 PRD 27 §4（10min / 120s），不引用实现常量，
// 以便在修复前的源码上做红测（旧代码必须失败）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { RoleRegistry } from '../src/roles/registry'
import type { NodeSessionRef, WorkflowDef } from '../src/domain/types'
import { createSettlementWatcher, type SubagentEndInfo } from '../src/host/settlement'
import { createWorkObligationWorker } from '../src/host/work-obligation-worker'
import type { AgentLike, AgentsLike, SubagentsLike } from '../src/host/platform-services'
import type { RoundEvent } from '../src/host/round-outcome'

// PRD 27 §4 F1 / §4.6 的数值（刻意不 import 实现常量）。
const PRD_STALE_EXPIRE_MS = 10 * 60_000
const PRD_STALE_GRACE_MS = 120_000
/** 复刻 #146 code-review r2：轮次年龄 17 分钟（≥10min）。 */
const ROUND_AGE_MS = PRD_STALE_EXPIRE_MS + 7 * 60_000

const flow: WorkflowDef = {
  templateId: 't-148-qa',
  name: '#148 QA',
  version: '1',
  steps: [{ id: 'dev', title: '开发', assigneeRole: 'developer' }],
  edges: [],
}
const deployFlow: WorkflowDef = {
  templateId: 't-148-qa-deploy',
  name: '#148 QA deploy',
  version: '1',
  steps: [{ id: 'deploy', title: '部署', assigneeRole: 'ops', evidence: 'deploy' }],
  edges: [],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string
let deployProjectId: string

const rolesDir = fileURLToPath(new URL('../roles/', import.meta.url))

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-148-qa-'))
  store = createStore(root)
  service = new WorkbenchService(store, () => Date.now())
  // 装载内置角色注册表：派发 prompt 的角色段与 F4 的角色提示词都要走真实注册表。
  service.setRoles(RoleRegistry.loadBuiltinSync(rolesDir, join(root, 'roles', 'user.json')))
  await service.importWorkflow(flow)
  await service.importWorkflow(deployFlow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-148-qa' })).id
  // 部署语义节点回写的 rev 校验只在项目绑定 repoPath 时生效（service.ts: isDeployStep && project.repoPath）。
  deployProjectId = (await service.createProject({ name: 'D', defaultWorkflowId: 't-148-qa-deploy', repoPath: process.cwd() })).id
})
afterEach(async () => {
  await sleep(80)
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const idle = (id: string): AgentLike => ({ id, status: 'idle', steer() {}, followup() {} })

async function until(what: string, cond: () => Promise<boolean> | boolean, timeoutMs: number, stepMs = 25): Promise<void> {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (await cond()) return
    await sleep(stepMs)
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${what}`)
}

const state = async () => (await service.snapshot()).state
const refOf = async (ticketId: string, nodeId = 'dev') =>
  (await state()).tickets.find((t) => t.id === ticketId)!.nodeSessions![nodeId]! as NodeSessionRef
const recoversOf = async (ticketId: string) =>
  (await state()).obligations!.filter((o) => o.ticketId === ticketId && o.kind === 'recover')
const activitiesWith = async (ticketId: string, text: string) =>
  (await state()).activities.filter((a) => a.ticketId === ticketId && a.text.includes(text))

/** 真机形状：assistant 正文没有块，结果块只在 send_message 的 tool/call 入参里；随后 turn/end。 */
function sendMessageBlockEvents(summary: string, verdict?: string): RoundEvent[] {
  const block: Record<string, unknown> = { status: 'completed', summary, ...(verdict ? { verdict } : {}) }
  const message = `<<<ALFLOW_RESULT>>> ${JSON.stringify(block)}`
  return [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '已完成本轮工作，结果已通过 send_message 发给父会话。' }] } } },
    { type: 'tool/call', data: { name: 'send_message', arguments: JSON.stringify({ message }) } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]
}
/** 子代理已结束（最后一个 turn 事件是 turn/end），但既无块也无完成证据 —— 模拟崩溃。 */
const finishedNoBlock: RoundEvent[] = [
  { type: 'turn/start', data: { turn: 1 } },
  { type: 'turn/end', data: { reason: { kind: 'completed' } } },
]

function fakeSubagents() {
  const activations: Array<{ name?: string }> = []
  const subagents: SubagentsLike = {
    async startActivation(spec) {
      activations.push(spec as unknown as { name?: string })
      return { childId: `child-new-${activations.length}`, name: spec.name ?? 'x', messageId: 'm', result: Promise.resolve({}), dispose: async () => undefined }
    },
  }
  return { subagents, activations }
}

/** 派发一轮并绑定子会话；把 startedAt 拨回 roundAgeMs 之前；清掉派发工作项，只留「正在跑的轮次」。 */
async function dispatchRound(pid: string, nodeId: string, childId: string, roundAgeMs = ROUND_AGE_MS) {
  const ticket = await service.createTicket({ creatorSessionId: 'main-1', projectId: pid, title: '票', autoDispatch: false })
  const dispatched = await service.dispatch({ ticketId: ticket.id, nodeId, orchestratorSessionId: 'main-1', actor: 'host' })
  await service.bindNodeChild(ticket.id, nodeId, childId)
  const now = Date.now()
  await store.update((s) => {
    const current = s.tickets.find((t) => t.id === ticket.id)!
    current.createdAt = now - roundAgeMs - 20 * 60_000
    current.nodeSessions![nodeId]!.startedAt = now - roundAgeMs
    s.obligations = []
  })
  return { ticket, dispatched }
}

/** 真实时钟 + 周期循环的宿主 worker；子会话默认不存活（已结束）。 */
function liveWorker(options: { subagents: SubagentsLike; readSession: (id: string) => Promise<{ events?: RoundEvent[] } | undefined>; intervalMs?: number }) {
  const agents: AgentsLike = { get: (id) => (id === 'main-1' ? idle(id) : undefined) }
  return createWorkObligationWorker({
    service,
    getAgents: () => agents,
    getSessionController: () => ({ resolveAgent: async (id: string) => ({ agent: agents.get(id) ?? idle(id) }) }),
    getSubagents: () => options.subagents,
    readSession: options.readSession,
    now: () => Date.now(),
    bootAfterMs: 0,
    intervalMs: options.intervalMs ?? 150,
    log: () => undefined,
    warn: () => undefined,
  })
}

/** AC-7 重启形态：宿主在 (PRD_STALE_GRACE_MS - remainingMs) 之前已观察到不存活，起点持久化在 store，重启后剩余宽限仍须被尊重。 */
async function seedNotRunningSince(ticketId: string, remainingMs: number, nodeId = 'dev') {
  const seeded = Date.now() - (PRD_STALE_GRACE_MS - remainingMs)
  await store.update((s) => {
    s.tickets.find((t) => t.id === ticketId)!.nodeSessions![nodeId]!.notRunningSince = seeded
  })
  return seeded
}

describe('#148 QA · 真实定时器端到端（票面事故时序复刻）', () => {
  it('Q1 AC-1（票面验收）：子代理完成→send_message 带块→不调 record_result → 宽限内不判死/无 recover，D3 到点自动 fallback 结算，全程不重派', async () => {
    const childId = 'child-148-qa-ac1'
    const { ticket } = await dispatchRound(projectId, 'dev', childId)
    const events = sendMessageBlockEvents('#148 QA 真实定时器兜底', 'pass')
    let endHandler: ((info: SubagentEndInfo) => void) | undefined
    const watcher = createSettlementWatcher({
      service,
      graceMs: 1_500, // 测试缩短 D3 宽限；相对关系不变：D3 远早于 120s 陈旧宽限
      sweepAfterMs: null,
      sweepEveryMs: null,
      on: (h) => {
        endHandler = h
        return () => undefined
      },
      readSession: async () => ({ events }),
      now: () => Date.now(),
      log: () => undefined,
      warn: () => undefined,
    })
    const { subagents, activations } = fakeSubagents()
    const worker = liveWorker({ subagents, readSession: async () => ({ events }) })
    const observed: string[] = []
    const sampler = setInterval(() => { void refOf(ticket.id).then((r) => observed.push(r.state ?? '?')).catch(() => undefined) }, 40)
    try {
      // 首个 tick：只记 notRunningSince，不判死（旧代码：轮次 17min ≥10min → 立即 ended_no_result）
      await until('首个 tick 记录 notRunningSince 或状态变化', async () => {
        const r = await refOf(ticket.id)
        return r.notRunningSince !== undefined || r.state !== 'running' || r.round !== 1 || activations.length > 0
      }, 4_000)
      expect(activations, '宽限内不得重派').toHaveLength(0)
      const first = await refOf(ticket.id)
      expect(first.round, '宽限内不得开新轮次').toBe(1)
      expect(first.state, '宽限内不得判死').toBe('running')
      expect(first.notRunningSince, '首次不存活起点').toBeDefined()
      expect(Math.abs(Date.now() - first.notRunningSince!)).toBeLessThan(2_000)
      expect(await recoversOf(ticket.id)).toHaveLength(0)
      expect(await activitiesWith(ticket.id, '不存活')).toHaveLength(0)

      // 宽限内多跑几个 tick：仍然不判死、不生成 recover
      await sleep(500)
      expect((await refOf(ticket.id)).state).toBe('running')
      expect(await recoversOf(ticket.id)).toHaveLength(0)

      // 子代理结束：发完成消息（块在 send_message 入参），不调 record_result
      endHandler?.({ id: childId, name: first.agentName })
      await until('D3 兜底自动结算', async () => (await refOf(ticket.id)).finishedAt !== undefined, 8_000)
      const settled = await refOf(ticket.id)
      expect(settled).toMatchObject({ round: 1, resultSource: 'fallback', resultStatus: 'completed', verdict: 'pass', summary: '#148 QA 真实定时器兜底' })
      expect(settled.supersededAt).toBeUndefined()

      // 结算后再让 worker 跑 ≥10 个 tick：不生成 recover、不开新轮次、无「已中断被取代」
      await sleep(1_500)
      expect(activations, '不得重派').toHaveLength(0)
      expect(await recoversOf(ticket.id)).toHaveLength(0)
      expect((await refOf(ticket.id)).round).toBe(1)
      expect(await activitiesWith(ticket.id, '已中断被取代')).toHaveLength(0)
      expect(await activitiesWith(ticket.id, '不存活')).toHaveLength(0)
      expect(observed, '全程未出现 ended_no_result').not.toContain('ended_no_result')
    } finally {
      clearInterval(sampler)
      worker.dispose()
      watcher.dispose()
    }
  }, 30_000)

  it('Q2 AC-3+AC-7：重启后沿用持久化的 notRunningSince；剩余宽限内不判死，宽限满才 ended_no_result+recover 并自动重派（崩溃路径保留）', async () => {
    const { ticket } = await dispatchRound(projectId, 'dev', 'child-148-qa-ac3')
    await seedNotRunningSince(ticket.id, 3_000) // 剩余宽限 3s
    const { subagents, activations } = fakeSubagents()
    const worker = liveWorker({ subagents, readSession: async () => ({ events: finishedNoBlock }) })
    try {
      await sleep(1_500) // 剩余宽限内 ≥ 5~8 个 tick
      expect((await refOf(ticket.id)).state, '宽限未满不得判死').toBe('running')
      expect(await recoversOf(ticket.id)).toHaveLength(0)
      expect(activations).toHaveLength(0)

      // 宽限满 → ended_no_result + recover → 同一 tick 内 worker 执行 recover 重派第 2 轮（瞬时状态不以轮询捕获，以活动文案 + 工作项为证）
      await until('宽限满 → 自动重派第 2 轮', async () => (await refOf(ticket.id)).round === 2, 10_000)
      expect(await activitiesWith(ticket.id, '超过宽限期（120s）')).toHaveLength(1)
      expect((await recoversOf(ticket.id)).some((o) => o.dedupeKey.endsWith(':stopped'))).toBe(true)
      expect(activations).toHaveLength(1)
      expect(await refOf(ticket.id)).toMatchObject({ round: 2, state: 'running' })
    } finally {
      worker.dispose()
    }
  }, 30_000)

  it('Q3 AC-2：无块但本轮有 commit 完成证据 → 宽限后转 decision:writeback 不生成 recover；main.result_missing(decision_required)；main 代签成功且全程无新轮次', async () => {
    const { ticket, dispatched } = await dispatchRound(projectId, 'dev', 'child-148-qa-ac2')
    await seedNotRunningSince(ticket.id, 2_500)
    const now = Date.now()
    await store.update((s) => {
      s.activities.push({
        id: randomUUID(),
        ticketId: ticket.id,
        type: 'commit',
        actor: dispatched.agentName,
        text: '提交主仓库 alflow/t-148 deadbeef1234（1 个文件）',
        at: now - 60_000, // 本轮内（startedAt = now − 17min）
      })
    })
    const { subagents, activations } = fakeSubagents()
    const worker = liveWorker({ subagents, readSession: async () => ({ events: finishedNoBlock }) })
    try {
      await until('宽限满 → ended_no_result（或旧代码直接重派）', async () => {
        const r = await refOf(ticket.id)
        return r.state === 'ended_no_result' || r.round !== 1 || activations.length > 0
      }, 10_000)
      expect(activations, '有完成证据不得重派').toHaveLength(0)
      expect((await refOf(ticket.id)).round, '有完成证据不得开新轮次').toBe(1)
      await until('F3 → decision:…:writeback', async () => (await state()).obligations!.some((o) => o.ticketId === ticket.id && o.kind === 'decision' && o.dedupeKey.endsWith(':writeback')), 10_000)
      expect(await recoversOf(ticket.id), '有完成证据不得生成 recover').toHaveLength(0)
      await until('worker 处理 decision → main.result_missing(decision_required)', async () => (await service.listMainQueue()).some((m) => m.ticketId === ticket.id && m.messageType === 'main.result_missing' && m.reason === 'decision_required'), 10_000)
      expect(activations).toHaveLength(0)

      const signed = await service.recordResult(
        {
          ticketId: ticket.id,
          nodeId: 'dev',
          round: 1,
          status: 'completed',
          summary: 'QA 代签：依据本轮 commit 完成证据',
          onBehalfOf: { round: 1 },
          attestation: 'QA 功能测试：本轮已有 commit 完成证据但子代理未回写，依据活动流代签。',
        },
        { source: 'main', actorSessionId: 'main-1' },
      )
      expect(signed.resultSource).toBe('main-attested')
      await sleep(1_000)
      expect(activations, '代签后不得重派').toHaveLength(0)
      expect(await recoversOf(ticket.id)).toHaveLength(0)
      expect(await refOf(ticket.id)).toMatchObject({ round: 1, resultSource: 'main-attested' })
    } finally {
      worker.dispose()
    }
  }, 30_000)

  it('Q4 AC-4b（无 settlement watcher，subagent/end 丢失）：recover 执行前 F2 读到会话块 → 先兜底结算再关闭 recover（closedReason=settled），不派发', async () => {
    const { ticket } = await dispatchRound(projectId, 'dev', 'child-148-qa-ac4')
    await seedNotRunningSince(ticket.id, 2_000)
    const events = sendMessageBlockEvents('#148 QA F2 兜底', 'pass')
    const { subagents, activations } = fakeSubagents()
    const worker = liveWorker({ subagents, readSession: async () => ({ events }) })
    try {
      await until('recover 执行前 F2 兜底结算（或旧代码直接派发）', async () => {
        const r = await refOf(ticket.id)
        return r.finishedAt !== undefined || r.round !== 1 || activations.length > 0
      }, 10_000)
      expect(activations, 'F2 结算前不得派发').toHaveLength(0)
      expect(await refOf(ticket.id)).toMatchObject({ round: 1, resultSource: 'fallback', resultStatus: 'completed', verdict: 'pass', summary: '#148 QA F2 兜底' })
      await until('recover 关闭', async () => (await recoversOf(ticket.id)).some((o) => o.state === 'done'), 5_000)
      await sleep(800)
      expect(activations, 'F2 结算后不得派发').toHaveLength(0)
      const recover = (await recoversOf(ticket.id)).find((o) => o.dedupeKey.endsWith(':stopped'))
      expect(recover).toBeTruthy()
      expect(recover!.state).toBe('done')
      expect(recover!.closedReason).toBe('settled')
      expect((await refOf(ticket.id)).round).toBe(1)
      expect(await activitiesWith(ticket.id, '已中断被取代')).toHaveLength(0)
    } finally {
      worker.dispose()
    }
  }, 30_000)
})

describe('#148 QA · 提示词与权限边界', () => {
  it('Q5 AC-8：真实派发 prompt 要求先调 alflow_record_node_result 回写、块仅兜底；不再出现「编排会话据此回写结果」；内置角色同步', async () => {
    const { dispatched } = await dispatchRound(projectId, 'dev', 'child-148-qa-ac8')
    const prompt = dispatched.launch.prompt
    expect(dispatched.launch.withRole).toBe(true)
    expect(prompt).toContain('完成后必须先调用 alflow_record_node_result 回写本轮结果')
    expect(prompt).toContain('<<<ALFLOW_RESULT>>>')
    expect(prompt).toContain('仅作为宿主兜底')
    expect(prompt).toContain('不能代替回写')
    expect(prompt).not.toContain('编排会话据此回写结果')
    expect(prompt).not.toContain('没有这个块就要靠 main 手动回写')

    const roles = await service.listRoles('software-development')
    const nodeRoles = roles.filter((r) => r.role !== 'main')
    expect(nodeRoles.length).toBeGreaterThanOrEqual(7)
    for (const role of nodeRoles) {
      expect(role.systemPrompt, `角色 ${role.role} 须要求先回写`).toContain('alflow_record_node_result')
      expect(role.systemPrompt, `角色 ${role.role} 须说明块仅兜底`).toContain('兜底')
      expect(role.systemPrompt, `角色 ${role.role} 不得保留旧文案`).not.toContain('编排会话据此回写结果')
    }
  })

  it('Q6 F2 对部署语义节点 fail-closed：无 rev 的块兜底被 deploy_rev_required 拒绝，轮次保持未结算（不得被块结算）', async () => {
    const { ticket } = await dispatchRound(deployProjectId, 'deploy', 'child-148-qa-deploy', 0)
    const events = sendMessageBlockEvents('#148 QA deploy block', 'pass')
    await expect(service.settleRoundFromSessionIfPossible(ticket.id, 'deploy', { events })).rejects.toMatchObject({ code: 'deploy_rev_required' })
    const ref = await refOf(ticket.id, 'deploy')
    expect(ref.finishedAt).toBeUndefined()
    expect(ref.resultSource).toBeUndefined()
    expect((await state()).activities.filter((a) => a.ticketId === ticket.id && a.type === 'result')).toHaveLength(0)
  })
})
