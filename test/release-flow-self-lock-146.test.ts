// #146（#70 M4 v3.4 自锁）：release-flow 发版票 stocking → release-plan 不应要求已有 ReleasePlan。
// 根因：moveCrossesReleaseApprovalBoundary 用 isReleaseShipmentNode 判「审批后」，线上 revision 6 的
// release-plan 带 requiresReleasePlan:true + evidence:'release'，被误当发布节点 → 无 plan 进不去发布准备。
// 覆盖 PRD §3.2：T1–T10（模板形态用 release-flow revision 6 原样快照 fixture）。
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

let tmp: string
let repo: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string
let commit: string
let previous: string
let releaseFlowV6: WorkflowDef

async function readReleaseFlowV6(): Promise<WorkflowDef> {
  return JSON.parse(await readFile(new URL('./fixtures/t146/release-flow-rev6.json', import.meta.url), 'utf8')) as WorkflowDef
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-release-selflock-'))
  repo = join(tmp, 'repo')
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
  commit = await git(repo, ['rev-parse', 'HEAD'])

  store = createStore(join(tmp, 'data'))
  service = new WorkbenchService(store)
  releaseFlowV6 = await readReleaseFlowV6()
  await service.importWorkflow(releaseFlowV6)
  const project = await service.createProject({
    name: 'release-flow 自锁回归项目',
    repoPath: repo,
    baseBranch: 'main',
    defaultWorkflowId: 'release-flow',
  })
  projectId = project.id
  await service.setProjectWorkflows({ projectId, workflowIds: ['release-flow'] })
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

async function newStockingTicket(): Promise<Ticket> {
  return service.createTicket({
    creatorSessionId: 'main-A',
    projectId,
    title: '发版 1.0.0：release-flow 自锁回归',
    workflowId: 'release-flow',
    releaseVersion: '1.0.0',
    autoDispatch: false,
  })
}

/** 给 stocking 票补上 worktree / 已合并 commit / 测试服务器回归（prepareReleasePlan 的前置）。 */
async function seedPrepareInputs(ticketId: string): Promise<void> {
  const prep = await service.prepareWorktree(ticketId, join(tmp, 'worktrees'))
  await store.update((state) => {
    const current = state.tickets.find((t) => t.id === ticketId)!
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
}

/** 建一张已 prepare 的票，并推进到 release-approval（完整前置：stocking → release-plan → prepare → 审批）。 */
async function seedApprovalTicket(): Promise<string> {
  const ticket = await newStockingTicket()
  await seedPrepareInputs(ticket.id)
  await service.moveTicket({ ticketId: ticket.id, to: 'release-plan', actor: 'main' })
  await service.prepareReleasePlan(ticket.id)
  await service.moveTicket({ ticketId: ticket.id, to: 'release-approval', actor: 'main' })
  return ticket.id
}

describe('#146 T1/T2：stocking → release-plan 不再要求已有 ReleasePlan（revision 6 + evidence）', () => {
  it('T1：票在 stocking、无 plan → move(release-plan) 成功，不写 release.approval，意图按现行规则置位', async () => {
    const ticket = await newStockingTicket()
    expect(ticket.status).toBe('stocking')
    expect(ticket.release?.plan).toBeUndefined()

    const moved = await service.moveTicket({ ticketId: ticket.id, to: 'release-plan', actor: 'main' })
    expect(moved.ticket.status).toBe('release-plan')
    expect(moved.ticket.release?.approval).toBeUndefined()
    expect(moved.ticket.release?.plan).toBeUndefined()
    expect(moved.ticket.releaseApprovalRequired).toBe(true)
  })

  it('T11：守卫在 fail-closed 之前 —— 快照门禁丢失时 stocking → release-plan 也放行', async () => {
    const ticket = await newStockingTicket()
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.workflowSteps = current.workflowSteps.filter((s) => s.id !== 'release-approval')
      current.workflowEdges = current.workflowEdges.filter((e) => e.from !== 'release-approval' && e.to !== 'release-approval')
    })
    const moved = await service.moveTicket({ ticketId: ticket.id, to: 'release-plan', actor: 'main' })
    expect(moved.ticket.status).toBe('release-plan')
  })

  it('T2：blocked（blockedFrom=stocking）→ stocking → release-plan 两步均成功（#145 恢复路径）', async () => {
    const ticket = await newStockingTicket()
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.status = 'blocked'
      current.blockedFrom = 'stocking'
    })

    const unblocked = await service.moveTicket({ ticketId: ticket.id, to: 'stocking', actor: 'main', reason: '解除阻塞' })
    expect(unblocked.ticket.status).toBe('stocking')
    const moved = await service.moveTicket({ ticketId: ticket.id, to: 'release-plan', actor: 'main' })
    expect(moved.ticket.status).toBe('release-plan')
  })
})

