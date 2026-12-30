// #11 P0：派发队列可失效 / 可重派、环境只约束需要它的节点、宿主代提交。
// 每条验收标准至少一个用例，命名含 AC 编号（PRD docs/工作台宿主/01 §4）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'
import { STALE_GRACE_MS } from '../src/domain/types'
import { ALFLOW_TOOLS, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { AgentLike, SubagentsLike } from '../src/host/platform-services'
import { NODE_AGENT_TOOLS } from '../src/host/tool-scope'
import { createWorkObligationWorker, DISPATCH_MAX_ATTEMPTS, recoverBackoffMs } from '../src/host/work-obligation-worker'
import { commitWorktree, isSecretPath, normalizeWorktreePaths, parseNameStatusZ, parseStatusZ } from '../src/git/commit-worktree'
import { createToolEffectWatcher } from '../src/runtime/effects'
import { RuntimeStore } from '../src/runtime/store'
import { FakeRuntime } from './helpers/fake-env-runtime'
import { git, initGitRepository } from './helpers/git-fixture'

const run = promisify(execFile)

const flow: WorkflowDef = {
  templateId: 't-p0',
  name: 'p0 flow',
  version: '1',
  steps: [
    { id: 'req-review', title: '需求评审', assigneeRole: 'product_manager' },
    { id: 'dev-backend', title: '后端开发', assigneeRole: 'developer' },
    { id: 'qa', title: '功能测试', assigneeRole: 'tester', gate: true, requiresPreview: true },
    { id: 'user-acceptance', title: '待用户验收', gate: true, approvalBy: 'user' },
    { id: 'merge', title: '代码合并', assigneeRole: 'developer', opens_pr: true },
  ],
  edges: [
    { from: 'req-review', to: 'dev-backend' },
    { from: 'dev-backend', to: 'qa' },
    { from: 'qa', to: 'user-acceptance' },
    { from: 'qa', to: 'dev-backend', kind: 'reject', label: '测试不通过打回' },
    { from: 'user-acceptance', to: 'merge' },
    { from: 'merge', to: 'done' },
  ],
}

class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, { name: string; execute(args: any, exec: any): Promise<any> }>()
  guardFn?: (execution: GuardExecution) => string | undefined
  register(definition: unknown) {
    const tool = definition as { name: string; execute(args: any, exec: any): Promise<any> }
    this.registered.set(tool.name, tool)
  }
  guard(guard: (execution: GuardExecution) => string | undefined) {
    this.guardFn = guard
    return () => undefined
  }
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string
let clock: { t: number }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-p0-'))
  store = createStore(root)
  service = new WorkbenchService(store, () => clock.t)
  clock = { t: Date.now() }
  await service.importWorkflow(flow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-p0' })).id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const exec = (sessionId = 'main-1') => ({ agent: { sessionId }, signal: new AbortController().signal })
const parentAgent = (id: string): AgentLike => ({ id, status: 'idle', steer() {}, followup() {} })

/** 把票直接放到某个节点（跳过上游），并清掉入口自动生成的派发项。 */
async function ticketAt(title: string, nodeId: string, extra: (ticket: any, state: any) => void = () => undefined) {
  const ticket = await service.createTicket({ projectId, title, creatorSessionId: 'main-1' })
  await store.update((state) => {
    const current = state.tickets.find((t) => t.id === ticket.id)!
    current.status = nodeId
    current.nodeSessions = {}
    current.waitReason = undefined
    current.executionState = 'idle'
    state.obligations = []
    extra(current, state)
  })
  return (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
}

function fakeSubagents(opts: { failWith?: Error; childId?: string } = {}) {
  const activations: Parameters<NonNullable<SubagentsLike['startActivation']>>[0][] = []
  const subagents: SubagentsLike = {
    async startActivation(spec) {
      activations.push(spec)
      if (opts.failWith) throw opts.failWith
      return { childId: opts.childId ?? `child-${activations.length}`, name: spec.name ?? 'x', messageId: 'm', result: Promise.resolve({}), dispose: async () => undefined }
    },
  }
  return { subagents, activations }
}

// ───────────────────────── P0-1 派发队列 ─────────────────────────

describe('P0-1 派发队列：可失效、可重派、可观测', () => {
  it('AC-1-1 同键 failed / done 旧项不再占去重键；force 重派 queued=true、新 itemId，旧活跃项 done+superseded，活跃派发项 ≤ 1', async () => {
    const ticket = await ticketAt('force 重派', 'dev-backend')
    const visit = ticket.createdAt
    await store.update((state) => {
      state.obligations = [
        { id: 'old-failed', dedupeKey: `dispatch:${ticket.id}:dev-backend:${visit}`, engineVersion: 5, ticketId: ticket.id, projectId, nodeId: 'dev-backend', kind: 'dispatch', state: 'failed', reason: '旧失败', attempts: 4, availableAt: 0, createdAt: 1, updatedAt: 1, lastError: '429 too many requests' },
        { id: 'old-pending', dedupeKey: 'recover:legacy-pending', engineVersion: 5, ticketId: ticket.id, projectId, nodeId: 'dev-backend', kind: 'recover', state: 'pending', reason: '卡住的旧 recover', attempts: 0, availableAt: 0, createdAt: 2, updatedAt: 2 },
      ]
    })
    // 非 force：failed 旧项不再阻塞 → 正常排队。
    const normal = await service.queueDispatch({ ticketId: ticket.id, nodeId: 'dev-backend', orchestratorSessionId: 'main-1' })
    expect(normal.queued).toBe(true)
    expect(normal.dedupeKey).toBe(`dispatch:${ticket.id}:dev-backend:${visit}`)
    // 此时同节点有 2 个活跃项（normal + legacy pending）；force 把它们全部作废并新建 recover。
    const forced = await service.queueDispatch({ ticketId: ticket.id, nodeId: 'dev-backend', orchestratorSessionId: 'main-1', force: true })
    expect(forced.queued).toBe(true)
    expect(forced.kind).toBe('recover')
    expect(forced.itemId).toBeTruthy()
    expect(forced.closedItems.map((c) => c.itemId).sort()).toEqual(['old-pending', normal.itemId!].sort())
    const items = (await service.read()).state.obligations!.filter((o) => o.ticketId === ticket.id && o.nodeId === 'dev-backend')
    const active = items.filter((o) => ['pending', 'leased', 'waiting_user'].includes(o.state))
    expect(active).toHaveLength(1)
    expect(active[0]).toMatchObject({ id: forced.itemId, kind: 'recover', force: true })
    for (const id of ['old-pending', normal.itemId!]) {
      expect(items.find((o) => o.id === id)).toMatchObject({ state: 'done', closedReason: 'superseded' })
    }
    // failed 旧项保持原样（它已经结束，不需要再关闭）。
    expect(items.find((o) => o.id === 'old-failed')?.state).toBe('failed')
  })

  it('AC-1-2 queued=false 时返回阻塞项 itemId / state / lastError / availableAt / suggestedAction；不出现「宿主会继续处理」', async () => {
    const ticket = await ticketAt('阻塞项可见', 'dev-backend')
    const first = await service.queueDispatch({ ticketId: ticket.id, nodeId: 'dev-backend', orchestratorSessionId: 'main-1' })
    // 模拟上次失败留下 lastError。
    await store.update((state) => {
      const item = state.obligations!.find((o) => o.id === first.itemId)!
      item.lastError = 'startActivation 429'
      item.availableAt = clock.t + 60_000
    })
    const second = await service.queueDispatch({ ticketId: ticket.id, nodeId: 'dev-backend', orchestratorSessionId: 'main-1' })
    expect(second.queued).toBe(false)
    expect(second.blocked).toMatchObject({
      itemId: first.itemId,
      state: 'pending',
      kind: 'dispatch',
      lastError: 'startActivation 429',
      manualOnly: false,
    })
    expect(second.blocked!.availableAt).toBe(clock.t + 60_000)
    expect(second.blocked!.suggestedAction).toContain('force=true')
    // 工具层文案：queued=false 不再回复「宿主会继续处理」。
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']), undefined, { hostRunsWorkQueue: true })
    const r = await tools.registered.get('alflow_dispatch')!.execute({ ticketId: ticket.id, nodeId: 'dev-backend' }, exec())
    expect(r.queued).toBe(false)
    expect(r.blocked.itemId).toBe(first.itemId)
    expect(JSON.stringify(r)).not.toContain('宿主会继续处理')
    expect(r.note).toContain('上次错误：startActivation 429')
  })

  it('AC-1-3 普通失败（非限流）：recover 退避 +1m / +5m / +15m；第 4 次仍失败 → failed + waiting_human + user_action_required（含重派 / 换模型建议）', async () => {
    const ticket = await ticketAt('普通失败退避', 'dev-backend')
    // #80 起 429 是独立退避表；这里验证的是「普通失败仍走原退避 / 转人工路径」。
    const { subagents } = fakeSubagents({ failWith: new Error('startActivation 模拟普通失败') })
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => ({ get: (id) => (id === 'main-1' ? parentAgent(id) : undefined) }),
      getSessionController: () => ({ resolveAgent: async () => ({ agent: parentAgent('main-1') }) }),
      getSubagents: () => subagents,
      now: () => clock.t,
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
    // 跟踪首个被领取的工作项：它每失败一次，记录 availableAt 相对失败时刻的退避量（-1 = 转failed，无退避）。
    await worker.runOnce(1)
    let followedItem = (await service.read()).state.obligations!
      .filter((o) => o.ticketId === ticket.id && o.nodeId === 'dev-backend' && (o.kind === 'dispatch' || o.kind === 'recover'))
      .sort((a, b) => b.attempts - a.attempts)[0]!
    const backoffs: number[] = [followedItem.state === 'failed' ? -1 : followedItem.availableAt - clock.t]
    let lastAttempts = followedItem.attempts
    for (let cycle = 0; cycle < 12 && followedItem.state !== 'failed'; cycle++) {
      // 时钟推进到所有退避到期，保证被跟踪的项能再次被领取。
      const pending = (await service.read()).state.obligations!.filter((o) => o.ticketId === ticket.id && o.state === 'pending')
      clock.t = Math.max(clock.t, ...pending.map((o) => o.availableAt)) + 1
      const before = clock.t
      await worker.runOnce(1)
      followedItem = (await service.read()).state.obligations!.find((o) => o.id === followedItem.id)!
      if (followedItem.attempts > lastAttempts) {
        backoffs.push(followedItem.state === 'failed' ? -1 : followedItem.availableAt - before)
        lastAttempts = followedItem.attempts
      }
    }
    worker.dispose()
    // 第 1/2/3 次失败分别 +1m / +5m / +15m；第 4 次失败转 failed（-1 表示没有再排退避）。
    expect(backoffs).toEqual([60_000, 300_000, 900_000, -1])
    expect(followedItem.lastError).toContain('模拟普通失败')
    const after = await service.read()
    expect(after.state.tickets.find((t) => t.id === ticket.id)?.waitReason).toBe('waiting_human')
    const inbox = after.state.inbox!.filter((e) => e.ticketId === ticket.id && e.type === 'user_action_required' && !e.read)
    expect(inbox).toHaveLength(1)
    expect(inbox[0]!.detail).toContain('模拟普通失败')
    expect(inbox[0]!.detail).toContain('alflow_dispatch(force=true)')
    expect(inbox[0]!.detail).toContain('换模型')
    // 退避表本身：dispatch / recover 第 1-3 次有退避，其它 kind 没有。
    expect(recoverBackoffMs({ kind: 'recover', attempts: 1 })).toBe(60_000)
    expect(recoverBackoffMs({ kind: 'dispatch', attempts: 2 })).toBe(300_000)
    expect(recoverBackoffMs({ kind: 'recover', attempts: 3 })).toBe(900_000)
    expect(recoverBackoffMs({ kind: 'recover', attempts: 4 })).toBeUndefined()
    expect(recoverBackoffMs({ kind: 'advance', attempts: 1 })).toBeUndefined()
    // failed 之后 force 重派可立即排入。
    const forced = await service.queueDispatch({ ticketId: ticket.id, nodeId: 'dev-backend', orchestratorSessionId: 'main-1', force: true })
    expect(forced.queued).toBe(true)
  })

  it('AC-1-4 未绑定占位 ≥ 10 分钟 → ended_no_result + hostDispatchError 含「未绑定」+ 活动留痕；sync 生成 recover；force 重派可用', async () => {
    const ticket = await ticketAt('未绑定超时', 'dev-backend')
    await service.dispatch({ ticketId: ticket.id, nodeId: 'dev-backend', orchestratorSessionId: 'main-1', actor: 'host' })
    let current = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(current.nodeSessions?.['dev-backend']).toMatchObject({ sessionId: '', round: 1 })
    // 9 分钟：还没过期。
    clock.t += 9 * 60_000
    await service.syncWorkObligations({ now: clock.t })
    current = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(current.nodeSessions?.['dev-backend']?.state).not.toBe('ended_no_result')
    // 10 分钟：过期。
    clock.t += 60_000 + 1
    await service.syncWorkObligations({ now: clock.t })
    const state = (await service.read()).state
    current = state.tickets.find((t) => t.id === ticket.id)!
    expect(current.nodeSessions?.['dev-backend']).toMatchObject({ state: 'ended_no_result' })
    expect(current.nodeSessions?.['dev-backend']?.hostDispatchError).toContain('未绑定')
    expect(state.activities.some((a) => a.ticketId === ticket.id && a.text.includes('未绑定真实会话'))).toBe(true)
    const recover = state.obligations!.find((o) => o.ticketId === ticket.id && o.kind === 'recover' && o.state === 'pending')
    expect(recover).toBeTruthy()
    // force 重派可用，且不会被旧 recover 项卡住。
    const forced = await service.queueDispatch({ ticketId: ticket.id, nodeId: 'dev-backend', orchestratorSessionId: 'main-1', force: true })
    expect(forced.queued).toBe(true)
    expect(forced.closedItems.some((c) => c.itemId === recover!.id)).toBe(true)
  })

  it('AC-1-4（续）陈旧 running：#148 从首次不存活 / 轮次满 10min 较晚者起等满 STALE_GRACE_MS 才判 ended_no_result 走 recover', async () => {
    const ticket = await ticketAt('陈旧 running', 'dev-backend')
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      // 本轮 startedAt 早于本轮进入前 11 分钟；把票的 createdAt 也拨回，保证 currentRef 能命中本轮。
      current.createdAt = clock.t - 20 * 60_000
      current.nodeSessions = { 'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: 'ghost-session', startedAt: clock.t - 11 * 60_000, round: 1, state: 'running' } }
      state.obligations = []
    })
    const { subagents, activations } = fakeSubagents()
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => ({ get: () => undefined }),
      getSessionController: () => ({ resolveAgent: async () => ({ agent: parentAgent('main-1') }) }),
      getSubagents: () => subagents,
      now: () => clock.t,
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
    // 第 1 次：首次观察到不存活，只记 notRunningSince，不判死（宽限从这一刻起算；轮次已满 10min）。
    await worker.runOnce(1)
    let mid = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(mid.nodeSessions?.['dev-backend']?.state).toBe('running')
    expect(mid.nodeSessions?.['dev-backend']?.notRunningSince).toBe(clock.t)
    // 宽限未满：仍不判死，也不生成 recover。
    clock.t += STALE_GRACE_MS - 1
    await worker.runOnce(0)
    mid = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(mid.nodeSessions?.['dev-backend']?.state).toBe('running')
    expect((await service.read()).state.obligations!.filter((o) => o.ticketId === ticket.id && o.kind === 'recover')).toHaveLength(0)
    // 满宽限：sync 判 ended_no_result + 补 recover；随后领取 recover 重派新轮次。
    clock.t += 1
    await worker.runOnce(0)
    const marked = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(marked.nodeSessions?.['dev-backend']?.state).toBe('ended_no_result')
    expect(marked.nodeSessions?.['dev-backend']?.hostDispatchError).toContain('不存活')
    await worker.runOnce(1)
    worker.dispose()
    expect(activations.length).toBe(1)
    const current = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(current.nodeSessions?.['dev-backend']).toMatchObject({ round: 2, state: 'running' })
  })
})

// ───────────────────────── P0-2 预览与环境 ─────────────────────────

describe('P0-2 预览与环境：只约束需要它的节点', () => {
  it('AC-2-1 waitReason=waiting_env + env.status=failed 时，dev-backend（无 requiresPreview/requiresEnv）仍生成 dispatch 且 worker 执行派发', async () => {
    const ticket = await ticketAt('环境失败不挡开发', 'dev-backend', (current) => {
      current.waitReason = 'waiting_env'
      current.env = { status: 'failed', requestedAt: 1, error: 'site/ 不存在，60s 健康检查失败' }
    })
    await service.syncWorkObligations({ now: clock.t })
    const items = (await service.read()).state.obligations!.filter((o) => o.ticketId === ticket.id)
    expect(items.some((o) => o.kind === 'dispatch' && o.state === 'pending')).toBe(true)
    const { subagents, activations } = fakeSubagents()
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => ({ get: (id) => (id === 'main-1' ? parentAgent(id) : undefined) }),
      getSessionController: () => ({ resolveAgent: async () => ({ agent: parentAgent('main-1') }) }),
      getSubagents: () => subagents,
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
    await worker.runOnce(1)
    worker.dispose()
    expect(activations).toHaveLength(1)
  })

  it('AC-2-2 requiresPreview 节点 + 预览未就绪 / 失败：仍不派发、保持等待（现有行为不回归）', async () => {
    const ticket = await ticketAt('QA 等预览', 'qa', (current) => {
      current.waitReason = 'waiting_env'
      current.env = { status: 'failed', requestedAt: 1, error: '预览构建失败' }
    })
    await service.syncWorkObligations({ now: clock.t })
    const items = (await service.read()).state.obligations!.filter((o) => o.ticketId === ticket.id && o.kind === 'dispatch')
    expect(items).toHaveLength(0)
    // 历史活跃项也会被冻结为 waiting_user。
    await store.update((state) => {
      const base = state.obligations![0]
      state.obligations!.push({ ...(base ?? { engineVersion: 5, ticketId: ticket.id, projectId, nodeId: 'qa', attempts: 0, createdAt: 1, updatedAt: 1, availableAt: 0 }), id: 'qa-pending', dedupeKey: 'qa-pending', ticketId: ticket.id, nodeId: 'qa', kind: 'dispatch', state: 'pending', reason: 'r' })
    })
    await service.syncWorkObligations({ now: clock.t })
    expect((await service.read()).state.obligations!.find((o) => o.id === 'qa-pending')).toMatchObject({ state: 'waiting_user', manualOnly: true })
  })

  it('AC-2-3 派发 req-review / dev 节点不自动占端口；requiresEnv 节点才自动申请普通环境', async () => {
    const rt = new FakeRuntime(clock)
    service.setEnvRuntime(rt)
    service.setPaths({ root })
    await service.setProjectEnvTemplate(projectId, { portPool: { from: 8700, count: 4 }, services: [{ name: 'web', start: 'run web --port ${PORT}', health: 'http://127.0.0.1:${PORT}/health' }] })
    const a = await ticketAt('不占端口', 'req-review')
    await service.dispatch({ ticketId: a.id, nodeId: 'req-review', orchestratorSessionId: 'main-1', actor: 'host' })
    expect(rt.spawns).toHaveLength(0)
    expect((await service.read()).state.tickets.find((t) => t.id === a.id)?.env).toBeUndefined()
    const status = await service.envStatus({ projectId })
    expect(status.pool.used).toHaveLength(0)
    // requiresEnv 节点：自动申请。
    const b = await ticketAt('requiresEnv', 'dev-backend')
    await store.update((state) => {
      for (const t of state.tickets) for (const s of t.workflowSteps) if (s.id === 'dev-backend') s.requiresEnv = true
      const current = state.tickets.find((t) => t.id === b.id)!
      current.worktree = { path: join(root, 'wt-b'), branch: 'alflow/t', base: 'main' }
    })
    await service.dispatch({ ticketId: b.id, nodeId: 'dev-backend', orchestratorSessionId: 'main-1', actor: 'host' })
    // 环境申请是 dispatch 里的 fire-and-forget（void acquireEnv）：全量并行、机器负载高时 30ms 固定等待不够用，
    // 改成轮询到确实申请（spawn 发生、租约 active）为止。
    await vi.waitFor(() => expect(rt.spawns).toHaveLength(1), { timeout: 5_000, interval: 10 })
    await vi.waitFor(async () => {
      const lease = (await service.read()).state.tickets.find((t) => t.id === b.id)?.env
      expect(lease?.status, JSON.stringify(lease?.error ?? lease?.steps)).toBe('active')
    }, { timeout: 5_000, interval: 10 })
    const leaseB = (await service.read()).state.tickets.find((t) => t.id === b.id)?.env
    expect(leaseB?.status, JSON.stringify(leaseB?.error ?? leaseB?.steps)).toBe('active')
    // 派发 prompt 只在确实申请时提示「正在分配」。
    const c = await service.dispatch({ ticketId: a.id, nodeId: 'req-review', orchestratorSessionId: 'main-1', actor: 'host', force: true })
    expect(c.launch.prompt).not.toContain('正在按项目模板自动分配')
  })

  it('AC-2-4 绑定 QA 会话 evidence=alternative → 轮次 settled、verdict=pass、functionalTest.evidenceKind=alternative 且 commit=HEAD；不带 evidence → preview_not_current 含两个短 SHA', async () => {
    const repo = join(root, 'repo')
    await initGitRepository(repo, { branch: 'main' })
    await store.update((state) => {
      const project = state.projects.find((p) => p.id === projectId)!
      project.repoPath = repo
    })
    const ticket = await ticketAt('替代证据', 'qa', (current) => {
      // 独立 QA 节点：只能由绑定的 QA 会话回写。
      for (const s of current.workflowSteps) if (s.id === 'qa') s.independent = true
      current.worktree = { path: repo, branch: 'main', base: 'main' }
      current.env = { status: 'active', requestedAt: 1, preview: { runId: 'run-old', branch: 'main', commit: '0000000000000000000000000000000000000000', startedAt: 1, readyAt: 2 } }
      current.nodeSessions = { qa: { agentName: 't-1-qa-1', sessionId: 'qa-session', startedAt: clock.t, round: 1, state: 'running' } }
    })
    const head = await git(repo, ['rev-parse', 'HEAD'])
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    // 不带 evidence：拒绝，错误里同时有 previewCommit 与 headCommit 短 SHA。
    const rejected = await tools.registered.get('alflow_record_node_result')!.execute(
      { ticketId: ticket.id, nodeId: 'qa', status: 'completed', verdict: 'pass', summary: '229/229 通过' },
      exec('qa-session'),
    )
    expect(rejected.ok).toBe(false)
    expect(rejected.error.code).toBe('preview_not_current')
    expect(rejected.error.message).toContain('previewCommit=000000000000')
    expect(rejected.error.message).toContain(`headCommit=${head.slice(0, 12)}`)
    // main 不能替 QA 声明替代证据。
    const byMain = await tools.registered.get('alflow_record_result')!.execute(
      { ticketId: ticket.id, nodeId: 'qa', status: 'completed', verdict: 'pass', summary: 'x', evidence: { kind: 'alternative', reason: '预览起不来', detail: '本机 dist 229/229' } },
      exec('main-1'),
    )
    expect(byMain.ok).toBe(false)
    // 绑定 QA 会话 + 替代证据：放行并落 functionalTest。
    const accepted = await tools.registered.get('alflow_record_node_result')!.execute(
      { ticketId: ticket.id, nodeId: 'qa', status: 'completed', verdict: 'pass', summary: '229/229 通过', evidence: { kind: 'alternative', reason: '项目模板只起 site/，分支无该目录', detail: '本机 dist/serve-out 上 229/229' } },
      exec('qa-session'),
    )
    expect(accepted.ok).toBe(true)
    expect(accepted.resultSource).toBe('node')
    const after = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(after.nodeSessions?.qa).toMatchObject({ state: 'settled', verdict: 'pass', resultSource: 'node' })
    expect(after.functionalTest).toMatchObject({ runId: 'alternative', commit: head, verdict: 'pass', evidenceKind: 'alternative', actor: 'qa-agent' })
    // 替代证据必须写 reason / detail。
    const bare = await tools.registered.get('alflow_record_node_result')!.execute(
      { ticketId: ticket.id, nodeId: 'qa', status: 'completed', verdict: 'pass', summary: 'x', evidence: { kind: 'alternative' } },
      exec('qa-session'),
    )
    expect(bare.ok).toBe(false)
    expect(bare.error.code).toBe('alternative_evidence_requires_detail')
  })

  it('AC-2-5 非 stepRequiresEnv 节点触发环境失败后 waitReason 不为 waiting_env；lease.error 与 env_failed 事件存在', async () => {
    const rt = new FakeRuntime(clock)
    service.setEnvRuntime(rt)
    service.setPaths({ root })
    await service.setProjectEnvTemplate(projectId, { portPool: { from: 8700, count: 4 }, services: [{ name: 'web', start: 'run web --port ${PORT}', health: 'http://127.0.0.1:${PORT}/health' }] })
    const ticket = await ticketAt('环境失败不设 waiting_env', 'dev-backend', (current) => {
      current.worktree = { path: join(root, 'wt'), branch: 'alflow/t', base: 'main' }
    })
    rt.healthOk = false
    const r = await service.acquireEnv(ticket.id, { actor: 'host' })
    expect(r.lease.status).toBe('failed')
    expect(r.lease.error).toBeTruthy()
    const state = (await service.read()).state
    const current = state.tickets.find((t) => t.id === ticket.id)!
    expect(current.waitReason).not.toBe('waiting_env')
    expect(current.env?.error).toBeTruthy()
    expect(state.inbox!.some((e) => e.ticketId === ticket.id && e.type === 'env_failed')).toBe(true)
    expect(state.activities.some((a) => a.ticketId === ticket.id && a.type === 'env' && a.text.includes('开通失败'))).toBe(true)
  })

  it('AC-2-6（#9 D6）requiresEnv 节点 + env.status=failed（没有 waiting_env）→ 不自动派发、历史 pending 工作项冻结；dispatch 的验收预览构建失败时不再写「已自动准备当前分支 HEAD 的独立验收环境」', async () => {
    const ticket = await ticketAt('环境失败闸门', 'dev-backend', (current) => {
      for (const s of current.workflowSteps) if (s.id === 'dev-backend') s.requiresEnv = true
      current.env = { status: 'failed', requestedAt: 1, error: 'site/ 不存在，60s 健康检查失败' }
    })
    await service.syncWorkObligations({ now: clock.t })
    expect((await service.read()).state.obligations!.filter((o) => o.ticketId === ticket.id && o.kind === 'dispatch')).toHaveLength(0)
    // 历史活跃项同样冻结为 waiting_user（等修复后由 syncWorkObligations 复用同 dedupeKey 重新排队）。
    await store.update((state) => {
      state.obligations!.push({
        engineVersion: 5,
        id: 'dev-pending',
        dedupeKey: 'dev-pending',
        ticketId: ticket.id,
        projectId,
        nodeId: 'dev-backend',
        kind: 'dispatch',
        state: 'pending',
        reason: 'r',
        attempts: 0,
        createdAt: 1,
        updatedAt: 1,
        availableAt: 0,
      } as never)
    })
    await service.syncWorkObligations({ now: clock.t })
    expect((await service.read()).state.obligations!.find((o) => o.id === 'dev-pending')).toMatchObject({ state: 'waiting_user', manualOnly: true })

    // dispatch 文案：预览构建失败（deployPreview 返回 run.status='failed'，不抛错）时不写「已自动准备…独立验收环境」。
    const repo = join(root, 'repo')
    await initGitRepository(repo, { branch: 'main' })
    service.setEnvRuntime(new FakeRuntime(clock))
    service.setPaths({ root })
    // #42 A2：无服务 / 库 / 设备 / 线上的有效模板会被当成「声明无验收预览」不再部署预览；
    // 本用例要验证的是「部署失败文案」，所以模板必须真有服务。
    await service.setProjectEnvTemplate(projectId, {
      portPool: { from: 8700, count: 2 },
      services: [{ name: 'web', start: 'serve --port ${PORT}', health: 'http://127.0.0.1:${PORT}/health' }],
    })
    await store.update((state) => {
      const project = state.projects.find((p) => p.id === projectId)!
      project.repoPath = repo
      project.delivery = { build: { command: 'exit 1' } } as never
    })
    const qa = await ticketAt('预览失败文案', 'qa', (current) => {
      current.worktree = { path: repo, branch: 'main', base: 'main' }
    })
    const dispatched = await service.dispatch({ ticketId: qa.id, nodeId: 'qa', orchestratorSessionId: 'main-1', actor: 'host' })
    expect(dispatched.launch.prompt).not.toContain('已自动准备当前分支 HEAD 的独立验收环境')
    expect(dispatched.launch.prompt).toContain('验收预览未就绪')
    const after = (await service.read()).state.tickets.find((t) => t.id === qa.id)!
    expect(after.previewRuns?.at(-1)?.status).toBe('failed')
  })
})

// ───────────────────────── P0-3 宿主代提交 ─────────────────────────

describe('P0-3 alflow_commit_worktree：节点子代理在所属 worktree 提交', () => {
  async function repoProject() {
    const repo = join(root, 'repo')
    const base = await initGitRepository(repo, { branch: 'main' })
    await store.update((state) => {
      state.projects.find((p) => p.id === projectId)!.repoPath = repo
    })
    return { repo, base }
  }

  it('AC-3-1 在 NODE_AGENT_TOOLS 中；有改动的 worktree 上返回完整 40 位 SHA、分支、文件数，git log -1 一致', async () => {
    expect(NODE_AGENT_TOOLS).toContain('alflow_commit_worktree')
    expect(ALFLOW_TOOLS).toContain('alflow_commit_worktree')
    const { repo } = await repoProject()
    const ticket = await ticketAt('代提交', 'dev-backend', (current) => {
      current.worktree = { path: repo, branch: 'main', base: 'main' }
      current.nodeSessions = { 'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: 'dev-session', startedAt: clock.t, round: 1, state: 'running' } }
    })
    await writeFile(join(repo, 'src.ts'), 'export const a = 1\n')
    await writeFile(join(repo, 'README.md'), 'changed\n')
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    const r = await tools.registered.get('alflow_commit_worktree')!.execute({ ticketId: ticket.id, message: 'feat(core): add a' }, exec('dev-session'))
    expect(r.ok).toBe(true)
    expect(r.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(r.branch).toBe('main')
    expect(r.files).toBe(2)
    expect(r.pushed).toBe(false)
    expect(await git(repo, ['log', '-1', '--format=%H'])).toBe(r.commit)
    expect(await git(repo, ['log', '-1', '--format=%s'])).toBe('feat(core): add a')
    // 只提交指定路径。
    await writeFile(join(repo, 'a.txt'), 'a\n')
    await writeFile(join(repo, 'b.txt'), 'b\n')
    const partial = await tools.registered.get('alflow_commit_worktree')!.execute({ ticketId: ticket.id, message: 'fix: only a', paths: ['a.txt'] }, exec('dev-session'))
    expect(partial.ok).toBe(true)
    expect(partial.files).toBe(1)
    expect(await git(repo, ['status', '--porcelain'])).toContain('?? b.txt')
  })

  it('AC-3-2 无改动 / MERGE_HEAD / 路径越界 / 暂存区含 .env 未显式列入 → ok:false 且不产生提交', async () => {
    const { repo } = await repoProject()
    const ticket = await ticketAt('拒绝提交', 'dev-backend', (current) => {
      current.worktree = { path: repo, branch: 'main', base: 'main' }
    })
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    const headBefore = await git(repo, ['rev-parse', 'HEAD'])
    const tool = tools.registered.get('alflow_commit_worktree')!
    // 无改动
    expect((await tool.execute({ ticketId: ticket.id, message: 'x' }, exec('main-1'))).error.code).toBe('nothing_to_commit')
    // 路径越界（../ 与绝对路径指向 worktree 外）
    await writeFile(join(repo, 'ok.txt'), 'ok\n')
    expect((await tool.execute({ ticketId: ticket.id, message: 'x', paths: ['../outside.txt'] }, exec('main-1'))).error.code).toBe('path_outside_worktree')
    expect((await tool.execute({ ticketId: ticket.id, message: 'x', paths: [join(root, 'outside-absolute.txt')] }, exec('main-1'))).error.code).toBe('path_outside_worktree')
    expect(normalizeWorktreePaths(repo, ['src/a.ts', './b/../c.ts', join(repo, 'abs/in/repo.ts')])).toEqual(['src/a.ts', 'c.ts', 'abs/in/repo.ts'])
    // .env 在改动里且未显式列入
    await writeFile(join(repo, '.env'), 'SECRET=1\n')
    await git(repo, ['add', '.env'])
    const secret = await tool.execute({ ticketId: ticket.id, message: 'x' }, exec('main-1'))
    expect(secret.ok).toBe(false)
    expect(secret.error.code).toBe('secret_file_requires_explicit_path')
    expect(secret.error.message).toContain('.env')
    expect(isSecretPath('deploy/prod.pem')).toBe(true)
    expect(isSecretPath('keys/id_rsa_pub')).toBe(true)
    expect(isSecretPath('src/env.ts')).toBe(false)
    // #9 S-2：direnv 的 .envrc（含 .envrc.local 等变体）同样能明文带出密钥，必须按密钥文件处理。
    expect(isSecretPath('.envrc')).toBe(true)
    expect(isSecretPath('deploy/.envrc')).toBe(true)
    expect(isSecretPath('deploy/.envrc.local')).toBe(true)
    expect(isSecretPath('src/envrc.ts')).toBe(false)
    await writeFile(join(repo, '.envrc'), 'export TOKEN=1\n')
    const envrc = await tool.execute({ ticketId: ticket.id, message: 'x' }, exec('main-1'))
    expect(envrc.ok).toBe(false)
    expect(envrc.error.code).toBe('secret_file_requires_explicit_path')
    expect(envrc.error.message).toContain('.envrc')
    await rm(join(repo, '.envrc'))
    // MERGE_HEAD 存在
    await git(repo, ['reset', '-q'])
    await writeFile(join(repo, '.git', 'MERGE_HEAD'), `${headBefore}\n`)
    const merging = await tool.execute({ ticketId: ticket.id, message: 'x' }, exec('main-1'))
    expect(merging.ok).toBe(false)
    expect(merging.error.code).toBe('operation_in_progress')
    await rm(join(repo, '.git', 'MERGE_HEAD'))
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(headBefore)
    // parseStatusZ：重命名取新路径并跳过原路径字段。
    expect(parseStatusZ('R  new.txt\0old.txt\0?? added.txt\0')).toEqual([
      { status: 'R', path: 'new.txt' },
      { status: '?', path: 'added.txt' },
    ])
  })

  it('AC-3-2b 显式 paths 时暂存区里残留的密钥不会被顺带提交（git commit 提交整个暂存区）；目录 paths 展开出密钥同样拒绝；显式列入后才允许', async () => {
    const { repo } = await repoProject()
    const ticket = await ticketAt('paths 密钥复查', 'dev-backend', (current) => {
      current.worktree = { path: repo, branch: 'main', base: 'main' }
    })
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    const tool = tools.registered.get('alflow_commit_worktree')!
    const headBefore = await git(repo, ['rev-parse', 'HEAD'])
    // 子代理之前把 .env.production 加进了暂存区，现在只想提交 ok.txt。
    await writeFile(join(repo, 'ok.txt'), 'ok\n')
    await git(repo, ['add', 'ok.txt'])
    await writeFile(join(repo, '.env.production'), 'SECRET=1\n')
    await git(repo, ['add', '.env.production'])
    const leaked = await tool.execute({ ticketId: ticket.id, message: 'feat: ok only', paths: ['ok.txt'] }, exec('main-1'))
    expect(leaked.ok).toBe(false)
    expect(leaked.error.code).toBe('secret_file_requires_explicit_path')
    expect(leaked.error.message).toContain('.env.production')
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(headBefore)
    // 逐个显式列入后才允许（提交的是整个暂存区，两个文件都进）。
    const ok = await tool.execute({ ticketId: ticket.id, message: 'feat: ok + env', paths: ['ok.txt', '.env.production'] }, exec('main-1'))
    expect(ok.ok, JSON.stringify(ok)).toBe(true)
    expect(ok.files).toBe(2)
    // 目录 paths 展开后含密钥：加完 paths 复查暂存区，拒绝且不产生提交。
    await mkdir(join(repo, 'config'), { recursive: true })
    await writeFile(join(repo, 'config', 'app.yaml'), 'app: 1\n')
    await writeFile(join(repo, 'config', 'prod.pem'), '-----BEGIN-----\n')
    const dir = await tool.execute({ ticketId: ticket.id, message: 'feat: config dir', paths: ['config'] }, exec('main-1'))
    expect(dir.ok).toBe(false)
    expect(dir.error.code).toBe('secret_file_requires_explicit_path')
    expect(dir.error.message).toContain('prod.pem')
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(ok.commit)
  })

  it('AC-3-2c（审查 R2-5）密钥文件的纯删除不算泄露：显式 paths 未列出 .env 的删除也一并提交；密钥的新增仍需显式列入；已暂存的删除再列入 paths 不报 pathspec 错误', async () => {
    const { repo } = await repoProject()
    // 历史上误提交过 .env：这次要把它从仓库里删掉。
    await writeFile(join(repo, '.env'), 'SECRET=1\n')
    await git(repo, ['add', '.env'])
    await git(repo, ['commit', '-qm', 'chore: env leaked'])
    const ticket = await ticketAt('paths 密钥删除', 'dev-backend', (current) => {
      current.worktree = { path: repo, branch: 'main', base: 'main' }
    })
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    const tool = tools.registered.get('alflow_commit_worktree')!
    const headBefore = await git(repo, ['rev-parse', 'HEAD'])
    // git rm 已暂存删除 + ok.txt；paths 只列 ok.txt → 删除不带任何内容，不算泄露，一并提交。
    await git(repo, ['rm', '-q', '.env'])
    await writeFile(join(repo, 'ok.txt'), 'ok\n')
    await git(repo, ['add', 'ok.txt'])
    expect(parseNameStatusZ(await git(repo, ['diff', '--cached', '--name-status', '-z']))).toEqual([
      { status: 'D', path: '.env' },
      { status: 'A', path: 'ok.txt' },
    ])
    const removed = await tool.execute({ ticketId: ticket.id, message: 'chore: ok + drop env', paths: ['ok.txt'] }, exec('main-1'))
    expect(removed.ok, JSON.stringify(removed)).toBe(true)
    expect(removed.files).toBe(2)
    expect(await git(repo, ['ls-files', '--', '.env'])).toBe('')
    expect(await git(repo, ['show', '--stat', '--format=', 'HEAD'])).toContain('.env')
    // 密钥的新增 / 修改仍要显式列入（既有行为不回归）。
    await writeFile(join(repo, '.env.production'), 'SECRET=2\n')
    await git(repo, ['add', '.env.production'])
    await writeFile(join(repo, 'ok2.txt'), 'ok2\n')
    await git(repo, ['add', 'ok2.txt'])
    const leaked = await tool.execute({ ticketId: ticket.id, message: 'chore: ok2', paths: ['ok2.txt'] }, exec('main-1'))
    expect(leaked.ok).toBe(false)
    expect(leaked.error.code).toBe('secret_file_requires_explicit_path')
    expect(leaked.error.message).toContain('.env.production')
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(removed.commit)
    // 重命名到密钥路径：新路径是密钥，同样按密钥处理（parseNameStatusZ 取新路径）。
    expect(parseNameStatusZ('R100\0.env\0creds.pem\0D\0x\0')).toEqual([{ status: 'R100', path: 'creds.pem' }, { status: 'D', path: 'x' }])
    // 已暂存的删除再显式列入 paths：跳过 git add，不报 pathspec 不匹配。
    await git(repo, ['restore', '--staged', '.env.production'])
    await rm(join(repo, '.env.production'))
    await git(repo, ['rm', '-q', 'ok.txt'])
    const listed = await tool.execute({ ticketId: ticket.id, message: 'chore: drop ok, add ok2', paths: ['ok.txt', 'ok2.txt'] }, exec('main-1'))
    expect(listed.ok, JSON.stringify(listed)).toBe(true)
    expect(listed.files).toBe(2)
    expect(await git(repo, ['ls-files', '--', 'ok.txt', 'ok2.txt'])).toBe('ok2.txt')
    expect(await git(repo, ['rev-parse', 'HEAD'])).not.toBe(headBefore)
  })

  it('AC-3-2d（#9 D1）默认模式不把嵌套 Git 仓库按 gitlink（160000）提交：拒绝并移出暂存区、不产生提交；显式 paths 仍按调用方意图放行', async () => {
    const { repo } = await repoProject()
    const ticket = await ticketAt('嵌套仓库', 'dev-backend', (current) => {
      current.worktree = { path: repo, branch: 'main', base: 'main' }
    })
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    const tool = tools.registered.get('alflow_commit_worktree')!
    const headBefore = await git(repo, ['rev-parse', 'HEAD'])
    // 主 worktree 里出现一个未忽略的嵌套 Git 仓库（子仓库 worktree 落在主 worktree 内、没写 exclude 的形状）。
    await initGitRepository(join(repo, 'nested-repo'), { branch: 'main' })
    await writeFile(join(repo, 'ok.txt'), 'ok\n')
    const rejected = await tool.execute({ ticketId: ticket.id, message: 'feat: with nested repo' }, exec('main-1'))
    expect(rejected.ok).toBe(false)
    expect(rejected.error.code).toBe('nested_repo_gitlink')
    expect(rejected.error.message).toContain('nested-repo')
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(headBefore)
    // 已从暂存区移出：索引里没有 gitlink，工作区文件原样。
    expect(await git(repo, ['ls-files', '--stage'])).not.toContain('160000')
    expect(await readFile(join(repo, 'ok.txt'), 'utf8')).toBe('ok\n')
    // 显式 paths：按调用方意图放行（只提交 ok.txt，提交里没有 gitlink）。
    const explicit = await tool.execute({ ticketId: ticket.id, message: 'feat: ok only', paths: ['ok.txt'] }, exec('main-1'))
    expect(explicit.ok, JSON.stringify(explicit)).toBe(true)
    expect(await git(repo, ['ls-tree', '-r', 'HEAD'])).not.toContain('160000')
  })

  it('AC-3-2e（#9 F1）默认模式不把「已跟踪文件被换成嵌套 Git 仓库」（typechange T）按 gitlink 提交：拒绝并移出暂存区、不产生提交；已跟踪子模块的修改仍放行', async () => {
    const { repo } = await repoProject()
    const ticket = await ticketAt('typechange', 'dev-backend', (current) => {
      current.worktree = { path: repo, branch: 'main', base: 'main' }
    })
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    const tool = tools.registered.get('alflow_commit_worktree')!
    // 先提交一个普通文件，再把它整个换成嵌套 Git 仓库 → git add -A 得到 status=T、dstMode=160000。
    await writeFile(join(repo, 'sub'), 'plain file\n')
    await git(repo, ['add', 'sub'])
    await git(repo, ['commit', '-q', '-m', 'add sub file'])
    const headBefore = await git(repo, ['rev-parse', 'HEAD'])
    await rm(join(repo, 'sub'))
    await initGitRepository(join(repo, 'sub'), { branch: 'main' })
    await writeFile(join(repo, 'ok.txt'), 'ok\n')
    await git(repo, ['add', '-A'])
    // 形状确认：暂存区里是 typechange 到 160000（守卫必须拦这种，而不只是 A）。
    expect(await git(repo, ['diff', '--cached', '--raw'])).toMatch(/:100644 160000 [0-9a-f]+ [0-9a-f]+ T\tsub/)
    const rejected = await tool.execute({ ticketId: ticket.id, message: 'feat: typechange to nested repo' }, exec('main-1'))
    expect(rejected.ok).toBe(false)
    expect(rejected.error.code).toBe('nested_repo_gitlink')
    expect(rejected.error.message).toContain('sub')
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(headBefore)
    expect(await git(repo, ['ls-files', '--stage'])).not.toContain('160000')
    // 显式 paths：按调用方意图放行（只提交 ok.txt，提交里没有 gitlink）。
    const explicit = await tool.execute({ ticketId: ticket.id, message: 'feat: ok only', paths: ['ok.txt'] }, exec('main-1'))
    expect(explicit.ok, JSON.stringify(explicit)).toBe(true)
    expect(await git(repo, ['ls-tree', '-r', 'HEAD'])).not.toContain('160000')
    // 已跟踪子模块的修改（status=M）仍放行，不回归：显式 paths 把 gitlink 提交一次后，默认模式允许改它的指针。
    const added = await tool.execute({ ticketId: ticket.id, message: 'chore: add submodule explicitly', paths: ['sub'] }, exec('main-1'))
    expect(added.ok, JSON.stringify(added)).toBe(true)
    expect(await git(repo, ['ls-tree', 'HEAD', 'sub'])).toContain('160000')
    await writeFile(join(repo, 'sub', 'x.txt'), 'x\n')
    await git(join(repo, 'sub'), ['add', 'x.txt'])
    await git(join(repo, 'sub'), ['commit', '-q', '-m', 'x'])
    const bumped = await tool.execute({ ticketId: ticket.id, message: 'chore: bump submodule' }, exec('main-1'))
    expect(bumped.ok, JSON.stringify(bumped)).toBe(true)
    expect(await git(repo, ['ls-tree', 'HEAD', 'sub'])).toContain('160000')
  })

  it('AC-3-3 调用后活动流新增 type=commit（短 SHA、actor=代理名）；副作用记录 committed；同会话随后可继续 commit / push 不被 hold', async () => {
    const { repo } = await repoProject()
    const ticket = await ticketAt('留痕', 'dev-backend', (current) => {
      current.worktree = { path: repo, branch: 'main', base: 'main' }
      current.nodeSessions = { 'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: 'dev-session', startedAt: clock.t, round: 1, state: 'running' } }
    })
    await writeFile(join(repo, 'src.ts'), 'export const a = 1\n')
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    const tool = tools.registered.get('alflow_commit_worktree')!
    const runtimeStore = new RuntimeStore(await mkdtemp(join(tmpdir(), 'alflow-effects-')))
    const watcher = createToolEffectWatcher({ store: runtimeStore, probe: { inspectGit: async () => undefined }, now: () => clock.t })
    const r = await watcher.wrap(
      { name: 'alflow_commit_worktree', callId: 'call-1', arguments: { ticketId: ticket.id, message: 'feat: a' }, agent: { id: 'dev-session' } },
      () => tool.execute({ ticketId: ticket.id, message: 'feat: a' }, exec('dev-session')),
    )
    expect((r as { ok: boolean }).ok).toBe(true)
    const effect = Object.values((await runtimeStore.read()).effects)[0]!
    expect(effect.state).toBe('committed')
    expect(effect.intent).toMatchObject({ kind: 'commit', target: `${ticket.id}:primary` })
    const activity = (await service.read()).state.activities.find((a) => a.ticketId === ticket.id && a.type === 'commit')!
    expect(activity).toBeTruthy()
    expect(activity.actor).toBe('t-1-dev-backend-1')
    expect(activity.text).toContain((r as { commit: string }).commit.slice(0, 12))
    // 同会话再次提交不被 hold。
    await writeFile(join(repo, 'b.ts'), 'b\n')
    const second = await watcher.wrap(
      { name: 'alflow_commit_worktree', callId: 'call-2', arguments: { ticketId: ticket.id, message: 'feat: b' }, agent: { id: 'dev-session' } },
      () => tool.execute({ ticketId: ticket.id, message: 'feat: b' }, exec('dev-session')),
    )
    expect((second as { ok: boolean }).ok).toBe(true)
    // 宿主层直接调用也返回完整 SHA。
    const direct = await commitWorktree({ worktreePath: repo, message: 'feat: c' }).catch((e) => e)
    expect(direct.code).toBe('nothing_to_commit')
  })

  it('AC-3-4 dev-backend 子代理绑定成功后 record_node_result(completed) → resultSource=node、轮次 settled，无需 main', async () => {
    const ticket = await ticketAt('自结算', 'dev-backend', (current) => {
      current.nodeSessions = { 'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: 'dev-session', startedAt: clock.t, round: 1, state: 'running' } }
    })
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']), undefined, { hostRunsWorkQueue: true })
    const r = await tools.registered.get('alflow_record_node_result')!.execute(
      { ticketId: ticket.id, nodeId: 'dev-backend', status: 'completed', summary: '接口与文档已完成，npm run verify 全绿' },
      exec('dev-session'),
    )
    expect(r.ok).toBe(true)
    expect(r.resultSource).toBe('node')
    const after = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(after.nodeSessions?.['dev-backend']).toMatchObject({ state: 'settled', resultSource: 'node', resultStatus: 'completed' })
  })
})

describe('#41 B2 非当前节点派发（工具层）', () => {

  it('#41 AC-B2-1 工具层：票不在该节点时 alflow_dispatch 返回 node_not_current，而不是 queued；force 同样', async () => {
    const ticket = await ticketAt('#41 非当前节点派发', 'user-acceptance')
    const before = (await service.read()).state.obligations?.length ?? 0
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']), undefined, { hostRunsWorkQueue: true })
    const dispatch = tools.registered.get('alflow_dispatch')!
    for (const force of [false, true]) {
      const result = await dispatch.execute(
        { ticketId: ticket.id, nodeId: 'dev-backend', extraBrief: '补一段', force },
        exec(),
      )
      const text = JSON.stringify(result)
      expect(text).toContain('node_not_current')
      expect(text).toContain('user-acceptance')
      expect(text).toContain('alflow_move_ticket')
      expect(text).not.toContain('"queued":true')
    }
    expect((await service.read()).state.obligations).toHaveLength(before)
  })
})
