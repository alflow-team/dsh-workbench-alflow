// 每票一个 worktree：分支 alflow/t-<number>，路径 <root>/<projectId>/t-<number>。
// host 创建并作为编排会话 cwd；不让 agent 自己 create_worktree。
// 锁文件记录 owner/pid，pid 不活就视为陈旧锁可接管。

import { execFile } from 'node:child_process'
import { chmod, cp, lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export class WorktreeError extends Error {
  constructor(
    message: string,
    readonly code = 'worktree_error',
    readonly status = 422,
  ) {
    super(message)
    this.name = 'WorktreeError'
  }
}

export interface WorktreeRef {
  path: string
  branch: string
  base: string
}

export interface EnsureOptions {
  repoPath: string
  baseBranch?: string
  /** 跨设备交接：从 origin 上已有的任务分支继续。 */
  fromBranch?: string
  /** 期望的远端 commit；不匹配时拒绝复用/创建，避免从错误点继续。 */
  expectedCommit?: string
  /** local=本机原模式；acceptance=可读/可构建但 pre-commit 禁止提交；execution=正式接手后。 */
  repositoryMode?: 'local' | 'acceptance' | 'execution'
  projectId: string
  ticketNumber: number
  worktreesRoot: string
  /**
   * P1-7 多仓库：显式指定 worktree 路径（嵌套布局 = 主 worktree 内的 <mountPath>）。
   * 给了就不再按 <worktreesRoot>/<projectId>/t-<n> 拼，也不写 worktreesRoot 的 exclude（由调用方按需写）。
   */
  path?: string
  /**
   * 显式 path 的布局：nested = 主 worktree 内的挂载目录；sibling = 管理目录下**与主 worktree 并列**
   * （<root>/<pid>/t-<n>-<repoId>，#9 D1：旧实现建在主 worktree 内且不写主仓 exclude，会被 git add -A 卷成 gitlink）。
   * 只影响冲突文案。
   */
  pathLayout?: 'nested' | 'sibling'
}

export interface EnsureResult extends WorktreeRef {
  reused: boolean
}

const LOCK_FILE = '.alflow-lock'

/**
 * #59 审查 r2（B3）：同一个进程里的 prepare / 复用也属于「正在使用这个 worktree」，
 * 不能因为 pid === process.pid 就当没锁。这里登记进程内正在使用的 worktree 路径（canonical）。
 */
const activeWorktrees = new Map<string, number>()
/**
 * 宿主 prepare 时写进 worktree 的锁 pid 就是自己；只有「刚写入」的锁才代表还在使用。
 * 陈旧的同进程锁（正常终态票）不能永远挡住 GC，否则删过一次之后再也清不掉。
 */
const LOCK_FRESH_MS = 10 * 60_000

async function worktreeCanonicalKey(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return resolve(path)
  }
}

async function git(cwd: string, args: string[], timeoutMs?: number): Promise<string> {
  try {
    const { stdout } = await run('git', args, { cwd, maxBuffer: 8 * 1024 * 1024, ...(timeoutMs ? { timeout: timeoutMs } : {}) })
    return stdout.trim()
  } catch (error) {
    const e = error as { stderr?: string; stdout?: string; message?: string }
    throw new WorktreeError((e.stderr || e.stdout || e.message || 'git 命令失败').trim().slice(0, 500), 'git_failed', 422)
  }
}

export interface SyncBaseResult {
  /** 给 `git worktree add` 用的基线：origin/<base> 或本地分支名。 */
  ref: string
  source: 'origin' | 'local'
  commit?: string
  /** 本地 base 分支当前提交；用于判断远端是否落后。 */
  localCommit?: string
  /** origin/<base> 落后本地 base；此时新 worktree 会从旧代码开始。 */
  stale?: boolean
  /** P2-12：本地 base 落后 origin/<base> 的提交数（>0 时 warning 里会提示）。 */
  remoteAhead?: number
  warning?: string
}

