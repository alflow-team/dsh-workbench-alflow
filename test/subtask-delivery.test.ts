// #30 子任务统一交付（验收标准 AC79–AC88）：子任务收口 / 父任务集成 / 自动推进 / 合并两阶段 / 发版级联 / 换父重算 / 存量迁移。
// 真实临时仓库：集成与合并用 git 事实断言（祖先关系、main 上的合并提交数、备份 ref）。
// 审查整改（M1–M3 / L1–L6）：本机没有仓库 → deferred、关联仓冲突收尾、兜底路径预览失败退避、门禁仅限无 QA 流程、gitlink 守卫、已在目标节点仍集成。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { isAwaitingRelease } from '../src/domain/completion'
import { INTEGRATION_SKIP_NO_PARENT_REPO, integrationNeedsRun, integrationSatisfiesTest } from '../src/domain/subtask'
import { mergeHeadOf } from '../src/git/commit-worktree'
import { createWorkObligationWorker } from '../src/host/work-obligation-worker'
import { CONFLICT_FILE_READ_LIMIT, ServiceError } from '../src/domain/service'
import { registerAlflowTools, type ToolRuntimeLike } from '../src/tools'
import type { Ticket, WorkflowDef } from '../src/domain/types'
import { STALE_RUNNING_EXPIRE_MS } from '../src/domain/types'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

/** 仿 req-flow：质量验收（evidence=qa）→ 待用户验收 → 代码合并 → 待发版。 */
const flow: WorkflowDef = {
  templateId: 't-delivery',
  name: '交付流程',
  version: '1',
  steps: [
    { id: 'req-review', title: '需求评审', assigneeRole: 'product_manager' },
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'code-review', title: '代码审查', assigneeRole: 'code_reviewer', gate: true },
    { id: 'qa-testing', title: '质量验收', assigneeRole: 'tester', gate: true, evidence: 'qa' },
    { id: 'user-acceptance', title: '待用户验收', gate: true, approvalBy: 'user' },
    { id: 'merge', title: '代码合并', assigneeRole: 'developer', evidence: 'merge', requiresAcceptedCommit: true },
    { id: 'pending-release', title: '待发版', awaitingRelease: true },
  ],
  edges: [
    { from: 'req-review', to: 'dev' },
    { from: 'dev', to: 'code-review' },
    { from: 'code-review', to: 'qa-testing' },
    { from: 'code-review', to: 'dev', kind: 'reject' },
    { from: 'qa-testing', to: 'user-acceptance' },
    { from: 'qa-testing', to: 'dev', kind: 'reject' },
    { from: 'user-acceptance', to: 'merge' },
    { from: 'user-acceptance', to: 'dev', kind: 'reject' },
    { from: 'merge', to: 'pending-release' },
  ],
  completionModes: [{ id: 'released', name: '已上线', requiresVersion: true }],
}

/** 没有质量验收节点、直接到用户验收的流程（§3.5 兜底路径）。 */
const noQaFlow: WorkflowDef = {
  ...flow,
  templateId: 't-no-qa',
  name: '无质量验收',
  steps: flow.steps.filter((s) => s.id !== 'qa-testing'),
  edges: [
    { from: 'req-review', to: 'dev' },
    { from: 'dev', to: 'code-review' },
    { from: 'code-review', to: 'user-acceptance' },
    { from: 'code-review', to: 'dev', kind: 'reject' },
    { from: 'user-acceptance', to: 'merge' },
    { from: 'user-acceptance', to: 'dev', kind: 'reject' },
    { from: 'merge', to: 'pending-release' },
  ],
}

// #158：真正的发版票流程（kind='release'）；普通交付成员用 t-delivery 即可。
const ticketFlow: WorkflowDef = { ...flow, templateId: 't-release-ticket', name: '发版票流程', kind: 'release' }

const simpleFlow: WorkflowDef = {
  templateId: 't-simple',
  name: '简易',
  version: '1',
  steps: [{ id: 'todo', title: '待开始' }, { id: 'executing', title: '进行中', assigneeRole: 'developer' }, { id: 'finished', title: '已完成' }],
  edges: [{ from: 'todo', to: 'executing' }, { from: 'executing', to: 'finished' }],
}

/** #169：首个 QA 之后还有第二个非交付 QA 节点（自定义流程），第一个 QA 之后仍有非交付节点。 */
const twoQaFlow: WorkflowDef = {
  templateId: 't-two-qa',
  name: '双质量验收',
  version: '1',
  steps: [
    { id: 'req-review', title: '需求评审', assigneeRole: 'product_manager' },
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'code-review', title: '代码审查', assigneeRole: 'code_reviewer', gate: true },
    { id: 'qa-testing', title: '质量验收', assigneeRole: 'tester', gate: true, evidence: 'qa' },
    { id: 'qa-testing-2', title: '二次质量验收', assigneeRole: 'tester', gate: true, evidence: 'qa' },
    { id: 'user-acceptance', title: '待用户验收', gate: true, approvalBy: 'user' },
    { id: 'merge', title: '代码合并', assigneeRole: 'developer', evidence: 'merge', requiresAcceptedCommit: true },
  ],
  edges: [
    { from: 'req-review', to: 'dev' },
    { from: 'dev', to: 'code-review' },
    { from: 'code-review', to: 'qa-testing' },
    { from: 'code-review', to: 'dev', kind: 'reject' },
    { from: 'qa-testing', to: 'qa-testing-2' },
    { from: 'qa-testing', to: 'dev', kind: 'reject' },
    { from: 'qa-testing-2', to: 'user-acceptance' },
    { from: 'qa-testing-2', to: 'dev', kind: 'reject' },
    { from: 'user-acceptance', to: 'merge' },
    { from: 'user-acceptance', to: 'dev', kind: 'reject' },
  ],
}

let tmp: string
let repo: string
let wtRoot: string
let service: WorkbenchService
let store: ReturnType<typeof createStore>
let projectId: string

const ticketOf = async (id: string): Promise<Ticket> => (await service.read()).state.tickets.find((t) => t.id === id)!
const activitiesOf = async (id: string) => (await service.read()).state.activities.filter((a) => a.ticketId === id)
const obligations = async () => (await service.read()).state.obligations ?? []

/** 把子任务推进到质量验收并回写 pass：宿主应直接收口为 done。 */
async function passQa(childId: string, verdict: 'pass' | 'fail' = 'pass'): Promise<void> {
  let t = await ticketOf(childId)
  if (t.status === 'req-review') await service.moveTicket({ ticketId: childId, to: 'dev', actor: 'main', reason: '测试推进' })
  t = await ticketOf(childId)
  if (t.status === 'dev') await service.moveTicket({ ticketId: childId, to: 'code-review', actor: 'main', reason: '测试推进' })
  t = await ticketOf(childId)
  if (t.status === 'code-review') await service.moveTicket({ ticketId: childId, to: 'qa-testing', actor: 'main', verdict: 'pass' })
  await service.dispatch({ ticketId: childId, nodeId: 'qa-testing', orchestratorSessionId: 'main' })
  await service.recordResult({ ticketId: childId, nodeId: 'qa-testing', status: 'completed', verdict, summary: `QA ${verdict}` }, { source: 'main' })
}

/** 建父任务 + N 个子任务，各自准备 worktree 并提交一个文件；返回父子票。parentCode=false 时父任务不建 worktree（无代码交付）。 */
async function family(count: number, options: { withCode?: boolean; parentCode?: boolean } = {}) {
  const withCode = options.withCode !== false
  const parent = await service.createTicket({ creatorSessionId: 'main', projectId, title: '父任务' })
  if (withCode && options.parentCode !== false) await service.prepareWorktree(parent.id, wtRoot)
  const children: Ticket[] = []
  for (let i = 1; i <= count; i++) {
    const child = await service.createTicket({ creatorSessionId: 'main', projectId, parentId: parent.id, title: `子任务 ${i}` })
    if (withCode) {
      const prepared = await service.prepareWorktree(child.id, wtRoot)
      const path = prepared.ticket.worktree!.path
      await writeFile(join(path, `child-${i}.txt`), `child ${i}\n`)
      await git(path, ['add', '.'])
      await git(path, ['commit', '-q', '-m', `feat: child ${i}`])
    }
    children.push(await ticketOf(child.id))
  }
  return { parent: await ticketOf(parent.id), children }
}

/** 直接把子任务标成 done（跳过流程），用于只关心集成 / 推进的用例。 */
async function markDone(childId: string): Promise<void> {
  await service.moveTicket({ ticketId: childId, to: 'done', actor: 'main', skipRemaining: true, skipReason: '测试直接完成', mainOverrideReason: '用户确认子任务已完成（测试）' })
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-subtask-delivery-'))
  repo = join(tmp, 'repo')
  wtRoot = join(tmp, 'worktrees')
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'dev@test.local'])
  await git(repo, ['config', 'user.name', 'Dev'])
  await writeFile(join(repo, 'README.md'), 'base\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'init'])
  store = createStore(join(tmp, 'data'))
  service = new WorkbenchService(store)
  service.setPaths({ root: join(tmp, 'data') })
  await service.importWorkflow(flow)
  await service.importWorkflow(ticketFlow)
  await service.importWorkflow(noQaFlow)
  await service.importWorkflow(simpleFlow)
  await service.importWorkflow(twoQaFlow)
  const project = await service.createProject({ name: 'P', repoPath: repo, baseBranch: 'main', defaultWorkflowId: flow.templateId })
  projectId = project.id
  await service.setProjectWorkflows({ projectId, workflowIds: [flow.templateId, noQaFlow.templateId, ticketFlow.templateId, simpleFlow.templateId, twoQaFlow.templateId] })
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

describe('AC79 子任务终点：质量门禁通过即 done', () => {
  it('质量验收 pass 回写后不调任何工具即变 done；skippedSteps 含交付节点；活动含「子任务交付收口」', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1, { withCode: false })
    await passQa(children[0]!.id)
    const child = await ticketOf(children[0]!.id)
    expect(child.status).toBe('done')
    expect(child.skippedSteps?.map((s) => s.nodeId)).toEqual(['user-acceptance', 'merge', 'pending-release'])
    expect(child.skippedSteps?.at(-1)?.reason).toContain('子任务交付收口')
    expect(child.skippedSteps?.at(-1)?.reason).toContain(`#${parent.number}`)
    const transitions = (await activitiesOf(child.id)).filter((a) => a.type === 'transition')
    expect(transitions.at(-1)?.text).toContain('宿主自动流转放行')
    expect(transitions.at(-1)?.text).toContain(`父任务 #${parent.number}`)
  })

  it('gate fail 仍停在质量验收等待打回；不收口', { timeout: 30_000 }, async () => {
    const { children } = await family(1, { withCode: false })
    await passQa(children[0]!.id, 'fail')
    expect((await ticketOf(children[0]!.id)).status).toBe('qa-testing')
    expect((await ticketOf(children[0]!.id)).skippedSteps ?? []).toEqual([])
  })

  it('非 gate 节点 completed 且后面还有质量验收 → 不收口，按原规则生成 advance 工作项（由 worker 流转到代码审查）', { timeout: 30_000 }, async () => {
    const { children } = await family(1, { withCode: false })
    await service.moveTicket({ ticketId: children[0]!.id, to: 'dev', actor: 'main', reason: '测试推进' })
    await service.dispatch({ ticketId: children[0]!.id, nodeId: 'dev', orchestratorSessionId: 'main' })
    await service.recordResult({ ticketId: children[0]!.id, nodeId: 'dev', status: 'completed', verdict: 'pass', summary: '开发完成' }, { source: 'main' })
    const child = await ticketOf(children[0]!.id)
    expect(child.status).toBe('dev')
    expect(child.skippedSteps ?? []).toEqual([])
    const advance = (await obligations()).find((o) => o.ticketId === child.id && o.kind === 'advance')
    expect(advance).toMatchObject({ nodeId: 'dev', targetNodeId: 'code-review', verdict: 'pass' })
  })

  it('没有交付节点的流程（简易看板）：子任务和普通票一样走完，不做收口', { timeout: 30_000 }, async () => {
    const project = await service.createProject({ name: 'S', defaultWorkflowId: simpleFlow.templateId })
    const parent = await service.createTicket({ creatorSessionId: 'main', projectId: project.id, title: '父' })
    const child = await service.createTicket({ creatorSessionId: 'main', projectId: project.id, parentId: parent.id, title: '子' })
    await service.moveTicket({ ticketId: child.id, to: 'executing', actor: 'main' })
    await service.dispatch({ ticketId: child.id, nodeId: 'executing', orchestratorSessionId: 'main' })
    await service.recordResult({ ticketId: child.id, nodeId: 'executing', status: 'completed', verdict: 'pass', summary: 'done' }, { source: 'main' })
    // 没有交付节点就不收口：和普通票一样沿正向边流转到「已完成」，不会被宿主直接标 done。
    const simple = await ticketOf(child.id)
    expect(simple.status).toBe('finished')
    expect(simple.skippedSteps ?? []).toEqual([])
  })

  it('子任务永不「待发版」（isAwaitingRelease 恒 false）；子任务 → 交付节点被 subtask_delivery_via_parent 拒绝，main 带 overrideReason 可越过', { timeout: 30_000 }, async () => {
    const { children } = await family(1, { withCode: false })
    await store.update((state) => {
      const child = state.tickets.find((t) => t.id === children[0]!.id)!
      child.status = 'pending-release'
    })
    expect(isAwaitingRelease(await ticketOf(children[0]!.id))).toBe(false)
    await store.update((state) => {
      state.tickets.find((t) => t.id === children[0]!.id)!.status = 'qa-testing'
    })
    await expect(service.moveTicket({ ticketId: children[0]!.id, to: 'user-acceptance', actor: 'main', verdict: 'pass' }))
      .rejects.toMatchObject({ code: 'subtask_delivery_via_parent' })
    const moved = await service.moveTicket({
      ticketId: children[0]!.id, to: 'user-acceptance', actor: 'main', verdict: 'pass', mainOverrideReason: '用户明确要求应急越过子任务交付门禁（测试）',
    })
    expect(moved.ticket.status).toBe('user-acceptance')
    expect((await activitiesOf(children[0]!.id)).at(-1)?.mainOverride?.bypassed).toContain('subtask_delivery_via_parent')
  })
})

describe('AC80 子任务不可单独合并', () => {
  it('merge_check / merge / record_merge / merge_abort 对子任务一律 subtask_merge_via_parent，message 含父任务编号；main 与 git 状态不变', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1)
    const before = await git(repo, ['rev-parse', 'main'])
    for (const call of [
      () => service.mergeCheck(children[0]!.id),
      () => service.merge(children[0]!.id),
      () => service.mergeAbort(children[0]!.id),
      () => service.recordMerge(children[0]!.id, before),
    ]) {
      // #43 QA-1：ServiceError.details 附父任务 id / 编号（PRD §5.1 / AC80）。
      await expect(call()).rejects.toMatchObject({
        code: 'subtask_merge_via_parent',
        message: expect.stringContaining(`#${parent.number}`),
        details: { parentTicketId: parent.id, parentTicketNumber: parent.number, number: children[0]!.number },
      })
    }
    expect(await git(repo, ['rev-parse', 'main'])).toBe(before)
    expect((await ticketOf(children[0]!.id)).mergedRev).toBeUndefined()
    expect(CONFLICT_FILE_READ_LIMIT).toBe(1024 * 1024)
  })

  it('QA-1 工具级：四个合并工具对子任务返回 ok:false + error.{code, parentTicketId, parentTicketNumber, number}', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1)
    const tools = new FakeTools()
    // #105：合并工具按票所属项目校验调用方；本文件的项目 main 是 main。
    registerAlflowTools(tools, service, new Set(['main']))
    const exec = (sessionId = 'main') => ({ agent: { sessionId }, signal: new AbortController().signal })
    for (const [name, args] of [
      ['alflow_merge', { confirm: true }],
      ['alflow_merge_check', {}],
      ['alflow_record_merge', { commit: await git(repo, ['rev-parse', 'HEAD']) }],
      ['alflow_merge_abort', { confirm: true }],
    ] as const) {
      const result = await tools.registered.get(name)!.execute({ ticketId: children[0]!.id, ...args }, exec())
      expect(result.ok, name).toBe(false)
      expect(result.error, name).toMatchObject({
        code: 'subtask_merge_via_parent',
        parentTicketId: parent.id,
        parentTicketNumber: parent.number,
        number: children[0]!.number,
      })
      expect(result.error.message, name).toContain(`父任务 #${parent.number}`)
    }
    // 对照：无 details 的错误输出不变（只有 code / message）。
    const unknown = await tools.registered.get('alflow_merge_check')!.execute({ ticketId: 'no-such-ticket' }, exec())
    expect(unknown.ok).toBe(false)
    expect(Object.keys(unknown.error).sort()).toEqual(['code', 'message'])
  })
})

