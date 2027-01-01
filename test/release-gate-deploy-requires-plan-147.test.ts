// #147（#146 Scenario A 第二道）：有未批准在途发版票时，不允许「给部署语义节点新增 requiresReleasePlan:true」。
// #146 C2 让 isReleaseShipmentNode 对 requiresReleasePlan 节点返回 false；叠加部署语义
// （evidence:'deploy' / deploymentScope）后该节点在模板编辑门禁的边检查与 moveCrossesReleaseApprovalBoundary
// 两处都失明。覆盖 PRD §3.2：T147-1 ~ T147-8。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { Ticket, WorkflowDef, WorkflowStepDef } from '../src/domain/types'
import type { WorkflowOperation } from '../src/domain/workflow-edit'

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

async function readTemplate(url: URL): Promise<WorkflowDef> {
  return JSON.parse(await readFile(url, 'utf8')) as WorkflowDef
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-release-deploy-plan-147-'))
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
  releaseFlowV6 = await readTemplate(new URL('./fixtures/t146/release-flow-rev6.json', import.meta.url))
  await service.importWorkflow(releaseFlowV6)
  const project = await service.createProject({
    name: '#147 部署语义 ⊕ requiresReleasePlan 编辑门禁',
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

async function workflowOf(templateId: string): Promise<WorkflowDef> {
  return structuredClone((await service.read()).state.workflows.find((w) => w.templateId === templateId)!)
}

async function newStockingTicket(): Promise<Ticket> {
  return service.createTicket({
    creatorSessionId: 'main-A',
    projectId,
    title: '发版 1.0.0：#147 部署语义 ⊕ requiresReleasePlan',
    workflowId: 'release-flow',
    releaseVersion: '1.0.0',
    autoDispatch: false,
  })
}

/** 与 service.ts 内 #147 判据同一口径（证据只用于断言，不导出内部函数）。 */
function hasDeploySemantics(step: WorkflowStepDef): boolean {
  return step.evidence === 'deploy' || step.deploymentScope != null
}

describe('#147 T147-1：票面探针——新增 evidence:deploy + requiresReleasePlan 节点 + stocking 直连边被拦', () => {
  it('T147-1：一步到位 → editWorkflow 409 release_approval_pending，模板 / 票原样（force 也不放行）', async () => {
    const ticket = await newStockingTicket()
    const beforeWorkflow = await workflowOf('release-flow')
    const beforeTicket = await ticketOf(ticket.id)
    const probe = [
      { op: 'add_step', id: 'evil-deploy', name: '伪部署', evidence: 'deploy', requiresReleasePlan: true },
      { op: 'add_edge', from: 'stocking', to: 'evil-deploy' },
    ] as unknown as WorkflowOperation[]

    await expect(service.editWorkflow('release-flow', probe, { actorSessionId: 'main-A' }))
      .rejects.toMatchObject({ code: 'release_approval_pending' })
    await expect(service.editWorkflow('release-flow', probe, { actorSessionId: 'main-A', force: true }))
      .rejects.toMatchObject({ code: 'release_approval_pending' })

    expect(await workflowOf('release-flow')).toEqual(beforeWorkflow)
    const afterTicket = await ticketOf(ticket.id)
    expect(afterTicket.version).toBe(beforeTicket.version)
    expect(afterTicket.status).toBe('stocking')
  })

  it('T147-1b：分步——先加节点 / 连边放行；再加 evidence:deploy + requiresReleasePlan 时被拦', async () => {
    await newStockingTicket()
    const added = await service.editWorkflow('release-flow', [
      { op: 'add_step', id: 'evil-deploy', name: '伪部署', after: 'stocking' },
      { op: 'add_edge', from: 'stocking', to: 'evil-deploy' },
    ], { actorSessionId: 'main-A' })
    expect(added.workflow.steps.some((s) => s.id === 'evil-deploy')).toBe(true)

    const before = await workflowOf('release-flow')
    await expect(service.editWorkflow('release-flow', [
      { op: 'update_step', step_id: 'evil-deploy', fields: { evidence: 'deploy', requiresReleasePlan: true } },
    ], { actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_pending' })
    expect(await workflowOf('release-flow')).toEqual(before)
    expect(before.steps.find((s) => s.id === 'evil-deploy')?.requiresReleasePlan).toBeUndefined()
  })
})

describe('#147 T147-2：合法 release-plan 形态不被误伤', () => {
  it('T147-2：requiresReleasePlan 幂等重申 / 新增审批前 → release-plan 边 / 改 description 三次都成功', async () => {
    await newStockingTicket()

    const restated = await service.editWorkflow('release-flow', [
      { op: 'update_step', step_id: 'release-plan', fields: { requiresReleasePlan: true } },
    ], { actorSessionId: 'main-A' })
    expect(restated.workflow.steps.find((s) => s.id === 'release-plan')?.requiresReleasePlan).toBe(true)

    const added = await service.editWorkflow('release-flow', [
      { op: 'add_step', id: 'precheck', name: '发布前置核对', after: 'stocking' },
      { op: 'add_edge', from: 'stocking', to: 'precheck' },
      { op: 'add_edge', from: 'precheck', to: 'release-plan' },
    ], { actorSessionId: 'main-A' })
    expect(added.workflow.edges.some((e) => e.from === 'precheck' && e.to === 'release-plan')).toBe(true)

    const described = await service.editWorkflow('release-flow', [
      { op: 'update_step', step_id: 'release-plan', fields: { description: '发布准备（补充说明）' } },
    ], { actorSessionId: 'main-A' })
    expect(described.workflow.steps.find((s) => s.id === 'release-plan')?.description).toBe('发布准备（补充说明）')
  })
})

describe('#147 T147-3：importWorkflow(overwrite) 同判据', () => {
  it('T147-3：覆盖导入 evil-deploy + stocking 直连边 → 409 release_approval_pending，模板 / 票原样', async () => {
    const ticket = await newStockingTicket()
    const beforeWorkflow = await workflowOf('release-flow')
    const beforeTicket = await ticketOf(ticket.id)

    const next = JSON.parse(JSON.stringify(releaseFlowV6)) as WorkflowDef
    next.version = '99'
    next.steps.push({ id: 'evil-deploy', name: '伪部署', evidence: 'deploy', requiresReleasePlan: true })
    next.edges.push({ from: 'stocking', to: 'evil-deploy' })

    await expect(service.importWorkflow(next, { overwrite: true, actorSessionId: 'main-A' }))
      .rejects.toMatchObject({ code: 'release_approval_pending' })
    expect(await workflowOf('release-flow')).toEqual(beforeWorkflow)
    expect((await ticketOf(ticket.id)).version).toBe(beforeTicket.version)
  })
})

describe('#147 T147-4：标准模板既有部署节点加 requiresReleasePlan 也被拦', () => {
  it('T147-4：software-dev-standard production-deploy（deploymentScope:production）加 requiresReleasePlan → 409', async () => {
    const standard = await readTemplate(new URL('../templates/software-dev.json', import.meta.url))
    await service.seedBuiltinTemplates([standard])
    await service.setProjectWorkflows({ projectId, workflowIds: ['release-flow', 'software-dev-standard'] })

    const ticket = await service.createTicket({
      creatorSessionId: 'main-A',
      projectId,
      title: '标准模板在途未批准发版票',
      workflowId: 'software-dev-standard',
      autoDispatch: false,
    })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.status = 'release-plan'
      current.mergedAt = 900
      current.mergedRev = commit
    })
    await service.editWorkflow('software-dev-standard', [{ op: 'set_builtin', builtin: false }], { actorSessionId: 'main-A' })
    const beforeWorkflow = await workflowOf('software-dev-standard')
    const beforeTicket = await ticketOf(ticket.id)

    await expect(service.editWorkflow('software-dev-standard', [
      { op: 'update_step', step_id: 'production-deploy', fields: { requiresReleasePlan: true } },
    ], { actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_pending' })

    expect(await workflowOf('software-dev-standard')).toEqual(beforeWorkflow)
    expect((await ticketOf(ticket.id)).version).toBe(beforeTicket.version)
  })
})

describe('#147 T147-5：无 evidence 的 release-plan 加部署语义也被拦', () => {
  it('T147-5：release-plan 无 evidence 形态，加 evidence:deploy / deploymentScope 均 409', async () => {
    const noEvidence = JSON.parse(JSON.stringify(releaseFlowV6)) as WorkflowDef
    delete noEvidence.steps.find((s) => s.id === 'release-plan')!.evidence
    await service.importWorkflow(noEvidence, { overwrite: true })
    await newStockingTicket()
    const before = await workflowOf('release-flow')

    await expect(service.editWorkflow('release-flow', [
      { op: 'update_step', step_id: 'release-plan', fields: { evidence: 'deploy' } },
    ], { actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_pending' })
    await expect(service.editWorkflow('release-flow', [
      { op: 'update_step', step_id: 'release-plan', fields: { deploymentScope: 'staging' } },
    ], { actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_pending' })
    expect(await workflowOf('release-flow')).toEqual(before)
  })
})

describe('#147 T147-6：零误伤不变量', () => {
  it('T147-6：内置模板与 rev6 fixture 无「部署语义 ⊕ requiresReleasePlan」节点；合法 release-plan / staging-deploy 形态不变', async () => {
    const standard = await readTemplate(new URL('../templates/software-dev.json', import.meta.url))
    const kanban = await readTemplate(new URL('../templates/simple-kanban.json', import.meta.url))
    await service.seedBuiltinTemplates([standard, kanban])
    const { state } = await service.read()
    const templates = [
      ...state.workflows.map((w) => ({ templateId: w.templateId, steps: w.steps })),
      releaseFlowV6,
    ]
    for (const template of templates) {
      for (const step of template.steps ?? []) {
        expect(hasDeploySemantics(step) && step.requiresReleasePlan === true, `${template.templateId}/${step.id}`).toBe(false)
      }
    }
    const std = state.workflows.find((w) => w.templateId === 'software-dev-standard')!
    const rp = std.steps.find((s) => s.id === 'release-plan')!
    expect(rp.requiresReleasePlan).toBe(true)
    expect(hasDeploySemantics(rp)).toBe(false)
    const staging = std.steps.find((s) => s.id === 'staging-deploy')
    expect(staging?.deploymentScope).toBe('staging')
    expect(staging?.requiresReleasePlan).not.toBe(true)
  })
})

describe('#147 T147-7：无在途票不约束（既有边界）', () => {
  it('T147-7：不建票时同样编辑成功；随后落票 recordDeploy 仍被 403 release_approval_required 兜住', async () => {
    const probe = [
      { op: 'add_step', id: 'evil-deploy', name: '伪部署', evidence: 'deploy', requiresReleasePlan: true },
      { op: 'add_edge', from: 'stocking', to: 'evil-deploy' },
    ] as unknown as WorkflowOperation[]
    const edited = await service.editWorkflow('release-flow', probe)
    expect(edited.workflow.steps.find((s) => s.id === 'evil-deploy')?.requiresReleasePlan).toBe(true)

    const ticket = await newStockingTicket()
    const moved = await service.moveTicket({ ticketId: ticket.id, to: 'evil-deploy', actor: 'main', verdict: 'pass' })
    expect(moved.ticket.status).toBe('evil-deploy')
    await expect(service.recordDeploy(ticket.id, '伪部署上线', 'main', { rev: commit }))
      .rejects.toMatchObject({ code: 'release_approval_required' })
    expect((await ticketOf(ticket.id)).deployedRev).toBeUndefined()
  })
})

describe('#147 T147-8：对照组', () => {
  it('T147-8：同节点不带 requiresReleasePlan 仍被既有边检查拦（evidence:deploy）', async () => {
    await newStockingTicket()
    await expect(service.editWorkflow('release-flow', [
      { op: 'add_step', id: 'plain-deploy', name: '纯部署', evidence: 'deploy' },
      { op: 'add_edge', from: 'stocking', to: 'plain-deploy' },
    ], { actorSessionId: 'main-A' })).rejects.toMatchObject({ code: 'release_approval_pending' })
  })

  it('T147-9：只拦引入——current 已存在的病态组合不阻塞无关编辑', async () => {
    const pathological = JSON.parse(JSON.stringify(releaseFlowV6)) as WorkflowDef
    const deploy = pathological.steps.find((s) => s.id === 'production-deploy')!
    deploy.evidence = 'deploy'
    deploy.requiresReleasePlan = true
    await service.importWorkflow(pathological, { overwrite: true })
    await newStockingTicket()

    const edited = await service.editWorkflow('release-flow', [
      { op: 'update_step', step_id: 'release-plan', fields: { description: '无关编辑' } },
    ], { actorSessionId: 'main-A' })
    expect(edited.workflow.steps.find((s) => s.id === 'release-plan')?.description).toBe('无关编辑')
  })
})