describe('#146 T3：release-flow 全链路 stocking → done', () => {
  it('T3：stocking → release-plan → prepare → release-approval → production-deploy → production-smoke → done', async () => {
    const ticket = await newStockingTicket()
    await seedPrepareInputs(ticket.id)

    const planned = await service.moveTicket({ ticketId: ticket.id, to: 'release-plan', actor: 'main' })
    expect(planned.ticket.status).toBe('release-plan')

    const prepared = await service.prepareReleasePlan(ticket.id)
    expect(prepared.release?.plan?.commit).toBe(commit)

    const approval = await service.moveTicket({ ticketId: ticket.id, to: 'release-approval', actor: 'main' })
    expect(approval.ticket.status).toBe('release-approval')

    const approved = await service.decideReleaseApproval(ticket.id, 'pass', '允许发布', 'production-deploy')
    expect(approved.ticket.status).toBe('production-deploy')
    expect(approved.ticket.release?.approval).toMatchObject({ decision: 'approved', decidedBy: 'user' })

    const sha = 'a'.repeat(64)
    const deployed = await service.recordDeploy(ticket.id, '1.0.0 上线完成', 'main', { rev: commit, artifactSha256: sha })
    expect(deployed.status).toBe('production-smoke')
    expect(deployed.deployedArtifactSha256).toBe(sha)

    await service.dispatch({ ticketId: ticket.id, nodeId: 'production-smoke', orchestratorSessionId: 'main-A' })
    await service.recordResult({
      ticketId: ticket.id,
      nodeId: 'production-smoke',
      status: 'completed',
      verdict: 'pass',
      summary: '正式环境验证通过',
      artifactSha256: sha,
    }, { source: 'node' })

    const done = await service.moveTicket({
      ticketId: ticket.id, to: 'done', actor: 'main', verdict: 'pass',
      completion: { modeId: 'published', version: '1.0.0' },
    })
    expect(done.ticket.status).toBe('done')
    expect(done.ticket.completion).toMatchObject({ modeId: 'published', version: '1.0.0' })
  })
})

describe('#146 T4–T6：跨审批边界的 #70 保护不退化', () => {
  it('T4：stocking → production-deploy（no_edge + override）无 plan → release_plan_missing，票不动', async () => {
    const ticket = await newStockingTicket()
    const before = await ticketOf(ticket.id)
    await expect(service.moveTicket({
      ticketId: ticket.id, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意本次发版', userQuote: '同意发布 1.0.0', actorSessionId: 'main-A',
    })).rejects.toMatchObject({ code: 'release_plan_missing' })
    const after = await ticketOf(ticket.id)
    expect(after.status).toBe('stocking')
    expect(after.version).toBe(before.version)
    expect(after.deployedRev).toBeUndefined()
  })

  it('T5：stocking → done（skipRemaining + override）无 plan → 拒绝，票不动', async () => {
    const ticket = await newStockingTicket()
    const before = await ticketOf(ticket.id)
    await expect(service.moveTicket({
      ticketId: ticket.id, to: 'done', actor: 'main', verdict: 'pass',
      skipRemaining: true, skipReason: '本地交付，不需要走完剩余节点',
      mainOverrideReason: '用户已同意直接交付 1.0.0', userQuote: '同意发布 1.0.0', actorSessionId: 'main-A',
    })).rejects.toMatchObject({ code: 'release_plan_missing' })
    const after = await ticketOf(ticket.id)
    expect(after.status).toBe('stocking')
    expect(after.version).toBe(before.version)
  })

  it('T6：release-plan 无 plan → release-approval / production-deploy 均 release_plan_missing', async () => {
    const ticket = await newStockingTicket()
    await service.moveTicket({ ticketId: ticket.id, to: 'release-plan', actor: 'main' })

    await expect(service.moveTicket({ ticketId: ticket.id, to: 'release-approval', actor: 'main' }))
      .rejects.toMatchObject({ code: 'release_plan_missing' })
    await expect(service.moveTicket({
      ticketId: ticket.id, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意本次发版', userQuote: '同意发布 1.0.0', actorSessionId: 'main-A',
    })).rejects.toMatchObject({ code: 'release_plan_missing' })
    expect((await ticketOf(ticket.id)).status).toBe('release-plan')
  })

  it('T6b：已有 plan 但未审批 → release-plan → production-deploy 仍 release_approval_required', async () => {
    const ticket = await newStockingTicket()
    await seedPrepareInputs(ticket.id)
    await service.moveTicket({ ticketId: ticket.id, to: 'release-plan', actor: 'main' })
    await service.prepareReleasePlan(ticket.id)

    await expect(service.moveTicket({
      ticketId: ticket.id, to: 'production-deploy', actor: 'main', verdict: 'pass',
    })).rejects.toMatchObject({ code: 'release_approval_required' })
    expect((await ticketOf(ticket.id)).status).toBe('release-plan')
  })
})