describe('AC81 / AC85 父任务自动推进（D32：质量验收优先）', () => {
  it('最后一个子任务 done → 父任务从前置节点迁到质量验收；活动 reason 含 x/y；子任务分支已并入', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(2, { withCode: false })
    await markDone(children[0]!.id)
    expect((await ticketOf(parent.id)).status).toBe('req-review')
    await passQa(children[1]!.id)
    const moved = await ticketOf(parent.id)
    expect(moved.status).toBe('qa-testing')
    const transition = (await activitiesOf(parent.id)).filter((a) => a.type === 'transition').at(-1)!
    expect(transition.text).toContain('2/2')
    expect(transition.text).toContain('质量验收')
  })

  it('父任务停在 blocked 也能推进；正在运行的轮次标 superseded', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1, { withCode: false })
    await service.moveTicket({ ticketId: parent.id, to: 'blocked', blockedReport: { where: '测试阻塞', tried: [{ attempt: '已有尝试', outcome: '未能解决' }], why: '测试原因', whatYouMustDo: '请处理' }, actor: 'main' })
    await service.dispatch({ ticketId: parent.id, nodeId: 'blocked', orchestratorSessionId: 'main', force: true }).catch(() => undefined)
    await markDone(children[0]!.id)
    const result = await service.advanceParentIfReady(parent.id)
    expect(result.ok).toBe(true)
    expect(result.target).toBe('qa-testing')
    expect((await ticketOf(parent.id)).status).toBe('qa-testing')
    const transition = (await activitiesOf(parent.id)).filter((a) => a.type === 'transition').at(-1)!
    expect(transition.text).toContain('blocked_recovery_only')
  })

  it('父任务已在交付节点（待用户验收）→ 不迁移；有子任务 blocked / 进行中 / 集成冲突 → 不推进', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(2, { withCode: false })
    await service.moveTicket({ ticketId: parent.id, to: 'user-acceptance', actor: 'main', mainOverrideReason: '用户要求直接进入验收（测试）' })
    await markDone(children[0]!.id)
    await service.moveTicket({ ticketId: children[1]!.id, to: 'blocked', blockedReport: { where: '测试阻塞', tried: [{ attempt: '已有尝试', outcome: '未能解决' }], why: '测试原因', whatYouMustDo: '请处理' }, actor: 'main' })
    expect((await service.advanceParentIfReady(parent.id)).reason).toBe('parent_in_delivery')
    expect((await ticketOf(parent.id)).status).toBe('user-acceptance')

    const other = await family(1, { withCode: false })
    expect((await service.advanceParentIfReady(other.parent.id)).reason).toBe('children_not_finished')
    await service.moveTicket({ ticketId: other.children[0]!.id, to: 'blocked', blockedReport: { where: '测试阻塞', tried: [{ attempt: '已有尝试', outcome: '未能解决' }], why: '测试原因', whatYouMustDo: '请处理' }, actor: 'main' })
    expect((await service.advanceParentIfReady(other.parent.id)).reason).toBe('children_not_finished')
    expect((await ticketOf(other.parent.id)).status).toBe('req-review')
  })

  it('流程没有质量验收节点 → 直接到待用户验收（兜底路径，无环境模板时跳过预览），并发 decision_required 提醒', { timeout: 30_000 }, async () => {
    const project = await service.createProject({ name: 'Q', repoPath: repo, baseBranch: 'main', defaultWorkflowId: noQaFlow.templateId })
    await service.setProjectWorkflows({ projectId: project.id, workflowIds: [noQaFlow.templateId] })
    projectId = project.id
    const parent = await service.createTicket({ creatorSessionId: 'main', projectId, title: '父' })
    const child = await service.createTicket({ creatorSessionId: 'main', projectId, parentId: parent.id, title: '子' })
    await service.moveTicket({ ticketId: child.id, to: 'dev', actor: 'main' })
    await service.moveTicket({ ticketId: child.id, to: 'code-review', actor: 'main' })
    // 子任务在代码审查 pass 后只剩用户验收（交付节点）→ 收口为 done；父任务自动进入待用户验收。
    await service.moveTicket({ ticketId: child.id, to: 'code-review', actor: 'main', verdict: 'pass' }).catch(() => undefined)
    await service.dispatch({ ticketId: child.id, nodeId: 'code-review', orchestratorSessionId: 'main' })
    await service.recordResult({ ticketId: child.id, nodeId: 'code-review', status: 'completed', verdict: 'pass', summary: '审查通过' }, { source: 'main' })
    expect((await ticketOf(child.id)).status).toBe('done')
    expect((await ticketOf(parent.id)).status).toBe('user-acceptance')
    const { state } = await service.read()
    expect((state.inbox ?? []).some((e) => e.ticketId === parent.id && e.type === 'user_action_required' && e.detail.includes('集成自 1 个子任务'))).toBe(true)
  })

  it('流程既无质量验收也无用户验收 / 合并节点 → 不推进 + decision 工作项；worker 重算 settleParentDelivery 幂等', { timeout: 30_000 }, async () => {
    const project = await service.createProject({ name: 'S2', defaultWorkflowId: simpleFlow.templateId })
    const parent = await service.createTicket({ creatorSessionId: 'main', projectId: project.id, title: '父' })
    const child = await service.createTicket({ creatorSessionId: 'main', projectId: project.id, parentId: parent.id, title: '子' })
    await service.moveTicket({ ticketId: child.id, to: 'executing', actor: 'main' })
    await service.moveTicket({ ticketId: child.id, to: 'finished', actor: 'main' })
    await service.moveTicket({ ticketId: child.id, to: 'done', actor: 'main' })
    const result = await service.advanceParentIfReady(parent.id)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('no_target')
    const decision = (await obligations()).filter((o) => o.ticketId === parent.id && o.kind === 'decision')
    expect(decision).toHaveLength(1)
    expect(decision[0]!.reason).toContain('请手工流转')
    await service.advanceParentIfReady(parent.id)
    expect((await obligations()).filter((o) => o.ticketId === parent.id && o.kind === 'decision')).toHaveLength(1)
    expect((await service.settleParentDelivery()).advanced).toBe(0)
  })

  it('settleParentDelivery：子任务全部 done 但父任务还没推进的，由 worker 重算补上', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1, { withCode: true })
    await markDone(children[0]!.id)
    expect((await ticketOf(parent.id)).status).toBe('req-review')
    const settled = await service.settleParentDelivery()
    expect(settled.advanced).toBe(1)
    expect((await ticketOf(parent.id)).status).toBe('qa-testing')
    expect((await ticketOf(parent.id)).integration?.status).toBe('integrated')
  })
})

describe('AC82 集成：子任务分支 → 父任务分支（幂等 / 冲突留置 / 收尾 / 待集成）', () => {
  it('done 子任务分支逐个 --no-ff 并入父分支；重复执行跳过已在父分支的；预览 HEAD = 父分支 HEAD', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(2)
    await markDone(children[0]!.id)
    await markDone(children[1]!.id)
    const first = await service.integrateChildren(parent.id)
    expect(first.status).toBe('integrated')
    expect(first.ticket.integration?.merged.map((m) => m.number)).toEqual(children.map((c) => c.number).sort((a, b) => a - b))
    const parentWt = first.ticket.worktree!
    const head = await git(parentWt.path, ['rev-parse', 'HEAD'])
    for (const child of children) {
      const childHead = await git(repo, ['rev-parse', `refs/heads/${child.worktree!.branch}`])
      await git(repo, ['merge-base', '--is-ancestor', childHead, head])
    }
    expect(await readFile(join(parentWt.path, 'child-1.txt'), 'utf8')).toContain('child 1')
    expect(await readFile(join(parentWt.path, 'child-2.txt'), 'utf8')).toContain('child 2')
    expect((await git(parentWt.path, ['log', '--merges', '--oneline', 'main..HEAD'])).split('\n')).toHaveLength(2)
    expect((await activitiesOf(parent.id)).filter((a) => a.type === 'merge' && a.text.startsWith('集成：并入子任务'))).toHaveLength(2)
    // 幂等：第二次不再 merge（已在父分支），不再产生 merge 活动；已并入的子任务留在 merged[]、不重复进 skipped[]（L6：详情不双计）。
    const second = await service.integrateChildren(parent.id)
    expect(second.status).toBe('integrated')
    expect(second.ticket.integration?.merged.map((m) => m.number)).toEqual(children.map((c) => c.number).sort((a, b) => a - b))
    expect(second.ticket.integration?.skipped).toEqual([])
    expect((await activitiesOf(parent.id)).filter((a) => a.type === 'merge' && a.text.startsWith('集成：并入子任务'))).toHaveLength(2)
    expect(first.ticket.integration?.head).toBe(head)
  })

  it('父任务 worktree 有已跟踪改动 → deferred、不推进、徽标原因；丢弃后重算即集成并推进', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1)
    await markDone(children[0]!.id)
    const parentWt = (await ticketOf(parent.id)).worktree!
    await writeFile(join(parentWt.path, 'README.md'), 'dirty\n')
    const result = await service.advanceParentIfReady(parent.id)
    expect(result.reason).toBe('integration_deferred')
    expect(result.ticket.integration?.status).toBe('deferred')
    expect(result.ticket.integration?.deferredReason).toContain('1 个未提交文件')
    expect((await ticketOf(parent.id)).status).toBe('req-review')
    await service.advanceParentIfReady(parent.id)
    // decision 工作项只生成一条。
    expect((await obligations()).filter((o) => o.ticketId === parent.id && o.kind === 'decision' && o.reason.includes('未提交'))).toHaveLength(1)
    await git(parentWt.path, ['checkout', '--', 'README.md'])
    const advanced = await service.advanceParentIfReady(parent.id)
    expect(advanced.ok).toBe(true)
    expect(advanced.ticket.integration?.status).toBe('integrated')
    expect((await ticketOf(parent.id)).status).toBe('qa-testing')
  })

  it('集成冲突：留置冲突 merge（不 abort）、status=conflict、decision 工作项、不推进；开发改文件后 commit_worktree(concludeMerge) 收尾 → 继续集成剩余子分支 → 自动推进', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(2)
    // 两个子任务改同一行：第二个并入时冲突。
    for (const [index, child] of children.entries()) {
      const path = child.worktree!.path
      await writeFile(join(path, 'README.md'), `changed by child ${index + 1}\n`)
      await git(path, ['add', '.'])
      await git(path, ['commit', '-q', '-m', `readme by child ${index + 1}`])
    }
    await markDone(children[0]!.id)
    await markDone(children[1]!.id)
    const result = await service.advanceParentIfReady(parent.id)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('integration_conflict')
    const parentTicket = await ticketOf(parent.id)
    expect(parentTicket.integration?.status).toBe('conflict')
    expect(parentTicket.integration?.conflict).toMatchObject({ number: children[1]!.number, files: ['README.md'] })
    expect(parentTicket.integration?.merged.map((m) => m.number)).toEqual([children[0]!.number])
    // 冲突 merge 留置：MERGE_HEAD 指向子分支，工作区有冲突文件；父任务没推进。
    const mergeHeadPath = await git(parentTicket.worktree!.path, ['rev-parse', '--git-path', 'MERGE_HEAD'])
    const mergeHead = (await readFile(mergeHeadPath.startsWith('/') ? mergeHeadPath : join(parentTicket.worktree!.path, mergeHeadPath), 'utf8')).trim()
    expect(mergeHead).toBe(await git(repo, ['rev-parse', `refs/heads/${children[1]!.worktree!.branch}`]))
    expect((await ticketOf(parent.id)).status).toBe('req-review')
    expect((await obligations()).filter((o) => o.ticketId === parent.id && o.kind === 'decision' && o.reason.startsWith('集成冲突'))).toHaveLength(1)
    expect((await activitiesOf(parent.id)).some((a) => a.type === 'error' && a.text.startsWith('集成冲突'))).toBe(true)
    // 还有冲突标记时不能收尾。
    await expect(service.commitWorktree(parent.id, { message: 'resolve', concludeMerge: true })).rejects.toMatchObject({ code: 'conflict_markers_remaining' })
    // 开发在父任务 worktree 解决冲突后收尾。
    await writeFile(join(parentTicket.worktree!.path, 'README.md'), 'resolved\n')
    const concluded = await service.commitWorktree(parent.id, { message: 'merge: 解决子任务冲突', concludeMerge: true })
    expect(concluded.commit).toMatch(/^[0-9a-f]{40}$/)
    const after = await ticketOf(parent.id)
    expect(after.integration?.status).toBe('integrated')
    expect(after.integration?.conflict).toBeUndefined()
    expect(after.integration?.merged.map((m) => m.number)).toEqual(children.map((c) => c.number).sort((a, b) => a - b))
    expect(after.status).toBe('qa-testing')
    const head = await git(after.worktree!.path, ['rev-parse', 'HEAD'])
    for (const child of children) {
      const childHead = await git(repo, ['rev-parse', `refs/heads/${child.worktree!.branch}`])
      await git(repo, ['merge-base', '--is-ancestor', childHead, head])
    }
    expect((await activitiesOf(parent.id)).some((a) => a.type === 'merge' && a.text.startsWith('集成冲突收尾'))).toBe(true)
    // 没有 conflict 时 concludeMerge 被拒绝。
    await expect(service.commitWorktree(parent.id, { message: 'x', concludeMerge: true })).rejects.toMatchObject({ code: 'no_integration_conflict' })
  })

  it('没有冲突标记但 MERGE_HEAD 不指向登记的子分支 → integration_merge_head_mismatch', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1)
    await markDone(children[0]!.id)
    await store.update((state) => {
      const p = state.tickets.find((t) => t.id === parent.id)!
      p.integration = { status: 'conflict', merged: [], skipped: [], conflict: { ticketId: children[0]!.id, number: children[0]!.number, branch: 'alflow/t-nope', files: ['a.txt'], at: 1 }, updatedAt: 1 }
    })
    await expect(service.commitWorktree(parent.id, { message: 'x', concludeMerge: true })).rejects.toMatchObject({ code: 'integration_merge_head_mismatch' })
  })

  it('integration 字段经 store 重载仍在（sanitize 白名单）；M2/M3 新增的 conflict.repositoryId、merged[].repositoryId、previewRetryAt 也不丢', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1)
    await markDone(children[0]!.id)
    await service.integrateChildren(parent.id)
    await store.update((state) => {
      const p = state.tickets.find((t) => t.id === parent.id)!
      p.integration!.merged[0]!.repositoryId = 'primary'
      p.integration!.conflict = { ticketId: children[0]!.id, number: children[0]!.number, branch: 'alflow/t-x', files: ['a.ts'], at: 1, repositoryId: 'sub' }
      p.integration!.previewRetryAt = 1_800_000_000_000
    })
    const { WorkbenchService: Again } = await import('../src/domain/service')
    const replay = new Again(createStore(join(tmp, 'data')))
    const loaded = (await replay.read()).state.tickets.find((t) => t.id === parent.id)
    expect(loaded?.integration?.status).toBe('integrated')
    expect(loaded?.integration?.merged[0]).toMatchObject({ number: children[0]!.number, branch: children[0]!.worktree!.branch, repositoryId: 'primary' })
    expect(loaded?.integration?.head).toMatch(/^[0-9a-f]{40}$/)
    expect(loaded?.integration?.conflict).toMatchObject({ repositoryId: 'sub', files: ['a.ts'] })
    expect(loaded?.integration?.previewRetryAt).toBe(1_800_000_000_000)
  })
})

