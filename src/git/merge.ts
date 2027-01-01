// 合并助手：check → 切到主干 → 合并（--no-ff / squash，先打备份 ref）→ 有 origin 时 push origin/<main> → 失败即回滚。

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export class MergeError extends Error {
  constructor(
    message: string,
    readonly code = 'merge_error',
    readonly status = 422,
  ) {
    super(message)
    this.name = 'MergeError'
  }
}

async function git(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  try {
    const { stdout } = await run('git', args, {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      ...(Object.keys(env).length ? { env: { ...process.env, ...env } } : {}),
    })
    return stdout.trim()
  } catch (error) {
    const e = error as { stderr?: string; stdout?: string; message?: string }
    throw new MergeError((e.stderr || e.stdout || e.message || 'git 命令失败').trim().slice(0, 800), 'git_failed', 422)
  }
}

/** 没有配置 git 身份的机器（CI / 新环境）合并会报 "Committer identity unknown"，兜底成 AlFlow。 */
const FALLBACK_IDENTITY = {
  GIT_AUTHOR_NAME: 'AlFlow',
  GIT_AUTHOR_EMAIL: 'alflow@local',
  GIT_COMMITTER_NAME: 'AlFlow',
  GIT_COMMITTER_EMAIL: 'alflow@local',
} as const

async function identityEnv(cwd: string): Promise<Record<string, string>> {
  const email = await tryGit(cwd, ['config', 'user.email'])
  return email ? {} : { ...FALLBACK_IDENTITY }
}

/** 尽力执行，失败返回 undefined（用于诊断类查询）。 */
async function tryGit(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    return await git(cwd, args)
  } catch {
    return undefined
  }
}

/** 把 `git status --porcelain` 压成一行文件名，最多 10 个；工作区不干净时让用户知道是谁动了什么。 */
function statusFiles(out: string): string {
  const files = out
    .split('\n')
    .map((l) => l.slice(3).trim())
    .filter(Boolean)
  return files.slice(0, 10).join('、') + (files.length > 10 ? ` 等 ${files.length} 个文件` : '')
}

export interface MergeCheckInput {
  repoPath: string
  branch: string
  worktreePath: string
  targetBranch?: string
}

export interface MergeCheck {
  ok: boolean
  reasons: string[]
  /** 不阻塞但应提示的事，比如分支落后。 */
  warnings: string[]
  targetBranch: string
  diffStat: string
  commits: string[]
  conflictFiles: string[]
  behind: number
  ahead: number
  backupRef?: string
  /** 目标仓里会被 git add -A 卷进合并的未跟踪文件（已排除锁文件等已知杂项）。 */
  targetUntracked: string[]
  /** merge-tree 预演得到的树 oid；合并后用于校验没有卷入无关文件。 */
  mergeTreeOid?: string
}

/** 目标仓里允许存在的未跟踪杂项；它们不是本票的合并内容，但也不该阻塞合并。 */
function allowedTargetUntracked(path: string): boolean {
  return (
    path === '.alflow-lock' ||
    path === '.env' ||
    path === '.wt-test' ||
    path === '.DS_Store' ||
    path.startsWith('.dsh-worktrees/') ||
    path.startsWith('node_modules/') ||
    path.startsWith('.tmp-')
  )
}

/** merge-tree 冲突时退出码为 1 但 stdout 仍有内容，必须单独捕获。 */
async function mergeTree(repoPath: string, target: string, branch: string): Promise<{ code: number; out: string }> {
  try {
    const { stdout } = await run('git', ['merge-tree', '--write-tree', '--name-only', target, branch], { cwd: repoPath, maxBuffer: 16 * 1024 * 1024 })
    return { code: 0, out: stdout }
  } catch (error) {
    const e = error as { code?: number; stdout?: string }
    return { code: typeof e.code === 'number' ? e.code : 1, out: e.stdout ?? '' }
  }
}

