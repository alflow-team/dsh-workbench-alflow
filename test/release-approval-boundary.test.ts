// #70 v3.2（security r3 / code-review r7 的 M2 修复）：
// 审批是部署 / 完成的前置事实，不只挂在 release-approval 节点出口。
// 覆盖：跨审批边界 move（no_edge / skipRemaining / 已在审批后节点）、C3 重放、approval 不匹配、
// recordDeploy 强制匹配 approval（普通 override 不可绕过）、migrate 进 / 出、模板编辑 / 覆盖导入保护、
// 快照里没有审批节点时的 fail-closed，以及「进入审批节点 / 回退 reject 边 / blocked」等豁免。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { Ticket, WorkflowDef } from '../src/domain/types'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

type AnyTool = { name: string; execute(args: any, exec: any): Promise<any> }

class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, AnyTool>()
  register(definition: unknown) {
    const tool = definition as AnyTool
    this.registered.set(tool.name, tool)
  }
  guard(_guard: (execution: GuardExecution) => string | undefined) {
    return () => undefined
  }
}

const releaseFlow: WorkflowDef = {
  templateId: 'release-flow',
  name: '发版流程',
  version: '1',
  kind: 'release',
  steps: [
    { id: 'stocking', title: '备货', isStart: true },
    { id: 'release-plan', title: '发布准备' },
    { id: 'release-approval', title: '待用户发布审批', gate: true, approvalBy: 'user', approvalKind: 'release', skippable: false },
    { id: 'production-deploy', title: '上线部署' },
    { id: 'production-smoke', title: '正式环境验证', gate: true, assigneeRole: 'tester', skippable: false },
    { id: 'release-rollback', title: '回滚正式发布' },
  ],
  edges: [
    { from: 'stocking', to: 'release-plan' },
    { from: 'release-plan', to: 'release-approval' },
    { from: 'release-approval', to: 'production-deploy' },
    { from: 'release-approval', to: 'release-plan', kind: 'reject' },
    { from: 'production-deploy', to: 'production-smoke' },
    { from: 'production-deploy', to: 'release-rollback', kind: 'reject' },
    { from: 'production-smoke', to: 'done' },
    { from: 'production-smoke', to: 'release-rollback', kind: 'reject' },
    { from: 'release-rollback', to: 'release-plan' },
  ],
  completionModes: [{ id: 'published', name: '已发布', requiresVersion: true }],
}

// 普通流程（没有发版审批门禁）：用于「无 plan 的普通票不回归」与迁移落点检查。
const otherFlow: WorkflowDef = {
  templateId: 't-other',
  name: '其它流程',
  version: '1',
  steps: [
    { id: 'todo', title: '待办', isStart: true },
    { id: 'production-deploy', title: '上线部署' },
    { id: 'production-smoke', title: '正式环境验证' },
  ],
  edges: [
    { from: 'todo', to: 'production-deploy' },
    { from: 'production-deploy', to: 'production-smoke' },
  ],
}

let root: string
let repo: string
let head: string
let previous: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string

