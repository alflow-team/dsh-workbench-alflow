// M31 启动自动续跑：候选筛选 / 落盘标记 / 指令上下文 / 收件箱留痕 / gate 与部署不自动 /
// 只自动 1 次 / watchdog / single-flight / 异常边界（AC70、AC73–AC77）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import {
  autoResumeBlockedReason,
  buildAutoResumeDirective,
  buildRecoveryListDirective,
  classifyInterruptedSession,
  createAutoResumeWatcher,
  envSummaryOf,
  gateRoundHasResult,
  RECOVERY_LIST_MAX,
  type AutoResumeDeps,
} from '../src/host/auto-resume'
import type { WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = {
  templateId: 't-resume',
  name: 'resume',
  version: '1',
  steps: [
    { id: 'start', title: '开始' },
    { id: 'dev-backend', title: '后端开发', assigneeRole: 'developer', requiresWorktree: true },
    { id: 'code-review', title: '代码审查', gate: true },
    { id: 'merge', title: '合并', opens_pr: true },
    { id: 'staging-deploy', title: '预发布部署', assigneeRole: 'ops', evidence: 'deploy', deploymentScope: 'staging' },
    { id: 'release-candidate', title: '发布候选' },
  ],
  edges: [
    { from: 'start', to: 'dev-backend' },
    { from: 'start', to: 'code-review' },
    { from: 'start', to: 'merge' },
    { from: 'start', to: 'staging-deploy' },
    { from: 'start', to: 'release-candidate' },
  ],
}

let root: string
let clock: number
let service: WorkbenchService
let store: any
let projectId: string
let seq = 0

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-resume-'))
  clock = 2_000_000
  service = new WorkbenchService(createStore(root), () => clock)
  store = (service as any).store
  await service.importWorkflow(flow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-resume' })).id
  // #23 r6：dispatch 写 ticket.sessionId 前要求调用方属于本票项目——测试里的 main-1 是项目 main。
  await service.setMainSession(projectId, 'main-1', { hostAuthorized: true })
  seq = 0
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

interface TicketOptions {
  sessionId?: string | null
  startedAt?: number
  /** null = 明确不要 worktree（测「开发节点没有 worktree」）。 */
  worktree?: { path: string; branch: string; base: string; setupFailed?: boolean } | null
  autoResume?: { count: number; at: number; status: 'requested' | 'failed' | 'done'; reason: 'gone' | 'mid_turn' | 'no_result' }
  finishedAt?: number
}

/** 建一张停在 nodeId 的票：dispatch 写 main 会话与第 1 轮，bind 子会话。 */
async function ticketAt(nodeId: string, options: TicketOptions = {}) {
  seq += 1
  const created = await service.createTicket({ projectId, title: `票 ${seq}` })
  await service.moveTicket({ ticketId: created.id, to: nodeId, actor: 'u' })
  await service.dispatch({ ticketId: created.id, nodeId, orchestratorSessionId: 'main-1' })
  const sessionId = options.sessionId === null ? null : (options.sessionId ?? `child-${seq}`)
  if (sessionId) await service.bindNodeChild(created.id, nodeId, sessionId)
  // 开发节点默认给一个 worktree：真实流程里没有 worktree 的 dev 票本来就不会被自动续跑，
  // 大多数用例只想测候选 / 指令 / 计数，不该被这条守卫挡住；需要测守卫时传 worktree: null。
  const worktree =
    options.worktree === null ? undefined : (options.worktree ?? (nodeId === 'dev-backend' ? { path: `/tmp/alflow-wt-${seq}`, branch: `alflow/t-${seq}`, base: 'main' } : undefined))
  if (options.startedAt !== undefined || worktree || options.autoResume || options.finishedAt !== undefined) {
    await store.update((state: any) => {
      const ticket = state.tickets.find((t: any) => t.id === created.id)!
      const ref = ticket.nodeSessions[nodeId]
      if (options.startedAt !== undefined) ref.startedAt = options.startedAt
      if (worktree) ticket.worktree = worktree
      if (options.autoResume) ref.autoResume = options.autoResume
      if (options.finishedAt !== undefined) ref.finishedAt = options.finishedAt
    })
  }
  return (await service.read()).state.tickets.find((t) => t.id === created.id)!
}

/** 建一张停在 nodeId、当前节点没有派发轮次的票（可带编排会话 / 指定 updatedAt）。 */
async function stalledAt(nodeId: string, options: { sessionId?: string | null; title?: string; updatedAt?: number } = {}) {
  seq += 1
  const created = await service.createTicket({ projectId, title: options.title ?? `停滞票 ${seq}` })
  await service.moveTicket({ ticketId: created.id, to: nodeId, actor: 'u' })
  await store.update((state: any) => {
    const ticket = state.tickets.find((t: any) => t.id === created.id)!
    // 项目 main 已登记（#23 r6 的调用方归属前提）后 createTicket 会默认写 sessionId；
    // sessionId:null 的语义仍是「这张票没有编排会话」，要显式删掉。
    if (options.sessionId === null) delete ticket.sessionId
    else ticket.sessionId = options.sessionId ?? 'main-1'
    if (options.updatedAt !== undefined) ticket.updatedAt = options.updatedAt
  })
  return (await service.read()).state.tickets.find((t) => t.id === created.id)!
}

/**
 * 按真实顺序建票：先 moveTicket 迁入节点（旧时间），再 dispatch（较新时间），
 * 保证 ref.startedAt 晚于 transition，用于测试「当前这次访问」的分类。
 */
async function ticketEnteredThenDispatched(
  nodeId: string,
  options: { sessionId?: string | null; title?: string; markFinishedAgoMs?: number; completeAgoMs?: number } = {},
) {
  const base = clock
  seq += 1
  const created = await service.createTicket({ projectId, title: options.title ?? `真实顺序票 ${seq}` })
  clock = base - 180_000
  await service.moveTicket({ ticketId: created.id, to: nodeId, actor: 'u' })
  clock = base - 120_000
  await service.dispatch({ ticketId: created.id, nodeId, orchestratorSessionId: 'main-1' })
  const sessionId = options.sessionId === null ? null : (options.sessionId ?? `child-real-${seq}`)
  if (sessionId) await service.bindNodeChild(created.id, nodeId, sessionId)
  if (options.markFinishedAgoMs !== undefined) {
    const finishedAt = base - options.markFinishedAgoMs
    await store.update((state: any) => {
      const ticket = state.tickets.find((t: any) => t.id === created.id)!
      ticket.nodeSessions[nodeId].finishedAt = finishedAt
    })
  }
  if (options.completeAgoMs !== undefined) {
    clock = base - options.completeAgoMs
    await service.recordResult({ ticketId: created.id, nodeId, status: 'completed', summary: '已完成但票没流转' })
  }
  clock = base
  return (await service.read()).state.tickets.find((t) => t.id === created.id)!
}

const refOf = async (ticketId: string, nodeId: string) => {
  const { state } = await service.read()
  return state.tickets.find((t) => t.id === ticketId)!.nodeSessions?.[nodeId]!
}

const unread = async () => (await service.listInbox({ unreadOnly: true }))
// #130：自动续跑留痕走 log（逐条 resolved）、阻断提醒走 main 队列；默认收件箱只给 user pending。
const logs = async () => service.listInbox({ recipient: 'log', scope: 'all' })
const mainQueue = async () => service.listMainQueue()

/** 取清单里某个 ticketId 那一行，避免整段文本里固定字样的假断言。 */
const lineOf = (text: string, ticketId: string) => text.split('\n').find((line) => line.includes(`ticketId=${ticketId}`)) ?? ''

/** 取某个 ticketId 的「建议」行（下一行）。 */
const suggestionOf = (text: string, ticketId: string) => {
  const lines = text.split('\n')
  const index = lines.findIndex((line) => line.includes(`ticketId=${ticketId}`))
  return index >= 0 ? (lines[index + 1] ?? '') : ''
}

function fakeDeps(over: Partial<AutoResumeDeps> = {}) {
  const prompts: Array<{ sessionId: string; requestId: string; mode: string; content: Array<{ type: string; text: string }> }> = []
  const deps: AutoResumeDeps = {
    service,
    getAgents: () => ({ get: () => undefined }),
    getSessionController: () => ({
      prompt: async (request) => {
        prompts.push(request as any)
        return { accepted: true }
      },
    }),
    readSession: async () => undefined,
    readSurface: async () => undefined,
    gitStatus: async () => undefined,
    now: () => clock,
    bootAfterMs: null,
    watchdogMs: null,
    ...over,
  }
  return { deps, prompts }
}

const advance = (ms = 120_000) => {
  clock += ms
}

describe('候选筛选（listAutoResumeCandidates）', () => {
  it('只挑当前节点、已绑定、未回写、过了 grace 的轮次', async () => {
    const old = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    // 刚派发（< 60s grace）不算
    const fresh = await ticketAt('dev-backend')
    const list = await service.listAutoResumeCandidates({ now: clock })
    expect(list.map((c) => c.ticketId)).toEqual([old.id])
    expect(list[0]).toMatchObject({ nodeId: 'dev-backend', exhausted: false })
    expect(list[0]!.step.title).toBe('后端开发')
    expect((await service.listAutoResumeCandidates({ now: clock + 30_000 })).map((c) => c.ticketId)).not.toContain(fresh.id)
  })

  it('已回写 / 已离开节点 / 无 step / 归档 / 终态都不进候选', async () => {
    const finished = await ticketAt('dev-backend', { startedAt: clock - 120_000, finishedAt: clock - 60_000 })
    // 状态在 start、nodeSessions 里却有 dev-backend：不是当前节点
    const otherNode = await service.createTicket({ projectId, title: '别的节点' })
    await service.dispatch({ ticketId: otherNode.id, nodeId: 'dev-backend', orchestratorSessionId: 'main-1' })
    await service.bindNodeChild(otherNode.id, 'dev-backend', 'child-other')
    const ghost = await service.createTicket({ projectId, title: '幽灵节点' })
    await store.update((state: any) => {
      const ticket = state.tickets.find((t: any) => t.id === ghost.id)!
      ticket.status = 'ghost'
      ticket.nodeSessions = { ghost: { agentName: 'g', sessionId: 'child-ghost', startedAt: clock - 120_000, round: 1 } }
    })
    const archived = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    await service.setTicketArchived(archived.id, true)
    const done = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    await service.moveTicket({ ticketId: done.id, to: 'done', actor: 'u', reason: '测试完成', allowOpenRound: true })

    const list = await service.listAutoResumeCandidates({ now: clock })
    expect(list).toEqual([])
    expect(finished.id).toBeTruthy()
  })

  it('P2：用户正在决策（waiting_human）的票不进候选', async () => {
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    await service.askUser(ticket.id, '请决定 A 还是 B')
    expect((await service.read()).state.tickets.find((t) => t.id === ticket.id)?.waitReason).toBe('waiting_human')
    const list = await service.listAutoResumeCandidates({ now: clock })
    expect(list.map((c) => c.ticketId)).not.toContain(ticket.id)
  })

  it('autoResume.count>=1 默认不进候选；includeExhausted 带出来给 host 写人工提醒', async () => {
    const exhausted = await ticketAt('dev-backend', {
      startedAt: clock - 120_000,
      autoResume: { count: 1, at: clock - 120_000, status: 'requested', reason: 'gone' },
    })
    expect(await service.listAutoResumeCandidates({ now: clock })).toEqual([])
    const withExhausted = await service.listAutoResumeCandidates({ now: clock, includeExhausted: true })
    expect(withExhausted.map((c) => c.ticketId)).toEqual([exhausted.id])
    expect(withExhausted[0]!.exhausted).toBe(true)
  })
})

describe('重启恢复的 goal 分类', () => {
  it('goal 已完成：直接结算，不注入续跑指令', async () => {
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000, sessionId: 'child-goal' })
    const { deps, prompts } = fakeDeps({
      readSession: async () => ({
        events: [
          { type: 'turn/start', seq: 1, data: {} },
          { type: 'assistant/message', seq: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: '做完了' }] } } },
          { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } },
          { type: 'goal/change', seq: 4, data: { operation: 'complete', goal: { phase: 'complete' } } },
        ],
      }),
      readSurface: async () => ({ events: [] }),
    })
    const w = createAutoResumeWatcher({ ...deps, bootAfterMs: null, watchdogMs: null })
    const result = await w.runOnce()
    expect(result.outcomes[0]).toMatchObject({ ticketId: ticket.id, nodeId: 'dev-backend', action: 'settled', reason: 'goal_complete' })
    expect((await refOf(ticket.id, 'dev-backend')).finishedAt).toBeDefined()
    // 不注入续跑指令；启动恢复清单是另一条通道，可能有一条独立的清单 prompt。
    expect(prompts.every((p) => !JSON.stringify(p).includes('续跑第'))).toBe(true)
    w.dispose()
  })

  it('gate 节点 goal 已完成但无 verdict：只提示，不自动 pass', async () => {
    const ticket = await ticketAt('code-review', { startedAt: clock - 120_000, sessionId: 'child-gate' })
    const { deps, prompts } = fakeDeps({
      readSession: async () => ({
        events: [
          { type: 'turn/start', seq: 1, data: {} },
          { type: 'assistant/message', seq: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: '审查做完了' }] } } },
          { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } },
          { type: 'goal/change', seq: 4, data: { operation: 'complete', goal: { phase: 'complete' } } },
        ],
      }),
      readSurface: async () => ({ events: [] }),
    })
    const w = createAutoResumeWatcher({ ...deps, bootAfterMs: null, watchdogMs: null })
    const result = await w.runOnce()
    expect(result.outcomes[0]).toMatchObject({ ticketId: ticket.id, nodeId: 'code-review', action: 'blocked', reason: 'gate_missing_verdict' })
    expect((await refOf(ticket.id, 'code-review')).finishedAt).toBeUndefined()
    expect(prompts).toHaveLength(0)
    w.dispose()
  })
})

