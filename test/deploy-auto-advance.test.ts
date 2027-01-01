// #72：alflow_record_deploy 成功后，release-flow 的 production-deploy 自动推进到 production-smoke
// 并派发 tester（autoDispatch=false 也会落派发项）；非 production-deploy 行为不变；
// alflow_record_release 在发版票尚未 done 时返回 warnings 警告。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { Ticket, WorkflowDef } from '../src/domain/types'
import { registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

type AnyTool = { name: string; execute(args: any, exec: any): Promise<any> }

class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, AnyTool>()
  guardFn?: (execution: GuardExecution) => string | undefined
  register(definition: unknown) {
    const t = definition as AnyTool
    this.registered.set(t.name, t)
  }
  guard(g: (e: GuardExecution) => string | undefined) {
    this.guardFn = g
    return () => undefined
  }
}

const releaseFlow: WorkflowDef = {
  templateId: 'release-flow',
  name: '发版流程',
  version: '2',
  kind: 'release',
  steps: [
    { id: 'stocking', title: '备货', isStart: true, requiresWorktree: true },
    { id: 'release-plan', title: '发布准备', requiresWorktree: true },
    { id: 'release-approval', title: '待用户发布审批', gate: true, approvalBy: 'user', approvalKind: 'release', skippable: false },
    { id: 'production-deploy', title: '上线部署', requiresWorktree: true },
    { id: 'production-smoke', title: '正式环境验证', gate: true, assigneeRole: 'tester', requiresWorktree: true, skippable: false },
  ],
  edges: [
    { from: 'stocking', to: 'release-plan' },
    { from: 'release-plan', to: 'release-approval' },
    { from: 'release-approval', to: 'production-deploy' },
    { from: 'production-deploy', to: 'production-smoke' },
    { from: 'production-smoke', to: 'done' },
  ],
  completionModes: [{ id: 'published', name: '已发布', requiresVersion: true }],
}

const memberFlow: WorkflowDef = {
  templateId: 't-release',
  name: '成员发版',
  version: '1',
  steps: [
    { id: 'dev', title: '开发' },
    { id: 'release-wait', title: '待发版', awaitingRelease: true },
  ],
  edges: [{ from: 'dev', to: 'release-wait' }],
  completionModes: [
    { id: 'released', name: '已上线', requiresVersion: true },
    { id: 'unreleased', name: '未发布' },
  ],
}

// 不是 release-flow：即使节点 id 同名也不能被 #72 的自动推进命中。
const otherDeployFlow: WorkflowDef = {
  templateId: 't-other-deploy',
  name: '别的部署流程',
  version: '1',
  steps: [
    { id: 'production-deploy', title: '上线部署', isStart: true },
    { id: 'production-smoke', title: '正式环境验证', assigneeRole: 'tester' },
  ],
  edges: [{ from: 'production-deploy', to: 'production-smoke' }],
}

const OVERRIDE = '用户已在会话中明确授权本版本直接进入发布审批并上线（测试用授权理由）'
// #70 C：对话批准须逐字引用用户原话，并由 main 租约持有者落票。
const USER_QUOTE = '全权负责发版，尽快上线（测试用用户原话）'
// #70 D：release-flow 发版票的 record_deploy 必须登记实际部署产物 SHA-256。
const ARTIFACT_SHA = 'a'.repeat(64)

let root: string
let repo: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string
let tools: FakeTools
let clock: number
let head: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-deploy-advance-'))
  repo = join(root, 'repo')
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 't@test.local'])
  await git(repo, ['config', 'user.name', 't'])
  await writeFile(join(repo, 'README.md'), 'init\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'init'])
  head = await git(repo, ['rev-parse', 'HEAD'])
  store = createStore(join(root, 'data'))
  clock = 1_000
  service = new WorkbenchService(store, () => clock++)
  await service.importWorkflow(releaseFlow)
  await service.importWorkflow(memberFlow)
  await service.importWorkflow(otherDeployFlow)
  const project = await service.createProject({
    name: '发版项目',
    repoPath: repo,
    baseBranch: 'main',
    defaultWorkflowId: 'release-flow',
  })
  projectId = project.id
  await service.setProjectWorkflows({ projectId, workflowIds: ['release-flow', 't-release', 't-other-deploy'] })
  // #70 A/C：main-1 是宿主登记的项目 main 并持有租约 → 可以落对话批准。
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(['main-1']))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const ticketOf = async (id: string): Promise<Ticket> => (await service.read()).state.tickets.find((t) => t.id === id)!
const exec = (sessionId = 'main-1') => ({ agent: { sessionId }, signal: new AbortController().signal })
const tool = (name: string): AnyTool => {
  const t = tools.registered.get(name)
  if (!t) throw new Error(`tool not registered: ${name}`)
  return t
}

