// P0-3 宿主代提交：节点子代理的文件沙箱以 worktree 为根，而 linked worktree 的真实 gitdir
// 在主仓 .git/worktrees/<t> 下，子代理自己 `git add/commit` 会 index.lock EPERM。
// 该模块由宿主进程执行（不受会话沙箱限制），只提交任务 worktree 内的改动，不 push、不 amend。

import { execFile } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export class CommitWorktreeError extends Error {
  constructor(
    message: string,
    readonly code = 'commit_worktree_error',
    readonly status = 422,
  ) {
    super(message)
    this.name = 'CommitWorktreeError'
  }
}

export interface CommitWorktreeInput {
  /** 任务 worktree 绝对路径；所有路径校验都以它为根。 */
  worktreePath: string
  message: string
  /** 缺省 = worktree 内全部已跟踪改动 + 未忽略的新文件（git add -A）。 */
  paths?: string[]
}

export interface CommitWorktreeResult {
  /** 完整 40 位 commit SHA。 */
  commit: string
  branch: string
  /** 本次提交涉及的文件数。 */
  files: number
}

/** 疑似密钥 / 凭据文件：未显式列入 paths 时拒绝提交。 */
// #9 S-2：direnv 的 `.envrc`（含 `.envrc.local` 等变体）同样能明文带出密钥，原先漏在白名单外。
const SECRET_FILE = /(^|\/)(\.env(\.[^/]*)?|\.envrc(\.[^/]*)?|[^/]*\.(?:pem|key|p12|pfx|jks|keystore)|id_rsa[^/]*|id_dsa[^/]*|id_ecdsa[^/]*|id_ed25519[^/]*|credentials[^/]*\.json|[^/]*\.npmrc|\.netrc|\.pgpass)$/i
/** 进行中的 git 操作标记文件；存在时拒绝提交。 */
const IN_PROGRESS_MARKERS = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG']

export function isSecretPath(path: string): boolean {
  return SECRET_FILE.test(path.replace(/\\/g, '/'))
}

/**
 * 审查 R2-5：密钥文件的「纯删除」不带任何内容，不算泄露——暂存区里已暂存的删除不需要显式列入 paths；
 * 新增 / 修改 / 重命名到密钥路径的条目仍按密钥处理。
 */
function leaksSecret(entry: { path: string; status: string }): boolean {
  return isSecretPath(entry.path) && entry.status !== 'D'
}

/**
 * 审查 F12：密钥文件的拒绝文案。`git commit` 提交的是整个暂存区，所以显式 paths 模式下暂存区里残留的密钥同样会被带走。
 * 审查 R2-5：密钥的纯删除不受限（见 leaksSecret）。
 */
function secretFilesError(paths: string[], explicit: boolean): CommitWorktreeError {
  const list = paths.slice(0, 5).join('、') + (paths.length > 5 ? ' 等' : '')
  return new CommitWorktreeError(
    explicit
      ? `暂存区里有未显式列入 paths 的疑似密钥 / 凭据文件改动（${list}）；git commit 会提交整个暂存区，已拒绝。请先 git restore --staged 移出暂存区，或在 paths 里逐个列出确认要提交的文件（密钥文件的纯删除不受限）。`
      : `改动里含疑似密钥 / 凭据文件（${list}），未显式列入 paths 不会提交；确认要提交请在 paths 里逐个列出（密钥文件的纯删除不受限）。`,
    'secret_file_requires_explicit_path',
    422,
  )
}

/** 解析 `git diff --cached --name-status -z`：返回 [状态, 路径]（重命名 / 拷贝取提交后的新路径）。 */
export function parseNameStatusZ(out: string): Array<{ status: string; path: string }> {
  const entries: Array<{ status: string; path: string }> = []
  const fields = out.split('\0')
  for (let index = 0; index < fields.length; index++) {
    const status = (fields[index] ?? '').trim()
    if (!status) continue
    // -z 下重命名 / 拷贝是 `R100\0旧路径\0新路径\0`（非 -z 才是「新 (旧)」），提交后的路径是新路径。
    const renamed = status[0] === 'R' || status[0] === 'C'
    const path = renamed ? fields[index + 2] : fields[index + 1]
    index += renamed ? 2 : 1
    if (path) entries.push({ status, path })
  }
  return entries
}

