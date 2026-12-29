// #55 R2：替代证据放行策略（节点 > 项目 > 默认 ask）——宿主推进 / 进入用户验收 / 用户本人验收三处门禁。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { Ticket, WorkflowDef } from '../src/domain/types'
import { createWorkObligationWorker } from '../src/host/work-obligation-worker'
import type { AgentLike, SubagentsLike } from '../src/host/platform-services'
import { git, initGitRepository } from './helpers/git-fixture'

const flow: WorkflowDef = {
  templateId: 't-evidence',
  name: 'evidence flow',
  version: '1',
  steps: [
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'qa', title: '功能测试', assigneeRole: 'tester', gate: true, requiresPreview: true, evidence: 'qa' },
    { id: 'user-acceptance', title: '待用户验收', gate: true, approvalBy: 'user' },
    { id: 'merge', title: '代码合并', assigneeRole: 'developer' },
  ],
  edges: [{ from: 'dev', to: 'qa' }, { from: 'qa', to: 'user-acceptance' }, { from: 'user-acceptance', to: 'merge' }],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string
let repo: string
let clock: { t: number }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-evidence-'))
  store = createStore(root)
  clock = { t: Date.now() }
  service = new WorkbenchService(store, () => clock.t)
  await service.importWorkflow(flow)
  repo = join(root, 'repo')
  await initGitRepository(repo)
  projectId = (await service.createProject({ name: 'P', repoPath: repo, defaultWorkflowId: 't-evidence' })).id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const parentAgent = (id: string): AgentLike => ({ id, status: 'idle', steer() {}, followup() {} })