/** 建一张停在 release-approval 的 release-flow 发版票（与真实建票一致：autoDispatch=false）。 */
async function ticketAtReleaseApproval(): Promise<Ticket> {
  const t = await service.createTicket({
    projectId,
    title: '发版 1.36.42',
    workflowId: 'release-flow',
    releaseVersion: '1.36.42',
    creatorSessionId: 'main-1',
    autoDispatch: false,
  })
  // #70 C（v3.2）：审批是部署的前置事实——真实发版票在 release-approval 之前已有绑定 main commit 的发布计划。
  // 这里补种计划 + 测试服务器回归，后续离开审批节点的 C2 才能真正写入匹配当前 plan 的 release.approval。
  await store.update((state) => {
    const current = state.tickets.find((x) => x.id === t.id)!
    current.mergedRev = head
    current.release = { plan: { id: 'plan-1', commit: head, hash: 'plan-hash-1', createdAt: 1, targets: [] } }
    current.stagingRegression = {
      id: 'reg-1', commit: head, targetIds: [], verdict: 'pass', summary: '回归通过', actor: 'tester', testedAt: 1,
    }
  })
  await service.moveTicket({ ticketId: t.id, to: 'release-plan', actor: 'main' })
  await service.moveTicket({ ticketId: t.id, to: 'release-approval', actor: 'main', mainOverrideReason: OVERRIDE, actorSessionId: 'main-1', userQuote: USER_QUOTE })
  return ticketOf(t.id)
}