describe('AC83 合并一体（两阶段）', () => {
  async function parentAtMerge(withChildren = 2) {
    const { parent, children } = await family(withChildren)
    for (const child of children) await markDone(child.id)
    await service.moveTicket({ ticketId: parent.id, to: 'merge', actor: 'main', mainOverrideReason: '用户要求直接进入合并节点（测试）' })
    return { parent: await ticketOf(parent.id), children }
  }

  it('alflow_merge(父)：main 上恰 1 个合并提交，包含全部子任务分支；mergedRev 只记父任务；备份 ref 一个；返回 integration', { timeout: 30_000 }, async () => {
    const { parent, children } = await parentAtMerge(2)
    const before = await git(repo, ['rev-parse', 'main'])
    const result = await service.merge(parent.id, 'no-ff', { mainOverrideReason: '用户要求合并（测试）' })
    expect(result.merged).toBe(true)
    expect(result.allMerged).toBe(true)
    expect(result.integration?.merged).toHaveLength(2)
    const merges = (await git(repo, ['rev-list', '--merges', '--first-parent', `${before}..main`])).split('\n').filter(Boolean)
    expect(merges).toHaveLength(1)
    for (const child of children) {
      const childHead = await git(repo, ['rev-parse', `refs/heads/${child.worktree!.branch}`])
      await git(repo, ['merge-base', '--is-ancestor', childHead, 'main'])
      expect((await ticketOf(child.id)).mergedRev).toBeUndefined()
    }
    const merged = await ticketOf(parent.id)
    expect(merged.mergedRev).toBe(merges[0])
    expect((await git(repo, ['for-each-ref', `refs/alflow/pre-merge/t-${merged.number}-*`])).split('\n')).toHaveLength(1)
  })

  it('阶段一冲突 → 整体失败 integration_conflict，main 不变、不留置冲突（第一个子分支已无害并入父分支）', { timeout: 30_000 }, async () => {
    const { parent, children } = await parentAtMerge(2)
    for (const [index, child] of children.entries()) {
      const path = child.worktree!.path
      await writeFile(join(path, 'README.md'), `changed by child ${index + 1}\n`)
      await git(path, ['add', '.'])
      await git(path, ['commit', '-q', '-m', `readme by child ${index + 1}`])
    }
    const mainBefore = await git(repo, ['rev-parse', 'main'])
    const parentHeadBefore = await git(parent.worktree!.path, ['rev-parse', 'HEAD'])
    await expect(service.merge(parent.id, 'no-ff', { mainOverrideReason: '用户要求合并（测试）' })).rejects.toMatchObject({ code: 'integration_conflict' })
    expect(await git(repo, ['rev-parse', 'main'])).toBe(mainBefore)
    // 第一个子分支已并入父分支（无害），第二个冲突已 abort：父分支 HEAD 不含第二个子任务，且没有留置 merge。
    expect(await git(parent.worktree!.path, ['rev-parse', 'HEAD'])).not.toBe(parentHeadBefore)
    const mergeHeadPath = await git(parent.worktree!.path, ['rev-parse', '--git-path', 'MERGE_HEAD'])
    await expect(access(mergeHeadPath.startsWith('/') ? mergeHeadPath : join(parent.worktree!.path, mergeHeadPath))).rejects.toBeDefined()
    expect((await ticketOf(parent.id)).mergedRev).toBeUndefined()
  })

  it('merge_check(父) 返回 children[]；对未包含的子分支预演冲突文件并汇入 warnings；子任务未完成 → children_not_finished', { timeout: 30_000 }, async () => {
    const { parent, children } = await parentAtMerge(2)
    // 父分支与子任务 2 改同一行 → 预演冲突。
    const parentWt = parent.worktree!.path
    await writeFile(join(parentWt, 'README.md'), 'changed by parent\n')
    await git(parentWt, ['add', '.'])
    await git(parentWt, ['commit', '-q', '-m', 'readme by parent'])
    const childPath = children[1]!.worktree!.path
    await writeFile(join(childPath, 'README.md'), 'changed by child 2\n')
    await git(childPath, ['add', '.'])
    await git(childPath, ['commit', '-q', '-m', 'readme by child 2'])
    const check = await service.mergeCheck(parent.id)
    expect(check.children).toHaveLength(2)
    expect(check.children![0]).toMatchObject({ number: children[0]!.number, status: 'done', contained: false, conflictFiles: [] })
    expect(check.children![1]).toMatchObject({ number: children[1]!.number, contained: false, conflictFiles: ['README.md'] })
    expect(check.warnings.join()).toContain(`子任务 #${children[1]!.number}`)
    expect(check.warnings.join()).toContain('README.md')
    // 子任务未完成 → children_not_finished。
    await store.update((state) => {
      state.tickets.find((t) => t.id === children[0]!.id)!.status = 'dev'
    })
    const check2 = await service.mergeCheck(parent.id)
    expect(check2.reasons.join()).toContain('子任务未全部完成')
  })

  it('record_merge(父)：commit 不包含全部子任务分支 → merge_missing_child_commit；包含后可补录', { timeout: 30_000 }, async () => {
    const { parent, children } = await parentAtMerge(1)
    const mainBefore = await git(repo, ['rev-parse', 'main'])
    await expect(service.recordMerge(parent.id, mainBefore)).rejects.toMatchObject({ code: 'merge_missing_child_commit' })
    // 先把子分支并入父分支再手工合入 main。
    await service.integrateChildren(parent.id)
    const parentHead = await git(parent.worktree!.path, ['rev-parse', 'HEAD'])
    await git(repo, ['merge', '--no-ff', '-q', '--no-edit', parent.worktree!.branch])
    const mainHead = await git(repo, ['rev-parse', 'main'])
    expect(mainHead).not.toBe(mainBefore)
    expect(parentHead).toBeTruthy()
    const recorded = await service.recordMerge(parent.id, mainHead)
    expect(recorded.mergedRev).toBe(mainHead)
  })
})

describe('AC84 发版级联', () => {
  async function releaseFamily() {
    const { parent, children } = await family(2)
    for (const child of children) await markDone(child.id)
    await service.moveTicket({ ticketId: parent.id, to: 'pending-release', actor: 'main', mainOverrideReason: '用户要求直接进入待发版（测试）' })
    const releaseTicket = await service.createTicket({ creatorSessionId: 'main', projectId, title: '发版 1.37.0', workflowId: ticketFlow.templateId, releaseVersion: '1.37.0' })
    return { parent: await ticketOf(parent.id), children, releaseTicket }
  }

  it('发版票回写父任务 → 全部 done 子任务拿到同版本 releaseRecord + comment 活动 + released 完成方式；返回 cascaded[]；汇总活动含级联', { timeout: 30_000 }, async () => {
    const { parent, children, releaseTicket } = await releaseFamily()
    const result = await service.recordReleaseCompletion({ releaseTicketId: releaseTicket.id, version: '1.37.0', ticketIds: [parent.id], actor: 'main' })
    expect(result.updated.map((u) => u.ticketId)).toEqual([parent.id])
    expect(result.cascaded.map((c) => c.number)).toEqual(children.map((c) => c.number))
    for (const child of children) {
      const c = await ticketOf(child.id)
      expect(c.releaseRecord).toMatchObject({ version: '1.37.0', releaseTicketId: releaseTicket.id })
      expect(c.completion).toMatchObject({ modeId: 'released', version: '1.37.0' })
      expect((await activitiesOf(child.id)).some((a) => a.type === 'comment' && a.text.includes(`随父任务 #${parent.number} 上线（版本 1.37.0）`))).toBe(true)
    }
    const summary = (await activitiesOf(releaseTicket.id)).map((a) => a.text).join('\n')
    expect(summary).toContain('级联子任务 2 张')
    expect((await ticketOf(parent.id)).status).toBe('done')
  })

  it('成员传子任务 id → failed subtask_release_via_parent（附父任务 id），父任务与子任务都不写', { timeout: 30_000 }, async () => {
    const { parent, children, releaseTicket } = await releaseFamily()
    const result = await service.recordReleaseCompletion({ releaseTicketId: releaseTicket.id, version: '1.37.0', ticketIds: [children[0]!.id], actor: 'main' })
    expect(result.updated).toEqual([])
    expect(result.cascaded).toEqual([])
    expect(result.failed[0]).toMatchObject({ code: 'subtask_release_via_parent', parentTicketId: parent.id, number: children[0]!.number })
    expect(result.failed[0]!.message).toContain(`#${parent.number}`)
    expect((await ticketOf(children[0]!.id)).releaseRecord).toBeUndefined()
    expect((await ticketOf(parent.id)).releaseRecord).toBeUndefined()
    expect((await ticketOf(parent.id)).status).toBe('pending-release')
  })
})

describe('AC88 换父 / 解除重算 与 D36 交付阶段禁止加子任务', () => {
  it('把旧父任务最后一个未完成子任务换到新父任务 → 旧父任务自动推进，新父任务进度更新；解除同理', { timeout: 30_000 }, async () => {
    const a = await service.createTicket({ creatorSessionId: 'main', projectId, title: 'A' })
    const b = await service.createTicket({ creatorSessionId: 'main', projectId, title: 'B' })
    const c1 = await service.createTicket({ creatorSessionId: 'main', projectId, parentId: a.id, title: 'C1' })
    const c2 = await service.createTicket({ creatorSessionId: 'main', projectId, parentId: a.id, title: 'C2' })
    await markDone(c1.id)
    expect((await ticketOf(a.id)).status).toBe('req-review')
    await service.setTicketParent(c2.id, b.id, 'main')
    expect((await ticketOf(a.id)).status).toBe('qa-testing')
    expect((await ticketOf(b.id)).status).toBe('req-review')
    expect((await ticketOf(c2.id)).parentId).toBe(b.id)
    // B 上的 C2 完成后由 worker 重算推进（markDone 直接走 moveTicket，不触发 R3；settleParentDelivery 幂等补上）。
    await markDone(c2.id)
    expect((await service.settleParentDelivery()).advanced).toBe(1)
    expect((await ticketOf(b.id)).status).toBe('qa-testing')
  })

  it('父任务在交付阶段：create_subtask / set_ticket_parent → parent_in_delivery；终态仍是 parent_finished', { timeout: 30_000 }, async () => {
    const { parent } = await family(0)
    await service.moveTicket({ ticketId: parent.id, to: 'user-acceptance', actor: 'main', mainOverrideReason: '用户要求直接进入验收（测试）' })
    await expect(service.createTicket({ creatorSessionId: 'main', projectId, parentId: parent.id, title: '新子任务' })).rejects.toMatchObject({ code: 'parent_in_delivery' })
    const orphan = await service.createTicket({ creatorSessionId: 'main', projectId, title: '孤儿' })
    await expect(service.setTicketParent(orphan.id, parent.id, 'main')).rejects.toMatchObject({ code: 'parent_in_delivery' })
    await service.moveTicket({ ticketId: parent.id, to: 'done', actor: 'main', mainOverrideReason: '用户要求完成（测试）' })
    await expect(service.createTicket({ creatorSessionId: 'main', projectId, parentId: parent.id, title: '再建' })).rejects.toMatchObject({ code: 'parent_finished' })
  })
})

describe('AC85 存量迁移', () => {
  it('停在交付节点的子任务转 done：有 mergedRev 的保留并写明已合入 main；已 done / 前置节点的不动；重复执行无副作用', { timeout: 30_000 }, async () => {
    const project = await service.createProject({ name: 'S3', defaultWorkflowId: flow.templateId })
    projectId = project.id
    const { parent, children } = await family(3, { withCode: false })
    // #7 型：停在代码合并、分支已在 main。
    await service.moveTicket({ ticketId: children[0]!.id, to: 'merge', actor: 'main', mainOverrideReason: '存量（测试）' })
    await store.update((state) => {
      state.tickets.find((t) => t.id === children[0]!.id)!.mergedRev = 'aa7c2ba1aaaa'
    })
    // 停在待用户验收、没有合并记录。
    await service.moveTicket({ ticketId: children[1]!.id, to: 'user-acceptance', actor: 'main', mainOverrideReason: '存量（测试）' })
    // 第三个停在开发节点：不动。
    await service.moveTicket({ ticketId: children[2]!.id, to: 'dev', actor: 'main' })
    const first = await service.migrateSubtaskDelivery()
    expect(first.converted).toBe(2)
    const c1 = await ticketOf(children[0]!.id)
    expect(c1.status).toBe('done')
    expect(c1.mergedRev).toBe('aa7c2ba1aaaa')
    expect(c1.skippedSteps?.at(-1)?.reason).toContain('存量转换：已合入 main（aa7c2ba1）')
    const c2 = await ticketOf(children[1]!.id)
    expect(c2.status).toBe('done')
    expect(c2.skippedSteps?.at(-1)?.reason).toContain('存量转换：子任务交付收口')
    expect((await ticketOf(children[2]!.id)).status).toBe('dev')
    const activitiesBefore = (await service.read()).state.activities.length
    const second = await service.migrateSubtaskDelivery()
    expect(second.converted).toBe(0)
    expect((await service.read()).state.activities.length).toBe(activitiesBefore)
    expect((await ticketOf(parent.id)).status).toBe('req-review')
    void parent
  })

  it('存量转换后子任务全部终态 → 父任务重算自动推进；仍有阻塞子任务时不推进', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(2, { withCode: false })
    await service.moveTicket({ ticketId: children[0]!.id, to: 'merge', actor: 'main', mainOverrideReason: '存量（测试）' })
    await service.moveTicket({ ticketId: children[1]!.id, to: 'blocked', blockedReport: { where: '测试阻塞', tried: [{ attempt: '已有尝试', outcome: '未能解决' }], why: '测试原因', whatYouMustDo: '请处理' }, actor: 'main' })
    await service.migrateSubtaskDelivery()
    expect((await ticketOf(children[0]!.id)).status).toBe('done')
    expect((await ticketOf(parent.id)).status).toBe('req-review')
    // 阻塞子任务完成（cancelled）后重算 → 父任务自动到质量验收。
    await service.moveTicket({ ticketId: children[1]!.id, to: 'cancelled', actor: 'main' })
    const result = await service.advanceParentIfReady(parent.id)
    expect(result.ok).toBe(true)
    expect((await ticketOf(parent.id)).status).toBe('qa-testing')
  })
})

describe('syncWorkObligations：子任务全部终态的父任务不再派发当前节点', () => {
  it('父任务在前置节点且子任务全部 done → 不生成当前节点的 dispatch 项；集成冲突 → decision 项', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1, { withCode: false })
    await markDone(children[0]!.id)
    // 把父任务推回前置节点（模拟还没来得及自动推进）。
    await store.update((state) => {
      const p = state.tickets.find((t) => t.id === parent.id)!
      p.status = 'req-review'
    })
    await service.syncWorkObligations({ now: 1 })
    const items = (await obligations()).filter((o) => o.ticketId === parent.id)
    expect(items.filter((o) => o.kind === 'dispatch' && o.nodeId === 'req-review' && o.state !== 'done')).toHaveLength(0)
    // 伪造集成冲突 → decision 项。
    await store.update((state) => {
      const p = state.tickets.find((t) => t.id === parent.id)!
      p.integration = { status: 'conflict', merged: [], skipped: [], conflict: { ticketId: children[0]!.id, number: children[0]!.number, branch: 'alflow/t-x', files: ['a.ts'], at: 5 }, updatedAt: 5 }
    })
    await service.syncWorkObligations({ now: 2 })
    const decisions = (await obligations()).filter((o) => o.ticketId === parent.id && o.kind === 'decision' && o.reason.startsWith('集成冲突'))
    expect(decisions).toHaveLength(1)
    await service.syncWorkObligations({ now: 3 })
    expect((await obligations()).filter((o) => o.ticketId === parent.id && o.kind === 'decision' && o.reason.startsWith('集成冲突'))).toHaveLength(1)
  })
})

