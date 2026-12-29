// #70 v3.4（M4，code-review r9 唯一阻断）：
// 审批 / 部署指纹的统一判据不能只锚在 release.plan / release-flow / 模板 kind='release'。
// 默认模板 software-dev-standard（kind 未定义）本身带 release-approval（approvalBy=user + approvalKind=release）
// 与 production-deploy；给「冻结快照含 release 审批门禁 + 当前位于发版段」补稳定锚：
// - 标准模板 release-plan 无 plan 时，绑票非租约会话 override 直跳 production-deploy / 进入审批门禁 → release_plan_missing；
// - record_deploy 被 approval 闸门拒绝，票不动、无 deployed*；
// - 带 plan 的票回滚（release-rollback → release-plan）清空 release 后仍在发版段 → 未重新 prepare / 批准前继续被拒；
// - 自定义 release 模板去掉 kind 后（无在途未批准票时允许），回滚清空 plan 后仍不得免审批部署（快照门禁锚）；
// - 发版前节点（review / staging-deploy，含真实 hotfix record_deploy）不受影响。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { Ticket, WorkflowDef } from '../src/domain/types'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

/** 自定义 release 模板（kind='release'，后续测试里覆盖导入去掉 kind）。 */
const customReleaseFlow: WorkflowDef = {
  templateId: 'custom-release',
  name: '自定义发版流程',
  version: '1',
  kind: 'release',
  steps: [
    { id: 'release-plan', title: '发布准备', requiresReleasePlan: true },
    { id: 'release-approval', title: '待用户发布审批', gate: true, approvalBy: 'user', approvalKind: 'release', skippable: false },
    { id: 'production-deploy', title: '正式发布', evidence: 'release', deploymentScope: 'production', requiresReleaseApproval: true, requiresReleaseLive: true, skippable: false },
    { id: 'production-smoke', title: '正式环境验证', gate: true, evidence: 'qa', requiresReleaseLive: true, skippable: false },
    { id: 'release-rollback', title: '回滚正式发布', evidence: 'release', recoveryKind: 'release-rollback', skippable: false },
  ],
  edges: [
    { from: 'release-plan', to: 'release-approval' },
    { from: 'release-approval', to: 'production-deploy' },
    { from: 'release-approval', to: 'release-plan', kind: 'reject' },
    { from: 'production-deploy', to: 'production-smoke' },
    { from: 'production-deploy', to: 'release-rollback', kind: 'reject' },
    { from: 'production-smoke', to: 'done' },
    { from: 'production-smoke', to: 'release-rollback', kind: 'reject' },
    { from: 'release-rollback', to: 'release-plan' },
  ],
}

let tmp: string
let origin: string
let repo: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string
let commit: string
let previous: string

const exec = (sessionId: string) => ({ agent: { sessionId }, signal: new AbortController().signal })

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-release-segment-'))
  origin = join(tmp, 'origin.git')
  repo = join(tmp, 'repo')
  await mkdir(origin, { recursive: true })
  await git(origin, ['init', '--bare', '-q', '-b', 'main'])
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'dev@test.local'])
  await git(repo, ['config', 'user.name', 'Dev'])
  await writeFile(join(repo, 'README.md'), 'init\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'init'])
  previous = await git(repo, ['rev-parse', 'HEAD'])
  await git(repo, ['remote', 'add', 'origin', origin])
  await git(repo, ['push', '-q', '-u', 'origin', 'main'])
  await writeFile(join(repo, 'next.txt'), 'next\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'next'])
  await git(repo, ['push', '-q', 'origin', 'main'])
  commit = await git(repo, ['rev-parse', 'HEAD'])

  store = createStore(join(tmp, 'data'))
  service = new WorkbenchService(store)
  const standard = JSON.parse(await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8')) as WorkflowDef
  await service.seedBuiltinTemplates([standard])
  await service.importWorkflow(customReleaseFlow)
  const project = await service.createProject({
    name: '发版段锚点项目',
    repoPath: repo,
    baseBranch: 'main',
    defaultWorkflowId: 'software-dev-standard',
  })
  projectId = project.id
  await service.setProjectWorkflows({ projectId, workflowIds: ['software-dev-standard', 'custom-release'] })
  // 只要有正式目标就能 prepareReleasePlan（web 目标不要求 App 构建配置）。
  await service.setProjectDelivery(projectId, {
    projectType: 'web',
    targets: [{ id: 'prod-web', kind: 'web', environment: 'production' }],
  })
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

async function ticketOf(id: string): Promise<Ticket> {
  return (await service.read()).state.tickets.find((t) => t.id === id)!
}

/** 置一张票到 release-plan（已合并当前 main、回归通过、有 worktree），可选绑定编排会话。 */
async function seedReleasePlanTicket(
  workflowId = 'software-dev-standard',
  bindSessionId?: string,
): Promise<string> {
  const ticket = await service.createTicket({ projectId, title: `发版票 ${workflowId}`, workflowId, autoDispatch: false })
  const prep = await service.prepareWorktree(ticket.id, join(tmp, 'worktrees'))
  await store.update((state) => {
    const current = state.tickets.find((t) => t.id === ticket.id)!
    current.status = 'release-plan'
    current.mergedAt = 900
    current.mergedRev = commit
    current.worktree = prep.ticket.worktree
    current.stagingRegression = {
      id: 'reg-1',
      commit,
      targetIds: [],
      verdict: 'pass',
      summary: '测试服务器回归通过',
      actor: 'tester',
      testedAt: 901,
    }
  })
  if (bindSessionId) await service.bindSession(ticket.id, bindSessionId, { hostAuthorized: true })
  return ticket.id
}

async function hostClaim(sessionId: string, deviceId: string): Promise<void> {
  await service.setMainSession(projectId, sessionId, { hostAuthorized: true, deviceId })
}

describe('#70 M4（v3.4）：标准模板无 plan 的发版段同样受审批 / 指纹约束', () => {
  it('release-plan 无 plan：绑票非租约会话 override 直跳部署 / 进入审批门禁 → release_plan_missing，票不变；record_deploy 被拒；prepare + 租约 + quote 后通过', async () => {
    await hostClaim('main-A', 'device-A')
    const ticketId = await seedReleasePlanTicket('software-dev-standard', 'session-bound')
    const before = await ticketOf(ticketId)
    const activityCount = (await service.read()).state.activities.filter((a) => a.ticketId === ticketId).length

    // 1) no_edge 直跳 production-deploy（r9 P6）：legacy 发布门禁不再仅凭普通 main override 放行。
    await expect(service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意本次发版', userQuote: '同意发布 1.0.0',
      actorSessionId: 'session-bound', localDeviceId: 'device-B',
    })).rejects.toMatchObject({ code: 'release_plan_missing' })

    // 2) 进入审批门禁本身也必须先 prepare，不能靠 override 跳进 gate。
    await expect(service.moveTicket({
      ticketId, to: 'release-approval', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意本次发版',
      actorSessionId: 'session-bound', localDeviceId: 'device-B',
    })).rejects.toMatchObject({ code: 'release_plan_missing' })

    // 3) record_deploy：发版段无 approval → 拒绝，落任何部署事实前就失败。
    await expect(service.recordDeploy(ticketId, '上线', 'main', { rev: commit, artifactSha256: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'release_approval_required' })

    const after = await ticketOf(ticketId)
    expect(after.status).toBe('release-plan')
    expect(after.version).toBe(before.version)
    expect(after.release).toBeUndefined()
    expect(after.deployedRev).toBeUndefined()
    expect(after.deployedAt).toBeUndefined()
    expect(after.deployedArtifactSha256).toBeUndefined()
    expect((await service.read()).state.activities.filter((a) => a.ticketId === ticketId).length).toBe(activityCount)

    // 4) 正常路径：prepare → 租约持有者 + overrideReason + 逐字 userQuote → 写 approval 并通过；随后部署指纹闭环通过。
    const prepared = await service.prepareReleasePlan(ticketId)
    const plan = prepared.release!.plan!
    const moved = await service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意本次发版', userQuote: '同意发布 1.0.0',
      actorSessionId: 'main-A', localDeviceId: 'device-A',
    })
    expect(moved.ticket.status).toBe('production-deploy')
    expect(moved.ticket.release?.approval).toMatchObject({
      decision: 'approved', decidedBy: 'main', via: 'chat', planId: plan.id, planHash: plan.hash, quote: '同意发布 1.0.0',
    })
    const sha = 'a'.repeat(64)
    const deployed = await service.recordDeploy(ticketId, '上线并验证', 'main', { rev: commit, artifactSha256: sha })
    expect(deployed.deployedRev).toBe(commit)
    expect(deployed.deployedArtifactSha256).toBe(sha)
  })
})