describe('#72 record_deploy 自动推进 production-deploy → production-smoke', () => {
  it('production-deploy 票调用 record_deploy 后 status 变为 production-smoke，并生成 tester 派发项（autoDispatch=false 也补）', async () => {
    const t = await ticketAtReleaseApproval()
    await service.moveTicket({ ticketId: t.id, to: 'production-deploy', actor: 'main', verdict: 'pass', mainOverrideReason: OVERRIDE, actorSessionId: 'main-1', userQuote: USER_QUOTE })
    expect((await ticketOf(t.id)).autoDispatch).toBe(false)

    const r = await tool('alflow_record_deploy').execute(
      { ticketId: t.id, summary: '1.36.42 正式上线，公网版本与关键路径验证通过', rev: head, artifactSha256: ARTIFACT_SHA },
      exec(),
    )
    expect(r.ok).toBe(true)
    expect(r.ticket.status).toBe('production-smoke')
    expect(r.autoAdvanced).toBe(true)
    expect(r.autoAdvance).toMatchObject({ fromNodeId: 'production-deploy', toNodeId: 'production-smoke', moved: true })
    expect(r.autoAdvance.dispatch).toMatchObject({ nodeId: 'production-smoke', role: 'tester', state: 'pending', kind: 'dispatch' })
    // 代签路径（跨设备不拾取，#41 B2）在 hint 里写清
    expect(r.autoAdvance.hint).toContain('代签')
    expect(r.autoAdvance.hint).toContain('onBehalfOf')
    expect(r.autoAdvance.hint).toContain('attestation')

    const after = await ticketOf(t.id)
    expect(after.status).toBe('production-smoke')
    expect(after.deployedRev).toBe(head)
    expect(after.assigneeRole).toBe('tester')
    expect(after.autoAdvance).toMatchObject({ fromNodeId: 'production-deploy', toNodeId: 'production-smoke' })
    const { state } = await service.read()
    const dispatch = (state.obligations ?? []).find((o) =>
      o.ticketId === t.id && o.nodeId === 'production-smoke' && o.kind === 'dispatch')
    expect(dispatch).toMatchObject({ state: 'pending' })
    expect(dispatch!.dedupeKey).toContain('production-smoke')
    const lastTransition = state.activities.filter((a) => a.ticketId === t.id && a.type === 'transition').at(-1)
    expect(lastTransition).toMatchObject({ from: 'production-deploy', to: 'production-smoke' })
    expect(lastTransition!.text).toContain('alflow_record_deploy 成功')
  })

  it('非 production-deploy 节点调用 record_deploy 行为不变：不流转、不产生 production-smoke 派发项', async () => {
    const t = await ticketAtReleaseApproval()
    // #70 C（v3.2）：记录上线前该发版计划必须已获批；本用例验证的是节点不是 production-deploy 时不自动推进。
    await store.update((state) => {
      const current = state.tickets.find((x) => x.id === t.id)!
      current.release = {
        ...(current.release ?? {}),
        approval: {
          planId: current.release!.plan!.id,
          planHash: current.release!.plan!.hash,
          decision: 'approved',
          decidedBy: 'user',
          via: 'workbench',
          decidedAt: 2,
        },
      }
    })
    const before = (await service.read()).state.obligations?.length ?? 0
    const r = await tool('alflow_record_deploy').execute(
      { ticketId: t.id, summary: '部署记录（非 production-deploy 节点）', rev: head, artifactSha256: ARTIFACT_SHA },
      exec(),
    )
    expect(r.ok).toBe(true)
    expect(r.autoAdvance).toBeUndefined()
    expect(r.autoAdvanced).toBeUndefined()
    const after = await ticketOf(t.id)
    expect(after.status).toBe('release-approval')
    expect(after.deployedRev).toBe(head)
    const { state } = await service.read()
    expect((state.obligations ?? []).length).toBe(before)
    expect((state.obligations ?? []).some((o) => o.ticketId === t.id && o.nodeId === 'production-smoke')).toBe(false)
  })

  it('另外的流程即使有 production-deploy 同名节点也不自动推进（只认 release-flow）', async () => {
    const t = await service.createTicket({
      projectId,
      title: '别的部署流程',
      workflowId: 't-other-deploy',
      creatorSessionId: 'main-1',
      autoDispatch: false,
    })
    const r = await service.recordDeployWithOutcome(t.id, '别的流程部署记录', 'main', { rev: head })
    expect(r.autoAdvance).toBeUndefined()
    expect((await ticketOf(t.id)).status).toBe('production-deploy')
  })

  it('旧快照残留 host 发布器门禁：沿用已通过的用户发布授权自动推进，不要求调用方再填 overrideReason', async () => {
    const t = await ticketAtReleaseApproval()
    await store.update((state) => {
      const current = state.tickets.find((x) => x.id === t.id)!
      current.status = 'production-deploy'
      // #70 C（v3.2）：直接置到 production-deploy 的历史快照不是真实审批路径，补种匹配 approval；
      // 本用例只验证旧快照的 host 发布器门禁沿用已通过的用户授权自动推进。
      current.release = {
        ...(current.release ?? {}),
        approval: {
          planId: current.release!.plan!.id,
          planHash: current.release!.plan!.hash,
          decision: 'approved',
          decidedBy: 'user',
          via: 'workbench',
          decidedAt: 2,
        },
      }
      current.workflowSteps.find((s) => s.id === 'production-deploy')!.requiresReleaseLive = true
      current.workflowSteps.find((s) => s.id === 'production-smoke')!.requiresReleaseApproval = true
    })
    const r = await tool('alflow_record_deploy').execute(
      { ticketId: t.id, summary: '旧快照门禁下的自动推进', rev: head, artifactSha256: ARTIFACT_SHA },
      exec(),
    )
    expect(r.ok).toBe(true)
    expect(r.ticket.status).toBe('production-smoke')
    expect(r.autoAdvance).toMatchObject({ moved: true, overrideUsed: true })
    const transition = (await service.read()).state.activities
      .filter((a) => a.ticketId === t.id && a.type === 'transition' && a.to === 'production-smoke')
      .at(-1)
    expect(transition?.mainOverride?.reason).toContain('沿用已通过的用户发版授权')
  })


  it('集成：release-approval → production-deploy → record_deploy 自动推进 → production-smoke → done，无需手动 move 跨过 production-deploy', async () => {
    const t = await ticketAtReleaseApproval()
    await service.moveTicket({ ticketId: t.id, to: 'production-deploy', actor: 'main', verdict: 'pass', mainOverrideReason: OVERRIDE, actorSessionId: 'main-1', userQuote: USER_QUOTE })

    // 只调 record_deploy，不调用 move_ticket：自动到 production-smoke。
    const outcome = await service.recordDeployWithOutcome(t.id, '1.36.42 上线并验证', 'main', { rev: head, artifactSha256: ARTIFACT_SHA })
    expect(outcome.ticket.status).toBe('production-smoke')
    expect(outcome.autoAdvance?.moved).toBe(true)

    // 模拟宿主 worker 派发 tester：service.dispatch 建轮次，再回写 gate pass → done。
    const dispatched = await service.dispatch({ ticketId: t.id, nodeId: 'production-smoke', orchestratorSessionId: 'main-1' })
    expect(dispatched.ticket.nodeSessions?.['production-smoke']?.round).toBe(1)
    const result = await service.recordResult(
      { ticketId: t.id, nodeId: 'production-smoke', status: 'completed', verdict: 'pass', summary: '正式环境版本与关键路径验证通过', artifactSha256: ARTIFACT_SHA },
      { source: 'main' },
    )
    expect(result.ticket.status).toBe('production-smoke')
    const done = await service.moveTicket({
      ticketId: t.id,
      to: 'done',
      actor: 'main',
      verdict: 'pass',
      completion: { modeId: 'published', version: '1.36.42' },
    })
    expect(done.ticket.status).toBe('done')
    expect(done.ticket.completion).toMatchObject({ modeId: 'published', version: '1.36.42' })
  })
})