// #166：父票的自动推进目标就是当前节点时必须正常派发（典型：父票已停在 qa-testing）。
describe('#166 父票停在 qa-testing 时 QA 派发不被对账 superseded', () => {
  it('父+子全部 done、父停在 qa-testing → 对账后 QA dispatch 仍 pending（不 superseded）并被 worker 派出、绑定 QA 轮次', { timeout: 60_000 }, async () => {
    const { parent, children } = await family(1)
    await passQa(children[0]!.id)
    const advanced = await ticketOf(parent.id)
    expect(advanced.status).toBe('qa-testing')
    const qaItems = async () => (await obligations()).filter((o) => o.ticketId === parent.id && o.nodeId === 'qa-testing')
    // 自动推进到 qa-testing 时由 moveTicket 建了派发项；此前 worker 下一轮对账会把它关成 superseded（父票卡死的直接原因）。
    expect((await qaItems()).some((o) => o.kind === 'dispatch' && o.state === 'pending')).toBe(true)
    await service.syncWorkObligations({ now: Date.now() })
    await service.syncWorkObligations({ now: Date.now() + 1000 })
    expect((await qaItems()).filter((o) => o.kind === 'dispatch' && (o.state === 'pending' || o.state === 'leased'))).toHaveLength(1)
    expect((await qaItems()).filter((o) => o.closedReason === 'superseded')).toHaveLength(0)
    expect((await qaItems()).filter((o) => o.kind === 'decision')).toHaveLength(0)
    // 父票已在目标节点：不迁移、也不重复集成。
    expect((await service.advanceParentIfReady(parent.id)).reason).toBe('already_at_target')
    expect((await service.settleParentDelivery()).advanced).toBe(0)
    // worker 一轮：领取 dispatch → 真正启动 QA 子代理并绑定轮次（不再是 attempts=0 被静默关闭）。
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => ({
        get: (id) => (id === 'main' ? { id, status: 'idle' as const, steer() {}, followup() {} } : undefined),
      }),
      getSessionController: () => ({ resolveAgent: async () => ({ agent: { id: 'main', status: 'idle' as const, steer() {}, followup() {} } }) }),
      getSubagents: () => ({
        async startActivation(spec) {
          return { childId: 'qa-child-166', name: spec.name ?? 'x', dispose: async () => undefined }
        },
      }),
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
    await worker.runOnce(2)
    worker.dispose()
    const after = await ticketOf(parent.id)
    expect(after.status).toBe('qa-testing')
    expect(after.nodeSessions?.['qa-testing']).toMatchObject({ sessionId: 'qa-child-166', state: 'running' })
    // 派发项由 worker 领取并结算为 done（不是 superseded）；不产生 decision。
    const dispatched = (await qaItems()).filter((o) => o.kind === 'dispatch')
    expect(dispatched.some((o) => o.closedReason === 'superseded')).toBe(false)
    expect(dispatched.some((o) => o.state === 'done')).toBe(true)
    expect((await qaItems()).filter((o) => o.kind === 'decision')).toHaveLength(0)
  })

  it('父票停在 qa-testing 但集成冲突 → 仍关闭 QA 派发并给 main 一条可执行 decision（不静默卡死）', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1, { withCode: false })
    await passQa(children[0]!.id)
    expect((await ticketOf(parent.id)).status).toBe('qa-testing')
    await store.update((state) => {
      const p = state.tickets.find((t) => t.id === parent.id)!
      p.integration = { status: 'conflict', merged: [], skipped: [], conflict: { ticketId: children[0]!.id, number: children[0]!.number, branch: 'alflow/t-x', files: ['a.ts'], at: 5 }, updatedAt: 5 }
    })
    await service.syncWorkObligations({ now: Date.now() })
    const items = (await obligations()).filter((o) => o.ticketId === parent.id && o.nodeId === 'qa-testing')
    expect(items.filter((o) => o.kind === 'dispatch' && (o.state === 'pending' || o.state === 'leased'))).toHaveLength(0)
    const decisions = items.filter((o) => o.kind === 'decision')
    expect(decisions).toHaveLength(1)
    expect(decisions[0]!.reason).toContain('集成冲突')
  })

  it('父票在交付节点（待用户验收）→ 对账不派子代理、不生成 dispatch，也不推进', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1, { withCode: false })
    await markDone(children[0]!.id)
    await service.moveTicket({ ticketId: parent.id, to: 'user-acceptance', actor: 'main', mainOverrideReason: '测试：直接进入验收' })
    await service.syncWorkObligations({ now: Date.now() })
    const active = (await obligations()).filter((o) =>
      o.ticketId === parent.id
      && o.nodeId === 'user-acceptance'
      && (o.kind === 'dispatch' || o.kind === 'recover' || o.kind === 'held')
      && (o.state === 'pending' || o.state === 'leased'))
    expect(active).toHaveLength(0)
    expect((await ticketOf(parent.id)).nodeSessions?.['user-acceptance']).toBeUndefined()
    expect((await service.advanceParentIfReady(parent.id)).reason).toBe('parent_in_delivery')
    expect((await service.settleParentDelivery()).advanced).toBe(0)
    expect((await ticketOf(parent.id)).status).toBe('user-acceptance')
  })

  it('子任务未全部终态 → 不推进父票（#166 的条件不提前生效）', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(2, { withCode: false })
    await markDone(children[0]!.id)
    await service.syncWorkObligations({ now: Date.now() })
    expect((await service.advanceParentIfReady(parent.id)).reason).toBe('children_not_finished')
    expect((await service.settleParentDelivery()).advanced).toBe(0)
    await service.syncWorkObligations({ now: Date.now() + 1000 })
    expect((await ticketOf(parent.id)).status).toBe('req-review')
  })

  it('没有质量验收 / 用户验收 / 合并目标的流程 → 对账仍关闭当前节点派发并推 no-target decision', { timeout: 30_000 }, async () => {
    const project = await service.createProject({ name: 'S-166', defaultWorkflowId: simpleFlow.templateId })
    const parent = await service.createTicket({ creatorSessionId: 'main', projectId: project.id, title: '父' })
    const child = await service.createTicket({ creatorSessionId: 'main', projectId: project.id, parentId: parent.id, title: '子' })
    await service.moveTicket({ ticketId: child.id, to: 'executing', actor: 'main' })
    await service.moveTicket({ ticketId: child.id, to: 'finished', actor: 'main' })
    await service.moveTicket({ ticketId: child.id, to: 'done', actor: 'main' })
    await service.syncWorkObligations({ now: Date.now() })
    const decisions = (await obligations()).filter((o) => o.ticketId === parent.id && o.kind === 'decision' && o.reason.includes('请手工流转'))
    expect(decisions).toHaveLength(1)
    expect((await obligations()).filter((o) =>
      o.ticketId === parent.id && o.nodeId === 'todo' && o.kind === 'dispatch' && (o.state === 'pending' || o.state === 'leased'))).toHaveLength(0)
    expect((await ticketOf(parent.id)).status).toBe('todo')
  })

  it('存量卡死父票（qa-testing 的 dispatch 已被旧版本 superseded）→ 下一轮对账重建可派发工作项', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1, { withCode: false })
    await passQa(children[0]!.id)
    expect((await ticketOf(parent.id)).status).toBe('qa-testing')
    // 模拟旧版本造成的存量：#42 形态——进入 qa-testing 时的 dispatch 项被对账关闭为 superseded、attempts=0。
    await store.update((state) => {
      for (const item of state.obligations ?? []) {
        if (item.ticketId !== parent.id || item.nodeId !== 'qa-testing' || item.kind !== 'dispatch') continue
        item.state = 'done'
        item.completedAt = 1000
        item.updatedAt = 1000
        item.closedReason = 'superseded'
        delete item.leasedBy
        delete item.leaseUntil
      }
    })
    expect((await obligations()).filter((o) =>
      o.ticketId === parent.id && o.nodeId === 'qa-testing' && o.kind === 'dispatch' && (o.state === 'pending' || o.state === 'leased'))).toHaveLength(0)
    await service.syncWorkObligations({ now: Date.now() })
    const rebuilt = (await obligations()).filter((o) =>
      o.ticketId === parent.id && o.nodeId === 'qa-testing' && o.kind === 'dispatch' && (o.state === 'pending' || o.state === 'leased'))
    expect(rebuilt).toHaveLength(1)
    expect(rebuilt[0]!.closedReason).toBeUndefined()
    expect((await ticketOf(parent.id)).status).toBe('qa-testing')
  })
})

// #169：自定义流程在首个 QA 之后还有非交付节点（QA1 → QA2 → user-acceptance）时，父票停在 QA2 仍要能派发。
describe('#169 自定义流程首个 QA 之后的非交付节点不再被静默抑制', () => {
  /** 建一个双 QA 流程的父 + 子，子 done 后让父票自动推进到第一个 QA。 */
  async function twoQaFamily() {
    const project = await service.createProject({ name: 'P-169', repoPath: repo, baseBranch: 'main', defaultWorkflowId: twoQaFlow.templateId })
    const parent = await service.createTicket({ creatorSessionId: 'main', projectId: project.id, title: '父任务' })
    const child = await service.createTicket({ creatorSessionId: 'main', projectId: project.id, parentId: parent.id, title: '子任务' })
    await markDone(child.id)
    await service.advanceParentIfReady(parent.id)
    return { parent: await ticketOf(parent.id), child: await ticketOf(child.id) }
  }

  it('父+子全 done、父停在 QA2 → 对账不 superseded、无 decision，worker 真正派发 QA2', { timeout: 60_000 }, async () => {
    const { parent } = await twoQaFamily()
    expect(parent.status).toBe('qa-testing')
    await service.moveTicket({
      ticketId: parent.id, to: 'qa-testing-2', actor: 'main', verdict: 'pass',
      mainOverrideReason: '测试：父票直接进入二次质量验收',
    })
    expect((await ticketOf(parent.id)).status).toBe('qa-testing-2')
    const qa2Items = async () => (await obligations()).filter((o) => o.ticketId === parent.id && o.nodeId === 'qa-testing-2')
    // 修复前：pickParentAdvanceTarget 仍返回第一个 QA（qa-testing ≠ qa-testing-2）→ 对账关闭 QA2 派发且不推 decision。
    await service.syncWorkObligations({ now: Date.now() })
    await service.syncWorkObligations({ now: Date.now() + 1000 })
    expect((await qa2Items()).filter((o) => o.kind === 'dispatch' && (o.state === 'pending' || o.state === 'leased'))).toHaveLength(1)
    expect((await qa2Items()).filter((o) => o.closedReason === 'superseded')).toHaveLength(0)
    expect((await qa2Items()).filter((o) => o.kind === 'decision')).toHaveLength(0)
    // 修复前：advanceParentIfReady / settleParentDelivery 会把父票从 QA2 拉回第一个 QA（target），刚建的 QA2 派发项又变 node_not_current。
    expect((await service.advanceParentIfReady(parent.id)).reason).toBe('already_at_target')
    expect((await service.settleParentDelivery()).advanced).toBe(0)
    expect((await ticketOf(parent.id)).status).toBe('qa-testing-2')
    // worker 一轮：仍停在 QA2 并真实启动二轮 QA 子代理（不能被 settleParentDelivery 拉回第一个 QA）。
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => ({
        get: (id) => (id === 'main' ? { id, status: 'idle' as const, steer() {}, followup() {} } : undefined),
      }),
      getSessionController: () => ({ resolveAgent: async () => ({ agent: { id: 'main', status: 'idle' as const, steer() {}, followup() {} } }) }),
      getSubagents: () => ({
        async startActivation(spec) {
          return { childId: 'qa-child-169', name: spec.name ?? 'x', dispose: async () => undefined }
        },
      }),
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
    await worker.runOnce(2)
    worker.dispose()
    const after = await ticketOf(parent.id)
    expect(after.status).toBe('qa-testing-2')
    expect(after.nodeSessions?.['qa-testing-2']).toMatchObject({ sessionId: 'qa-child-169', state: 'running' })
    const dispatched = (await qa2Items()).filter((o) => o.kind === 'dispatch')
    expect(dispatched.some((o) => o.closedReason === 'superseded')).toBe(false)
    expect(dispatched.some((o) => o.state === 'done')).toBe(true)
    expect((await qa2Items()).filter((o) => o.kind === 'decision')).toHaveLength(0)
  })

  it('父停在 QA1 之前的前置节点 → 对账仍抑制当前节点派发（防过度放宽）', { timeout: 30_000 }, async () => {
    const { parent } = await twoQaFamily()
    expect(parent.status).toBe('qa-testing')
    // 模拟父票还停在自动推进目标之前（产物会被自动推进取代）。
    await store.update((state) => {
      state.tickets.find((t) => t.id === parent.id)!.status = 'req-review'
    })
    await service.syncWorkObligations({ now: Date.now() })
    const active = (await obligations()).filter((o) =>
      o.ticketId === parent.id && o.nodeId === 'req-review' && o.kind === 'dispatch' && (o.state === 'pending' || o.state === 'leased'))
    expect(active).toHaveLength(0)
    expect((await ticketOf(parent.id)).status).toBe('req-review')
  })

  it('syncWorkObligations 的 429 预检：父票 qa-testing（目标=当前）不被抑制，conflict / deferred 仍抑制', { timeout: 30_000 }, async () => {
    const stale429 = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'llm/retry', data: { retry: 1, failure: { message: '429 Too Many Requests', code: 'RATE_LIMIT', status: 429 } } },
    ]
    // ① 父票停在 qa-testing（目标=当前）：预检应结算陈旧 running 的 429 轮次，而不是跳过。
    const { parent, children } = await family(1, { withCode: false })
    await markDone(children[0]!.id)
    await service.advanceParentIfReady(parent.id)
    expect((await ticketOf(parent.id)).status).toBe('qa-testing')
    await service.dispatch({ ticketId: parent.id, nodeId: 'qa-testing', orchestratorSessionId: 'main' })
    await service.bindNodeChild(parent.id, 'qa-testing', 'qa-child-169-stale')
    const settleAt = Date.now() + STALE_RUNNING_EXPIRE_MS + 1000
    const reads: string[] = []
    await service.syncWorkObligations({
      now: settleAt,
      isRunning: () => false,
      readSession: async (sessionId) => {
        reads.push(sessionId)
        return { events: stale429 }
      },
    })
    expect(reads).toEqual(['qa-child-169-stale'])
    let t = await ticketOf(parent.id)
    expect(t.rateLimit).toMatchObject({ nodeId: 'qa-testing', strikes: 1 })
    expect(t.nodeSessions?.['qa-testing']).toMatchObject({ state: 'settled', resultStatus: 'failed' })
    const recover = (await obligations()).find((o) => o.ticketId === parent.id && o.nodeId === 'qa-testing' && o.kind === 'recover')
    expect(recover).toBeDefined()
    expect(recover!.rateLimit).toMatchObject({ strike: 1 })
    // ② 集成 conflict / deferred：仍按原口径抑制（不结算陈旧轮次）。
    for (const status of ['conflict', 'deferred'] as const) {
      const current = await family(1, { withCode: false })
      await markDone(current.children[0]!.id)
      await service.advanceParentIfReady(current.parent.id)
      expect((await ticketOf(current.parent.id)).status).toBe('qa-testing')
      await service.dispatch({ ticketId: current.parent.id, nodeId: 'qa-testing', orchestratorSessionId: 'main' })
      await service.bindNodeChild(current.parent.id, 'qa-testing', `qa-child-169-${status}`)
      await store.update((state) => {
        const p = state.tickets.find((x) => x.id === current.parent.id)!
        p.integration = status === 'conflict'
          ? { status: 'conflict', merged: [], skipped: [], conflict: { ticketId: current.children[0]!.id, number: current.children[0]!.number, branch: 'alflow/t-169', files: ['a.ts'], at: 5 }, updatedAt: 5 }
          : { status: 'deferred', deferredReason: '测试：父任务 worktree 有未提交改动', merged: [], skipped: [], updatedAt: 5 }
      })
      let skipReads = 0
      await service.syncWorkObligations({
        now: Date.now() + STALE_RUNNING_EXPIRE_MS + 1000,
        isRunning: () => false,
        readSession: async () => {
          skipReads++
          return { events: stale429 }
        },
      })
      expect(skipReads).toBe(0)
      t = await ticketOf(current.parent.id)
      expect(t.rateLimit).toBeUndefined()
      expect(t.nodeSessions?.['qa-testing']?.state).toBe('running')
    }
  })
})

// ───────────── 代码审查整改（第 3 轮）：M1 / M2 / M3 / L2 / L4 / L5 / L6 ─────────────