async function git(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  try {
    const { stdout } = await run('git', args, {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      ...(Object.keys(env).length ? { env: { ...process.env, ...env } } : {}),
    })
    return stdout
  } catch (error) {
    const e = error as { stderr?: string; stdout?: string; message?: string }
    throw new CommitWorktreeError((e.stderr || e.stdout || e.message || 'git 命令失败').trim().slice(0, 2048), 'git_failed', 422)
  }
}

async function tryGit(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    return await git(cwd, args)
  } catch {
    return undefined
  }
}

/**
 * #30 集成冲突收尾用：当前 worktree 进行中 merge 的 MERGE_HEAD（完整 SHA）；没有进行中的 merge 时返回 undefined。
 * linked worktree 的 MERGE_HEAD 在主仓 gitdir 下，`git rev-parse --git-path` 给出的可能是相对路径。
 */
export async function mergeHeadOf(cwd: string): Promise<string | undefined> {
  const path = await tryGit(cwd, ['rev-parse', '--git-path', 'MERGE_HEAD'])
  const trimmed = path?.trim()
  if (!trimmed) return undefined
  try {
    return (await readFile(isAbsolute(trimmed) ? trimmed : join(cwd, trimmed), 'utf8')).trim() || undefined
  } catch {
    return undefined
  }
}

/**
 * 把用户给的路径收敛成相对 worktree 的规范路径；越界 / 绝对路径指向 worktree 外 / 空路径一律拒绝。
 * 允许绝对路径，但必须落在 worktree 内。
 */
export function normalizeWorktreePaths(worktreePath: string, paths: readonly string[]): string[] {
  const root = resolve(worktreePath)
  const out: string[] = []
  for (const raw of paths) {
    const text = String(raw ?? '').trim()
    if (!text) throw new CommitWorktreeError('paths 含空路径。', 'invalid_path', 422)
    const absolute = isAbsolute(text) ? resolve(text) : resolve(root, text)
    const rel = relative(root, absolute)
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new CommitWorktreeError(`路径越出本票 worktree：${text}`, 'path_outside_worktree', 422)
    }
    // #43 S1-R1：`\` → `/` 后字面名里的 `..\` 变成真正的 `..` 段，必须对归一化结果再复核一次
    // （POSIX 上文件名可以含 `\`，第一道检查把它当成普通字符）。
    const normalized = normalize(rel).replace(/\\/g, '/')
    const recheck = relative(root, resolve(root, normalized))
    if (
      normalized.startsWith('../') ||
      !recheck ||
      recheck === '..' ||
      recheck.startsWith(`..${sep}`) ||
      isAbsolute(recheck)
    ) {
      throw new CommitWorktreeError(`路径越出本票 worktree：${text}`, 'path_outside_worktree', 422)
    }
    out.push(normalized)
  }
  return [...new Set(out)]
}

/** 解析 `git status --porcelain -z`：返回 [状态, 路径] 列表（重命名取新路径）。 */
export function parseStatusZ(out: string): Array<{ status: string; path: string }> {
  const entries: Array<{ status: string; path: string }> = []
  const fields = out.split('\0')
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]
    if (!field) continue
    const status = field.slice(0, 2).trim()
    let path = field.slice(3)
    // 重命名 / 拷贝：下一个字段是原路径。
    if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') index++
    if (path) entries.push({ status: status === '??' ? '?' : status, path })
  }
  return entries
}

/**
 * 解析 `git diff --cached --raw -z`：`:<srcmode> <dstmode> <srcsha> <dstsha> <status>\0<path>\0`
 * （重命名 / 拷贝多一个原路径字段）。用于识别 gitlink（mode 160000）条目。
 */