// #23 中-1（代码审查 r6）：autoAdvanceAfterReleaseDeploy 补写 ticket.sessionId 前校验调用方属于本票项目。
describe('#23 中-1（r6）：autoAdvance 补写 ticket.sessionId 的归属校验', () => {
  const clearSession = async (ticketId: string) => {
    await store.update((state) => {
      delete (state.tickets.find((x) => x.id === ticketId) as { sessionId?: string }).sessionId
    })
  }

  it('别的项目 main 不算本票项目调用方 → 不补写 ticket.sessionId；自动推进照常', async () => {
    const other = await service.createProject({ name: '别的项目', defaultWorkflowId: 'release-flow' })
    const t = await ticketAtReleaseApproval()
    // #142：跨审批边界的对话批准必须由票 owner 落票；先 move 再清空 owner，聚焦 autoAdvance 补写归属的判定。
    await service.moveTicket({ ticketId: t.id, to: 'production-deploy', actor: 'main', verdict: 'pass', mainOverrideReason: OVERRIDE, actorSessionId: 'main-1', userQuote: USER_QUOTE })
    await clearSession(t.id)

    const r = await service.recordDeployWithOutcome(t.id, '别的项目 main 调 record_deploy', 'main', {
      rev: head,
      artifactSha256: ARTIFACT_SHA,
      actorSessionId: 'main-other',
    })
    expect(r.ticket.status).toBe('production-smoke')
    expect(r.ticket.sessionId).toBeUndefined()
  })

  it('本项目 main / 绑本项目票的编排会话照常补写 ticket.sessionId', async () => {
    const t = await ticketAtReleaseApproval()
    await service.moveTicket({ ticketId: t.id, to: 'production-deploy', actor: 'main', verdict: 'pass', mainOverrideReason: OVERRIDE, actorSessionId: 'main-1', userQuote: USER_QUOTE })
    await clearSession(t.id)
    // #142：项目级权限来自「拥有该项目某张未归档票」——main-1 另有种子票；owner 缺失的票仍按项目归属补写。
    // 本项目默认流程是 release-flow；种子票用普通成员流程，避免额外占一张在途发版票。
    await service.createTicket({ projectId, title: '夹具：main-1 的 owner 种子票', creatorSessionId: 'main-1', workflowId: 't-release', autoDispatch: false })
    const r = await service.recordDeployWithOutcome(t.id, '本项目 main 调 record_deploy', 'main', {
      rev: head,
      artifactSha256: ARTIFACT_SHA,
      actorSessionId: 'main-1',
    })
    expect(r.ticket.status).toBe('production-smoke')
    expect(r.ticket.sessionId).toBe('main-1')

    // #158：同项目同时只能有一张在途发版票；第一张已不参与后续断言，先收口再建下一张。
    await store.update((state) => {
      state.tickets.find((x) => x.id === t.id)!.status = 'done'
    })
    // 调用方 bound-orch 绑的是本项目的另一张票：同样属于本票项目。
    const boundTicket = await ticketAtReleaseApproval()
    await service.bindSession(boundTicket.id, 'bound-orch', { hostAuthorized: true })
    // #158：同项目同时只能有一张在途发版票；第一张已不参与后续断言，先收口再建第二张。
    await store.update((state) => {
      state.tickets.find((t) => t.id === boundTicket.id)!.status = 'done'
    })
    const second = await ticketAtReleaseApproval()
    await service.moveTicket({ ticketId: second.id, to: 'production-deploy', actor: 'main', verdict: 'pass', mainOverrideReason: OVERRIDE, actorSessionId: 'main-1', userQuote: USER_QUOTE })
    await clearSession(second.id)
    const r2 = await service.recordDeployWithOutcome(second.id, '绑本项目票的会话调 record_deploy', 'main', {
      rev: head,
      artifactSha256: ARTIFACT_SHA,
      actorSessionId: 'bound-orch',
    })
    expect(r2.ticket.status).toBe('production-smoke')
    expect(r2.ticket.sessionId).toBe('bound-orch')
  })
})