const exec = (sessionId: string) => ({ agent: { sessionId }, signal: new AbortController().signal })

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-approval-boundary-'))
  repo = join(root, 'repo')
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'dev@test.local'])
  await git(repo, ['config', 'user.name', 'Dev'])
  await writeFile(join(repo, 'README.md'), 'init\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'init'])
  previous = await git(repo, ['rev-parse', 'HEAD'])
  await writeFile(join(repo, 'next.txt'), 'next\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'next'])
  head = await git(repo, ['rev-parse', 'HEAD'])
  store = createStore(join(root, 'data'))
  service = new WorkbenchService(store)
  await service.importWorkflow(releaseFlow)
  await service.importWorkflow(otherFlow)
  const project = await service.createProject({
    name: '审批边界项目',
    repoPath: repo,
    baseBranch: 'main',
    defaultWorkflowId: 'release-flow',
  })
  projectId = project.id
  await service.setProjectWorkflows({ projectId, workflowIds: ['release-flow', 't-other'] })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function ticketOf(id: string): Promise<Ticket> {
  return (await service.read()).state.tickets.find((t) => t.id === id)!
}

async function hostClaim(sessionId: string, deviceId: string): Promise<void> {
  await service.setMainSession(projectId, sessionId, { hostAuthorized: true, deviceId })
}

type ApprovalSeed = 'none' | 'approved' | 'rejected' | 'mismatch'

/** 建一张发版票并直接置到 release-plan（带绑定当前 main commit 的 plan + 回归通过）。 */
async function seedReleaseTicket(
  options: { plan?: boolean; approval?: ApprovalSeed; status?: string } = {},
): Promise<string> {
  const ticket = await service.createTicket({ projectId, title: '发版 1.0.0：审批边界测试', workflowId: 'release-flow', autoDispatch: false })
  await store.update((state) => {
    const current = state.tickets.find((t) => t.id === ticket.id)!
    current.status = options.status ?? 'release-plan'
    current.mergedRev = head
    if (options.plan === false) return
    current.release = { plan: { id: 'plan-1', commit: head, hash: 'hash-1', createdAt: 1, targets: [] } }
    current.stagingRegression = {
      id: 'reg-1', commit: head, targetIds: [], verdict: 'pass', summary: '回归通过', actor: 'tester', testedAt: 1,
    }
    if (options.approval === 'approved') {
      current.release.approval = { planId: 'plan-1', planHash: 'hash-1', decision: 'approved', decidedBy: 'user', via: 'workbench', decidedAt: 2 }
    } else if (options.approval === 'rejected') {
      current.release.approval = { planId: 'plan-1', planHash: 'hash-1', decision: 'rejected', decidedBy: 'user', via: 'workbench', decidedAt: 2 }
    } else if (options.approval === 'mismatch') {
      current.release.approval = { planId: 'other-plan', planHash: 'other-hash', decision: 'approved', decidedBy: 'user', via: 'workbench', decidedAt: 2 }
    }
  })
  return ticket.id
}

describe('#70 v3.2 M2-A：moveTicket 跨审批边界', () => {
  it('非租约持有者（绑票会话）经工具链跨边界 → main_lease_required 且票 / approval / 活动不变；租约持有者缺 quote → user_quote_required；齐全 → 同事务写 release.approval', async () => {
    await hostClaim('main-A', 'device-A')
    const ticketId = await seedReleaseTicket()
    await service.bindSession(ticketId, 'session-bound', { hostAuthorized: true })
    const before = await ticketOf(ticketId)
    const activityCount = (await service.read()).state.activities.filter((a) => a.ticketId === ticketId).length

    // 工具 + guard 级（review r7 P1）：guard 放行绑票会话，service 因不持租约拒绝。
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-A', 'session-bound']))
    const denied = await tools.registered.get('alflow_move_ticket')!.execute(
      { ticketId, to: 'production-deploy', overrideReason: '用户已同意本次发版', userQuote: '同意发布 1.0.0' },
      exec('session-bound'),
    )
    expect(denied.ok).toBe(false)
    expect(denied.error.code).toBe('main_lease_required')
    const unchanged = await ticketOf(ticketId)
    expect(unchanged.status).toBe('release-plan')
    expect(unchanged.version).toBe(before.version)
    expect(unchanged.release?.approval).toBeUndefined()
    expect((await service.read()).state.activities.filter((a) => a.ticketId === ticketId).length).toBe(activityCount)

    // 租约持有者缺 userQuote → user_quote_required。
    await expect(service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意本次发版', actorSessionId: 'main-A', localDeviceId: 'device-A',
    })).rejects.toMatchObject({ code: 'user_quote_required' })
    // 租约持有者缺 overrideReason → release_approval_required。
    await expect(service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      userQuote: '同意发布 1.0.0', actorSessionId: 'main-A', localDeviceId: 'device-A',
    })).rejects.toMatchObject({ code: 'release_approval_required' })
    expect((await ticketOf(ticketId)).release?.approval).toBeUndefined()

    // 租约持有者 + overrideReason + 逐字 userQuote → 通过并写 approval（planId / planHash 匹配当前 plan）。
    const moved = await service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意本次发版并再次确认上线', userQuote: '同意发布 1.0.0',
      actorSessionId: 'main-A', localDeviceId: 'device-A',
    })
    expect(moved.ticket.status).toBe('production-deploy')
    expect(moved.ticket.release?.approval).toMatchObject({
      planId: 'plan-1', planHash: 'hash-1', decision: 'approved', decidedBy: 'main', via: 'chat',
      quote: '同意发布 1.0.0', sessionId: 'main-A', deviceId: 'device-A',
    })
    // 之后的部署记录不再被审批闸门挡住。
    const deployed = await service.recordDeploy(ticketId, '1.0.0 上线并验证', 'main', { rev: head, artifactSha256: 'a'.repeat(64) })
    expect(deployed.deployedRev).toBe(head)
  })

  it("skipRemaining 直跳 done：无 approval 拒绝；C2 齐全后通过且写 approval；cancelled 不受影响", async () => {
    await hostClaim('main-A', 'device-A')
    const ticketId = await seedReleaseTicket()
    // 缺 overrideReason → release_approval_required。
    await expect(service.moveTicket({
      ticketId, to: 'done', actor: 'main', verdict: 'pass', skipRemaining: true, skipReason: '本地交付，不需要走完剩余节点',
      userQuote: '同意发布 1.0.0', actorSessionId: 'main-A', localDeviceId: 'device-A',
    })).rejects.toMatchObject({ code: 'release_approval_required' })
    // 有 overrideReason 但缺 userQuote → user_quote_required。
    await expect(service.moveTicket({
      ticketId, to: 'done', actor: 'main', verdict: 'pass', skipRemaining: true, skipReason: '本地交付，不需要走完剩余节点',
      mainOverrideReason: '用户已同意直接交付 1.0.0', actorSessionId: 'main-A', localDeviceId: 'device-A',
    })).rejects.toMatchObject({ code: 'user_quote_required' })
    expect((await ticketOf(ticketId)).status).toBe('release-plan')

    const moved = await service.moveTicket({
      ticketId, to: 'done', actor: 'main', verdict: 'pass', skipRemaining: true, skipReason: '本地交付，不需要走完剩余节点',
      mainOverrideReason: '用户已同意直接交付 1.0.0', userQuote: '同意发布 1.0.0',
      actorSessionId: 'main-A', localDeviceId: 'device-A',
    })
    expect(moved.ticket.status).toBe('done')
    expect(moved.ticket.release?.approval).toMatchObject({ decision: 'approved', via: 'chat', planId: 'plan-1', planHash: 'hash-1' })

    // cancelled 是中止，不要求审批。
    const other = await seedReleaseTicket()
    const cancelled = await service.moveTicket({ ticketId: other, to: 'cancelled', actor: 'main', reason: '不再发版' })
    expect(cancelled.ticket.status).toBe('cancelled')
    expect(cancelled.ticket.release?.approval).toBeUndefined()
  })

  it('C3 重放：已有匹配当前 plan 的 approved approval → 非租约 / 无 quote 也放行，不新增 release 活动、不覆盖 approval（#86 S13 只收口「离开 release-approval」门禁的重放）', async () => {
    await hostClaim('main-A', 'device-A')
    const ticketId = await seedReleaseTicket({ approval: 'approved' })
    const approvalBefore = JSON.stringify((await ticketOf(ticketId)).release?.approval)
    const releaseCount = (await service.read()).state.activities.filter((a) => a.ticketId === ticketId && a.type === 'release').length

    const moved = await service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '沿用既有用户批准推进发布', actorSessionId: 'not-a-holder', localDeviceId: 'device-B',
    })
    expect(moved.ticket.status).toBe('production-deploy')
    const { state } = await service.read()
    expect(JSON.stringify(state.tickets.find((t) => t.id === ticketId)!.release?.approval)).toBe(approvalBefore)
    expect(state.activities.filter((a) => a.ticketId === ticketId && a.type === 'release').length).toBe(releaseCount)
  })

  it("approval 不匹配 / 已拒绝：跨边界 move 拒绝；recordDeploy 也拒绝且不落任何部署事实", async () => {
    await hostClaim('main-A', 'device-A')
    for (const approval of ['mismatch', 'rejected'] as const) {
      const ticketId = await seedReleaseTicket({ approval })
      const before = await ticketOf(ticketId)
      await expect(service.moveTicket({
        ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
        mainOverrideReason: '用户已同意本次发版', userQuote: '同意发布 1.0.0',
        actorSessionId: 'main-A', localDeviceId: 'device-A',
      })).rejects.toMatchObject({ code: 'release_approval_required' })
      const after = await ticketOf(ticketId)
      expect(after.status).toBe('release-plan')
      expect(after.version).toBe(before.version)
    }

    const deployTicket = await seedReleaseTicket({ approval: 'mismatch', status: 'production-deploy' })
    await expect(service.recordDeploy(deployTicket, '上线', 'main', { rev: head, artifactSha256: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    const afterDeploy = await ticketOf(deployTicket)
    expect(afterDeploy.deployedRev).toBeUndefined()
    expect(afterDeploy.deployedAt).toBeUndefined()
  })

  it('已在审批后节点（历史 / 迁入）继续前向迁移同样要求匹配 approval', async () => {
    await hostClaim('main-A', 'device-A')
    const ticketId = await seedReleaseTicket({ status: 'production-deploy' })
    await expect(service.moveTicket({
      ticketId, to: 'production-smoke', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意继续验证',
      actorSessionId: 'main-A', localDeviceId: 'device-A',
    })).rejects.toMatchObject({ code: 'user_quote_required' })

    const moved = await service.moveTicket({
      ticketId, to: 'production-smoke', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意继续验证', userQuote: '同意发布 1.0.0',
      actorSessionId: 'main-A', localDeviceId: 'device-A',
    })
    expect(moved.ticket.status).toBe('production-smoke')
    expect(moved.ticket.release?.approval).toMatchObject({ decision: 'approved', via: 'chat' })
  })

  it('豁免：进入 release-approval 节点本身不要求 approval；reject 边（回滚）不要求 approval', async () => {
    const ticketId = await seedReleaseTicket()
    // 进入审批节点：目标就是审批门禁，不需要已批准。
    const entering = await service.moveTicket({ ticketId, to: 'release-approval', actor: 'main', verdict: 'pass' })
    expect(entering.ticket.status).toBe('release-approval')
    expect(entering.ticket.release?.approval).toBeUndefined()

    // 回退 / 回滚（reject 边）即使没有 approval 也放行。
    const deployTicket = await seedReleaseTicket({ status: 'production-deploy' })
    const rolledBack = await service.moveTicket({ ticketId: deployTicket, to: 'release-rollback', actor: 'main', verdict: 'fail' })
    expect(rolledBack.ticket.status).toBe('release-rollback')
    expect(rolledBack.ticket.release?.approval).toBeUndefined()
  })

  it('fail-closed：即使票快照里没有审批节点（历史改模板 / 数据被改），plan 锚仍让跨边界 move 与 recordDeploy 拒绝', async () => {
    await hostClaim('main-A', 'device-A')
    const ticketId = await seedReleaseTicket()
    const snapshot = await ticketOf(ticketId)
    const stripped = {
      steps: snapshot.workflowSteps.filter((s) => s.id !== 'release-approval'),
      edges: [
        ...snapshot.workflowEdges.filter((e) => e.from !== 'release-approval' && e.to !== 'release-approval'),
        { from: 'release-plan', to: 'production-deploy' },
      ],
    }
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticketId)!
      current.workflowSteps = JSON.parse(JSON.stringify(stripped.steps))
      current.workflowEdges = JSON.parse(JSON.stringify(stripped.edges))
    })
    // 有直接正向边、无需 override 的普通 move 也被挡住（不能靠「快照里没有审批节点」跳过）。
    await expect(service.moveTicket({ ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass', actorSessionId: 'main-A' }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    // 走 C2（租约持有者 + overrideReason + userQuote）可落票并写 approval。
    const moved = await service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意本次发版', userQuote: '同意发布 1.0.0',
      actorSessionId: 'main-A', localDeviceId: 'device-A',
    })
    expect(moved.ticket.status).toBe('production-deploy')
    expect(moved.ticket.release?.approval).toMatchObject({ decision: 'approved', planId: 'plan-1', planHash: 'hash-1' })

    // recordDeploy 同样按 plan 锚（不看快照里有没有审批节点）。
    const deployTicket = await seedReleaseTicket({ status: 'production-deploy' })
    const deploySnapshot = await ticketOf(deployTicket)
    const deployStripped = {
      steps: deploySnapshot.workflowSteps.filter((s) => s.id !== 'release-approval'),
      edges: deploySnapshot.workflowEdges.filter((e) => e.from !== 'release-approval' && e.to !== 'release-approval'),
    }
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === deployTicket)!
      current.workflowSteps = JSON.parse(JSON.stringify(deployStripped.steps))
      current.workflowEdges = JSON.parse(JSON.stringify(deployStripped.edges))
    })
    await expect(service.recordDeploy(deployTicket, '上线', 'main', { rev: head, artifactSha256: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
  })
})