export function parseRawZ(out: string): Array<{ srcMode: string; dstMode: string; status: string; path: string }> {
  const fields = out.split('\0')
  const entries: Array<{ srcMode: string; dstMode: string; status: string; path: string }> = []
  for (let index = 0; index < fields.length; index += 1) {
    const meta = fields[index] ?? ''
    if (!meta.startsWith(':')) continue
    const [srcMode = '', dstMode = '', , , status = ''] = meta.slice(1).split(' ')
    const renamed = status.startsWith('R') || status.startsWith('C')
    const path = renamed ? fields[index + 2] : fields[index + 1]
    index += renamed ? 2 : 1
    if (path) entries.push({ srcMode, dstMode, status, path })
  }
  return entries
}

/**
 * #9 D1 / F1：暂存区里**新出现**的 gitlink（mode 160000）路径。
 * `git add -A` 遇到未忽略的嵌套 Git 仓库会把它按子模块（gitlink）暂存，提交后主仓库就多一条 160000 条目；
 * 已跟踪子模块的修改（status=M）/ 删除（D）不算，这里只拦新增（A）与类型变更（T：已跟踪的普通文件被换成
 * 嵌套 Git 仓库，审查 F1 实测会提交出悬空 gitlink，clone 得到空目录）。重命名 / 拷贝出 gitlink 同样拦。
 */
export async function addedGitlinks(cwd: string): Promise<string[]> {
  const raw = parseRawZ(await git(cwd, ['diff', '--cached', '--raw', '-z']))
  return raw
    .filter((entry) => entry.dstMode === '160000' && !entry.status.startsWith('M') && !entry.status.startsWith('D'))
    .map((entry) => entry.path)
}

/** 暂存区里新增 gitlink 时的拒绝错误（常规提交与 #30 集成冲突收尾共用同一文案 / 错误码）。 */
export function nestedRepoGitlinkError(paths: readonly string[]): CommitWorktreeError {
  const list = paths.slice(0, 5).join('、') + (paths.length > 5 ? ' 等' : '')
  return new CommitWorktreeError(
    `改动里含嵌套 Git 仓库（${list}），默认模式会把它作为 gitlink（160000）提交，已拒绝并从暂存区移出。` +
      '请把它写进主仓库的 info/exclude（或改用 layout=sibling，让子仓库 worktree 与主 worktree 并列）；' +
      '确认要提交子模块时在 paths 里显式列出该路径。',
    'nested_repo_gitlink',
    422,
  )
}

/** 没有配置 git 身份的机器（CI / 新环境）提交会报 "Committer identity unknown"，兜底成 AlFlow。 */
const FALLBACK_IDENTITY = {
  GIT_AUTHOR_NAME: 'AlFlow',
  GIT_AUTHOR_EMAIL: 'alflow@local',
  GIT_COMMITTER_NAME: 'AlFlow',
  GIT_COMMITTER_EMAIL: 'alflow@local',
} as const

async function identityEnv(cwd: string): Promise<Record<string, string>> {
  const email = await tryGit(cwd, ['config', 'user.email'])
  return email?.trim() ? {} : { ...FALLBACK_IDENTITY }
}

/**
 * 提交任务 worktree 的改动。
 * 拒绝：无改动；进行中的 merge / rebase / cherry-pick；路径越出 worktree；密钥文件未显式列入 paths。
 * 失败抛 CommitWorktreeError，message 为完整 git stderr（截断 2KB）。
 */
