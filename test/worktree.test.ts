// M5 worktree：真实临时 git 仓库，验证创建 / 复用 / 分支 / 清理 / 锁 / service 集成。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile, mkdir, realpath, symlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { ensureWorktree, isWorktree, moveWorktree, removeWorktree, setWorktreePolicy, syncBaseBranch, WorktreeError } from '../src/git/worktree'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

let tmp: string
let repo: string
let wtRoot: string
let service: WorkbenchService
let projectId: string
let ticketId: string

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-wt-'))
  repo = join(tmp, 'repo')
  wtRoot = join(tmp, 'worktrees')
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 't@t'])
  await git(repo, ['config', 'user.name', 't'])
  await writeFile(join(repo, 'a.txt'), 'hello\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'init'])
  await git(repo, ['branch', '-M', 'main'])

  service = new WorkbenchService(createStore(join(tmp, 'data')))
  const p = await service.createProject({ name: 'P', repoPath: repo, baseBranch: 'main', defaultWorkflowId: 'simple-kanban' })
  projectId = p.id
  await service.seedBuiltinTemplates([JSON.parse(await (await import('node:fs/promises')).readFile(new URL('../templates/simple-kanban.json', import.meta.url), 'utf8'))])
  const t = await service.createTicket({ projectId, title: '票' })
  ticketId = t.id
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

describe('ensureWorktree', () => {
  it('创建分支与目录，登记为 worktree；再次调用复用', async () => {
    const a = await ensureWorktree({ repoPath: repo, baseBranch: 'main', projectId: 'p1', ticketNumber: 7, worktreesRoot: wtRoot })
    expect(a.reused).toBe(false)
    expect(a.branch).toBe('alflow/t-7')
    expect(a.path).toBe(join(wtRoot, 'p1', 't-7'))
    expect(await isWorktree(repo, a.path)).toBe(true)
    const branches = await git(repo, ['branch', '--list', 'alflow/t-7'])
    expect(branches).toContain('alflow/t-7')
    const b = await ensureWorktree({ repoPath: repo, baseBranch: 'main', projectId: 'p1', ticketNumber: 7, worktreesRoot: wtRoot })
    expect(b.reused).toBe(true)
    expect(b.path).toBe(a.path)
  })

  it('不同任务各自独立分支', async () => {
    const a = await ensureWorktree({ repoPath: repo, projectId: 'p1', ticketNumber: 1, worktreesRoot: wtRoot })
    const b = await ensureWorktree({ repoPath: repo, projectId: 'p1', ticketNumber: 2, worktreesRoot: wtRoot })
    expect(a.branch).toBe('alflow/t-1')
    expect(b.branch).toBe('alflow/t-2')
    expect(a.path).not.toBe(b.path)
  })

  it('分支已存在但没有 worktree：基于现有分支创建，不再 -b', async () => {
    await git(repo, ['branch', 'alflow/t-8'])
    const r = await ensureWorktree({ repoPath: repo, projectId: 'p1', ticketNumber: 8, worktreesRoot: wtRoot })
    expect(r.reused).toBe(false)
    expect(r.branch).toBe('alflow/t-8')
    expect(await isWorktree(repo, r.path)).toBe(true)
  })

  it('分支已登记在非默认 worktree（手工建的目录）：复用并返回该路径', async () => {
    const manual = join(tmp, 'manual-t9')
    await git(repo, ['branch', 'alflow/t-9'])
    await git(repo, ['worktree', 'add', manual, 'alflow/t-9'])
    const r = await ensureWorktree({ repoPath: repo, projectId: 'p1', ticketNumber: 9, worktreesRoot: wtRoot })
    expect(r.reused).toBe(true)
    expect(await realpath(r.path)).toBe(await realpath(manual))
    expect(await isWorktree(repo, manual)).toBe(true)
  })

  it('陈旧锁（pid 不活）可接管；活锁（其他 owner）拒绝 409', async () => {
    const a = await ensureWorktree({ repoPath: repo, projectId: 'p1', ticketNumber: 3, worktreesRoot: wtRoot })
    await removeWorktree(repo, a.path, a.branch)
    await mkdir(a.path, { recursive: true })
    await writeFile(join(a.path, '.alflow-lock'), JSON.stringify({ owner: 't-99', pid: 999999, at: 1 }))
    const stolen = await ensureWorktree({ repoPath: repo, projectId: 'p1', ticketNumber: 3, worktreesRoot: wtRoot })
    expect(stolen.reused).toBe(false)

    await removeWorktree(repo, stolen.path, stolen.branch)
    await mkdir(a.path, { recursive: true })
    await writeFile(join(a.path, '.alflow-lock'), JSON.stringify({ owner: 't-99', pid: process.pid, at: 1 }))
    await expect(ensureWorktree({ repoPath: repo, projectId: 'p1', ticketNumber: 3, worktreesRoot: wtRoot })).rejects.toMatchObject({
      code: 'worktree_locked',
      status: 409,
    })
  })

  it('显式 path（多仓库嵌套布局）：已存在且非空 / 是文件 → mount_path_conflict 且绝不 rm；空目录可建；本仓库旧 worktree 复用', async () => {
    const mount = join(tmp, 'primary-worktree', 'vendor')
    await mkdir(mount, { recursive: true })
    await writeFile(join(mount, 'README.md'), 'tracked by primary\n')
    await writeFile(join(mount, 'notes-untracked.md'), 'untracked\n')
    const secret = join(tmp, 'primary-worktree', 'creds.pem')
    await writeFile(secret, '-----BEGIN-----\n')
    const call = (path: string, ticketNumber: number) =>
      ensureWorktree({ repoPath: repo, projectId: 'p1', ticketNumber, worktreesRoot: wtRoot, path })
    await expect(call(mount, 31)).rejects.toMatchObject({ code: 'mount_path_conflict', status: 409 })
    expect(await readFile(join(mount, 'README.md'), 'utf8')).toBe('tracked by primary\n')
    expect(await readFile(join(mount, 'notes-untracked.md'), 'utf8')).toBe('untracked\n')
    // 目标是文件 / symlink 同样拒绝。
    await expect(call(secret, 32)).rejects.toMatchObject({ code: 'mount_path_conflict' })
    expect(await readFile(secret, 'utf8')).toBe('-----BEGIN-----\n')
    await mkdir(join(tmp, 'link-target'), { recursive: true })
    await writeFile(join(tmp, 'link-target', 'keep.txt'), 'keep')
    const link = join(tmp, 'primary-worktree', 'linked')
    await symlink(join(tmp, 'link-target'), link)
    await expect(call(link, 33)).rejects.toMatchObject({ code: 'mount_path_conflict' })
    expect(await readFile(join(tmp, 'link-target', 'keep.txt'), 'utf8')).toBe('keep')
    // 空目录：允许创建。
    const empty = join(tmp, 'primary-worktree', 'empty-mount')
    await mkdir(empty, { recursive: true })
    const created = await call(empty, 34)
    expect(created.reused).toBe(false)
    expect(await isWorktree(repo, empty)).toBe(true)
    expect(await git(empty, ['status', '--porcelain'])).toBe('')
    // 本仓库自己的旧 worktree：复用，不报冲突。
    const again = await call(empty, 34)
    expect(again.reused).toBe(true)
    expect(again.path).toBe(empty)
  })

  it('审查 R2-3：sibling 布局的管理目录残留（不是本仓库 worktree）同样 mount_path_conflict 且绝不 rm，但指引按布局给（不再让改 mountPath）', async () => {
    const sibling = join(wtRoot, 'p1', 't-41', 'sub')
    await mkdir(sibling, { recursive: true })
    await writeFile(join(sibling, 'leftover.txt'), 'leftover\n')
    const nested = join(tmp, 'primary-worktree', 'nested-mount')
    await mkdir(nested, { recursive: true })
    await writeFile(join(nested, 'keep.txt'), 'keep\n')
    await expect(
      ensureWorktree({ repoPath: repo, projectId: 'p1', ticketNumber: 41, worktreesRoot: wtRoot, path: sibling, pathLayout: 'sibling' }),
    ).rejects.toMatchObject({ code: 'mount_path_conflict', status: 409, message: expect.stringMatching(/残留.*手动删除/s) })
    // 不传 pathLayout 按 nested 给文案；nested 下改 mountPath 是有效的修复路径。
    await expect(ensureWorktree({ repoPath: repo, projectId: 'p1', ticketNumber: 42, worktreesRoot: wtRoot, path: nested })).rejects.toMatchObject({
      code: 'mount_path_conflict',
      message: expect.stringContaining('mountPath'),
    })
    await expect(
      ensureWorktree({ repoPath: repo, projectId: 'p1', ticketNumber: 43, worktreesRoot: wtRoot, path: nested, pathLayout: 'nested' }),
    ).rejects.toMatchObject({ message: expect.stringContaining('layout=sibling') })
    // 绝不 rm：残留目录里的文件原样。
    expect(await readFile(join(sibling, 'leftover.txt'), 'utf8')).toBe('leftover\n')
    expect(await readFile(join(nested, 'keep.txt'), 'utf8')).toBe('keep\n')
    expect(await isWorktree(repo, sibling)).toBe(false)
  })

  it('removeWorktree 清掉目录与分支', async () => {
    const a = await ensureWorktree({ repoPath: repo, projectId: 'p1', ticketNumber: 4, worktreesRoot: wtRoot })
    await removeWorktree(repo, a.path, a.branch)
    expect(await isWorktree(repo, a.path)).toBe(false)
    expect(await git(repo, ['branch', '--list', a.branch])).toBe('')
  })

  it('锁文件被共用 git dir 的 info/exclude 排除，不会进 diff', async () => {
    const a = await ensureWorktree({ repoPath: repo, projectId: 'p1', ticketNumber: 5, worktreesRoot: wtRoot })
    const common = await git(repo, ['rev-parse', '--git-common-dir'])
    const exclude = await (await import('node:fs/promises')).readFile(join(repo, common, 'info', 'exclude'), 'utf8')
    expect(exclude).toContain('/.alflow-lock')
    await writeFile(join(a.path, 'x.txt'), 'x')
    await git(a.path, ['add', '.'])
    await git(a.path, ['commit', '-q', '-m', 'x'])
    expect(await git(a.path, ['status', '--porcelain'])).toBe('')
    expect(await git(a.path, ['ls-files'])).not.toContain('.alflow-lock')
  })

  it('acceptance 模式 pre-commit 拒绝提交，切换到 execution 后才允许', async () => {
    const a = await ensureWorktree({
      repoPath: repo,
      projectId: 'p1',
      ticketNumber: 12,
      worktreesRoot: wtRoot,
      repositoryMode: 'acceptance',
    })
    await writeFile(join(a.path, 'acceptance-change.txt'), 'x\n')
    await git(a.path, ['add', '.'])
    await expect(git(a.path, ['commit', '-q', '-m', 'should fail'])).rejects.toThrow(/验收模式.*不能 git commit/)
    await setWorktreePolicy(repo, a.path, 'execution')
    await git(a.path, ['commit', '-q', '-m', 'after takeover'])
    expect(await git(a.path, ['log', '-1', '--pretty=%s'])).toBe('after takeover')
  })

  it('仓库不存在时抛 git_failed', async () => {
    await expect(
      ensureWorktree({ repoPath: join(tmp, 'nope'), projectId: 'p', ticketNumber: 1, worktreesRoot: wtRoot }),
    ).rejects.toBeInstanceOf(WorktreeError)
  })

  it('跨卷回退：完整复制后 repair，保留脏文件并移除源目录', async () => {
    const a = await ensureWorktree({ repoPath: repo, projectId: 'p1', ticketNumber: 11, worktreesRoot: wtRoot })
    await writeFile(join(a.path, 'a.txt'), 'changed\n')
    await writeFile(join(a.path, 'untracked.txt'), 'keep\n')
    const moved = join(tmp, 'other-volume', 'p1', 't-11')
    expect(await moveWorktree(repo, a.path, moved, { forceCopyRepair: true })).toBe('copy-repair')
    expect(existsSync(a.path)).toBe(false)
    expect(await git(moved, ['status', '--short'])).toContain('M a.txt')
    expect(await git(moved, ['status', '--short'])).toContain('?? untracked.txt')
    expect(await isWorktree(repo, moved)).toBe(true)
  })
})

describe('syncBaseBranch / prepareWorktree 的远程基线', () => {
  /** 建一个 bare 远程，并推一个 main 提交；返回远程工作副本路径和 commit。 */
  async function makeRemote() {
    const bare = join(tmp, 'remote.git')
    await git(tmp, ['init', '-q', '--bare', bare])
    const work = join(tmp, 'remote-work')
    await git(tmp, ['clone', '-q', bare, work])
    await git(work, ['checkout', '-q', '-b', 'main'])
    await git(work, ['config', 'user.email', 't@t'])
    await git(work, ['config', 'user.name', 't'])
    await writeFile(join(work, 'remote.txt'), 'remote\n')
    await git(work, ['add', '.'])
    await git(work, ['commit', '-q', '-m', 'remote init'])
    await git(work, ['push', '-q', 'origin', 'main'])
    await git(repo, ['remote', 'add', 'origin', bare])
    return { bare, work, commit: await git(work, ['rev-parse', 'HEAD']) }
  }

  it('有 origin 且 fetch 成功：基线用 origin/main，不改本地 main', async () => {
    const { commit } = await makeRemote()
    const localBefore = await git(repo, ['rev-parse', 'main'])
    const r = await syncBaseBranch(repo, 'main')
    expect(r).toMatchObject({ source: 'origin', ref: 'origin/main', commit })
    expect(await git(repo, ['rev-parse', 'main'])).toBe(localBefore)
  })

  it('没有 origin：回退本地基线并给 warning', async () => {
    const r = await syncBaseBranch(repo, 'main')
    expect(r.source).toBe('local')
    expect(r.ref).toBe('main')
    expect(r.warning).toMatch(/没有配置 origin/)
  })

  it('prepareWorktree 默认 syncBase=true，任务分支从远程最新 commit 创建', async () => {
    const { commit } = await makeRemote()
    await expect(service.prepareWorktree(ticketId, wtRoot)).rejects.toMatchObject({ code: 'base_branch_stale' })
    const r = await service.prepareWorktree(ticketId, wtRoot, { allowStaleBase: true })
    expect(r.baseSource).toBe('origin')
    expect(r.syncWarning).toMatch(/落后/)
    expect(await git(r.ticket.worktree!.path, ['rev-parse', 'HEAD'])).toBe(commit)
    // 本地 main 不动
    expect(await git(repo, ['rev-parse', 'main'])).not.toBe(commit)
  })

  it('prepareWorktree(syncBase=false) 用本地基线', async () => {
    await makeRemote()
    const r = await service.prepareWorktree(ticketId, wtRoot, { syncBase: false })
    expect(r.baseSource).toBe('local')
    expect(await git(r.ticket.worktree!.path, ['rev-parse', 'HEAD'])).toBe(await git(repo, ['rev-parse', 'main']))
  })

  it('fromBranch 从远端任务分支继续，并校验固定 headCommit', async () => {
    const { work } = await makeRemote()
    await git(work, ['checkout', '-q', '-b', 'alflow/t-1'])
    await writeFile(join(work, 'from-b.txt'), 'from B\n')
    await git(work, ['add', '.'])
    await git(work, ['commit', '-q', '-m', 'handoff'])
    await git(work, ['push', '-q', '-u', 'origin', 'alflow/t-1'])
    const head = await git(work, ['rev-parse', 'HEAD'])
    const r = await service.prepareWorktree(ticketId, wtRoot, {
      syncBase: false,
      fromBranch: 'alflow/t-1',
      expectedCommit: head,
      confirmSetup: true,
    })
    expect(r.baseSource).toBe('origin')
    expect(r.ticket.worktree?.branch).toBe('alflow/t-1')
    expect(await git(r.ticket.worktree!.path, ['rev-parse', 'HEAD'])).toBe(head)
  })

  it('fromBranch 的远端 head 与 expectedCommit 不一致时拒绝', async () => {
    const { work } = await makeRemote()
    await git(work, ['checkout', '-q', '-b', 'alflow/t-1'])
    await writeFile(join(work, 'wrong.txt'), 'x\n')
    await git(work, ['add', '.'])
    await git(work, ['commit', '-q', '-m', 'handoff'])
    await git(work, ['push', '-q', 'origin', 'alflow/t-1'])
    await expect(
      service.prepareWorktree(ticketId, wtRoot, {
        syncBase: false,
        fromBranch: 'alflow/t-1',
        expectedCommit: '0000000000000000000000000000000000000000',
        confirmSetup: true,
      }),
    ).rejects.toMatchObject({ code: 'remote_head_mismatch' })
  })

  it('fetch 失败（远程不可达）：回退本地并带 syncWarning，不阻塞任务', async () => {
    await git(repo, ['remote', 'add', 'origin', join(tmp, 'nope.git')])
    const r = await service.prepareWorktree(ticketId, wtRoot)
    expect(r.baseSource).toBe('local')
    expect(r.syncWarning).toMatch(/拉取 origin\/main 失败/)
    expect(r.ticket.worktree?.path).toBeTruthy()
  })
})

describe('service.prepareWorktree', () => {
  it('未显式指定根目录时默认落到仓库 workspace 内，可直接被 DSH workspace-write 使用', async () => {
    const r = await service.prepareWorktree(ticketId)
    expect(r.ticket.worktree?.path).toBe(
      join(repo, '.dsh-worktrees', 'alflow-workbench', projectId, 't-1'),
    )
    expect(await git(repo, ['status', '--short'])).toBe('')
  })

  it('回填 ticket.worktree，第二次复用；dispatch 的 outputContract.dir 指向 worktree', async () => {
    const r1 = await service.prepareWorktree(ticketId, wtRoot)
    expect(r1.reused).toBe(false)
    expect(r1.ticket.worktree).toMatchObject({ branch: 'alflow/t-1', base: 'main' })
    expect(r1.ticket.worktree?.path).toContain('worktrees')
    const r2 = await service.prepareWorktree(ticketId, wtRoot)
    expect(r2.reused).toBe(true)
    const d = await service.dispatch({ ticketId, nodeId: 'todo' })
    expect(d.task.outputContract.dir).toBe(r1.ticket.worktree?.path)
    const { state } = await service.read()
    expect(state.tickets.find((ticket) => ticket.id === ticketId)?.executionState).toBe('running')
    expect(state.activities.filter((a) => a.type === 'worktree')).toHaveLength(2)
  })

  it('项目没绑仓库 → repo_not_set', async () => {
    const p = await service.createProject({ name: '无仓库' })
    const t = await service.createTicket({ projectId: p.id, title: 'x' })
    await expect(service.prepareWorktree(t.id, wtRoot)).rejects.toMatchObject({ code: 'repo_not_set' })
  })

  it('updateProject 能改仓库与基线分支', async () => {
    const p = await service.updateProject({ id: projectId, repoPath: '/other/repo', baseBranch: 'develop' })
    expect(p.repoPath).toBe('/other/repo')
    expect(p.baseBranch).toBe('develop')
  })

  it('项目级 worktreesRoot：新 worktree 落到指定根；相对路径与主仓库同路径拒绝', async () => {
    const target = join(tmp, 'DS', 'worktrees')
    const p = await service.updateProject({ id: projectId, worktreesRoot: target })
    expect(p.worktreesRoot).toBe(target)
    const r = await service.prepareWorktree(ticketId, wtRoot)
    expect(r.ticket.worktree?.path).toBe(join(target, projectId, 't-1'))
    expect(existsSync(r.ticket.worktree!.path)).toBe(true)
    await expect(service.updateProject({ id: projectId, worktreesRoot: 'relative/path' })).rejects.toMatchObject({
      code: 'invalid_worktrees_root',
    })
    await expect(service.updateProject({ id: projectId, worktreesRoot: repo })).rejects.toMatchObject({
      code: 'invalid_worktrees_root',
    })
  })

  it('仓库内 worktree 根自动写入共用 git exclude，不污染主仓状态', async () => {
    const internalRoot = join(repo, '.dsh-worktrees', 'alflow-workbench')
    const r = await ensureWorktree({
      repoPath: repo,
      baseBranch: 'main',
      projectId: 'p-internal',
      ticketNumber: 18,
      worktreesRoot: internalRoot,
    })
    expect(r.path).toBe(join(internalRoot, 'p-internal', 't-18'))
    expect(await git(repo, ['status', '--short'])).toBe('')
    const exclude = await readFile(join(repo, '.git', 'info', 'exclude'), 'utf8')
    expect(exclude).toContain('/.dsh-worktrees/alflow-workbench')
  })

  it('migrateProjectWorktrees：移动已登记 worktree、更新票路径并保留脏文件', async () => {
    const prepared = await service.prepareWorktree(ticketId, wtRoot)
    const from = prepared.ticket.worktree!.path
    await writeFile(join(from, 'a.txt'), 'dirty\n')
    await writeFile(join(from, 'untracked.txt'), 'keep\n')
    const target = join(tmp, 'DS', 'worktrees')
    await service.updateProject({ id: projectId, worktreesRoot: target })

    const report = await service.migrateProjectWorktrees(projectId)
    const to = join(target, projectId, 't-1')
    expect(report.moved).toHaveLength(1)
    expect(report.moved[0]).toMatchObject({ ticketId, from, to })
    expect(report.failed).toEqual([])
    expect(existsSync(from)).toBe(false)
    expect(await git(to, ['status', '--short'])).toContain('M a.txt')
    expect(await git(to, ['status', '--short'])).toContain('?? untracked.txt')
    expect((await service.read()).state.tickets.find((t) => t.id === ticketId)?.worktree?.path).toBe(to)
    expect(await git(repo, ['worktree', 'list'])).toContain(to)
  })
})