describe('M1 / N3 本机没有仓库 / worktree（同步的第二台设备）', () => {
  it('主仓库目录不在（worktree 目录还在）→ deferred；worktree 目录也不在 → 自动推进同样 deferred、不报 integrated、不记「分支不存在」、decision 只一条、worker 不推进（两种目录状态共用一个 family）', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1)
    await markDone(children[0]!.id)
    const parentWt = (await ticketOf(parent.id)).worktree!.path
    // ① 只有主仓库目录不在：worktree 的 gitdir 指向的仓库没了。git 的报错文字随版本不同
    //   （旧版 / macOS：not a git repository；新版 / Linux：gitfile does not point to a valid repository）——
    //   原因取 stderr 首行，可读即可，不绑定某一种措辞。
    await rm(repo, { recursive: true, force: true })
    const onlyRepoGone = await service.integrateChildren(parent.id)
    expect(onlyRepoGone.status).toBe('deferred')
    expect(onlyRepoGone.ticket.integration?.deferredReason).toContain('仓库 / worktree 不在本机')
    expect(onlyRepoGone.ticket.integration?.deferredReason).toContain('主仓库')
    expect(onlyRepoGone.ticket.integration?.deferredReason).toMatch(/not a git repository|gitfile does not point to a valid repository/)
    expect(onlyRepoGone.ticket.integration?.merged).toEqual([])
    expect(onlyRepoGone.ticket.integration?.skipped).toEqual([])
    // ② worktree 目录也不在 → 宿主 spawn git 失败；自动推进 deferred、不推进；decision 工作项只生成一条。
    await rm(parentWt, { recursive: true, force: true })
    const result = await service.advanceParentIfReady(parent.id)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('integration_deferred')
    expect(result.ticket.integration?.status).toBe('deferred')
    expect(result.ticket.integration?.deferredReason).toContain('仓库 / worktree 不在本机')
    expect(result.ticket.integration?.deferredReason).toContain('主仓库')
    expect(result.ticket.integration?.merged).toEqual([])
    expect(result.ticket.integration?.skipped).toEqual([])
    expect((await ticketOf(parent.id)).status).toBe('req-review')
    expect((await activitiesOf(parent.id)).some((a) => a.type === 'merge')).toBe(false)
    // decision 工作项带原因，重复评估只生成一条。
    const decisions = (await obligations()).filter((o) => o.ticketId === parent.id && o.kind === 'decision')
    expect(decisions).toHaveLength(1)
    expect(decisions[0]!.reason).toContain('不在本机')
    await service.advanceParentIfReady(parent.id)
    expect((await obligations()).filter((o) => o.ticketId === parent.id && o.kind === 'decision')).toHaveLength(1)
    // worker 在这台设备上也不会把它当成已集成推进。
    expect((await service.settleParentDelivery()).advanced).toBe(0)
    expect((await ticketOf(parent.id)).status).toBe('req-review')
  })

  it('N3：留置的冲突 + worktree 目录还在但主仓库目录不在（目录在、git 不可用）→ 保持 conflict、登记字段完整、不写盘；目录也不在同样保持', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1)
    await markDone(children[0]!.id)
    const conflict = { ticketId: children[0]!.id, number: children[0]!.number, branch: 'alflow/t-x', files: ['a.ts'], at: 1, repositoryId: 'primary' }
    await store.update((state) => {
      const p = state.tickets.find((t) => t.id === parent.id)!
      p.integration = { status: 'conflict', merged: [], skipped: [], conflict, updatedAt: 1 }
    })
    const parentWt = (await ticketOf(parent.id)).worktree!.path
    await rm(repo, { recursive: true, force: true })
    await access(parentWt)
    // 之前这里用目录是否存在做守卫：目录在就落到脏检查，冲突登记被改写成 deferred。
    const kept = await service.integrateChildren(parent.id)
    expect(kept.status).toBe('conflict')
    expect(kept.ticket.integration).toMatchObject({ status: 'conflict', updatedAt: 1, conflict })
    expect(kept.ticket.integration?.deferredReason).toBeUndefined()
    await rm(parentWt, { recursive: true, force: true })
    const keptToo = await service.integrateChildren(parent.id)
    expect(keptToo.status).toBe('conflict')
    expect(keptToo.ticket.integration).toMatchObject({ status: 'conflict', updatedAt: 1, conflict: { number: children[0]!.number, files: ['a.ts'] } })
  })

  it('migrateSubtaskDelivery 按 executionDeviceId 过滤：父任务在别的设备上执行时本机只转换子任务、不替它集成 / 推进；执行设备由 worker 补上', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(2)
    await service.moveTicket({ ticketId: children[0]!.id, to: 'merge', actor: 'main', mainOverrideReason: '存量（测试）' })
    await service.moveTicket({ ticketId: children[1]!.id, to: 'user-acceptance', actor: 'main', mainOverrideReason: '存量（测试）' })
    await store.update((state) => {
      state.tickets.find((t) => t.id === parent.id)!.executionDeviceId = 'device-B'
    })
    const remote = await service.migrateSubtaskDelivery({ localDeviceId: 'device-A' })
    expect(remote.converted).toBe(2)
    expect(remote.parentsEvaluated).toBe(0)
    expect((await ticketOf(parent.id)).status).toBe('req-review')
    expect((await ticketOf(parent.id)).integration).toBeUndefined()
    expect((await service.settleParentDelivery({ localDeviceId: 'device-A' })).advanced).toBe(0)
    expect((await service.settleParentDelivery({ localDeviceId: 'device-B' })).advanced).toBe(1)
    expect((await ticketOf(parent.id)).status).toBe('qa-testing')
    // 不传设备 id（拿不到本机身份）时保持原行为：照常评估。
    const other = await family(1)
    await service.moveTicket({ ticketId: other.children[0]!.id, to: 'merge', actor: 'main', mainOverrideReason: '存量（测试）' })
    expect((await service.migrateSubtaskDelivery()).parentsEvaluated).toBe(1)
    expect((await ticketOf(other.parent.id)).status).toBe('qa-testing')
  })
})

describe('M2 关联仓冲突收尾（本项目即双仓布局）', () => {
  async function addSubRepo(name = 'sub-repo'): Promise<string> {
    const sub = join(tmp, name)
    await mkdir(sub, { recursive: true })
    await git(sub, ['init', '-q', '-b', 'main'])
    await git(sub, ['config', 'user.email', 'dev@test.local'])
    await git(sub, ['config', 'user.name', 'Dev'])
    await writeFile(join(sub, 'sub.txt'), 'base\n')
    await git(sub, ['add', '.'])
    await git(sub, ['commit', '-q', '-m', 'init sub'])
    await store.update((state) => {
      state.projects.find((p) => p.id === projectId)!.repositories = [
        { id: 'sub', name, relativePath: name, repoPath: sub, baseBranch: 'main' },
      ]
    })
    return sub
  }

  it('冲突登记 repositoryId；按登记仓库收尾（显式传错仓库 → integration_conclude_repo_mismatch）；收尾后继续集成并推进；merge_check 标出冲突仓库', { timeout: 30_000 }, async () => {
    const sub = await addSubRepo()
    const { parent, children } = await family(2)
    // 关联仓里两个子任务改同一行 → 并入第二个时冲突；主仓库各自新增文件不冲突。
    for (const [index, child] of children.entries()) {
      const path = child.repositoryWorktrees!.sub!.path
      await writeFile(join(path, 'sub.txt'), `sub by child ${index + 1}\n`)
      await git(path, ['add', '.'])
      await git(path, ['commit', '-q', '-m', `sub by child ${index + 1}`])
    }
    await markDone(children[0]!.id)
    await markDone(children[1]!.id)
    const result = await service.advanceParentIfReady(parent.id)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('integration_conflict')
    const conflicted = await ticketOf(parent.id)
    expect(conflicted.integration?.status).toBe('conflict')
    expect(conflicted.integration?.conflict).toMatchObject({ number: children[1]!.number, files: ['sub.txt'], repositoryId: 'sub' })
    // 主仓库两个子分支都已并入（merged[] 每个子任务 × 仓库一条，带 repositoryId）；关联仓只并入了第一个。
    expect(conflicted.integration?.merged.filter((m) => m.repositoryId === 'primary').map((m) => m.number)).toEqual(children.map((c) => c.number))
    expect(conflicted.integration?.merged.filter((m) => m.repositoryId === 'sub').map((m) => m.number)).toEqual([children[0]!.number])
    // 冲突 merge 留置在关联仓 worktree；主仓库 worktree 没有进行中的 merge。
    const subWt = conflicted.repositoryWorktrees!.sub!.path
    expect(await mergeHeadOf(subWt)).toBe(await git(sub, ['rev-parse', `refs/heads/${children[1]!.repositoryWorktrees!.sub!.branch}`]))
    expect(await mergeHeadOf(conflicted.worktree!.path)).toBeUndefined()
    expect((await activitiesOf(parent.id)).some((a) => a.type === 'error' && a.text.startsWith('集成冲突') && a.text.includes('仓库 sub-repo') && a.text.includes('repositoryId=sub'))).toBe(true)
    expect((await obligations()).some((o) => o.ticketId === parent.id && o.kind === 'decision' && o.reason?.includes('仓库') && o.reason?.includes('repositoryId=sub'))).toBe(true)
    // merge_check：reasons 与 children[] 都标出冲突所在仓库。
    const check = await service.mergeCheck(parent.id)
    expect(check.reasons.join()).toContain('集成冲突未解决')
    expect(check.reasons.join()).toContain('仓库 sub-repo')
    expect(check.children!.find((c) => c.number === children[1]!.number)?.conflictRepositoryId).toBe('sub')
    expect(check.children!.find((c) => c.number === children[0]!.number)?.conflictRepositoryId).toBeUndefined()
    // 显式传主仓库 → 与登记不符，拒绝。
    await expect(service.commitWorktree(parent.id, { message: 'x', concludeMerge: true, repositoryId: 'primary' }))
      .rejects.toMatchObject({ code: 'integration_conclude_repo_mismatch' })
    // 在关联仓 worktree 解决后收尾（不传 repositoryId，按登记定位）。
    await writeFile(join(subWt, 'sub.txt'), 'resolved\n')
    const concluded = await service.commitWorktree(parent.id, { message: 'merge: 解决关联仓冲突', concludeMerge: true })
    expect(concluded.repositoryId).toBe('sub')
    expect(concluded.commit).toMatch(/^[0-9a-f]{40}$/)
    const after = await ticketOf(parent.id)
    expect(after.status).toBe('qa-testing')
    expect(after.integration?.status).toBe('integrated')
    expect(after.integration?.conflict).toBeUndefined()
    expect(new Set(after.integration!.merged.filter((m) => m.repositoryId === 'sub').map((m) => m.number))).toEqual(new Set(children.map((c) => c.number)))
    const subHead = await git(subWt, ['rev-parse', 'HEAD'])
    for (const child of children) {
      await git(sub, ['merge-base', '--is-ancestor', `refs/heads/${child.repositoryWorktrees!.sub!.branch}`, subHead])
    }
    expect(await mergeHeadOf(subWt)).toBeUndefined()
    expect((await activitiesOf(parent.id)).some((a) => a.type === 'merge' && a.text.startsWith('集成冲突收尾') && a.text.includes('仓库 sub-repo'))).toBe(true)
  })

  it('N4：主仓库已并入、关联仓读不到分支而 deferred → 本轮并入的登记随 deferred 写盘；再跑不写盘；路径恢复后继续集成，不改记成「已在父分支」', { timeout: 30_000 }, async () => {
    const sub = await addSubRepo()
    const { parent, children } = await family(2)
    // 两个子任务在关联仓各新增一个文件（互不冲突），主仓库各自新增文件。
    for (const [index, child] of children.entries()) {
      const path = child.repositoryWorktrees!.sub!.path
      await writeFile(join(path, `sub-${index + 1}.txt`), `sub by child ${index + 1}\n`)
      await git(path, ['add', '.'])
      await git(path, ['commit', '-q', '-m', `sub by child ${index + 1}`])
    }
    await markDone(children[0]!.id)
    await markDone(children[1]!.id)
    // 关联仓主仓库路径指向不存在的目录：worktree（gitdir 在真实仓库里）仍可用、前置脏检查通过，但逐子分支 rev-parse 读不到 → deferred。
    await store.update((state) => {
      state.projects.find((p) => p.id === projectId)!.repositories![0]!.repoPath = join(tmp, 'gone')
    })
    const deferred = await service.integrateChildren(parent.id)
    expect(deferred.status).toBe('deferred')
    expect(deferred.ticket.integration?.deferredReason).toContain('仓库 sub-repo')
    expect(deferred.ticket.integration?.merged.map((m) => `${m.number}@${m.repositoryId}`)).toEqual(children.map((c) => `${c.number}@primary`))
    expect(deferred.ticket.integration?.skipped).toEqual([])
    // 同样的 deferred 不写盘。
    const again = await service.integrateChildren(parent.id)
    expect(again.status).toBe('deferred')
    expect(again.ticket.integration?.updatedAt).toBe(deferred.ticket.integration?.updatedAt)
    // 路径恢复 → 主仓库的两个子任务已登记（不进 skipped、at 不变），关联仓继续并入。
    await store.update((state) => {
      state.projects.find((p) => p.id === projectId)!.repositories![0]!.repoPath = sub
    })
    const done = await service.integrateChildren(parent.id)
    expect(done.status).toBe('integrated')
    expect(done.ticket.integration?.skipped).toEqual([])
    expect(done.ticket.integration?.merged.map((m) => `${m.number}@${m.repositoryId}`)).toEqual([
      ...children.map((c) => `${c.number}@primary`),
      ...children.map((c) => `${c.number}@sub`),
    ])
    expect(done.ticket.integration!.merged.filter((m) => m.repositoryId === 'primary').map((m) => m.at)).toEqual(deferred.ticket.integration!.merged.map((m) => m.at))
  })
})

describe('M3 兜底路径：集成预览部署失败后的退避', () => {
  async function fallbackProjectWithFailingBuild() {
    const project = await service.createProject({ name: 'Q', repoPath: repo, baseBranch: 'main', defaultWorkflowId: noQaFlow.templateId })
    await service.setProjectWorkflows({ projectId: project.id, workflowIds: [noQaFlow.templateId] })
    projectId = project.id
    // #42 A2：无服务 / 库 / 设备 / 线上的有效模板视为「声明无验收预览」，不再尝试部署；
    // 本组用例要验证「集成预览构建失败 → 退避重试」，所以模板必须真有服务。
    await service.setProjectEnvTemplate(project.id, {
      portPool: { from: 8700, count: 2 },
      services: [{ name: 'web', start: 'serve --port ${PORT}', health: 'http://127.0.0.1:${PORT}/health' }],
    })
    await store.update((state) => {
      state.projects.find((p) => p.id === project.id)!.delivery = { build: { command: 'exit 1' } } as never
    })
    const family_ = await family(1)
    await markDone(family_.children[0]!.id)
    return family_
  }

  it('preview failed → previewRetryAt（5 分钟后）+ waiting_env + 提醒；到期前直接调用 / worker 都不重建预览；预览就绪（人工 alflow_deploy_preview）则不受退避限制', { timeout: 30_000 }, async () => {
    const { parent } = await fallbackProjectWithFailingBuild()
    const first = await service.advanceParentIfReady(parent.id)
    expect(first.reason).toBe('preview_failed')
    const after = await ticketOf(parent.id)
    expect(after.status).toBe('req-review')
    expect(after.integration?.status).toBe('integrated')
    expect(after.previewRuns).toHaveLength(1)
    expect(after.previewRuns![0]!.status).toBe('failed')
    const retryAt = after.integration!.previewRetryAt!
    expect(retryAt).toBeGreaterThan(Date.now() + 4 * 60_000)
    expect(retryAt).toBeLessThanOrEqual(Date.now() + 5 * 60_000 + 5_000)
    expect(after.waitReason).toBe('waiting_env')
    const { state } = await service.read()
    expect((state.inbox ?? []).some((e) => e.ticketId === parent.id && e.type === 'user_action_required' && e.detail.includes('集成预览部署失败'))).toBe(true)
    // 到期前：直接调用 → preview_backoff；worker（即使 waiting_env 被环境巡检清掉）→ 不重建预览。
    expect((await service.advanceParentIfReady(parent.id)).reason).toBe('preview_backoff')
    await service.setWaitReason(parent.id, null, '清除等待标记', 'host')
    expect((await service.settleParentDelivery()).advanced).toBe(0)
    expect((await ticketOf(parent.id)).previewRuns).toHaveLength(1)
    expect((await ticketOf(parent.id)).status).toBe('req-review')
    // 预览就绪（人工 alflow_deploy_preview 成功 / env_ready）：不受退避限制，直接推进，并清掉退避时间。
    const head = await git((await ticketOf(parent.id)).worktree!.path, ['rev-parse', 'HEAD'])
    await store.update((state) => {
      const p = state.tickets.find((t) => t.id === parent.id)!
      p.env = { status: 'active', requestedAt: 1, acquiredAt: 1, preview: { runId: 'run-manual', branch: p.worktree!.branch, commit: head, startedAt: 1 } }
    })
    expect((await service.settleParentDelivery()).advanced).toBe(1)
    const moved = await ticketOf(parent.id)
    expect(moved.status).toBe('user-acceptance')
    expect(moved.integration?.previewRetryAt).toBeUndefined()
    expect(moved.previewRuns).toHaveLength(1)
  })

  it('退避到期后 worker 重试；再次失败则重新记退避时间，父任务仍不动', { timeout: 30_000 }, async () => {
    const { parent } = await fallbackProjectWithFailingBuild()
    expect((await service.advanceParentIfReady(parent.id)).reason).toBe('preview_failed')
    await service.setWaitReason(parent.id, null, '清除等待标记', 'host')
    await store.update((state) => {
      state.tickets.find((t) => t.id === parent.id)!.integration!.previewRetryAt = Date.now() - 1_000
    })
    const settled = await service.settleParentDelivery()
    expect(settled.advanced).toBe(0)
    const retried = await ticketOf(parent.id)
    expect(retried.previewRuns).toHaveLength(2)
    expect(retried.previewRuns!.at(-1)!.status).toBe('failed')
    expect(retried.integration!.previewRetryAt!).toBeGreaterThan(Date.now())
    expect(retried.status).toBe('req-review')
    expect(retried.waitReason).toBe('waiting_env')
  })

  it('N2：环境开通失败（env.status=failed，环境巡检不清 waiting_env）→ 退避到期后 worker 仍重试；main.result_missing 文案写「环境开通失败」而不是「部署失败」', { timeout: 30_000 }, async () => {
    const { parent } = await fallbackProjectWithFailingBuild()
    expect((await service.advanceParentIfReady(parent.id)).reason).toBe('preview_failed')
    // 模拟开通失败留下的状态：租约 failed、waiting_env 仍在（巡检对 failed 不清标记，避免 5 秒一次的失败重试死循环）。
    await store.update((state) => {
      const p = state.tickets.find((t) => t.id === parent.id)!
      p.env = { status: 'failed', requestedAt: 1, error: '端口被占用' }
      p.integration!.previewRetryAt = Date.now() - 1_000
    })
    expect((await ticketOf(parent.id)).waitReason).toBe('waiting_env')
    // 第一次（构建失败）的 main 队列提醒被读过：重试后同 fact 合并更新为「开通失败」文案，不新增第二条。
    await store.update((state) => {
      for (const event of state.inbox ?? []) if (event.ticketId === parent.id && event.messageType === 'main.result_missing') event.read = true
    })
    const settled = await service.settleParentDelivery()
    expect(settled).toEqual({ evaluated: 1, advanced: 0 })
    const retried = await ticketOf(parent.id)
    expect(retried.previewRuns).toHaveLength(2)
    expect(retried.integration!.previewRetryAt!).toBeGreaterThan(Date.now())
    expect(retried.status).toBe('req-review')
    expect(retried.waitReason).toBe('waiting_env')
    const { state } = await service.read()
    // #130：预览失败提醒归 main 队列（main.result_missing），不再写 user_action_required。
    const reminders = (state.inbox ?? []).filter((e) => e.ticketId === parent.id && e.messageType === 'main.result_missing')
    const reminder = reminders.find((e) => e.detail?.includes('集成预览环境开通失败'))
    expect(reminder?.detail).toContain('集成预览环境开通失败')
    expect(reminder?.detail).toContain('alflow_deploy_preview')
    // 同一条事实合并更新（main 队列 pending，不按 read 隐藏），不新增。
    expect(reminders).toHaveLength(1)
    expect(reminder).toMatchObject({ recipient: 'main', status: 'pending' })
  })
})

