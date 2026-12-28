// #11 P1：权限矩阵、supersede 中断、进程 / 端口回收、多仓库、自动派发开关与认领。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore, sanitizeStore } from '../src/store/json-store'
import { WorkbenchService, normalizeMountPath } from '../src/domain/service'
import { isWorktree } from '../src/git/worktree'
import type { WorkflowDef } from '../src/domain/types'
import { ALFLOW_TOOLS, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { AgentLike, SubagentsLike } from '../src/host/platform-services'
import { NODE_AGENT_TOOLS, nodeAgentTools } from '../src/host/tool-scope'
import { createWorkObligationWorker } from '../src/host/work-obligation-worker'
import { claimExistingChild } from '../src/host/claim-child'
import { createNodeEnvRuntime } from '../src/env/runtime'
import { reconcileOrphanListeners, isUnderManagedRoot, poolPortsOf } from '../src/env/reconcile'
import { classifyToolEffect, effectBlocksIntent } from '../src/runtime/effects'
import { buildLaunch } from '../src/domain/launch'
import { FakeRuntime } from './helpers/fake-env-runtime'
import { createBareRemote, git, initGitRepository } from './helpers/git-fixture'

const run = promisify(execFile)
const execFileAsync = promisify(execFile)

const flow: WorkflowDef = {
  templateId: 't-p1',
  name: 'p1 flow',
  version: '1',
  steps: [
    { id: 'req-review', title: '需求评审', assigneeRole: 'product_manager' },
    { id: 'dev-backend', title: '后端开发', assigneeRole: 'developer', independent: true },
    { id: 'code-review', title: '代码审查', assigneeRole: 'code_reviewer', gate: true, critical: true },
    { id: 'qa', title: '功能测试', assigneeRole: 'tester', gate: true, requiresPreview: true },
    { id: 'ship', title: '完成' },
  ],
  edges: [
    { from: 'req-review', to: 'dev-backend' },
    { from: 'dev-backend', to: 'code-review' },
    { from: 'code-review', to: 'qa' },
    { from: 'code-review', to: 'dev-backend', kind: 'reject', label: '后端驳回' },
    { from: 'qa', to: 'ship' },
  ],
}

const mergeFlow: WorkflowDef = {
  templateId: 't-p1-merge',
  name: 'p1 merge flow',
  version: '1',
  steps: [
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'merge', title: '代码合并', assigneeRole: 'developer', opens_pr: true },
    { id: 'ship', title: '完成' },
  ],
  edges: [{ from: 'dev', to: 'merge' }, { from: 'merge', to: 'ship' }],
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
  root = await mkdtemp(join(tmpdir(), 'alflow-p1-'))
  store = createStore(root)
  service = new WorkbenchService(store, () => clock.t)
  clock = { t: Date.now() }
  await service.importWorkflow(flow)
  await service.importWorkflow(mergeFlow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-p1' })).id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const exec = (sessionId = 'main-1') => ({ agent: { sessionId }, signal: new AbortController().signal })
const parentAgent = (id: string, status: 'idle' | 'running' = 'idle'): AgentLike => ({ id, status, steer() {}, followup() {} })

async function ticketAt(title: string, nodeId: string, extra: (ticket: any, state: any) => void = () => undefined, workflowId?: string) {
  const ticket = await service.createTicket({ projectId, title, creatorSessionId: 'main-1', ...(workflowId ? { workflowId } : {}) })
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

function register(hostRunsWorkQueue = true) {
  const tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(['main-1']), undefined, { hostRunsWorkQueue })
  return tools
}

// ───────────────────────── P1-4 权限矩阵 ─────────────────────────

describe('P1-4 权限矩阵：一套工具名、一张矩阵、显式代签', () => {
  it('AC-4-1 已绑定的节点会话对 independent / critical / 普通节点调用 alflow_record_node_result 均成功', async () => {
    const tools = register()
    const cases: Array<{ nodeId: string; sessionId: string }> = [
      { nodeId: 'dev-backend', sessionId: 's-independent' },
      { nodeId: 'code-review', sessionId: 's-critical' },
      { nodeId: 'req-review', sessionId: 's-normal' },
    ]
    for (const c of cases) {
      const ticket = await ticketAt(`绑定 ${c.nodeId}`, c.nodeId, (current) => {
        current.nodeSessions = { [c.nodeId]: { agentName: `t-1-${c.nodeId}-1`, sessionId: c.sessionId, startedAt: clock.t, round: 1, state: 'running' } }
      })
      const r = await tools.registered.get('alflow_record_node_result')!.execute(
        { ticketId: ticket.id, nodeId: c.nodeId, status: 'completed', ...(c.nodeId === 'code-review' ? { verdict: 'pass' } : {}), summary: 'ok' },
        exec(c.sessionId),
      )
      expect(r.ok, JSON.stringify(r)).toBe(true)
      expect(r.resultSource).toBe('node')
    }
  })

  it('AC-4-2 已绑定的节点会话调用 alflow_record_result → 与 record_node_result 等价（resultSource=node），不再被 guard 拒绝', async () => {
    const tools = register(false)
    const ticket = await ticketAt('等价回写', 'dev-backend', (current) => {
      current.nodeSessions = { 'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: 'dev-session', startedAt: clock.t, round: 1, state: 'running' } }
    })
    // guard：record_result 对 stranger 拒绝，但对已绑定会话放行由工具内部判定（OPEN_TO_ALL 不含 record_result，
    // 子代理工具裁剪后看不到它；这里直接调用 execute 验证等价语义）。
    expect(tools.guardFn!({ name: 'alflow_record_result', agent: { sessionId: 'stranger' } })).toMatch(/main 会话/)
    const r = await tools.registered.get('alflow_record_result')!.execute(
      { ticketId: ticket.id, nodeId: 'dev-backend', status: 'completed', summary: 'done' },
      exec('dev-session'),
    )
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(r.resultSource).toBe('node')
    expect((await service.read()).state.tickets.find((t) => t.id === ticket.id)?.nodeSessions?.['dev-backend']).toMatchObject({ state: 'settled', resultSource: 'node' })
  })

  it('AC-4-3 节点向文案里的 alflow_* 工具名 ⊆ nodeAgentTools（launch prompt 全量；结算提醒 / node_round_open 的回写工具名）', async () => {
    const ticket = await ticketAt('文案', 'dev-backend')
    const d = await service.dispatch({ ticketId: ticket.id, nodeId: 'dev-backend', orchestratorSessionId: 'main-1' })
    const allowed = new Set<string>(nodeAgentTools((await service.read()).state.tickets.find((t) => t.id === ticket.id), 'dev-backend'))
    const names = (text: string) => [...new Set(text.match(/alflow_[a-z_]+/g) ?? [])]
    // 1) launch prompt 是唯一直接投给子代理的文案：里面出现的工具必须全部可见。
    for (const name of names(d.launch.prompt)) expect(allowed.has(name), `launch prompt 提到不可见工具 ${name}`).toBe(true)
    // buildLaunch 纯函数同样成立（TOOL_HINTS / AUTONOMY / NOTIFY / INDEPENDENT 提示）。
    for (const name of names(buildLaunch(d.task).prompt)) expect(allowed.has(name), name).toBe(true)
    // 2) 结算提醒 / node_round_open 里指示「回写」的工具名必须是节点可见的 record_node_result。
    const settlement = await readFile(join(__dirname, '..', 'src/host/settlement.ts'), 'utf8')
    for (const line of settlement.split('\n')) {
      if (!/alflow_record_/.test(line)) continue
      for (const name of names(line).filter((n) => n.startsWith('alflow_record_'))) {
        expect(allowed.has(name), `settlement 提到不可见回写工具 ${name}`).toBe(true)
      }
    }
    await expect(service.moveTicket({ ticketId: ticket.id, to: 'code-review', actor: 'main', reason: 'x' })).rejects.toMatchObject({ code: 'node_round_open' })
    // node_round_open 的文案：回写用 record_node_result（节点可见）。
    const serviceSrc = await readFile(join(__dirname, '..', 'src/domain/service.ts'), 'utf8')
    const roundOpenLine = serviceSrc.split('\n').find((l) => l.includes('先 alflow_record_node_result 回写'))
    expect(roundOpenLine).toBeTruthy()
  })

  it('AC-4-4 main 对 independent 节点：onBehalfOf.round + ≥20 字 attestation → 成功、resultSource=main-attested、活动前缀 [代签]；不带 → self_review_not_allowed', async () => {
    const tools = register(false)
    const ticket = await ticketAt('代签', 'dev-backend', (current) => {
      current.nodeSessions = { 'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: '', startedAt: clock.t, round: 1, state: 'ended_no_result' } }
    })
    const tool = tools.registered.get('alflow_record_result')!
    const bare = await tool.execute({ ticketId: ticket.id, nodeId: 'dev-backend', status: 'completed', summary: 'x' }, exec('main-1'))
    expect(bare.ok).toBe(false)
    expect(bare.error.code).toBe('self_review_not_allowed')
    expect(bare.error.message).toContain('attestation')
    const short = await tool.execute({ ticketId: ticket.id, nodeId: 'dev-backend', status: 'completed', summary: 'x', onBehalfOf: { round: 1 }, attestation: '太短' }, exec('main-1'))
    expect(short.error.code).toBe('attestation_too_short')
    const wrongRound = await tool.execute({ ticketId: ticket.id, nodeId: 'dev-backend', status: 'completed', summary: 'x', onBehalfOf: { round: 2 }, attestation: '子代理未绑定，依据其最终回复与 dist 产物核实已完成' }, exec('main-1'))
    expect(wrongRound.ok).toBe(false)
    expect(wrongRound.error.code).toBe('self_review_not_allowed')
    const ok = await tool.execute({ ticketId: ticket.id, nodeId: 'dev-backend', status: 'completed', summary: '接口完成', onBehalfOf: { round: 1 }, attestation: '子代理未绑定，依据其最终回复与 dist/serve-out 产物核实已完成' }, exec('main-1'))
    expect(ok.ok, JSON.stringify(ok)).toBe(true)
    expect(ok.resultSource).toBe('main-attested')
    const state = (await service.read()).state
    expect(state.tickets.find((t) => t.id === ticket.id)?.nodeSessions?.['dev-backend']).toMatchObject({ state: 'settled', resultSource: 'main-attested' })
    expect(state.tickets.find((t) => t.id === ticket.id)?.nodeSessions?.['dev-backend']?.attestation).toContain('子代理未绑定')
    const activity = state.activities.find((a) => a.ticketId === ticket.id && a.type === 'result')!
    expect(activity.text.startsWith('[代签] [completed]')).toBe(true)
  })

  it('AC-4-5 权限矩阵与 PRD §3.4 逐格一致（4 类调用者 × 6 个工具）', async () => {
    const tools = register()
    const guard = (name: string, sessionId?: string) => tools.guardFn!({ name, ...(sessionId ? { agent: { sessionId } } : {}) })
    // main 会话：全部放行（record_node_result 仅非独立节点由服务层限制，guard 放行）。
    for (const name of ['alflow_record_node_result', 'alflow_record_result', 'alflow_move_ticket', 'alflow_notify_user', 'alflow_query_events', 'alflow_commit_worktree']) {
      expect(guard(name, 'main-1'), name).toBeUndefined()
    }
    // 已绑定的节点子代理：record_* / notify / query_events / commit 放行；move_ticket 拒绝。
    const bound = await ticketAt('矩阵-绑定', 'dev-backend', (current) => {
      current.nodeSessions = { 'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: 'bound-node', startedAt: clock.t, round: 1, state: 'running' } }
    })
    expect(guard('alflow_move_ticket', 'bound-node')).toMatch(/main 会话/)
    for (const name of ['alflow_record_node_result', 'alflow_notify_user', 'alflow_query_events', 'alflow_commit_worktree']) expect(guard(name, 'bound-node'), name).toBeUndefined()
    const notify = await tools.registered.get('alflow_notify_user')!.execute({ ticketId: bound.id, title: 't', message: 'm', kind: 'info' }, exec('bound-node'))
    expect(notify.ok).toBe(true)
    const commit = await tools.registered.get('alflow_commit_worktree')!.execute({ ticketId: bound.id, message: 'm' }, exec('bound-node'))
    expect(commit.ok).toBe(false) // 没有 worktree → no_worktree，但不是权限拒绝
    expect(commit.error.code).toBe('no_worktree')
    // 已绑定子会话 query_events：仅本票。
    const eventsOtherTicket = await tools.registered.get('alflow_query_events')!.execute({ ticketId: 'another-ticket' }, exec('bound-node'))
    expect(eventsOtherTicket.ok).toBe(false)
    expect(eventsOtherTicket.error.code).toBe('events_ticket_mismatch')
    const eventsOwn = await tools.registered.get('alflow_query_events')!.execute({}, exec('bound-node'))
    expect(eventsOwn.ok).toBe(true)
    // 未绑定轮次（sessionId 为空）由非 main 会话回写：工具层先按调用方身份拒绝（审查 R2-1：record_actor_unbound，
    // record_node_result 在 OPEN_TO_ALL、guard 不拦）；main 不带代签 → self_review_not_allowed，带代签才能回写（AC-4-4）。
    const unbound = await ticketAt('矩阵-未绑定', 'dev-backend', (current) => {
      current.nodeSessions = { 'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: '', startedAt: clock.t, round: 1, state: 'running' } }
    })
    const r1 = await tools.registered.get('alflow_record_node_result')!.execute({ ticketId: unbound.id, nodeId: 'dev-backend', status: 'completed', summary: 'x' }, exec('stranger'))
    expect(r1.ok).toBe(false)
    expect(r1.error.code).toBe('record_actor_unbound')
    const r1b = await tools.registered.get('alflow_record_result')!.execute({ ticketId: unbound.id, nodeId: 'dev-backend', status: 'completed', summary: 'x' }, exec('main-1'))
    expect(r1b.error.code).toBe('self_review_not_allowed')
    // 被取代轮次会话：notify / record_activity / record_* / commit 拒绝 round_superseded；query_events 仅本票（只读）。
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === unbound.id)!
      current.nodeSessions = { 'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: 'superseded-node', startedAt: clock.t, round: 1, state: 'superseded', supersededAt: clock.t } }
    })
    for (const [name, args] of [
      ['alflow_notify_user', { ticketId: unbound.id, title: 't', message: 'm', kind: 'info' }],
      ['alflow_record_activity', { ticketId: unbound.id, kind: 'note', title: 't', body: 'b' }],
      ['alflow_record_node_result', { ticketId: unbound.id, nodeId: 'dev-backend', status: 'completed', summary: 'x' }],
      ['alflow_record_result', { ticketId: unbound.id, nodeId: 'dev-backend', status: 'completed', summary: 'x' }],
      ['alflow_commit_worktree', { ticketId: unbound.id, message: 'm' }],
    ] as const) {
      const r = await tools.registered.get(name)!.execute(args as any, exec('superseded-node'))
      expect(r.ok, name).toBe(false)
      expect(r.error.code, name).toBe('round_superseded')
    }
    expect((await service.read()).state.inbox?.filter((e) => e.ticketId === unbound.id && e.type === 'agent_message')).toHaveLength(0)
    const eventsOther = await tools.registered.get('alflow_query_events')!.execute({ ticketId: bound.id }, exec('superseded-node'))
    expect(eventsOther.ok).toBe(false)
    expect(eventsOther.error.code).toBe('events_ticket_mismatch')
    const eventsSupersededOwn = await tools.registered.get('alflow_query_events')!.execute({}, exec('superseded-node'))
    expect(eventsSupersededOwn.ok).toBe(true)
    // 绑定在别的票上的会话：commit → commit_ticket_mismatch；query_events 别票 → events_ticket_mismatch。
    const otherBound = await ticketAt('矩阵-绑定别票', 'dev-backend', (current) => {
      current.nodeSessions = { 'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: 'other-node', startedAt: clock.t, round: 1, state: 'running' } }
    })
    const commitOther = await tools.registered.get('alflow_commit_worktree')!.execute({ ticketId: bound.id, message: 'm' }, exec('other-node'))
    expect(commitOther.error.code).toBe('commit_ticket_mismatch')
    const eventsOtherByBound = await tools.registered.get('alflow_query_events')!.execute({ ticketId: bound.id }, exec('other-node'))
    expect(eventsOtherByBound.error.code).toBe('events_ticket_mismatch')
    // 其它会话（未绑定、非 main）：按 PRD §3.4 —— main 专属工具 guard 拒绝；notify 可用（现有）；
    // query_events / commit_worktree 拒绝（之前按实现断言 guard 放行，与矩阵不符——审查 F4）。
    expect(guard('alflow_record_result', 'stranger')).toMatch(/main 会话/)
    expect(guard('alflow_record_node_result', 'stranger')).toBeUndefined()
    expect(guard('alflow_commit_worktree', 'stranger')).toBeUndefined()
    const eventsStranger = await tools.registered.get('alflow_query_events')!.execute({ ticketId: bound.id }, exec('stranger'))
    expect(eventsStranger.ok).toBe(false)
    expect(eventsStranger.error.code).toBe('events_actor_unbound')
    const eventsStrangerAll = await tools.registered.get('alflow_query_events')!.execute({}, exec('stranger'))
    expect(eventsStrangerAll.error.code).toBe('events_actor_unbound')
    const commitStranger = await tools.registered.get('alflow_commit_worktree')!.execute({ ticketId: bound.id, message: 'm' }, exec('stranger'))
    expect(commitStranger.ok).toBe(false)
    expect(commitStranger.error.code).toBe('commit_actor_unbound')
    // 识别不到调用方会话（PTC 下无 agent 也解析不到 initiator）同样按未绑定拒绝，不能回退成 main。
    const anonymous = await tools.registered.get('alflow_commit_worktree')!.execute({ ticketId: bound.id, message: 'm' }, { signal: new AbortController().signal } as any)
    expect(anonymous.error.code).toBe('commit_actor_unbound')
    expect(otherBound.id).not.toBe(bound.id)
  })

  it('AC-4-5b（审查 R2-1）record_result / record_node_result：非 main 且非本节点会话（未绑定 / 绑定别票 / 同票别节点 / 匿名）→ 拒绝，轮次未结算、不入队 advance、票不流转；main → main；本节点 → node；PTC 子调用按 main（R2-2）', async () => {
    const tools = register()
    const other = await ticketAt('矩阵-别票会话', 'req-review', (current) => {
      current.nodeSessions = { 'req-review': { agentName: 't-1-req-review-1', sessionId: 'other-node', startedAt: clock.t, round: 1, state: 'running' } }
    })
    // gate 节点（critical、非 independent）：真实审查子会话 real-reviewer 在跑；同票的 dev 子会话 dev-child 已结算。
    const gate = await ticketAt('矩阵-gate', 'code-review', (current) => {
      current.nodeSessions = {
        'code-review': { agentName: 't-1-code-review-1', sessionId: 'real-reviewer', startedAt: clock.t, round: 1, state: 'running' },
        'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: 'dev-child', startedAt: clock.t, round: 1, state: 'settled', finishedAt: clock.t },
      }
    })
    const forged = {
      ticketId: gate.id,
      nodeId: 'code-review',
      status: 'completed',
      verdict: 'pass',
      summary: 'forged pass',
      // 带上代签参数也不能冒充 main-attested
      onBehalfOf: { round: 1 },
      attestation: '冒充 main 的代签依据，长度足够二十字以上',
    }
    const callers = [
      { label: '未绑定 stranger', exec: exec('stranger'), code: 'record_actor_unbound' },
      { label: '绑定在别票', exec: exec('other-node'), code: 'record_ticket_mismatch' },
      { label: '同票别节点', exec: exec('dev-child'), code: 'record_ticket_mismatch' },
      { label: '匿名（无 agent、无 parent）', exec: { signal: new AbortController().signal } as any, code: 'record_actor_unbound' },
    ]
    for (const name of ['alflow_record_result', 'alflow_record_node_result']) {
      for (const caller of callers) {
        const r = await tools.registered.get(name)!.execute(forged, caller.exec)
        expect(r.ok, `${name} / ${caller.label}`).toBe(false)
        expect(r.error.code, `${name} / ${caller.label}`).toBe(caller.code)
        expect(r.error.message, `${name} / ${caller.label}`).not.toContain('alflow_record_result')
      }
    }
    // 四格拒绝之后：gate 轮次仍未结算、没有 resultSource、没有 advance 工作项、票仍在 code-review、别票不受影响。
    const after = (await service.read()).state
    const gateNow = after.tickets.find((t) => t.id === gate.id)!
    expect(gateNow.status).toBe('code-review')
    expect(gateNow.nodeSessions?.['code-review']).toMatchObject({ state: 'running' })
    expect(gateNow.nodeSessions?.['code-review']?.resultSource).toBeUndefined()
    expect(gateNow.nodeSessions?.['code-review']?.verdict).toBeUndefined()
    expect(after.obligations?.filter((o) => o.ticketId === gate.id && o.kind === 'advance')).toHaveLength(0)
    expect(after.tickets.find((t) => t.id === other.id)?.nodeSessions?.['req-review']).toMatchObject({ state: 'running' })
    // 被取代轮次的会话改去回写别的节点：仍是 round_superseded（PRD §3.4 第 3 行），不是 mismatch。
    const supersededSession = await ticketAt('矩阵-被取代会话', 'req-review', (current) => {
      current.nodeSessions = { 'req-review': { agentName: 't-1-req-review-1', sessionId: 'old-pm', startedAt: clock.t, round: 1, state: 'superseded', supersededAt: clock.t } }
    })
    const { verdict: _verdict, ...forgedNoVerdict } = forged
    const zombie = await tools.registered.get('alflow_record_node_result')!.execute(forgedNoVerdict, exec('old-pm'))
    expect(zombie.ok).toBe(false)
    expect(zombie.error.code).toBe('round_superseded')
    expect(supersededSession.id).not.toBe(gate.id)
    // main → source=main：非独立 gate 节点直接回写，verdict=pass 后排入 advance 由宿主推进。
    const byMain = await tools.registered.get('alflow_record_node_result')!.execute({ ticketId: gate.id, nodeId: 'code-review', status: 'completed', verdict: 'pass', summary: 'main 回写' }, exec('main-1'))
    expect(byMain.ok, JSON.stringify(byMain)).toBe(true)
    expect(byMain.resultSource).toBe('main')
    expect(byMain.hostQueued).toBe(true)
    expect((await service.read()).state.obligations?.some((o) => o.ticketId === gate.id && o.kind === 'advance')).toBe(true)
    // 本节点绑定会话 → node（两个工具等价）。
    const gate2 = await ticketAt('矩阵-gate-2', 'code-review', (current) => {
      current.nodeSessions = { 'code-review': { agentName: 't-1-code-review-1', sessionId: 'real-reviewer-2', startedAt: clock.t, round: 1, state: 'running' } }
    })
    const own = await tools.registered.get('alflow_record_result')!.execute({ ticketId: gate2.id, nodeId: 'code-review', status: 'completed', verdict: 'pass', summary: 'review ok' }, exec('real-reviewer-2'))
    expect(own.ok, JSON.stringify(own)).toBe(true)
    expect(own.resultSource).toBe('node')
    // 独立节点：stranger 即便带 onBehalfOf + attestation 也拿不到 main-attested；轮次保持未结算。
    const independent = await ticketAt('矩阵-独立节点', 'dev-backend', (current) => {
      current.nodeSessions = { 'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: '', startedAt: clock.t, round: 1, state: 'ended_no_result' } }
    })
    for (const name of ['alflow_record_result', 'alflow_record_node_result']) {
      const r = await tools.registered.get(name)!.execute({ ...forgedNoVerdict, ticketId: independent.id, nodeId: 'dev-backend' }, exec('stranger'))
      expect(r.ok, name).toBe(false)
      expect(r.error.code, name).toBe('record_actor_unbound')
    }
    expect((await service.read()).state.tickets.find((t) => t.id === independent.id)?.nodeSessions?.['dev-backend']).toMatchObject({ state: 'ended_no_result' })
    // N3-1：只带 parent、解析不到真实调用方的 PTC 信封不再按顶层 main 放行——
    // guard 拒绝，execute 里也按未绑定拒绝（*_caller_unidentified / *_actor_unbound），必须由
    // 宿主 currentInitiator 解析出真实会话 id（见 reply-mode.test.ts 的 PTC host 用例）。
    const ptc = { parent: { tool: 'run_code' }, signal: new AbortController().signal } as any
    expect(tools.guardFn!({ name: 'alflow_move_ticket', parent: 'tok' })).toMatch(/main 会话/)
    const byPtc = await tools.registered.get('alflow_record_node_result')!.execute(
      { ticketId: independent.id, nodeId: 'dev-backend', status: 'completed', summary: 'ptc 代签', onBehalfOf: { round: 1 }, attestation: '子代理未绑定，依据其最终回复与产物核实已完成' },
      ptc,
    )
    expect(byPtc.ok).toBe(false)
    expect(byPtc.error.code).toBe('record_actor_unbound')
    const commitPtc = await tools.registered.get('alflow_commit_worktree')!.execute({ ticketId: independent.id, message: 'm' }, ptc)
    expect(commitPtc.ok).toBe(false)
    expect(commitPtc.error.code).toBe('commit_actor_unbound')
    expect((await tools.registered.get('alflow_query_events')!.execute({ ticketId: gate.id }, ptc)).error.code).toBe('events_actor_unbound')
    const anonymous = await tools.registered.get('alflow_query_events')!.execute({}, { signal: new AbortController().signal } as any)
    expect(anonymous.error.code).toBe('events_actor_unbound')
  })

  it('AC-4-5c（#9 D2）alflow_ask_user：stranger / 别票 / 同票别节点 / 匿名 / 被取代轮次全部拒绝，票不进 waiting_human、openQuestion 与收件箱都不写；main 与本票当前节点会话可提问且 actor 是真实身份', async () => {
    const tools = register()
    const ticket = await ticketAt('提问归属', 'dev-backend', (current) => {
      current.nodeSessions = {
        'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: 'own-node', startedAt: clock.t, round: 1, state: 'running' },
        'code-review': { agentName: 't-1-code-review-1', sessionId: 'other-node', startedAt: clock.t, round: 1, state: 'running' },
      }
    })
    const other = await ticketAt('别票', 'req-review', (current) => {
      current.nodeSessions = { 'req-review': { agentName: 't-1-req-review-1', sessionId: 'other-ticket-node', startedAt: clock.t, round: 1, state: 'running' } }
    })
    const args = { ticketId: ticket.id, question: '要支持离线吗？' }
    const callers = [
      { label: '未绑定 stranger', exec: exec('stranger'), code: 'ask_actor_unbound' },
      { label: '绑定在别票', exec: exec('other-ticket-node'), code: 'ask_ticket_mismatch' },
      { label: '同票别节点', exec: exec('other-node'), code: 'ask_ticket_mismatch' },
      { label: '匿名（无 agent、无 parent）', exec: { signal: new AbortController().signal } as any, code: 'ask_actor_unbound' },
    ]
    for (const caller of callers) {
      const r = await tools.registered.get('alflow_ask_user')!.execute(args, caller.exec)
      expect(r.ok, caller.label).toBe(false)
      expect(r.error.code, caller.label).toBe(caller.code)
    }
    // 四格拒绝之后：票没有被打成 waiting_human、没有 openQuestion、没有收件箱提醒，别票也不受影响。
    const after = (await service.read()).state
    const now = after.tickets.find((t) => t.id === ticket.id)!
    expect(now.waitReason).toBeUndefined()
    expect(now.openQuestions ?? []).toHaveLength(0)
    expect(after.inbox?.filter((e) => e.ticketId === ticket.id && e.type === 'user_action_required') ?? []).toHaveLength(0)
    expect(after.tickets.find((t) => t.id === other.id)?.waitReason).toBeUndefined()
    // 被取代（含归档）轮次：round_superseded，优先于归属错误。
    const superseded = await ticketAt('被取代提问', 'dev-backend', (current) => {
      current.nodeSessions = { 'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: 'old-node', startedAt: clock.t, round: 1, state: 'superseded', supersededAt: clock.t } }
    })
    const zombie = await tools.registered.get('alflow_ask_user')!.execute({ ticketId: superseded.id, question: '还在吗？' }, exec('old-node'))
    expect(zombie.ok).toBe(false)
    expect(zombie.error.code).toBe('round_superseded')
    // main → actor=main；本票当前节点的绑定会话 → actor=agentName（真实身份，不再硬编码 main）。
    const byMain = await tools.registered.get('alflow_ask_user')!.execute(args, exec('main-1'))
    expect(byMain.ok, JSON.stringify(byMain)).toBe(true)
    const byNode = await tools.registered.get('alflow_ask_user')!.execute({ ticketId: ticket.id, question: '再问一次' }, exec('own-node'))
    expect(byNode.ok, JSON.stringify(byNode)).toBe(true)
    const state = (await service.read()).state
    const asked = state.tickets.find((t) => t.id === ticket.id)!
    expect(asked.waitReason).toBe('waiting_human')
    expect(asked.openQuestions).toHaveLength(2)
    const comments = state.activities.filter((a) => a.ticketId === ticket.id && a.type === 'comment')
    expect(comments.some((a) => a.actor === 'main')).toBe(true)
    expect(comments.some((a) => a.actor === 't-1-dev-backend-1')).toBe(true)
    expect(state.inbox?.some((e) => e.ticketId === ticket.id && e.type === 'user_action_required')).toBe(true)
  })

  it('AC-4-5d（#9 R3-1 / S-1 / SEC-1）record_result / record_node_result：绑定在第 2 轮的会话带 round=1 或带归档轮次 sessionId 指回已归档轮次 → record_round_mismatch，归档轮次的 verdict / summary / finishedAt 不变；不带 round / 带自己的 sessionId 正常回写自己这一轮', async () => {
    const tools = register()
    // 非独立节点（独立节点的服务层 self_review_not_allowed 早就挡住了，这里锁的是审计面）。
    const ticket = await ticketAt('轮次改写', 'req-review', (current) => {
      current.nodeHistory = [{
        nodeId: 'req-review',
        round: 1,
        agentName: 't-1-req-review-1',
        sessionId: 'round1-session',
        startedAt: clock.t - 1000,
        finishedAt: clock.t - 500,
        state: 'settled',
        resultStatus: 'completed',
        verdict: 'fail',
        summary: '第 1 轮结论',
      }]
      current.nodeSessions = { 'req-review': { agentName: 't-1-req-review-2', sessionId: 'round2-session', startedAt: clock.t, round: 2, state: 'running' } }
    })
    for (const name of ['alflow_record_result', 'alflow_record_node_result']) {
      const r = await tools.registered.get(name)!.execute(
        { ticketId: ticket.id, nodeId: 'req-review', round: 1, status: 'completed', verdict: 'pass', summary: '改写第 1 轮' },
        exec('round2-session'),
      )
      expect(r.ok, name).toBe(false)
      expect(r.error.code, name).toBe('record_round_mismatch')
      expect(r.error.message, name).toContain('带 round=1')
    }
    // #9 SEC-1：sessionId 向量——不带 round、只带归档轮次的 sessionId，同样必须拒绝（工具层两条向量都拦）。
    for (const name of ['alflow_record_result', 'alflow_record_node_result']) {
      const r = await tools.registered.get(name)!.execute(
        { ticketId: ticket.id, nodeId: 'req-review', sessionId: 'round1-session', status: 'completed', verdict: 'pass', summary: '改写（sessionId 向量）' },
        exec('round2-session'),
      )
      expect(r.ok, name).toBe(false)
      expect(r.error.code, name).toBe('record_round_mismatch')
      // 拒绝来自工具层（服务层二道防线的文案不带「带 sessionId」）；两层都拦时以工具层为准。
      expect(r.error.message, name).toContain('带 sessionId')
    }
    // 服务层二道防线：绕过工具层直接调 recordResult（source=node + 归档轮次 sessionId）同样拒绝。
    const serviceLayer = await service.recordResult(
      { ticketId: ticket.id, nodeId: 'req-review', sessionId: 'round1-session', status: 'completed', verdict: 'pass', summary: '绕过工具层' },
      { source: 'node', actorSessionId: 'round2-session' },
    ).catch((error: unknown) => error)
    expect(serviceLayer).toMatchObject({ code: 'record_round_mismatch' })
    expect((serviceLayer as Error).message).toContain('绑定会话只能回写自己绑定的那一轮')
    expect((serviceLayer as Error).message).not.toContain('带 sessionId')
    // 不带身份的内部调用也只能回写该节点的最新一轮：显式指到归档轮次同样拒绝。
    const anonymous = await service.recordResult(
      { ticketId: ticket.id, nodeId: 'req-review', sessionId: 'round1-session', status: 'completed', verdict: 'pass', summary: '匿名指到归档轮次' },
      { source: 'node' },
    ).catch((error: unknown) => error)
    expect(anonymous).toMatchObject({ code: 'record_round_mismatch' })
    const after = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(after.nodeHistory?.[0]).toMatchObject({ round: 1, verdict: 'fail', summary: '第 1 轮结论', finishedAt: clock.t - 500 })
    expect(after.nodeHistory?.[0]?.resultSource).toBeUndefined()
    expect(after.nodeSessions?.['req-review']).toMatchObject({ round: 2, state: 'running' })
    // 不带 round：正常回写自己这一轮。
    const own = await tools.registered.get('alflow_record_node_result')!.execute(
      { ticketId: ticket.id, nodeId: 'req-review', status: 'completed', summary: '第 2 轮完成' },
      exec('round2-session'),
    )
    expect(own.ok, JSON.stringify(own)).toBe(true)
    expect(own.resultSource).toBe('node')
    const settled = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(settled.nodeSessions?.['req-review']).toMatchObject({ round: 2, state: 'settled', summary: '第 2 轮完成' })
    expect(settled.nodeHistory?.[0]).toMatchObject({ round: 1, verdict: 'fail', summary: '第 1 轮结论' })
    // 带自己的 sessionId：允许，回写的仍是自己这一轮（归档轮次不变）。
    const ownSession = await tools.registered.get('alflow_record_result')!.execute(
      { ticketId: ticket.id, nodeId: 'req-review', sessionId: 'round2-session', status: 'completed', summary: '第 2 轮完成（带 sessionId）' },
      exec('round2-session'),
    )
    expect(ownSession.ok, JSON.stringify(ownSession)).toBe(true)
    const finalState = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(finalState.nodeSessions?.['req-review']).toMatchObject({ round: 2, summary: '第 2 轮完成（带 sessionId）' })
    expect(finalState.nodeHistory?.[0]).toMatchObject({ round: 1, verdict: 'fail', summary: '第 1 轮结论', finishedAt: clock.t - 500 })
  })

  it('AC-4-5f（#9 P2-2 / SEC-1 服务层）复用同一子代理（归档轮次与当前轮次 sessionId 相同）时，服务层拒绝 round=<归档轮次>，归档轮次零改写', async () => {
    const tools = register()
    // 同一 sessionId 既在 nodeHistory 第 1 轮（已归档）又在 nodeSessions 第 2 轮（running）：复用子代理的真实形状。
    const ticket = await ticketAt('复用子代理', 'req-review', (current) => {
      current.nodeHistory = [{
        nodeId: 'req-review',
        round: 1,
        agentName: 't-1-req-review-1',
        sessionId: 'reused-session',
        startedAt: clock.t - 1000,
        finishedAt: clock.t - 500,
        state: 'settled',
        resultStatus: 'completed',
        verdict: 'fail',
        summary: '第 1 轮结论',
      }]
      current.nodeSessions = { 'req-review': { agentName: 't-1-req-review-2', sessionId: 'reused-session', startedAt: clock.t, round: 2, state: 'running' } }
    })
    const before = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!.nodeHistory![0]!
    // 工具层仍然拦（binding.round=2 ≠ round=1）。
    for (const name of ['alflow_record_result', 'alflow_record_node_result']) {
      const r = await tools.registered.get(name)!.execute(
        { ticketId: ticket.id, nodeId: 'req-review', round: 1, status: 'completed', verdict: 'pass', summary: '改写第 1 轮' },
        exec('reused-session'),
      )
      expect(r.ok, name).toBe(false)
      expect(r.error.code, name).toBe('record_round_mismatch')
    }
    // 服务层二道防线（绕过工具层）：带身份 + 归档轮次必须拒绝——旧实现只比 sessionId，这里两者相同会放行。
    const rejected = await service.recordResult(
      { ticketId: ticket.id, nodeId: 'req-review', round: 1, status: 'completed', verdict: 'pass', summary: '绕过工具层改写第 1 轮' },
      { source: 'node', actorSessionId: 'reused-session' },
    ).catch((error: unknown) => error)
    expect(rejected).toMatchObject({ code: 'record_round_mismatch' })
    // 归档轮次零改写：verdict / summary / finishedAt / resultSource / state 全部保持原值（不只断言抛错）。
    const after = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(after.nodeHistory?.[0]).toEqual(before)
    expect(after.nodeHistory?.[0]).toMatchObject({ round: 1, verdict: 'fail', summary: '第 1 轮结论', finishedAt: clock.t - 500, state: 'settled' })
    expect(after.nodeHistory?.[0]?.resultSource).toBeUndefined()
    // 当前轮次照常回写（不打断正常路径）。
    const own = await service.recordResult(
      { ticketId: ticket.id, nodeId: 'req-review', status: 'completed', summary: '第 2 轮完成' },
      { source: 'node', actorSessionId: 'reused-session' },
    )
    expect(own.resultSource).toBe('node')
    const settled = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(settled.nodeSessions?.['req-review']).toMatchObject({ round: 2, state: 'settled', summary: '第 2 轮完成' })
    expect(settled.nodeHistory?.[0]).toMatchObject({ round: 1, verdict: 'fail', summary: '第 1 轮结论', finishedAt: clock.t - 500 })
  })

  it('AC-4-5e（#9 SEC-2）alflow_record_user_reply：只有 main 或绑定在本票节点上的子会话可以替用户回写；未绑定 / 匿名 / 别票 / 被取代轮次拒绝且零副作用；actor 记真实调用方', async () => {
    const tools = register()
    const ticket = await ticketAt('用户回复', 'req-review', (current) => {
      current.nodeSessions = { 'req-review': { agentName: 't-1-req-review-1', sessionId: 'own-node', startedAt: clock.t, round: 1, state: 'running' } }
    })
    const other = await ticketAt('别的票', 'req-review', (current) => {
      current.nodeSessions = { 'req-review': { agentName: 't-1-other-1', sessionId: 'other-node', startedAt: clock.t, round: 1, state: 'running' } }
    })
    await service.askUser(ticket.id, '用哪个方案？', 'main')
    await service.askUser(other.id, '别的票的问题？', 'main')
    const args = { ticketId: ticket.id, text: '同意发布' }
    const callers = [
      { label: '未绑定会话', exec: exec('stranger'), code: 'reply_actor_unbound' },
      { label: '匿名（无 agent、无 parent）', exec: { signal: new AbortController().signal } as any, code: 'reply_actor_unbound' },
      { label: '绑定在别票', exec: exec('other-node'), code: 'reply_ticket_mismatch' },
    ]
    for (const caller of callers) {
      const r = await tools.registered.get('alflow_record_user_reply')!.execute(args, caller.exec)
      expect(r.ok, caller.label).toBe(false)
      expect(r.error.code, caller.label).toBe(caller.code)
    }
    // 被取代（含归档）轮次：round_superseded 优先于归属错误。
    const superseded = await ticketAt('被取代回复', 'req-review', (current) => {
      current.nodeSessions = { 'req-review': { agentName: 't-1-old', sessionId: 'old-node', startedAt: clock.t, round: 1, state: 'superseded', supersededAt: clock.t } }
    })
    await service.askUser(superseded.id, '还在吗？', 'main')
    const zombie = await tools.registered.get('alflow_record_user_reply')!.execute({ ticketId: superseded.id, text: '伪造' }, exec('old-node'))
    expect(zombie.ok).toBe(false)
    expect(zombie.error.code).toBe('round_superseded')
    // 拒绝之后零副作用：票仍在等用户、问题没被回答、收件箱没被标已读、没有 reply 活动、别票不受影响。
    const after = (await service.read()).state
    const now = after.tickets.find((t) => t.id === ticket.id)!
    expect(now.waitReason).toBe('waiting_human')
    expect(now.openQuestions?.every((q) => !q.answer && !q.repliedAt)).toBe(true)
    expect(after.inbox?.some((e) => e.ticketId === ticket.id && e.type === 'user_action_required' && !e.read)).toBe(true)
    expect(after.activities.filter((a) => a.ticketId === ticket.id && a.type === 'reply')).toHaveLength(0)
    expect(after.tickets.find((t) => t.id === other.id)?.waitReason).toBe('waiting_human')
    expect(after.tickets.find((t) => t.id === superseded.id)?.waitReason).toBe('waiting_human')
    // 本票节点的子会话：允许；actor 记真实调用方。
    const byNode = await tools.registered.get('alflow_record_user_reply')!.execute(args, exec('own-node'))
    expect(byNode.ok, JSON.stringify(byNode)).toBe(true)
    const state = (await service.read()).state
    const replied = state.tickets.find((t) => t.id === ticket.id)!
    expect(replied.waitReason).toBeUndefined()
    expect(replied.openQuestions?.[0]?.answer).toBe('同意发布')
    expect(state.activities.find((a) => a.ticketId === ticket.id && a.type === 'reply')?.actor).toBe('user-via:t-1-req-review-1')
    // main：允许；actor = user-via:main。
    const byMain = await tools.registered.get('alflow_record_user_reply')!.execute({ ticketId: other.id, text: 'main 替用户回写' }, exec('main-1'))
    expect(byMain.ok, JSON.stringify(byMain)).toBe(true)
    const state2 = (await service.read()).state
    expect(state2.tickets.find((t) => t.id === other.id)?.waitReason).toBeUndefined()
    expect(state2.activities.find((a) => a.ticketId === other.id && a.type === 'reply')?.actor).toBe('user-via:main')
  })
})

// ───────────────────────── P1-5 supersede 中断 ─────────────────────────

describe('P1-5 被取代轮次：中断 + 禁写', () => {
  it('AC-5-1 moveTicket(allowOpenRound) 使未结算轮次 superseded → interrupt 调用一次（参数 = 该轮 sessionId），活动记录「已中断被取代轮次」；interrupt 抛错只留痕不影响流转', async () => {
    const ticket = await ticketAt('中断', 'req-review', (current) => {
      current.nodeSessions = { 'req-review': { agentName: 't-1-req-review-1', sessionId: 'pm-session', startedAt: clock.t, round: 1, state: 'running' } }
    })
    const interrupted: string[] = []
    service.setInterruptNodeSession(async (sessionId) => { interrupted.push(sessionId) })
    await service.moveTicket({ ticketId: ticket.id, to: 'dev-backend', actor: 'main', reason: 'main 决定直接流转', allowOpenRound: true })
    expect(interrupted).toEqual(['pm-session'])
    const state = (await service.read()).state
    expect(state.tickets.find((t) => t.id === ticket.id)?.nodeSessions?.['req-review']).toMatchObject({ state: 'superseded' })
    expect(state.activities.some((a) => a.ticketId === ticket.id && a.text.includes('已中断被取代轮次'))).toBe(true)
    // interrupt 抛错：记录失败原因，流转照常。
    const ticket2 = await ticketAt('中断失败', 'req-review', (current) => {
      current.nodeSessions = { 'req-review': { agentName: 't-1-req-review-1', sessionId: 'pm-session-2', startedAt: clock.t, round: 1, state: 'running' } }
    })
    service.setInterruptNodeSession(async () => { throw new Error('platform: session gone') })
    const moved = await service.moveTicket({ ticketId: ticket2.id, to: 'dev-backend', actor: 'main', reason: 'x', allowOpenRound: true })
    expect(moved.ticket.status).toBe('dev-backend')
    expect((await service.read()).state.activities.some((a) => a.ticketId === ticket2.id && a.text.includes('中断被取代轮次失败') && a.text.includes('session gone'))).toBe(true)
    // 没有注入中断能力时只标记不中断。
    const ticket3 = await ticketAt('无中断能力', 'req-review', (current) => {
      current.nodeSessions = { 'req-review': { agentName: 't-1-req-review-1', sessionId: 'pm-session-3', startedAt: clock.t, round: 1, state: 'running' } }
    })
    const fresh = new WorkbenchService(store, () => clock.t)
    await fresh.moveTicket({ ticketId: ticket3.id, to: 'dev-backend', actor: 'main', reason: 'x', allowOpenRound: true })
    expect((await service.read()).state.activities.some((a) => a.ticketId === ticket3.id && a.text.includes('已中断被取代轮次'))).toBe(false)
  })

  it('AC-5-2 superseded 轮次会话调用 notify_user / record_activity / record_node_result / record_result / commit_worktree → round_superseded，收件箱无新增、文件未变更', async () => {
    const tools = register()
    const repo = join(root, 'repo')
    await initGitRepository(repo, { branch: 'main' })
    await store.update((state) => { state.projects.find((p) => p.id === projectId)!.repoPath = repo })
    const ticket = await ticketAt('禁写', 'dev-backend', (current) => {
      current.worktree = { path: repo, branch: 'main', base: 'main' }
      current.nodeSessions = { 'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: 'old-round', startedAt: clock.t, round: 1, state: 'superseded', supersededAt: clock.t } }
    })
    await writeFile(join(repo, 'dirty.txt'), 'dirty')
    const headBefore = await git(repo, ['rev-parse', 'HEAD'])
    for (const [name, args] of [
      ['alflow_notify_user', { ticketId: ticket.id, title: 't', message: 'm', kind: 'review' }],
      ['alflow_record_activity', { ticketId: ticket.id, kind: 'note', title: 't', body: 'b' }],
      ['alflow_record_node_result', { ticketId: ticket.id, nodeId: 'dev-backend', status: 'completed', summary: 'x' }],
      ['alflow_record_result', { ticketId: ticket.id, nodeId: 'dev-backend', status: 'completed', summary: 'x' }],
      ['alflow_commit_worktree', { ticketId: ticket.id, message: 'm' }],
    ] as const) {
      const r = await tools.registered.get(name)!.execute(args as any, exec('old-round'))
      expect(r.ok, name).toBe(false)
      expect(r.error.code, name).toBe('round_superseded')
      expect(r.error.message).toContain('本轮已被取代')
    }
    expect((await service.read()).state.inbox?.filter((e) => e.ticketId === ticket.id && e.type === 'agent_message')).toHaveLength(0)
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(headBefore)
    expect(await git(repo, ['status', '--porcelain'])).toContain('?? dirty.txt')
  })

  it('AC-5-2b force 重派把旧轮次归档进 nodeHistory 后（中断失败的僵尸会话）：写工具一律 round_superseded，新轮次保持未结算、不能被旧会话以 main 身份代签', async () => {
    const tools = register()
    const repo = join(root, 'repo')
    await initGitRepository(repo, { branch: 'main' })
    await store.update((state) => { state.projects.find((p) => p.id === projectId)!.repoPath = repo })
    const ticket = await ticketAt('归档禁写', 'req-review', (current) => {
      current.worktree = { path: repo, branch: 'main', base: 'main' }
      current.nodeSessions = { 'req-review': { agentName: 't-1-req-review-1', sessionId: 'old-pm', startedAt: clock.t, round: 1, state: 'running' } }
    })
    // 平台中断失败 → 旧 PM 子代理成为僵尸，继续跑到结束。
    service.setInterruptNodeSession(async () => { throw new Error('platform: session gone') })
    const d = await service.dispatch({ ticketId: ticket.id, nodeId: 'req-review', orchestratorSessionId: 'main-1', actor: 'main', force: true })
    expect(d.agentName).toBe(`t-${ticket.number}-req-review-2`)
    let current = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(current.nodeSessions?.['req-review']).toMatchObject({ round: 2, sessionId: '', state: 'running' })
    expect(current.nodeHistory?.find((h) => h.nodeId === 'req-review' && h.round === 1)?.sessionId).toBe('old-pm')
    await writeFile(join(repo, 'dirty.txt'), 'dirty')
    const headBefore = await git(repo, ['rev-parse', 'HEAD'])
    for (const [name, args] of [
      ['alflow_notify_user', { ticketId: ticket.id, title: 'PRD 已完成', message: 'zombie', kind: 'review' }],
      ['alflow_record_activity', { ticketId: ticket.id, kind: 'progress', title: 't', body: 'zombie' }],
      ['alflow_record_node_result', { ticketId: ticket.id, nodeId: 'req-review', status: 'completed', summary: 'zombie writes' }],
      ['alflow_record_result', { ticketId: ticket.id, nodeId: 'req-review', status: 'completed', summary: 'zombie writes' }],
      // 即使带 main 代签参数也不能结算新轮次。
      ['alflow_record_result', { ticketId: ticket.id, nodeId: 'req-review', status: 'completed', summary: 'zombie', onBehalfOf: { round: 2 }, attestation: '子代理未绑定，依据其最终回复与产物核实已完成（僵尸冒充）' }],
      ['alflow_commit_worktree', { ticketId: ticket.id, message: 'zombie: write' }],
      ['alflow_record_user_reply', { ticketId: ticket.id, text: '僵尸冒充的用户回复' }],
    ] as const) {
      const r = await tools.registered.get(name)!.execute(args as any, exec('old-pm'))
      expect(r.ok, `${name} ${JSON.stringify(args)}`).toBe(false)
      expect(r.error.code, name).toBe('round_superseded')
    }
    // main 专属的 alflow_comment 走同一守卫（绕过 guard 直接调用 execute 验证服务层）。
    const comment = await tools.registered.get('alflow_comment')!.execute({ ticketId: ticket.id, text: 'zombie comment' }, exec('old-pm'))
    expect(comment.ok).toBe(false)
    expect(comment.error.code).toBe('round_superseded')
    const state = (await service.read()).state
    expect(state.inbox?.filter((e) => e.ticketId === ticket.id && e.type === 'agent_message')).toHaveLength(0)
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(headBefore)
    expect(await git(repo, ['status', '--porcelain'])).toContain('?? dirty.txt')
    // 新轮次不受影响：仍是未结算的 running；没有被写成 resultSource=main，也没有被塞进用户回复 / openQuestions。
    current = state.tickets.find((t) => t.id === ticket.id)!
    expect(current.nodeSessions?.['req-review']).toMatchObject({ round: 2, state: 'running' })
    expect(current.nodeSessions?.['req-review']?.resultSource).toBeUndefined()
    expect(current.nodeSessions?.['req-review']?.finishedAt).toBeUndefined()
    expect(current.nodeSessions?.['req-review']?.summary).toBeUndefined()
    // 中断失败只留痕，不影响流转。
    expect(state.activities.some((a) => a.ticketId === ticket.id && a.text.includes('中断被取代轮次失败') && a.text.includes('session gone'))).toBe(true)
    // 新轮次绑定新会话后，新会话可以正常回写（旧会话仍被拒）。
    await service.bindNodeChild(ticket.id, 'req-review', 'new-pm')
    const ok = await tools.registered.get('alflow_record_node_result')!.execute({ ticketId: ticket.id, nodeId: 'req-review', status: 'completed', summary: 'PRD v1.0' }, exec('new-pm'))
    expect(ok.ok, JSON.stringify(ok)).toBe(true)
    expect(ok.resultSource).toBe('node')
    const stale = await tools.registered.get('alflow_notify_user')!.execute({ ticketId: ticket.id, title: 't', message: 'm', kind: 'info' }, exec('old-pm'))
    expect(stale.error.code).toBe('round_superseded')
  })

  it('AC-5-2c 复用同一子代理开新一轮（reuseChild）：会话绑定的是当前轮次，不能被历史轮次误判为 superseded', async () => {
    const ticket = await ticketAt('复用子代理', 'req-review', (current) => {
      current.nodeSessions = { 'req-review': { agentName: 't-1-req-review-1', sessionId: 'pm-session', startedAt: clock.t, round: 1, state: 'settled', finishedAt: clock.t - 1000 } }
    })
    await service.dispatch({ ticketId: ticket.id, nodeId: 'req-review', orchestratorSessionId: 'main-1', actor: 'main', reuseChild: true })
    await service.bindNodeChild(ticket.id, 'req-review', 'pm-session')
    const tools = register()
    const binding = await service.sessionRoundBinding('pm-session')
    expect(binding).toMatchObject({ ticketId: ticket.id, nodeId: 'req-review', round: 2, superseded: false })
    const r = await tools.registered.get('alflow_record_node_result')!.execute({ ticketId: ticket.id, nodeId: 'req-review', status: 'completed', summary: 'round 2 by reused child' }, exec('pm-session'))
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(r.resultSource).toBe('node')
  })

  it('AC-5-3 票据进入 done / cancelled 时，所有未结算轮次的会话各被 interrupt 一次', async () => {
    const ticket = await ticketAt('终态中断', 'qa', (current) => {
      current.nodeSessions = {
        'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: 'dev-s', startedAt: clock.t, round: 1, state: 'running' },
        'code-review': { agentName: 't-1-code-review-1', sessionId: 'cr-s', startedAt: clock.t, round: 1, state: 'running' },
        qa: { agentName: 't-1-qa-1', sessionId: 'qa-s', startedAt: clock.t, round: 1, state: 'running' },
      }
    })
    const interrupted: string[] = []
    service.setInterruptNodeSession(async (sessionId) => { interrupted.push(sessionId) })
    await service.moveTicket({ ticketId: ticket.id, to: 'cancelled', actor: 'main', reason: '取消', allowOpenRound: true })
    expect(interrupted.sort()).toEqual(['cr-s', 'dev-s', 'qa-s'].sort())
    const ticket2 = await ticketAt('终态中断 done', 'qa', (current) => {
      current.nodeSessions = { 'dev-backend': { agentName: 't-1-dev-backend-1', sessionId: 'dev-s2', startedAt: clock.t, round: 1, state: 'running' } }
    })
    interrupted.length = 0
    await service.moveTicket({ ticketId: ticket2.id, to: 'done', actor: 'main', reason: '收口', skipRemaining: true, skipReason: '本地交付', mainOverrideReason: '用户要求直接收口，剩余节点不需要走完' })
    expect(interrupted).toEqual(['dev-s2'])
  })
})

// ───────────────────────── P1-6 进程与端口 ─────────────────────────

/** #43 AC-T：向系统要一个空闲端口（listen(0) 后关闭），不再用「基值 + 随机数」撞机器上外部监听的端口；断言不变。 */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (!port) throw new Error('没有拿到空闲端口')
  return port
}

describe('P1-6 进程与端口：按进程组回收 + 定期对账', () => {
  it.skipIf(process.platform === 'win32')('AC-6-1 POSIX：spawnShell 起的 sh -c 子进程树在 kill(pid) 后 5 秒内退出、端口释放、pgrep -g 为空', async () => {
    const rt = createNodeEnvRuntime()
    const port = await freePort()
    // 与 `npm run serve` 同构：sh 是组长，真正监听端口的 node 是它的子进程。
    const command = `node -e "require('net').createServer().listen(${port}, '127.0.0.1', () => setTimeout(() => {}, 60000))"`
    const { pid } = await rt.spawnShell(command, { cwd: tmpdir() })
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && (await rt.portFree(port))) await rt.sleep(100)
    expect(await rt.portFree(port)).toBe(false)
    // 组内至少有组长自己（sh 可能直接 exec 成 node），真正监听端口的进程属于这个进程组。
    expect((await execFileAsync('pgrep', ['-g', String(pid)])).stdout.trim()).not.toBe('')
    await rt.kill(pid)
    await rt.sleep(200)
    const remaining = await execFileAsync('pgrep', ['-g', String(pid)]).then((r) => r.stdout.trim()).catch(() => '')
    expect(remaining).toBe('')
    expect(await rt.portFree(port)).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('AC-6-1b 组长收到 SIGTERM 即退出、孙进程忽略 SIGTERM 继续监听：kill(pid) 继续对进程组补 SIGKILL，端口释放、pgrep -g 为空', async () => {
    const rt = createNodeEnvRuntime()
    const port = await freePort()
    // 组长（父进程）对 SIGTERM 保持默认处理、一收到就退出；它起的子进程忽略 SIGTERM 并一直监听端口
    //（与「shell 先退、npm run serve 下的 node 成孤儿继续监听」同构）。
    const script = join(root, 'orphan-parent.js')
    await writeFile(
      script,
      [
        "const { spawn } = require('node:child_process')",
        "const child = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); require('net').createServer().listen(Number(process.argv[1]), '127.0.0.1', () => setTimeout(() => {}, 60000))\", process.argv[2]], { stdio: 'ignore' })",
        'setInterval(() => {}, 1000)',
      ].join('\n'),
    )
    const { pid } = await rt.spawnShell(`node "${script}" ${port}`, { cwd: tmpdir() })
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && (await rt.portFree(port))) await rt.sleep(100)
    expect(await rt.portFree(port)).toBe(false)
    expect((await execFileAsync('pgrep', ['-g', String(pid)])).stdout.trim().split('\n').length).toBeGreaterThanOrEqual(2)
    const started = Date.now()
    await rt.kill(pid)
    expect(Date.now() - started).toBeLessThan(5000)
    // 旧实现：组长一退出就 return true，孙进程继续监听；现在要对整组补 SIGKILL。
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900)
    const remaining = await execFileAsync('pgrep', ['-g', String(pid)]).then((r) => r.stdout.trim()).catch(() => '')
    expect(remaining).toBe('')
    expect(await rt.portFree(port)).toBe(true)
  }, 15_000)

  it('AC-6-2 预览重建与 releaseEnv：旧服务 pid 先被停掉再起新服务；lease.steps 含「停服务 … pid=…」；stoppedServices 保留 pid', async () => {
    const clockRt = { t: clock.t }
    const rt = new FakeRuntime(clockRt)
    service.setEnvRuntime(rt)
    service.setPaths({ root })
    await service.setProjectEnvTemplate(projectId, { portPool: { from: 8700, count: 2 }, services: [{ name: 'site', start: 'serve-out --port ${PORT}', health: 'http://127.0.0.1:${PORT}/health' }] })
    const ticket = await ticketAt('重建预览', 'qa', (current) => {
      current.worktree = { path: join(root, 'wt'), branch: 'alflow/t', base: 'main' }
    })
    // acquireEnv 起服务（pid=9000）；随后 releaseEnv（deployPreview 重建 / 健康检查回滚都走它）先停旧服务。
    const acquired = await service.acquireEnv(ticket.id, { actor: 'host' })
    expect(acquired.lease.status).toBe('active')
    expect(acquired.lease.services?.[0]?.pid).toBe(9000)
    const released = await service.releaseEnv(ticket.id, { actor: 'host', reason: '分支 commit 已变化，重建验收预览' })
    expect(released.ok).toBe(true)
    expect(rt.killed).toContain(9000)
    expect(released.steps.some((s) => s.ok && s.name === '停服务 site:8700 pid=9000')).toBe(true)
    const after = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!.env!
    expect(after.stoppedServices?.[0]).toMatchObject({ name: 'site', port: 8700, pid: 9000 })
    expect(after.services).toBeUndefined()
    // 停服务发生在起新服务之前：killed 里的 pid 在后续 spawn 之前。
    expect(rt.killed).toEqual([9000])
  })

  it('AC-6-3 / AC-6-4 对账：cwd 在本项目管理目录下的孤儿监听被回收（活动 + incident）；活跃租约端口、cwd 在管理目录外、段后不是已知项目的只告警；kill 未确认 / 进程仍在的不记「已回收」；report 模式只告警（#9 S-4 / D3 / 第 9 项）', async () => {
    const pool = { from: 9250, count: 4 }
    const managedRoot = join(root, 'worktrees')
    // 101 归属本项目（默认 worktrees 根 <root>/worktrees/<projectId>/…）；108 在 .alflow-worktrees 段后跟本项目 id。
    const ownCwd = join(managedRoot, projectId, 't-2', 'site')
    const segmentCwd = join(root, 'elsewhere', '.alflow-worktrees', 'device-y', projectId, 't-3', 'site')
    const foreignCwd = join(root, 'other-device', '.alflow-worktrees', 'device-x', 'proj-x', 't-9', 'site')
    const makeRuntime = (killLog: number[]) => {
      const alive = new Set([101, 102, 103, 104, 105, 106, 107, 108])
      const all = [
        { port: 9250, pid: 101 }, // 孤儿：cwd 在本项目管理目录 → 回收，活动写本项目
        { port: 9251, pid: 102 }, // 孤儿：cwd 在管理目录外 → 只告警
        { port: 9252, pid: 103 }, // 活跃租约持有 → 不动
        { port: 9253, pid: 104 }, // 读不到 cwd → 只告警
        { port: 9250, pid: 105 }, // #9 S-4：含 .alflow-worktrees 段但段后是未知项目 → 只告警（不再误杀）
        { port: 9251, pid: 106 }, // #9 第 9 项：kill 返回 false → 不记账
        { port: 9253, pid: 107 }, // #9 第 9 项：kill 返回 true 但进程仍在监听 → 不记账
        { port: 9250, pid: 108 }, // 段后跟本项目 id（<设备>/<项目 id>）→ 回收
      ]
      return {
        listListeners: async () => all.filter((item) => alive.has(item.pid)),
        processCwd: async (pid: number) => (
          pid === 101 ? ownCwd
            : pid === 102 ? '/Users/example/other-project'
              : pid === 105 ? foreignCwd
                : pid === 108 ? segmentCwd
                  : pid === 106 ? join(managedRoot, projectId, 't-4', 'site')
                    : pid === 107 ? join(managedRoot, projectId, 't-5', 'site')
                  : undefined
        ),
        kill: async (pid: number) => {
          killLog.push(pid)
          if (pid === 106) return false
          if (pid === 107) return true // 进程没有真的退出
          alive.delete(pid)
          return true
        },
      }
    }
    const killed: number[] = []
    const result = await reconcileOrphanListeners({
      runtime: makeRuntime(killed) as unknown as FakeRuntime,
      projects: [{ id: 'p1', envTemplate: { portPool: pool } }, { id: projectId }],
      tickets: [{ env: { status: 'active', requestedAt: 1, services: [{ name: 'web', port: 9252, pid: 103 }] } }],
      managedRoots: [managedRoot],
      mode: 'reclaim',
    })
    expect(result.reclaimed).toEqual([{ port: 9250, pid: 101, cwd: ownCwd }, { port: 9250, pid: 108, cwd: segmentCwd }])
    expect(result.warned.map((w) => w.pid).sort()).toEqual([102, 104, 105, 106, 107])
    expect(killed).toEqual([101, 106, 107, 108])
    expect(result.warned.find((w) => w.pid === 106)?.reason).toContain('kill 未确认')
    expect(result.warned.find((w) => w.pid === 107)?.reason).toContain('仍在监听')
    // report 模式：只告警。
    const report = await reconcileOrphanListeners({ runtime: makeRuntime([]) as unknown as FakeRuntime, projects: [{ id: 'p1', envTemplate: { portPool: pool } }, { id: projectId }], tickets: [], managedRoots: [managedRoot], mode: 'report' })
    expect(report.reclaimed).toEqual([])
    expect(report.warned.map((w) => w.reason)).toContain('对账处于 report 模式，只告警不回收')
    // #9 S-4：段后必须跟已知项目 id；未知项目 / 段后没有项目 id 的路径不算管理目录；不给项目清单时不做段匹配。
    expect(isUnderManagedRoot(join(managedRoot, 'a'), [managedRoot])).toBe(true)
    expect(isUnderManagedRoot(`${managedRoot}-other`, [managedRoot])).toBe(false)
    expect(isUnderManagedRoot(undefined, [managedRoot])).toBe(false)
    expect(isUnderManagedRoot('/x/.alflow-worktrees/alflow-workbench/p/t-1/site', [], ['p'])).toBe(true)
    expect(isUnderManagedRoot('/x/.alflow-worktrees/p/t-1/site', [], ['p'])).toBe(true)
    expect(isUnderManagedRoot('/x/.alflow-worktrees/alflow-workbench/p/t-1/site', [], ['other'])).toBe(false)
    expect(isUnderManagedRoot('/x/.alflow-worktrees/alflow-workbench/p/t-1/site', [])).toBe(false)
    expect(isUnderManagedRoot('/x/.alflow-worktrees/t-1/site', [], ['p'])).toBe(false)
    expect(poolPortsOf([{ id: 'a', envTemplate: { portPool: { from: 9250, count: 2 } } }, { id: 'b' }])).toEqual([9250, 9251])
    // 宿主入口：scanEnv → reconcileOrphanEnv 写 env 活动「回收孤儿进程」（只写 cwd 所属项目——审查 F6）+ incident。
    const otherProject = await service.createProject({ name: '别的项目' })
    const hostKilled: number[] = []
    const hostPhase = makeRuntime(hostKilled)
    const rt = Object.assign(new FakeRuntime({ t: clock.t }), {
      listListeners: hostPhase.listListeners,
      processCwd: hostPhase.processCwd,
      kill: hostPhase.kill,
    })
    service.setEnvRuntime(rt)
    service.setPaths({ root })
    await service.setProjectEnvTemplate(projectId, { portPool: pool })
    const scan = await service.scanEnv({ now: clock.t })
    expect(scan.orphans?.reclaimed.map((r) => r.pid)).toEqual([101, 108])
    expect(hostKilled).toContain(101)
    expect(hostKilled).toContain(108)
    const state = (await service.read()).state
    const reclaimActivities = state.activities.filter((a) => a.type === 'env' && a.text.includes('回收孤儿进程'))
    expect(reclaimActivities).toHaveLength(1)
    expect(reclaimActivities[0]!.projectId).toBe(projectId)
    expect(reclaimActivities[0]!.text).toContain('pid=101')
    expect(reclaimActivities[0]!.text).toContain('pid=108')
    // 未知项目的 pid=105、kill 未确认的 106 / 107 都不进任何项目的活动流；别的项目一条都没有。
    expect(reclaimActivities[0]!.text).not.toContain('pid=105')
    expect(state.activities.filter((a) => a.projectId === otherProject.id && a.type === 'env')).toHaveLength(0)
    // #9 D3：settings 白名单补 unboundRoundExpireMs / envReconcileMode——保存后重载仍在；非法值丢弃；report 模式只告警不杀。
    await service.updateSettings({ unboundRoundExpireMs: 60_000, envReconcileMode: 'report' })
    expect((await createStore(root).read()).state.settings).toMatchObject({ unboundRoundExpireMs: 60_000, envReconcileMode: 'report' })
    expect(sanitizeStore({ settings: { unboundRoundExpireMs: 60_000, envReconcileMode: 'report' } }).settings)
      .toEqual({ unboundRoundExpireMs: 60_000, envReconcileMode: 'report' })
    expect(sanitizeStore({ settings: { unboundRoundExpireMs: 1, envReconcileMode: 'kill' } }).settings).toBeUndefined()
    await expect(service.updateSettings({ unboundRoundExpireMs: 1 })).rejects.toMatchObject({ code: 'invalid_threshold' })
    await expect(service.updateSettings({ envReconcileMode: 'kill' as never })).rejects.toMatchObject({ code: 'invalid_threshold' })
    const reportKilled: number[] = []
    const reportPhase = makeRuntime(reportKilled)
    service.setEnvRuntime(Object.assign(new FakeRuntime({ t: clock.t }), {
      listListeners: reportPhase.listListeners,
      processCwd: reportPhase.processCwd,
      kill: reportPhase.kill,
    }))
    const reportScan = await service.scanEnv({ now: clock.t })
    expect(reportScan.orphans?.reclaimed).toEqual([])
    expect(reportKilled).toEqual([])
    expect(reportScan.orphans?.warned.some((w) => w.reason.includes('report 模式'))).toBe(true)
    await service.updateSettings({ unboundRoundExpireMs: null, envReconcileMode: null })
    expect((await createStore(root).read()).state.settings?.unboundRoundExpireMs).toBeUndefined()
  })

  it('AC-6-5（#9 QA-NEW-1）占位预览：worktree 顶层符号链接的真实目录算管理根（孤儿可回收）；未被本项目 worktree 链接的路径、指向 worktree 祖先的链接仍只告警', async () => {
    const pool = { from: 9260, count: 4 }
    const worktreesRoot = join(root, 'worktrees-root')
    const worktree = join(worktreesRoot, projectId, 't-1')
    const placeholder = join(root, 'placeholder-site') // <worktreesRoot>/../placeholder-site 的形状
    await mkdir(worktree, { recursive: true })
    await mkdir(placeholder, { recursive: true })
    await mkdir(join(root, 'someone-else', 'app'), { recursive: true })
    await symlink(placeholder, join(worktree, 'site'))
    await symlink(join(worktree, '..'), join(worktree, 'up')) // 指向祖先：不能把整层目录变成管理根
    // 进程 cwd（lsof / ps 看到的）是真实路径：macOS 的 /var → /private/var 会让逻辑路径与真实路径不同。
    const placeholderCwd = await realpath(placeholder)
    const foreignCwd = await realpath(join(root, 'someone-else', 'app'))
    const ancestorCwd = await realpath(join(worktreesRoot, projectId))
    await ticketAt('占位预览', 'req-review', (current) => {
      current.worktree = { path: worktree, branch: 'alflow/t-1', base: 'main' }
    })
    await service.setProjectEnvTemplate(projectId, { portPool: pool })
    const alive = new Set([201, 202, 203])
    const listeners = [
      { port: 9260, pid: 201 }, // cwd = 占位目录真实路径（被 worktree 的 site 链接）→ 回收
      { port: 9261, pid: 202 }, // cwd = 没被任何 worktree 链接的目录 → 只告警
      { port: 9262, pid: 203 }, // cwd = worktree 的祖先（被 up 链接指向，但不该收）→ 只告警
    ]
    const killed: number[] = []
    const rt = Object.assign(new FakeRuntime({ t: clock.t }), {
      listListeners: async () => listeners.filter((item) => alive.has(item.pid)),
      processCwd: async (pid: number) => (
        pid === 201 ? placeholderCwd : pid === 202 ? foreignCwd : ancestorCwd
      ),
      kill: async (pid: number) => {
        killed.push(pid)
        alive.delete(pid)
        return true
      },
    })
    service.setEnvRuntime(rt)
    service.setPaths({ root })
    const scan = await service.scanEnv({ now: clock.t })
    expect(scan.orphans?.reclaimed.map((r) => r.pid)).toEqual([201])
    expect(killed).toEqual([201])
    expect(scan.orphans?.warned.map((w) => w.pid).sort()).toEqual([202, 203])
    // 回收活动写进链接所属项目（不是别的项目）。
    const state = (await service.read()).state
    const reclaim = state.activities.filter((a) => a.type === 'env' && a.text.includes('回收孤儿进程'))
    expect(reclaim).toHaveLength(1)
    expect(reclaim[0]!.projectId).toBe(projectId)
    expect(reclaim[0]!.text).toContain('pid=201')
  })

  it('AC-6-5b（#9 P2-1）agent 在 worktree 顶层链接到白名单之外的任意外部目录 → 只告警不回收（reason 写明白名单）；占位预览形状仍回收', async () => {
    const pool = { from: 9270, count: 4 }
    const worktreesRoot = join(root, 'worktrees-root')
    const worktree = join(worktreesRoot, projectId, 't-1')
    const placeholder = join(root, 'placeholder-site') // <worktreesRoot>/../placeholder-site：仍在白名单内
    // 外部目录必须在**所有**允许父目录之外（worktrees 根的父目录 / repoPath/.dsh-worktrees / 宿主数据目录），
    // 所以单独 mkdtemp 一个与 root 平级的目录，而不是 root 下面的子目录。
    const external = await mkdtemp(join(tmpdir(), 'alflow-external-'))
    try {
      await mkdir(worktree, { recursive: true })
      await mkdir(placeholder, { recursive: true })
      await symlink(placeholder, join(worktree, 'site'))
      await symlink(external, join(worktree, 'evil')) // agent 自己 ln -s 出来的任意外部目录
      const placeholderCwd = await realpath(placeholder)
      const externalCwd = await realpath(external)
      await ticketAt('外部链接', 'req-review', (current) => {
        current.worktree = { path: worktree, branch: 'alflow/t-1', base: 'main' }
      })
      await service.setProjectEnvTemplate(projectId, { portPool: pool })
      const alive = new Set([301, 302])
      const listeners = [
        { port: 9270, pid: 301 }, // 占位预览（白名单内）→ 回收
        { port: 9271, pid: 302 }, // agent 链接的任意外部目录（白名单外）→ 只告警
      ]
      const killed: number[] = []
      const rt = Object.assign(new FakeRuntime({ t: clock.t }), {
        listListeners: async () => listeners.filter((item) => alive.has(item.pid)),
        processCwd: async (pid: number) => (pid === 301 ? placeholderCwd : externalCwd),
        kill: async (pid: number) => {
          killed.push(pid)
          alive.delete(pid)
          return true
        },
      })
      service.setEnvRuntime(rt)
      service.setPaths({ root })
      const scan = await service.scanEnv({ now: clock.t })
      expect(scan.orphans?.reclaimed.map((r) => r.pid)).toEqual([301])
      expect(killed).toEqual([301])
      const warned = scan.orphans?.warned.find((w) => w.pid === 302)
      expect(warned?.reason).toContain('允许范围')
      // 外部目录的监听不写进任何项目的回收活动。
      const state = (await service.read()).state
      const reclaim = state.activities.filter((a) => a.type === 'env' && a.text.includes('回收孤儿进程'))
      expect(reclaim).toHaveLength(1)
      expect(reclaim[0]!.text).toContain('pid=301')
      expect(reclaim[0]!.text).not.toContain('pid=302')
    } finally {
      await rm(external, { recursive: true, force: true })
    }
  })
})

// ───────────────────────── P1-7 多仓库 ─────────────────────────

describe('P1-7 多仓库：逐仓库 worktree / 合并 / 记录', () => {
  async function twoRepoProject(): Promise<{ primary: string; sub: string; subBare: string; project: string }> {
    const { bare: primaryBare } = await createBareRemote(root, 'primary')
    const { bare: subBare } = await createBareRemote(root, 'sub')
    const primary = join(root, 'checkouts', 'primary')
    const sub = join(root, 'checkouts', 'sub')
    await run('git', ['clone', '-q', primaryBare, primary])
    await run('git', ['clone', '-q', subBare, sub])
    for (const dir of [primary, sub]) {
      await git(dir, ['config', 'user.email', 't@t'])
      await git(dir, ['config', 'user.name', 't'])
    }
    const project = await service.createProject({ name: '双仓库项目', repoPath: primary, defaultWorkflowId: 't-p1-merge' })
    await store.update((state) => {
      state.projects.find((p) => p.id === project.id)!.repositories = [
        { id: 'sub', name: 'sub-repo', relativePath: 'sub-repo', repoPath: sub, baseBranch: 'main' },
      ]
    })
    return { primary, sub, subBare, project: project.id }
  }

  it('AC-7-1 项目登记 2 个仓库：prepare_worktree 后两个仓库各有 alflow/t-<n> worktree，子仓库嵌套在主 worktree 的 <mountPath> 且已写入 info/exclude；TaskEnvelope.repositories 长度 = 2 且均含 base', async () => {
    const { primary, sub, project } = await twoRepoProject()
    const ticket = await service.createTicket({ projectId: project, title: '多仓库', creatorSessionId: 'main-1' })
    const r = await service.prepareWorktree(ticket.id, undefined, { syncBase: true })
    expect(r.repositories).toHaveLength(2)
    expect(r.repositories.map((x) => x.id).sort()).toEqual(['primary', 'sub'])
    const current = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(current.worktree?.branch).toBe(`alflow/t-${ticket.number}`)
    expect(current.repositoryWorktrees?.sub).toMatchObject({ branch: `alflow/t-${ticket.number}`, baseSource: 'origin' })
    expect(current.repositoryWorktrees!.sub!.path).toBe(join(current.worktree!.path, 'sub-repo'))
    expect((await run('git', ['worktree', 'list'], { cwd: sub })).stdout).toContain(current.repositoryWorktrees!.sub!.path)
    // 主仓库共享 gitdir 的 info/exclude 排除了嵌套目录。
    const commonDir = (await git(primary, ['rev-parse', '--git-common-dir']))
    const exclude = await readFile(join(primary, commonDir, 'info', 'exclude'), 'utf8')
    expect(exclude).toContain('/sub-repo')
    // TaskEnvelope 列出全部仓库且带 base。
    await store.update((state) => { state.obligations = [] })
    const d = await service.dispatch({ ticketId: ticket.id, nodeId: 'dev', orchestratorSessionId: 'main-1', actor: 'host' })
    expect(d.task.context.repositories).toHaveLength(2)
    for (const repo of d.task.context.repositories!) {
      expect(repo.base).toBeTruthy()
      expect(repo.baseCommit).toMatch(/^[0-9a-f]{7,12}$/)
    }
    expect(d.task.context.repositories!.find((x) => x.id === 'sub')?.worktreePath).toBe(current.repositoryWorktrees!.sub!.path)
    // 幂等：再次 prepare 复用。
    const again = await service.prepareWorktree(ticket.id, undefined, { syncBase: true })
    expect(again.reused).toBe(true)
    expect(again.repositories).toHaveLength(2)
  })


  it('AC-7-1c（审查 R2-4 / R2-3）嵌套 mountPath 穿过未跟踪符号链接落到主 worktree 外 → invalid_mount_path 且不建；不存在的中间目录可建；sibling 残留目录 → mount_path_conflict 且指引按布局给、绝不 rm', async () => {
    const { primary, sub, project } = await twoRepoProject()
    const bindingOf = (state: any) => state.projects.find((p: any) => p.id === project).repositories[0]
    const subWorktrees = async () => (await run('git', ['worktree', 'list', '--porcelain'], { cwd: sub })).stdout
    const outside = join(root, 'outside-main-worktree')
    await mkdir(outside, { recursive: true })
    const ticket = await service.createTicket({ projectId: project, title: '符号链接逃逸', creatorSessionId: 'main-1' })
    // 先让子仓库跳过，建出主 worktree；tmpdir 在 macOS 上本身经 /var → /private/var 符号链接，顺带证明按 realpath 比较不会误伤。
    await store.update((state) => { bindingOf(state).repoPath = undefined })
    await service.prepareWorktree(ticket.id, undefined, { syncBase: true })
    const current = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    await symlink(outside, join(current.worktree!.path, 'link'))
    await store.update((state) => { Object.assign(bindingOf(state), { repoPath: sub, mountPath: 'link/sub-repo' }) })
    const before = await subWorktrees()
    await expect(service.prepareWorktree(ticket.id, undefined, { syncBase: true })).rejects.toMatchObject({ code: 'invalid_mount_path', status: 422 })
    await expect(service.prepareWorktree(ticket.id, undefined, { syncBase: true })).rejects.toMatchObject({ message: expect.stringContaining('符号链接') })
    expect(await readdir(outside)).toEqual([])
    expect(await subWorktrees()).toBe(before)
    expect((await service.read()).state.tickets.find((t) => t.id === ticket.id)?.repositoryWorktrees?.sub).toBeUndefined()
    // 挂载目标的父目录还不存在（new/deep）：向上取到主 worktree 的 realpath，允许创建。
    await store.update((state) => { bindingOf(state).mountPath = 'new/deep/sub-repo' })
    const ok = await service.prepareWorktree(ticket.id, undefined, { syncBase: true })
    expect(ok.repositories.map((x) => x.id).sort()).toEqual(['primary', 'sub'])
    expect(ok.repositories.find((x) => x.id === 'sub')?.path).toBe(join(current.worktree!.path, 'new', 'deep', 'sub-repo'))
    expect(await isWorktree(sub, ok.repositories.find((x) => x.id === 'sub')!.path)).toBe(true)
    // sibling 布局：管理目录下有上次残留的目录（不是本仓库 worktree）→ 同样拒绝、绝不 rm，文案不再让改 mountPath。
    await store.update((state) => { Object.assign(bindingOf(state), { layout: 'sibling', mountPath: 'link' }) })
    const siblingTicket = await service.createTicket({ projectId: project, title: 'sibling 残留', creatorSessionId: 'main-1' })
    // 先让子仓库跳过、建出主 worktree（否则默认路径的清理会先清掉整个 t-<n> 目录），再在 sibling 目标位置放入残留目录。
    await store.update((state) => { bindingOf(state).repoPath = undefined })
    await service.prepareWorktree(siblingTicket.id, undefined, { syncBase: true })
    const siblingDir = join(primary, '.dsh-worktrees', 'alflow-workbench', project, `t-${siblingTicket.number}-sub`)
    await mkdir(siblingDir, { recursive: true })
    await writeFile(join(siblingDir, 'leftover.txt'), 'keep me\n')
    await store.update((state) => { bindingOf(state).repoPath = sub })
    const siblingBefore = await subWorktrees()
    await expect(service.prepareWorktree(siblingTicket.id, undefined, { syncBase: true })).rejects.toMatchObject({ code: 'mount_path_conflict', status: 409 })
    await expect(service.prepareWorktree(siblingTicket.id, undefined, { syncBase: true })).rejects.toMatchObject({
      message: expect.stringMatching(/残留.*手动删除/s),
    })
    expect(await readFile(join(siblingDir, 'leftover.txt'), 'utf8')).toBe('keep me\n')
    expect(await subWorktrees()).toBe(siblingBefore)
    // 嵌套布局的文案仍指向 mountPath（与 sibling 区分）：新票先建主 worktree，再放一个只有未跟踪文件的挂载目录。
    await store.update((state) => { Object.assign(bindingOf(state), { layout: 'nested', mountPath: 'vendor-leftover', repoPath: undefined }) })
    const nestedTicket = await service.createTicket({ projectId: project, title: 'nested 残留', creatorSessionId: 'main-1' })
    await service.prepareWorktree(nestedTicket.id, undefined, { syncBase: true })
    const nestedCurrent = (await service.read()).state.tickets.find((t) => t.id === nestedTicket.id)!
    await mkdir(join(nestedCurrent.worktree!.path, 'vendor-leftover'), { recursive: true })
    await writeFile(join(nestedCurrent.worktree!.path, 'vendor-leftover', 'notes.md'), 'keep\n')
    await store.update((state) => { bindingOf(state).repoPath = sub })
    await expect(service.prepareWorktree(nestedTicket.id, undefined, { syncBase: true })).rejects.toMatchObject({
      code: 'mount_path_conflict',
      message: expect.stringContaining('mountPath'),
    })
    expect(await readFile(join(nestedCurrent.worktree!.path, 'vendor-leftover', 'notes.md'), 'utf8')).toBe('keep\n')
  })

  it('AC-7-1d（#9 D1）sibling 与主 worktree 并列：主 worktree git status 干净、alflow_commit_worktree 默认模式不产生 160000 gitlink；历史落在主 worktree 内的子仓库 worktree 复用时补主仓 exclude', async () => {
    const { primary, sub, project } = await twoRepoProject()
    const bindingOf = (state: any) => state.projects.find((p: any) => p.id === project).repositories[0]
    await store.update((state) => { Object.assign(bindingOf(state), { layout: 'sibling', mountPath: 'docs' }) })
    const ticket = await service.createTicket({ projectId: project, title: 'sibling gitlink', creatorSessionId: 'main-1' })
    const prepared = await service.prepareWorktree(ticket.id, undefined, { syncBase: true })
    const current = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    const primaryPath = current.worktree!.path
    const siblingPath = prepared.repositories.find((x) => x.id === 'sub')!.path
    // 并列：不在主 worktree 里。
    expect(siblingPath).toBe(join(primary, '.dsh-worktrees', 'alflow-workbench', project, `t-${ticket.number}-sub`))
    expect(siblingPath.startsWith(`${primaryPath}/`)).toBe(false)
    expect(await isWorktree(sub, siblingPath)).toBe(true)
    expect(await git(primaryPath, ['status', '--porcelain'])).toBe('')
    // 主 worktree 有改动时默认模式提交：提交里没有 160000 gitlink。
    await writeFile(join(primaryPath, 'primary.txt'), 'primary change\n')
    const tools = register()
    const committed = await tools.registered.get('alflow_commit_worktree')!.execute({ ticketId: ticket.id, message: 'feat(primary): change' }, exec('main-1'))
    expect(committed.ok, JSON.stringify(committed)).toBe(true)
    expect(await git(primaryPath, ['ls-tree', '-r', 'HEAD'])).not.toContain('160000')
    expect(await git(primaryPath, ['status', '--porcelain'])).toBe('')
    // 历史记录：子仓库 worktree 落在主 worktree 内（旧的 sibling 路径 / 嵌套布局）→ 复用时补主仓 exclude，主 worktree 恢复干净。
    const legacy = await service.createTicket({ projectId: project, title: '历史 sibling', creatorSessionId: 'main-1' })
    await store.update((state) => { Object.assign(bindingOf(state), { layout: 'nested', mountPath: 'legacy-sub' }) })
    const legacyPrepared = await service.prepareWorktree(legacy.id, undefined, { syncBase: true })
    const legacyCurrent = (await service.read()).state.tickets.find((t) => t.id === legacy.id)!
    const legacyPath = legacyPrepared.repositories.find((x) => x.id === 'sub')!.path
    expect(legacyPath).toBe(join(legacyCurrent.worktree!.path, 'legacy-sub'))
    const commonDir = await git(primary, ['rev-parse', '--git-common-dir'])
    const excludePath = join(primary, commonDir, 'info', 'exclude')
    const before = await readFile(excludePath, 'utf8')
    expect(before).toContain('/legacy-sub')
    await writeFile(excludePath, before.split('\n').filter((line) => line !== '/legacy-sub').join('\n'))
    expect(await git(legacyCurrent.worktree!.path, ['status', '--porcelain'])).toContain('?? legacy-sub/')
    await service.prepareWorktree(legacy.id, undefined, { syncBase: true })
    expect(await readFile(excludePath, 'utf8')).toContain('/legacy-sub')
    expect(await git(legacyCurrent.worktree!.path, ['status', '--porcelain'])).toBe('')
  })

  it('AC-7-1e（#9 S-3）mountPath 含控制字符（换行 / 回车 / NUL）→ invalid_mount_path，准备阶段在任何副作用之前拒绝', async () => {
    for (const mountPath of ['a\nb', 'a\r/b', 'sub\u0000repo', 'docs\n/evil']) {
      expect(() => normalizeMountPath({ name: 'sub', mountPath }), mountPath).toThrow(/控制字符/)
    }
    expect(normalizeMountPath({ name: 'sub', mountPath: ' vendor/sub ' })).toBe('vendor/sub')
    const { project } = await twoRepoProject()
    const bindingOf = (state: any) => state.projects.find((p: any) => p.id === project).repositories[0]
    await store.update((state) => { Object.assign(bindingOf(state), { mountPath: 'evil\n/pattern' }) })
    const ticket = await service.createTicket({ projectId: project, title: '控制字符', creatorSessionId: 'main-1' })
    await expect(service.prepareWorktree(ticket.id, undefined, { syncBase: true })).rejects.toMatchObject({ code: 'invalid_mount_path', status: 422 })
    expect((await service.read()).state.tickets.find((t) => t.id === ticket.id)?.worktree).toBeUndefined()
  })

  it('AC-7-2 子仓库本地 main 落后 origin 1 个提交：其 syncWarning 含「落后 1 个提交」，主仓库不受影响', async () => {
    const { primary, sub, subBare } = await twoRepoProject()
    // 另一台「设备」把 sub 推进一步：本地 sub main 落后 origin 1 个提交。
    const other = join(root, 'other-device', 'sub')
    await run('git', ['clone', '-q', subBare, other])
    await git(other, ['config', 'user.email', 't@t'])
    await git(other, ['config', 'user.name', 't'])
    await writeFile(join(other, 'remote-change.txt'), 'from other device\n')
    await git(other, ['add', '.'])
    await git(other, ['commit', '-qm', 'sub: 1.36.29 release'])
    await git(other, ['push', '-q', 'origin', 'main'])
    const project = (await service.read()).state.projects.find((p) => p.repositories?.some((r) => r.repoPath === sub))!
    const ticket = await service.createTicket({ projectId: project.id, title: '基线落后', creatorSessionId: 'main-1' })
    const r = await service.prepareWorktree(ticket.id, undefined, { syncBase: true })
    const subInfo = r.repositories.find((x) => x.id === 'sub')!
    const primaryInfo = r.repositories.find((x) => x.id === 'primary')!
    expect(subInfo.baseSource).toBe('origin')
    expect(subInfo.baseBehind).toBe(1)
    expect(subInfo.syncWarning).toContain('落后 1 个提交')
    expect(primaryInfo.syncWarning ?? '').not.toContain('落后')
    expect(primary).toBeTruthy()
    const current = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(current.repositoryWorktrees?.sub).toMatchObject({ baseSource: 'origin', baseBehind: 1 })
    // 子仓库 worktree 从 origin 最新开始（包含远端那次提交）。
    expect(await git(current.repositoryWorktrees!.sub!.path, ['log', '-1', '--format=%s'])).toBe('sub: 1.36.29 release')
  })

  it('AC-7-3 merge_check 返回逐仓库结果；alflow_merge 后 repositoryMerges 对两个仓库各有 mergedRev / pushed / backupRef，主仓库 mergedRev 与主仓库 merge commit 一致', async () => {
    const { primary, sub, project } = await twoRepoProject()
    const ticket = await service.createTicket({ projectId: project, title: '多仓库合并', creatorSessionId: 'main-1' })
    await service.prepareWorktree(ticket.id, undefined, { syncBase: true })
    const current = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    await writeFile(join(current.worktree!.path, 'primary.txt'), 'primary change\n')
    await git(current.worktree!.path, ['add', '.'])
    await git(current.worktree!.path, ['commit', '-qm', 'feat(primary): change'])
    await writeFile(join(current.repositoryWorktrees!.sub!.path, 'sub.txt'), 'sub change\n')
    await git(current.repositoryWorktrees!.sub!.path, ['add', '.'])
    await git(current.repositoryWorktrees!.sub!.path, ['commit', '-qm', 'feat(sub): change'])
    await store.update((state) => {
      const t = state.tickets.find((x) => x.id === ticket.id)!
      t.status = 'merge'
      state.obligations = []
    })
    const check = await service.mergeCheck(ticket.id)
    expect(check.repositories.map((r) => r.repositoryId)).toEqual(['primary', 'sub'])
    expect(check.repositories.every((r) => r.ok)).toBe(true)
    const merged = await service.merge(ticket.id, 'no-ff')
    expect(merged.merged).toBe(true)
    expect(merged.allMerged).toBe(true)
    expect(merged.partial).toBeUndefined()
    expect(merged.repositories.map((r) => r.repositoryId)).toEqual(['primary', 'sub'])
    expect(merged.repositories.every((r) => r.merged && r.backupRef)).toBe(true)
    const after = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(Object.keys(after.repositoryMerges!).sort()).toEqual(['sub'])
    expect(after.repositoryMerges!.sub!.mergedRev).toBe(merged.repositories.find((r) => r.repositoryId === 'sub')!.mergedCommit)
    expect(after.repositoryMerges!.sub!.backupRef).toMatch(/^refs\/alflow\/pre-merge\//)
    expect(after.mergedRev).toBe(merged.repositories.find((r) => r.repositoryId === 'primary')!.mergedCommit)
    // 两个仓库的主干都包含了任务分支。
    expect(await git(primary, ['log', '-3', '--format=%s'])).toContain('feat(primary): change')
    expect(await git(sub, ['log', '-3', '--format=%s'])).toContain('feat(sub): change')
    // 补录（repositoryId=sub）：手工 --no-ff 合并子仓库后记到 repositoryMerges.sub。
    const tools = register(false)
    const recorded = await tools.registered.get('alflow_record_merge')!.execute({ ticketId: ticket.id, commit: after.repositoryMerges!.sub!.mergedRev, summary: '补录', repositoryId: 'sub' }, exec())
    expect(recorded.ok).toBe(true)
    expect(recorded.ticket.repositoryMerges.sub.mergedRev).toBe(after.repositoryMerges!.sub!.mergedRev)
  })

  it('AC-7-3b 手工补录关联仓库合并（没有备份 ref）：repositoryMerges[sub] 不写空 backupRef，经 sanitizeStore 与 store 重载后仍完整保留', async () => {
    const { sub, project } = await twoRepoProject()
    const ticket = await service.createTicket({ projectId: project, title: '补录持久化', creatorSessionId: 'main-1' })
    await service.prepareWorktree(ticket.id, undefined, { syncBase: true })
    const current = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    const subWorktree = current.repositoryWorktrees!.sub!
    await writeFile(join(subWorktree.path, 'sub.txt'), 'sub change\n')
    await git(subWorktree.path, ['add', '.'])
    await git(subWorktree.path, ['commit', '-qm', 'feat(sub): manual merge me'])
    // main 手工在子仓库主干 --no-ff 合并并推送（没走 alflow_merge，所以没有 refs/alflow/pre-merge 备份）。
    await git(sub, ['merge', '--no-ff', '-q', '-m', `merge: ${subWorktree.branch}`, subWorktree.branch])
    await git(sub, ['push', '-q', 'origin', 'main'])
    const mergeCommit = await git(sub, ['rev-parse', 'HEAD'])
    const tools = register(false)
    const recorded = await tools.registered.get('alflow_record_merge')!.execute({ ticketId: ticket.id, commit: mergeCommit, summary: '手工 --no-ff 合并子仓库', repositoryId: 'sub' }, exec())
    expect(recorded.ok, JSON.stringify(recorded)).toBe(true)
    expect(recorded.ticket.repositoryMerges.sub).toMatchObject({ mergedRev: mergeCommit, pushed: true })
    expect(recorded.ticket.repositoryMerges.sub.backupRef).toBeUndefined()
    // 每次落盘都会过 sanitizeStore：没有 backupRef 的记录不能再被整条丢掉。
    const sanitized = sanitizeStore(JSON.parse(JSON.stringify((await service.read()).state)))
    expect(sanitized.tickets.find((t) => t.id === ticket.id)?.repositoryMerges?.sub).toMatchObject({ mergedRev: mergeCommit, pushed: true })
    // 重载磁盘上的 store（新实例）后记录仍在；带备份 ref 的记录照旧保留 backupRef。
    const reloaded = (await createStore(root).read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(reloaded.repositoryMerges?.sub).toEqual(recorded.ticket.repositoryMerges.sub)
    expect(reloaded.repositoryMerges!.sub!.mergedAt).toBe(recorded.ticket.repositoryMerges.sub.mergedAt)
    const withBackup = sanitizeStore({
      ...JSON.parse(JSON.stringify((await service.read()).state)),
      tickets: (await service.read()).state.tickets.map((t) =>
        (t.id === ticket.id ? { ...t, repositoryMerges: { sub: { mergedRev: mergeCommit, mergedAt: 1, pushed: false, backupRef: 'refs/alflow/pre-merge/t-1-1' } } } : t),
      ),
    })
    expect(withBackup.tickets.find((t) => t.id === ticket.id)?.repositoryMerges?.sub).toEqual({ mergedRev: mergeCommit, mergedAt: 1, pushed: false, backupRef: 'refs/alflow/pre-merge/t-1-1' })
  })

  it('AC-7-4 第 2 个仓库预演冲突：merge 在第 2 个仓库前停止，第 1 个仓库保持已合并并记录，返回逐仓库状态，不自动回滚', async () => {
    const { primary, sub, project } = await twoRepoProject()
    const ticket = await service.createTicket({ projectId: project, title: '第二个仓库冲突', creatorSessionId: 'main-1' })
    await service.prepareWorktree(ticket.id, undefined, { syncBase: true })
    const current = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    await writeFile(join(current.worktree!.path, 'primary.txt'), 'primary change\n')
    await git(current.worktree!.path, ['add', '.'])
    await git(current.worktree!.path, ['commit', '-qm', 'feat(primary): change'])
    // 子仓库：任务分支与主干改同一行 → 冲突。
    await writeFile(join(current.repositoryWorktrees!.sub!.path, 'README.md'), 'task version\n')
    await git(current.repositoryWorktrees!.sub!.path, ['add', '.'])
    await git(current.repositoryWorktrees!.sub!.path, ['commit', '-qm', 'feat(sub): conflicting'])
    await git(sub, ['pull', '-q', 'origin', 'main']).catch(() => undefined)
    await writeFile(join(sub, 'README.md'), 'main version\n')
    await git(sub, ['add', '.'])
    await git(sub, ['commit', '-qm', 'main: conflicting'])
    await store.update((state) => {
      const t = state.tickets.find((x) => x.id === ticket.id)!
      t.status = 'merge'
      state.obligations = []
    })
    const check = await service.mergeCheck(ticket.id)
    expect(check.repositories.find((r) => r.repositoryId === 'primary')?.ok).toBe(true)
    expect(check.repositories.find((r) => r.repositoryId === 'sub')?.conflictFiles).toContain('README.md')
    // force 越过 warning 后：第 1 个合并，第 2 个冲突中止；不自动回滚第 1 个。
    const merged = await service.merge(ticket.id, 'no-ff', { force: true })
    expect(merged.repositories[0]).toMatchObject({ repositoryId: 'primary', merged: true })
    expect(merged.repositories[1]).toMatchObject({ repositoryId: 'sub', merged: false, conflictFiles: ['README.md'] })
    // 审查 F10：顶层 merged=true 只代表主仓库；allMerged=false + partial=true 提醒调用方还有仓库没合。
    expect(merged.merged).toBe(true)
    expect(merged.allMerged).toBe(false)
    expect(merged.partial).toBe(true)
    const after = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(after.mergedRev).toBe(merged.repositories[0]!.mergedCommit)
    expect(after.repositoryMerges?.sub).toBeUndefined()
    expect(await git(primary, ['log', '-3', '--format=%s'])).toContain('feat(primary): change')
    expect(await git(sub, ['log', '-3', '--format=%s'])).not.toContain('feat(sub): conflicting')
    expect(await git(sub, ['log', '-1', '--format=%s'])).toBe('main: conflicting')
  })

  it('AC-7-5 子代理在嵌套 worktree 修改文件后 alflow_commit_worktree(repositoryId=<sub>) 返回该仓库的 SHA', async () => {
    const { sub, project } = await twoRepoProject()
    const ticket = await service.createTicket({ projectId: project, title: '子仓库提交', creatorSessionId: 'main-1' })
    await service.prepareWorktree(ticket.id, undefined, { syncBase: true })
    await store.update((state) => {
      const t = state.tickets.find((x) => x.id === ticket.id)!
      t.status = 'dev'
      t.nodeSessions = { dev: { agentName: `t-${ticket.number}-dev-1`, sessionId: 'dev-sub', startedAt: clock.t, round: 1, state: 'running' } }
      state.obligations = []
    })
    const current = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    await writeFile(join(current.repositoryWorktrees!.sub!.path, 'feature.ts'), 'export const x = 1\n')
    const tools = register()
    const r = await tools.registered.get('alflow_commit_worktree')!.execute({ ticketId: ticket.id, message: 'feat(sub): feature', repositoryId: 'sub' }, exec('dev-sub'))
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(r.repositoryId).toBe('sub')
    expect(r.branch).toBe(`alflow/t-${ticket.number}`)
    expect(await git(current.repositoryWorktrees!.sub!.path, ['rev-parse', 'HEAD'])).toBe(r.commit)
    expect(await git(current.repositoryWorktrees!.sub!.path, ['log', '-1', '--format=%s'])).toBe('feat(sub): feature')
    // 缺省 repositoryId 仍是主仓库；主仓库无改动 → nothing_to_commit。
    const primaryTry = await tools.registered.get('alflow_commit_worktree')!.execute({ ticketId: ticket.id, message: 'x' }, exec('dev-sub'))
    expect(primaryTry.error.code).toBe('nothing_to_commit')
    // 未登记的仓库 id 拒绝。
    const unknown = await tools.registered.get('alflow_commit_worktree')!.execute({ ticketId: ticket.id, message: 'x', repositoryId: 'nope' }, exec('dev-sub'))
    expect(unknown.error.code).toBe('repository_not_found')
    expect(sub).toBeTruthy()
  })
})

// ───────────────────────── P1-8 自动派发开关与认领 ─────────────────────────

describe('P1-8 建票不自动派发；恢复派发前先认领', () => {
  it('AC-8-1 create_subtask(autoDispatch=false)：之后 3 个 worker 周期内无 dispatch 工作项、无环境租约；main 调 alflow_dispatch 后立即排入并正常派发', async () => {
    const parent = await service.createTicket({ projectId, title: '父任务', creatorSessionId: 'main-1', autoDispatch: false })
    const tools = register()
    const created = await tools.registered.get('alflow_create_subtask')!.execute({ parentTicketId: parent.id, title: '不自动派发的子任务', autoDispatch: false }, exec())
    expect(created.ok).toBe(true)
    const child = created.ticket
    expect(child.autoDispatch).toBe(false)
    const items = (await service.read()).state.obligations!.filter((o) => o.ticketId === child.id)
    expect(items.filter((o) => o.kind === 'dispatch')).toHaveLength(0)
    const { subagents, activations } = fakeSub()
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
    for (let i = 0; i < 3; i++) await worker.runOnce(1)
    expect(activations).toHaveLength(0)
    expect((await service.read()).state.obligations!.filter((o) => o.ticketId === child.id && o.kind === 'dispatch')).toHaveLength(0)
    expect((await service.read()).state.tickets.find((t) => t.id === child.id)?.env).toBeUndefined()
    // 显式派发：恢复自动派发并排队。
    const dispatched = await tools.registered.get('alflow_dispatch')!.execute({ ticketId: child.id, nodeId: 'req-review' }, exec())
    expect(dispatched.queued).toBe(true)
    expect((await service.read()).state.tickets.find((t) => t.id === child.id)?.autoDispatch).toBeUndefined()
    await worker.runOnce(1)
    worker.dispose()
    expect(activations).toHaveLength(1)
  })

  it('AC-8-2 父会话 catalog 中存在同票存活且未绑定的子代理：唯一命中 → 绑定该会话不新开；2 个候选 → 不新开，生成 decision 项', async () => {
    const parent = await service.createTicket({ projectId, title: '父任务2', creatorSessionId: 'main-1', autoDispatch: false })
    const child = await service.createTicket({ projectId, title: '认领子任务', parentId: parent.id })
    // 唯一候选：main 手动起的 t-<n>-dev-backend-x。
    const descendants = [{ id: 'manual-child-1', kind: 'child' as const, name: `t-${child.number}-req-review-x` }]
    const { subagents, activations } = fakeSub({ descendants })
    const agents = { get: (id: string) => (id === 'main-1' ? parentAgent(id) : id === 'manual-child-1' ? parentAgent(id, 'running') : undefined) }
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => agents,
      getSessionController: () => ({ resolveAgent: async () => ({ agent: parentAgent('main-1') }) }),
      getSubagents: () => subagents,
      now: () => clock.t,
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
    await worker.runOnce(1)
    expect(activations).toHaveLength(0)
    let current = (await service.read()).state.tickets.find((t) => t.id === child.id)!
    expect(current.nodeSessions?.['req-review']?.sessionId).toBe('manual-child-1')
    expect(current.waitReason).toBeUndefined()
    // 两个候选：不新开，转 decision。
    const child2 = await service.createTicket({ projectId, title: '认领子任务 2', parentId: parent.id })
    await store.update((state) => { state.inbox = [] })
    const two = [{ id: 'cand-a', kind: 'child' as const, name: `t-${child2.number}-req-review-a` }, { id: 'cand-b', kind: 'child' as const, name: `t-${child2.number}-req-review-b` }]
    subagents.listDescendants = async () => two
    const worker2 = createWorkObligationWorker({
      service,
      getAgents: () => ({ get: (id: string) => (id === 'main-1' ? parentAgent(id) : id.startsWith('cand-') ? parentAgent(id, 'running') : undefined) }),
      getSessionController: () => ({ resolveAgent: async () => ({ agent: parentAgent('main-1') }) }),
      getSubagents: () => subagents,
      now: () => clock.t,
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
    await worker2.runOnce(1)
    worker2.dispose()
    worker.dispose()
    expect(activations).toHaveLength(0)
    current = (await service.read()).state.tickets.find((t) => t.id === child2.id)!
    // 轮次已落盘但保持未绑定（没有新开子代理）。
    expect(current.nodeSessions?.['req-review']).toMatchObject({ sessionId: '', state: 'running' })
    expect(current.waitReason).toBe('waiting_human')
    const inbox = (await service.read()).state.inbox!.find((e) => e.ticketId === child2.id && e.type === 'user_action_required')
    expect(inbox?.detail).toContain('2 个未绑定的存活子代理')
    // claimExistingChild 纯函数：已绑定的会话不算候选。
    const taken = await claimExistingChild({
      service,
      subagents: { listDescendants: async () => [{ id: 'manual-child-1', kind: 'child', name: `t-${child.number}-req-review-x` }] },
      agents: { get: () => parentAgent('manual-child-1', 'running') },
      ticket: (await service.read()).state.tickets.find((t) => t.id === child.id),
      nodeId: 'req-review',
      now: clock.t,
    })
    expect(taken).toBeUndefined()
    // 审查 F8：同票其它节点存活但未绑定的子代理（t-<n>-dev-backend-x）不是 req-review 的候选；
    // 只有节点段匹配时才会被认领。
    const crossNode = await claimExistingChild({
      service,
      subagents: { listDescendants: async () => [{ id: 'other-node-child', kind: 'child', name: `t-${child2.number}-dev-backend-x` }] },
      agents: { get: () => parentAgent('other-node-child', 'running') },
      ticket: (await service.read()).state.tickets.find((t) => t.id === child2.id),
      nodeId: 'req-review',
      now: clock.t,
    })
    expect(crossNode).toBeUndefined()
    await store.update((state) => {
      const t = state.tickets.find((x) => x.id === child2.id)!
      t.nodeSessions!['dev-backend'] = { agentName: `t-${child2.number}-dev-backend-1`, sessionId: '', startedAt: clock.t, round: 1, state: 'running' }
    })
    const sameNode = await claimExistingChild({
      service,
      subagents: { listDescendants: async () => [{ id: 'other-node-child', kind: 'child', name: `t-${child2.number}-dev-backend-x` }] },
      agents: { get: () => parentAgent('other-node-child', 'running') },
      ticket: (await service.read()).state.tickets.find((t) => t.id === child2.id),
      nodeId: 'dev-backend',
      now: clock.t,
    })
    expect(sameNode).toMatchObject({ bound: true, sessionId: 'other-node-child' })
    // 审查 R2-6：嵌套布局下在子仓库 worktree（或其子目录）里工作的兜底子代理，cwd 不等于主 worktree 也能按路径认领；
    // cwd 落在主 worktree 与关联仓库 worktree 之外、名字也不匹配 → 不认领。
    await store.update((state) => {
      const t = state.tickets.find((x) => x.id === child.id)!
      t.worktree = { path: join(root, 'managed', 'primary-wt'), branch: `alflow/t-${child.number}`, base: 'main' }
      t.repositoryWorktrees = { sub: { path: join(root, 'managed', 'primary-wt', 'dsh-workbench'), branch: `alflow/t-${child.number}`, base: 'main' } }
      t.nodeSessions = { 'dev-backend': { agentName: `t-${child.number}-dev-backend-1`, sessionId: '', startedAt: clock.t, round: 1, state: 'running' } }
    })
    const nestedAgent = (cwd: string): AgentLike => ({ ...parentAgent('nested-child', 'running'), session: { header: { cwd } } })
    const nestedEntry = { id: 'nested-child', kind: 'child' as const, name: 'main 手动兜底起的子代理' }
    const childTicket = (await service.read()).state.tickets.find((t) => t.id === child.id)
    const outside = await claimExistingChild({
      service,
      subagents: { listDescendants: async () => [nestedEntry] },
      agents: { get: () => nestedAgent(root) },
      ticket: childTicket,
      nodeId: 'dev-backend',
      now: clock.t,
    })
    expect(outside).toBeUndefined()
    const nested = await claimExistingChild({
      service,
      subagents: { listDescendants: async () => [nestedEntry] },
      agents: { get: () => nestedAgent(join(root, 'managed', 'primary-wt', 'dsh-workbench', 'workbench', 'src')) },
      ticket: childTicket,
      nodeId: 'dev-backend',
      now: clock.t,
    })
    expect(nested).toMatchObject({ bound: true, sessionId: 'nested-child' })
    expect((await service.read()).state.tickets.find((t) => t.id === child.id)?.nodeSessions?.['dev-backend']?.sessionId).toBe('nested-child')
  })
})

function fakeSub(opts: { descendants?: Array<{ id: string; kind: 'child' | 'diagnostic'; name: string }>; failWith?: Error } = {}) {
  const activations: Parameters<NonNullable<SubagentsLike['startActivation']>>[0][] = []
  const subagents: SubagentsLike = {
    async listDescendants() { return opts.descendants ?? [] },
    async startActivation(spec) {
      activations.push(spec)
      if (opts.failWith) throw opts.failWith
      return { childId: `child-${activations.length}`, name: spec.name ?? 'x', messageId: 'm', result: Promise.resolve({}), dispose: async () => undefined }
    },
  }
  return { subagents, activations }
}