describe('#146 T7/T8：回滚 / 用户拒绝后回到发布准备', () => {
  it('T7a：票在 release-rollback、release 已清 → move(release-plan) 成功', async () => {
    const ticket = await newStockingTicket()
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.status = 'release-rollback'
      delete current.release
    })
    const moved = await service.moveTicket({ ticketId: ticket.id, to: 'release-plan', actor: 'main' })
    expect(moved.ticket.status).toBe('release-plan')
  })

  it('T7b：票在 release-rollback、release.approval 为 rejected → move(release-plan) 成功并清掉失效的旧 plan', async () => {
    const ticket = await newStockingTicket()
    await seedPrepareInputs(ticket.id)
    await service.moveTicket({ ticketId: ticket.id, to: 'release-plan', actor: 'main' })
    await service.prepareReleasePlan(ticket.id)
    await service.moveTicket({ ticketId: ticket.id, to: 'release-approval', actor: 'main' })
    await service.decideReleaseApproval(ticket.id, 'fail', '用户拒绝本次发布')
    expect((await ticketOf(ticket.id)).release?.approval?.decision).toBe('rejected')
    await store.update((state) => {
      state.tickets.find((t) => t.id === ticket.id)!.status = 'release-rollback'
    })

    const moved = await service.moveTicket({ ticketId: ticket.id, to: 'release-plan', actor: 'main' })
    expect(moved.ticket.status).toBe('release-plan')
    expect(moved.ticket.release?.plan).toBeUndefined()
    expect(moved.ticket.release?.approval).toBeUndefined()
  })

  it('T8：用户在 release-approval 点拒绝 → reject → release-plan，写 decision=rejected', async () => {
    const ticketId = await seedApprovalTicket()
    const rejected = await service.decideReleaseApproval(ticketId, 'fail', '范围不对，重新准备')
    expect(rejected.ticket.status).toBe('release-plan')
    expect(rejected.ticket.release?.approval).toMatchObject({ decision: 'rejected', decidedBy: 'user' })
  })
})