describe('落盘标记（markNodeInterrupted / markAutoResumeFailed）', () => {
  it('原子设置 interruptedAt + autoResume；第二次 / 已结束 / 非当前节点不写', async () => {
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    const first = await service.markNodeInterrupted(ticket.id, 'dev-backend', { reason: 'gone', now: clock })
    expect(first).toEqual({ marked: true, round: 1 })
    expect(await refOf(ticket.id, 'dev-backend')).toMatchObject({
      interruptedAt: clock,
      autoResume: { count: 1, at: clock, status: 'requested', reason: 'gone' },
    })
    expect(await service.markNodeInterrupted(ticket.id, 'dev-backend', { reason: 'gone', now: clock + 1 })).toEqual({ marked: false })
    expect((await refOf(ticket.id, 'dev-backend')).autoResume?.count).toBe(1)

    const finished = await ticketAt('dev-backend', { startedAt: clock - 120_000, finishedAt: clock - 60_000 })
    expect(await service.markNodeInterrupted(finished.id, 'dev-backend', { reason: 'gone' })).toEqual({ marked: false })

    // 状态在 start、节点里有轮次：不是当前节点，不标记
    const other = await service.createTicket({ projectId, title: '非当前节点' })
    await service.dispatch({ ticketId: other.id, nodeId: 'dev-backend', orchestratorSessionId: 'main-1' })
    expect(await service.markNodeInterrupted(other.id, 'dev-backend', { reason: 'gone' })).toEqual({ marked: false })
  })

  it('B2：手动标记结束（finishNodeRound）清掉 interruptedAt / autoResume', async () => {
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    await service.markNodeInterrupted(ticket.id, 'dev-backend', { reason: 'gone', now: clock })
    await service.finishNodeRound(ticket.id, 'dev-backend', '用户手动标记结束')
    const ref = await refOf(ticket.id, 'dev-backend')
    expect(ref.finishedAt).toBe(clock)
    expect(ref.summary).toBe('用户手动标记结束')
    expect(ref.interruptedAt).toBeUndefined()
    expect(ref.autoResume).toBeUndefined()
  })

  it('autoResume=false：只标 interrupted、不消耗续跑次数，且不受启动 grace 限制', async () => {
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 1000 })
    const marked = await service.markNodeInterrupted(ticket.id, 'dev-backend', {
      reason: 'mid_turn',
      now: clock,
      autoResume: false,
      note: '节点「dev-backend」第 1 轮运行时中断，已标记为可继续执行。',
    })
    expect(marked).toEqual({ marked: true, round: 1 })
    const ref = await refOf(ticket.id, 'dev-backend')
    expect(ref.interruptedAt).toBe(clock)
    expect(ref.autoResume).toBeUndefined()
    // startedAt 还在 60s grace 内，但已确认运行时中断，应该立即可被续跑候选看到。
    const candidates = await service.listAutoResumeCandidates({ now: clock })
    expect(candidates.some((c) => c.ticketId === ticket.id)).toBe(true)
    const comments = (await service.read()).state.activities.filter((a) => a.ticketId === ticket.id && a.type === 'comment')
    expect(comments.some((a) => a.text.includes('运行时中断'))).toBe(true)
  })

  it('markAutoResumeFailed 只改 status=failed，保留 interruptedAt', async () => {
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    await service.markNodeInterrupted(ticket.id, 'dev-backend', { reason: 'gone', now: clock })
    expect(await service.markAutoResumeFailed(ticket.id, 'dev-backend', '没有投递通道')).toEqual({ failed: true })
    const ref = await refOf(ticket.id, 'dev-backend')
    expect(ref.interruptedAt).toBe(clock)
    expect(ref.autoResume).toMatchObject({ count: 1, status: 'failed', reason: 'gone' })
    const comments = (await service.read()).state.activities.filter((a) => a.ticketId === ticket.id && a.type === 'comment')
    expect(comments.some((a) => a.text.includes('自动续跑失败'))).toBe(true)
  })
})

