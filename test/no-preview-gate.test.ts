// #74 A 段（#42 PRD v1.3 A1–A7）：任务级「无验收预览」声明 + 流转门禁识别。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { parseEnvTemplate } from '../src/env/template'
import type { WorkflowDef } from '../src/domain/types'
import { FakeRuntime } from './helpers/fake-env-runtime'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

let tmp: string
let repo: string
let wtRoot: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let runtime: FakeRuntime
let projectId: string
let clock: { t: number }

async function loadStandard(): Promise<WorkflowDef> {
  return JSON.parse(await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8')) as WorkflowDef
}

/** 审查整改用：把标准流程的质量验收节点摘掉，code-review 直接到 user-acceptance（#30 §3.5 兜底路径）。 */
async function loadNoQa(): Promise<WorkflowDef> {
  const wf = await loadStandard()
  return {
    ...wf,
    templateId: 'software-dev-no-qa-test',
    name: '无质量验收（测试）',
    steps: wf.steps.filter((step) => step.id !== 'qa-testing'),
    edges: [
      ...wf.edges.filter((edge) => edge.from !== 'qa-testing' && edge.to !== 'qa-testing'),
      { from: 'code-review', to: 'user-acceptance', label: '代码审查通过，待用户验收' },
    ],
  }
}

/** 建一张走到 qa-testing 的票（分支有 1 个提交）；项目环境模板只有 services（没有 db / device / online）。 */
async function createTicketAtQa(title = '无预览票'): Promise<{ ticketId: string; head: string; path: string }> {
  const ticket = await service.createTicket({ projectId, title })
  const prep = await service.prepareWorktree(ticket.id, wtRoot)
  const path = prep.ticket.worktree!.path
  await writeFile(join(path, `${ticket.id}.txt`), `${title}\n`)
  await git(path, ['add', '.'])
  await git(path, ['commit', '-q', '-m', `feat: ${title}`])
  const head = await git(path, ['rev-parse', 'HEAD'])
  await service.moveTicket({ ticketId: ticket.id, to: 'dev-frontend', actor: 'main' })
  await service.moveTicket({ ticketId: ticket.id, to: 'code-review', actor: 'main' })
  await service.moveTicket({ ticketId: ticket.id, to: 'qa-testing', actor: 'main', verdict: 'pass' })
  return { ticketId: ticket.id, head, path }
}

/** 标准声明写法：显式 services: [] 盖掉项目模板 + device none（F4 仍拒绝单独 {services: []}）。 */
async function declareNoPreview(ticketId: string): Promise<void> {
  await service.setTicketEnvTemplate(ticketId, { services: [], device: { kind: 'none' } })
}

async function dispatchQa(ticketId: string): Promise<string> {
  const d = await service.dispatch({ ticketId, nodeId: 'qa-testing', orchestratorSessionId: 'main' })
  return d.launch.prompt
}

async function passQaWithAlternative(ticketId: string, summary = '无预览，本机跑完替代验证'): Promise<void> {
  await dispatchQa(ticketId)
  await service.recordResult(
    {
      ticketId,
      nodeId: 'qa-testing',
      status: 'completed',
      verdict: 'pass',
      summary,
      evidence: { kind: 'alternative', reason: '本票声明无验收预览', detail: '本机跑完全部用例并核对输出' },
    },
    { source: 'node' },
  )
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-no-preview-'))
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
  store = createStore(join(tmp, 'data'))
  service = new WorkbenchService(store, () => clock.t)
  service.setPaths({ root: join(tmp, 'data') })
  runtime = new FakeRuntime(clock)
  service.setEnvRuntime(runtime)
  await service.seedBuiltinTemplates([await loadStandard()])
  const project = await service.createProject({
    name: '无预览项目',
    repoPath: repo,
    baseBranch: 'main',
    defaultWorkflowId: 'software-dev-standard',
  })
  projectId = project.id
  // #42 §2.1 的真实形状：只有 services（没有库 / 设备 / 线上）。这样 {services: [], device:{kind:'none'}}
  // 的有效模板才是「无服务 / 库 / 设备 / 线上」。
  await service.setProjectEnvTemplate(projectId, {
    portPool: { from: 8800, count: 2 },
    services: [{ name: 'web', start: 'serve --port ${PORT}', health: 'http://127.0.0.1:${PORT}/api/health' }],
  })
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

describe('#74 A：无验收预览声明与门禁', () => {
  it('A-AC1：任务覆盖 {services: [], device:{kind:"none"}} 后有效模板不含服务；单独 {services: []} 仍 empty_env_override（F4）', async () => {
    const { ticketId } = await createTicketAtQa('A-AC1')
    await declareNoPreview(ticketId)
    const status = await service.envStatus({ ticketId })
    expect(status.template?.services).toEqual([])
    expect(status.template?.device?.kind).toBe('none')
    // F4：#9 P3-2 的旧行为不变——单传 services: [] 还是被拒，且不清掉已有覆盖。
    await expect(service.setTicketEnvTemplate(ticketId, { services: [] }, 'main'))
      .rejects.toMatchObject({ code: 'empty_env_override', status: 422 })
    const after = (await service.read()).state.tickets.find((t) => t.id === ticketId)!
    expect(after.envOverride?.services).toEqual([])
    expect(after.envOverride?.device?.kind).toBe('none')
    // 模板解析层：显式空数组保留，不再被丢弃后回落项目模板。
    const parsed = parseEnvTemplate({ services: [] })
    expect(parsed.errors).toEqual([])
    expect(parsed.template.services).toEqual([])
  })

  it('A-AC2：无预览票派发 requiresPreview 节点不部署预览、不申请环境、不写失败预览记录；提示走替代证据', async () => {
    const { ticketId } = await createTicketAtQa('A-AC2')
    await declareNoPreview(ticketId)
    const prompt = await dispatchQa(ticketId)
    expect(prompt).toContain('本票声明无验收预览')
    expect(prompt).toContain('evidence.kind=alternative')
    expect(prompt).not.toContain('验收预览未就绪')
    const after = (await service.read()).state.tickets.find((t) => t.id === ticketId)!
    expect(after.previewRuns ?? []).toHaveLength(0)
    expect(after.env).toBeUndefined()
    expect(after.waitReason).not.toBe('waiting_env')
    expect(runtime.spawns).toHaveLength(0)
    const status = await service.envStatus({ projectId })
    expect(status.pool.used).toEqual([])
    // 手动调 deployPreview 也会被明确拒绝，且不落失败预览记录。
    await expect(service.deployPreview(ticketId, { actor: 'main' })).rejects.toMatchObject({ code: 'env_no_preview_declared' })
    expect((await service.read()).state.tickets.find((t) => t.id === ticketId)?.previewRuns ?? []).toHaveLength(0)
  })

  it('A-AC3 / A-AC4：QA 不带 evidence 被拒 preview_not_current（提示指向 alternative）；带 alternative + pass 成功并绑定 HEAD', async () => {
    const { ticketId, head } = await createTicketAtQa('A-AC3-4')
    await declareNoPreview(ticketId)
    await dispatchQa(ticketId)

    const rejected = await service.recordResult(
      { ticketId, nodeId: 'qa-testing', status: 'completed', verdict: 'pass', summary: '没有 evidence' },
      { source: 'node' },
    ).then(() => undefined, (error: unknown) => error as { code?: string; message?: string })
    expect(rejected).toMatchObject({ code: 'preview_not_current' })
    expect(rejected?.message).toContain('evidence={kind:"alternative", reason, detail}')
    expect((await service.read()).state.tickets.find((t) => t.id === ticketId)?.functionalTest).toBeUndefined()

    const accepted = await service.recordResult(
      {
        ticketId,
        nodeId: 'qa-testing',
        status: 'completed',
        verdict: 'pass',
        summary: '替代验证通过',
        evidence: { kind: 'alternative', reason: '本票声明无验收预览', detail: '本机跑完 12 条用例' },
      },
      { source: 'node' },
    )
    expect(accepted.ticket.functionalTest).toMatchObject({
      verdict: 'pass',
      commit: head,
      evidenceKind: 'alternative',
      evidenceReason: '本票声明无验收预览',
      evidenceDetail: '本机跑完 12 条用例',
    })
    expect(accepted.ticket.functionalTest?.commits?.primary).toBe(head)
  })

  it('A-AC5 / A-AC6：无预览票 QA 通过后迁用户验收、用户通过都不需要 overrideReason；acceptance.commit = QA 记录的 commit', async () => {
    const { ticketId, head } = await createTicketAtQa('A-AC5-6')
    await declareNoPreview(ticketId)
    await passQaWithAlternative(ticketId)

    const moved = await service.moveTicket({ ticketId, to: 'user-acceptance', actor: 'main', verdict: 'pass' })
    expect(moved.ticket.status).toBe('user-acceptance')
    expect(moved.activity.mainOverride).toBeUndefined()
    expect(moved.activity.text).not.toContain('宿主自动流转放行')

    const accepted = await service.decideUserAcceptance(ticketId, 'pass', '验收通过', 'merge')
    expect(accepted.ticket.status).toBe('merge')
    expect(accepted.ticket.acceptance).toMatchObject({
      decision: 'accepted',
      commit: head,
      decidedBy: 'user',
    })
    expect(accepted.ticket.acceptance?.overrideReason).toBeUndefined()
    expect(accepted.activity.mainOverride).toBeUndefined()
    expect(accepted.ticket.functionalTest?.commit).toBe(head)
  })

  it('A-AC7：QA 通过后出现新 commit → 迁用户验收再次失败（functional_test_not_current）', async () => {
    const { ticketId, path } = await createTicketAtQa('A-AC7-qa')
    await declareNoPreview(ticketId)
    await passQaWithAlternative(ticketId)

    await writeFile(join(path, 'later.txt'), 'new commit\n')
    await git(path, ['add', '.'])
    await git(path, ['commit', '-q', '-m', 'fix: after qa'])

    await expect(
      service.moveTicket({ ticketId, to: 'user-acceptance', actor: 'main', verdict: 'pass' }),
    ).rejects.toMatchObject({ code: 'functional_test_not_current' })
  })

  it('A-AC7：用户验收节点出现新 commit → 用户通过再次失败（functional_test_not_current）', async () => {
    const { ticketId, path } = await createTicketAtQa('A-AC7-user')
    await declareNoPreview(ticketId)
    await passQaWithAlternative(ticketId)
    await service.moveTicket({ ticketId, to: 'user-acceptance', actor: 'main', verdict: 'pass' })

    await writeFile(join(path, 'later.txt'), 'new commit\n')
    await git(path, ['add', '.'])
    await git(path, ['commit', '-q', '-m', 'fix: after acceptance arrived'])

    await expect(service.decideUserAcceptance(ticketId, 'pass', '', 'merge'))
      .rejects.toMatchObject({ code: 'functional_test_not_current' })
  })

  // ── 代码审查 r1 整改（#74 round 2）────────────────────────────────────────────

  it('审查整改 1：项目级 {services: []} 被拒（不会把整个项目判成无预览），传 {} 才是清空；任务级标准声明仍可用', async () => {
    await expect(service.setProjectEnvTemplate(projectId, { services: [] }, 'user'))
      .rejects.toMatchObject({ code: 'invalid_env_template', status: 422 })
    // 带其它字段也一样：services: [] 只允许任务级覆盖。
    await expect(service.setProjectEnvTemplate(projectId, { services: [], device: { kind: 'none' } }, 'user'))
      .rejects.toMatchObject({ code: 'invalid_env_template', status: 422 })
    const kept = (await service.read()).state.projects.find((p) => p.id === projectId)!
    expect(kept.envTemplate?.services?.[0]?.name).toBe('web')

    const { ticketId } = await createTicketAtQa('整改-项目级')
    await declareNoPreview(ticketId)
    expect((await service.envStatus({ ticketId })).template?.services).toEqual([])
    expect((await service.envStatus({ ticketId })).template?.device?.kind).toBe('none')

    const cleared = await service.setProjectEnvTemplate(projectId, {}, 'user')
    expect(cleared.envTemplate).toBeUndefined()
  })

  it('审查整改 2：无预览票仍持有 active 旧预览 → merge_check 与 moveTicket 同口径放行（不比较 runId / artifactHash）', async () => {
    const { ticketId, path } = await createTicketAtQa('整改-旧预览')
    await declareNoPreview(ticketId)
    await passQaWithAlternative(ticketId)
    await service.moveTicket({ ticketId, to: 'user-acceptance', actor: 'main', verdict: 'pass' })
    const accepted = await service.decideUserAcceptance(ticketId, 'pass', '验收通过', 'merge')
    expect(accepted.ticket.status).toBe('merge')

    const oldHead = await git(path, ['rev-parse', 'HEAD~1'])
    await store.update((state) => {
      const t = state.tickets.find((t) => t.id === ticketId)!
      t.env = {
        status: 'active',
        requestedAt: clock.t,
        acquiredAt: clock.t,
        preview: {
          runId: 'old-preview-run',
          branch: t.worktree!.branch,
          commit: oldHead,
          startedAt: clock.t,
          commits: { primary: oldHead },
          artifactHash: 'old-artifact',
        },
      }
      t.acceptance = { ...t.acceptance!, artifactHash: 'acceptance-artifact' }
    })

    const check = await service.mergeCheck(ticketId)
    expect(check.reasons).toEqual([])
    expect(check.ok).toBe(true)
  })

  it('审查整改 3：无预览父任务 + 无质量验收节点流程 → 集成兜底仍满足门禁，自动推进待用户验收，用户通过后 merge_check 通过', async () => {
    const noQa = await loadNoQa()
    await service.importWorkflow(noQa)
    const qProject = await service.createProject({
      name: '无 QA 无预览',
      repoPath: repo,
      baseBranch: 'main',
      defaultWorkflowId: noQa.templateId,
    })
    await service.setProjectWorkflows({ projectId: qProject.id, workflowIds: [noQa.templateId] })
    await service.setProjectEnvTemplate(qProject.id, {
      portPool: { from: 8810, count: 2 },
      services: [{ name: 'web', start: 'serve --port ${PORT}', health: 'http://127.0.0.1:${PORT}/health' }],
    })

    const parent = await service.createTicket({ projectId: qProject.id, title: '无预览父任务' })
    await service.prepareWorktree(parent.id, wtRoot)
    await service.setTicketEnvTemplate(parent.id, { services: [], device: { kind: 'none' } })
    // 父任务停在 code-review：到待用户验收有直达正向边，没有集成兜底时会被 functional_test_not_current 拦住。
    await service.moveTicket({ ticketId: parent.id, to: 'dev-frontend', actor: 'main' })
    await service.moveTicket({ ticketId: parent.id, to: 'code-review', actor: 'main' })
    // code-review 是 gate 节点：父任务已经完成代码审查（verdict pass），宿主自动推进才不需要 main 再补 verdict。
    await service.dispatch({ ticketId: parent.id, nodeId: 'code-review', orchestratorSessionId: 'main' })
    await service.recordResult(
      { ticketId: parent.id, nodeId: 'code-review', status: 'completed', verdict: 'pass', summary: '审查通过' },
      { source: 'node' },
    )

    const child = await service.createTicket({ projectId: qProject.id, parentId: parent.id, title: '子任务' })
    const prepared = await service.prepareWorktree(child.id, wtRoot)
    const childPath = prepared.ticket.worktree!.path
    await writeFile(join(childPath, 'child.txt'), 'child work\n')
    await git(childPath, ['add', '.'])
    await git(childPath, ['commit', '-q', '-m', 'feat: child work'])
    await service.moveTicket({
      ticketId: child.id,
      to: 'done',
      actor: 'main',
      skipRemaining: true,
      skipReason: '测试：子任务直接完成',
      mainOverrideReason: '测试：子任务直接完成',
    })

    const advanced = await service.advanceParentIfReady(parent.id)
    expect(advanced.ok).toBe(true)
    expect(advanced.ticket.status).toBe('user-acceptance')
    const afterAdvance = (await service.read()).state.tickets.find((t) => t.id === parent.id)!
    expect(afterAdvance.integration?.status).toBe('integrated')
    expect(afterAdvance.functionalTest).toBeUndefined()

    const accepted = await service.decideUserAcceptance(parent.id, 'pass', '验收通过', 'merge')
    expect(accepted.ticket.status).toBe('merge')
    expect(accepted.ticket.acceptance).toMatchObject({ decision: 'accepted', decidedBy: 'user', runId: 'integration' })
    expect(accepted.ticket.acceptance?.commit).toBe(afterAdvance.integration?.head)

    const check = await service.mergeCheck(parent.id)
    expect(check.reasons.join('\n')).not.toContain('功能测试通过记录')
    expect(check.ok).toBe(true)
  })

  it('审查整改 r2：无预览 + 集成兜底 + 过期 functionalTest → acceptance 绑定当前 HEAD、runId=integration，merge_check 通过', async () => {
    const noQa = await loadNoQa()
    await service.importWorkflow(noQa)
    const qProject = await service.createProject({
      name: '无 QA 无预览（过期 functionalTest）',
      repoPath: repo,
      baseBranch: 'main',
      defaultWorkflowId: noQa.templateId,
    })
    await service.setProjectWorkflows({ projectId: qProject.id, workflowIds: [noQa.templateId] })
    await service.setProjectEnvTemplate(qProject.id, {
      portPool: { from: 8820, count: 2 },
      services: [{ name: 'web', start: 'serve --port ${PORT}', health: 'http://127.0.0.1:${PORT}/health' }],
    })

    const parent = await service.createTicket({ projectId: qProject.id, title: '无预览父任务（过期记录）' })
    const parentPrep = await service.prepareWorktree(parent.id, wtRoot)
    const parentPath = parentPrep.ticket.worktree!.path
    await service.setTicketEnvTemplate(parent.id, { services: [], device: { kind: 'none' } })
    await service.moveTicket({ ticketId: parent.id, to: 'dev-frontend', actor: 'main' })
    await service.moveTicket({ ticketId: parent.id, to: 'code-review', actor: 'main' })
    await service.dispatch({ ticketId: parent.id, nodeId: 'code-review', orchestratorSessionId: 'main' })
    await service.recordResult(
      { ticketId: parent.id, nodeId: 'code-review', status: 'completed', verdict: 'pass', summary: '审查通过' },
      { source: 'node' },
    )
    // 集成前父分支 HEAD：下面注入的 functionalTest 绑定在它上面，随后子任务集成让父分支 HEAD 前进。
    const staleHead = await git(parentPath, ['rev-parse', 'HEAD'])

    const child = await service.createTicket({ projectId: qProject.id, parentId: parent.id, title: '子任务' })
    const prepared = await service.prepareWorktree(child.id, wtRoot)
    const childPath = prepared.ticket.worktree!.path
    await writeFile(join(childPath, 'child.txt'), 'child work\n')
    await git(childPath, ['add', '.'])
    await git(childPath, ['commit', '-q', '-m', 'feat: child work'])
    await service.moveTicket({
      ticketId: child.id,
      to: 'done',
      actor: 'main',
      skipRemaining: true,
      skipReason: '测试：子任务直接完成',
      mainOverrideReason: '测试：子任务直接完成',
    })

    const advanced = await service.advanceParentIfReady(parent.id)
    expect(advanced.ok).toBe(true)
    expect(advanced.ticket.status).toBe('user-acceptance')
    const afterAdvance = (await service.read()).state.tickets.find((t) => t.id === parent.id)!
    const head = afterAdvance.integration?.head
    expect(head).toBeTruthy()
    expect(head).not.toBe(staleHead)

    // 过期 functionalTest 留在票上（流程迁移 / 自定义流程里带 requiresPreview 的非 QA 节点会留下它）：
    // 门禁由集成兜底满足，但 acceptance 不能抄这份旧记录的 commit / runId。
    await store.update((state) => {
      const t = state.tickets.find((x) => x.id === parent.id)!
      t.functionalTest = {
        runId: 'stale-run',
        commit: staleHead,
        commits: { primary: staleHead },
        verdict: 'pass',
        summary: '属于旧 HEAD 的功能测试记录',
        actor: 'qa-agent',
        testedAt: clock.t,
        evidenceKind: 'alternative',
      }
    })

    const accepted = await service.decideUserAcceptance(parent.id, 'pass', '验收通过', 'merge')
    expect(accepted.ticket.status).toBe('merge')
    expect(accepted.ticket.acceptance).toMatchObject({
      decision: 'accepted',
      commit: head,
      runId: 'integration',
      commits: { primary: head },
      decidedBy: 'user',
    })
    const check = await service.mergeCheck(parent.id)
    expect(check.reasons.join('\n')).not.toContain('确认已经过期')
    expect(check.ok).toBe(true)
  })
})