export async function commitWorktree(input: CommitWorktreeInput): Promise<CommitWorktreeResult> {
  const cwd = resolve(input.worktreePath)
  const message = String(input.message ?? '').trim()
  if (!message) throw new CommitWorktreeError('message 不能为空。', 'empty_message', 422)
  if (message.length > 2000) throw new CommitWorktreeError('message 最多 2000 字。', 'message_too_long', 422)

  for (const marker of IN_PROGRESS_MARKERS) {
    const path = (await tryGit(cwd, ['rev-parse', '--git-path', marker]))?.trim()
    if (!path) continue
    const present = await access(isAbsolute(path) ? path : join(cwd, path)).then(() => true).catch(() => false)
    if (present) throw new CommitWorktreeError(`仓库有进行中的 git 操作（${marker}），先完成或中止再提交。`, 'operation_in_progress', 409)
  }

  const statusOut = await git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all'])
  const changes = parseStatusZ(statusOut)
  if (!changes.length) throw new CommitWorktreeError('worktree 没有可提交的改动。', 'nothing_to_commit', 422)

  let staged: string[]
  if (input.paths?.length) {
    staged = normalizeWorktreePaths(cwd, input.paths)
    // 审查 F12：显式 paths 时提交的仍是整个暂存区——先查索引里残留的密钥，加完 paths 再按暂存结果复查（目录 paths 可能展开出密钥）。
    const stagedBefore = await stagedEntries(cwd)
    const leakedBefore = stagedBefore.filter((entry) => leaksSecret(entry) && !staged.includes(entry.path))
    if (leakedBefore.length) throw secretFilesError(leakedBefore.map((entry) => entry.path), true)
    // 已经暂存的删除（git rm 过的路径）再对它 git add 会报 pathspec 不匹配：这些路径无需再 add。
    const alreadyDeleted = new Set(stagedBefore.filter((entry) => entry.status === 'D').map((entry) => entry.path))
    const toAdd = staged.filter((path) => !alreadyDeleted.has(path))
    if (toAdd.length) await git(cwd, ['add', '--', ...toAdd])
  } else {
    const secrets = changes.filter((entry) => isSecretPath(entry.path) && entry.status !== 'D').map((entry) => entry.path)
    if (secrets.length) {
      throw secretFilesError(secrets, false)
    }
    await git(cwd, ['add', '-A'])
    // #9 D1：默认模式（git add -A）会把未忽略的嵌套 Git 仓库按 gitlink（160000）卷进提交——
    // 子仓库 worktree 落在主 worktree 内且没写主仓 exclude 时就是这个形状。拒绝并从暂存区移出，
    // 免得任务分支上凭空多出一条子模块条目；显式 paths 模式仍按调用方意图放行。
    const gitlinks = await addedGitlinks(cwd)
    if (gitlinks.length) {
      await git(cwd, ['reset', '-q', '--', ...gitlinks]).catch(() => undefined)
      throw nestedRepoGitlinkError(gitlinks)
    }
    staged = []
  }

  const entries = await stagedEntries(cwd)
  const files = entries.map((entry) => entry.path)
  if (!files.length) throw new CommitWorktreeError('没有需要提交的改动（指定路径与实际改动不匹配）。', 'nothing_to_commit', 422)
  if (staged.length) {
    const leaked = entries.filter((entry) => leaksSecret(entry) && !staged.includes(entry.path))
    if (leaked.length) throw secretFilesError(leaked.map((entry) => entry.path), true)
  }

  await git(cwd, ['commit', '-q', '-m', message], await identityEnv(cwd))
  const [commit, branch] = await Promise.all([
    git(cwd, ['rev-parse', 'HEAD']),
    git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
  ])
  if (!/^[0-9a-f]{40}$/i.test(commit.trim())) {
    throw new CommitWorktreeError(`提交后读到的 HEAD 不是完整 SHA：${commit.trim()}`, 'commit_unverified', 500)
  }
  return { commit: commit.trim(), branch: branch.trim(), files: files.length }
}

/** 当前暂存区（index 相对 HEAD）的条目：路径 + 状态。 */
async function stagedEntries(cwd: string): Promise<Array<{ status: string; path: string }>> {
  return parseNameStatusZ(await git(cwd, ['diff', '--cached', '--name-status', '-z']))
}