describe('dispatch / recordResult / moveTicket 与标记的关系（AC74/AC77）', () => {
  it('interruptedAt 让正常派发不用 force；新轮次继承 count=1 且 status=done；第二次派发命中 node_already_running', async () => {
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    // 没有 interruptedAt：重复派发被拦
    await expect(service.dispatch({ ticketId: ticket.id, nodeId: 'dev-backend' })).rejects.toMatchObject({ code: 'node_already_running' })
    await service.markNodeInterrupted(ticket.id, 'dev-backend', { reason: 'gone', now: clock })
    const resumed = await service.dispatch({ ticketId: ticket.id, nodeId: 'dev-backend' })
    expect(resumed.ticket.nodeSessions?.['dev-backend']).toMatchObject({
      round: 2,
      autoResume: { count: 1, status: 'done' },
    })
    expect(resumed.ticket.nodeSessions?.['dev-backend']?.interruptedAt).toBeUndefined()
    // 新轮次尚未 interruptedAt：第二次派发天然被拦，防止重复派发
    await expect(service.dispatch({ ticketId: ticket.id, nodeId: 'dev-backend' })).rejects.toMatchObject({ code: 'node_already_running' })
    // nodeHistory 里保留上一轮的 interruptedAt
    const archived = resumed.ticket.nodeHistory?.find((h) => h.nodeId === 'dev-backend' && h.round === 1)
    expect(archived).toMatchObject({ interruptedAt: clock, autoResume: { count: 1, status: 'requested' } })
  })

  it('recordResult / moveTicket 清掉 interruptedAt 与 autoResume', async () => {
    const resultTicket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    await service.markNodeInterrupted(resultTicket.id, 'dev-backend', { reason: 'gone', now: clock })
    await service.recordResult({ ticketId: resultTicket.id, nodeId: 'dev-backend', status: 'completed', summary: '续跑完成' })
    const afterResult = await refOf(resultTicket.id, 'dev-backend')
    expect(afterResult.interruptedAt).toBeUndefined()
    expect(afterResult.autoResume).toBeUndefined()

    const moveTicket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    await service.markNodeInterrupted(moveTicket.id, 'dev-backend', { reason: 'gone', now: clock })
    await service.moveTicket({ ticketId: moveTicket.id, to: 'done', actor: 'u', reason: '测试' })
    const afterMove = await refOf(moveTicket.id, 'dev-backend')
    expect(afterMove.interruptedAt).toBeUndefined()
    expect(afterMove.autoResume).toBeUndefined()
  })
})