describe('L2 集成记录替代「功能测试通过」仅限流程没有质量验收节点（§3.5）', () => {
  const doneChild = (parentId: string): Ticket => ({
    id: 'c1', projectId: 'p', number: 2, title: 'c', description: '', status: 'done', priority: 'none', workflowId: 'w', workflowSteps: flow.steps, workflowEdges: flow.edges, labels: [], parentId,
  }) as unknown as Ticket
  const base = { integration: { status: 'integrated' as const, merged: [], skipped: [], head: 'h1', updatedAt: 1 }, functionalTest: undefined }

  it('有质量验收节点的流程 → 集成记录不能替代；没有 → 可以；父任务已有针对该 commit 的 QA 记录时以记录为准', () => {
    const children = [doneChild('p1')]
    expect(integrationSatisfiesTest({ ticket: { ...base, workflowSteps: flow.steps, workflowEdges: flow.edges }, children, previewCommit: 'h1', head: 'h1' })).toBe(false)
    expect(integrationSatisfiesTest({ ticket: { ...base, workflowSteps: noQaFlow.steps, workflowEdges: noQaFlow.edges }, children, previewCommit: 'h1', head: 'h1' })).toBe(true)
    expect(integrationSatisfiesTest({
      ticket: { ...base, workflowSteps: noQaFlow.steps, workflowEdges: noQaFlow.edges, functionalTest: { runId: 'r', commit: 'h1', verdict: 'fail', summary: 'x', at: 1 } as never },
      children, previewCommit: 'h1', head: 'h1',
    })).toBe(false)
    // head 与预览 / 集成记录不一致、子任务未全部终态 → 都不满足。
    expect(integrationSatisfiesTest({ ticket: { ...base, workflowSteps: noQaFlow.steps, workflowEdges: noQaFlow.edges }, children, previewCommit: 'h0', head: 'h1' })).toBe(false)
    expect(integrationSatisfiesTest({ ticket: { ...base, workflowSteps: noQaFlow.steps, workflowEdges: noQaFlow.edges }, children: [{ ...children[0]!, status: 'dev' } as Ticket], previewCommit: 'h1', head: 'h1' })).toBe(false)
  })

  it('有质量验收节点的流程：父任务凭集成记录、没有 QA 记录 → 进不了待用户验收所在门禁（merge_check 仍要求功能测试通过）', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1)
    await markDone(children[0]!.id)
    await service.integrateChildren(parent.id)
    const head = await git((await ticketOf(parent.id)).worktree!.path, ['rev-parse', 'HEAD'])
    // 父任务人工迁到合并节点，并把预览伪造成当前 HEAD：有 QA 节点的流程里集成记录不能替代 QA。
    await service.moveTicket({ ticketId: parent.id, to: 'merge', actor: 'main', mainOverrideReason: '用户要求直接进入合并节点（测试）' })
    await store.update((state) => {
      const p = state.tickets.find((t) => t.id === parent.id)!
      p.env = { status: 'active', requestedAt: 1, acquiredAt: 1, preview: { runId: 'run-x', branch: p.worktree!.branch, commit: head, startedAt: 1 } }
      p.acceptance = { decision: 'accepted', commit: head, runId: 'run-x', decidedBy: 'main', overrideReason: '用户确认（测试）', decidedAt: 1 }
    })
    const check = await service.mergeCheck(parent.id)
    expect(check.reasons.join()).toContain('当前验收预览没有对应的功能测试通过记录')
    expect(integrationNeedsRun(await ticketOf(parent.id), [await ticketOf(children[0]!.id)])).toBe(false)
  })
})

describe('L4 / L5 / L6 收尾守卫、已在目标节点仍集成、不双计', () => {
  it('L4：收尾时 add -A 卷进未忽略的嵌套 Git 仓库 → nested_repo_gitlink 并移出暂存区；移走后可收尾', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(2)
    for (const [index, child] of children.entries()) {
      const path = child.worktree!.path
      await writeFile(join(path, 'README.md'), `changed by child ${index + 1}\n`)
      await git(path, ['add', '.'])
      await git(path, ['commit', '-q', '-m', `readme by child ${index + 1}`])
    }
    await markDone(children[0]!.id)
    await markDone(children[1]!.id)
    expect((await service.advanceParentIfReady(parent.id)).reason).toBe('integration_conflict')
    const parentWt = (await ticketOf(parent.id)).worktree!.path
    await writeFile(join(parentWt, 'README.md'), 'resolved\n')
    // 游离的嵌套仓库（不在主仓 info/exclude 里）。
    const nested = join(parentWt, 'vendor', 'lib')
    await mkdir(nested, { recursive: true })
    await git(nested, ['init', '-q'])
    // 宿主机没有全局 git 身份（CI runner）时，这个临时仓库也要能自己 commit。
    await git(nested, ['config', 'user.email', 'dev@test.local'])
    await git(nested, ['config', 'user.name', 'Dev'])
    await writeFile(join(nested, 'a.txt'), 'a\n')
    await git(nested, ['add', '.'])
    await git(nested, ['commit', '-q', '-m', 'nested'])
    await expect(service.commitWorktree(parent.id, { message: 'resolve', concludeMerge: true })).rejects.toMatchObject({ code: 'nested_repo_gitlink' })
    expect(await mergeHeadOf(parentWt)).toBeTruthy()
    expect(await git(parentWt, ['diff', '--cached', '--name-only'])).not.toContain('vendor/lib')
    await rm(join(parentWt, 'vendor'), { recursive: true, force: true })
    const concluded = await service.commitWorktree(parent.id, { message: 'resolve', concludeMerge: true })
    expect(concluded.repositoryId).toBe('primary')
    expect((await ticketOf(parent.id)).integration?.status).toBe('integrated')
  })

  it('L5：父任务已停在质量验收节点、子任务晚完成 → 仍把子分支并入（HEAD 前进、QA 记录按既有规则过期）；再评估幂等、worker 不重复评估', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(2)
    await markDone(children[0]!.id)
    // 第一个子任务完成时宿主已把它并入（recordResult 收口路径）；父任务随后先到了质量验收。
    await service.integrateChildren(parent.id)
    await service.moveTicket({ ticketId: parent.id, to: 'qa-testing', actor: 'main', mainOverrideReason: '测试：父任务先到质量验收' })
    const before = await ticketOf(parent.id)
    const headBefore = await git(before.worktree!.path, ['rev-parse', 'HEAD'])
    expect(before.integration?.merged.map((m) => m.number)).toEqual([children[0]!.number])
    // 第二个子任务晚完成：不迁移，但集成补上。
    await markDone(children[1]!.id)
    const result = await service.advanceParentIfReady(parent.id)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('already_at_target')
    const after = await ticketOf(parent.id)
    expect(after.status).toBe('qa-testing')
    expect(after.integration?.status).toBe('integrated')
    expect(after.integration?.merged.map((m) => m.number)).toEqual(children.map((c) => c.number).sort((a, b) => a - b))
    const headAfter = await git(after.worktree!.path, ['rev-parse', 'HEAD'])
    expect(headAfter).not.toBe(headBefore)
    expect(after.integration?.head).toBe(headAfter)
    for (const child of children) {
      await git(repo, ['merge-base', '--is-ancestor', `refs/heads/${child.worktree!.branch}`, headAfter])
    }
    // 幂等：再评估不改 HEAD；worker 对已集成的父任务不再评估。
    expect((await service.advanceParentIfReady(parent.id)).reason).toBe('already_at_target')
    expect(await git(after.worktree!.path, ['rev-parse', 'HEAD'])).toBe(headAfter)
    expect((await service.settleParentDelivery()).evaluated).toBe(0)
  })

  it('L5：父任务已在质量验收节点、晚完成的子任务由 worker 周期重算补集成（不计数推进）', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1)
    await service.moveTicket({ ticketId: parent.id, to: 'qa-testing', actor: 'main', mainOverrideReason: '测试：父任务先到质量验收' })
    expect((await ticketOf(parent.id)).integration).toBeUndefined()
    await markDone(children[0]!.id)
    const settled = await service.settleParentDelivery()
    expect(settled.advanced).toBe(0)
    const after = await ticketOf(parent.id)
    expect(after.status).toBe('qa-testing')
    expect(after.integration?.status).toBe('integrated')
    expect(after.integration?.merged.map((m) => m.number)).toEqual([children[0]!.number])
    expect((await service.settleParentDelivery()).evaluated).toBe(0)
  })

  it('L6：子分支本就已是父分支祖先 → skipped（已在父分支）只记一条、重复执行不叠加；并入成功后清掉同一子任务的「分支不存在」', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(2)
    await markDone(children[0]!.id)
    await markDone(children[1]!.id)
    const parentWt = (await ticketOf(parent.id)).worktree!.path
    // 子任务 1 的分支直接手工并入父分支（模拟已是祖先）；子任务 2 暂时登记成不存在的分支。
    await git(parentWt, ['merge', '-q', '--no-ff', '--no-edit', children[0]!.worktree!.branch])
    const realBranch = children[1]!.worktree!.branch
    await store.update((state) => {
      state.tickets.find((t) => t.id === children[1]!.id)!.worktree!.branch = 'alflow/t-gone'
    })
    const first = await service.integrateChildren(parent.id)
    expect(first.status).toBe('integrated')
    expect(first.ticket.integration?.skipped).toEqual([
      { ticketId: children[0]!.id, number: children[0]!.number, reason: '已在父分支' },
      { ticketId: children[1]!.id, number: children[1]!.number, reason: '分支不存在：alflow/t-gone' },
    ])
    const second = await service.integrateChildren(parent.id)
    expect(second.ticket.integration?.skipped).toHaveLength(2)
    expect(second.ticket.integration?.skipped.filter((s) => s.reason === '已在父分支')).toHaveLength(1)
    // 子任务 2 的分支回来了 → 真正并入，并把之前的「分支不存在」清掉。
    await store.update((state) => {
      state.tickets.find((t) => t.id === children[1]!.id)!.worktree!.branch = realBranch
    })
    const third = await service.integrateChildren(parent.id)
    expect(third.status).toBe('integrated')
    expect(third.ticket.integration?.skipped.map((s) => s.number)).toEqual([children[0]!.number])
    expect(third.ticket.integration?.merged.map((m) => m.number)).toEqual([children[1]!.number])
    expect(integrationNeedsRun(third.ticket, children)).toBe(false)
  })
})

describe('N1 needsRun 收敛：无分支 / 无仓库不再让 worker 每 5 秒重算写盘', () => {
  it('integrationNeedsRun 只统计带分支的 done 子任务（主仓库或关联仓）', () => {
    const parent = {
      integration: {
        status: 'integrated' as const,
        merged: [{ ticketId: 'c1', number: 2, branch: 'b1', commit: 'a'.repeat(40), at: 1 }],
        skipped: [{ ticketId: 'c2', number: 3, reason: INTEGRATION_SKIP_NO_PARENT_REPO }],
        updatedAt: 1,
      },
    }
    const child = (id: string, status: string, extra: Record<string, unknown>): Ticket => ({
      id, projectId: 'p', number: Number(id.slice(1)), title: id, description: '', status, priority: 'none', workflowId: 'w',
      workflowSteps: flow.steps, workflowEdges: flow.edges, labels: [], parentId: 'p1', ...extra,
    }) as unknown as Ticket
    // 没有分支的 done 子任务：不参与集成 → false；未登记但有分支 → true；只有关联仓有分支也算。
    expect(integrationNeedsRun(parent, [child('c3', 'done', {})])).toBe(false)
    expect(integrationNeedsRun(parent, [child('c3', 'done', { worktree: { path: '/x', branch: 'alflow/t-3', base: 'main' } })])).toBe(true)
    expect(integrationNeedsRun(parent, [child('c3', 'done', { repositoryWorktrees: { sub: { path: '/x', branch: 'alflow/t-3', base: 'main' } } })])).toBe(true)
    // 未完成 / 已登记的不算。
    expect(integrationNeedsRun(parent, [child('c3', 'dev', { worktree: { path: '/x', branch: 'alflow/t-3', base: 'main' } })])).toBe(false)
    expect(integrationNeedsRun(parent, [
      child('c1', 'done', { worktree: { path: '/x', branch: 'b1', base: 'main' } }),
      child('c2', 'done', { worktree: { path: '/x', branch: 'b2', base: 'main' } }),
    ])).toBe(false)
    expect(integrationNeedsRun({ integration: { ...parent.integration, status: 'deferred' } }, [])).toBe(true)
  })

  it('父任务没有 worktree（无代码交付）+ 带分支的 done 子任务 → 记 skipped「父任务无代码交付（无 worktree / 仓库）」并推进；两轮 settle evaluated 0、updatedAt 不变；直接调用 integrateChildren 也不写盘', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(2, { parentCode: false })
    for (const child of children) await markDone(child.id)
    expect((await service.advanceParentIfReady(parent.id)).ok).toBe(true)
    const after = await ticketOf(parent.id)
    expect(after.status).toBe('qa-testing')
    expect(after.integration).toMatchObject({ status: 'integrated', merged: [] })
    expect(after.integration?.skipped).toEqual(children.map((c) => ({ ticketId: c.id, number: c.number, reason: INTEGRATION_SKIP_NO_PARENT_REPO })))
    expect(integrationNeedsRun(after, children)).toBe(false)
    expect(await service.settleParentDelivery()).toEqual({ evaluated: 0, advanced: 0 })
    expect(await service.settleParentDelivery()).toEqual({ evaluated: 0, advanced: 0 })
    expect((await ticketOf(parent.id)).updatedAt).toBe(after.updatedAt)
    expect((await service.integrateChildren(parent.id)).ticket.updatedAt).toBe(after.updatedAt)
    expect((await ticketOf(parent.id)).integration?.updatedAt).toBe(after.integration?.updatedAt)
  })

  it('done 子任务没有分支 → 不登记、needsRun 收敛，父任务已在目标节点时不写盘；排在后面的其它父任务不被 settle 的 limit 挤掉', { timeout: 30_000 }, async () => {
    const { parent: parentA, children: childrenA } = await family(1)
    await markDone(childrenA[0]!.id)
    expect((await service.advanceParentIfReady(parentA.id)).ok).toBe(true)
    // 父任务 A 已停在质量验收；晚完成的子任务 2 没有分支（纯文档 / 无 worktree）。
    const late = await service.createTicket({ creatorSessionId: 'main', projectId, parentId: parentA.id, title: '子任务 2（无分支）' })
    await markDone(late.id)
    const before = await ticketOf(parentA.id)
    expect(before.status).toBe('qa-testing')
    expect(integrationNeedsRun(before, (await service.read()).state.tickets.filter((t) => t.parentId === parentA.id))).toBe(false)
    expect((await service.advanceParentIfReady(parentA.id)).reason).toBe('already_at_target')
    expect((await ticketOf(parentA.id)).updatedAt).toBe(before.updatedAt)
    // 父任务 B 排在 A 后面、需要推进：A 不再占 settle 的 limit=1。
    const { parent: parentB, children: childrenB } = await family(1)
    await markDone(childrenB[0]!.id)
    expect(await service.settleParentDelivery({ limit: 1 })).toEqual({ evaluated: 1, advanced: 1 })
    expect((await ticketOf(parentB.id)).status).toBe('qa-testing')
    expect((await ticketOf(parentA.id)).updatedAt).toBe(before.updatedAt)
    expect((await ticketOf(parentA.id)).integration?.skipped).toEqual([])
    expect(await service.settleParentDelivery({ limit: 1 })).toEqual({ evaluated: 0, advanced: 0 })
  })
})

