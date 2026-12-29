// #74 C 段（#42 PRD v1.3 C1–C5）：多仓 commit 绑定。C-AC2 / C-AC3 用真实 git 仓库探针（不是 mock）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore, type JsonStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { Ticket, WorkflowDef } from '../src/domain/types'
import { FakeRuntime } from './helpers/fake-env-runtime'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

const REPO_ID = 'secondary-repo'

let tmp: string
let primaryRepo: string
let subRepo: string
let wtRoot: string
let store: JsonStore
let service: WorkbenchService
let runtime: FakeRuntime
let projectId: string
let clock: { t: number }

async function loadStandard(): Promise<WorkflowDef> {
  return JSON.parse(await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8')) as WorkflowDef
}

async function initGitRepo(path: string): Promise<string> {
  await mkdir(path, { recursive: true })
  await git(path, ['init', '-q', '-b', 'main'])
  await git(path, ['config', 'user.email', 'dev@test.local'])
  await git(path, ['config', 'user.name', 'Dev'])
  await writeFile(join(path, 'README.md'), `${path.split('/').pop() ?? 'repo'}\n`)
  await git(path, ['add', '.'])
  await git(path, ['commit', '-q', '-m', 'init'])
  return await git(path, ['rev-parse', 'HEAD'])
}

async function ticketOf(ticketId: string) {
  return (await service.read()).state.tickets.find((t) => t.id === ticketId)!
}

/** 建一张双仓票并走到 qa-testing：主仓、关联仓各有一次属于本票的提交。 */
async function createDualRepoAtQa(title: string): Promise<{
  ticketId: string
  primaryHead: string
  subHead: string
  primaryPath: string
  subPath: string
}> {
  const ticket = await service.createTicket({ projectId, title })
  const prep = await service.prepareWorktree(ticket.id, wtRoot, { syncBase: false })
  expect(prep.repositories.map((r) => r.id).sort()).toEqual(['primary', REPO_ID].sort())
  const current = await ticketOf(ticket.id)
  const primaryPath = current.worktree!.path
  const subPath = current.repositoryWorktrees![REPO_ID]!.path
  await writeFile(join(primaryPath, `${ticket.id}-primary.txt`), 'primary work\n')
  await git(primaryPath, ['add', '.'])
  await git(primaryPath, ['commit', '-q', '-m', `feat: ${title} primary`])
  await writeFile(join(subPath, `${ticket.id}-sub.txt`), 'sub work\n')
  await git(subPath, ['add', '.'])
  await git(subPath, ['commit', '-q', '-m', `feat: ${title} sub`])
  const primaryHead = await git(primaryPath, ['rev-parse', 'HEAD'])
  const subHead = await git(subPath, ['rev-parse', 'HEAD'])
  await service.moveTicket({ ticketId: ticket.id, to: 'dev-frontend', actor: 'main' })
  await service.moveTicket({ ticketId: ticket.id, to: 'code-review', actor: 'main' })
  await service.moveTicket({ ticketId: ticket.id, to: 'qa-testing', actor: 'main', verdict: 'pass' })
  return { ticketId: ticket.id, primaryHead, subHead, primaryPath, subPath }
}

async function advanceSub(subPath: string, message = 'feat: sub advances'): Promise<string> {
  await writeFile(join(subPath, `advance-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`), `${message}\n`)
  await git(subPath, ['add', '.'])
  await git(subPath, ['commit', '-q', '-m', message])
  return await git(subPath, ['rev-parse', 'HEAD'])
}

async function declareNoPreview(ticketId: string): Promise<void> {
  await service.setTicketEnvTemplate(ticketId, { services: [], device: { kind: 'none' } })
}

async function passQaAlternative(ticketId: string): Promise<void> {
  await service.dispatch({ ticketId, nodeId: 'qa-testing', orchestratorSessionId: 'main' })
  await service.recordResult(
    {
      ticketId,
      nodeId: 'qa-testing',
      status: 'completed',
      verdict: 'pass',
      summary: '无预览，替代验证通过',
      evidence: { kind: 'alternative', reason: '本票声明无验收预览', detail: '本机跑完验证并核对两仓输出' },
    },
    { source: 'node' },
  )
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-multi-commits-'))
  primaryRepo = join(tmp, 'example-docs')
  subRepo = join(tmp, 'secondary-repo')
  wtRoot = join(tmp, 'worktrees')
  await initGitRepo(primaryRepo)
  await initGitRepo(subRepo)

  clock = { t: 1_800_000_000_000 }
  store = createStore(join(tmp, 'data'))
  service = new WorkbenchService(store, () => clock.t)
  service.setPaths({ root: join(tmp, 'data') })
  runtime = new FakeRuntime(clock)
  service.setEnvRuntime(runtime)
  await service.seedBuiltinTemplates([await loadStandard()])
  const project = await service.createProject({
    name: '双仓项目',
    repoPath: primaryRepo,
    baseBranch: 'main',
    defaultWorkflowId: 'software-dev-standard',
  })
  projectId = project.id
  await store.update((state) => {
    state.projects.find((p) => p.id === projectId)!.repositories = [{
      id: REPO_ID,
      name: REPO_ID,
      relativePath: REPO_ID,
      repoPath: subRepo,
      baseBranch: 'main',
    }]
  })
  await service.setProjectEnvTemplate(projectId, {
    portPool: { from: 8900, count: 2 },
    services: [{ name: 'web', start: 'serve --port ${PORT}', health: 'http://127.0.0.1:${PORT}/health' }],
  })
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

describe('#74 C：多仓 commit 绑定', () => {
  it('C-AC1：deployPreview 后 env.preview.commits 含 primary 与关联仓，值等于各仓 HEAD；commit 仍=主仓 HEAD', async () => {
    const { ticketId, primaryHead, subHead } = await createDualRepoAtQa('C-AC1')
    const deployed = await service.deployPreview(ticketId, { actor: 'main' })
    expect(deployed.run?.status).toBe('ready')
    const after = await ticketOf(ticketId)
    expect(after.env?.preview?.commits).toEqual({ primary: primaryHead, [REPO_ID]: subHead })
    expect(after.env?.preview?.commit).toBe(primaryHead)
    expect(after.previewRuns?.at(-1)?.commits).toEqual({ primary: primaryHead, [REPO_ID]: subHead })
    expect(after.previewRuns?.at(-1)?.commit).toBe(primaryHead)
    // 落盘 / 重读不丢 commits（store 收敛白名单）。
    const reloaded = new WorkbenchService(createStore(join(tmp, 'data')))
    const persisted = (await reloaded.read()).state.tickets.find((t) => t.id === ticketId)!
    expect(persisted.env?.preview?.commits).toEqual({ primary: primaryHead, [REPO_ID]: subHead })
    expect(persisted.previewRuns?.at(-1)?.commits).toEqual({ primary: primaryHead, [REPO_ID]: subHead })
  })

  it('C-AC2：关联仓前进一个 commit、主仓不动 → previewStaleness stale=true 且 staleRepositories=[关联仓]（真实 git 探针）', async () => {
    const { ticketId, primaryHead, subHead, subPath } = await createDualRepoAtQa('C-AC2')
    await service.deployPreview(ticketId, { actor: 'main' })
    const fresh = await service.previewStaleness(await ticketOf(ticketId), { repoPath: primaryRepo })
    expect(fresh?.preview).toMatchObject({ stale: false, staleRepositories: [] })
    expect(fresh?.preview.previewCommit).toBe(primaryHead)
    expect(fresh?.preview.headCommit).toBe(primaryHead)

    const advanced = await advanceSub(subPath)
    expect(advanced).not.toBe(subHead)
    // 主仓 HEAD 真的没动。
    expect(await git((await ticketOf(ticketId)).worktree!.path, ['rev-parse', 'HEAD'])).toBe(primaryHead)
    expect(await git((await ticketOf(ticketId)).repositoryWorktrees![REPO_ID]!.path, ['rev-parse', 'HEAD'])).toBe(advanced)

    const stale = await service.previewStaleness(await ticketOf(ticketId), { repoPath: primaryRepo })
    expect(stale?.preview.stale).toBe(true)
    expect(stale?.preview.staleRepositories).toEqual([REPO_ID])
    expect(stale?.preview.previewCommit).toBe(primaryHead)
    expect(stale?.preview.headCommit).toBe(primaryHead)

    const status = await service.envStatus({ ticketId })
    expect(status.preview?.stale).toBe(true)
    expect(status.preview?.staleRepositories).toEqual([REPO_ID])
  })

  it('C-AC3：关联仓前进后，无预览票 QA 替代证据不再 current → 迁用户验收被拒 functional_test_not_current，merge_check 含对应文案', async () => {
    const { ticketId, subPath } = await createDualRepoAtQa('C-AC3-qa')
    await declareNoPreview(ticketId)
    await passQaAlternative(ticketId)
    await advanceSub(subPath)

    await expect(
      service.moveTicket({ ticketId, to: 'user-acceptance', actor: 'main', verdict: 'pass' }),
    ).rejects.toMatchObject({ code: 'functional_test_not_current' })
    const check = await service.mergeCheck(ticketId)
    expect(check.ok).toBe(false)
    expect(check.reasons.join('\n')).toContain('功能测试通过记录')
  })

  it('C-AC3：已在用户验收节点后关联仓前进 → 用户通过被拒 functional_test_not_current；merge_check 报仓库 commit 过期', async () => {
    const { ticketId, subPath } = await createDualRepoAtQa('C-AC3-user')
    await declareNoPreview(ticketId)
    await passQaAlternative(ticketId)
    await service.moveTicket({ ticketId, to: 'user-acceptance', actor: 'main', verdict: 'pass' })
    await advanceSub(subPath)

    await expect(service.decideUserAcceptance(ticketId, 'pass', '', 'merge'))
      .rejects.toMatchObject({ code: 'functional_test_not_current' })
    const check = await service.mergeCheck(ticketId)
    expect(check.ok).toBe(false)
    expect(check.reasons.join('\n')).toContain('功能测试通过记录')
  })

  it('C-AC3：已通过用户验收后关联仓前进 → merge_check 报「用户确认的仓库 commit 已过期」并拒绝 current', async () => {
    const { ticketId, subPath } = await createDualRepoAtQa('C-AC3-after-accept')
    await declareNoPreview(ticketId)
    await passQaAlternative(ticketId)
    await service.moveTicket({ ticketId, to: 'user-acceptance', actor: 'main', verdict: 'pass' })
    await service.decideUserAcceptance(ticketId, 'pass', 'ok', 'merge')
    await advanceSub(subPath)

    const check = await service.mergeCheck(ticketId)
    expect(check.ok).toBe(false)
    const reasons = check.reasons.join('\n')
    expect(reasons).toContain(`用户确认的仓库 commit 已过期（${REPO_ID}）`)
    expect(reasons).toContain('功能测试通过记录')
  })

  it('C-AC3：有预览的双仓票关联仓前进 → QA 回写被拒 preview_not_current，替代证据回写后迁用户验收仍被拒', async () => {
    const { ticketId, subPath } = await createDualRepoAtQa('C-AC3-preview')
    // dispatch 会按当前 HEAD 自动部署预览（先 dispatch 再让关联仓前进）。
    await service.dispatch({ ticketId, nodeId: 'qa-testing', orchestratorSessionId: 'main' })
    expect((await ticketOf(ticketId)).env?.status).toBe('active')
    await advanceSub(subPath)
    // 预览已过期（逐仓 stale）：无 evidence 回写被拒 preview_not_current（旧逻辑只比主仓会是 current）。
    await expect(service.recordResult(
      { ticketId, nodeId: 'qa-testing', status: 'completed', verdict: 'pass', summary: '未给 evidence' },
      { source: 'node' },
    )).rejects.toMatchObject({ code: 'preview_not_current' })
    // 绑定的 QA 会话仍可用替代证据自结算（C3 的 QA 回写走同一个逐仓判定）……
    await service.recordResult(
      {
        ticketId,
        nodeId: 'qa-testing',
        status: 'completed',
        verdict: 'pass',
        summary: '替代证据',
        evidence: { kind: 'alternative', reason: '多仓预览已过期', detail: '本机核验' },
      },
      { source: 'node' },
    )
    // ……但从 QA 流向用户验收时，过期预览仍被拒（preview_not_current）。
    await expect(
      service.moveTicket({ ticketId, to: 'user-acceptance', actor: 'main', verdict: 'pass' }),
    ).rejects.toMatchObject({ code: 'preview_not_current' })
  })

  it('C-AC4：QA 替代证据回写时 functionalTest.commits 记录全部仓库 HEAD；用户验收时 acceptance.commits 同样记录', async () => {
    const { ticketId, primaryHead, subHead } = await createDualRepoAtQa('C-AC4')
    await declareNoPreview(ticketId)
    await passQaAlternative(ticketId)
    const afterQa = await ticketOf(ticketId)
    expect(afterQa.functionalTest?.commits).toEqual({ primary: primaryHead, [REPO_ID]: subHead })
    expect(afterQa.functionalTest?.commit).toBe(primaryHead)

    await service.moveTicket({ ticketId, to: 'user-acceptance', actor: 'main', verdict: 'pass' })
    const accepted = await service.decideUserAcceptance(ticketId, 'pass', '', 'merge')
    expect(accepted.ticket.acceptance?.commits).toEqual({ primary: primaryHead, [REPO_ID]: subHead })
    expect(accepted.ticket.acceptance?.commit).toBe(primaryHead)
    // 重读后 functionalTest / acceptance 的 commits 仍在（含无预览票的 acceptance.runId=alternative）。
    const reloaded = new WorkbenchService(createStore(join(tmp, 'data')))
    const persisted = (await reloaded.read()).state.tickets.find((t) => t.id === ticketId)!
    expect(persisted.functionalTest?.commits).toEqual({ primary: primaryHead, [REPO_ID]: subHead })
    expect(persisted.acceptance?.commits).toEqual({ primary: primaryHead, [REPO_ID]: subHead })
    expect(persisted.acceptance?.runId).toBe('alternative')
  })

  it('C-AC5：只有 commit、没有 commits 的旧记录回落只比主仓，行为与改动前一致（不抛错、不误判 stale）', async () => {
    // 单仓（把关联仓绑定移除，模拟 v1.0 之前的票数据）。
    await store.update((state) => {
      state.projects.find((p) => p.id === projectId)!.repositories = undefined
    })
    const ticket = await service.createTicket({ projectId, title: 'C-AC5 旧记录' })
    const prep = await service.prepareWorktree(ticket.id, wtRoot, { syncBase: false })
    const path = prep.ticket.worktree!.path
    await writeFile(join(path, 'old.txt'), 'old record\n')
    await git(path, ['add', '.'])
    await git(path, ['commit', '-q', '-m', 'feat: old record'])
    await service.moveTicket({ ticketId: ticket.id, to: 'dev-frontend', actor: 'main' })
    await service.moveTicket({ ticketId: ticket.id, to: 'code-review', actor: 'main' })
    await service.moveTicket({ ticketId: ticket.id, to: 'qa-testing', actor: 'main', verdict: 'pass' })

    const deployed = await service.deployPreview(ticket.id, { actor: 'main' })
    expect(deployed.run?.status).toBe('ready')
    // 旧格式：删掉所有 commits，只留 commit（= 主仓 HEAD）。
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      if (current.env?.preview) delete current.env.preview.commits
      for (const run of current.previewRuns ?? []) delete run.commits
    })
    await service.dispatch({ ticketId: ticket.id, nodeId: 'qa-testing', orchestratorSessionId: 'main' })
    const recorded = await service.recordResult(
      { ticketId: ticket.id, nodeId: 'qa-testing', status: 'completed', verdict: 'pass', summary: '旧格式 QA 通过' },
      { source: 'node' },
    )
    expect(recorded.ticket.functionalTest?.evidenceKind).toBe('preview')
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      delete current.functionalTest?.commits
    })

    const old = await ticketOf(ticket.id)
    const st = await service.previewStaleness(old, { repoPath: primaryRepo })
    expect(st?.preview.stale).toBe(false)
    expect(st?.preview.staleRepositories).toEqual([])
    // 无 commits 的旧记录照旧可流转（不抛错）。
    const moved = await service.moveTicket({ ticketId: ticket.id, to: 'user-acceptance', actor: 'main', verdict: 'pass' })
    expect(moved.ticket.status).toBe('user-acceptance')

    // 主仓前进后旧记录照旧判定 stale，且只报 primary。
    await writeFile(join(path, 'after-old.txt'), 'changed\n')
    await git(path, ['add', '.'])
    await git(path, ['commit', '-q', '-m', 'feat: old record advances'])
    const stale = await service.previewStaleness(await ticketOf(ticket.id), { repoPath: primaryRepo })
    expect(stale?.preview.stale).toBe(true)
    expect(stale?.preview.staleRepositories).toEqual(['primary'])
  })

  it('C-AC6：单仓票（无 repositoryWorktrees）行为与改动前一致', async () => {
    await store.update((state) => {
      state.projects.find((p) => p.id === projectId)!.repositories = undefined
    })
    const ticket = await service.createTicket({ projectId, title: 'C-AC6 单仓' })
    const prep = await service.prepareWorktree(ticket.id, wtRoot, { syncBase: false })
    const path = prep.ticket.worktree!.path
    await writeFile(join(path, 'single.txt'), 'single repo\n')
    await git(path, ['add', '.'])
    await git(path, ['commit', '-q', '-m', 'feat: single repo'])
    await service.moveTicket({ ticketId: ticket.id, to: 'dev-frontend', actor: 'main' })
    await service.moveTicket({ ticketId: ticket.id, to: 'code-review', actor: 'main' })
    await service.moveTicket({ ticketId: ticket.id, to: 'qa-testing', actor: 'main', verdict: 'pass' })

    await service.dispatch({ ticketId: ticket.id, nodeId: 'qa-testing', orchestratorSessionId: 'main' })
    const before = await ticketOf(ticket.id)
    expect(before.env?.status).toBe('active')
    expect(Object.keys(before.env?.preview?.commits ?? {})).toEqual(['primary'])
    expect(before.env?.preview?.commits?.primary).toBe(before.env?.preview?.commit)

    const recorded = await service.recordResult(
      { ticketId: ticket.id, nodeId: 'qa-testing', status: 'completed', verdict: 'pass', summary: '单仓 QA 通过' },
      { source: 'node' },
    )
    expect(recorded.ticket.functionalTest).toMatchObject({ verdict: 'pass', evidenceKind: 'preview' })
    expect(recorded.ticket.functionalTest?.commits).toEqual({ primary: before.env?.preview?.commit })
    const moved = await service.moveTicket({ ticketId: ticket.id, to: 'user-acceptance', actor: 'main', verdict: 'pass' })
    expect(moved.ticket.status).toBe('user-acceptance')
    const accepted = await service.decideUserAcceptance(ticket.id, 'pass', '', 'merge')
    expect(accepted.ticket.status).toBe('merge')
    expect(accepted.ticket.acceptance?.commits).toEqual({ primary: before.env?.preview?.commit })
  })
})