describe('续跑指令（buildAutoResumeDirective，AC76）', () => {
  it('含身份 / 原因 / worktree / 上一轮输出 / 环境 / 动作约束，且 ≤3500 字', async () => {
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    await store.update((state: any) => {
      const t = state.tickets.find((x: any) => x.id === ticket.id)!
      t.worktree = { path: '/tmp/alflow-wt-t1', branch: 'alflow/t-1', base: 'main' }
      t.agentOutput = '更早轮次的总结'
      t.env = {
        status: 'active',
        requestedAt: clock,
        services: [{ name: 'api', port: 8700, url: 'http://127.0.0.1:8700' }],
        db: { kind: 'sqlite', name: 'alflow_t1', path: '.alflow-env/t1.db' },
        device: { kind: 'mumu', serial: '127.0.0.1:16416' },
        online: { name: 'production', baseUrl: 'https://example.test', heldAt: clock },
      }
    })
    const fresh = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    const text = buildAutoResumeDirective({
      ticket: fresh,
      nodeId: 'dev-backend',
      nodeTitle: '后端开发',
      ref: fresh.nodeSessions!['dev-backend']!,
      reason: 'gone',
      count: 1,
      now: clock,
      git: { dirty: 2, paths: ['src/a.ts', 'src/b.ts'] },
      lastOutput: '上一轮已经改完 A 模块，B 模块还剩一半。',
    })
    expect([...text].length).toBeLessThanOrEqual(3500)
    expect(text).toContain('[AlFlow host · 自动续跑 1/1]')
    expect(text).toContain(`任务 #${fresh.number}`)
    expect(text).toContain('会话已消失')
    expect(text).toContain('DSH 重启')
    expect(text).toContain('/tmp/alflow-wt-t1')
    expect(text).toContain('alflow/t-1')
    expect(text).toContain('2 个文件')
    expect(text).toContain('src/a.ts')
    expect(text).toContain('上一轮已经改完 A 模块')
    expect(text).toContain('更早轮次的总结')
    expect(text).toContain('api:8700')
    expect(text).toContain('库 alflow_t1')
    expect(text).toContain('线上 production')
    expect(text).toContain('不要传 force')
    expect(text).toContain('alflow_dispatch')
  })

  it('没有可读输出时写「无可读输出」；超长指令被截断且保留动作约束', async () => {
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    const fresh = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    const noWt = await ticketAt('dev-backend', { startedAt: clock - 120_000, worktree: null })
    const noWtTicket = (await service.read()).state.tickets.find((t) => t.id === noWt.id)!
    const empty = buildAutoResumeDirective({ ticket: noWtTicket, nodeId: 'dev-backend', nodeTitle: '后端开发', ref: noWtTicket.nodeSessions!['dev-backend']!, reason: 'gone', count: 1, now: clock })
    expect(empty).toContain('无可读输出')
    expect(empty).toContain('未准备 worktree')
    expect(empty).toContain('无 active 测试环境')

    const long = buildAutoResumeDirective({
      ticket: fresh,
      nodeId: 'dev-backend',
      nodeTitle: '后端开发',
      ref: fresh.nodeSessions!['dev-backend']!,
      reason: 'mid_turn',
      count: 1,
      now: clock,
      lastOutput: '字'.repeat(5000),
    })
    expect([...long].length).toBeLessThanOrEqual(3500)
    expect(long).toContain('不要传 force')
  })

  it('原因分类：无事件 / 中断 / 结束没结果', () => {
    expect(classifyInterruptedSession(undefined)).toBe('gone')
    expect(classifyInterruptedSession({ events: [] })).toBe('gone')
    expect(classifyInterruptedSession({ events: [{ type: 'turn/start' }, { type: 'tool/result' }] })).toBe('mid_turn')
    expect(classifyInterruptedSession({ events: [{ type: 'turn/start' }, { type: 'turn/end' }] })).toBe('no_result')
  })
})

describe('自动续跑留痕（AC73/AC76）', () => {
  it('host 自动续跑只留 log.auto_resume，不占用户未读额度；同轮幂等；活动流有 comment', async () => {
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    for (const title of ['留言 A', '留言 B', '留言 C']) {
      await service.notifyUser(ticket.id, { title, message: '正文', kind: 'info' })
    }
    expect(await unread()).toEqual([])
    expect((await logs()).filter((e) => e.messageType === 'log.progress')).toHaveLength(3)
    const first = await service.notifyAutoResume({
      ticketId: ticket.id,
      nodeId: 'dev-backend',
      round: 1,
      count: 1,
      reason: 'gone',
      detail: '已请求编排会话续跑第 1 次',
    })
    expect(first.created).toBe(true)
    expect(first.inbox).toMatchObject({
      type: 'agent_message', messageType: 'log.auto_resume', recipient: 'log', status: 'resolved',
      actor: 'host', kind: 'info', nodeId: 'dev-backend', title: '已自动续跑第 1 次 · 后端开发',
    })
    expect((await logs()).filter((e) => e.messageType === 'log.auto_resume')).toHaveLength(1)
    expect(await unread()).toEqual([])
    expect((first.activity?.text ?? '')).toContain('🔁 host 自动续跑')
    const second = await service.notifyAutoResume({
      ticketId: ticket.id,
      nodeId: 'dev-backend',
      round: 1,
      count: 1,
      reason: 'gone',
      detail: '已请求编排会话续跑第 1 次',
    })
    expect(second.created).toBe(false)
    expect((await logs()).filter((e) => e.messageType === 'log.auto_resume')).toHaveLength(1)
  })

  it('notifyResumeBlocked 同票同节点 main 队列去重（不再打扰用户）', async () => {
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    const first = await service.notifyResumeBlocked(ticket.id, 'dev-backend', '门禁节点不自动')
    expect(first).toMatchObject({ messageType: 'main.resume_blocked', recipient: 'main', status: 'pending', actor: 'host' })
    expect((first?.detail ?? '')).toContain('门禁节点不自动')
    const again = await service.notifyResumeBlocked(ticket.id, 'dev-backend', '另一个原因')
    expect(again?.id).toBe(first!.id)
    expect(await unread()).toEqual([])
    expect((await mainQueue()).filter((e) => e.messageType === 'main.resume_blocked')).toHaveLength(1)
  })
})