/** 前置检查：分支存在、worktree 干净、目标干净、是否落后、能否无冲突合并（merge-tree）。 */
export async function mergeCheck(input: MergeCheckInput): Promise<MergeCheck> {
  const { repoPath, branch, worktreePath } = input
  const target = input.targetBranch || (await git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']))
  const reasons: string[] = []
  const warnings: string[] = []

  const targetExists = await tryGit(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${target}`])
  if (targetExists === undefined) reasons.push(`主干分支不存在：${target}`)

  const branchExists = await tryGit(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
  if (branchExists === undefined) reasons.push(`分支不存在：${branch}`)

  // 有 origin 时先拉最新 origin/<target>，避免在过期的本地主干上合并后 push 被拒。
  const hasOrigin = (await tryGit(repoPath, ['remote', 'get-url', 'origin'])) !== undefined
  if (hasOrigin && targetExists !== undefined) {
    try {
      await git(repoPath, ['fetch', '--quiet', 'origin', `+refs/heads/${target}:refs/remotes/origin/${target}`])
      const remoteTip = await tryGit(repoPath, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${target}`])
      if (remoteTip) {
        const remoteCounts = await tryGit(repoPath, ['rev-list', '--left-right', '--count', `refs/heads/${target}...refs/remotes/origin/${target}`])
        if (remoteCounts) {
          const [, remoteAhead] = remoteCounts.split(/\s+/).map(Number)
          if ((remoteAhead ?? 0) > 0) {
            reasons.push(`本地 ${target} 落后于 origin/${target} ${remoteAhead} 个提交，请先同步主干再合并。`)
          }
        }
      }
    } catch (error) {
      reasons.push(`拉取 origin/${target} 失败：${error instanceof MergeError ? error.message : String(error)}`)
    }
  }

  // 只看已跟踪文件的改动：setup 命令留下的未跟踪文件（如标记文件）不影响 merge；
  // 万一 merge 会覆盖未跟踪文件，git 自己会拒绝，merge() 捕获后 abort。
  const wtStatus = await tryGit(worktreePath, ['status', '--porcelain', '--untracked-files=no'])
  if (wtStatus) reasons.push(`worktree 有未提交改动（可能是本会话或别的进程写的）：${statusFiles(wtStatus)}`)

  // 目标仓是共享主工作区：已跟踪改动和未跟踪 WIP 都要拦，否则 git add -A 会把它们卷进合并。
  const targetStatus = (await tryGit(repoPath, ['status', '--porcelain', '--untracked-files=normal'])) ?? ''
  const targetLines = targetStatus.split('\n').filter(Boolean)
  const targetTracked = targetLines.filter((l) => !l.startsWith('??'))
  const targetUntracked = targetLines
    .filter((l) => l.startsWith('??'))
    .map((l) => l.slice(3).trim())
    .filter((p) => p && !allowedTargetUntracked(p))
  if (targetTracked.length) {
    reasons.push(`目标分支 ${target} 有未提交改动（可能是别的会话 / 进程写的）：${statusFiles(targetTracked.join('\n'))}`)
  }
  if (targetUntracked.length) {
    reasons.push(`目标分支 ${target} 有未跟踪文件（可能被 git add -A 卷进合并）：${targetUntracked.slice(0, 10).join('、')}`)
  }

  let behind = 0
  let ahead = 0
  if (branchExists !== undefined) {
    const counts = await tryGit(repoPath, ['rev-list', '--left-right', '--count', `${target}...${branch}`])
    if (counts) {
      const [b, a] = counts.split(/\s+/).map(Number)
      behind = b ?? 0
      ahead = a ?? 0
    }
    if (behind > 0) warnings.push(`分支落后 ${target} ${behind} 个提交，建议先 rebase。`)
  }

  const conflictFiles: string[] = []
  let mergeTreeOid: string | undefined
  if (branchExists !== undefined) {
    // merge-tree 不动工作区，用来预演冲突。退出码 1 = 有冲突；stdout 第一行是 tree oid，
    // --name-only 下随后每行一个冲突文件，空行之后是说明文字。
    const tree = await mergeTree(repoPath, target, branch)
    mergeTreeOid = tree.code === 0 ? tree.out.split('\n')[0]?.trim() || undefined : undefined
    if (tree.code !== 0) {
      const lines = tree.out.split('\n')
      for (const line of lines.slice(1)) {
        if (!line.trim()) break
        conflictFiles.push(line.trim())
      }
      if (conflictFiles.length === 0) conflictFiles.push('(merge-tree 报告冲突但未列出文件)')
    }
  }
  // 预演冲突是软警告：用户知情后仍可尝试，git 真冲突时由 merge() abort。
  if (conflictFiles.length) warnings.push(`预演有冲突：${conflictFiles.join(', ')}`)

  const diffStat = branchExists !== undefined ? (await tryGit(repoPath, ['diff', '--stat', `${target}...${branch}`])) ?? '' : ''
  const commits = branchExists !== undefined
    ? ((await tryGit(repoPath, ['log', '--oneline', `${target}..${branch}`])) ?? '').split('\n').filter(Boolean)
    : []

  return {
    ok: reasons.length === 0 && warnings.length === 0,
    reasons,
    warnings,
    targetBranch: target,
    diffStat,
    commits,
    conflictFiles,
    behind,
    ahead,
    targetUntracked,
    mergeTreeOid,
  }
}