describe('#118 SR-1：仓库 id 保留命名空间（主仓键不可被关联仓覆盖）', () => {
  const headsOf = (ticket: Ticket) => (service as unknown as {
    repositoryHeads(t: Ticket): Promise<Record<string, string> | undefined>
  }).repositoryHeads(ticket)

  it('关联仓 id=primary 的坏数据：不覆盖主仓 HEAD，fail-closed（快照不生成），主仓前进也不会误判 current', async () => {
    const { ticketId, primaryPath, subPath } = await createDualRepoAtQa('SR-1-primary')
    await declareNoPreview(ticketId)
    await passQaAlternative(ticketId)

    // 模拟旧版本自动发现 / 同步带入的坏数据：关联仓占用了主仓保留键 primary。
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticketId)!
      current.repositoryWorktrees = { primary: current.repositoryWorktrees![REPO_ID]! }
    })
    const bad = await ticketOf(ticketId)
    expect(await headsOf(bad)).toBeUndefined()

    // 主仓真正前进（关联仓不动）：主仓 HEAD 必须仍被当作「未验证」，不能被关联仓 HEAD 顶替后判 current。
    await writeFile(join(primaryPath, 'sr-1-primary-advance.txt'), 'advance\n')
    await git(primaryPath, ['add', '.'])
    await git(primaryPath, ['commit', '-q', '-m', 'feat: primary advances'])
    expect(await git(primaryPath, ['rev-parse', 'HEAD'])).not.toBe(await git(subPath, ['rev-parse', 'HEAD']))
    await expect(
      service.moveTicket({ ticketId, to: 'user-acceptance', actor: 'main', verdict: 'pass' }),
    ).rejects.toMatchObject({ code: 'functional_test_not_current' })
    const check = await service.mergeCheck(ticketId)
    expect(check.ok).toBe(false)
    expect(check.reasons.join('\n')).toContain('功能测试通过记录')
  })

  it('关联仓 id 为原型保留键（__proto__ / constructor / prototype）：快照 fail-closed，不静默丢键脱管', async () => {
    const { ticketId } = await createDualRepoAtQa('SR-1-proto')
    const original = await ticketOf(ticketId)
    for (const id of ['__proto__', 'constructor', 'prototype']) {
      const ticket = JSON.parse(JSON.stringify(original)) as Ticket
      // 用 JSON.parse 构造自有属性键（对象字面量的 __proto__ 会改原型，不会落成自有键）。
      ticket.repositoryWorktrees = JSON.parse(
        `{"${id}":${JSON.stringify(original.repositoryWorktrees![REPO_ID])}}`,
      )
      expect(await headsOf(ticket)).toBeUndefined()
    }
    // 正常多仓快照仍含主仓 + 关联仓（没有因加固被误伤）。
    const heads = await headsOf(original)
    expect(heads?.primary).toBe(await git(original.worktree!.path, ['rev-parse', 'HEAD']))
    expect(heads?.[REPO_ID]).toBe(await git(original.repositoryWorktrees![REPO_ID]!.path, ['rev-parse', 'HEAD']))
  })
})