describe('watcher.runOnce（AC73/AC74/AC75/AC77）', () => {
  it('会话已死：给 main 注入 1 次 queue 指令，落盘 + 收件箱留言 + 活动；第二次不再注入', async () => {
    const ticket = await ticketAt('dev-backend', {
      startedAt: clock - 120_000,
      worktree: { path: '/tmp/alflow-wt-t1', branch: 'alflow/t-1', base: 'main' },
    })
    const { deps, prompts } = fakeDeps({
      readSession: async () => undefined,
      readSurface: async () => ({ events: [{ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '上一轮做到了 B 模块' }] } } }] }),
      gitStatus: async () => ({ dirty: 1, paths: ['src/a.ts'] }),
    })
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    expect(result.outcomes).toEqual([{ ticketId: ticket.id, nodeId: 'dev-backend', round: 1, action: 'resumed', reason: 'gone' }])
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toMatchObject({ sessionId: 'main-1', mode: 'queue' })
    expect(prompts[0]!.content[0]!.text).toContain('上一轮做到了 B 模块')
    expect(prompts[0]!.content[0]!.text).toContain('src/a.ts')
    const ref = await refOf(ticket.id, 'dev-backend')
    expect(ref.interruptedAt).toBe(clock)
    expect(ref.autoResume).toMatchObject({ count: 1, status: 'requested', reason: 'gone' })
    const messages = (await logs()).filter((e) => e.messageType === 'log.auto_resume')
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ actor: 'host', kind: 'info', nodeId: 'dev-backend', title: '已自动续跑第 1 次 · 后端开发', recipient: 'log', status: 'resolved' })
    expect(messages[0]!.detail).toContain('会话已消失')
    const comments = (await service.read()).state.activities.filter((a) => a.ticketId === ticket.id && a.type === 'comment')
    expect(comments.some((a) => a.text.includes('host 自动续跑'))).toBe(true)

    // 第二次 runOnce：count=1 → 不再注入，写人工提醒
    const second = await watcher.runOnce()
    expect(prompts).toHaveLength(1)
    expect(second.outcomes).toEqual([{ ticketId: ticket.id, nodeId: 'dev-backend', round: 1, action: 'blocked', reason: 'exhausted' }])
    expect((await mainQueue()).some((e) => e.messageType === 'main.resume_blocked' && e.ticketId === ticket.id && e.detail.includes('已自动续跑 1 次仍未完成'))).toBe(true)
    watcher.dispose()
  })

  it('已计数但新轮次还活着：按 liveness 跳过，不误报「已续跑仍未完成」', async () => {
    const ticket = await ticketAt('dev-backend', {
      startedAt: clock - 120_000,
      autoResume: { count: 1, at: clock - 120_000, status: 'done', reason: 'gone' },
    })
    const { deps, prompts } = fakeDeps({ getAgents: () => ({ get: () => ({ id: 'live', status: 'running' }) }) })
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    expect(prompts).toEqual([])
    expect(result.outcomes).toEqual([{ ticketId: ticket.id, nodeId: 'dev-backend', round: 1, action: 'skipped', reason: 'live' }])
    expect((await unread()).filter((e) => e.type === 'user_action_required')).toEqual([])
    watcher.dispose()
  })

  it('runOnce(target)：只续跑指定票 / 节点，不波及其它候选', async () => {
    const target = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    const other = await ticketAt('code-review', { startedAt: clock - 120_000 })
    const { deps, prompts } = fakeDeps()
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce({ ticketId: target.id, nodeId: 'dev-backend' })
    expect(result.outcomes.map((o) => o.ticketId)).toEqual([target.id])
    expect(prompts).toHaveLength(1)
    expect((await refOf(other.id, 'code-review')).interruptedAt).toBeUndefined()
    watcher.dispose()
  })

  it('会话仍活着：跳过，不落盘、不注入（live 交给 settlement / 用户）', async () => {
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    const { deps, prompts } = fakeDeps({ getAgents: () => ({ get: () => ({ id: 'live', status: 'running' }) }) })
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    expect(result.outcomes).toEqual([{ ticketId: ticket.id, nodeId: 'dev-backend', round: 1, action: 'skipped', reason: 'live' }])
    expect(prompts).toEqual([])
    expect((await refOf(ticket.id, 'dev-backend')).interruptedAt).toBeUndefined()
    watcher.dispose()
  })

  it('M32：门禁无判定可续跑；只显式声明副作用语义的合并 / 部署不自动，标题不再决定风险', async () => {
    const gate = await ticketAt('code-review', { startedAt: clock - 120_000 })
    const blockedIds: string[] = []
    for (const nodeId of ['merge', 'staging-deploy']) {
      blockedIds.push((await ticketAt(nodeId, { startedAt: clock - 120_000 })).id)
    }
    const titleOnly = await ticketAt('release-candidate', { startedAt: clock - 120_000 })
    const { deps, prompts } = fakeDeps({ maxPerRun: 10 })
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    expect(prompts).toHaveLength(2)
    expect(prompts.every((prompt) => prompt.content[0]!.text.includes('自动续跑 1/1'))).toBe(true)
    expect(prompts.some((prompt) => prompt.content[0]!.text.includes('code-review'))).toBe(true)
    expect(result.outcomes.filter((o) => o.action === 'resumed')).toHaveLength(2)
    expect(result.outcomes.filter((o) => o.action === 'blocked')).toHaveLength(2)
    // 门禁（无判定）被标记续跑；合并 / 部署不落盘。
    expect(await refOf(gate.id, 'code-review')).toMatchObject({
      interruptedAt: clock,
      autoResume: { count: 1, status: 'requested' },
    })
    for (const id of blockedIds) {
      const ticket = (await service.read()).state.tickets.find((t) => t.id === id)!
      const ref = ticket.nodeSessions?.[ticket.status]
      expect(ref?.interruptedAt).toBeUndefined()
      expect(ref?.autoResume).toBeUndefined()
    }
    expect(await refOf(titleOnly.id, 'release-candidate')).toMatchObject({
      interruptedAt: clock,
      autoResume: { count: 1, status: 'requested' },
    })
    const actionNeeded = (await mainQueue()).filter((e) => e.messageType === 'main.resume_blocked')
    expect(actionNeeded).toHaveLength(2)
    expect((await logs()).filter((e) => e.messageType === 'log.auto_resume')).toHaveLength(2)
    expect(await unread()).toEqual([])
    expect((await service.read()).state.inbox!.some((e) => e.messageType === 'log.startup_recovery')).toBe(false)
    expect(actionNeeded.map((e) => e.detail).join('\n')).toMatch(/合并 \/ 建 PR|合并/)
    expect(actionNeeded.map((e) => e.detail).join('\n')).toMatch(/部署节点/)
    watcher.dispose()
  })

  it('M32：门禁节点这一轮已经有 verdict 时不续跑，写 main.resume_blocked', async () => {
    const ticket = await ticketAt('code-review', { startedAt: clock - 120_000 })
    await store.update((state: any) => {
      const ref = state.tickets.find((t: any) => t.id === ticket.id)!.nodeSessions['code-review']
      ref.verdict = 'pass'
    })
    const { deps, prompts } = fakeDeps()
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    expect(prompts).toEqual([])
    expect(result.outcomes).toEqual([{ ticketId: ticket.id, nodeId: 'code-review', round: 1, action: 'blocked', reason: 'gate_or_side_effect' }])
    expect((await refOf(ticket.id, 'code-review')).autoResume).toBeUndefined()
    const action = (await mainQueue()).find((e) => e.messageType === 'main.resume_blocked')
    expect(action?.detail).toContain('已经有判定')
    expect(await unread()).toEqual([])
    watcher.dispose()
  })

  it('readSession 分类：跑到一半 / 结束没结果都自动，reason 落盘', async () => {
    const mid = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    const ended = await ticketAt('dev-backend', { startedAt: clock - 119_000 })
    const sessions: Record<string, { events: { type: string }[] }> = {
      'child-1': { events: [{ type: 'turn/start' }, { type: 'tool/result' }] },
      'child-2': { events: [{ type: 'turn/start' }, { type: 'turn/end' }] },
    }
    const { deps, prompts } = fakeDeps({ readSession: async (id) => sessions[id] })
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    expect(prompts).toHaveLength(2)
    expect(result.outcomes.map((o) => o.reason)).toEqual(['mid_turn', 'no_result'])
    expect((await refOf(mid.id, 'dev-backend')).autoResume?.reason).toBe('mid_turn')
    expect((await refOf(ended.id, 'dev-backend')).autoResume?.reason).toBe('no_result')
    expect(prompts[0]!.content[0]!.text).toContain('跑到一半中断')
    expect(prompts[1]!.content[0]!.text).toContain('已结束但没结果')
    watcher.dispose()
  })

  it('并发 runOnce 只注入 1 次（single-flight）', async () => {
    await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    const { deps, prompts } = fakeDeps()
    const watcher = createAutoResumeWatcher(deps)
    const [a, b] = await Promise.all([watcher.runOnce(), watcher.runOnce()])
    expect(prompts).toHaveLength(1)
    expect([a.skipped, b.skipped].includes('busy')).toBe(true)
    watcher.dispose()
  })

  it('开发节点没有 worktree / setupFailed：不落盘、不注入，写人工提醒', async () => {
    const noWorktree = await ticketAt('dev-backend', { startedAt: clock - 120_000, worktree: null })
    const failedSetup = await ticketAt('dev-backend', {
      startedAt: clock - 120_000,
      worktree: { path: '/tmp/wt-failed', branch: 'alflow/t-2', base: 'main', setupFailed: true },
    })
    const { deps, prompts } = fakeDeps()
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    expect(prompts).toEqual([])
    expect(result.outcomes.map((o) => o.reason).sort()).toEqual(['no_worktree', 'setup_failed'])
    expect((await refOf(noWorktree.id, 'dev-backend')).autoResume).toBeUndefined()
    expect((await refOf(failedSetup.id, 'dev-backend')).autoResume).toBeUndefined()
    expect((await mainQueue()).filter((e) => e.messageType === 'main.resume_blocked')).toHaveLength(2)
    expect(await unread()).toEqual([])
    watcher.dispose()
  })

  it('没有编排会话：跳过注入、写 main.resume_blocked、不消耗次数', async () => {
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    await store.update((state: any) => {
      const target = state.tickets.find((t: any) => t.id === ticket.id)!
      delete target.sessionId
      // #55：项目 main 也算编排会话候选（隐式继承）；要构造「没有编排会话」必须把项目 main 一起去掉。
      delete state.projects.find((p: any) => p.id === projectId)!.mainSessionId
    })
    const { deps, prompts } = fakeDeps()
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    expect(prompts).toEqual([])
    expect(result.outcomes).toEqual([{ ticketId: ticket.id, nodeId: 'dev-backend', round: 1, action: 'blocked', reason: 'no_main_session' }])
    expect((await refOf(ticket.id, 'dev-backend')).autoResume).toBeUndefined()
    expect((await mainQueue()).some((e) => e.messageType === 'main.resume_blocked' && e.ticketId === ticket.id)).toBe(true)
    watcher.dispose()
  })

  it('审查 r1 P2：票无 sessionId 但项目有 main → 自动续跑用项目 main（不再 blocked no_main_session）', async () => {
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    await store.update((state: any) => {
      delete state.tickets.find((t: any) => t.id === ticket.id)!.sessionId
      state.projects.find((p: any) => p.id === projectId)!.mainSessionId = 'main-1'
    })
    const { deps, prompts } = fakeDeps()
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    watcher.dispose()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.sessionId).toBe('main-1')
    expect(result.outcomes.find((o) => o.ticketId === ticket.id)?.action).toBe('resumed')
  })

  it('sessionController 缺失 / 抛错 / accepted=false：status=failed + main.resume_blocked，不重试', async () => {
    const cases: Array<Partial<AutoResumeDeps>> = [
      { getSessionController: () => undefined },
      {
        getSessionController: () => ({
          prompt: async () => {
            throw new Error('会话不可恢复')
          },
        }),
      },
      { getSessionController: () => ({ prompt: async () => ({ accepted: false }) }) },
    ]
    for (const over of cases) {
      const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
      const { deps, prompts } = fakeDeps(over)
      const watcher = createAutoResumeWatcher(deps)
      const result = await watcher.runOnce()
      const mine = result.outcomes.find((o) => o.ticketId === ticket.id)
      expect(prompts).toEqual([])
      expect(mine?.action).toBe('failed')
      const ref = await refOf(ticket.id, 'dev-backend')
      expect(ref.autoResume).toMatchObject({ count: 1, status: 'failed', reason: 'gone' })
      expect(ref.interruptedAt).toBe(clock)
      // 第二次 runOnce：count=1 → 不再尝试注入
      const second = await watcher.runOnce()
      expect(prompts).toEqual([])
      expect(second.outcomes.find((o) => o.ticketId === ticket.id)?.reason).toBe('exhausted')
      expect((await mainQueue()).some((e) => e.messageType === 'main.resume_blocked' && e.ticketId === ticket.id)).toBe(true)
      watcher.dispose()
      await service.markInboxRead('all')
    }
  })

  it('agents 未就绪：runOnce 返回 no_agents，不落盘', async () => {
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    const { deps } = fakeDeps({ getAgents: () => undefined })
    const watcher = createAutoResumeWatcher(deps)
    expect(await watcher.runOnce()).toEqual({ outcomes: [], skipped: 'no_agents' })
    expect((await refOf(ticket.id, 'dev-backend')).interruptedAt).toBeUndefined()
    watcher.dispose()
  })

  it('agents 形状不对（没有 get 函数）：按 no_agents 跳过，不落盘、不抛', async () => {
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    const { deps } = fakeDeps({ getAgents: () => ({}) as any })
    const watcher = createAutoResumeWatcher(deps)
    expect(await watcher.runOnce()).toEqual({ outcomes: [], skipped: 'no_agents' })
    expect((await refOf(ticket.id, 'dev-backend')).interruptedAt).toBeUndefined()
    watcher.dispose()
  })

  it('单轮最多成功注入 3 个候选，其余留到下一次', async () => {
    const ids: string[] = []
    for (let i = 0; i < 4; i += 1) {
      ids.push((await ticketAt('dev-backend', { startedAt: clock - 120_000 + i * 1_000 })).id)
    }
    const { deps, prompts } = fakeDeps()
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    expect(prompts).toHaveLength(3)
    expect(result.outcomes).toHaveLength(3)
    expect(result.outcomes.every((o) => o.action === 'resumed')).toBe(true)
    const refs = await Promise.all(ids.map((id) => refOf(id, 'dev-backend')))
    expect(refs.filter((r) => r.autoResume?.count === 1)).toHaveLength(3)
    expect(refs.filter((r) => !r.autoResume)).toHaveLength(1)
    watcher.dispose()
  })

  it('3 个 exhausted 旧候选 + 1 个新候选：新候选仍被注入（maxPerRun 只计成功注入）', async () => {
    for (let i = 0; i < 3; i += 1) {
      await ticketAt('dev-backend', {
        startedAt: clock - 300_000 + i * 1_000,
        autoResume: { count: 1, at: clock - 300_000, status: 'requested', reason: 'gone' },
      })
    }
    const fresh = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    const { deps, prompts } = fakeDeps()
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    // 旧候选按 startedAt 排在前面，但只写人工提醒、不占注入名额；新候选仍应被注入
    expect(prompts).toHaveLength(1)
    expect(result.outcomes.filter((o) => o.reason === 'exhausted')).toHaveLength(3)
    expect(result.outcomes.find((o) => o.ticketId === fresh.id)?.action).toBe('resumed')
    expect((await refOf(fresh.id, 'dev-backend')).autoResume).toMatchObject({ count: 1, status: 'requested' })
    watcher.dispose()
  })

  it('未绑定子会话不自动；归档 / 终态 / 无 main 全部跳过且不抛', async () => {
    const unbound = await ticketAt('dev-backend', { startedAt: clock - 120_000, sessionId: null })
    const { deps, prompts } = fakeDeps()
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    expect(prompts).toEqual([])
    expect(result.outcomes).toEqual([])
    expect((await refOf(unbound.id, 'dev-backend')).autoResume).toBeUndefined()
    watcher.dispose()
  })

  it('watchdog：注入后 10 分钟没有新轮次 → main.resume_blocked，不再次注入（fake timers）', async () => {
    vi.useFakeTimers()
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    const { deps, prompts } = fakeDeps({ watchdogMs: 30 })
    const watcher = createAutoResumeWatcher(deps)
    await watcher.runOnce()
    expect(prompts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(60)
    const action = (await mainQueue()).find((e) => e.messageType === 'main.resume_blocked')
    expect(action?.detail).toContain('自动续跑没有生效')
    expect(prompts).toHaveLength(1)
    expect((await refOf(ticket.id, 'dev-backend')).autoResume?.count).toBe(1)
    watcher.dispose()
  })

  it('B2：手动标记结束后 watchdog 不再误报「自动续跑没有生效」', async () => {
    vi.useFakeTimers()
    const ticket = await ticketAt('dev-backend', { startedAt: clock - 120_000 })
    const { deps, prompts } = fakeDeps({ watchdogMs: 30 })
    const watcher = createAutoResumeWatcher(deps)
    await watcher.runOnce()
    expect(prompts).toHaveLength(1)
    await service.finishNodeRound(ticket.id, 'dev-backend', '用户手动标记结束')
    await vi.advanceTimersByTimeAsync(60)
    expect((await mainQueue()).filter((e) => e.detail.includes('自动续跑没有生效'))).toEqual([])
    expect(prompts).toHaveLength(1)
    watcher.dispose()
  })
})