describe('安全审查整改（第 5 轮）：S1 中文文件名冲突 / S2 hostPolicy 边界 / S3 完整 ref / S4 设备过滤 / S5 收尾信息上限', () => {
  it('S1：中文文件名冲突——conflict.files 登记真实文件名（不是 C 引号八进制转义）；带标记时 conflict_markers_remaining；解决后收尾成功，超长 message 截到 2000 字（S5）', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(2)
    for (const [index, child] of children.entries()) {
      await writeFile(join(child.worktree!.path, '配置说明.txt'), `第 ${index + 1} 版\n`)
      await git(child.worktree!.path, ['add', '.'])
      await git(child.worktree!.path, ['commit', '-q', '-m', `配置 by child ${index + 1}`])
    }
    await markDone(children[0]!.id)
    await markDone(children[1]!.id)
    expect((await service.advanceParentIfReady(parent.id)).reason).toBe('integration_conflict')
    const conflictTicket = await ticketOf(parent.id)
    expect(conflictTicket.integration?.conflict).toMatchObject({ number: children[1]!.number, files: ['配置说明.txt'] })
    const conflicted = join(conflictTicket.worktree!.path, '配置说明.txt')
    expect(await readFile(conflicted, 'utf8')).toContain('<<<<<<<')
    // 修复前：非 -z 的 status 把文件名转义成 "\351\205\215…"，收尾按转义名读不到文件 → .catch(() => '') → 标记检查静默通过 → <<<<<<< 被 add -A 提交进父分支。
    await expect(service.commitWorktree(parent.id, { message: 'resolve', concludeMerge: true })).rejects.toMatchObject({ code: 'conflict_markers_remaining' })
    expect((await ticketOf(parent.id)).integration?.status).toBe('conflict')
    await writeFile(conflicted, '已解决\n')
    const concluded = await service.commitWorktree(parent.id, { message: `解决冲突\n${'说明'.repeat(1500)}`, concludeMerge: true })
    expect(concluded.commit).toMatch(/^[0-9a-f]{40}$/)
    const after = await ticketOf(parent.id)
    expect(after.integration?.status).toBe('integrated')
    expect(await readFile(conflicted, 'utf8')).toBe('已解决\n')
    // S5：收尾信息最多 2000 字（与常规提交一致）。
    const raw = await git(after.worktree!.path, ['log', '-1', '--format=%B'])
    expect(raw.length).toBeLessThanOrEqual(2000)
    expect(raw.startsWith('解决冲突')).toBe(true)
  })

  it('S1：读不到的冲突文件按「仍有标记」失败（fail closed）；越出 worktree 的路径拒绝；已登记删除（git rm）的路径放行并提交删除', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(2)
    for (const [index, child] of children.entries()) {
      await writeFile(join(child.worktree!.path, 'README.md'), `changed by child ${index + 1}\n`)
      await git(child.worktree!.path, ['add', '.'])
      await git(child.worktree!.path, ['commit', '-q', '-m', `readme by child ${index + 1}`])
    }
    await markDone(children[0]!.id)
    await markDone(children[1]!.id)
    expect((await service.advanceParentIfReady(parent.id)).reason).toBe('integration_conflict')
    const setFiles = async (files: string[]) => store.update((state) => {
      state.tickets.find((t) => t.id === parent.id)!.integration!.conflict!.files = files
    })
    // 登记里有读不到、也不是删除的路径 → 拒绝，不能当成没有标记。
    await setFiles(['README.md', '不存在的文件.txt'])
    await expect(service.commitWorktree(parent.id, { message: 'x', concludeMerge: true })).rejects.toMatchObject({
      code: 'conflict_markers_remaining',
      message: expect.stringContaining('不存在的文件.txt'),
    })
    // 越出 worktree 的路径 → normalizeWorktreePaths 拒绝。
    await setFiles(['../outside.txt'])
    await expect(service.commitWorktree(parent.id, { message: 'x', concludeMerge: true })).rejects.toMatchObject({ code: 'path_outside_worktree' })
    // 以删除方式解决（git rm）：status 记为 D、没有内容可查 → 放行，提交里 README.md 被删。
    await setFiles(['README.md'])
    await git((await ticketOf(parent.id)).worktree!.path, ['rm', '-q', 'README.md'])
    const concluded = await service.commitWorktree(parent.id, { message: 'merge: 以删除解决冲突', concludeMerge: true })
    expect(concluded.files).toBeGreaterThanOrEqual(1)
    const after = await ticketOf(parent.id)
    expect(after.integration?.status).toBe('integrated')
    await expect(git(after.worktree!.path, ['cat-file', '-e', 'HEAD:README.md'])).rejects.toThrow()
  })

  it('S2：非 host actor 携带 hostPolicy → host_policy_forbidden，票不动、无活动、不写验收记录；main 普通流转仍被用户验收门禁挡住', { timeout: 30_000 }, async () => {
    const { parent } = await family(0, { withCode: false })
    await store.update((state) => {
      state.tickets.find((t) => t.id === parent.id)!.status = 'user-acceptance'
    })
    const activitiesBefore = (await activitiesOf(parent.id)).length
    const forged = {
      ticketId: parent.id,
      to: 'merge',
      actor: 'main' as const,
      reason: '伪造宿主放行',
      hostPolicy: { kind: 'parent-advance' as const, bypass: ['user_approval_required', 'preview_not_current', 'functional_test_not_passed'] },
    }
    await expect(service.moveTicket(forged)).rejects.toMatchObject({ code: 'host_policy_forbidden', status: 403 })
    const after = await ticketOf(parent.id)
    expect(after.status).toBe('user-acceptance')
    expect(after.acceptance).toBeUndefined()
    expect((await activitiesOf(parent.id)).length).toBe(activitiesBefore)
    // 对照：不带 hostPolicy 的 main 流转照旧被门禁挡住（门禁本身没变）。
    await expect(service.moveTicket({ ticketId: parent.id, to: 'merge', actor: 'main', reason: 'x' })).rejects.toMatchObject({ code: 'user_approval_required' })
    // 对照：host + hostPolicy 不被入口守卫拒绝（放行集合由 hostPolicy.bypass 决定，由既有 AC79 / 自动推进用例覆盖）。
    const hostError = await service.moveTicket({ ...forged, actor: 'host' }).then(() => undefined, (error: { code?: string }) => error)
    expect(hostError?.code).not.toBe('host_policy_forbidden')
  })

  it('S3：子分支名以 - 开头（refs/heads/-n）时按完整 ref 并入，不会被 git 当成选项；合并信息不带 refs/heads/ 前缀', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1)
    const child = children[0]!
    // 审查探针：update-ref 可建 refs/heads/-n；裸名 `git merge --no-ff --no-edit -n` 会被解析成选项。
    await git(repo, ['update-ref', 'refs/heads/-n', `refs/heads/${child.worktree!.branch}`])
    await store.update((state) => {
      state.tickets.find((t) => t.id === child.id)!.worktree!.branch = '-n'
    })
    await markDone(child.id)
    expect((await service.advanceParentIfReady(parent.id)).ok).toBe(true)
    const after = await ticketOf(parent.id)
    expect(after.integration?.merged.map((m) => m.branch)).toEqual(['-n'])
    const head = await git(after.worktree!.path, ['rev-parse', 'HEAD'])
    await git(repo, ['merge-base', '--is-ancestor', 'refs/heads/-n', head])
    const subject = await git(after.worktree!.path, ['log', '-1', '--format=%s'])
    expect(subject).toBe(`Merge branch '-n' into ${after.worktree!.branch}（集成子任务 #${child.number}）`)
  })

  it('S4：worker 子任务收口分支按父任务 executionDeviceId 过滤——父任务在别的设备执行时只收口子任务、不替它集成 / 推进；执行设备的 settle 接手', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(1)
    const child = children[0]!
    await store.update((state) => {
      const target = state.tickets.find((t) => t.id === child.id)!
      target.status = 'qa-testing'
      target.nodeSessions = {
        'qa-testing': { agentName: 'qa-pass', sessionId: 'qa-child', startedAt: 1, finishedAt: 2, round: 1, state: 'settled', verdict: 'pass' },
      }
      state.tickets.find((t) => t.id === parent.id)!.executionDeviceId = 'device-B'
      state.obligations = [{
        id: 'advance-s4',
        dedupeKey: 'advance-s4',
        engineVersion: 3,
        ticketId: child.id,
        projectId,
        nodeId: 'qa-testing',
        kind: 'advance',
        state: 'pending',
        reason: 'QA 通过',
        targetNodeId: 'user-acceptance',
        verdict: 'pass',
        attempts: 0,
        availableAt: 0,
        createdAt: 1,
        updatedAt: 1,
      }]
    })
    const logs: string[] = []
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => undefined,
      getSessionController: () => undefined,
      getSubagents: () => undefined,
      getLocalDeviceId: () => 'device-A',
      bootAfterMs: null,
      intervalMs: null,
      log: (message) => { logs.push(message) },
      warn: () => undefined,
    })
    await worker.runOnce(1)
    expect((await ticketOf(child.id)).status).toBe('done')
    const after = await ticketOf(parent.id)
    expect(after.status).toBe('req-review')
    expect(after.integration).toBeUndefined()
    expect(logs.some((line) => line.includes('其它设备执行'))).toBe(true)
    // 执行设备自己的 worker 会接手：settleParentDelivery(device-B) 完成集成 + 推进。
    expect((await service.settleParentDelivery({ localDeviceId: 'device-B' })).advanced).toBe(1)
    expect((await ticketOf(parent.id)).status).toBe('qa-testing')
  })
})

// ───────────────────────── #43 子任务统一交付加固（PRD） ─────────────────────────

class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, { name: string; execute(args: any, exec: any): Promise<any> }>()
  register(definition: unknown) {
    const tool = definition as { name: string; execute(args: any, exec: any): Promise<any> }
    this.registered.set(tool.name, tool)
  }
  guard() {
    return () => undefined
  }
}