export interface MergeResult {
  merged: boolean
  mode: 'no-ff' | 'squash' | 'fast-forward'
  targetBranch: string
  backupRef: string
  conflictFiles: string[]
  aborted: boolean
  summary: string
  /** 合并后主干的 HEAD commit sha。 */
  mergedCommit?: string
  /** 是否已推送到 origin/<targetBranch>（纯本地仓无 origin 时为 false）。 */
  pushed?: boolean
  /** 合并成功但树校验失败时，回滚前给当前 HEAD 打的备份 ref。 */
  preAbortBackupRef?: string
  /** #53：任务分支 HEAD 早已是 target 祖先（#30 形态）——不打备份 ref、不产生合并提交。 */
  alreadyMerged?: boolean
  /** #53：带入该分支的 main 提交（containedBy）。 */
  containedBy?: string
}

/**
 * 校验 commit 是否已进入主干：
 * - 有 origin 远端时：校验 `git merge-base --is-ancestor <commit> origin/<mainBranch>`（默认先 fetch）；
 * - 纯本地仓（无 origin）时：退回校验 `refs/heads/<mainBranch>`。
 */
export async function checkCommitOnMain(input: {
  repoPath: string
  commit: string
  mainBranch: string
  fetchRemote?: boolean
}): Promise<{
  ok: boolean
  reason?: string
  mainRef?: string
  hasOrigin: boolean
  resolvedCommit?: string
}> {
  const { repoPath, commit, mainBranch, fetchRemote = true } = input
  const resolvedCommit = await tryGit(repoPath, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`])
  const hasOrigin = (await tryGit(repoPath, ['remote', 'get-url', 'origin'])) !== undefined
  if (!resolvedCommit) {
    return { ok: false, hasOrigin, reason: `仓库中找不到提交 ${commit}。` }
  }
  if (hasOrigin) {
    if (fetchRemote) {
      try {
        await git(repoPath, ['fetch', '--quiet', 'origin', `+refs/heads/${mainBranch}:refs/remotes/origin/${mainBranch}`])
      } catch (error) {
        return {
          ok: false,
          hasOrigin: true,
          resolvedCommit,
          mainRef: `origin/${mainBranch}`,
          reason: `无法拉取 origin/${mainBranch}：${error instanceof MergeError ? error.message : String(error)}`,
        }
      }
    }
    const remoteRef = await tryGit(repoPath, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${mainBranch}`])
    if (!remoteRef) {
      return {
        ok: false,
        hasOrigin: true,
        resolvedCommit,
        mainRef: `origin/${mainBranch}`,
        reason: `远端不存在 origin/${mainBranch}，请先将主干推送到远端。`,
      }
    }
    const isAncestor = await tryGit(repoPath, ['merge-base', '--is-ancestor', resolvedCommit, `refs/remotes/origin/${mainBranch}`])
    if (isAncestor === undefined) {
      return {
        ok: false,
        hasOrigin: true,
        resolvedCommit,
        mainRef: `origin/${mainBranch}`,
        reason: `提交 ${resolvedCommit.slice(0, 12)} 还没有合入并推送到 origin/${mainBranch}。`,
      }
    }
    return { ok: true, hasOrigin: true, resolvedCommit, mainRef: `origin/${mainBranch}` }
  }
  const localRef = await tryGit(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${mainBranch}`])
  if (!localRef) {
    return {
      ok: false,
      hasOrigin: false,
      resolvedCommit,
      mainRef: mainBranch,
      reason: `找不到主干分支 ${mainBranch}。`,
    }
  }
  const isAncestor = await tryGit(repoPath, ['merge-base', '--is-ancestor', resolvedCommit, `refs/heads/${mainBranch}`])
  if (isAncestor === undefined) {
    return {
      ok: false,
      hasOrigin: false,
      resolvedCommit,
      mainRef: mainBranch,
      reason: `提交 ${resolvedCommit.slice(0, 12)} 还没有合入主干 ${mainBranch}。`,
    }
  }
  return { ok: true, hasOrigin: false, resolvedCommit, mainRef: mainBranch }
}

/** 执行合并：切到主干 → 备份 ref → merge → 有 origin 时 push origin/<target> → 失败立即回滚。 */
export async function mergeBranch(input: {
  repoPath: string
  branch: string
  targetBranch?: string
  ticketNumber: number
  mode?: 'no-ff' | 'squash'
  expectedTree?: string
  /** 有 origin 时是否自动 push（默认 true）。 */
  push?: boolean
}): Promise<MergeResult> {
  const { repoPath, branch, ticketNumber } = input
  const target = input.targetBranch || (await git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']))
  const currentBranch = await git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (currentBranch !== target) {
    await git(repoPath, ['checkout', '-q', target])
  }
  // #53（F5）：no-ff 模式下任务分支 HEAD 已是 target 祖先（#30 形态）→ 已在主干，不走完整合并：
  // 不打备份 ref、不产生合并提交、不写假 merge 活动；mergedRev 记带入它的提交（containedBy）。
  if ((input.mode ?? 'no-ff') !== 'squash') {
    const branchHead = await tryGit(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
    if (branchHead) {
      const contained = await tryGit(repoPath, ['merge-base', '--is-ancestor', branchHead, target]) !== undefined
      if (contained) {
        const ancestry = await tryGit(repoPath, ['rev-list', '--ancestry-path', '--merges', `${branchHead}..${target}`])
        const targetHead = await tryGit(repoPath, ['rev-parse', target])
        const containedBy = (ancestry?.split('\n').map((line) => line.trim()).filter(Boolean).at(-1)) ?? targetHead
        if (containedBy) {
          return {
            merged: true,
            mode: 'no-ff',
            targetBranch: target,
            backupRef: '',
            conflictFiles: [],
            aborted: false,
            summary: `任务分支已在主干（由 ${containedBy.slice(0, 12)} 带入），本次未产生合并提交`,
            mergedCommit: containedBy,
            pushed: false,
            alreadyMerged: true,
            containedBy,
          }
        }
      }
    }
  }
  const backupRef = `refs/alflow/pre-merge/t-${ticketNumber}-${Date.now()}`
  await git(repoPath, ['update-ref', backupRef, 'HEAD'])

  const base: MergeResult = { merged: false, mode: (input.mode ?? 'no-ff') as MergeResult['mode'], targetBranch: target, backupRef, conflictFiles: [], aborted: false, summary: '' }
  const env = await identityEnv(repoPath)
  try {
    const args = input.mode === 'squash' ? ['merge', '--squash', branch] : ['merge', '--no-ff', '--no-edit', branch]
    const out = await git(repoPath, args, env)
    if (input.mode === 'squash') await git(repoPath, ['commit', '-q', '-m', `squash: ${branch} (t-${ticketNumber})`], env)
    if (input.expectedTree) {
      const headTree = await git(repoPath, ['rev-parse', 'HEAD^{tree}'])
      if (headTree !== input.expectedTree) {
        const preAbortBackupRef = `refs/alflow/pre-abort/t-${ticketNumber}-${Date.now()}`
        await git(repoPath, ['update-ref', preAbortBackupRef, 'HEAD'])
        await git(repoPath, ['reset', '--hard', backupRef])
        return {
          ...base,
          aborted: true,
          preAbortBackupRef,
          summary: `合并树与 merge-tree 预演不一致，已回滚到 ${backupRef}；异常合并备份 ${preAbortBackupRef}`,
        }
      }
    }
    const mergedCommit = await git(repoPath, ['rev-parse', 'HEAD'])
    const hasOrigin = (await tryGit(repoPath, ['remote', 'get-url', 'origin'])) !== undefined
    let pushed = false
    if (hasOrigin && input.push !== false) {
      try {
        await git(repoPath, ['push', 'origin', `${target}:${target}`])
        pushed = true
      } catch (pushError) {
        const preAbortBackupRef = `refs/alflow/pre-abort/t-${ticketNumber}-${Date.now()}`
        await git(repoPath, ['update-ref', preAbortBackupRef, 'HEAD'])
        await git(repoPath, ['reset', '--hard', backupRef])
        const msg = pushError instanceof MergeError ? pushError.message : String(pushError)
        return {
          ...base,
          aborted: true,
          pushed: false,
          preAbortBackupRef,
          summary: `本地已合并但推送 origin/${target} 失败，已回滚到 ${backupRef}：${msg.slice(0, 400)}`,
        }
      }
    }
    return { ...base, merged: true, mergedCommit, pushed, summary: out.split('\n').slice(0, 5).join(' | ') }
  } catch (error) {
    // 冲突或失败：立刻 abort，回到合并前状态。
    const status = (await tryGit(repoPath, ['status', '--porcelain'])) ?? ''
    const conflictFiles = status
      .split('\n')
      .filter((l) => /^(UU|AA|DU|UD|AU|UA|DD)\s/.test(l))
      .map((l) => l.slice(3).trim())
    await tryGit(repoPath, ['merge', '--abort'])
    const msg = error instanceof MergeError ? error.message : String(error)
    return { ...base, aborted: true, conflictFiles, summary: `合并失败并已 abort：${msg.slice(0, 400)}` }
  }
}

/** 回滚到备份 ref（二次确认由调用方负责）。 */
export async function rollbackToRef(
  repoPath: string,
  backupRef: string,
  options: { preResetBackupRef?: string } = {},
): Promise<string> {
  await git(repoPath, ['rev-parse', '--verify', '--quiet', backupRef])
  if (options.preResetBackupRef) await git(repoPath, ['update-ref', options.preResetBackupRef, 'HEAD'])
  await git(repoPath, ['reset', '--hard', backupRef])
  return `已回滚到 ${backupRef}${options.preResetBackupRef ? `；回滚前 HEAD 备份 ${options.preResetBackupRef}` : ''}`
}

export function backupRefPattern(ticketNumber: number): string {
  return `refs/alflow/pre-merge/t-${ticketNumber}-*`
}