describe('M32 启动恢复清单（启动扫描第二通道）', () => {
  it('包含「待回写」与「待推进」两类，按票断言行内分类，并写 1 条 log.startup_recovery', async () => {
    const writeback = await ticketEnteredThenDispatched('dev-backend', { title: '待回写票', markFinishedAgoMs: 60_000 })
    const advance = await stalledAt('code-review', { title: '没有派发的票', updatedAt: clock - 200_000 })
    // 先把 agent 的 5 条未读额度占满：host 清单是系统通知，不受这个额度限制。
    for (const title of ['留言 A', '留言 B', '留言 C']) {
      await service.notifyUser(writeback.id, { title, message: '正文', kind: 'info' })
    }
    const { deps, prompts } = fakeDeps()
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    expect(prompts).toHaveLength(1)
    const text = prompts[0]!.content[0]!.text
    expect(text).toContain('[AlFlow host · 启动恢复清单]')
    expect(text).toContain('由你来决定')
    expect(text).toContain('不自动改状态')
    // 直接断言「该票那一行」的分类，避免整段固定字样造成假覆盖。
    expect(lineOf(text, writeback.id)).toContain('分类：待回写')
    expect(lineOf(text, advance.id)).toContain('分类：待推进')
    expect(suggestionOf(text, writeback.id)).toContain('alflow_record_result 回写')
    expect(result.recovery).toEqual({ injected: true, listed: 2, total: 2 })

    const messages = (await logs()).filter((e) => e.messageType === 'log.startup_recovery')
    expect(messages).toHaveLength(1)
    const listMessage = messages.find((e) => (e.title ?? '').startsWith('启动恢复清单'))
    expect(listMessage).toMatchObject({ actor: 'host', kind: 'info', ticketNumber: writeback.number, recipient: 'log', status: 'resolved' })
    expect(await unread()).toEqual([])
    expect((await service.read()).state.activities.some((a) => a.ticketId === writeback.id && a.text.includes('启动恢复清单'))).toBe(true)
    watcher.dispose()
  })

  it('waiting_human / blocked / needsMapping 的票不进清单，也不占清单名额', async () => {
    const waiting = await stalledAt('dev-backend', { title: '等用户决定' })
    await service.askUser(waiting.id, '请决定 A 还是 B')
    const blocked = await stalledAt('dev-backend', { title: '被阻塞' })
    await service.moveTicket({ ticketId: blocked.id, to: 'blocked', actor: 'u', reason: '等外部条件' })
    const mapping = await stalledAt('dev-backend', { title: '节点已删除' })
    await store.update((state: any) => {
      state.tickets.find((t: any) => t.id === mapping.id)!.needsMapping = true
    })
    const valid = await stalledAt('dev-backend', { title: '有效票' })
    const { deps, prompts } = fakeDeps()
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    expect(prompts).toHaveLength(1)
    const text = prompts[0]!.content[0]!.text
    expect(lineOf(text, valid.id)).toContain('分类：待推进')
    expect(lineOf(text, waiting.id)).toBe('')
    expect(lineOf(text, blocked.id)).toBe('')
    expect(lineOf(text, mapping.id)).toBe('')
    expect(result.recovery).toEqual({ injected: true, listed: 1, total: 1 })
    watcher.dispose()
  })

  it('清单最多列 3 张；超出留到下次启动，只对真正列进的票计数', async () => {
    const tickets = [] as Array<{ id: string; number: number }>
    for (let i = 0; i < 4; i += 1) {
      tickets.push(await stalledAt('dev-backend', { title: `停滞 ${i}`, updatedAt: clock + i }))
    }
    const { deps, prompts } = fakeDeps()
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    expect(prompts).toHaveLength(1)
    const text = prompts[0]!.content[0]!.text
    expect(text).toContain('本次列出 3 张')
    expect(text).toContain('另有 1 张留到下次启动')
    expect(text.match(/^\d+\. #/gm) ?? []).toHaveLength(RECOVERY_LIST_MAX)
    // 按最近活动倒序：最旧的第 1 张留到下次启动。
    expect(lineOf(text, tickets[0]!.id)).toBe('')
    expect(lineOf(text, tickets[3]!.id)).toContain('分类：待推进')
    expect(result.recovery).toEqual({ injected: true, listed: 3, total: 4 })
    watcher.dispose()
  })

  it('同一进程只注入一条清单；第二次 runOnce 不重复注入', async () => {
    await stalledAt('dev-backend')
    const { deps, prompts } = fakeDeps()
    const watcher = createAutoResumeWatcher(deps)
    const first = await watcher.runOnce()
    expect(first.recovery).toEqual({ injected: true, listed: 1, total: 1 })
    expect(prompts).toHaveLength(1)
    const second = await watcher.runOnce()
    expect(prompts).toHaveLength(1)
    // P2-3：同进程签名命中，第二次不重复注入；total 仍报扫描到的票数便于观测。
    expect(second.recovery).toEqual({ injected: false, listed: 0, total: 1 })
    expect((await logs()).filter((e) => e.messageType === 'log.startup_recovery' && (e.title ?? '').startsWith('启动恢复清单'))).toHaveLength(1)
    watcher.dispose()
  })

  it('P1-1：3 张自动续跑 + 1 张停滞，清单仍独立注入 1 条（不被名额饿死）', async () => {
    for (let i = 0; i < 3; i += 1) await ticketAt('dev-backend', { startedAt: clock - 120_000 + i * 1_000 })
    const stalled = await stalledAt('dev-backend', { title: '停滞票', updatedAt: clock + 10 })
    const { deps, prompts } = fakeDeps({ maxPerRun: 3 })
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    expect(prompts).toHaveLength(4)
    const resumes = prompts.filter((p) => p.content[0]!.text.includes('自动续跑 1/1'))
    expect(resumes).toHaveLength(3)
    const listPrompt = prompts.find((p) => p.content[0]!.text.includes('启动恢复清单'))
    expect(listPrompt).toBeTruthy()
    // 清单有独立名额：3 张续跑不能把它饿死。
    expect(lineOf(listPrompt!.content[0]!.text, stalled.id)).toContain('分类：待推进')
    expect(result.recovery).toEqual({ injected: true, listed: 1, total: 1 })
    watcher.dispose()
  })


  it('前几张没有编排会话时，清单补一张有会话的票，保证能投递', async () => {
    const noSession: Array<{ number: number }> = []
    for (let i = 0; i < 3; i += 1) {
      noSession.push(await stalledAt('dev-backend', { sessionId: null, title: `无会话 ${i}`, updatedAt: clock + i }))
    }
    const withSession = await stalledAt('dev-backend', { title: '有会话', updatedAt: clock - 1 })
    await store.update((state: any) => {
      // #55：项目 main 也算编排会话候选（隐式继承）；去掉后这三张才是真的「没有编排会话」。
      delete state.projects.find((p: any) => p.id === projectId)!.mainSessionId
    })
    const { deps, prompts } = fakeDeps()
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    expect(prompts).toHaveLength(1)
    const text = prompts[0]!.content[0]!.text
    expect(text).toContain(`#${withSession.number}`)
    expect(text).toContain('本次列出 3 张')
    expect(result.recovery).toEqual({ injected: true, listed: 3, total: 4 })
    // 补进来的有会话票排在第 3 位；最旧的那张无会话票留到下次。
    expect(text).toContain(`#${noSession[2]!.number}`)
    expect(text).not.toContain(`#${noSession[0]!.number}`)
    watcher.dispose()
  })

  it('打回重做后当前访问没有新轮次：旧 ref 不误判为「待回写」，按待推进提示派发', async () => {
    // 真实顺序：先 move 再 dispatch；结果已回写，然后模拟又被打回 dev-backend（新 transition 晚于 startedAt）。
    const ticket = await ticketEnteredThenDispatched('dev-backend', { completeAgoMs: 60_000 })
    await store.update((state: any) => {
      state.activities.push({
        id: 'transition-back',
        ticketId: ticket.id,
        type: 'transition',
        from: 'code-review',
        to: 'dev-backend',
        actor: 'main',
        text: '打回 dev-backend',
        at: clock - 30_000,
      })
    })
    const list = await service.listStartupRecoveryCandidates()
    const found = list.find((c) => c.ticketId === ticket.id)
    expect(found).toMatchObject({ nodeId: 'dev-backend', category: 'advance' })
    expect(found?.suggestion).toContain('没有在跑轮次')
  })

  it('roundHasResult 正向：结果已回写但票没流转 → 待推进', async () => {
    const ticket = await ticketEnteredThenDispatched('dev-backend', { completeAgoMs: 60_000 })
    const list = await service.listStartupRecoveryCandidates()
    const found = list.find((c) => c.ticketId === ticket.id)
    expect(found).toMatchObject({ category: 'advance' })
    expect(found?.suggestion).toContain('结果已回写')
  })

  it('已派发但还没绑定会话：清单标「待绑定」，建议绑定或重派', async () => {
    const ticket = await ticketEnteredThenDispatched('dev-backend', { sessionId: null })
    const list = await service.listStartupRecoveryCandidates()
    const found = list.find((c) => c.ticketId === ticket.id)
    expect(found).toMatchObject({ category: 'bind' })
    expect(found?.suggestion).toContain('绑定')
    const { deps, prompts } = fakeDeps()
    const watcher = createAutoResumeWatcher(deps)
    const result = await watcher.runOnce()
    expect(prompts).toHaveLength(1)
    expect(lineOf(prompts[0]!.content[0]!.text, ticket.id)).toContain('分类：待绑定')
    expect(result.recovery).toEqual({ injected: true, listed: 1, total: 1 })
    watcher.dispose()
  })

  it('每次注入都留痕：同一内容连续通知写两条 log.startup_recovery', async () => {
    const ticket = await stalledAt('dev-backend', { title: '留痕票' })
    const input = { ticketId: ticket.id, title: '启动恢复清单 · 1 张待处理', detail: '同一份清单', listed: 1 }
    const first = await service.notifyStartupRecovery(input)
    const second = await service.notifyStartupRecovery(input)
    expect(first.created).toBe(true)
    expect(second.created).toBe(true)
    expect((await logs()).filter((e) => e.messageType === 'log.startup_recovery' && e.actor === 'host')).toHaveLength(2)
    expect(await unread()).toEqual([])
  })

  it('两个 watcher 实例共用进程签名：同一清单只注入一次', async () => {
    await stalledAt('dev-backend', { title: '双 watcher' })
    const a = fakeDeps()
    const b = fakeDeps()
    const first = createAutoResumeWatcher(a.deps)
    const second = createAutoResumeWatcher(b.deps)
    await first.runOnce()
    await second.runOnce()
    expect(a.prompts.length + b.prompts.length).toBe(1)
    expect((await logs()).filter((e) => e.messageType === 'log.startup_recovery' && (e.title ?? '').startsWith('启动恢复清单'))).toHaveLength(1)
    first.dispose()
    second.dispose()
  })
  it('gateRoundHasResult / autoResumeBlockedReason：无判定才放行，合并 / 部署始终拦', () => {
    const ref = { agentName: 'a', sessionId: 's', startedAt: clock, round: 1 }
    const gate = { id: 'code-review', title: '代码审查', gate: true }
    expect(gateRoundHasResult(ref)).toBe(false)
    expect(autoResumeBlockedReason(gate, ref)).toBeUndefined()
    expect(gateRoundHasResult({ ...ref, verdict: 'pass' })).toBe(true)
    expect(autoResumeBlockedReason(gate, { ...ref, verdict: 'fail' })).toContain('已经有判定')
    // 兜底 failed 的 summary 不算 gate 判定；finishedAt + fallback 也不能挡住续跑。
    expect(gateRoundHasResult({ ...ref, summary: '不通过' })).toBe(false)
    expect(autoResumeBlockedReason(gate, { ...ref, summary: '不通过' })).toBeUndefined()
    expect(gateRoundHasResult({ ...ref, finishedAt: clock, resultSource: 'fallback', summary: '兜底失败' })).toBe(false)
    expect(gateRoundHasResult({ ...ref, finishedAt: clock, resultSource: 'main', summary: '真实结果' })).toBe(true)
    // 老数据没有 resultSource：保留历史行为，避免把已回写的真实结果误判成可续跑。
    expect(gateRoundHasResult({ ...ref, finishedAt: clock, summary: '老数据结果' })).toBe(true)
    expect(autoResumeBlockedReason({ id: 'merge', title: '合并', opens_pr: true })).toContain('合并')
    expect(autoResumeBlockedReason({
      id: 'whatever',
      title: '随便叫什么',
      evidence: 'deploy',
      deploymentScope: 'staging',
    })).toContain('部署')
    expect(autoResumeBlockedReason({ id: 'custom', title: '上线发布', assigneeRole: 'ops' })).toBeUndefined()
  })

  it('markNodeRunning：目标模式重新拉起后把 ended_no_result 恢复为 running', async () => {
    const ticket = await ticketAt('dev-backend')
    const sessionId = ticket.nodeSessions!['dev-backend']!.sessionId!
    await service.markNodeEndedNoResult(ticket.id, 'dev-backend', { reason: 'test' })
    expect((await refOf(ticket.id, 'dev-backend')).state).toBe('ended_no_result')

    const updated = await service.markNodeRunning(ticket.id, 'dev-backend', sessionId)
    expect(updated.nodeSessions?.['dev-backend']?.state).toBe('running')
    expect((await refOf(ticket.id, 'dev-backend')).state).toBe('running')
  })
})