describe('#146 T9：模板编辑门禁（C2 isReleaseShipmentNode 对齐）', () => {
  it('新增审批前 → release-plan 边放行；审批前 → production-deploy 仍判绕过', async () => {
    await newStockingTicket() // 在途未批准发版票 → 模板编辑门禁上线
    const added = await service.editWorkflow('release-flow', [
      { op: 'add_step', id: 'precheck', name: '发布前置核对', after: 'stocking' },
      { op: 'add_edge', from: 'stocking', to: 'precheck' },
      { op: 'add_edge', from: 'precheck', to: 'release-plan' },
    ], { actorSessionId: 'main-A' })
    expect(added.workflow.steps.some((s) => s.id === 'precheck')).toBe(true)

    await expect(service.editWorkflow('release-flow', [
      { op: 'add_edge', from: 'precheck', to: 'production-deploy' },
    ], { actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_pending' })
  })
})

describe('#146 T12（code-review r1）：requiresReleasePlan 早返回受拓扑约束', () => {
  it('T12：病态模板（production-deploy 也带 requiresReleasePlan:true）下，stocking → production-deploy 仍 release_plan_missing；有 plan 未审批仍 release_approval_required', async () => {
    // 前提：在途未批准发版票下「给部署节点加 requiresReleasePlan」被模板编辑门禁视为加固而放行。
    const guardTicket = await newStockingTicket()
    const edited = await service.editWorkflow('release-flow', [
      { op: 'update_step', step_id: 'production-deploy', fields: { requiresReleasePlan: true } },
    ], { actorSessionId: 'main-A' })
    expect(edited.workflow.steps.find((s) => s.id === 'production-deploy')?.requiresReleasePlan).toBe(true)
    // #158：同项目同时只能有一张在途发版票；守卫票已完成编辑门槛验证，先收口。
    await store.update((state) => {
      state.tickets.find((ticket) => ticket.id === guardTicket.id)!.status = 'done'
    })

    // 负向 1：无 plan 从 stocking 直跳 production-deploy（override 也不能放）→ 仍 release_plan_missing。
    const ticket = await newStockingTicket()
    const before = await ticketOf(ticket.id)
    await expect(service.moveTicket({
      ticketId: ticket.id, to: 'production-deploy', actor: 'main', verdict: 'pass',
      mainOverrideReason: '用户已同意本次发版', userQuote: '同意发布 1.0.0', actorSessionId: 'main-A',
    })).rejects.toMatchObject({ code: 'release_plan_missing' })
    const after = await ticketOf(ticket.id)
    expect(after.status).toBe('stocking')
    expect(after.version).toBe(before.version)

    // #158：先收口上一张在途发版票，再建下一张。
    await store.update((state) => {
      state.tickets.find((item) => item.id === ticket.id)!.status = 'done'
    })
    // 负向 2：已有 plan 但未审批 → production-deploy 仍 release_approval_required。
    const plannedTicket = await newStockingTicket()
    await seedPrepareInputs(plannedTicket.id)
    await service.moveTicket({ ticketId: plannedTicket.id, to: 'release-plan', actor: 'main' })
    await service.prepareReleasePlan(plannedTicket.id)
    await expect(service.moveTicket({
      ticketId: plannedTicket.id, to: 'production-deploy', actor: 'main', verdict: 'pass',
    })).rejects.toMatchObject({ code: 'release_approval_required' })
    expect((await ticketOf(plannedTicket.id)).status).toBe('release-plan')
  })
})

describe('#146 T10：判定不依赖 evidence（有 / 无 evidence 两套模板形态结果一致）', () => {
  it('两套形态各跑 T1 与 T4：结果一致', async () => {
    const noEvidence = JSON.parse(JSON.stringify(releaseFlowV6)) as WorkflowDef
    delete noEvidence.steps.find((s) => s.id === 'release-plan')!.evidence

    for (const [index, template] of [releaseFlowV6, noEvidence].entries()) {
      const dir = join(tmp, `world-${index}`)
      const st = createStore(dir)
      const svc = new WorkbenchService(st)
      await svc.importWorkflow(JSON.parse(JSON.stringify(template)) as WorkflowDef)
      const p = await svc.createProject({
        name: `evidence 形态 ${index}`,
        repoPath: repo,
        baseBranch: 'main',
        defaultWorkflowId: 'release-flow',
      })
      await svc.setProjectDelivery(p.id, {
        projectType: 'web',
        targets: [{ id: 'prod-web', kind: 'web', environment: 'production' }],
      })

      const ok = await svc.createTicket({ creatorSessionId: 'main-A', projectId: p.id, title: 'T1', workflowId: 'release-flow', releaseVersion: '1.0.0', autoDispatch: false })
      const moved = await svc.moveTicket({ ticketId: ok.id, to: 'release-plan', actor: 'main' })
      expect(moved.ticket.status).toBe('release-plan')
      // #158：同项目同时在途发版票只能一张；T1 断言完毕先收口，再建 T4。
      await st.update((state) => {
        state.tickets.find((ticket) => ticket.id === ok.id)!.status = 'done'
      })

      const blocked = await svc.createTicket({ creatorSessionId: 'main-A', projectId: p.id, title: 'T4', workflowId: 'release-flow', releaseVersion: '1.0.1', autoDispatch: false })
      await expect(svc.moveTicket({
        ticketId: blocked.id, to: 'production-deploy', actor: 'main', verdict: 'pass',
        mainOverrideReason: '用户已同意本次发版', userQuote: '同意发布 1.0.0', actorSessionId: 'main-A',
      })).rejects.toMatchObject({ code: 'release_plan_missing' })
    }
  })
})