function makeWorker() {
  const subagents: SubagentsLike = {
    async startActivation(spec) {
      return { childId: 'child-1', name: spec.name ?? 'x', dispose: async () => undefined }
    },
  }
  return createWorkObligationWorker({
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
}

async function newTicket(title: string): Promise<Ticket> {
  const ticket = await service.createTicket({ projectId, title, creatorSessionId: 'main-1' })
  await service.prepareWorktree(ticket.id, join(root, 'worktrees'), { confirmSetup: false, syncBase: false })
  return (await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!
}

/** QA 节点以替代证据 pass（预览不可用；commit = 分支 HEAD）。 */
async function qaAlternativePass(ticketId: string): Promise<void> {
  await service.moveTicket({ ticketId, to: 'qa', actor: 'main' })
  await service.dispatch({ ticketId, nodeId: 'qa', orchestratorSessionId: 'main-1', actor: 'host' })
  await service.bindNodeChild(ticketId, 'qa', 'qa-child')
  await service.recordResult(
    {
      ticketId,
      nodeId: 'qa',
      sessionId: 'qa-child',
      round: 1,
      status: 'completed',
      verdict: 'pass',
      summary: '替代验证通过',
      evidence: { kind: 'alternative', reason: '预览与交付物无关', detail: '本机 vitest 全绿' },
    },
    { source: 'node', actorSessionId: 'qa-child' },
  )
}

describe('#55 R2 替代证据放行策略', () => {
  it('AC-6 项目 accept + 替代证据 pass（commit=HEAD）：worker 周期推进到 user-acceptance，活动含 host:alternative_evidence_accepted（策略：project）', async () => {
    await service.setProjectEvidencePolicy(projectId, 'accept')
    const ticket = await newTicket('替代证据放行')
    await qaAlternativePass(ticket.id)
    const worker = makeWorker()
    await worker.runOnce(1)
    worker.dispose()
    const after = await service.read()
    const current = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(current.status).toBe('user-acceptance')
    expect(current.functionalTest).toMatchObject({ evidenceKind: 'alternative', verdict: 'pass' })
    const activity = after.state.activities.find((entry) => entry.ticketId === ticket.id && entry.text.includes('host:alternative_evidence_accepted'))
    expect(activity?.text).toContain('策略：project')
    expect(after.state.inbox!.some((event) => event.ticketId === ticket.id && /preview_not_current/u.test(event.detail))).toBe(false)
  })

  it('AC-7 节点 acceptAlternativeEvidence=false 覆盖项目 accept：不放行（仍 preview_not_current）', async () => {
    await service.setProjectEvidencePolicy(projectId, 'accept')
    const ticket = await newTicket('节点覆盖')
    await store.update((state) => {
      const current = state.tickets.find((entry) => entry.id === ticket.id)!
      current.workflowSteps = current.workflowSteps.map((step) => (step.id === 'qa' ? { ...step, acceptAlternativeEvidence: false } : step))
    })
    await qaAlternativePass(ticket.id)
    await expect(service.moveTicket({ ticketId: ticket.id, to: 'user-acceptance', actor: 'host', verdict: 'pass' }))
      .rejects.toMatchObject({ code: 'preview_not_current' })
  })

  it('AC-8 项目 ask（默认）：生成一条 decision(orchestration) + 收件箱给出两条路；策略改 accept 后下一周期放行', async () => {
    const ticket = await newTicket('先问后放行')
    await qaAlternativePass(ticket.id)
    const worker = makeWorker()
    await worker.runOnce(1)
    const mid = await service.read()
    expect(mid.state.tickets.find((entry) => entry.id === ticket.id)!.status).toBe('qa')
    const decisions = mid.state.obligations!.filter((item) => item.ticketId === ticket.id && item.kind === 'decision')
    expect(decisions).toHaveLength(1)
    expect(decisions[0]!.decisionKind).toBe('orchestration')
    expect(decisions[0]!.dedupeKey).toContain(':alternative-evidence')
    const inbox = mid.state.inbox!.find((event) => event.ticketId === ticket.id && event.nodeId === 'qa')!
    expect(inbox.detail).toContain('alflow_move_ticket(overrideReason)')
    expect(inbox.detail).toContain('alflow_set_project_evidence_policy(accept)')

    const released = await service.setProjectEvidencePolicy(projectId, 'accept')
    expect(released.released).toBe(1)
    await worker.runOnce(1)
    worker.dispose()
    const after = await service.read()
    expect(after.state.tickets.find((entry) => entry.id === ticket.id)!.status).toBe('user-acceptance')
    expect(after.state.obligations!.some((item) => item.ticketId === ticket.id && item.kind === 'decision' && item.state !== 'done')).toBe(false)
  })

  it('审查 r1 问题 3：替代证据 ask 连续 20 周期不空转 —— 只一条 decision / 一条收件箱，已读后不再被重新置未读', async () => {
    const ticket = await newTicket('ask 不空转')
    await qaAlternativePass(ticket.id)
    const worker = makeWorker()
    await worker.runOnce(1) // advance → 替代证据 ask → decision(orchestration)
    await worker.runOnce(1) // decision 落 waiting_user
    await service.markInboxRead('all')
    for (let cycle = 0; cycle < 20; cycle++) {
      clock.t += 5_000
      await worker.runOnce(1)
    }
    worker.dispose()
    const after = await service.read()
    const obligations = after.state.obligations!.filter((item) => item.ticketId === ticket.id)
    const decisions = obligations.filter((item) => item.kind === 'decision')
    expect(decisions).toHaveLength(1)
    expect(decisions[0]).toMatchObject({ state: 'waiting_user', decisionKind: 'orchestration' })
    const advance = obligations.find((item) => item.kind === 'advance')!
    expect(advance).toMatchObject({ state: 'waiting_user', holdReason: 'alternative-evidence' })
    expect(after.state.tickets.find((entry) => entry.id === ticket.id)!.status).toBe('qa')
    const inbox = after.state.inbox!.filter((event) => event.ticketId === ticket.id && event.nodeId === 'qa' && event.type === 'user_action_required')
    expect(inbox).toHaveLength(1)
    expect(inbox[0]!.read).toBe(true)

    // 策略改 accept 后仍能一次放行（holdReason 在 setProjectEvidencePolicy 里清掉）。
    const released = await service.setProjectEvidencePolicy(projectId, 'accept')
    expect(released.released).toBe(1)
    const worker2 = makeWorker()
    await worker2.runOnce(1)
    worker2.dispose()
    const done = await service.read()
    expect(done.state.tickets.find((entry) => entry.id === ticket.id)!.status).toBe('user-acceptance')
  })

  it('AC-9 accept + 用户本人点「验收通过」（无当前预览）：流转成功，验收记录 commit = functionalTest.commit，decidedBy=user', async () => {
    await service.setProjectEvidencePolicy(projectId, 'accept')
    const ticket = await newTicket('用户验收')
    await qaAlternativePass(ticket.id)
    const worker = makeWorker()
    await worker.runOnce(1)
    worker.dispose()
    const moved = await service.moveTicket({
      ticketId: ticket.id,
      to: 'merge',
      actor: 'user',
      verdict: 'pass',
      userDecision: { note: '通过' },
    })
    expect(moved.ticket.status).toBe('merge')
    expect(moved.ticket.acceptance).toMatchObject({ decision: 'accepted', decidedBy: 'user' })
    expect(moved.ticket.acceptance!.commit).toBe(moved.ticket.functionalTest!.commit)
  })

  it('AC-10 替代证据 commit ≠ 分支 HEAD（HEAD 已前进）：仍 functional_test_not_current（不放宽到过期证据）', async () => {
    await service.setProjectEvidencePolicy(projectId, 'accept')
    const ticket = await newTicket('证据过期')
    await qaAlternativePass(ticket.id)
    const worktreePath = ticket.worktree!.path
    const head = await git(worktreePath, ['rev-parse', 'HEAD'])
    await writeFile(join(worktreePath, 'next.txt'), 'next\n', 'utf8')
    await git(worktreePath, ['add', 'next.txt'])
    await git(worktreePath, ['commit', '-m', 'next'])
    const newHead = await git(worktreePath, ['rev-parse', 'HEAD'])
    expect(newHead).not.toBe(head)
    await store.update((state) => {
      const current = state.tickets.find((entry) => entry.id === ticket.id)!
      current.env = {
        status: 'active',
        requestedAt: clock.t,
        preview: { runId: 'run-next', branch: current.worktree!.branch, commit: newHead, startedAt: clock.t },
      }
    })
    await expect(service.moveTicket({ ticketId: ticket.id, to: 'user-acceptance', actor: 'host', verdict: 'pass' }))
      .rejects.toMatchObject({ code: 'functional_test_not_current' })
  })

  it('策略落盘：项目 evidencePolicy / 节点 acceptAlternativeEvidence 经 sanitize 后仍在（重启不丢）', async () => {
    await service.setProjectEvidencePolicy(projectId, 'accept')
    const reopened = new WorkbenchService(createStore(root), () => clock.t)
    const { state } = await reopened.read()
    expect(state.projects.find((entry) => entry.id === projectId)!.evidencePolicy).toEqual({ alternativeEvidence: 'accept' })
    await expect(reopened.setProjectEvidencePolicy(projectId, 'maybe' as never)).rejects.toMatchObject({ code: 'invalid_evidence_policy' })
  })
})