describe('#70 v3.2 M2-A/B：recordDeploy 强制匹配 approval', () => {
  it('带 release.plan 的票无 approval / 普通 main override 也不能记录上线；不写 deployed* / deploy 活动 / 不自动推进', async () => {
    const ticketId = await seedReleaseTicket({ status: 'production-deploy' })
    await expect(service.recordDeploy(ticketId, '上线', 'main', { rev: head, artifactSha256: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    await expect(service.recordDeploy(ticketId, '上线', 'main', {
      rev: head, artifactSha256: 'a'.repeat(64), mainOverrideReason: '用户已同意上线（普通 override 不应绕过审批）',
    })).rejects.toMatchObject({ code: 'release_approval_required' })

    const after = await ticketOf(ticketId)
    expect(after.status).toBe('production-deploy')
    expect(after.deployedRev).toBeUndefined()
    expect(after.deployedAt).toBeUndefined()
    expect(after.deployedArtifactSha256).toBeUndefined()
    const { state } = await service.read()
    expect(state.activities.filter((a) => a.ticketId === ticketId && a.type === 'deploy')).toEqual([])
    expect((state.obligations ?? []).some((o) => o.ticketId === ticketId && o.nodeId === 'production-smoke')).toBe(false)
  })

  it('带匹配 approval 时成功；D1 rev 不一致 → deploy_commit_mismatch，缺 artifactSha256 → artifact_sha256_required（override 仍可留痕）', async () => {
    const ticketId = await seedReleaseTicket({ status: 'production-deploy', approval: 'approved' })
    await expect(service.recordDeploy(ticketId, '上线', 'main', { rev: previous, artifactSha256: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'deploy_commit_mismatch' })
    await expect(service.recordDeploy(ticketId, '上线', 'main', { rev: head }))
      .rejects.toMatchObject({ code: 'artifact_sha256_required' })

    const sha = 'c'.repeat(64)
    const done = await service.recordDeploy(ticketId, '上线并验证', 'main', {
      rev: head, artifactSha256: sha, mainOverrideReason: '实际部署即当前 main，差异已核验',
    })
    expect(done.deployedRev).toBe(head)
    expect(done.deployedArtifactSha256).toBe(sha)
  })

  it('无 plan 的普通票（其它流程 / hotfix）不回归：不需要 approval / 不需要 artifactSha256', async () => {
    const ticket = await service.createTicket({ projectId, title: '普通部署记录', workflowId: 't-other', autoDispatch: false })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.status = 'production-deploy'
      current.mergedRev = head
    })
    const deployed = await service.recordDeploy(ticket.id, '普通流程 hotfix 上线', 'main', { rev: head })
    expect(deployed.deployedRev).toBe(head)
    expect(deployed.deployedArtifactSha256).toBeUndefined()
  })
})

describe('#70 v3.2 M2-B：migrateTicketWorkflow 审批门禁', () => {
  it('未批准的发版票（带 plan / 无 plan 的发版身份）迁出到其它流程 production-deploy → release_approval_required；票完全不变', async () => {
    await hostClaim('main-A', 'device-A')
    for (const plan of [true, false] as const) {
      const ticketId = await seedReleaseTicket({ plan })
      const before = await ticketOf(ticketId)
      await expect(service.migrateTicketWorkflow(
        ticketId, { targetWorkflowId: 't-other', targetNodeId: 'production-deploy', reason: '换流程' }, 'main-A',
      )).rejects.toMatchObject({ code: 'release_approval_required' })
      const after = await ticketOf(ticketId)
      expect(after.workflowId).toBe('release-flow')
      expect(after.status).toBe('release-plan')
      expect(after.version).toBe(before.version)
      expect(after.release?.approval).toBeUndefined()
    }
  })

  it('普通票迁入发版流程的审批后 / 可部署节点 → release_approval_required；迁入审批前节点允许', async () => {
    await hostClaim('main-A', 'device-A')
    const ticket = await service.createTicket({ projectId, title: '普通票', workflowId: 't-other', autoDispatch: false })
    await store.update((state) => {
      state.tickets.find((t) => t.id === ticket.id)!.status = 'todo'
    })
    await expect(service.migrateTicketWorkflow(
      ticket.id, { targetWorkflowId: 'release-flow', targetNodeId: 'production-deploy' }, 'main-A',
    )).rejects.toMatchObject({ code: 'release_approval_required' })

    const moved = await service.migrateTicketWorkflow(
      ticket.id, { targetWorkflowId: 'release-flow', targetNodeId: 'release-plan' }, 'main-A',
    )
    expect(moved.ticket.workflowId).toBe('release-flow')
    expect(moved.ticket.status).toBe('release-plan')
  })

  it('已批准的发版票可迁出；迁出后 D1（rev == plan.commit）/ D2（artifactSha256 必填）仍按 plan 锚生效', async () => {
    await hostClaim('main-A', 'device-A')
    const ticketId = await seedReleaseTicket({ approval: 'approved' })
    const migrated = await service.migrateTicketWorkflow(
      ticketId, { targetWorkflowId: 't-other', targetNodeId: 'production-deploy', reason: '换流程继续上线' }, 'main-A',
    )
    expect(migrated.ticket.workflowId).toBe('t-other')
    expect(migrated.ticket.status).toBe('production-deploy')
    expect(migrated.ticket.release?.plan).toBeDefined()
    // 迁出后 workflowId 不再是 release-flow —— D1 / D2 仍生效。
    await expect(service.recordDeploy(ticketId, '迁移后上线', 'main', { rev: previous, artifactSha256: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'deploy_commit_mismatch' })
    await expect(service.recordDeploy(ticketId, '迁移后上线', 'main', { rev: head }))
      .rejects.toMatchObject({ code: 'artifact_sha256_required' })
    const deployed = await service.recordDeploy(ticketId, '迁移后上线', 'main', { rev: head, artifactSha256: 'b'.repeat(64) })
    expect(deployed.deployedRev).toBe(head)
    expect(deployed.deployedArtifactSha256).toBe('b'.repeat(64))
  })
})

describe('#70 v3.2 M2-C：模板编辑 / 覆盖导入保护审批门禁', () => {
  it('模板有未批准在途发版票时：加绕过边 / 删审批节点 / 改写审批语义 → release_approval_pending（force 也不放行），票与模板原样', async () => {
    await hostClaim('main-A', 'device-A')
    const ticketId = await seedReleaseTicket()
    const beforeTicket = await ticketOf(ticketId)
    const beforeWorkflow = JSON.parse(JSON.stringify((await service.read()).state.workflows.find((w) => w.templateId === 'release-flow')!))

    // 只加 release-plan → production-deploy 直连边。
    await expect(service.editWorkflow('release-flow', [{ op: 'add_edge', from: 'release-plan', to: 'production-deploy' }], { actorSessionId: 'main-A' }))
      .rejects.toMatchObject({ code: 'release_approval_pending' })
    // P6：同批 remove_step + add_edge（force 也不行）。
    await expect(service.editWorkflow('release-flow', [
      { op: 'remove_step', step_id: 'release-approval' },
      { op: 'add_edge', from: 'release-plan', to: 'production-deploy' },
    ], { actorSessionId: 'main-A', force: true })).rejects.toMatchObject({ code: 'release_approval_pending' })
    // 只删审批节点会先被既有可达性校验拒绝（invalid_workflow）；模板同样不变。
    await expect(service.editWorkflow('release-flow', [{ op: 'remove_step', step_id: 'release-approval' }], { actorSessionId: 'main-A', force: true }))
      .rejects.toMatchObject({ code: 'invalid_workflow' })
    // 改写审批语义（去掉 approvalBy / approvalKind）。
    await expect(service.editWorkflow('release-flow', [
      { op: 'update_step', step_id: 'release-approval', fields: { approvalBy: undefined, approvalKind: undefined } },
    ], { actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_pending' })

    const afterTicket = await ticketOf(ticketId)
    expect(afterTicket.status).toBe('release-plan')
    expect(afterTicket.release?.approval).toBeUndefined()
    expect(afterTicket.workflowSteps.some((s) => s.id === 'release-approval')).toBe(true)
    const afterWorkflow = (await service.read()).state.workflows.find((w) => w.templateId === 'release-flow')!
    expect(JSON.parse(JSON.stringify(afterWorkflow))).toEqual(beforeWorkflow)

    // 审批完成后按既定规则允许编辑（同一个 release-flow 模板）。
    await service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意本次发版', userQuote: '同意发布 1.0.0',
      actorSessionId: 'main-A', localDeviceId: 'device-A',
    })
    const edited = await service.editWorkflow('release-flow', [
      { op: 'remove_step', step_id: 'release-approval' },
      { op: 'add_edge', from: 'release-plan', to: 'production-deploy' },
    ], { actorSessionId: 'main-A', force: true })
    expect(edited.workflow.steps.some((s) => s.id === 'release-approval')).toBe(false)
  })

  it('importWorkflow(overwrite) 同样不能删除审批门禁 / 加绕过边', async () => {
    await hostClaim('main-A', 'device-A')
    await seedReleaseTicket()
    const before = JSON.parse(JSON.stringify((await service.read()).state.workflows.find((w) => w.templateId === 'release-flow')!))
    const overwritten: WorkflowDef = {
      ...releaseFlow,
      version: '2',
      steps: releaseFlow.steps.filter((s) => s.id !== 'release-approval'),
      edges: [
        ...releaseFlow.edges.filter((e) => e.from !== 'release-approval' && e.to !== 'release-approval'),
        { from: 'release-plan', to: 'production-deploy' },
      ],
    }
    await expect(service.importWorkflow(overwritten, { overwrite: true, actorSessionId: 'main-A' }))
      .rejects.toMatchObject({ code: 'release_approval_pending' })
    const after = (await service.read()).state.workflows.find((w) => w.templateId === 'release-flow')!
    expect(JSON.parse(JSON.stringify(after))).toEqual(before)

    // 只加绕过边（保留审批节点）也被拒。
    const bypassOnly: WorkflowDef = {
      ...releaseFlow,
      version: '3',
      edges: [...releaseFlow.edges, { from: 'release-plan', to: 'production-deploy' }],
    }
    await expect(service.importWorkflow(bypassOnly, { overwrite: true, actorSessionId: 'main-A' }))
      .rejects.toMatchObject({ code: 'release_approval_pending' })
  })

  it('没有未批准在途发版票时，既有编辑不受影响（非门禁编辑 / 普通流程）', async () => {
    await hostClaim('main-A', 'device-A')
    // 普通流程编辑照常。
    const edited = await service.editWorkflow('t-other', [{ op: 'rename_workflow', name: '其它流程（改名）' }], { actorSessionId: 'main-A' })
    expect(edited.workflow.name).toBe('其它流程（改名）')
    // 发版流程没有在途未批准票时也可编辑。
    const renamed = await service.editWorkflow('release-flow', [{ op: 'rename_workflow', name: '发版流程（改名）' }], { actorSessionId: 'main-A' })
    expect(renamed.workflow.name).toBe('发版流程（改名）')
  })
})

describe('#70 M3-A：reject 边按目标语义豁免（不再整体跳过）', () => {
  it('在途未批准发版票存在时：新增 / 改成指向审批后 / 部署 / 终态的 reject 边 → release_approval_pending；回滚侧 reject 边仍放行', async () => {
    await hostClaim('main-A', 'device-A')
    await seedReleaseTicket()

    // 新增 release-plan → production-deploy 的 reject 边（r8 P2 的路径）。
    await expect(service.editWorkflow('release-flow', [
      { op: 'add_edge', from: 'release-plan', to: 'production-deploy', kind: 'reject' },
    ], { actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_pending' })
    // 把既有 forward 边（审批门禁 → 部署）改成 reject。
    await expect(service.editWorkflow('release-flow', [
      { op: 'update_edge', from: 'release-approval', to: 'production-deploy', kind: 'reject' },
    ], { actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_pending' })
    // 真正回滚侧（目标不在审批后集合 / 不是部署 / 终态）：新增 reject 边仍放行。
    const allowed = await service.editWorkflow('release-flow', [
      { op: 'add_edge', from: 'release-plan', to: 'release-rollback', kind: 'reject' },
    ], { actorSessionId: 'main-A' })
    expect(allowed.workflow.edges.some((e) => e.from === 'release-plan' && e.to === 'release-rollback' && e.kind === 'reject')).toBe(true)
  })

  it('reject 边已被写进票快照时：从审批前 / 审批后沿 reject 推向部署 / 验证仍需审批，票不动；真回滚仍放行', async () => {
    await hostClaim('main-A', 'device-A')
    // 审批前 → production-deploy（reject）。
    const fromPlan = await seedReleaseTicket()
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === fromPlan)!
      current.workflowEdges = [...current.workflowEdges, { from: 'release-plan', to: 'production-deploy', kind: 'reject' }]
    })
    const before = await ticketOf(fromPlan)
    await expect(service.moveTicket({ ticketId: fromPlan, to: 'production-deploy', actor: 'main', verdict: 'fail' }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    const after = await ticketOf(fromPlan)
    expect(after.status).toBe('release-plan')
    expect(after.version).toBe(before.version)
    expect(after.release?.approval).toBeUndefined()

    // 已在审批后（production-deploy）→ production-smoke 的 reject 边同样要审批。
    const fromDeploy = await seedReleaseTicket({ status: 'production-deploy' })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === fromDeploy)!
      current.workflowEdges = [...current.workflowEdges, { from: 'production-deploy', to: 'production-smoke', kind: 'reject' }]
    })
    await expect(service.moveTicket({ ticketId: fromDeploy, to: 'production-smoke', actor: 'main', verdict: 'fail' }))
      .rejects.toMatchObject({ code: 'release_approval_required' })

    // 真正的回滚（production-smoke → release-rollback，reject）仍不要求审批。
    const rollback = await seedReleaseTicket({ status: 'production-smoke' })
    const rolled = await service.moveTicket({ ticketId: rollback, to: 'release-rollback', actor: 'main', verdict: 'fail' })
    expect(rolled.ticket.status).toBe('release-rollback')
    expect(rolled.ticket.release?.approval).toBeUndefined()
  })

  it('未批准票存在时，把已批准的部署后节点边改成 reject 不构成新的绕过（审批后侧允许改 kind），但迁移仍要求 approval', async () => {
    await hostClaim('main-A', 'device-A')
    await seedReleaseTicket()
    // production-deploy 已在审批后侧：把它的前向边改成 reject 不被模板门禁拦（但如果后面真有未批准票，迁移仍按目标语义要审批）。
    const edited = await service.editWorkflow('release-flow', [
      { op: 'update_edge', from: 'production-deploy', to: 'production-smoke', kind: 'reject' },
    ], { actorSessionId: 'main-A' })
    expect(edited.workflow.edges.find((e) => e.from === 'production-deploy' && e.to === 'production-smoke')?.kind).toBe('reject')
  })
})

describe('#70 M3-B：parentId 不再豁免发版审批锚', () => {
  it('set_ticket_parent 把带 plan 的发版票挂成子任务 → release_ticket_parent_forbidden，票不变；解除父关系不清审批锚', async () => {
    await hostClaim('main-A', 'device-A')
    const releaseId = await seedReleaseTicket()
    const normal = await service.createTicket({ projectId, title: '普通父任务', workflowId: 't-other', autoDispatch: false })
    const before = await ticketOf(releaseId)
    await expect(service.setTicketParent(releaseId, normal.id, 'main'))
      .rejects.toMatchObject({ code: 'release_ticket_parent_forbidden' })
    const after = await ticketOf(releaseId)
    expect(after.parentId).toBeUndefined()
    expect(after.status).toBe('release-plan')
    expect(after.version).toBe(before.version)

    // 直接改 store 造出历史 / 被篡改的子任务关系：审批锚、C2、D1 / D2 仍按 release.plan 生效。
    await store.update((state) => {
      state.tickets.find((t) => t.id === releaseId)!.parentId = normal.id
    })
    await expect(service.moveTicket({ ticketId: releaseId, to: 'production-deploy', actor: 'main', verdict: 'pass' }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    await expect(service.moveTicket({
      ticketId: releaseId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意本次发版', actorSessionId: 'main-A', localDeviceId: 'device-A',
    })).rejects.toMatchObject({ code: 'user_quote_required' })
    await expect(service.recordDeploy(releaseId, '上线', 'main', { rev: head, artifactSha256: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'release_approval_required' })

    // 批准后 D1（rev == plan.commit）/ D2（artifactSha256 必填）同样不被 parentId 放过。
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === releaseId)!
      current.release!.approval = {
        planId: 'plan-1', planHash: 'hash-1', decision: 'approved', decidedBy: 'user', via: 'workbench', decidedAt: 2,
      }
    })
    await expect(service.recordDeploy(releaseId, '上线', 'main', { rev: previous, artifactSha256: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'deploy_commit_mismatch' })
    await expect(service.recordDeploy(releaseId, '上线', 'main', { rev: head }))
      .rejects.toMatchObject({ code: 'artifact_sha256_required' })
    const deployed = await service.recordDeploy(releaseId, '上线', 'main', { rev: head, artifactSha256: 'a'.repeat(64) })
    expect(deployed.deployedRev).toBe(head)

    // 解除父子关系不受限（不会削弱保障）：解除后仍是发版票。
    const detached = await service.setTicketParent(releaseId, null, 'main')
    expect(detached.parentId).toBeUndefined()
    const again = await seedReleaseTicket()
    await store.update((state) => {
      state.tickets.find((t) => t.id === again)!.parentId = normal.id
    })
    const removed = await service.setTicketParent(again, null, 'main')
    expect(removed.parentId).toBeUndefined()
    await expect(service.moveTicket({ ticketId: again, to: 'production-deploy', actor: 'main', verdict: 'pass' }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
  })
})

describe('#70 M3-C：evidence:deploy 部署语义节点 + record_result 同尺子', () => {
  it('在途未批准发版票存在时，新增 evidence:deploy 节点并从前置节点直连 → release_approval_pending，模板不变', async () => {
    await hostClaim('main-A', 'device-A')
    await seedReleaseTicket()
    const before = JSON.parse(JSON.stringify((await service.read()).state.workflows.find((w) => w.templateId === 'release-flow')!))
    await expect(service.editWorkflow('release-flow', [
      { op: 'add_step', id: 'shadow-deploy', name: '影子部署', evidence: 'deploy' },
      { op: 'add_edge', from: 'release-plan', to: 'shadow-deploy' },
      { op: 'add_edge', from: 'shadow-deploy', to: 'release-approval' },
    ], { actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_pending' })
    const after = (await service.read()).state.workflows.find((w) => w.templateId === 'release-flow')!
    expect(JSON.parse(JSON.stringify(after))).toEqual(before)
  })

  it('审批前新增的 evidence:deploy 节点：未批准 move 到它被拒；批准后 record_result 仍要求 approval / D1 / D2，成功才写 deployed* 并追加发版记录', async () => {
    await hostClaim('main-A', 'device-A')
    // 没有在途未批准发版票时先把 deploy 语义节点加进模板（合法通道，模拟已落盘的自定义发版流程）。
    await service.editWorkflow('release-flow', [
      { op: 'add_step', id: 'shadow-deploy', name: '影子部署', evidence: 'deploy' },
      { op: 'add_edge', from: 'release-plan', to: 'shadow-deploy' },
      { op: 'add_edge', from: 'shadow-deploy', to: 'release-approval' },
    ], { actorSessionId: 'main-A' })

    // 未批准：从 release-plan 迁到 shadow-deploy（evidence:'deploy'）必须审批。
    const unapprovedMove = await seedReleaseTicket()
    await expect(service.moveTicket({ ticketId: unapprovedMove, to: 'shadow-deploy', actor: 'main', verdict: 'pass' }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    expect((await ticketOf(unapprovedMove)).status).toBe('release-plan')
    // 租约持有者 + overrideReason + userQuote → 通过并写 approval。
    const moved = await service.moveTicket({
      ticketId: unapprovedMove, to: 'shadow-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意本次发版', userQuote: '同意发布 1.0.0',
      actorSessionId: 'main-A', localDeviceId: 'device-A',
    })
    expect(moved.ticket.status).toBe('shadow-deploy')
    expect(moved.ticket.release?.approval).toMatchObject({ decision: 'approved', via: 'chat' })

    // record_result 在 deploy 语义节点完成：无 approval → 拒绝，不写 deployed*。
    const noApproval = await seedReleaseTicket({ status: 'shadow-deploy' })
    await service.dispatch({ ticketId: noApproval, nodeId: 'shadow-deploy', orchestratorSessionId: 'main-A' })
    await expect(service.recordResult({
      ticketId: noApproval, nodeId: 'shadow-deploy', status: 'completed', verdict: 'pass',
      summary: '部署完成', rev: head, artifactSha256: 'a'.repeat(64),
    }, { source: 'main', actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_required' })
    let t = await ticketOf(noApproval)
    expect(t.deployedRev).toBeUndefined()
    expect(t.deployedAt).toBeUndefined()
    expect(t.deployedArtifactSha256).toBeUndefined()

    // 已批准：rev ≠ plan.commit → deploy_commit_mismatch；缺 sha → artifact_sha256_required；格式不对 → artifact_sha256_invalid。
    const approved = await seedReleaseTicket({ status: 'shadow-deploy', approval: 'approved' })
    await service.dispatch({ ticketId: approved, nodeId: 'shadow-deploy', orchestratorSessionId: 'main-A' })
    const record = (extra: Record<string, unknown>) => service.recordResult({
      ticketId: approved, nodeId: 'shadow-deploy', status: 'completed', verdict: 'pass', summary: '部署完成', ...extra,
    } as any, { source: 'main', actorSessionId: 'main-A' })
    await expect(record({ rev: previous, artifactSha256: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'deploy_commit_mismatch' })
    await expect(record({ rev: head }))
      .rejects.toMatchObject({ code: 'artifact_sha256_required' })
    await expect(record({ rev: head, artifactSha256: 'not-a-sha' }))
      .rejects.toMatchObject({ code: 'artifact_sha256_invalid' })
    t = await ticketOf(approved)
    expect(t.deployedRev).toBeUndefined()

    // 成功：写 deployed*，并把实际部署行追加进 docs/releases/<version>.md 的「上线执行记录」。
    await mkdir(join(repo, 'docs', 'releases'), { recursive: true })
    await writeFile(join(repo, 'docs', 'releases', '1.0.0.md'), '# 发版记录\n\n## 上线执行记录\n', 'utf8')
    const sha = 'b'.repeat(64)
    const ok = await record({ rev: head, artifactSha256: sha })
    expect(ok.ticket.deployedRev).toBe(head)
    expect(ok.ticket.deployedArtifactSha256).toBe(sha)
    expect(ok.ticket.deployedAt).toBeDefined()
    const doc = await readFile(join(repo, 'docs', 'releases', '1.0.0.md'), 'utf8')
    expect(doc).toContain(`- 实际部署：${head} · 产物 SHA-256：${sha}`)
  })
})