/**
 * 任务前同步基线：只 fetch，不改用户本地分支。
 * 有 origin 且 fetch 成功 → 任务 worktree 从 origin/<base> 创建；否则回退本地 base 并带 warning。
 */
export async function syncBaseBranch(repoPath: string, baseBranch: string, options: { timeoutMs?: number } = {}): Promise<SyncBaseResult> {
  const remote = await git(repoPath, ['remote', 'get-url', 'origin']).catch(() => undefined)
  if (!remote) return { ref: baseBranch, source: 'local', warning: '没有配置 origin，使用本地基线。' }
  try {
    await git(
      repoPath,
      ['fetch', '--quiet', 'origin', `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`],
      options.timeoutMs ?? 60_000,
    )
  } catch (error) {
    return { ref: baseBranch, source: 'local', warning: `拉取 origin/${baseBranch} 失败，使用本地基线：${(error as Error).message}` }
  }
  const commit = await git(repoPath, ['rev-parse', '--verify', '--quiet', `origin/${baseBranch}`]).catch(() => undefined)
  if (!commit) return { ref: baseBranch, source: 'local', warning: `origin/${baseBranch} 不存在，使用本地基线。` }
  const localCommit = await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${baseBranch}`]).catch(() => undefined)
  let remoteAhead: number | undefined
  if (localCommit) {
    const counts = await git(repoPath, ['rev-list', '--left-right', '--count', `${commit}...${localCommit}`]).catch(() => undefined)
    if (counts) {
      const [remoteAheadCount, localAhead] = counts.split(/\s+/).map(Number)
      remoteAhead = remoteAheadCount ?? 0
      if ((localAhead ?? 0) > 0) {
        return {
          ref: `origin/${baseBranch}`,
          source: 'origin',
          commit,
          localCommit,
          remoteAhead,
          stale: true,
          warning:
            `origin/${baseBranch} 落后本地 ${baseBranch} ${localAhead} 个提交` +
            (remoteAhead ? `，且远端另有 ${remoteAhead} 个提交（已分叉）` : '') +
            '；先 push/fast-forward，否则新 worktree 会从旧代码开始。',
        }
      }
    }
  }
  // P2-12：worktree 从最新 origin 开始，但本地 main 落后时要提示（远端有新版本发布过）。
  const behindWarning = remoteAhead && remoteAhead > 0
    ? `本地 ${baseBranch} 落后 ${remoteAhead} 个提交（origin/${baseBranch} 有新版本发布；任务 worktree 已从 origin 最新开始，本地 ${baseBranch} 需要时请 fast-forward）`
    : undefined
  return { ref: `origin/${baseBranch}`, source: 'origin', commit, localCommit, remoteAhead, ...(behindWarning ? { warning: behindWarning } : {}) }
}

/**
 * 把锁文件排除出版本控制。必须写进共用 git dir 的 info/exclude：
 * linked worktree 私有 gitdir 下的 exclude 不生效（AlFlow 企业版踩过同一个坑）。
 */
/** 向共用 git dir 的 info/exclude 逐 pattern 追加（缺失才写），目录与 symlink 都要覆盖（无尾斜杠）。 */
export async function excludePaths(repoPath: string, patterns: string[]): Promise<void> {
  const gitCommonDir = await git(repoPath, ['rev-parse', '--git-common-dir'])
  const commonDir = isAbsolute(gitCommonDir) ? gitCommonDir : join(repoPath, gitCommonDir)
  await mkdir(join(commonDir, 'info'), { recursive: true })
  const exclude = join(commonDir, 'info', 'exclude')
  let current = ''
  try {
    current = await readFile(exclude, 'utf8')
  } catch {
    /* 不存在就新建 */
  }
  const lines = current.split('\n')
  const missing = patterns.map((p) => `/${p}`).filter((line) => !lines.includes(line))
  if (missing.length) {
    await writeFile(exclude, `${current}${current.endsWith('\n') || current === '' ? '' : '\n'}${missing.join('\n')}\n`, 'utf8')
  }
}

async function excludeLockFile(repoPath: string): Promise<void> {
  await excludePaths(repoPath, [LOCK_FILE, '.alflow-policy.json', '.alflow-hooks'])
}

async function configureRepositoryPolicy(path: string, mode: 'local' | 'acceptance' | 'execution'): Promise<void> {
  // 本地模式保持原有 Git 行为：不创建策略文件，也不接管用户的 core.hooksPath。
  if (mode === 'local') return
  await writeFile(join(path, '.alflow-policy.json'), `${JSON.stringify({ mode, updatedAt: Date.now() }, null, 2)}\n`, 'utf8')
  const hooksDir = join(path, '.alflow-hooks')
  await mkdir(hooksDir, { recursive: true })
  const hook = join(hooksDir, 'pre-commit')
  await writeFile(
    hook,
    `#!/bin/sh
policy="$PWD/.alflow-policy.json"
if [ -f "$policy" ] && grep -q '"mode"[[:space:]]*:[[:space:]]*"acceptance"' "$policy"; then
  echo "AlFlow: 当前任务仍在验收模式，尚未接手，不能 git commit。" >&2
  echo "AlFlow: 请把问题返回 A 修改，或先完成正式 handoff / takeover。" >&2
  exit 1
fi
`,
    { encoding: 'utf8', mode: 0o755 },
  )
  await chmod(hook, 0o755).catch(() => undefined)
  await git(path, ['config', 'extensions.worktreeConfig', 'true'])
  await git(path, ['config', '--worktree', 'core.hooksPath', '.alflow-hooks'])
}

export async function setWorktreePolicy(
  repoPath: string,
  path: string,
  mode: 'local' | 'acceptance' | 'execution',
): Promise<void> {
  if (!(await isWorktree(repoPath, path))) throw new WorktreeError(`不是已登记的 worktree：${path}`, 'worktree_not_registered', 409)
  // handoff 直接 materialize 的 worktree 不一定走过 ensureWorktree；切策略前补一次 exclude，
  // 否则 .alflow-policy.json / .alflow-hooks 会显示为未跟踪文件，下一次交接被误判为 dirty。
  await excludeLockFile(repoPath)
  await configureRepositoryPolicy(path, mode)
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function readLock(path: string): Promise<{ owner?: string; pid?: number } | undefined> {
  try {
    return JSON.parse(await readFile(join(path, LOCK_FILE), 'utf8')) as { owner?: string; pid?: number }
  } catch {
    return undefined
  }
}

/**
 * 审查 F1（P1-7）：显式 `path` 不在本系统管理的 <worktreesRoot>/<pid>/t-<n> 下，而是调用方指定的目录
 * （嵌套布局 = 主 worktree 里的 <mountPath>；sibling 布局 = 管理目录下与主 worktree 并列的 <root>/<pid>/t-<n>-<repoId>）。
 * 里面可能是主仓库的已跟踪文件或用户文件，下面的 `rm(path, { recursive, force })` 绝不能碰到它们：
 * 只有「不存在」或「空目录」才允许创建，非空目录 / 文件 / symlink 一律拒绝（mount_path_conflict）。
 * 审查 R2-3：sibling 布局的残留目录（worktree 损坏 + prune 后）同样走这条保护，但指引按布局给——
 * sibling 下改 mountPath 没有用。
 */
async function assertExplicitPathReplaceable(path: string, layout: 'nested' | 'sibling' = 'nested'): Promise<void> {
  const present = await lstat(path).catch(() => undefined)
  // 不存在：直接创建。空目录：git worktree add 接受，下面的 rm 也会清掉它。
  if (!present) return
  const emptyDir = present.isDirectory() && (await readdir(path).then((entries) => entries.length === 0).catch(() => false))
  if (!emptyDir) {
    throw new WorktreeError(
      `目标路径 ${path} 已存在且不是本仓库的 worktree；为避免删除已有文件已拒绝在此创建。` +
        (layout === 'sibling'
          ? '该目录位于本系统管理的 worktree 目录下（可能是上次 worktree 损坏或被 prune 后的残留）：请先确认里面没有需要保留的文件并手动删除，再重新准备环境。'
          : '请先手动确认并移走该目录，或为该仓库设置不冲突的 mountPath / 改用 layout=sibling。'),
      'mount_path_conflict',
      409,
    )
  }
}

/** 判断目录是否是一个已注册的 git worktree（而不是普通目录）。 */
export async function isWorktree(repoPath: string, path: string): Promise<boolean> {
  // git 打印的是解析后的真实路径（macOS 的 /var → /private/var），比较前先 realpath。
  let target = path
  try {
    target = await realpath(path)
  } catch {
    /* 目录不存在：不是 worktree */
  }
  const list = await git(repoPath, ['worktree', 'list', '--porcelain'])
  return list.split('\n').some((line) => line.startsWith('worktree ') && line.slice('worktree '.length) === target)
}

/** 按 branch 找已登记的 worktree 路径（worktree 可能在非默认目录，比如手工建的 .dsh-worktrees/t85）。 */
export async function worktreePathForBranch(repoPath: string, branch: string): Promise<string | undefined> {
  const list = await git(repoPath, ['worktree', 'list', '--porcelain'])
  let currentPath = ''
  for (const line of list.split('\n')) {
    if (line.startsWith('worktree ')) currentPath = line.slice('worktree '.length)
    else if (line.trim() === `branch refs/heads/${branch}`) return currentPath
  }
  return undefined
}

/**
 * 迁移一个已注册的 linked worktree。同一文件系统优先走 `git worktree move`；
 * 跨卷时 Git 会报 Cross-device link，改为完整复制后 `worktree repair`，最后删除旧目录。
 * 复制保留未提交修改、未跟踪文件、符号链接和时间戳；修复失败会清理新副本并恢复旧登记。
 */
export async function moveWorktree(
  repoPath: string,
  oldPath: string,
  newPath: string,
  options: { forceCopyRepair?: boolean } = {},
): Promise<'git' | 'copy-repair'> {
  const from = resolve(oldPath)
  const to = resolve(newPath)
  if (from === to) return 'git'
  if (await isWorktree(repoPath, to)) return 'git'
  if (!(await isWorktree(repoPath, from))) {
    throw new WorktreeError(`源目录未注册为 worktree：${oldPath}`, 'worktree_not_registered', 409)
  }
  if (await realpath(to).catch(() => undefined)) {
    throw new WorktreeError(`目标目录已存在：${newPath}`, 'worktree_target_exists', 409)
  }

  await mkdir(dirname(to), { recursive: true })
  if (!options.forceCopyRepair) {
    try {
      await git(repoPath, ['worktree', 'move', from, to])
      return 'git'
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/Cross-device link/i.test(message)) throw error
    }
  }

  const oldHead = await git(from, ['rev-parse', 'HEAD'])
  try {
    await cp(from, to, {
      recursive: true,
      force: false,
      errorOnExist: true,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    })
    await git(repoPath, ['worktree', 'repair', to])
    if (!(await isWorktree(repoPath, to))) {
      throw new WorktreeError(`迁移后仍找不到 worktree 登记：${newPath}`, 'worktree_move_failed', 500)
    }
    const newHead = await git(to, ['rev-parse', 'HEAD'])
    if (newHead !== oldHead) {
      throw new WorktreeError(`迁移前后 HEAD 不一致：${oldHead} → ${newHead}`, 'worktree_move_failed', 500)
    }
  } catch (error) {
    await rm(to, { recursive: true, force: true }).catch(() => undefined)
    await git(repoPath, ['worktree', 'repair', from]).catch(() => undefined)
    throw error
  }

  // repair 已把 Git 登记切到新路径。这里即使清理失败，也不能回滚新目录，否则会丢数据。
  await rm(from, { recursive: true, force: false })
  return 'copy-repair'
}

/**
 * 确保任务的 worktree 存在：已存在则复用（同票共享所有节点/重试/fix），否则基于 base 创建。
 * 锁：同票复用不受锁影响；不同 owner 且 pid 存活时拒绝（同票串行，跨票并行）。
 */
export async function ensureWorktree(opts: EnsureOptions): Promise<EnsureResult> {
  const taken: string[] = []
  const mark = async (path: string): Promise<void> => {
    const key = await worktreeCanonicalKey(path)
    if (taken.includes(key)) return
    taken.push(key)
    activeWorktrees.set(key, (activeWorktrees.get(key) ?? 0) + 1)
  }
  await mark(opts.path ?? join(opts.worktreesRoot, opts.projectId, `t-${opts.ticketNumber}`))
  try {
    return await ensureWorktreeInner(opts, mark)
  } finally {
    for (const key of taken) {
      const next = (activeWorktrees.get(key) ?? 1) - 1
      if (next <= 0) activeWorktrees.delete(key)
      else activeWorktrees.set(key, next)
    }
  }
}

async function ensureWorktreeInner(opts: EnsureOptions, markActive: (path: string) => Promise<void>): Promise<EnsureResult> {
  const { repoPath, projectId, ticketNumber } = opts
  const branch = `alflow/t-${ticketNumber}`
  const path = opts.path ? resolve(opts.path) : join(opts.worktreesRoot, projectId, `t-${ticketNumber}`)
  // 项目内 worktree 根必须先从主仓状态忽略，否则 git status / 合并门禁会把整棵
  // worktree 当成未跟踪文件。用共用 git dir 的 info/exclude，linked worktree 同样生效。
  // 显式 path（多仓库嵌套布局）时由调用方决定写哪条 exclude。
  if (!opts.path) {
    const relativeRoot = relative(resolve(repoPath), resolve(opts.worktreesRoot)).replace(/\\/g, '/')
    if (relativeRoot && !relativeRoot.startsWith('../') && relativeRoot !== '..' && !isAbsolute(relativeRoot)) {
      await excludePaths(repoPath, [relativeRoot])
    }
  }
  await mkdir(dirname(path), { recursive: true })

  let base = opts.baseBranch || (await git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']))
  let expected = opts.expectedCommit?.trim() || undefined
  if (opts.fromBranch) {
    const fromBranch = opts.fromBranch.trim()
    if (!fromBranch || fromBranch.startsWith('-') || /[\s~^:?*\\]/.test(fromBranch)) {
      throw new WorktreeError(`远端分支名不合法：${opts.fromBranch}`, 'invalid_branch', 422)
    }
    await git(
      repoPath,
      ['fetch', '--quiet', 'origin', `+refs/heads/${fromBranch}:refs/remotes/origin/${fromBranch}`],
      60_000,
    )
    base = await git(repoPath, ['rev-parse', '--verify', `refs/remotes/origin/${fromBranch}`])
    if (expected) {
      const resolvedExpected = await git(repoPath, ['rev-parse', '--verify', `${expected}^{commit}`]).catch(() => undefined)
      if (!resolvedExpected || resolvedExpected !== base) {
        throw new WorktreeError(
          `远端分支 ${fromBranch} 的 HEAD 是 ${base.slice(0, 12)}，期望 ${(resolvedExpected || expected).slice(0, 12)}；拒绝从错误提交继续。`,
          'remote_head_mismatch',
          409,
        )
      }
      expected = resolvedExpected
    }
  }
  const existing = await isWorktree(repoPath, path)
  if (existing) {
    if (expected) {
      const head = await git(path, ['rev-parse', 'HEAD'])
      if (head !== expected) {
        throw new WorktreeError(
          `已有 worktree HEAD 是 ${head.slice(0, 12)}，期望 ${expected.slice(0, 12)}；请先处理未提交工作或重新交接。`,
          'worktree_head_mismatch',
          409,
        )
      }
    }
    await writeFile(join(path, LOCK_FILE), JSON.stringify({ owner: `t-${ticketNumber}`, pid: process.pid, at: Date.now() }))
    await configureRepositoryPolicy(path, opts.repositoryMode ?? 'local')
    return { path, branch, base, reused: true }
  }
  // 分支已经登记在别的 worktree（手工建的 .dsh-worktrees/t85 等）：直接复用那个目录。
  const existingByBranch = await worktreePathForBranch(repoPath, branch)
  if (existingByBranch) {
    if (expected) {
      const head = await git(existingByBranch, ['rev-parse', 'HEAD'])
      if (head !== expected) {
        throw new WorktreeError(
          `任务分支已登记在 ${existingByBranch}，但 HEAD 是 ${head.slice(0, 12)}，期望 ${expected.slice(0, 12)}。`,
          'worktree_head_mismatch',
          409,
        )
      }
    }
    await markActive(existingByBranch)
    await writeFile(join(existingByBranch, LOCK_FILE), JSON.stringify({ owner: `t-${ticketNumber}`, pid: process.pid, at: Date.now() }))
    await configureRepositoryPolicy(existingByBranch, opts.repositoryMode ?? 'local')
    return { path: existingByBranch, branch, base, reused: true }
  }

  const lock = await readLock(path)
  if (lock?.owner && lock.owner !== `t-${ticketNumber}` && typeof lock.pid === 'number' && pidAlive(lock.pid)) {
    throw new WorktreeError(`worktree 正被 ${lock.owner}（pid ${lock.pid}）使用。`, 'worktree_locked', 409)
  }

  // 缺省路径只可能是本系统自己留下的陈旧目录；显式路径（嵌套 / sibling 布局）里可能有别人的文件，先确认可替换。
  if (opts.path) await assertExplicitPathReplaceable(path, opts.pathLayout ?? 'nested')
  await rm(path, { recursive: true, force: true })
  const branchExists = await git(repoPath, ['rev-parse', '--verify', '--quiet', branch])
    .then(() => true)
    .catch(() => false)
  if (branchExists) {
    if (opts.fromBranch) {
      const localCommit = await git(repoPath, ['rev-parse', `refs/heads/${branch}`])
      if (localCommit !== base) {
        const isAncestor = await git(repoPath, ['merge-base', '--is-ancestor', localCommit, base])
          .then(() => true)
          .catch(() => false)
        if (!isAncestor) {
          throw new WorktreeError(
            `本地分支 ${branch} 有尚未推送的提交 ${localCommit.slice(0, 12)}，不能覆盖为远端 ${base.slice(0, 12)}。`,
            'local_branch_diverged',
            409,
          )
        }
        await git(repoPath, ['branch', '-f', branch, base])
      }
    }
    // 分支已存在但还没登记 worktree：基于现有分支建 worktree，不能再用 -b。
    await git(repoPath, ['worktree', 'add', path, branch])
  } else {
    await git(repoPath, ['worktree', 'add', '-b', branch, path, base])
  }
  await excludeLockFile(repoPath)
  if (expected) {
    const head = await git(path, ['rev-parse', 'HEAD'])
    if (head !== expected) {
      await git(repoPath, ['worktree', 'remove', '--force', path]).catch(() => undefined)
      throw new WorktreeError(
        `创建后的 worktree HEAD 是 ${head.slice(0, 12)}，期望 ${expected.slice(0, 12)}。`,
        'worktree_head_mismatch',
        409,
      )
    }
  }
  await writeFile(join(path, LOCK_FILE), JSON.stringify({ owner: `t-${ticketNumber}`, pid: process.pid, at: Date.now() }))
  await configureRepositoryPolicy(path, opts.repositoryMode ?? 'local')
  return { path, branch, base, reused: false }
}

/** 归档/删票时清理 worktree 与分支。force 用于有未提交改动的情况。 */
export async function removeWorktree(repoPath: string, path: string, branch: string, force = true): Promise<void> {
  await rm(join(path, LOCK_FILE), { force: true })
  await git(repoPath, ['worktree', 'remove', ...(force ? ['--force'] : []), path])
  await git(repoPath, ['branch', '-D', branch])
}

/** 目录已经被手工删掉：清掉 git 里的 worktree 登记（prune）再删分支；不 prune 的话分支会因「被 worktree 占用」删不掉。 */
export async function pruneWorktree(repoPath: string, branch: string): Promise<void> {
  await git(repoPath, ['worktree', 'prune'])
  await git(repoPath, ['branch', '-D', branch])
}

/**
 * #59：只删除 worktree 目录，**不动分支**（不执行 git branch -D）。
 * 缺省不带 --force：git 自身会拒绝删除含已修改 / 未跟踪文件的工作区，是 worktreeStatus 之外的第二道防线。
 * 只有调用方明确 force（main 已让用户确认放弃未提交改动）时才传 force=true。
 */
export async function removeWorktreeDir(repoPath: string, path: string, options: { force?: boolean } = {}): Promise<void> {
  await git(repoPath, ['worktree', 'remove', ...(options.force ? ['--force'] : []), path])
}

/** #59：只 prune 悬空 worktree 登记（目录已被手工删 / 已经不存在的场景），不删任何分支。 */
export async function pruneWorktreeRegistrations(repoPath: string): Promise<void> {
  await git(repoPath, ['worktree', 'prune'])
}

/**
 * #59：worktree 是否正被占用（GC 保护态）。
 * - 本进程正在 prepare / 复用它 → 占用（activeWorktrees 登记，与 pid 无关）；
 * - 其它进程写的锁：pid 活着 → 占用；
 * - 同进程写的锁：宿主 prepare 时写的就是自己的 pid，只有「刚写入」的锁才代表仍在使用；
 *   陈旧的同进程锁（终态票）不能永远挡住 GC。
 * 读不到锁 / JSON 不合法 → 不算被占用。
 */
export async function worktreeLockHeld(
  path: string,
  options: { now?: number; freshMs?: number } = {},
): Promise<boolean> {
  if (activeWorktrees.has(await worktreeCanonicalKey(path))) return true
  try {
    const raw = await readFile(join(path, LOCK_FILE), 'utf8')
    const lock = JSON.parse(raw) as { pid?: unknown; at?: unknown }
    const pid = lock?.pid
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false
    if (pid !== process.pid) return pidAlive(pid)
    const now = options.now ?? Date.now()
    const freshMs = options.freshMs ?? LOCK_FRESH_MS
    let at = typeof lock.at === 'number' && Number.isFinite(lock.at) ? lock.at : undefined
    if (at === undefined) at = (await stat(join(path, LOCK_FILE))).mtimeMs
    return at <= now && now - at < freshMs
  } catch {
    return false
  }
}

/**
 * 清理前检查：目录不存在 → missing；`git status --porcelain` 有输出 → dirty（含未跟踪文件；被 exclude 的锁文件不算）。
 * #59 审查 r2（B1）：「被忽略文件」也算需要保留的内容（.env / node_modules / 构建产物 / 本地笔记）。
 * `ignored` 是未提交改动之外的被忽略文件数（不含 .alflow-lock / .alflow-policy.json / .alflow-hooks，
 * 也不含 ignorePaths 传入的路径——例如嵌在主 worktree 里的关联仓 worktree，由它自己的记录单独评估）。
 */
export async function worktreeStatus(
  path: string,
  options: { ignorePaths?: string[] } = {},
): Promise<{ missing: boolean; dirty: boolean; ignored: number }> {
  try {
    await realpath(path)
  } catch {
    return { missing: true, dirty: false, ignored: 0 }
  }
  try {
    const { stdout } = await run(
      'git',
      ['status', '--porcelain', '--untracked-files=normal', '--ignored=matching'],
      { cwd: path, maxBuffer: 8 * 1024 * 1024 },
    )
    const excluded = new Set<string>()
    for (const p of options.ignorePaths ?? []) {
      const rel = relative(path, p).replace(/\\/g, '/').replace(/\/+$/, '')
      if (rel && rel !== '.' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)) excluded.add(rel)
    }
    let dirty = false
    let ignored = 0
    for (const rawLine of String(stdout).split('\n')) {
      const line = rawLine.trimEnd()
      if (!line) continue
      if (!line.startsWith('!! ')) {
        dirty = true
        continue
      }
      const rel = line.slice(3).replace(/^"|"$/g, '').replace(/\/+$/, '')
      const top = rel.split('/')[0]
      if (top === LOCK_FILE || top === '.alflow-policy.json' || top === '.alflow-hooks') continue
      if ([...excluded].some((x) => rel === x || rel.startsWith(`${x}/`))) continue
      ignored += 1
    }
    return { missing: false, dirty, ignored }
  } catch {
    // 目录在但已不是 worktree（.git 文件损坏 / 被手工删掉）：按 missing 处理，允许清掉记录。
    return { missing: true, dirty: false, ignored: 0 }
  }
}

/**
 * #59 审查 r2（S8）：worktree 是否处于 detached HEAD（分支提交不在 refs/heads 上）。
 * 删除这种 worktree 会让只被它引用的提交不可达，GC 前必须跳过。git 其它错误按「不阻塞」处理。
 */
export async function worktreeHeadDetached(path: string): Promise<boolean> {
  try {
    const { stdout } = await run('git', ['symbolic-ref', '--quiet', 'HEAD'], { cwd: path })
    return String(stdout).trim().length === 0
  } catch (error) {
    return (error as { code?: unknown }).code === 1
  }
}

/**
 * M31：worktree 未提交改动摘要（自动续跑指令用）：脏文件数 + 前 5 个路径。
 * 读不到 / 不是 worktree → missing=true（调用方按「未知」展示，不阻塞续跑）。
 */
export async function worktreeDirtyPaths(path: string, limit = 5): Promise<{ missing: boolean; dirty: number; paths: string[] }> {
  try {
    await realpath(path)
  } catch {
    return { missing: true, dirty: 0, paths: [] }
  }
  try {
    const { stdout } = await run('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: path, maxBuffer: 8 * 1024 * 1024 })
    const lines = String(stdout)
      .split('\n')
      .map((line) => line.trimEnd())
      .filter(Boolean)
    return { missing: false, dirty: lines.length, paths: lines.slice(0, Math.max(0, limit)).map((line) => line.slice(3)) }
  } catch {
    return { missing: true, dirty: 0, paths: [] }
  }
}

/**
 * #59：一个目录的磁盘占用（字节）。只统计普通文件、不跟随 symlink 目录；深度上限 12。
 * 目录不存在 / 读不到 → 0（调用方按目录已丢失处理）。
 */
export async function dirDiskUsage(dir: string): Promise<number> {
  let total = 0
  const walk = async (current: string, depth: number): Promise<void> => {
    if (depth > 12) return
    let entries: import('node:fs').Dirent[] = []
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) await walk(full, depth + 1)
      else if (entry.isFile()) {
        try {
          total += (await stat(full)).size
        } catch {
          /* 文件消失忽略 */
        }
      }
    }
  }
  await walk(dir, 0)
  return total
}

/** 磁盘水位（旧口径，保留导出）：返回 worktreesRoot 下各一级目录占用（字节）。 */
export async function worktreeDiskUsage(worktreesRoot: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  let projects: string[] = []
  try {
    projects = await readdir(worktreesRoot)
  } catch {
    return out
  }
  for (const project of projects) out[project] = await dirDiskUsage(join(worktreesRoot, project))
  return out
}
