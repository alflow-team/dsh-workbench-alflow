import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'
import { FakeRuntime } from './helpers/fake-env-runtime'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

let tmp: string
let repo: string
let wtRoot: string
let service: WorkbenchService
let runtime: FakeRuntime
let projectId: string
let clock: { t: number }

async function loadStandard(): Promise<WorkflowDef> {
  return JSON.parse(await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8')) as WorkflowDef
}

async function createDevelopedTicket(title = '验收流程'): Promise<{ ticketId: string; commit: string }> {
  const ticket = await service.createTicket({ projectId, title })
  const prep = await service.prepareWorktree(ticket.id, wtRoot)
  const path = prep.ticket.worktree!.path
  await writeFile(join(path, `${ticket.id}.txt`), `${title}\n`)
  await git(path, ['add', '.'])
  await git(path, ['commit', '-q', '-m', `feat: ${title}`])
  const commit = await git(path, ['rev-parse', 'HEAD'])
  await service.moveTicket({ ticketId: ticket.id, to: 'dev-frontend', actor: 'main' })
  await service.moveTicket({ ticketId: ticket.id, to: 'code-review', actor: 'main' })
  await service.moveTicket({ ticketId: ticket.id, to: 'qa-testing', actor: 'main', verdict: 'pass' })
  return { ticketId: ticket.id, commit }
}

async function passFunctionalTest(ticketId: string, commit: string): Promise<void> {
  // 进入功能测试后由工作台自动准备预览，不再要求用户先经过一个“分支预览部署”节点。
  await service.dispatch({ ticketId, nodeId: 'qa-testing', orchestratorSessionId: 'main' })
  const dispatched = (await service.read()).state.tickets.find((t) => t.id === ticketId)!
  expect(dispatched.env?.status).toBe('active')
  expect(dispatched.env?.preview?.commit).toBe(commit)
  const result = await service.recordResult(
    {
      ticketId,
      nodeId: 'qa-testing',
      status: 'completed',
      verdict: 'pass',
      summary: `已针对 ${commit.slice(0, 12)} 完成功能测试`,
    },
    { source: 'node' },
  )
  expect(result.ticket.functionalTest).toMatchObject({ verdict: 'pass', commit })
  await service.moveTicket({ ticketId, to: 'user-acceptance', actor: 'main', verdict: 'pass' })
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-acceptance-'))
  repo = join(tmp, 'repo')
  wtRoot = join(tmp, 'worktrees')
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'dev@test.local'])
  await git(repo, ['config', 'user.name', 'Dev'])
  await writeFile(join(repo, 'README.md'), 'init\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'init'])

  clock = { t: 1_800_000_000_000 }
  service = new WorkbenchService(createStore(join(tmp, 'data')), () => clock.t)
  service.setPaths({ root: join(tmp, 'data') })
  runtime = new FakeRuntime(clock)
  service.setEnvRuntime(runtime)
  await service.seedBuiltinTemplates([await loadStandard()])
  const project = await service.createProject({
    name: '验收项目',
    repoPath: repo,
    baseBranch: 'main',
    defaultWorkflowId: 'software-dev-standard',
  })
  projectId = project.id
  await service.setProjectEnvTemplate(projectId, {
    portPool: { from: 8800, count: 2 },
    services: [
      {
        name: 'web',
        start: 'serve --port ${PORT}',
        health: 'http://127.0.0.1:${PORT}/api/health',
      },
    ],
    db: { kind: 'sqlite', pathPattern: '.alflow-env/t${TICKET_NUMBER}.db' },
    device: { kind: 'none' },
  })
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

describe('验收后合并工作流', () => {
  it('标准模板把功能测试与用户确认放在合并前，合并后不再回到功能测试', async () => {
    const workflow = await loadStandard()
    expect(workflow.version).toBe('7.2')
    expect(workflow.steps.some((e) => e.id === 'preview-deploy')).toBe(false)
    expect(workflow.edges.some((e) => e.from === 'code-review' && e.to === 'qa-testing')).toBe(true)
    expect(workflow.edges.some((e) => e.from === 'qa-testing' && e.to === 'user-acceptance')).toBe(true)
    expect(workflow.edges.some((e) => e.from === 'user-acceptance' && e.to === 'merge')).toBe(true)
    expect(workflow.edges.some((e) => e.from === 'merge' && e.to === 'qa-testing')).toBe(false)
    expect(
      workflow.edges
        .filter((e) => e.from === 'production-deploy' && e.kind === 'reject')
        .every((e) => e.to === 'release-rollback'),
    ).toBe(true)
    expect(workflow.edges.some((e) => e.from === 'production-smoke' && e.to === 'release-rollback' && e.kind === 'reject')).toBe(true)
    expect(workflow.edges.some((e) => e.from === 'staging-regression' && e.to === 'merge-revert' && e.kind === 'reject')).toBe(true)
    expect(workflow.edges.some((e) => e.from === 'staging-deploy' && e.to === 'staging-regression')).toBe(true)
    expect(workflow.edges.some((e) => e.from === 'merge-revert' && e.to === 'staging-deploy')).toBe(true)
    expect(workflow.edges.some((e) => e.from === 'release-rollback' && e.to === 'release-plan')).toBe(true)
    expect(workflow.steps.find((s) => s.id === 'release-approval')).toMatchObject({
      approvalBy: 'user',
      approvalKind: 'release',
    })
    expect(workflow.steps.find((s) => s.id === 'production-deploy')).toMatchObject({
      requiresReleaseApproval: true,
      requiresReleaseLive: true,
    })
  })

  it('Agent 不能代点用户确认；用户确认后绑定 commit，新提交会使合并门禁失效', async () => {
    const { ticketId, commit } = await createDevelopedTicket()
    await passFunctionalTest(ticketId, commit)

    await expect(
      service.moveTicket({ ticketId, to: 'merge', actor: 'main', verdict: 'pass' }),
    ).rejects.toMatchObject({ code: 'user_approval_required' })

    const accepted = await service.decideUserAcceptance(ticketId, 'pass', '可以合并', 'merge')
    expect(accepted.ticket.acceptance).toMatchObject({
      decision: 'accepted',
      commit,
      decidedBy: 'user',
      note: '可以合并',
    })
    expect(accepted.ticket.status).toBe('merge')

    const beforeChange = await service.mergeCheck(ticketId)
    expect(beforeChange.reasons).not.toContain('还没有用户验收通过记录，不能合并。')
    expect(beforeChange.reasons.join('\n')).not.toMatch(/确认已经过期/)

    const path = accepted.ticket.worktree!.path
    await writeFile(join(path, 'after-acceptance.txt'), 'changed\n')
    await git(path, ['add', '.'])
    await git(path, ['commit', '-q', '-m', 'fix: change after acceptance'])
    const afterChange = await service.mergeCheck(ticketId)
    expect(afterChange.ok).toBe(false)
    expect(afterChange.reasons.join('\n')).toMatch(/确认已经过期|预览不一致/)
  })

  it('main 可在对话中代表用户验收并直接合并，但合并审计保留真实的 main 覆盖理由', async () => {
    const { ticketId, commit } = await createDevelopedTicket('main 代表用户验收并合并')
    await passFunctionalTest(ticketId, commit)

    const merged = await service.merge(ticketId, 'no-ff', {
      mainOverrideReason: '用户已在对话里明确要求 main 代验收当前版本并立即合并，无需再回工作台点击。',
    })
    expect(merged.merged).toBe(true)
    expect(merged.ticket.mergedRev).toBeTruthy()

    const state = (await service.read()).state
    const activity = state.activities.find((item) => item.ticketId === ticketId && item.type === 'merge')
    expect(activity?.mainOverride).toMatchObject({
      reason: '用户已在对话里明确要求 main 代验收当前版本并立即合并，无需再回工作台点击。',
      bypassed: expect.arrayContaining([
        expect.stringMatching(/未进入合并节点/),
        expect.stringMatching(/还没有用户验收通过记录/),
      ]),
    })
  })

  it('main 可在标准流程中代表用户判定不通过并直接回到需求评审，不再要求用户回详情页操作', async () => {
    const { ticketId, commit } = await createDevelopedTicket('main 代用户打回需求评审')
    await passFunctionalTest(ticketId, commit)

    const moved = await service.moveTicket({
      ticketId,
      to: 'req-review',
      actor: 'main',
      verdict: 'fail',
      mainOverrideReason: '用户认为场景和卖点方向发生实质变化，要求 main 直接打回需求评审重新提炼。',
    })
    expect(moved.ticket.status).toBe('req-review')
    expect(moved.ticket.acceptance).toMatchObject({
      decision: 'rejected',
      commit,
      decidedBy: 'main',
      overrideReason: '用户认为场景和卖点方向发生实质变化，要求 main 直接打回需求评审重新提炼。',
    })
    expect(moved.activity.mainOverride?.bypassed).toContain('user_approval_required')
  })

  it('没有当前预览的功能测试通过记录时不能进入用户验收', async () => {
    const { ticketId } = await createDevelopedTicket('无测试不能验收')
    await expect(
      service.moveTicket({ ticketId, to: 'user-acceptance', actor: 'main', verdict: 'pass' }),
    ).rejects.toMatchObject({ code: 'preview_not_current' })

    const deployed = await service.deployPreview(ticketId)
    expect(deployed.ticket.env?.preview?.commit).toBeTruthy()
    await expect(
      service.moveTicket({ ticketId, to: 'user-acceptance', actor: 'main', verdict: 'pass' }),
    ).rejects.toMatchObject({ code: 'functional_test_not_current' })
  })

  it('远程验收指定固定 commit；B worktree 的 HEAD 已变化时拒绝生成预览', async () => {
    const { ticketId, commit } = await createDevelopedTicket('固定提交验收')
    await expect(
      service.deployPreview(ticketId, {
        actor: 'acceptance:test',
        requireCleanSource: true,
        expectedCommit: '0000000000000000000000000000000000000000',
      }),
    ).rejects.toMatchObject({ code: 'expected_commit_mismatch', status: 409 })
    const deployed = await service.deployPreview(ticketId, {
      actor: 'acceptance:test',
      requireCleanSource: true,
      expectedCommit: commit,
    })
    expect(deployed.run?.commit).toBe(commit)
  })

  it('Android 真机显式配置 apk 时安装分支包并记录 artifact hash', async () => {
    await service.setProjectEnvTemplate(projectId, {
      portPool: { from: 8810, count: 1 },
      services: [{ name: 'web', start: 'serve --port ${PORT}', health: 'http://127.0.0.1:${PORT}/api/health' }],
      device: { kind: 'real', apk: 'app-debug.apk' },
    })
    await service.setProjectDelivery(projectId, {
      projectType: 'app',
      targets: [
        {
          id: 'real',
          kind: 'android',
          deviceSerial: 'FEC0219A18013970',
          packageName: 'com.example.app',
        },
      ],
      build: { artifact: 'app-debug.apk' },
    })
    const ticket = await service.createTicket({ projectId, title: '真机分支包' })
    const prep = await service.prepareWorktree(ticket.id, wtRoot)
    await writeFile(join(prep.ticket.worktree!.path, 'app-debug.apk'), 'branch-apk')
    await git(prep.ticket.worktree!.path, ['add', '.'])
    await git(prep.ticket.worktree!.path, ['commit', '-q', '-m', 'feat: branch apk'])
    const deployed = await service.deployPreview(ticket.id, { actor: 'main' })
    expect(deployed.run?.status).toBe('ready')
    expect(deployed.run?.artifactHash).toMatch(/^[a-f0-9]{64}$/)
    expect(runtime.installed).toHaveLength(1)
    expect(runtime.installed[0]).toContain('FEC0219A18013970')
    expect(runtime.installed[0]).toMatch(/app-debug\.apk$/)
  })

  it('用户验收不通过时记录当前 commit，并在同一工单打回所选开发节点', async () => {
    const { ticketId, commit } = await createDevelopedTicket('验收打回')
    await passFunctionalTest(ticketId, commit)
    const rejected = await service.decideUserAcceptance(ticketId, 'fail', '按钮状态不对', 'dev-frontend')
    expect(rejected.ticket.status).toBe('dev-frontend')
    expect(rejected.ticket.acceptance).toMatchObject({
      decision: 'rejected',
      commit,
      note: '按钮状态不对',
      decidedBy: 'user',
    })
    expect(rejected.ticket.mergedAt).toBeUndefined()
  })
})