describe('#70 M4（v3.4）：回滚清空 release 后仍受约束，重新 prepare + approve 才放行', () => {
  it('带 plan 批准 → production-smoke → release-rollback → release-plan（release 清空）→ move / record_deploy 被拒 → 重新 prepare + 批准后 D1 / D2 生效并成功', async () => {
    await hostClaim('main-A', 'device-A')
    const ticketId = await seedReleasePlanTicket('software-dev-standard', 'session-bound')

    const prepared = await service.prepareReleasePlan(ticketId)
    const oldPlanId = prepared.release!.plan!.id
    await service.moveTicket({ ticketId, to: 'release-approval', actor: 'main' })
    const approved = await service.decideReleaseApproval(ticketId, 'pass', '允许发布', 'production-deploy')
    expect(approved.ticket.status).toBe('production-deploy')
    expect(approved.ticket.release?.approval).toMatchObject({ decision: 'approved', decidedBy: 'user', via: 'workbench' })
    // 模拟已上线（不真跑 host 发布器）：审批重放放行跨边界，release_not_live 用 main override 留痕。
    await service.moveTicket({
      ticketId, to: 'production-smoke', actor: 'main', verdict: 'pass', mainOverrideReason: '模拟正式目标已 live',
    })
    // 正式环境验证失败 → 回滚侧（reject 边免审批）。
    const rolled = await service.moveTicket({ ticketId, to: 'release-rollback', actor: 'main', verdict: 'fail' })
    expect(rolled.ticket.status).toBe('release-rollback')
    // 回滚侧 → 发布准备：旧计划 / 审批 / 执行结果失效。
    const cleared = await service.moveTicket({ ticketId, to: 'release-plan', actor: 'main' })
    expect(cleared.ticket.status).toBe('release-plan')
    expect(cleared.ticket.release?.plan).toBeUndefined()
    expect(cleared.ticket.release?.approval).toBeUndefined()

    // 未重新 prepare：绑票非租约会话 override 直跳部署 → 仍按发版段锚被拒（P7），票不动。
    const beforeMove = await ticketOf(ticketId)
    await expect(service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户同意重新发布', userQuote: '同意发布 1.0.0',
      actorSessionId: 'session-bound', localDeviceId: 'device-B',
    })).rejects.toMatchObject({ code: 'release_plan_missing' })
    // record_deploy 同样被拒（不是只看 plan 是否存在）。
    await expect(service.recordDeploy(ticketId, '上线', 'main', { rev: commit, artifactSha256: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    const unchanged = await ticketOf(ticketId)
    expect(unchanged.status).toBe('release-plan')
    expect(unchanged.version).toBe(beforeMove.version)
    expect(unchanged.deployedRev).toBeUndefined()
    expect(unchanged.deployedArtifactSha256).toBeUndefined()

    // 重新 prepare：新计划（新 id）；未批准前 move 需要 C2 的租约 / 原话 / override，缺一不可。
    const reprepared = await service.prepareReleasePlan(ticketId)
    const newPlan = reprepared.release!.plan!
    expect(newPlan.id).not.toBe(oldPlanId)
    await expect(service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户同意重新发布', userQuote: '同意发布 1.0.0',
      actorSessionId: 'session-bound', localDeviceId: 'device-B',
    })).rejects.toMatchObject({ code: 'main_lease_required' })
    await expect(service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户同意重新发布',
      actorSessionId: 'main-A', localDeviceId: 'device-A',
    })).rejects.toMatchObject({ code: 'user_quote_required' })
    await expect(service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      userQuote: '同意发布 1.0.0',
      actorSessionId: 'main-A', localDeviceId: 'device-A',
    })).rejects.toMatchObject({ code: 'release_approval_required' })
    await expect(service.recordDeploy(ticketId, '上线', 'main', { rev: commit, artifactSha256: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'release_approval_required' })

    // 租约持有者 + overrideReason + quote → 写新 approval 并放行；D1（rev != plan.commit）/ D2（缺 sha）仍生效。
    const moved = await service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户同意重新发布', userQuote: '同意发布 1.0.0',
      actorSessionId: 'main-A', localDeviceId: 'device-A',
    })
    expect(moved.ticket.status).toBe('production-deploy')
    expect(moved.ticket.release?.approval).toMatchObject({ decision: 'approved', via: 'chat', planId: newPlan.id, planHash: newPlan.hash })
    await expect(service.recordDeploy(ticketId, '上线', 'main', { rev: previous, artifactSha256: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'deploy_commit_mismatch' })
    await expect(service.recordDeploy(ticketId, '上线', 'main', { rev: commit }))
      .rejects.toMatchObject({ code: 'artifact_sha256_required' })
    const sha = 'c'.repeat(64)
    const deployed = await service.recordDeploy(ticketId, '上线并验证', 'main', { rev: commit, artifactSha256: sha })
    expect(deployed.deployedRev).toBe(commit)
    expect(deployed.deployedArtifactSha256).toBe(sha)
  })
})

