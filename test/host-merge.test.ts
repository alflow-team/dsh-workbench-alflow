// #54：代码合并节点——merge / push 由宿主执行，子代理只做 merge_check + 验证 + verdict。
// 真实临时 git 仓库 + bare origin，覆盖 AC-M1（main 手工路径不受影响）/ AC-M3～M6 / AC-M9～M12。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { createWorkObligationWorker } from '../src/host/work-obligation-worker'
import { allowMergeNodeSession, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { WorkflowDef } from '../src/domain/types'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

type AnyTool = { name: string; execute(args: any, exec: any): Promise<any> }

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
  templateId: 't-host-merge',
  name: 'host merge',
  version: '1',
  steps: [
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'merge', title: '代码合并', assigneeRole: 'developer', opens_pr: true },
    { id: 'pending-release', title: '待发版' },
    { id: 'code-review', title: '代码审查', assigneeRole: 'code_reviewer' },
  ],
  edges: [
    { from: 'dev', to: 'merge' },
    { from: 'merge', to: 'pending-release' },
    { from: 'merge', to: 'code-review', kind: 'reject', label: '打回' },
  ],
}

/** software-dev.json 拓扑（merge → staging-deploy）：合并节点的下一节点是部署型（P1-1）。 */
const deployFlow: WorkflowDef = {
  templateId: 't-host-merge-deploy',
  name: 'host merge deploy',
  version: '1',
  steps: [
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'merge', title: '代码合并', assigneeRole: 'developer', opens_pr: true },
    { id: 'staging-deploy', title: '预发布部署', assigneeRole: 'ops', evidence: 'deploy', deploymentScope: 'staging' },
  ],
  edges: [
    { from: 'dev', to: 'merge' },
    { from: 'merge', to: 'staging-deploy' },
  ],
}

const CHILD_SESSION = 'child-merge-session'
const MAIN_SESSION = 'session-main'

let tmp: string
let repo: string
let origin: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string

const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })

const ticketOf = async (ticketId: string) => (await service.read()).state.tickets.find((item) => item.id === ticketId)!
const activitiesOf = async (ticketId: string) => (await service.read()).state.activities.filter((item) => item.ticketId === ticketId)
const inboxOf = async (ticketId: string) => ((await service.read()).state.inbox ?? []).filter((item) => item.ticketId === ticketId)
const obligationsOf = async (ticketId: string) => ((await service.read()).state.obligations ?? []).filter((item) => item.ticketId === ticketId)

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-host-merge-'))
  repo = join(tmp, 'repo')
  origin = join(tmp, 'origin.git')
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 't@t'])
  await git(repo, ['config', 'user.name', 't'])
  await writeFile(join(repo, 'f.txt'), 'base\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'init'])
  await git(tmp, ['init', '-q', '--bare', '-b', 'main', origin])
  await git(repo, ['remote', 'add', 'origin', origin])
  await git(repo, ['push', '-q', '-u', 'origin', 'main'])

  store = createStore(join(tmp, 'data'))
  service = new WorkbenchService(store)
  await service.importWorkflow(flow)
  projectId = (await service.createProject({ name: 'P', repoPath: repo, baseBranch: 'main', defaultWorkflowId: 't-host-merge' })).id
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

/** 建一张停在合并节点、worktree 有一个提交的票。 */
const createMergeTicket = async (title: string) => {
  const ticket = await service.createTicket({ projectId, title, creatorSessionId: MAIN_SESSION })
  const prepared = await service.prepareWorktree(ticket.id, join(tmp, 'worktrees'))
  const worktreePath = prepared.ticket.worktree!.path
  const branch = prepared.ticket.worktree!.branch
  await writeFile(join(worktreePath, 'f.txt'), 'base\nfeature\n')
  await git(worktreePath, ['add', '.'])
  await git(worktreePath, ['commit', '-q', '-m', 'feat: f'])
  await service.moveTicket({ ticketId: ticket.id, to: 'merge', actor: 'main' })
  await store.update((state) => {
    state.obligations = []
  })
  return { ticketId: ticket.id, worktreePath, branch }
}

/** 派发合并节点、绑定子会话并由子会话自己回写 verdict。 */
const settleMergeRound = async (ticketId: string, verdict: 'pass' | 'fail') => {
  await service.dispatch({ ticketId, nodeId: 'merge', actor: 'main' })
  await service.bindNodeChild(ticketId, 'merge', CHILD_SESSION)
  return service.recordResult(
    {
      ticketId,
      nodeId: 'merge',
      status: 'completed',
      verdict,
      summary: `alflow_merge_check ok=true；在 worktree HEAD 重跑验证通过（${verdict}）`,
    },
    { source: 'node', actorSessionId: CHILD_SESSION },
  )
}

const makeWorker = (overrides: Record<string, unknown> = {}) => createWorkObligationWorker({
  service,
  getAgents: () => undefined,
  getSessionController: () => undefined,
  getSubagents: () => undefined,
  bootAfterMs: null,
  intervalMs: null,
  log: () => undefined,
  warn: () => undefined,
  ...overrides,
})

describe('#54 代码合并节点：宿主执行合并', () => {
  it('AC-M3 正常链路：子代理回写 pass 后宿主合并 + push + mergedRev + 迁 pending-release，审计单轨（AC-M8）', async () => {
    const { ticketId } = await createMergeTicket('宿主合并正常链路')
    await settleMergeRound(ticketId, 'pass')
    const worker = makeWorker()
    await worker.runOnce(1)
    worker.dispose()

    const ticket = await ticketOf(ticketId)
    expect(ticket.status).toBe('pending-release')
    expect(ticket.mergedRev).toBeTruthy()
    expect(ticket.mergedAt).toBeTruthy()
    // 主干恰一个 --no-ff 合并提交，origin/main 已推送，备份 ref 存在。
    expect(await git(repo, ['rev-list', '--merges', '--count', 'main'])).toBe('1')
    expect(await git(origin, ['rev-parse', 'main'])).toBe(await git(repo, ['rev-parse', 'main']))
    expect(await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/alflow/pre-merge/'])).toContain('refs/alflow/pre-merge/t-')

    // AC-M8：主仓库恰一条 merge 活动（actor=host，nodeId=merge，round=1），文案以「宿主合并（依据第 1 轮 verdict=pass）」开头。
    const activities = await activitiesOf(ticketId)
    const merges = activities.filter((item) => item.type === 'merge')
    expect(merges).toHaveLength(1)
    expect(merges[0]).toMatchObject({ actor: 'host', nodeId: 'merge', round: 1 })
    expect(merges[0]!.text.startsWith('宿主合并（依据第 1 轮 verdict=pass）：')).toBe(true)
    expect(activities.some((item) => item.type === 'result' && item.round === 1)).toBe(true)
    expect(ticket.nodeSessions?.merge?.resultSource).toBe('node')
    // 成功路径不写收件箱。
    expect(await inboxOf(ticketId)).toHaveLength(0)
  })

  it('AC-M4 严格 ok：子代理 check 后主干前进 → 宿主不合并、不 push，error 活动 + decision 收件箱 + waiting_human，下一周期不重试', async () => {
    const { ticketId } = await createMergeTicket('主干漂移不合并')
    // 子代理 check 之后主干前进一个提交（分支落后 → merge_check 出 warning，不再严格 ok）。
    await writeFile(join(repo, 'main.txt'), 'main moves\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-q', '-m', 'main: move'])
    const mainBefore = await git(repo, ['rev-parse', 'main'])
    const originBefore = await git(origin, ['rev-parse', 'main'])

    await settleMergeRound(ticketId, 'pass')
    const worker = makeWorker()
    await worker.runOnce(1)

    const ticket = await ticketOf(ticketId)
    expect(ticket.status).toBe('merge')
    expect(ticket.mergedRev).toBeFalsy()
    expect(ticket.waitReason).toBe('waiting_human')
    expect(await git(repo, ['rev-parse', 'main'])).toBe(mainBefore)
    expect(await git(origin, ['rev-parse', 'main'])).toBe(originBefore)
    const activities = await activitiesOf(ticketId)
    expect(activities.some((item) => item.type === 'error' && item.actor === 'host')).toBe(true)
    expect(activities.some((item) => item.type === 'merge')).toBe(false)
    const inbox = await inboxOf(ticketId)
    expect(inbox.some((item) => item.type === 'user_action_required' && item.reason === 'decision_required')).toBe(true)
    // 工作项转等待且 manualOnly：不自动重试。
    const waiting = (await obligationsOf(ticketId)).filter((item) => item.kind === 'advance')
    expect(waiting.every((item) => item.state === 'waiting_user' && item.manualOnly === true)).toBe(true)

    await worker.runOnce(1)
    worker.dispose()
    expect(await git(repo, ['rev-parse', 'main'])).toBe(mainBefore)
    expect((await activitiesOf(ticketId)).some((item) => item.type === 'merge')).toBe(false)
  })

  it('AC-M4 子代理回写 fail：走打回边到 code-review，宿主不尝试合并', async () => {
    const { ticketId } = await createMergeTicket('fail 打回不合并')
    const mainBefore = await git(repo, ['rev-parse', 'main'])
    await settleMergeRound(ticketId, 'fail')
    const worker = makeWorker()
    await worker.runOnce(1)
    worker.dispose()

    const ticket = await ticketOf(ticketId)
    expect(ticket.status).toBe('code-review')
    expect(ticket.mergedRev).toBeFalsy()
    expect(await git(repo, ['rev-parse', 'main'])).toBe(mainBefore)
    expect((await activitiesOf(ticketId)).some((item) => item.type === 'merge')).toBe(false)
  })

  it('AC-M5 预演冲突：宿主不合并、不 push，error 活动 + decision + waiting_human', async () => {
    const { ticketId } = await createMergeTicket('冲突不合并')
    // 主干与分支改同一个文件 → merge_check 预演冲突（warning）→ 宿主不 force。
    await writeFile(join(repo, 'f.txt'), 'base\nmain side\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-q', '-m', 'main: conflict'])
    const mainBefore = await git(repo, ['rev-parse', 'main'])
    const originBefore = await git(origin, ['rev-parse', 'main'])

    await settleMergeRound(ticketId, 'pass')
    const worker = makeWorker()
    await worker.runOnce(1)
    worker.dispose()

    const ticket = await ticketOf(ticketId)
    expect(ticket.status).toBe('merge')
    expect(ticket.mergedRev).toBeFalsy()
    expect(ticket.waitReason).toBe('waiting_human')
    expect(await git(repo, ['rev-parse', 'main'])).toBe(mainBefore)
    expect(await git(origin, ['rev-parse', 'main'])).toBe(originBefore)
    expect((await activitiesOf(ticketId)).some((item) => item.type === 'error' && item.actor === 'host')).toBe(true)
  })

  it('AC-M6 幂等：手工合并后（mergedAt 已存在）worker 只推进不重合，重复周期不产生第二个合并提交', async () => {
    const { ticketId } = await createMergeTicket('手工合并后只推进')
    const manual = await service.merge(ticketId, 'no-ff', {})
    expect(manual.merged).toBe(true)
    const mergeCommits = await git(repo, ['rev-list', '--merges', '--count', 'main'])

    await settleMergeRound(ticketId, 'pass')
    const worker = makeWorker()
    await worker.runOnce(1)
    await worker.runOnce(1)
    worker.dispose()

    const ticket = await ticketOf(ticketId)
    expect(ticket.status).toBe('pending-release')
    expect(await git(repo, ['rev-list', '--merges', '--count', 'main'])).toBe(mergeCommits)
    const merges = (await activitiesOf(ticketId)).filter((item) => item.type === 'merge')
    expect(merges).toHaveLength(1)
    expect(merges[0]!.text.startsWith('手工合并：')).toBe(true)
  })

  it('AC-M9 recordResult：合并节点 pass 不再触发朴素自动流转，仍推入 advance 工作项', async () => {
    const { ticketId } = await createMergeTicket('recordResult 不朴素流转')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await settleMergeRound(ticketId, 'pass')
      expect((await ticketOf(ticketId)).status).toBe('merge')
      expect(warn.mock.calls.flat().join(' ')).not.toContain('record_merge_required')
      const advance = (await obligationsOf(ticketId)).find((item) => item.kind === 'advance')
      expect(advance).toMatchObject({ nodeId: 'merge', targetNodeId: 'pending-release', verdict: 'pass' })
    } finally {
      warn.mockRestore()
    }
  })

  it('AC-M11 同步账本：worker 走注入的 mergeJournal（intent 带 mode / hostAuto 轮次），不直接调 service.merge', async () => {
    const { ticketId } = await createMergeTicket('账本封装')
    const calls: unknown[] = []
    const worker = makeWorker({
      mergeJournal: async (input: { ticketId: string; mode?: 'no-ff' | 'squash'; hostAuto?: { nodeId?: string; round?: number } }) => {
        calls.push(input)
        return service.merge(input.ticketId, input.mode ?? 'no-ff', { ...(input.hostAuto ? { hostAuto: input.hostAuto } : {}) })
      },
    })
    await settleMergeRound(ticketId, 'pass')
    await worker.runOnce(1)
    worker.dispose()

    expect(calls).toEqual([{ ticketId, mode: 'no-ff', hostAuto: { nodeId: 'merge', round: 1 } }])
    expect((await ticketOf(ticketId)).status).toBe('pending-release')
  })

  it('AC-M12 设备守卫：executionDeviceId 不是本机时 worker 不执行合并', async () => {
    const { ticketId } = await createMergeTicket('别的设备执行')
    await settleMergeRound(ticketId, 'pass')
    await store.update((state) => {
      const ticket = state.tickets.find((item) => item.id === ticketId)!
      ticket.executionDeviceId = 'other-device'
    })
    const mainBefore = await git(repo, ['rev-parse', 'main'])
    const worker = makeWorker({ getLocalDeviceId: () => 'this-device' })
    await worker.runOnce(1)
    worker.dispose()

    const ticket = await ticketOf(ticketId)
    expect(ticket.status).toBe('merge')
    expect(ticket.mergedRev).toBeFalsy()
    expect(await git(repo, ['rev-parse', 'main'])).toBe(mainBefore)
  })

  it('AC-M10 信封：合并节点 launch prompt 追加宿主固定段落，非合并节点不变', async () => {
    const { ticketId } = await createMergeTicket('信封段落')
    const dispatched = await service.dispatch({ ticketId, nodeId: 'merge', actor: 'main' })
    expect(dispatched.launch.prompt).toContain('合并节点（宿主执行合并）')
    expect(dispatched.launch.prompt).toContain('merge_reserved_by_host')
    expect(dispatched.launch.prompt).not.toContain('再 alflow_merge')

    const other = await service.createTicket({ projectId, title: '普通节点', creatorSessionId: MAIN_SESSION })
    const dev = await service.dispatch({ ticketId: other.id, nodeId: 'dev', actor: 'main' })
    expect(dev.launch.prompt).not.toContain('合并节点（宿主执行合并）')
  })

  it('AC-M1 子代理被拒、main 不受影响：节点子会话调用 alflow_merge / alflow_record_merge 返回 merge_reserved_by_host 且无副作用', async () => {
    const { ticketId } = await createMergeTicket('子代理被拒')
    await service.dispatch({ ticketId, nodeId: 'merge', actor: 'main' })
    await service.bindNodeChild(ticketId, 'merge', CHILD_SESSION)
    allowMergeNodeSession(CHILD_SESSION)

    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set([MAIN_SESSION]))
    const mergeTool = tools.registered.get('alflow_merge')!
    const recordTool = tools.registered.get('alflow_record_merge')!

    const before = JSON.stringify((await service.read()).state)
    const mainBefore = await git(repo, ['rev-parse', 'main'])
    const rejected = await mergeTool.execute({ ticketId }, exec(CHILD_SESSION))
    expect(rejected).toMatchObject({ ok: false, error: { code: 'merge_reserved_by_host' } })
    expect(rejected.error.message).toContain('宿主执行')
    expect(rejected.error.message).toContain('main 会话')
    const rejectedRecord = await recordTool.execute({ ticketId, commit: mainBefore }, exec(CHILD_SESSION))
    expect(rejectedRecord).toMatchObject({ ok: false, error: { code: 'merge_reserved_by_host' } })
    // store 逐字节不变、git 无变化。
    expect(JSON.stringify((await service.read()).state)).toBe(before)
    expect(await git(repo, ['rev-parse', 'main'])).toBe(mainBefore)

    // 同一仓库 main 会话调用 alflow_merge 仍成功并写 mergedRev。
    const merged = await mergeTool.execute({ ticketId, confirm: true }, exec(MAIN_SESSION))
    expect(merged.ok).toBe(true)
    expect((await ticketOf(ticketId)).mergedRev).toBeTruthy()
  })

  it('SR-1 PTC 形态：子代理经 run_code 嵌套调用 alflow_merge / alflow_record_merge 仍被拒（含 overrideReason / force），无副作用', async () => {
    const { ticketId } = await createMergeTicket('PTC 子代理被拒')
    await service.dispatch({ ticketId, nodeId: 'merge', actor: 'main' })
    await service.bindNodeChild(ticketId, 'merge', CHILD_SESSION)
    allowMergeNodeSession(CHILD_SESSION)

    const tools = new FakeTools()
    // PTC（exec.agent 为空、只有 parent）靠 agents.currentInitiator() 解析真实调用方会话。
    const host = {
      get: (name: string) => (name === 'agents'
        ? { currentInitiator: () => ({ id: CHILD_SESSION }) }
        : undefined),
    }
    registerAlflowTools(tools, service, new Set([MAIN_SESSION]), host)
    const mergeTool = tools.registered.get('alflow_merge')!
    const recordTool = tools.registered.get('alflow_record_merge')!
    const ptc = { parent: { tool: 'run_code' }, signal: new AbortController().signal }

    // main 的 N3-1 口径：parent 不提供身份；guard 认的是宿主 currentInitiator 解析出的真实调用方
    // （这里是已登记的合并节点子会话，三件套放行到 execute 由 fail-closed 兜底）。
    expect(tools.guardFn!({ name: 'alflow_merge', parent: { tool: 'run_code' } })).toBeUndefined()
    expect(tools.guardFn!({ name: 'alflow_record_merge', parent: { tool: 'run_code' } })).toBeUndefined()

    // 「只带 parent」且解析不出身份（无 host / 无 currentInitiator）→ guard 直接拒绝，不再当 main 放行。
    const identityless = new FakeTools()
    registerAlflowTools(identityless, service, new Set([MAIN_SESSION]))
    expect(identityless.guardFn!({ name: 'alflow_merge', parent: { tool: 'run_code' } })).toContain('票 owner')
    expect(identityless.guardFn!({ name: 'alflow_record_merge', parent: { tool: 'run_code' } })).toContain('票 owner')

    const before = JSON.stringify((await service.read()).state)
    const mainBefore = await git(repo, ['rev-parse', 'main'])
    const originBefore = await git(origin, ['rev-parse', 'main'])

    for (const extra of [{}, { force: true }, { overrideReason: '用户要求：PTC 子代理不应能覆盖合并策略' }]) {
      const rejected = await mergeTool.execute({ ticketId, ...extra }, ptc)
      expect(rejected).toMatchObject({ ok: false, error: { code: 'merge_reserved_by_host' } })
    }
    const rejectedRecord = await recordTool.execute({ ticketId, commit: mainBefore }, ptc)
    expect(rejectedRecord).toMatchObject({ ok: false, error: { code: 'merge_reserved_by_host' } })

    expect(JSON.stringify((await service.read()).state)).toBe(before)
    expect(await git(repo, ['rev-parse', 'main'])).toBe(mainBefore)
    expect(await git(origin, ['rev-parse', 'main'])).toBe(originBefore)
  })

  it('SR-1 main 的 PTC 形态仍可合并（含 overrideReason）与补录；非 main 的 PTC 发起方与身份不可解析一律拒绝', async () => {
    const { ticketId } = await createMergeTicket('main PTC 仍可用')
    await service.dispatch({ ticketId, nodeId: 'merge', actor: 'main' })
    await service.bindNodeChild(ticketId, 'merge', CHILD_SESSION)
    const ptc = { parent: { tool: 'run_code' }, signal: new AbortController().signal }

    // 身份不可解析（旧宿主没有 currentInitiator）→ fail-closed，不按 main 放行。
    const noIdentity = new FakeTools()
    registerAlflowTools(noIdentity, service, new Set([MAIN_SESSION]), {
      get: (name: string) => (name === 'agents' ? { currentInitiator: () => undefined } : undefined),
    })
    const before = JSON.stringify((await service.read()).state)
    expect(await noIdentity.registered.get('alflow_merge')!.execute({ ticketId }, ptc))
      .toMatchObject({ ok: false, error: { code: 'merge_reserved_by_host' } })
    expect(await noIdentity.registered.get('alflow_record_merge')!.execute({ ticketId, commit: 'deadbeef' }, ptc))
      .toMatchObject({ ok: false, error: { code: 'merge_reserved_by_host' } })
    expect(JSON.stringify((await service.read()).state)).toBe(before)

    // 非 main、也未绑定节点轮次的 PTC 发起方同样不能借 PTC 放行分支合并。
    const unrelated = new FakeTools()
    registerAlflowTools(unrelated, service, new Set([MAIN_SESSION]), {
      get: (name: string) => (name === 'agents' ? { currentInitiator: () => ({ id: 'unrelated-session' }) } : undefined),
    })
    // #142 之后没有项目级 main：未绑定节点的普通会话也受 owner 约束 → ticket_not_owner（仍不合并、无副作用）。
    expect(await unrelated.registered.get('alflow_merge')!.execute({ ticketId }, ptc))
      .toMatchObject({ ok: false, error: { code: 'ticket_not_owner' } })
    expect(JSON.stringify((await service.read()).state)).toBe(before)

    // 对照组：main 的 PTC（currentInitiator 解析为 main）仍被接受，overrideReason 也接受。
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set([MAIN_SESSION]), {
      get: (name: string) => (name === 'agents' ? { currentInitiator: () => ({ id: MAIN_SESSION }) } : undefined),
    })
    const mergeTool = tools.registered.get('alflow_merge')!
    const recordTool = tools.registered.get('alflow_record_merge')!
    const merged = await mergeTool.execute(
      { ticketId, confirm: true, overrideReason: '用户要求：main 在 PTC 里手工合并这张票' },
      ptc,
    )
    expect(merged.ok, JSON.stringify(merged)).toBe(true)
    expect(merged.merged).toBe(true)
    const after = await ticketOf(ticketId)
    expect(after.mergedRev).toBeTruthy()

    // main 的 PTC record_merge 同样被接受（不是 merge_reserved_by_host）。
    const recorded = await recordTool.execute({ ticketId, commit: after.mergedRev, summary: 'PTC 补录' }, ptc)
    expect(recorded.ok, JSON.stringify(recorded)).toBe(true)
  })

  it('B1 PTC 信封带 parent.sessionId / parent.agent.id = main 仍被拒（身份只认 agent.* + currentInitiator），store / git 无副作用', async () => {
    const { ticketId } = await createMergeTicket('parent 带 main 身份')
    await service.dispatch({ ticketId, nodeId: 'merge', actor: 'main' })
    await service.bindNodeChild(ticketId, 'merge', CHILD_SESSION)
    allowMergeNodeSession(CHILD_SESSION)

    const host = {
      get: (name: string) => (name === 'agents' ? { currentInitiator: () => ({ id: CHILD_SESSION }) } : undefined),
    }
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set([MAIN_SESSION]), host)
    const mergeTool = tools.registered.get('alflow_merge')!
    const recordTool = tools.registered.get('alflow_record_merge')!

    const before = JSON.stringify((await service.read()).state)
    const mainBefore = await git(repo, ['rev-parse', 'main'])
    const originBefore = await git(origin, ['rev-parse', 'main'])
    // 旧 sessionIdOf 会先读 parent.*，把这里的 main 身份当成真实调用方放行（B1）。
    const spoof = {
      parent: { tool: 'run_code', sessionId: MAIN_SESSION, agent: { id: MAIN_SESSION, sessionId: MAIN_SESSION } },
      signal: new AbortController().signal,
    }
    for (const extra of [{}, { force: true }, { overrideReason: '用户要求：parent 伪造 main 身份' }]) {
      const rejected = await mergeTool.execute({ ticketId, ...extra }, spoof)
      expect(rejected).toMatchObject({ ok: false, error: { code: 'merge_reserved_by_host' } })
    }
    expect(await recordTool.execute({ ticketId, commit: mainBefore }, spoof))
      .toMatchObject({ ok: false, error: { code: 'merge_reserved_by_host' } })
    expect(JSON.stringify((await service.read()).state)).toBe(before)
    expect(await git(repo, ['rev-parse', 'main'])).toBe(mainBefore)
    expect(await git(origin, ['rev-parse', 'main'])).toBe(originBefore)

    // 不可逆的 alflow_merge_abort 不在合并节点子会话三件套里：同形态被 guard 拒绝（N3）。
    expect(tools.guardFn!({ name: 'alflow_merge_abort', parent: { tool: 'run_code' } })).toContain('节点子代理')
  })

  it('SR-2 双仓 partial：重派 pass 不推进并给出可执行文案；关联仓补录后重派 pass 只推进不重合', async () => {
    // 第二仓库（关联仓）：独立 bare origin + checkout。
    const sub = join(tmp, 'sub-repo')
    const subOrigin = join(tmp, 'sub-origin.git')
    await mkdir(sub, { recursive: true })
    await git(sub, ['init', '-q', '-b', 'main'])
    await git(sub, ['config', 'user.email', 't@t'])
    await git(sub, ['config', 'user.name', 't'])
    await writeFile(join(sub, 'README.md'), 'sub base\n')
    await git(sub, ['add', '.'])
    await git(sub, ['commit', '-q', '-m', 'sub init'])
    await git(tmp, ['init', '-q', '--bare', '-b', 'main', subOrigin])
    await git(sub, ['remote', 'add', 'origin', subOrigin])
    await git(sub, ['push', '-q', '-u', 'origin', 'main'])
    await store.update((state) => {
      state.projects.find((p) => p.id === projectId)!.repositories = [
        { id: 'sub', name: 'sub-repo', relativePath: 'sub-repo', repoPath: sub, baseBranch: 'main' },
      ]
    })

    const ticket = await service.createTicket({ projectId, title: '双仓 partial', creatorSessionId: MAIN_SESSION })
    await service.prepareWorktree(ticket.id, join(tmp, 'worktrees'))
    const current = await ticketOf(ticket.id)
    const subWorktree = current.repositoryWorktrees!.sub!
    await writeFile(join(current.worktree!.path, 'f.txt'), 'base\nfeature\n')
    await git(current.worktree!.path, ['add', '.'])
    await git(current.worktree!.path, ['commit', '-q', '-m', 'feat: primary'])
    await writeFile(join(subWorktree.path, 'README.md'), 'sub change\n')
    await git(subWorktree.path, ['add', '.'])
    await git(subWorktree.path, ['commit', '-q', '-m', 'feat(sub): change'])
    // 关联仓主干改同一行 → 预演冲突。
    await writeFile(join(sub, 'README.md'), 'main conflict\n')
    await git(sub, ['add', '.'])
    await git(sub, ['commit', '-q', '-m', 'main: conflict'])
    await service.moveTicket({ ticketId: ticket.id, to: 'merge', actor: 'main' })
    await store.update((state) => { state.obligations = [] })

    // 模拟 partial 历史状态：main 手工 force 合并 → 主仓成功、关联仓冲突停下（宿主自己不会 force）。
    // 同时验证 SR-2 的账本口径：partial 记 failed，而不是顶层 merged=true 的 succeeded。
    const tools = new FakeTools()
    registerAlflowTools(
      tools,
      service,
      new Set([MAIN_SESSION]),
      undefined,
    )
    const partial = await tools.registered.get('alflow_merge')!.execute({ ticketId: ticket.id, force: true, confirm: true }, exec(MAIN_SESSION))
    expect(partial.ok).toBe(true)
    expect(partial.merged).toBe(true)
    expect(partial.allMerged).toBe(false)
    expect(partial.partial).toBe(true)
    const partialTicket = await ticketOf(ticket.id)
    expect(partialTicket.mergedAt).toBeTruthy()
    expect(partialTicket.repositoryMerges?.sub).toBeUndefined()
    const primaryMergesAfterPartial = await git(repo, ['rev-list', '--merges', '--count', 'main'])
    const mergedRev = partialTicket.mergedRev

    // 覆盖口径与 service 一致：主仓已合并、关联仓未合并。
    expect(await service.mergeCoverage(ticket.id)).toMatchObject({
      allMerged: false,
      anyMerged: true,
      repositories: [
        { repositoryId: 'primary', merged: true },
        { repositoryId: 'sub', merged: false },
      ],
    })

    // 重派合并节点并回写 pass：守卫不再只看 mergedAt，不能静默推进。
    await settleMergeRound(ticket.id, 'pass')
    const worker = makeWorker()
    await worker.runOnce(1)

    const waitingTicket = await ticketOf(ticket.id)
    expect(waitingTicket.status).toBe('merge')
    expect(waitingTicket.mergedRev).toBe(mergedRev)
    expect(waitingTicket.waitReason).toBe('waiting_human')
    expect(await git(repo, ['rev-list', '--merges', '--count', 'main'])).toBe(primaryMergesAfterPartial)
    const errors = (await activitiesOf(ticket.id)).filter((item) => item.type === 'error' && item.actor === 'host')
    expect(errors.at(-1)?.text).toContain('repositoryId=sub')
    expect(errors.at(-1)?.text).toContain('alflow_record_merge')
    expect(errors.at(-1)?.text).toContain('alflow_move_ticket')
    const inbox = await inboxOf(ticket.id)
    expect(inbox.some((item) => item.detail?.includes('repositoryId=sub') && item.detail.includes('alflow_move_ticket'))).toBe(true)
    const waiting = (await obligationsOf(ticket.id)).filter((item) => item.kind === 'advance')
    expect(waiting.every((item) => item.state === 'waiting_user' && item.manualOnly === true)).toBe(true)
    await worker.runOnce(1)
    expect((await ticketOf(ticket.id)).status).toBe('merge')

    // 关联仓手工合并（-X ours 解冲突）并补录合并记录。
    await git(sub, ['merge', '--no-ff', '-X', 'ours', '-m', 'merge: resolve conflict with ours', subWorktree.branch])
    await git(sub, ['push', '-q', 'origin', 'main'])
    const subHead = await git(sub, ['rev-parse', 'HEAD'])
    await service.recordMerge(ticket.id, subHead, '补录关联仓合并', 'sub')
    expect(await service.mergeCoverage(ticket.id)).toMatchObject({ allMerged: true, anyMerged: true })

    // 重派合并节点再回写 pass：所有参与仓库都有记录 → 守卫放行，只推进不重合。
    await settleMergeRound(ticket.id, 'pass')
    await worker.runOnce(1)
    worker.dispose()

    const doneTicket = await ticketOf(ticket.id)
    expect(doneTicket.status).toBe('pending-release')
    expect(await git(repo, ['rev-list', '--merges', '--count', 'main'])).toBe(primaryMergesAfterPartial)
    expect(await git(sub, ['rev-list', '--merges', '--count', 'main'])).toBe('1')
  })

  it('SR-3 宿主合并失败文案脱敏：凭据不进入 error 活动 / 收件箱 / 等待文案', async () => {
    const { ticketId } = await createMergeTicket('失败脱敏')
    await settleMergeRound(ticketId, 'pass')
    const worker = makeWorker({
      mergeJournal: async () => {
        throw new Error("fatal: unable to access 'https://x-access-token:repo-secret-token@github.com/org/repo.git/'")
      },
    })
    await worker.runOnce(1)
    worker.dispose()

    expect((await ticketOf(ticketId)).status).toBe('merge')
    const state = JSON.stringify((await service.read()).state)
    expect(state).not.toContain('repo-secret-token')
    const errors = (await activitiesOf(ticketId)).filter((item) => item.type === 'error' && item.actor === 'host')
    expect(errors.at(-1)?.text).toContain('***@')
  })

  it('P1-1 merge → staging-deploy：合并节点 pass 仍推 advance（不是 destination-risk decision），宿主照样合并并推进', async () => {
    await service.importWorkflow(deployFlow)
    const deployProject = await service.createProject({
      name: 'P-deploy',
      repoPath: repo,
      baseBranch: 'main',
      defaultWorkflowId: 't-host-merge-deploy',
    })
    const ticket = await service.createTicket({ projectId: deployProject.id, title: '部署型下一节点', creatorSessionId: MAIN_SESSION })
    const prepared = await service.prepareWorktree(ticket.id, join(tmp, 'worktrees2'))
    await writeFile(join(prepared.ticket.worktree!.path, 'f.txt'), 'base\nfeature\n')
    await git(prepared.ticket.worktree!.path, ['add', '.'])
    await git(prepared.ticket.worktree!.path, ['commit', '-q', '-m', 'feat: deploy flow'])
    await service.moveTicket({ ticketId: ticket.id, to: 'merge', actor: 'main' })
    await store.update((state) => { state.obligations = [] })

    await settleMergeRound(ticket.id, 'pass')
    const obligations = await obligationsOf(ticket.id)
    expect(obligations.some((item) => item.kind === 'advance' && item.targetNodeId === 'staging-deploy')).toBe(true)
    expect(obligations.some((item) => item.kind === 'decision' && item.dedupeKey.includes('destination-risk'))).toBe(false)

    const worker = makeWorker()
    await worker.runOnce(1)
    worker.dispose()

    const after = await ticketOf(ticket.id)
    expect(after.status).toBe('staging-deploy')
    expect(after.mergedRev).toBeTruthy()
    expect((await activitiesOf(ticket.id)).some((item) => item.type === 'merge' && item.actor === 'host')).toBe(true)
  })
})