describe('#43 S1-R1 / QA-2 / R6-1：子任务统一交付加固', () => {
  /** 两个子任务改同一文件 → 并入父分支时冲突。 */
  async function conflictingFamily(file: string, write: (path: string, index: number) => Promise<void>) {
    const { parent, children } = await family(2)
    for (const [index, child] of children.entries()) {
      await write(child.worktree!.path, index)
      await git(child.worktree!.path, ['add', '-A'])
      await git(child.worktree!.path, ['commit', '-q', '-m', `${file} by child ${index + 1}`])
    }
    return { parent, children }
  }

  it('AC-S1-b 探针：字面名 a/..\\..\\..\\..\\..\\etc\\passwd 作为 UU 冲突流入 conflict.files → concludeMerge 抛 path_outside_worktree，父分支无新提交、仍留置', { timeout: 30_000 }, async () => {
    const probe = 'a/..\\..\\..\\..\\..\\etc\\passwd'
    const { parent, children } = await conflictingFamily(probe, async (path, index) => {
      await mkdir(join(path, 'a'), { recursive: true })
      await writeFile(join(path, probe), `version ${index + 1}\n`)
    })
    await markDone(children[0]!.id)
    await markDone(children[1]!.id)
    expect((await service.advanceParentIfReady(parent.id)).reason).toBe('integration_conflict')
    const conflictTicket = await ticketOf(parent.id)
    expect(conflictTicket.integration?.conflict?.files).toContain(probe)
    // git 留置的冲突文件确实以这个字面名存在（POSIX 上含反斜杠的文件名）。
    expect(await readFile(join(conflictTicket.worktree!.path, probe), 'utf8')).toContain('<<<<<<<')
    const headBefore = await git(conflictTicket.worktree!.path, ['rev-parse', 'HEAD'])
    // 修复前：归一化后 join(cwd, 'a/../../../../../etc/passwd') 越出 worktree 读到 /etc/passwd；现在直接拒绝。
    await expect(service.commitWorktree(parent.id, { message: 'resolve', concludeMerge: true })).rejects.toMatchObject({ code: 'path_outside_worktree' })
    expect(await git(conflictTicket.worktree!.path, ['rev-parse', 'HEAD'])).toBe(headBefore)
    expect(await mergeHeadOf(conflictTicket.worktree!.path)).toBe(await git(repo, ['rev-parse', `refs/heads/${children[1]!.worktree!.branch}`]))
    expect((await ticketOf(parent.id)).integration?.status).toBe('conflict')
    // 直接以字面名传给 normalize 也拒绝（与 commit_worktree 的 paths 同一道门）。
    const { normalizeWorktreePaths } = await import('../src/git/commit-worktree')
    expect(() => normalizeWorktreePaths(conflictTicket.worktree!.path, [probe])).toThrow(expect.objectContaining({ code: 'path_outside_worktree' }))
  })

  it('AC-S1-c 读取侧：目录 / 符号链接 / FIFO → conflict_markers_remaining；常规文件 > 1 MiB → 拒绝（文案含「超过」）；Markdown ======= 标题放行、<<<<<<< 拒绝', { timeout: 30_000 }, async () => {
    const { parent, children } = await conflictingFamily('README.md', async (path, index) => {
      await writeFile(join(path, 'README.md'), `changed by child ${index + 1}\n`)
    })
    await markDone(children[0]!.id)
    await markDone(children[1]!.id)
    expect((await service.advanceParentIfReady(parent.id)).reason).toBe('integration_conflict')
    const cwd = (await ticketOf(parent.id)).worktree!.path
    const setFiles = async (files: string[]) => store.update((state) => {
      state.tickets.find((t) => t.id === parent.id)!.integration!.conflict!.files = files
    })
    await mkdir(join(cwd, 'a-dir'))
    await symlink('README.md', join(cwd, 'a-link'))
    await run('mkfifo', [join(cwd, 'a-fifo')])
    await writeFile(join(cwd, 'big.bin'), Buffer.alloc(CONFLICT_FILE_READ_LIMIT + 1, 0x61))
    await writeFile(join(cwd, 'within.md'), `# 标题\n=======\n正文\n`)
    await writeFile(join(cwd, 'marked.md'), `<<<<<<< HEAD\nx\n`)
    await writeFile(join(cwd, 'at-limit.txt'), 'b'.repeat(CONFLICT_FILE_READ_LIMIT - 1) + '\n')
    // 非常规文件：没有可检查的文本内容 → fail closed；超过 1 MiB 的常规文件同样拒绝。
    await setFiles(['a-dir', 'a-link', 'a-fifo', 'big.bin', 'within.md', 'at-limit.txt'])
    const error = await service.commitWorktree(parent.id, { message: 'x', concludeMerge: true }).then(() => undefined, (e: ServiceError) => e)
    expect(error?.code).toBe('conflict_markers_remaining')
    for (const name of ['a-dir', 'a-link', 'a-fifo', 'big.bin']) expect(error?.message).toContain(name)
    expect(error?.message).toContain('超过')
    // Markdown 标题下的 ======= 与恰好 1 MiB 以内的干净文件不在拒绝列表里（正则有意不含 =======）。
    expect(error?.message).not.toContain('within.md')
    expect(error?.message).not.toContain('at-limit.txt')
    // 含 <<<<<<< 的文件照常拒绝。
    await setFiles(['marked.md'])
    await expect(service.commitWorktree(parent.id, { message: 'x', concludeMerge: true })).rejects.toMatchObject({
      code: 'conflict_markers_remaining',
      message: expect.stringContaining('marked.md'),
    })
    // 只剩 Markdown / 限内文件时放行并提交（fail closed 只针对非常规 / 超限 / 带标记）。
    await setFiles(['within.md', 'at-limit.txt'])
    const concluded = await service.commitWorktree(parent.id, { message: 'merge: 解决冲突', concludeMerge: true })
    expect(concluded.commit).toMatch(/^[0-9a-f]{40}$/)
    expect((await ticketOf(parent.id)).integration?.status).toBe('integrated')
  })

  it('AC-Q2-a merge 阶段一冲突 abort：登记 conflict(aborted=true) + error 活动 + decision 工作项，文案指向真实恢复路径', { timeout: 30_000 }, async () => {
    const { parent, children } = await conflictingFamily('README.md', async (path, index) => {
      await writeFile(join(path, 'README.md'), `changed by child ${index + 1}\n`)
    })
    await markDone(children[0]!.id)
    await markDone(children[1]!.id)
    await service.moveTicket({ ticketId: parent.id, to: 'merge', actor: 'main', mainOverrideReason: '用户要求直接进入合并节点（测试）' })
    const mainBefore = await git(repo, ['rev-parse', 'main'])
    const error = await service.merge(parent.id, 'no-ff', { mainOverrideReason: '用户要求合并（测试）' }).then(() => undefined, (e: ServiceError) => e)
    expect(error?.code).toBe('integration_conflict')
    expect(error?.message).toContain('重新集成并留置')
    expect(error?.message).not.toContain('请先在父任务上解决集成冲突（alflow_commit_worktree concludeMerge=true 收尾）')
    expect(error?.message).toContain('alflow_commit_worktree(concludeMerge=true)')
    expect(await git(repo, ['rev-parse', 'main'])).toBe(mainBefore)
    const after = await ticketOf(parent.id)
    expect(after.mergedRev).toBeUndefined()
    expect(after.integration?.status).toBe('conflict')
    expect(after.integration?.conflict).toMatchObject({ number: children[1]!.number, files: ['README.md'], aborted: true })
    expect(after.integration?.merged.map((m) => m.number)).toEqual([children[0]!.number])
    expect(await mergeHeadOf(after.worktree!.path)).toBeUndefined()
    const decision = (await obligations()).filter((o) => o.ticketId === parent.id && o.kind === 'decision')
    expect(decision).toHaveLength(1)
    expect(decision[0]!.reason).toContain('本次合并已中止、主干不变')
    expect(decision[0]!.reason).toContain('concludeMerge=true')
    const errors = (await activitiesOf(parent.id)).filter((a) => a.type === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0]!.text).toContain('合并中止')
    // 此时 concludeMerge 仍被拒（没有留置 merge；aborted 已登记所以不是 no_integration_conflict，文案说明要等重新集成留置），
    // merge_check 标出冲突并说明将重新集成。
    await expect(service.commitWorktree(parent.id, { message: 'x', concludeMerge: true })).rejects.toMatchObject({
      code: 'integration_merge_head_mismatch',
      message: expect.stringContaining('重新集成并留置'),
    })
    const check = await service.mergeCheck(parent.id)
    expect(check.reasons.some((r) => r.includes('集成冲突未解决') && r.includes('重新集成并留置'))).toBe(true)
    // aborted 经 store 重载不丢。
    const { WorkbenchService: Again } = await import('../src/domain/service')
    const loaded = (await new Again(createStore(join(tmp, 'data'))).read()).state.tickets.find((t) => t.id === parent.id)
    expect(loaded?.integration?.conflict?.aborted).toBe(true)
  })

  it('AC-Q2-b worker 一次 tick → 重新集成并留置（aborted 清掉、MERGE_HEAD 指向子分支）→ 解决后 concludeMerge 成功并继续集成', { timeout: 30_000 }, async () => {
    const { parent, children } = await conflictingFamily('README.md', async (path, index) => {
      await writeFile(join(path, 'README.md'), `changed by child ${index + 1}\n`)
    })
    await markDone(children[0]!.id)
    await markDone(children[1]!.id)
    await service.moveTicket({ ticketId: parent.id, to: 'merge', actor: 'main', mainOverrideReason: '用户要求直接进入合并节点（测试）' })
    await expect(service.merge(parent.id, 'no-ff', { mainOverrideReason: '用户要求合并（测试）' })).rejects.toMatchObject({ code: 'integration_conflict' })
    const decisionCount = (await obligations()).filter((o) => o.ticketId === parent.id && o.kind === 'decision').length
    const { advanced } = await service.settleParentDelivery({ localDeviceId: 'device-A' })
    expect(advanced).toBe(0)
    const held = await ticketOf(parent.id)
    expect(held.status).toBe('merge')
    expect(held.integration?.status).toBe('conflict')
    expect(held.integration?.conflict?.aborted).toBeFalsy()
    expect(held.integration?.conflict?.files).toEqual(['README.md'])
    expect(await mergeHeadOf(held.worktree!.path)).toBe(await git(repo, ['rev-parse', `refs/heads/${children[1]!.worktree!.branch}`]))
    expect(await readFile(join(held.worktree!.path, 'README.md'), 'utf8')).toContain('<<<<<<<')
    // 再次 tick：留置冲突（非 aborted）等 concludeMerge，不再重算写盘。
    const updatedAt = held.integration?.updatedAt
    await service.settleParentDelivery({ localDeviceId: 'device-A' })
    expect((await ticketOf(parent.id)).integration?.updatedAt).toBe(updatedAt)
    // 低-3：aborted 的旧 decision 项被结算（superseded），换成立置冲突的新项；活跃项仍只有一条。
    const decisions = (await obligations()).filter((o) => o.ticketId === parent.id && o.kind === 'decision')
    expect(decisions.filter((o) => o.state !== 'done' && o.state !== 'failed')).toHaveLength(decisionCount)
    expect(decisions.filter((o) => o.closedReason === 'superseded')).toHaveLength(decisionCount)
    // 开发在父任务 worktree 解决后收尾 → integrated，两条子分支都登记。
    await writeFile(join(held.worktree!.path, 'README.md'), 'resolved\n')
    const concluded = await service.commitWorktree(parent.id, { message: 'merge: 解决子任务冲突', concludeMerge: true })
    expect(concluded.commit).toMatch(/^[0-9a-f]{40}$/)
    const done = await ticketOf(parent.id)
    expect(done.integration?.status).toBe('integrated')
    expect(done.integration?.conflict).toBeUndefined()
    expect(done.integration?.merged.map((m) => m.number)).toEqual(children.map((c) => c.number).sort((a, b) => a - b))
    // 此后再合并：阶段一无新并入，正常走主干合并。
    const result = await service.merge(parent.id, 'no-ff', { mainOverrideReason: '用户要求合并（测试）' })
    expect(result.merged).toBe(true)
  })

  it('低-1/低-3 (a)(b)(c) 留置冲突下再调 alflow_merge 不覆盖登记、不 abort 用户解决；旧 aborted decision 项结算；aborted 登记仍允许重新集成', { timeout: 30_000 }, async () => {
    const { parent, children } = await conflictingFamily('README.md', async (path, index) => {
      await writeFile(join(path, 'README.md'), `changed by child ${index + 1}\n`)
    })
    await markDone(children[0]!.id)
    await markDone(children[1]!.id)
    await service.moveTicket({ ticketId: parent.id, to: 'merge', actor: 'main', mainOverrideReason: '用户要求直接进入合并节点（测试）' })
    const mergeArgs = ['no-ff', { mainOverrideReason: '用户要求合并（测试）' }] as const
    // (c) aborted 登记 + alflow_merge：没有留置 merge，不被新守卫拦住，仍放行重新集成（再次冲突 → 再次 abort，登记仍为 aborted）。
    await expect(service.merge(parent.id, ...mergeArgs)).rejects.toMatchObject({ code: 'integration_conflict' })
    const aborted = await ticketOf(parent.id)
    expect(aborted.integration?.conflict?.aborted).toBe(true)
    expect(await mergeHeadOf(aborted.worktree!.path)).toBeUndefined()
    await expect(service.merge(parent.id, ...mergeArgs)).rejects.toMatchObject({ code: 'integration_conflict', message: expect.stringContaining('重新集成并留置') })
    expect((await ticketOf(parent.id)).integration?.conflict?.aborted).toBe(true)
    // worker 重新留置。
    await service.settleParentDelivery({ localDeviceId: 'device-A' })
    const held = await ticketOf(parent.id)
    expect(held.integration?.status).toBe('conflict')
    expect(held.integration?.conflict?.aborted).toBeFalsy()
    expect(await mergeHeadOf(held.worktree!.path)).toBeTruthy()
    // 低-3：aborted 的旧 decision 项已结算，只剩留置冲突这一条活跃，文案不再提「本次合并已中止」。
    const activeDecisions = (await obligations()).filter((o) => o.ticketId === parent.id && o.kind === 'decision' && o.state !== 'done' && o.state !== 'failed')
    expect(activeDecisions).toHaveLength(1)
    expect(activeDecisions[0]!.reason).not.toContain('本次合并已中止')
    expect(activeDecisions[0]!.reason).toContain('concludeMerge=true')
    const superseded = (await obligations()).filter((o) => o.ticketId === parent.id && o.kind === 'decision' && o.closedReason === 'superseded')
    expect(superseded.length).toBeGreaterThanOrEqual(1)
    // (a) 留置 + alflow_merge → conflict，文案指向 concludeMerge；登记不被覆盖、MERGE_HEAD 仍在。
    await expect(service.merge(parent.id, ...mergeArgs)).rejects.toMatchObject({
      code: 'integration_conflict',
      message: expect.stringContaining('请先在父任务上解决'),
    })
    const kept = await ticketOf(parent.id)
    expect(kept.integration?.status).toBe('conflict')
    expect(kept.integration?.conflict).toMatchObject({ number: children[1]!.number })
    expect(kept.integration?.conflict?.aborted).toBeFalsy()
    expect(kept.integration?.deferredReason).toBeUndefined()
    expect(await mergeHeadOf(kept.worktree!.path)).toBe(await git(repo, ['rev-parse', `refs/heads/${children[1]!.worktree!.branch}`]))
    // 用户解决并 stage 后再调 alflow_merge：脏检查不会把登记改写成 deferred，更不会 merge --abort 丢掉解决。
    await writeFile(join(kept.worktree!.path, 'README.md'), 'resolved by user\n')
    await git(kept.worktree!.path, ['add', 'README.md'])
    await expect(service.merge(parent.id, ...mergeArgs)).rejects.toMatchObject({ code: 'integration_conflict' })
    const staged = await ticketOf(parent.id)
    expect(staged.integration?.status).toBe('conflict')
    expect(await mergeHeadOf(staged.worktree!.path)).toBeTruthy()
    expect(await readFile(join(staged.worktree!.path, 'README.md'), 'utf8')).toBe('resolved by user\n')
    // (b) concludeMerge 成功，之后 alflow_merge 正常走主干合并。
    const concluded = await service.commitWorktree(parent.id, { message: 'merge: 解决子任务冲突', concludeMerge: true })
    expect(concluded.commit).toMatch(/^[0-9a-f]{40}$/)
    expect((await ticketOf(parent.id)).integration?.status).toBe('integrated')
    const result = await service.merge(parent.id, ...mergeArgs)
    expect(result.merged).toBe(true)
  })

  it('低-1 恢复：登记已被覆盖成 deferred 但 worktree 仍留置 MERGE_HEAD → alflow_merge 不 abort，按 MERGE_HEAD 反查子任务恢复 conflict 登记', { timeout: 30_000 }, async () => {
    const { parent, children } = await conflictingFamily('README.md', async (path, index) => {
      await writeFile(join(path, 'README.md'), `changed by child ${index + 1}\n`)
    })
    await markDone(children[0]!.id)
    await markDone(children[1]!.id)
    await service.moveTicket({ ticketId: parent.id, to: 'merge', actor: 'main', mainOverrideReason: '用户要求直接进入合并节点（测试）' })
    await expect(service.merge(parent.id, 'no-ff', { mainOverrideReason: '用户要求合并（测试）' })).rejects.toMatchObject({ code: 'integration_conflict' })
    await service.settleParentDelivery({ localDeviceId: 'device-A' })
    const held = await ticketOf(parent.id)
    expect(await mergeHeadOf(held.worktree!.path)).toBeTruthy()
    // 模拟旧版本陷阱：登记被脏检查覆盖成 deferred、conflict 丢掉。
    const store = (service as unknown as { store: { update: (fn: (s: { tickets: Ticket[] }) => void) => Promise<void> } }).store
    await store.update((s) => {
      const current = s.tickets.find((t) => t.id === parent.id)!
      current.integration = { ...current.integration!, status: 'deferred', conflict: undefined, deferredReason: '父任务 worktree 有 1 个未提交文件' }
    })
    await expect(service.merge(parent.id, 'no-ff', { mainOverrideReason: '用户要求合并（测试）' })).rejects.toMatchObject({
      code: 'integration_conflict',
      message: expect.stringContaining('请先在父任务上解决'),
    })
    const restored = await ticketOf(parent.id)
    expect(restored.integration?.status).toBe('conflict')
    expect(restored.integration?.conflict).toMatchObject({ number: children[1]!.number, branch: children[1]!.worktree!.branch, repositoryId: 'primary' })
    expect(restored.integration?.merged.map((m) => m.number)).toEqual([children[0]!.number])
    expect(await mergeHeadOf(restored.worktree!.path)).toBe(await git(repo, ['rev-parse', `refs/heads/${children[1]!.worktree!.branch}`]))
    await writeFile(join(restored.worktree!.path, 'README.md'), 'resolved\n')
    const concluded = await service.commitWorktree(parent.id, { message: 'merge: 解决子任务冲突', concludeMerge: true })
    expect(concluded.commit).toMatch(/^[0-9a-f]{40}$/)
    expect((await ticketOf(parent.id)).integration?.status).toBe('integrated')
  })

  it('AC-R6-a 父任务执行设备不是本机：child-close / commitWorktree / reparent 都不集成、不推进、不写工作项', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(2)
    service.setLocalDeviceId(() => 'dev-A')
    await store.update((state) => {
      state.tickets.find((t) => t.id === parent.id)!.executionDeviceId = 'dev-B'
    })
    const obligationsBefore = (await obligations()).filter((o) => o.ticketId === parent.id && o.kind === 'decision').length
    await markDone(children[0]!.id)
    await passQa(children[1]!.id)
    expect((await ticketOf(parent.id)).status).toBe('req-review')
    expect((await ticketOf(parent.id)).integration).toBeUndefined()
    expect(await service.advanceParentIfReady(parent.id)).toMatchObject({ ok: false, reason: 'not_execution_device' })
    // commitWorktree(父) 触发的重算同样被挡。
    const cwd = (await ticketOf(parent.id)).worktree!.path
    await writeFile(join(cwd, 'parent.txt'), 'parent\n')
    await service.commitWorktree(parent.id, { message: 'feat: parent', paths: ['parent.txt'] })
    expect((await ticketOf(parent.id)).status).toBe('req-review')
    expect((await ticketOf(parent.id)).integration).toBeUndefined()
    // 换父 / 解除触发的重算同样被挡。
    await service.setTicketParent(children[1]!.id, null, 'main')
    expect((await ticketOf(parent.id)).status).toBe('req-review')
    expect((await ticketOf(parent.id)).integration).toBeUndefined()
    // 父任务上没有新增 decision 工作项（子任务自己的流程工作项不计）。
    expect((await obligations()).filter((o) => o.ticketId === parent.id && o.kind === 'decision')).toHaveLength(obligationsBefore)
    // 解析器返回 undefined（未启用同步 / 未配对）→ 退化为现状：照旧集成 + 推进。
    service.setLocalDeviceId(() => undefined)
    expect((await service.advanceParentIfReady(parent.id)).ok).toBe(true)
    expect((await ticketOf(parent.id)).status).toBe('qa-testing')
  })

  it('AC-R6-b 执行设备就是本机：三条路径正常集成 + 推进；resolver 抛错按不过滤处理', { timeout: 30_000 }, async () => {
    const { parent, children } = await family(2)
    service.setLocalDeviceId(async () => 'dev-B')
    await store.update((state) => {
      state.tickets.find((t) => t.id === parent.id)!.executionDeviceId = 'dev-B'
    })
    await markDone(children[0]!.id)
    await passQa(children[1]!.id)
    const moved = await ticketOf(parent.id)
    expect(moved.status).toBe('qa-testing')
    expect(moved.integration?.status).toBe('integrated')
    expect(moved.integration?.merged).toHaveLength(2)
    // 另一张父任务：resolver 抛错 → 不按设备过滤（与 worker 读不到设备身份时一致）。
    const other = await family(1)
    service.setLocalDeviceId(() => { throw new Error('identity unavailable') })
    await store.update((state) => {
      state.tickets.find((t) => t.id === other.parent.id)!.executionDeviceId = 'dev-Z'
    })
    await markDone(other.children[0]!.id)
    expect((await service.advanceParentIfReady(other.parent.id)).ok).toBe(true)
    expect((await ticketOf(other.parent.id)).status).toBe('qa-testing')
  })
})
