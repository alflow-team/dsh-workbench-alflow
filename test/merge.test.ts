// M6 合并：真实临时仓库，覆盖 check / 成功 / 冲突 abort / 回滚 / 前置条件。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile, mkdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { mergeBranch } from '../src/git/merge'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

let tmp: string
let repo: string
let service: WorkbenchService
let ticketId: string
let wtPath: string
let branch: string

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-merge-'))
  repo = join(tmp, 'repo')
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 't@t'])
  await git(repo, ['config', 'user.name', 't'])
  await writeFile(join(repo, 'f.txt'), 'base\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'init'])
  await git(repo, ['branch', '-M', 'main'])

  service = new WorkbenchService(createStore(join(tmp, 'data')))
  const p = await service.createProject({ name: 'P', repoPath: repo, baseBranch: 'main', defaultWorkflowId: 'simple-kanban' })
  await service.seedBuiltinTemplates([JSON.parse(await readFile(new URL('../templates/simple-kanban.json', import.meta.url), 'utf8'))])
  const t = await service.createTicket({ projectId: p.id, title: '功能' })
  ticketId = t.id
  const prepared = await service.prepareWorktree(ticketId, join(tmp, 'worktrees'))
  wtPath = prepared.ticket.worktree!.path
  branch = prepared.ticket.worktree!.branch
  // 在 worktree 上做一次提交
  await writeFile(join(wtPath, 'g.txt'), 'feature\n')
  await git(wtPath, ['add', '.'])
  await git(wtPath, ['commit', '-q', '-m', 'feat: g'])
  await service.moveTicket({ ticketId, to: 'executing', actor: 'u' })
  await service.moveTicket({ ticketId, to: 'done', actor: 'u', skipRemaining: true, skipReason: '测试' })
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

describe('mergeCheck', () => {
  it('done 且干净时 ok，列出提交与 diffStat', async () => {
    const r = await service.mergeCheck(ticketId)
    expect(r.ok).toBe(true)
    expect(r.reasons).toEqual([])
    expect(r.commits).toHaveLength(1)
    expect(r.commits[0]).toContain('feat: g')
    expect(r.diffStat).toContain('g.txt')
    expect(r.ahead).toBe(1)
    expect(r.behind).toBe(0)
    expect(r.conflictFiles).toEqual([])
  })

  it('未 done 时 not ok 并给出原因', async () => {
    const t2 = await service.createTicket({ projectId: (await service.read()).state.projects[0]!.id, title: '另一张' })
    const r = await service.mergeCheck(t2.id)
    expect(r.ok).toBe(false)
    expect(r.reasons.join()).toMatch(/未完成/)
  })

  it('worktree 有未提交改动时 not ok', async () => {
    await writeFile(join(wtPath, 'f.txt'), 'tracked change\n')
    const r = await service.mergeCheck(ticketId)
    expect(r.ok).toBe(false)
    expect(r.reasons.join()).toMatch(/未提交/)
  })

  it('worktree 只有未跟踪文件（如 setup 标记）时不阻塞合并检查', async () => {
    await writeFile(join(wtPath, '.setup-marker'), 'x')
    const r = await service.mergeCheck(ticketId)
    expect(r.ok).toBe(true)
    expect(r.reasons).toEqual([])
  })

  it('目标仓有未跟踪 WIP 时 not ok（防止 git add -A 卷入合并）', async () => {
    await writeFile(join(repo, 'wip.txt'), 'x')
    const r = await service.mergeCheck(ticketId)
    expect(r.ok).toBe(false)
    expect(r.reasons.join()).toMatch(/未跟踪文件/)
    await rm(join(repo, 'wip.txt'))
  })

  it('预演冲突时列出冲突文件', async () => {
    await writeFile(join(repo, 'f.txt'), 'main change\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-q', '-m', 'main: f'])
    await writeFile(join(wtPath, 'f.txt'), 'branch change\n')
    await git(wtPath, ['add', '.'])
    await git(wtPath, ['commit', '-q', '-m', 'branch: f'])
    const r = await service.mergeCheck(ticketId)
    expect(r.ok).toBe(false)
    expect(r.conflictFiles).toContain('f.txt')
    expect(r.warnings.join()).toMatch(/冲突/)
    expect(r.reasons).toEqual([])
  })
})