describe('#70 M4（v3.4）：kind 被去掉的自定义 release 模板仍由快照门禁锚约束', () => {
  it('获批后覆盖导入去掉 kind（无在途未批准票）→ 回滚清空 release → 直跳部署 / record_deploy 仍被拒；重新 prepare + approve 通过', async () => {
    await hostClaim('main-A', 'device-A')
    const ticketId = await seedReleasePlanTicket('custom-release', 'session-bound')
    await service.prepareReleasePlan(ticketId)
    await service.moveTicket({ ticketId, to: 'release-approval', actor: 'main' })
    await service.decideReleaseApproval(ticketId, 'pass', '允许发布', 'production-deploy')
    await service.moveTicket({
      ticketId, to: 'production-smoke', actor: 'main', verdict: 'pass', mainOverrideReason: '模拟正式目标已 live',
    })

    // 已获批（无未批准在途票）→ 允许覆盖导入；去掉模板 kind 身份（快照门禁仍在票上）。
    const stripped: WorkflowDef = { ...customReleaseFlow, kind: undefined, version: '2' }
    const imported = await service.importWorkflow(stripped, { overwrite: true })
    expect(imported.overwritten).toBe(true)
    const template = (await service.read()).state.workflows.find((w) => w.templateId === 'custom-release')!
    expect(template.kind).toBeUndefined()
    expect((await ticketOf(ticketId)).workflowSteps.some((s) => s.id === 'release-approval')).toBe(true)

    await service.moveTicket({ ticketId, to: 'release-rollback', actor: 'main', verdict: 'fail' })
    const cleared = await service.moveTicket({ ticketId, to: 'release-plan', actor: 'main' })
    expect(cleared.ticket.status).toBe('release-plan')
    expect(cleared.ticket.release).toBeUndefined()

    // kind 已不在：仍因「冻结快照含 release 审批门禁 + 当前在发版段」受约束。
    const before = await ticketOf(ticketId)
    await expect(service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户同意重新发布', userQuote: '同意发布 1.0.0',
      actorSessionId: 'session-bound', localDeviceId: 'device-B',
    })).rejects.toMatchObject({ code: 'release_plan_missing' })
    await expect(service.recordDeploy(ticketId, '上线', 'main', { rev: commit, artifactSha256: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    const after = await ticketOf(ticketId)
    expect(after.status).toBe('release-plan')
    expect(after.version).toBe(before.version)
    expect(after.deployedRev).toBeUndefined()

    // 重新 prepare + 租约持有者 + quote 批准后正常通过。
    await service.prepareReleasePlan(ticketId)
    const moved = await service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户同意重新发布', userQuote: '同意发布 1.0.0',
      actorSessionId: 'main-A', localDeviceId: 'device-A',
    })
    expect(moved.ticket.status).toBe('production-deploy')
    expect(moved.ticket.release?.approval).toMatchObject({ decision: 'approved', via: 'chat' })
    const deployed = await service.recordDeploy(ticketId, '上线并验证', 'main', { rev: commit, artifactSha256: 'd'.repeat(64) })
    expect(deployed.deployedRev).toBe(commit)
  })
})

describe('#70 M4（v3.4）：同一扩展判据覆盖 migrate / remap / set_ticket_parent / record_result', () => {
  it('标准模板无 plan 的发版段票：migrate 出 / 挂父 / remap 进部署 / record_result 均被拒；普通票迁入标准模板 production-deploy 被拒、迁入 release-plan 允许', async () => {
    await hostClaim('main-A', 'device-A')
    // 无门禁普通流程，用于「迁出到普通流程的部署落点」。
    await service.importWorkflow({
      templateId: 't-other-release',
      name: '无门禁普通流程',
      version: '1',
      steps: [
        { id: 'todo', title: '待办', isStart: true },
        { id: 'production-deploy', title: '上线部署', evidence: 'deploy', deploymentScope: 'production' },
      ],
      edges: [{ from: 'todo', to: 'production-deploy' }],
    })
    await service.setProjectWorkflows({ projectId, workflowIds: ['software-dev-standard', 'custom-release', 't-other-release'] })

    // 1) migrate 出到普通流程的 deploy 节点 → 仍按发版段锚要求审批。
    const ticketId = await seedReleasePlanTicket()
    await expect(service.migrateTicketWorkflow(
      ticketId, { targetWorkflowId: 't-other-release', targetNodeId: 'production-deploy', reason: '换流程' }, 'main-A',
    )).rejects.toMatchObject({ code: 'release_approval_required' })
    const afterMigrate = await ticketOf(ticketId)
    expect(afterMigrate.workflowId).toBe('software-dev-standard')
    expect(afterMigrate.status).toBe('release-plan')

    // 2) set_ticket_parent 不能把发版段票挂成子任务。
    const parent = await service.createTicket({ projectId, title: '普通父任务', workflowId: 't-other-release', autoDispatch: false })
    await expect(service.setTicketParent(ticketId, parent.id, 'main'))
      .rejects.toMatchObject({ code: 'release_ticket_parent_forbidden' })

    // 3) remap：待映射票也不能直接映射进 production-deploy；映射到 release-plan 允许。
    const remapId = await seedReleasePlanTicket()
    await store.update((state) => {
      state.tickets.find((t) => t.id === remapId)!.needsMapping = true
    })
    await expect(service.remapTicket(remapId, 'production-deploy'))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    const remapped = await service.remapTicket(remapId, 'release-plan')
    expect(remapped.needsMapping).toBe(false)

    // 4) record_result 在标准模板 production-deploy（无 approval / 无 plan）被拒，且不写 deployed*。
    await store.update((state) => {
      state.tickets.find((t) => t.id === ticketId)!.status = 'production-deploy'
    })
    await service.dispatch({ ticketId, nodeId: 'production-deploy', orchestratorSessionId: 'main-A' })
    await expect(service.recordResult({
      ticketId, nodeId: 'production-deploy', status: 'completed', verdict: 'pass', summary: '部署完成',
      rev: commit, artifactSha256: 'a'.repeat(64),
    }, { source: 'main', actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_required' })
    const afterResult = await ticketOf(ticketId)
    expect(afterResult.deployedRev).toBeUndefined()
    expect(afterResult.deployedAt).toBeUndefined()
    expect(afterResult.deployedArtifactSha256).toBeUndefined()

    // 5) 普通票迁入标准模板（kind 未定义但有审批门禁）的 production-deploy → 拒绝；迁入审批前 release-plan 允许。
    const normal = await service.createTicket({ projectId, title: '普通票', workflowId: 't-other-release', autoDispatch: false })
    await store.update((state) => {
      state.tickets.find((t) => t.id === normal.id)!.status = 'todo'
    })
    await expect(service.migrateTicketWorkflow(
      normal.id, { targetWorkflowId: 'software-dev-standard', targetNodeId: 'production-deploy' }, 'main-A',
    )).rejects.toMatchObject({ code: 'release_approval_required' })
    const moved = await service.migrateTicketWorkflow(
      normal.id, { targetWorkflowId: 'software-dev-standard', targetNodeId: 'release-plan' }, 'main-A',
    )
    expect(moved.ticket.workflowId).toBe('software-dev-standard')
    expect(moved.ticket.status).toBe('release-plan')
  })
})

describe('#70 M4（v3.4）：发版前节点 / 无门禁流程不受影响', () => {
  it('标准模板发版前节点（code-review / qa-testing / staging-deploy / staging-regression）的 hotfix record_deploy 仍不需要 approval / artifactSha256；override 直跳 done 照常放行', async () => {
    await hostClaim('main-A', 'device-A')
    for (const status of ['code-review', 'qa-testing', 'staging-deploy', 'staging-regression'] as const) {
      const ticket = await service.createTicket({ projectId, title: `发版前${status}`, autoDispatch: false })
      await store.update((state) => {
        const current = state.tickets.find((t) => t.id === ticket.id)!
        current.status = status
        current.mergedRev = commit
      })
      // 发版前节点：没有 release.plan / approval，模板虽含 release 审批门禁也不在发版段 → 照常记录 hotfix 上线。
      // v3.7（M9）：这些票的 releaseGateSeen 已为 true（快照含门禁），但当前快照仍含门禁，不触发新增的部署事实兜底闸门。
      const deployed = await service.recordDeploy(ticket.id, `发版前 hotfix（${status}）`, 'main', { rev: commit })
      expect(deployed.deployedRev).toBe(commit)
      expect(deployed.deployedArtifactSha256).toBeUndefined()
      expect(deployed.releaseGateSeen).toBe(true)
      expect(deployed.releaseApprovalRequired).toBeUndefined()
    }

    // 发版前节点 override 直跳 done 照常放行（不因模板含门禁而要求发布审批）。
    const ticket = await service.createTicket({ projectId, title: '发版前直接结束', autoDispatch: false })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.status = 'code-review'
      current.mergedRev = commit
    })
    const done = await service.moveTicket({
      ticketId: ticket.id, to: 'done', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户确认本轮不发版、直接结束', skipRemaining: true, skipReason: '本地交付',
    })
    expect(done.ticket.status).toBe('done')
  })

  it('无 release 审批门禁的普通流程（t-other）部署语义节点 record_deploy 不受影响', async () => {
    await service.importWorkflow({
      templateId: 't-other-release',
      name: '无门禁普通流程',
      version: '1',
      steps: [
        { id: 'todo', title: '待办', isStart: true },
        { id: 'production-deploy', title: '上线部署', evidence: 'deploy', deploymentScope: 'production' },
      ],
      edges: [{ from: 'todo', to: 'production-deploy' }],
    })
    await service.setProjectWorkflows({ projectId, workflowIds: ['software-dev-standard', 'custom-release', 't-other-release'] })
    const ticket = await service.createTicket({ projectId, title: '普通流程部署', workflowId: 't-other-release', autoDispatch: false })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.status = 'production-deploy'
      current.mergedRev = commit
    })
    const deployed = await service.recordDeploy(ticket.id, '普通流程 hotfix 上线', 'main', { rev: commit })
    expect(deployed.deployedRev).toBe(commit)
    expect(deployed.deployedArtifactSha256).toBeUndefined()
  })
})

