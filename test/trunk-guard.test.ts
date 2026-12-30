// 主干单一事实源护栏：
// 1) 项目只认一条主干（main），baseBranch 与 releaseBranch 统一；
// 2) merge 节点直接允许 alflow_merge（切回 main → 合并 → push origin/main），未进 origin/main 不能离开 merge；
// 3) 部署节点回写必须带 rev 且在 origin/main 上并包含本票提交；merge / production-deploy 不可跳过。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { registerAlflowTools, type ToolRuntimeLike } from '../src/tools'
import type { WorkflowDef } from '../src/domain/types'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

let tmp: string
let originBare: string
let repo: string
let wtRoot: string
let service: WorkbenchService
let store: ReturnType<typeof createStore>
let projectId: string

async function loadSoftwareDev(): Promise<WorkflowDef> {
  const wf = JSON.parse(await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8')) as WorkflowDef
  // 这个文件只测单一主干 / git 合并护栏，用等价旧顺序把验收门禁摘掉；
  // “验收后合并”的完整约束由 acceptance-workflow.test.ts 单独覆盖。
  const merge = wf.steps.find((s) => s.id === 'merge')
  if (merge) delete merge.requiresAcceptedCommit
  const acceptance = wf.steps.find((s) => s.id === 'user-acceptance')
  if (acceptance) delete acceptance.approvalBy
  for (const step of wf.steps) delete step.requiresPreview
  const qa = wf.steps.find((s) => s.id === 'qa-testing')
  if (qa) delete qa.gate
  if (acceptance) delete acceptance.gate
  const production = wf.steps.find((s) => s.id === 'production-deploy')
  if (production) {
    production.evidence = 'deploy'
    delete production.requiresReleaseApproval
    delete production.requiresReleaseLive
  }
  wf.steps = wf.steps.filter((s) => s.id !== 'production-smoke')
  wf.edges = wf.edges.filter((e) => e.from !== 'production-smoke' && e.to !== 'production-smoke')
  wf.edges.push(
    { from: 'code-review', to: 'merge', id: 'test-code-review-merge' },
    { from: 'merge', to: 'qa-testing', id: 'test-merge-qa-testing' },
    { from: 'qa-testing', to: 'staging-deploy', id: 'test-qa-staging' },
    { from: 'staging-deploy', to: 'user-acceptance', id: 'test-staging-acceptance' },
    { from: 'user-acceptance', to: 'production-deploy', id: 'test-acceptance-production' },
    { from: 'production-deploy', to: 'done', id: 'test-production-done' },
  )
  return wf
}

/**
 * #70 M4（v3.4）：默认模板的 production-deploy 属于发版段（快照含 release 审批门禁），
 * 部署节点回写必须带与 release.plan 匹配的 approved release.approval；这里补种真实形状的计划 + 批准，
 * 让本文件继续只验证「部署只认 origin/main」的护栏（断言不变）。
 */
async function seedApprovedRelease(ticketId: string, commit: string): Promise<void> {
  await store.update((state) => {
    const current = state.tickets.find((t) => t.id === ticketId)!
    current.release = {
      plan: { id: `plan-${ticketId}`, commit, hash: `hash-${ticketId}`, createdAt: 1, targets: [] },
      approval: {
        planId: `plan-${ticketId}`,
        planHash: `hash-${ticketId}`,
        decision: 'approved',
        decidedBy: 'user',
        via: 'workbench',
        decidedAt: 2,
      },
    }
  })
}

async function advanceToMerge(ticketId: string): Promise<void> {
  await service.moveTicket({ ticketId, to: 'dev-frontend', actor: 'main' })
  await service.moveTicket({ ticketId, to: 'code-review', actor: 'main' })
  await service.moveTicket({ ticketId, to: 'merge', actor: 'main', verdict: 'pass' })
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-trunk-'))
  originBare = join(tmp, 'origin.git')
  repo = join(tmp, 'repo')
  wtRoot = join(tmp, 'worktrees')
  await mkdir(originBare, { recursive: true })
  await mkdir(repo, { recursive: true })
  await git(originBare, ['init', '--bare', '-q', '-b', 'main'])
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'dev@test.local'])
  await git(repo, ['config', 'user.name', 'Dev'])
  await writeFile(join(repo, 'README.md'), 'init\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'init'])
  await git(repo, ['branch', '-M', 'main'])
  await git(repo, ['remote', 'add', 'origin', originBare])
  await git(repo, ['push', '-q', '-u', 'origin', 'main'])

  store = createStore(join(tmp, 'data'))
  service = new WorkbenchService(store)
  await service.seedBuiltinTemplates([await loadSoftwareDev()])
  const p = await service.createProject({
    name: 'Demo',
    repoPath: repo,
    baseBranch: 'main',
    defaultWorkflowId: 'software-dev-standard',
  })
  projectId = p.id
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

describe('规则 1：单一主干', () => {
  it('baseBranch 与 releaseBranch 自动统一；不一致时拒绝', { timeout: 30_000 }, async () => {
    const p = await service.createProject({ name: 'Sync', repoPath: repo, releaseBranch: 'main' })
    expect(p.baseBranch).toBe('main')
    expect(p.releaseBranch).toBe('main')
    await expect(
      service.createProject({ name: 'Bad', repoPath: repo, baseBranch: 'feat/x', releaseBranch: 'main' }),
    ).rejects.toMatchObject({ code: 'branch_mismatch' })
    await expect(
      service.updateProject({ id: p.id, baseBranch: 'feat/x', releaseBranch: 'main' }),
    ).rejects.toMatchObject({ code: 'branch_mismatch' })
  })

  it('主仓停在特性分支时，merge 会自动切回 main 合并并 push 到 origin/main', { timeout: 30_000 }, async () => {
    // 模拟主仓停在历史特性分支（类似 codex/rtc-pause-window）
    await git(repo, ['checkout', '-q', '-b', 'codex/old-branch'])
    const t = await service.createTicket({ creatorSessionId: 'main-demo', projectId, title: '主干切回验证' })
    const prep = await service.prepareWorktree(t.id, wtRoot)
    await writeFile(join(prep.ticket.worktree!.path, 'a.txt'), 'hello\n')
    await git(prep.ticket.worktree!.path, ['add', 'a.txt'])
    await git(prep.ticket.worktree!.path, ['commit', '-q', '-m', 'feat: a'])
    await advanceToMerge(t.id)

    const check = await service.mergeCheck(t.id)
    expect(check.ok).toBe(true)
    expect(check.targetBranch).toBe('main')

    const merged = await service.merge(t.id)
    expect(merged.merged).toBe(true)
    expect(merged.pushed).toBe(true)
    expect(merged.mergedCommit).toBeTruthy()
    expect(await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main')
    expect(await git(originBare, ['rev-parse', 'refs/heads/main'])).toBe(merged.mergedCommit)
  })
})

describe('规则 2：merge 节点真合并 + push origin/main 门禁', () => {
  it('未合并不能离开 merge；仅本地合并未 push 仍被拦截；alflow_merge 推送后放行', { timeout: 30_000 }, async () => {
    const t = await service.createTicket({ creatorSessionId: 'main-demo', projectId, title: '合并门禁' })
    const prep = await service.prepareWorktree(t.id, wtRoot)
    await writeFile(join(prep.ticket.worktree!.path, 'b.txt'), 'b\n')
    await git(prep.ticket.worktree!.path, ['add', 'b.txt'])
    await git(prep.ticket.worktree!.path, ['commit', '-q', '-m', 'feat: b'])
    await advanceToMerge(t.id)

    // 1. 还没合并：不能离开 merge 进入 qa-testing（先被「没有合并记录」门禁挡住）
    await expect(service.moveTicket({ ticketId: t.id, to: 'qa-testing', actor: 'main' })).rejects.toMatchObject({
      code: 'record_merge_required',
    })

    // 2. 手工只合进本地 main 但不 push 到 origin/main：依然被拦截
    const beforeLocalMain = await git(repo, ['rev-parse', 'refs/heads/main'])
    await git(repo, ['merge', '--no-ff', '--no-edit', prep.ticket.worktree!.branch])
    // 手工合并没有 mergedRev，仍然先被记录门禁挡住；补录后才会走 origin/main 校验。
    await expect(service.moveTicket({ ticketId: t.id, to: 'qa-testing', actor: 'main' })).rejects.toMatchObject({
      code: 'record_merge_required',
    })
    // 还原本地 main，走正规 alflow_merge（合入 + push）
    await git(repo, ['reset', '--hard', '-q', beforeLocalMain])

    const merged = await service.merge(t.id)
    expect(merged.merged).toBe(true)
    expect(merged.pushed).toBe(true)
    expect(merged.ticket.mergedRev).toBe(await git(originBare, ['rev-parse', 'refs/heads/main']))

    // 3. 已进 origin/main：放行进入 qa-testing
    const moved = await service.moveTicket({ ticketId: t.id, to: 'qa-testing', actor: 'main' })
    expect(moved.ticket.status).toBe('qa-testing')
  })

  it('push 失败时自动回滚本地 main，不标 mergedAt', { timeout: 30_000 }, async () => {
    // 在 bare origin 装一个拒绝 push 的 pre-receive hook
    const hookPath = join(originBare, 'hooks', 'pre-receive')
    await writeFile(hookPath, '#!/bin/sh\necho "hook rejected" >&2\nexit 1\n')
    await chmod(hookPath, 0o755)

    const t = await service.createTicket({ creatorSessionId: 'main-demo', projectId, title: 'push 失败回滚' })
    const prep = await service.prepareWorktree(t.id, wtRoot)
    await writeFile(join(prep.ticket.worktree!.path, 'c.txt'), 'c\n')
    await git(prep.ticket.worktree!.path, ['add', 'c.txt'])
    await git(prep.ticket.worktree!.path, ['commit', '-q', '-m', 'feat: c'])
    await advanceToMerge(t.id)

    const beforeMain = await git(repo, ['rev-parse', 'HEAD'])
    const r = await service.merge(t.id)
    expect(r.merged).toBe(false)
    expect(r.aborted).toBe(true)
    expect(r.pushed).toBe(false)
    expect(r.ticket.mergedAt).toBeUndefined()
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(beforeMain)
    await expect(service.moveTicket({ ticketId: t.id, to: 'qa-testing', actor: 'main' })).rejects.toMatchObject({
      code: 'record_merge_required',
    })
  })

  it('recordMerge 补录手工合并：校验主干与分支包含关系', { timeout: 30_000 }, async () => {
    const t = await service.createTicket({ creatorSessionId: 'main-demo', projectId, title: '补录合并' })
    const prep = await service.prepareWorktree(t.id, wtRoot)
    await writeFile(join(prep.ticket.worktree!.path, 'd.txt'), 'd\n')
    await git(prep.ticket.worktree!.path, ['add', 'd.txt'])
    await git(prep.ticket.worktree!.path, ['commit', '-q', '-m', 'feat: d'])
    await advanceToMerge(t.id)

    // 模拟 agent 手工 git merge（没走 alflow_merge），然后补录实际 merge commit。
    await git(repo, ['merge', '--no-ff', '--no-edit', prep.ticket.worktree!.branch])
    await git(repo, ['push', '-q', 'origin', 'main'])
    const mergeCommit = await git(repo, ['rev-parse', 'HEAD'])
    const recorded = await service.recordMerge(t.id, mergeCommit, '手工合并补录')
    expect(recorded.mergedRev).toBe(mergeCommit)
    expect(recorded.mergedAt).toBeTruthy()

    // 不包含任务分支 tip 的 commit：拒绝
    const base = await git(repo, ['rev-parse', 'HEAD~1'])
    await expect(service.recordMerge(t.id, base)).rejects.toMatchObject({ code: 'merge_missing_ticket_commit' })
    // 不在主干的 commit：拒绝
    await expect(service.recordMerge(t.id, '0000000000000000000000000000000000000000')).rejects.toMatchObject({
      code: 'merge_not_on_main',
    })
  })

  it('本地 main 落后于 origin/main 时，mergeCheck 直接阻塞', { timeout: 30_000 }, async () => {
    // 模拟另一个克隆先推了一个提交到 origin/main
    const other = join(tmp, 'other')
    await git(tmp, ['clone', '-q', originBare, other])
    await git(other, ['config', 'user.email', 'other@test.local'])
    await git(other, ['config', 'user.name', 'Other'])
    await writeFile(join(other, 'other.txt'), 'from other\n')
    await git(other, ['add', 'other.txt'])
    await git(other, ['commit', '-q', '-m', 'other commit'])
    await git(other, ['push', '-q', 'origin', 'main'])

    const t = await service.createTicket({ creatorSessionId: 'main-demo', projectId, title: '本地主干过期' })
    const prep = await service.prepareWorktree(t.id, wtRoot, { syncBase: false })
    await writeFile(join(prep.ticket.worktree!.path, 'd.txt'), 'd\n')
    await git(prep.ticket.worktree!.path, ['add', 'd.txt'])
    await git(prep.ticket.worktree!.path, ['commit', '-q', '-m', 'feat: d'])
    await advanceToMerge(t.id)

    const check = await service.mergeCheck(t.id)
    expect(check.ok).toBe(false)
    expect(check.reasons.join()).toMatch(/落后于 origin\/main/)
  })
})

describe('规则 3：部署只认 origin/main 且 merge/production-deploy 不可跳过', () => {
  it('部署节点回写：缺 rev / 票分支 rev / 不含本票的旧 main rev 全被拦截；合入后的 origin/main rev 通过', { timeout: 30_000 }, async () => {
    const oldMain = await git(originBare, ['rev-parse', 'refs/heads/main'])
    const artifactSha = 'a'.repeat(64)
    const t = await service.createTicket({ creatorSessionId: 'main-demo', projectId, title: '部署校验' })
    const prep = await service.prepareWorktree(t.id, wtRoot)
    await writeFile(join(prep.ticket.worktree!.path, 'e.txt'), 'e\n')
    await git(prep.ticket.worktree!.path, ['add', 'e.txt'])
    await git(prep.ticket.worktree!.path, ['commit', '-q', '-m', 'feat: e'])
    const branchRev = await git(prep.ticket.worktree!.path, ['rev-parse', 'HEAD'])

    await advanceToMerge(t.id)
    const merged = await service.merge(t.id)
    expect(merged.pushed).toBe(true)
    await seedApprovedRelease(t.id, merged.mergedCommit!)
    await service.moveTicket({ ticketId: t.id, to: 'qa-testing', actor: 'main' })
    await service.moveTicket({ ticketId: t.id, to: 'staging-deploy', actor: 'main', verdict: 'pass' })
    await service.moveTicket({ ticketId: t.id, to: 'user-acceptance', actor: 'main' })
    await service.moveTicket({ ticketId: t.id, to: 'production-deploy', actor: 'main', verdict: 'pass' })

    // 在票分支上再加一个未合并提交，模拟“没合并的新改动直接拿去部署”
    await writeFile(join(prep.ticket.worktree!.path, 'e2.txt'), 'unmerged\n')
    await git(prep.ticket.worktree!.path, ['add', 'e2.txt'])
    await git(prep.ticket.worktree!.path, ['commit', '-q', '-m', 'feat: unmerged e2'])
    const unmergedRev = await git(prep.ticket.worktree!.path, ['rev-parse', 'HEAD'])

    await service.dispatch({ ticketId: t.id, nodeId: 'production-deploy', orchestratorSessionId: 'main-1' })

    // 1. 缺 rev（带产物指纹以越过 D2，命中的是 rev 必填）
    await expect(
      service.recordResult({ ticketId: t.id, nodeId: 'production-deploy', status: 'completed', summary: '上线了', artifactSha256: artifactSha }),
    ).rejects.toMatchObject({ code: 'deploy_rev_required' })

    // 2. 填未合并的票分支 rev（带产物指纹以越过 D2，命中的是主干校验）
    await expect(
      service.recordResult({ ticketId: t.id, nodeId: 'production-deploy', status: 'completed', summary: '上线了', rev: unmergedRev, artifactSha256: artifactSha }),
    ).rejects.toMatchObject({ code: 'deploy_not_on_main' })

    // 3. 填旧的 origin/main（不含本票当前分支提交）
    await expect(
      service.recordResult({ ticketId: t.id, nodeId: 'production-deploy', status: 'completed', summary: '上线了', rev: oldMain, artifactSha256: artifactSha }),
    ).rejects.toMatchObject({ code: 'deploy_missing_ticket_commit' })

    // 4. 汇报部署失败（verdict=fail）不被 rev 拦住
    const failed = await service.recordResult({
      ticketId: t.id,
      nodeId: 'production-deploy',
      status: 'completed',
      verdict: 'fail',
      summary: '健康检查失败已回滚',
    })
    expect(failed.ticket.deployedAt).toBeUndefined()

    // 5. 把 e2 也还原回已合并的 branchRev（等价于所有代码都在 origin/main 上）后，用合并后的 origin/main rev 回写通过
    await git(prep.ticket.worktree!.path, ['reset', '--hard', '-q', branchRev])
    await service.dispatch({ ticketId: t.id, nodeId: 'production-deploy', orchestratorSessionId: 'main-1' })
    const ok = await service.recordResult({
      ticketId: t.id,
      nodeId: 'production-deploy',
      status: 'completed',
      verdict: 'pass',
      summary: '线上健康检查通过',
      rev: merged.mergedCommit,
      artifactSha256: artifactSha,
    })
    expect(ok.ticket.deployedAt).toBeTruthy()
    expect(ok.ticket.deployedRev).toBe(merged.mergedCommit)
    expect(ok.ticket.deployedBranch).toBe('main')
  })

  it('模板中 merge 和 production-deploy 不可通过 skipRemaining 跳过，且无假 PR 承诺', { timeout: 30_000 }, async () => {
    const wf = await loadSoftwareDev()
    const mergeStep = wf.steps.find((s) => s.id === 'merge')!
    const prodStep = wf.steps.find((s) => s.id === 'production-deploy')!
    expect(mergeStep.skippable).toBe(false)
    expect(prodStep.skippable).toBe(false)
    expect(mergeStep.description).not.toMatch(/平台自动 push 任务分支并创建 PR/)

    const t = await service.createTicket({ creatorSessionId: 'main-demo', projectId, title: '跳过拦截' })
    await service.moveTicket({ ticketId: t.id, to: 'dev-frontend', actor: 'main' })
    await expect(
      service.moveTicket({ ticketId: t.id, to: 'done', actor: 'main', skipRemaining: true, skipReason: '想走捷径' }),
    ).rejects.toMatchObject({ code: 'critical_node_not_skippable' })
  })

  it('多票联合发版：两票都合入 origin/main 后，同一发版 rev 天然通过两票部署校验', { timeout: 30_000 }, async () => {
    const t1 = await service.createTicket({ creatorSessionId: 'main-demo', projectId, title: '票 1' })
    const p1 = await service.prepareWorktree(t1.id, wtRoot)
    await writeFile(join(p1.ticket.worktree!.path, 'f1.txt'), 'one\n')
    await git(p1.ticket.worktree!.path, ['add', 'f1.txt'])
    await git(p1.ticket.worktree!.path, ['commit', '-q', '-m', 'feat: t1'])
    await advanceToMerge(t1.id)
    const m1 = await service.merge(t1.id)
    expect(m1.pushed).toBe(true)
    await service.moveTicket({ ticketId: t1.id, to: 'qa-testing', actor: 'main' })
    await service.moveTicket({ ticketId: t1.id, to: 'staging-deploy', actor: 'main', verdict: 'pass' })
    await service.moveTicket({ ticketId: t1.id, to: 'user-acceptance', actor: 'main' })
    await service.moveTicket({ ticketId: t1.id, to: 'production-deploy', actor: 'main', verdict: 'pass' })

    // 票 2 从最新 origin/main 切出，合入并推送后得到联合发版 commit R
    const t2 = await service.createTicket({ creatorSessionId: 'main-demo', projectId, title: '票 2' })
    const p2 = await service.prepareWorktree(t2.id, wtRoot)
    await writeFile(join(p2.ticket.worktree!.path, 'f2.txt'), 'two\n')
    await git(p2.ticket.worktree!.path, ['add', 'f2.txt'])
    await git(p2.ticket.worktree!.path, ['commit', '-q', '-m', 'feat: t2'])
    await advanceToMerge(t2.id)
    const m2 = await service.merge(t2.id)
    expect(m2.pushed).toBe(true)
    const releaseRev = m2.mergedCommit!
    await seedApprovedRelease(t1.id, releaseRev)
    await seedApprovedRelease(t2.id, releaseRev)
    await service.moveTicket({ ticketId: t2.id, to: 'qa-testing', actor: 'main' })
    await service.moveTicket({ ticketId: t2.id, to: 'staging-deploy', actor: 'main', verdict: 'pass' })
    await service.moveTicket({ ticketId: t2.id, to: 'user-acceptance', actor: 'main' })
    await service.moveTicket({ ticketId: t2.id, to: 'production-deploy', actor: 'main', verdict: 'pass' })

    // 两票一起用 releaseRev 完成上线部署
    for (const id of [t1.id, t2.id]) {
      await service.dispatch({ ticketId: id, nodeId: 'production-deploy', orchestratorSessionId: 'main-1' })
      const r = await service.recordResult({
        ticketId: id,
        nodeId: 'production-deploy',
        status: 'completed',
        verdict: 'pass',
        summary: `随联合发版 ${releaseRev.slice(0, 8)} 上线`,
        rev: releaseRev,
        artifactSha256: 'b'.repeat(64),
      })
      expect(r.ticket.deployedRev).toBe(releaseRev)
      const done = await service.moveTicket({ ticketId: id, to: 'done', actor: 'main' })
      expect(done.ticket.status).toBe('done')
    }
  })

  it('工具层端到端：通过 alflow_* 工具走完合并推送与主干部署校验', { timeout: 30_000 }, async () => {
    type AnyTool = { name: string; execute(args: any, exec: any): Promise<any> }
    const reg = new Map<string, AnyTool>()
    const runtime: ToolRuntimeLike = {
      register(def: unknown) {
        const t = def as AnyTool
        reg.set(t.name, t)
      },
      guard() {
        return () => undefined
      },
    }
    registerAlflowTools(runtime, service, new Set(), undefined, { worktreesRoot: wtRoot })
    // #23 阻断-1：create_ticket 校验调用方归属——先把 main-demo 登记为项目 main。
    const call = (name: string, args: Record<string, unknown>) =>
      reg.get(name)!.execute(args, { agent: { sessionId: 'main-demo' }, signal: new AbortController().signal })

    const created = await call('alflow_create_ticket', { route: { uiDesign: false, devKind: 'backend' }, projectId, title: '工具层 E2E 票' })
    expect(created.ok).toBe(true)
    const tid = created.ticket.id as string

    const prep = await call('alflow_prepare_worktree', { ticketId: tid })
    expect(prep.ok).toBe(true)
    const wt = prep.ticket.worktree.path as string
    await writeFile(join(wt, 'demo.txt'), 'tool-e2e\n')
    await git(wt, ['add', 'demo.txt'])
    await git(wt, ['commit', '-q', '-m', 'feat: demo tool e2e'])
    const branchTip = await git(wt, ['rev-parse', 'HEAD'])

    await call('alflow_move_ticket', { ticketId: tid, to: 'dev-frontend' })
    await call('alflow_move_ticket', { ticketId: tid, to: 'code-review' })
    await call('alflow_move_ticket', { ticketId: tid, to: 'merge', verdict: 'pass' })

    // 未合并时工具层离开 merge 必须被拒（先被合并记录门禁挡住）
    const blockedMove = await call('alflow_move_ticket', { ticketId: tid, to: 'qa-testing' })
    expect(blockedMove.ok).toBe(false)
    expect(blockedMove.error.code).toBe('record_merge_required')

    // merge 节点直接调用 alflow_merge_check + alflow_merge（合入 main + push origin/main）
    const mCheck = await call('alflow_merge_check', { ticketId: tid })
    expect(mCheck.ok).toBe(true)
    const noConfirm = await call('alflow_merge', { ticketId: tid })
    expect(noConfirm.ok).toBe(false)
    expect(noConfirm.error.code).toBe('confirmation_required')
    const abortNoConfirm = await call('alflow_merge_abort', { ticketId: tid })
    expect(abortNoConfirm.ok).toBe(false)
    expect(abortNoConfirm.error.code).toBe('confirmation_required')
    const mRun = await call('alflow_merge', { ticketId: tid, confirm: true })
    expect(mRun.ok).toBe(true)
    expect(mRun.pushed).toBe(true)
    const mainHead = await git(originBare, ['rev-parse', 'refs/heads/main'])
    expect(mRun.mergedCommit).toBe(mainHead)
    await seedApprovedRelease(tid, mainHead)

    // 合并推送后可以推进到 production-deploy
    expect((await call('alflow_move_ticket', { ticketId: tid, to: 'qa-testing' })).ok).toBe(true)
    expect((await call('alflow_move_ticket', { ticketId: tid, to: 'staging-deploy', verdict: 'pass' })).ok).toBe(true)
    expect((await call('alflow_move_ticket', { ticketId: tid, to: 'user-acceptance' })).ok).toBe(true)
    expect((await call('alflow_move_ticket', { ticketId: tid, to: 'production-deploy', verdict: 'pass' })).ok).toBe(true)

    // 派发部署节点，并用 origin/main 上的 commit 回写通过
    await service.dispatch({ ticketId: tid, nodeId: 'production-deploy', orchestratorSessionId: 'main-demo' })
    const rec = await call('alflow_record_result', {
      ticketId: tid,
      nodeId: 'production-deploy',
      status: 'completed',
      verdict: 'pass',
      summary: `已部署 ${mainHead.slice(0, 8)}`,
      rev: mainHead,
      artifactSha256: 'c'.repeat(64),
    })
    expect(rec.ok).toBe(true)
    expect(rec.ticket.deployedRev).toBe(mainHead)
    expect(await git(originBare, ['merge-base', '--is-ancestor', branchTip, 'refs/heads/main']).then(() => true, () => false)).toBe(true)

    const done = await call('alflow_move_ticket', { ticketId: tid, to: 'done' })
    expect(done.ok).toBe(true)
    expect(done.ticket.status).toBe('done')
  })
})