describe('merge / abort', () => {
  it('没有全局 git 身份时仍能合并，作者 / 提交者为 AlFlow <alflow@local>', async () => {
    await git(repo, ['config', '--unset', 'user.email'])
    await git(repo, ['config', '--unset', 'user.name'])
    const globalConfig = join(tmp, 'empty-gitconfig')
    await writeFile(globalConfig, '')
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig)
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
    try {
      const r = await service.merge(ticketId)
      expect(r.merged).toBe(true)
      const head = await git(repo, ['log', '-1', '--format=%an <%ae> | %cn <%ce>'])
      expect(head).toBe('AlFlow <alflow@local> | AlFlow <alflow@local>')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('成功：主仓出现合并提交，mergedAt 记录，备份 ref 存在，活动 merge', async () => {
    const before = await git(repo, ['rev-parse', 'HEAD'])
    const r = await service.merge(ticketId)
    expect(r.merged).toBe(true)
    expect(r.mode).toBe('no-ff')
    expect(r.ticket.mergedAt).toBeTruthy()
    const log = await git(repo, ['log', '--oneline', '-3'])
    expect(log).toMatch(/Merge branch/)
    expect(await git(repo, ['rev-parse', r.backupRef])).toBe(before)
    expect(await readFile(join(repo, 'g.txt'), 'utf8')).toBe('feature\n')
    const { state } = await service.read()
    expect(state.activities.at(-1)?.type).toBe('merge')
  })

  it('冲突：立即 abort，主仓不变，返回冲突文件，活动 error', async () => {
    await writeFile(join(repo, 'f.txt'), 'main change\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-q', '-m', 'main: f'])
    await writeFile(join(wtPath, 'f.txt'), 'branch change\n')
    await git(wtPath, ['add', '.'])
    await git(wtPath, ['commit', '-q', '-m', 'branch: f'])
    const before = await git(repo, ['rev-parse', 'HEAD'])
    const r = await service.merge(ticketId, 'no-ff', { force: true })
    expect(r.merged).toBe(false)
    expect(r.aborted).toBe(true)
    expect(r.conflictFiles).toContain('f.txt')
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(before)
    expect(await git(repo, ['status', '--porcelain'])).toBe('')
    const { state } = await service.read()
    expect(state.activities.at(-1)?.type).toBe('error')
  })

  it('check 不 ok 时 merge 直接拒绝 merge_precondition', async () => {
    await writeFile(join(wtPath, 'f.txt'), 'tracked change\n')
    await expect(service.merge(ticketId)).rejects.toMatchObject({ code: 'merge_precondition' })
  })

  it('check 只有警告时默认拒绝 merge_warnings；force 才继续', async () => {
    await git(repo, ['commit', '--allow-empty', '-q', '-m', 'main ahead'])
    await expect(service.merge(ticketId)).rejects.toMatchObject({ code: 'merge_warnings' })
    const r = await service.merge(ticketId, 'no-ff', { force: true })
    expect(r.merged).toBe(true)
  })

  it('合并树与 merge-tree 预演不一致时回滚，并保留 pre-abort 备份', async () => {
    const before = await git(repo, ['rev-parse', 'HEAD'])
    const r = await mergeBranch({
      repoPath: repo,
      branch,
      targetBranch: 'main',
      ticketNumber: 1,
      expectedTree: '0000000000000000000000000000000000000000',
    })
    expect(r.merged).toBe(false)
    expect(r.aborted).toBe(true)
    expect(r.preAbortBackupRef).toBeTruthy()
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(before)
    expect(await git(repo, ['rev-parse', r.preAbortBackupRef!])).not.toBe(before)
  })

  it('回滚：合并后 abort 回到备份 ref，mergedAt 清空', async () => {
    const before = await git(repo, ['rev-parse', 'HEAD'])
    const merged = await service.merge(ticketId)
    expect(merged.merged).toBe(true)
    expect(await git(repo, ['rev-parse', 'HEAD'])).not.toBe(before)
    const rolled = await service.mergeAbort(ticketId)
    expect(rolled.summary).toMatch(/回滚/)
    expect(rolled.preAbortBackupRef).toBeTruthy()
    expect(await git(repo, ['rev-parse', rolled.preAbortBackupRef!])).toBeTruthy()
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(before)
    expect(rolled.ticket.mergedAt).toBeUndefined()
    await expect(service.mergeAbort(ticketId)).resolves.toBeTruthy()
  })

  it('squash 模式', async () => {
    const r = await service.merge(ticketId, 'squash')
    expect(r.merged).toBe(true)
    const log = await git(repo, ['log', '--oneline', '-2'])
    expect(log).toMatch(/squash: /)
  })
})