describe('#70 v3.5（M5）：发版段语义字段保护（edit_workflow / import_workflow(overwrite)）+ 系统态不清锚', () => {
  it('在途未批准发版票存在时：削 requiresReleasePlan / production-deploy 语义 → 409 release_approval_pending，模板与票原样；旧旁路 move blocked / deploy 仍被拒', async () => {
    await hostClaim('main-A', 'device-A')
    const ticketId = await seedReleasePlanTicket('software-dev-standard', 'session-bound')
    const beforeTicket = await ticketOf(ticketId)
    // 内置模板先经 set_builtin(false) 放行覆盖（本次运行内），审批门禁仍须生效。
    await service.editWorkflow('software-dev-standard', [{ op: 'set_builtin', builtin: false }], { actorSessionId: 'main-A' })
    const beforeWorkflow = JSON.parse(JSON.stringify(
      (await service.read()).state.workflows.find((w) => w.templateId === 'software-dev-standard')!,
    ))

    // r10 E1 / E1b：把 release-plan.requiresReleasePlan 置 false（票会掉出发版段判据）→ 409。
    await expect(service.editWorkflow('software-dev-standard', [
      { op: 'update_step', step_id: 'release-plan', fields: { requiresReleasePlan: false } },
    ], { actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_pending' })
    // 削 production-deploy 的发版语义（去掉 scope / approval / live）→ 409。
    await expect(service.editWorkflow('software-dev-standard', [
      { op: 'update_step', step_id: 'production-deploy', fields: { deploymentScope: undefined, requiresReleaseApproval: undefined, requiresReleaseLive: undefined } },
    ], { actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_pending' })
    // 覆盖导入同样受保护（同一语义削弱的整体替换）。
    const current = (await service.read()).state.workflows.find((w) => w.templateId === 'software-dev-standard')!
    const weakened: WorkflowDef = {
      ...JSON.parse(JSON.stringify(current)),
      version: '99',
      steps: current.steps.map((s) => (s.id === 'release-plan' ? { ...s, requiresReleasePlan: false } : s)),
    }
    await expect(service.importWorkflow(weakened, { overwrite: true, actorSessionId: 'main-A' }))
      .rejects.toMatchObject({ code: 'release_approval_pending' })

    const afterWorkflow = JSON.parse(JSON.stringify(
      (await service.read()).state.workflows.find((w) => w.templateId === 'software-dev-standard')!,
    ))
    expect(afterWorkflow).toEqual(beforeWorkflow)
    const afterTicket = await ticketOf(ticketId)
    expect(afterTicket.status).toBe('release-plan')
    expect(afterTicket.version).toBe(beforeTicket.version)
    expect(afterTicket.release).toEqual(beforeTicket.release)
    expect(afterTicket.deployedRev).toBeUndefined()
    expect(afterTicket.deployedAt).toBeUndefined()
    expect(afterTicket.deployedArtifactSha256).toBeUndefined()

    // r10 E1b / E4：原有的两条旁路仍被拦（release-plan → blocked / 直跳 production-deploy）。
    await expect(service.moveTicket({
      ticketId, to: 'blocked', actor: 'main', reason: '暂停',
    })).rejects.toMatchObject({ code: 'release_plan_missing' })
    await expect(service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意本次发版', userQuote: '同意发布 1.0.0',
      actorSessionId: 'session-bound', localDeviceId: 'device-B',
    })).rejects.toMatchObject({ code: 'release_plan_missing' })
    await expect(service.recordDeploy(ticketId, '上线', 'main', { rev: commit }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    const still = await ticketOf(ticketId)
    expect(still.status).toBe('release-plan')
    expect(still.deployedRev).toBeUndefined()
    expect(still.deployedArtifactSha256).toBeUndefined()
  })

  it('blocked 取 blockedFrom 保持锚（存量无意图票）：blocked 后 record_deploy 被拒；blocked → cancelled 先固化意图，终态部署写仍 fail-closed', async () => {
    await hostClaim('main-A', 'device-A')
    const ticketId = await seedReleasePlanTicket()
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticketId)!
      current.status = 'blocked'
      current.blockedFrom = 'release-plan'
    })
    // 直接造出的存量票还没有持久化意图，判据靠「blockedFrom + 快照门禁」成立。
    expect((await ticketOf(ticketId)).releaseApprovalRequired).toBeUndefined()
    await expect(service.recordDeploy(ticketId, '上线', 'main', { rev: commit }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    await expect(service.moveTicket({
      ticketId, to: 'release-plan', actor: 'main',
    })).resolves.toMatchObject({ ticket: { status: 'release-plan' } })
    expect((await ticketOf(ticketId)).releaseApprovalRequired).toBe(true)

    // 回到 blocked → cancelled：离开 blocked 会清 blockedFrom，但意图已固化，不能靠取消把锚洗掉。
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticketId)!
      current.status = 'blocked'
      current.blockedFrom = 'release-plan'
      delete current.releaseApprovalRequired
    })
    const cancelled = await service.moveTicket({
      ticketId, to: 'cancelled', actor: 'main', mainOverrideReason: '取消发布', reason: '取消发布',
    })
    expect(cancelled.ticket.status).toBe('cancelled')
    expect(cancelled.ticket.releaseApprovalRequired).toBe(true)
    await expect(service.recordDeploy(ticketId, '上线', 'main', { rev: commit }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    const finalTicket = await ticketOf(ticketId)
    expect(finalTicket.deployedRev).toBeUndefined()
    expect(finalTicket.deployedAt).toBeUndefined()
    expect(finalTicket.deployedArtifactSha256).toBeUndefined()
  })
})

describe('#70 v3.5（M6）：进入发版段固化意图，迁移 / 模板刷新 / blocked 都不丢锚', () => {
  it('staging-regression --move--> release-plan 置位；不相关模板编辑保留；迁到无门禁模板的审批前节点携带意图，move / blocked / record_deploy 仍受约束；再迁入带门禁模板 release-plan 仍允许', async () => {
    await hostClaim('main-A', 'device-A')
    await service.importWorkflow({
      templateId: 't-other-release',
      name: '无门禁普通流程',
      version: '1',
      steps: [
        { id: 'todo', title: '待办', isStart: true },
        { id: 'production-deploy', title: '上线部署', evidence: 'deploy', deploymentScope: 'production' },
      ],
      edges: [{ from: 'todo', to: 'production-deploy' }],
    })
    await service.setProjectWorkflows({ projectId, workflowIds: ['software-dev-standard', 'custom-release', 't-other-release'] })

    // 发版前节点（真实 move 进来）：此时还没有意图；搬进 release-plan 时置位。
    const ticketId = await seedReleasePlanTicket()
    await store.update((state) => {
      state.tickets.find((t) => t.id === ticketId)!.status = 'staging-regression'
    })
    expect((await ticketOf(ticketId)).releaseApprovalRequired).toBeUndefined()
    const entered = await service.moveTicket({ ticketId, to: 'release-plan', actor: 'main', verdict: 'pass' })
    expect(entered.ticket.status).toBe('release-plan')
    expect(entered.ticket.releaseApprovalRequired).toBe(true)

    // 不相关模板编辑（改工作流名）刷新快照后意图仍在。
    await service.editWorkflow('software-dev-standard', [{ op: 'rename_workflow', name: '软件研发流程（v3.5 回归）' }], { actorSessionId: 'main-A' })
    expect((await ticketOf(ticketId)).releaseApprovalRequired).toBe(true)

    // r10 E2：迁到无门禁模板的审批前节点 todo —— 允许迁出，但持久化意图被携带。
    const migrated = await service.migrateTicketWorkflow(
      ticketId, { targetWorkflowId: 't-other-release', targetNodeId: 'todo', reason: '换流程继续' }, 'main-A',
    )
    expect(migrated.ticket.workflowId).toBe('t-other-release')
    expect(migrated.ticket.status).toBe('todo')
    expect(migrated.ticket.releaseApprovalRequired).toBe(true)

    // 同模板 move 到 production-deploy：仍受审批锚约束（无 plan → release_plan_missing；不再免审批直进）。
    const beforeMove = migrated.ticket.version
    await expect(service.moveTicket({
      ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意本次发版', userQuote: '同意发布 1.0.0',
      actorSessionId: 'main-A', localDeviceId: 'device-A',
    })).rejects.toMatchObject({ code: 'release_plan_missing' })
    expect((await ticketOf(ticketId)).status).toBe('todo')
    expect((await ticketOf(ticketId)).version).toBe(beforeMove)
    await expect(service.recordDeploy(ticketId, '上线', 'main', { rev: commit }))
      .rejects.toMatchObject({ code: 'release_approval_required' })

    // 强制挪到部署节点后 record_deploy 仍被拒、不写 deployed*（r10 E2 的落盘旁路被封死）。
    await store.update((state) => {
      state.tickets.find((t) => t.id === ticketId)!.status = 'production-deploy'
    })
    await expect(service.recordDeploy(ticketId, '上线', 'main', { rev: commit }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    const noDeploy = await ticketOf(ticketId)
    expect(noDeploy.deployedRev).toBeUndefined()
    expect(noDeploy.deployedAt).toBeUndefined()
    expect(noDeploy.deployedArtifactSha256).toBeUndefined()

    // move → blocked：意图不清。
    const blocked = await service.moveTicket({
      ticketId, to: 'blocked', actor: 'main', mainOverrideReason: '暂停上线', reason: '暂停',
    })
    expect(blocked.ticket.status).toBe('blocked')
    expect(blocked.ticket.releaseApprovalRequired).toBe(true)
    await expect(service.recordDeploy(ticketId, '上线', 'main', { rev: commit }))
      .rejects.toMatchObject({ code: 'release_approval_required' })

    // 迁到带门禁模板的审批前节点 release-plan：仍允许；意图保持。
    const target = await service.migrateTicketWorkflow(
      ticketId, { targetWorkflowId: 'software-dev-standard', targetNodeId: 'release-plan' }, 'main-A',
    )
    expect(target.ticket.workflowId).toBe('software-dev-standard')
    expect(target.ticket.status).toBe('release-plan')
    expect(target.ticket.releaseApprovalRequired).toBe(true)
  })
})

describe('#70 v3.5（M7）：发版前节点的模板编辑门禁收紧 + 不相关编辑不误伤', () => {
  it('票在 staging-regression（发版前）时：删审批门禁 + 加绕过边（edit / import overwrite）→ 409 release_approval_pending；模板原样；改工作流名 / 改其它节点照常放行', async () => {
    await hostClaim('main-A', 'device-A')
    const ticket = await service.createTicket({ projectId, title: '发版前在途票', autoDispatch: false })
    await store.update((state) => {
      state.tickets.find((t) => t.id === ticket.id)!.status = 'staging-regression'
    })
    // 内置模板先经 set_builtin(false) 放行覆盖（本次运行内），审批门禁仍须生效。
    await service.editWorkflow('software-dev-standard', [{ op: 'set_builtin', builtin: false }], { actorSessionId: 'main-A' })
    const beforeWorkflow = JSON.parse(JSON.stringify(
      (await service.read()).state.workflows.find((w) => w.templateId === 'software-dev-standard')!,
    ))

    // r10 E3：删 release-approval + 加 staging-regression → production-deploy 直连边。
    await expect(service.editWorkflow('software-dev-standard', [
      { op: 'remove_step', step_id: 'release-approval' },
      { op: 'add_edge', from: 'staging-regression', to: 'production-deploy' },
    ], { actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_pending' })
    // 只削发版段语义同样被拦。
    await expect(service.editWorkflow('software-dev-standard', [
      { op: 'update_step', step_id: 'release-plan', fields: { requiresReleasePlan: false } },
    ], { actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_pending' })
    // 覆盖导入（去掉审批门禁 + 绕过边）同样被拦。
    const current = (await service.read()).state.workflows.find((w) => w.templateId === 'software-dev-standard')!
    const stripped: WorkflowDef = {
      ...JSON.parse(JSON.stringify(current)),
      version: '100',
      steps: current.steps.filter((s) => s.id !== 'release-approval'),
      edges: [
        ...current.edges.filter((e) => e.from !== 'release-approval' && e.to !== 'release-approval'),
        { from: 'staging-regression', to: 'production-deploy' },
      ],
    }
    await expect(service.importWorkflow(stripped, { overwrite: true, actorSessionId: 'main-A' }))
      .rejects.toMatchObject({ code: 'release_approval_pending' })
    expect(JSON.parse(JSON.stringify(
      (await service.read()).state.workflows.find((w) => w.templateId === 'software-dev-standard')!,
    ))).toEqual(beforeWorkflow)

    // 不相关编辑（改工作流名 / 改其它节点的文案）照常放行；票仍停留在 staging-regression（未被模板刷新改掉）。
    const renamed = await service.editWorkflow('software-dev-standard', [
      { op: 'rename_workflow', name: '软件研发流程' },
    ], { actorSessionId: 'main-A' })
    expect(renamed.applied).toBe(1)
    const edited = await service.editWorkflow('software-dev-standard', [
      { op: 'update_step', step_id: 'dev-backend', fields: { description: '后端开发（文案调整）' } },
    ], { actorSessionId: 'main-A' })
    expect(edited.applied).toBe(1)
    const after = await ticketOf(ticket.id)
    expect(after.status).toBe('staging-regression')
    expect(after.workflowSteps.some((s) => s.id === 'release-approval')).toBe(true)
    expect(after.workflowSteps.some((s) => s.id === 'staging-regression')).toBe(true)
    expect(after.workflowSteps.some((s) => s.id === 'production-deploy')).toBe(true)
  })
})

describe('#70 v3.6（M8）：发版前票换流程到无门禁且可发布的模板 → 403，审批意图不随快照丢失', () => {
  it('staging-regression 票迁到无门禁部署模板的 production-deploy → 403 票不变；先迁 todo → 携带意图、move / record_deploy 仍受约束；迁到无交付语义普通流程不置意图且 done 照常', async () => {
    await hostClaim('main-A', 'device-A')
    const ticket = await service.createTicket({ projectId, title: '发版前在途票', autoDispatch: false })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.status = 'staging-regression'
      current.mergedRev = commit
    })
    const before = await ticketOf(ticket.id)
    expect(before.releaseApprovalRequired).toBeUndefined()
    expect(before.workflowSteps?.some((s) => s.id === 'release-approval')).toBe(true)

    // 无门禁、但带正式发布 / 部署语义的模板（r11 M8 的 t-evil-release 同形）。
    await service.importWorkflow({
      templateId: 't-other-release',
      name: '无门禁可发布流程',
      version: '1',
      steps: [
        { id: 'todo', title: '待办', isStart: true },
        { id: 'production-deploy', title: '上线部署', evidence: 'deploy', deploymentScope: 'production' },
      ],
      edges: [{ from: 'todo', to: 'production-deploy' }],
    })
    // 无门禁、无任何发布 / 部署语义的普通文档流程（反例）。
    await service.importWorkflow({
      templateId: 't-plain-docs',
      name: '普通文档流程',
      version: '1',
      steps: [{ id: 'todo', title: '待办', isStart: true }],
      edges: [{ from: 'todo', to: 'done' }],
    })
    await service.setProjectWorkflows({
      projectId,
      workflowIds: ['software-dev-standard', 'custom-release', 't-other-release', 't-plain-docs'],
    })

    // P6-A：直接落到 deployment 节点 → 403，票完全不变。
    await expect(service.migrateTicketWorkflow(
      ticket.id, { targetWorkflowId: 't-other-release', targetNodeId: 'production-deploy', reason: '换流程继续发版' }, 'main-A',
    )).rejects.toMatchObject({ code: 'release_approval_required' })
    const rejected = await ticketOf(ticket.id)
    expect(rejected.workflowId).toBe('software-dev-standard')
    expect(rejected.status).toBe('staging-regression')
    expect(rejected.version).toBe(before.version)
    expect(rejected.releaseApprovalRequired).toBeUndefined()
    expect((await service.read()).state.activities.filter((a) => a.ticketId === ticket.id && a.text.includes('换流程迁移')))
      .toHaveLength(0)

    // P6-B：先迁到审批前节点 todo 允许，但意图必须随迁移固化；随后 move / record_deploy 仍被拒。
    const migrated = await service.migrateTicketWorkflow(
      ticket.id, { targetWorkflowId: 't-other-release', targetNodeId: 'todo', reason: '换流程继续发版' }, 'main-A',
    )
    expect(migrated.ticket.workflowId).toBe('t-other-release')
    expect(migrated.ticket.status).toBe('todo')
    expect(migrated.ticket.releaseApprovalRequired).toBe(true)
    const beforeMove = migrated.ticket.version
    await expect(service.moveTicket({
      ticketId: ticket.id, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意本次发版', userQuote: '同意发布 1.0.0',
      actorSessionId: 'main-A', localDeviceId: 'device-A',
    })).rejects.toMatchObject({ code: 'release_plan_missing' })
    expect((await ticketOf(ticket.id)).status).toBe('todo')
    expect((await ticketOf(ticket.id)).version).toBe(beforeMove)
    await expect(service.recordDeploy(ticket.id, '上线', 'main', { rev: commit }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    const noDeploy = await ticketOf(ticket.id)
    expect(noDeploy.deployedRev).toBeUndefined()
    expect(noDeploy.deployedArtifactSha256).toBeUndefined()

    // 反例：另起一张发版前票迁到无门禁且无发布 / 部署语义的普通流程 → 照常迁移，不误置意图，done 不被审批卡死。
    const plain = await service.createTicket({ projectId, title: '发版前转普通流程', autoDispatch: false })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === plain.id)!
      current.status = 'staging-regression'
      current.mergedRev = commit
    })
    const moved = await service.migrateTicketWorkflow(
      plain.id, { targetWorkflowId: 't-plain-docs', targetNodeId: 'todo', reason: '转普通文档流程' }, 'main-A',
    )
    expect(moved.ticket.workflowId).toBe('t-plain-docs')
    expect(moved.ticket.status).toBe('todo')
    expect(moved.ticket.releaseApprovalRequired).toBeUndefined()
    // v3.7（M9）：换流程迁出带门禁快照后仍保留「曾在带门禁流程里」的单调标记；但它不等同于审批意图，不卡普通 done。
    expect(moved.ticket.releaseGateSeen).toBe(true)
    const done = await service.moveTicket({
      ticketId: plain.id, to: 'done', actor: 'main',
      mainOverrideReason: '本地交付，不发版', skipRemaining: true, skipReason: '本地交付',
    })
    expect(done.ticket.status).toBe('done')
    expect(done.ticket.releaseApprovalRequired).toBeUndefined()
    expect(done.ticket.releaseGateSeen).toBe(true)
  })

  it('remapTicket 同一判据：源快照含门禁、当前模板已无门禁且可发布 → 交付落点 403，审批前落点携带意图', async () => {
    await hostClaim('main-A', 'device-A')
    await service.importWorkflow({
      templateId: 't-other-release',
      name: '无门禁可发布流程',
      version: '1',
      steps: [
        { id: 'todo', title: '待办', isStart: true },
        { id: 'production-deploy', title: '上线部署', evidence: 'deploy', deploymentScope: 'production' },
      ],
      edges: [{ from: 'todo', to: 'production-deploy' }],
    })
    await service.setProjectWorkflows({
      projectId,
      workflowIds: ['software-dev-standard', 'custom-release', 't-other-release'],
    })
    const ticket = await service.createTicket({ projectId, title: '待映射发版前票', autoDispatch: false })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.status = 'staging-regression'
      current.needsMapping = true
    })

    // 模拟模板改版后当前模板已无审批门禁、但票的冻结快照仍带门禁（存量 / 历史数据形状）。
    await store.update((state) => {
      const wf = state.workflows.find((w) => w.templateId === 'software-dev-standard')!
      wf.steps = wf.steps.filter((s) => s.id !== 'release-approval')
      wf.edges = [
        ...wf.edges.filter((e) => e.from !== 'release-approval' && e.to !== 'release-approval'),
        { from: 'staging-regression', to: 'production-deploy' },
      ]
    })

    // 交付落点：先固化意图 → 现有落点检查拒绝（票回滚，意图也不落盘）。
    await expect(service.remapTicket(ticket.id, 'production-deploy'))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    const afterReject = await ticketOf(ticket.id)
    expect(afterReject.status).toBe('staging-regression')
    expect(afterReject.needsMapping).toBe(true)
    expect(afterReject.releaseApprovalRequired).toBeUndefined()

    // 审批前落点：允许映射，但意图被携带；此后 record_deploy 受 C/D 约束。
    const remapped = await service.remapTicket(ticket.id, 'staging-regression')
    expect(remapped.needsMapping).toBe(false)
    expect(remapped.status).toBe('staging-regression')
    expect(remapped.releaseApprovalRequired).toBe(true)
    await expect(service.recordDeploy(ticket.id, '上线', 'main', { rev: commit }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    const afterRejectDeploy = await ticketOf(ticket.id)
    expect(afterRejectDeploy.deployedRev).toBeUndefined()
    expect(afterRejectDeploy.deployedArtifactSha256).toBeUndefined()
  })
})

describe('#70 v3.7（M9）：两步链「迁到无发布语义流程 → 模板新增 deploy 语义」仍被部署事实闸门拒绝', () => {
  it('edit_workflow：staging-regression 票迁到无门禁普通流程 → 模板新增 deploy 语义 → move 到该节点 → record_deploy / record_result 均 403 release_approval_required，不写 deployed*', async () => {
    await hostClaim('main-A', 'device-A')
    const ticket = await service.createTicket({ projectId, title: '两步链 edit', autoDispatch: false })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.status = 'staging-regression'
      current.mergedRev = commit
      // 模拟存量票（v3.7 之前建票、没有 releaseGateSeen）：离开带门禁快照时仍必须补记该标记。
      delete current.releaseGateSeen
    })
    const before = await ticketOf(ticket.id)
    expect(before.releaseGateSeen).toBeUndefined()
    expect(before.releaseApprovalRequired).toBeUndefined()
    expect(before.workflowSteps.some((s) => s.id === 'release-approval')).toBe(true)

    // 无门禁、无任何发布 / 部署语义的普通流程。
    await service.importWorkflow({
      templateId: 't-plain-steps',
      name: '普通两步流程',
      version: '1',
      steps: [
        { id: 'todo', title: '待办', isStart: true },
        { id: 'build', title: '构建' },
      ],
      edges: [{ from: 'todo', to: 'build' }],
    })
    await service.setProjectWorkflows({
      projectId,
      workflowIds: ['software-dev-standard', 'custom-release', 't-plain-steps'],
    })

    // 第一步：迁到普通流程。目标无发布语义 → 仍不置审批意图；但「曾在带门禁快照」的标记必须在替换快照前补记。
    const migrated = await service.migrateTicketWorkflow(
      ticket.id, { targetWorkflowId: 't-plain-steps', targetNodeId: 'todo', reason: '转普通流程' }, 'main-A',
    )
    expect(migrated.ticket.workflowId).toBe('t-plain-steps')
    expect(migrated.ticket.status).toBe('todo')
    expect(migrated.ticket.releaseApprovalRequired).toBeUndefined()
    expect(migrated.ticket.releaseGateSeen).toBe(true)

    // 第二步：给该模板新增 deploy 语义节点（正常模板演进照常放行；闸门在部署事实写入处）。
    const edited = await service.editWorkflow('t-plain-steps', [
      { op: 'add_step', id: 'ship', name: '上线部署', after: 'build', evidence: 'deploy' },
      { op: 'add_edge', from: 'build', to: 'ship' },
      { op: 'update_step', step_id: 'ship', fields: { deploymentScope: 'production' } },
    ], { actorSessionId: 'main-A' })
    expect(edited.applied).toBe(3)
    const refreshed = await ticketOf(ticket.id)
    expect(refreshed.workflowSteps.some((s) => s.id === 'ship' && s.evidence === 'deploy' && s.deploymentScope === 'production')).toBe(true)
    expect(refreshed.releaseGateSeen).toBe(true)
    expect(refreshed.releaseApprovalRequired).toBeUndefined()

    // 票可以走到该节点（审批意图未被误置 → move 不要求 plan）；但部署事实写入被拒。
    await service.moveTicket({ ticketId: ticket.id, to: 'build', actor: 'main' })
    const atShip = await service.moveTicket({ ticketId: ticket.id, to: 'ship', actor: 'main' })
    expect(atShip.ticket.status).toBe('ship')

    await expect(service.recordDeploy(ticket.id, '上线', 'main', { rev: commit, artifactSha256: 'c'.repeat(64) }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    // 普通 main override 也不能绕过审批闸门。
    await expect(service.recordDeploy(ticket.id, '上线', 'main', {
      rev: commit, artifactSha256: 'c'.repeat(64), mainOverrideReason: '用户要求直接上线',
    })).rejects.toMatchObject({ code: 'release_approval_required' })
    let after = await ticketOf(ticket.id)
    expect(after.deployedRev).toBeUndefined()
    expect(after.deployedAt).toBeUndefined()
    expect(after.deployedArtifactSha256).toBeUndefined()

    // 同一把尺子覆盖 record_result 的部署语义分支。
    await service.dispatch({ ticketId: ticket.id, nodeId: 'ship', orchestratorSessionId: 'main-A' })
    await expect(service.recordResult({
      ticketId: ticket.id, nodeId: 'ship', status: 'completed', verdict: 'pass',
      summary: '部署完成', rev: commit, artifactSha256: 'c'.repeat(64),
    }, { source: 'main', actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_required' })
    after = await ticketOf(ticket.id)
    expect(after.deployedRev).toBeUndefined()
    expect(after.deployedAt).toBeUndefined()
    expect(after.deployedArtifactSha256).toBeUndefined()
    expect(after.releaseApprovalRequired).toBeUndefined()
  })

  it('import_workflow(overwrite)：同一两步链的覆盖导入变体同样被部署事实闸门拒绝，不写 deployed*', async () => {
    await hostClaim('main-A', 'device-A')
    const ticket = await service.createTicket({ projectId, title: '两步链 import', autoDispatch: false })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.status = 'staging-regression'
      current.mergedRev = commit
    })

    await service.importWorkflow({
      templateId: 't-plain-overwrite',
      name: '普通覆盖流程',
      version: '1',
      steps: [
        { id: 'todo', title: '待办', isStart: true },
        { id: 'build', title: '构建' },
      ],
      edges: [{ from: 'todo', to: 'build' }],
    })
    await service.setProjectWorkflows({
      projectId,
      workflowIds: ['software-dev-standard', 'custom-release', 't-plain-overwrite'],
    })
    const migrated = await service.migrateTicketWorkflow(
      ticket.id, { targetWorkflowId: 't-plain-overwrite', targetNodeId: 'todo', reason: '转普通流程' }, 'main-A',
    )
    expect(migrated.ticket.releaseGateSeen).toBe(true)
    expect(migrated.ticket.releaseApprovalRequired).toBeUndefined()

    // 覆盖导入（第二条模板入口）整体替换为带 deploy 语义的新版本 —— 无相关受保护在途票时照常放行。
    await service.importWorkflow({
      templateId: 't-plain-overwrite',
      name: '普通覆盖流程',
      version: '2',
      steps: [
        { id: 'todo', title: '待办', isStart: true },
        { id: 'build', title: '构建' },
        { id: 'ship', title: '上线部署', evidence: 'deploy', deploymentScope: 'production' },
      ],
      edges: [
        { from: 'todo', to: 'build' },
        { from: 'build', to: 'ship' },
        { from: 'ship', to: 'done' },
      ],
    }, { overwrite: true, actorSessionId: 'main-A' })
    const refreshed = await ticketOf(ticket.id)
    expect(refreshed.workflowSteps.some((s) => s.id === 'ship' && s.evidence === 'deploy')).toBe(true)
    expect(refreshed.releaseGateSeen).toBe(true)
    expect(refreshed.releaseApprovalRequired).toBeUndefined()

    await service.moveTicket({ ticketId: ticket.id, to: 'build', actor: 'main' })
    await service.moveTicket({ ticketId: ticket.id, to: 'ship', actor: 'main' })
    await expect(service.recordDeploy(ticket.id, '上线', 'main', { rev: commit, artifactSha256: 'd'.repeat(64) }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    const after = await ticketOf(ticket.id)
    expect(after.deployedRev).toBeUndefined()
    expect(after.deployedAt).toBeUndefined()
    expect(after.deployedArtifactSha256).toBeUndefined()
  })

  it('remapTicket：源快照含门禁、当前模板已无门禁且无发布语义 → 映射前补记 releaseGateSeen，之后模板新增 deploy 语义仍被拒', async () => {
    await hostClaim('main-A', 'device-A')
    await service.importWorkflow({
      templateId: 't-plain-remap',
      name: '普通待映射流程',
      version: '1',
      steps: [{ id: 'todo', title: '待办', isStart: true }],
      edges: [{ from: 'todo', to: 'done' }],
    })
    await service.setProjectWorkflows({
      projectId,
      workflowIds: ['software-dev-standard', 'custom-release', 't-plain-remap'],
    })
    const ticket = await service.createTicket({ projectId, title: '待映射两步链', autoDispatch: false })
    // 存量形状：票已指向无门禁普通模板，但冻结快照仍是带 release 审批门禁的旧快照。
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.status = 'staging-regression'
      current.workflowId = 't-plain-remap'
      current.workflowVersion = '1'
      current.needsMapping = true
      delete current.releaseGateSeen
    })
    const before = await ticketOf(ticket.id)
    expect(before.workflowSteps.some((s) => s.id === 'release-approval')).toBe(true)
    expect(before.releaseGateSeen).toBeUndefined()

    // 映射到普通流程的审批前节点：允许，但「曾在带门禁快照」的标记必须保留。
    const remapped = await service.remapTicket(ticket.id, 'todo')
    expect(remapped.status).toBe('todo')
    expect(remapped.needsMapping).toBe(false)
    expect(remapped.releaseGateSeen).toBe(true)
    expect(remapped.releaseApprovalRequired).toBeUndefined()
    expect(remapped.workflowSteps.some((s) => s.id === 'release-approval')).toBe(false)

    // 再给该普通模板新增 deploy 语义 → 部署事实仍被审批闸门拒绝。
    await service.editWorkflow('t-plain-remap', [
      { op: 'add_step', id: 'ship', name: '上线部署', after: 'todo', evidence: 'deploy' },
      { op: 'add_edge', from: 'todo', to: 'ship' },
    ], { actorSessionId: 'main-A' })
    await service.moveTicket({ ticketId: ticket.id, to: 'ship', actor: 'main' })
    await expect(service.recordDeploy(ticket.id, '上线', 'main', { rev: commit, artifactSha256: 'e'.repeat(64) }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    const after = await ticketOf(ticket.id)
    expect(after.deployedRev).toBeUndefined()
    expect(after.deployedArtifactSha256).toBeUndefined()
  })

  it('反例：成员发版流程（kind=release 无门禁）与源 / 目标都无门禁的普通迁移照旧，不置任何发版标记', async () => {
    await hostClaim('main-A', 'device-A')
    await service.importWorkflow({
      templateId: 't-member-release',
      name: '成员发版流程',
      version: '1',
      kind: 'release',
      steps: [
        { id: 'todo', title: '待办', isStart: true },
        { id: 'ship', title: '发布', evidence: 'deploy' },
        { id: 'release-wait', title: '待发版', awaitingRelease: true },
      ],
      edges: [{ from: 'todo', to: 'ship' }, { from: 'ship', to: 'release-wait' }],
    })
    await service.importWorkflow({
      templateId: 't-plain-target',
      name: '普通目标流程',
      version: '1',
      steps: [{ id: 'todo', title: '待办', isStart: true }],
      edges: [{ from: 'todo', to: 'done' }],
    })
    await service.setProjectWorkflows({
      projectId,
      workflowIds: ['software-dev-standard', 'custom-release', 't-member-release', 't-plain-target'],
    })

    // 成员发版流程（kind=release，无审批门禁）的票照旧可以 hotfix 记录上线。
    const member = await service.createTicket({ projectId, title: '成员发版票', workflowId: 't-member-release', autoDispatch: false })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === member.id)!
      current.status = 'ship'
      current.mergedRev = commit
    })
    const memberBefore = await ticketOf(member.id)
    expect(memberBefore.releaseGateSeen).toBeUndefined()
    expect(memberBefore.releaseApprovalRequired).toBeUndefined()
    const deployed = await service.recordDeploy(member.id, '成员发版 hotfix 上线', 'main', { rev: commit })
    expect(deployed.deployedRev).toBe(commit)
    expect(deployed.deployedArtifactSha256).toBeUndefined()
    expect(deployed.releaseGateSeen).toBeUndefined()

    // 源 / 目标都无门禁的普通迁移照常，不置意图 / 标记，done 不被审批卡死。
    const plain = await service.createTicket({ projectId, title: '无门禁迁移', workflowId: 't-plain-target', autoDispatch: false })
    const moved = await service.migrateTicketWorkflow(
      plain.id, { targetWorkflowId: 't-member-release', targetNodeId: 'todo', reason: '换到成员发版流程的待办' }, 'main-A',
    )
    expect(moved.ticket.workflowId).toBe('t-member-release')
    expect(moved.ticket.status).toBe('todo')
    expect(moved.ticket.releaseGateSeen).toBeUndefined()
    expect(moved.ticket.releaseApprovalRequired).toBeUndefined()
    const done = await service.moveTicket({
      ticketId: plain.id, to: 'done', actor: 'main',
      mainOverrideReason: '本地交付', skipRemaining: true, skipReason: '本地交付',
    })
    expect(done.ticket.status).toBe('done')
    expect(done.ticket.releaseGateSeen).toBeUndefined()
  })
})

// exec 仅用于保持与其他测试文件一致的解构习惯（本文件全部走 service 层）。
void exec