describe('#72 alflow_record_release：发版票自身尚未 done 时给出警告', () => {
  it('发版票尚未 done：允许回写成员票，但返回 warnings 警告并在活动流留痕', async () => {
    const release = await service.createTicket({ projectId, title: '发版票', workflowId: 'release-flow', releaseVersion: '1.36.42', creatorSessionId: 'main-1', autoDispatch: false })
    const member = await service.createTicket({ projectId, title: '待发版成员票', workflowId: 't-release', creatorSessionId: 'main-1', autoDispatch: false })
    await service.moveTicket({ ticketId: member.id, to: 'release-wait', actor: 'main' })

    const r = await service.recordReleaseCompletion({
      releaseTicketId: release.id,
      version: '1.36.42',
      ticketIds: [member.id],
      actor: 'main',
    })
    expect(r.updated).toHaveLength(1)
    expect(r.updated[0]).toMatchObject({ ticketId: member.id, moved: true, status: 'done' })
    expect(r.warnings).toHaveLength(1)
    expect(r.warnings![0]).toContain('尚未 done')
    expect(r.warnings![0]).toContain('stocking')
    expect((await ticketOf(member.id)).status).toBe('done')
    const summary = (await service.read()).state.activities
      .filter((a) => a.ticketId === release.id && a.type === 'comment')
      .map((a) => a.text)
      .join('\n')
    expect(summary).toContain('⚠')
  })

  it('发版票已 done：不返回 warnings', async () => {
    const release = await service.createTicket({ projectId, title: '已完成发版票', workflowId: 'release-flow', releaseVersion: '1.36.42', creatorSessionId: 'main-1', autoDispatch: false })
    const member = await service.createTicket({ projectId, title: '待发版成员票 2', workflowId: 't-release', creatorSessionId: 'main-1', autoDispatch: false })
    await service.moveTicket({ ticketId: member.id, to: 'release-wait', actor: 'main' })
    await store.update((state) => { state.tickets.find((t) => t.id === release.id)!.status = 'done' })
    const r = await service.recordReleaseCompletion({ releaseTicketId: release.id, version: '1.36.42', ticketIds: [member.id], actor: 'main' })
    expect(r.updated).toHaveLength(1)
    expect(r.warnings).toBeUndefined()
  })
})
