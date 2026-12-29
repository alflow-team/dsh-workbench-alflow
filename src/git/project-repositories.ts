import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Project, ProjectRepositoryBinding } from '../domain/types'
import { isReservedRepositoryId, RESERVED_REPOSITORY_IDS } from '../domain/preview-commits'
import {
  cloneRemote,
  detectProvider,
  detectRemote,
  lsRemote,
  portableRemoteUrl,
  remoteGitTransferTimeoutMs,
  remoteRepositoryName,
  safeCloneSource,
  sameGitRemote,
} from './remote'

const run = promisify(execFile)
const SCAN_DEPTH = 3
const SCAN_SKIP = new Set([
  '.git',
  '.worktrees',
  '.alflow-worktrees',
  '.dsh-worktrees',
  'node_modules',
  'vendor',
  'dist',
  'build',
  'out',
  'output',
  'coverage',
])

export class ProjectRepositoryError extends Error {
  constructor(
    message: string,
    readonly code = 'project_repository_failed',
    readonly status = 422,
  ) {
    super(message)
    this.name = 'ProjectRepositoryError'
  }
}

function errorText(error: unknown): string {
  const value = error as { stderr?: string; stdout?: string; message?: string }
  const message = (value?.stderr || value?.stdout || value?.message || String(error)).trim()
  return message
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1***@')
    .replace(/([?&](?:token|access_token|auth|password|secret)=)[^&\s]+/gi, '$1***')
    .slice(0, 1000)
}

function repositoryCancelled(): ProjectRepositoryError {
  return new ProjectRepositoryError(
    '拉取代码已取消，未完成的临时目录已清理。',
    'repository_clone_cancelled',
    409,
  )
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw repositoryCancelled()
}

function remoteHost(url: string): string | undefined {
  const value = url.trim()
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value) && !/^[A-Za-z]:[\\/]/.test(value)) {
    const scp = /^(?:[^@\s/:]+@)?([^:/\s]+):/.exec(value)
    if (scp) return scp[1]
  }
  try {
    return new URL(value).hostname || undefined
  } catch {
    return undefined
  }
}

function providerLabel(url: string): string {
  const provider = detectProvider(url)
  if (provider === 'github') return 'GitHub'
  if (provider === 'gitlab') return 'GitLab'
  if (provider === 'gitea') return 'Gitea'
  return remoteHost(url) || 'Git 服务'
}

export interface GitRemoteFailure {
  code: 'git_auth_required' | 'git_repository_access_denied' | 'git_remote_unreachable' | 'git_remote_access_failed'
  message: string
  detail: string
}

/** 把 Git 的原始 stderr 收敛成用户能处理的几类错误；不输出任何凭据。 */
export function classifyGitRemoteFailure(
  url: string,
  repositoryName: string,
  rawError: string,
): GitRemoteFailure {
  const detail = errorText(rawError)
  const lower = detail.toLowerCase()
  const host = remoteHost(url) || 'Git 服务'
  const provider = providerLabel(url)
  const authHint = provider === 'GitHub'
    ? '请先在这台设备登录 GitHub，或配置 Git Credential Manager / Keychain / SSH key'
    : provider === 'GitLab'
      ? '请先在这台设备配置 GitLab 凭据或 SSH key'
      : provider === 'Gitea'
        ? '请先在这台设备配置 Gitea 凭据或 SSH key'
        : `请先在这台设备配置 ${host} 的 HTTPS 凭据（Git credential helper / Keychain）或 SSH key`

  const authFailed = [
    'could not read username',
    'terminal prompts disabled',
    'authentication failed',
    'invalid username or password',
    'http basic: access denied',
    'permission denied (publickey',
    'publickey',
    'authorization failed',
    'support for password authentication was removed',
    'returned error: 401',
  ].some((pattern) => lower.includes(pattern))
  if (authFailed) {
    return {
      code: 'git_auth_required',
      message: `无法访问仓库「${repositoryName}」：当前设备没有 ${provider} 可用的 Git 凭据。${authHint}，然后重试拉取。`,
      detail,
    }
  }

  const unreachable = [
    'could not resolve host',
    'failed to connect',
    'connection timed out',
    'operation timed out',
    'connection refused',
    'network is unreachable',
    'no route to host',
    'ssl certificate',
    'tls handshake',
    'server certificate verification failed',
    'the remote end hung up unexpectedly',
  ].some((pattern) => lower.includes(pattern))
  if (unreachable) {
    return {
      code: 'git_remote_unreachable',
      message: `无法连接 Git 服务 ${host}：请检查当前设备的网络、VPN、代理、证书或服务地址后重试。`,
      detail,
    }
  }

  const denied = [
    'repository not found',
    'project not found',
    'does not appear to be a git repository',
    'access denied',
    'permission denied',
    'returned error: 403',
    'returned error: 404',
  ].some((pattern) => lower.includes(pattern))
    || /repository ['"].*['"] not found/i.test(detail)
  if (denied) {
    return {
      code: 'git_repository_access_denied',
      message: `无法访问仓库「${repositoryName}」：仓库不存在，或当前设备账号没有访问权限。请确认仓库和分支存在，并完成 ${provider} 认证后重试。`,
      detail,
    }
  }

  return {
    code: 'git_remote_access_failed',
    message: `无法访问仓库「${repositoryName}」：${detail || 'Git 服务返回未知错误'}`,
    detail,
  }
}

async function git(
  cwd: string,
  args: string[],
  timeout = 30_000,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal)
  try {
    const { stdout } = await run('git', args, {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        ...(process.env.GIT_SSH_COMMAND ? {} : { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }),
      },
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      ...(signal ? { signal } : {}),
    })
    return stdout.trim()
  } catch (error) {
    throwIfAborted(signal)
    throw new ProjectRepositoryError(`Git 操作失败：${errorText(error)}`, 'git_failed', 422)
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

async function canonicalPath(path: string): Promise<string> {
  return await realpath(path).catch(() => resolve(path))
}

function safeSegment(value: string): string {
  const clean = value.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100)
  return !clean || clean === '.' || clean === '..' ? 'repo' : clean
}

function safeRelative(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
  const parts = normalized.split('/')
  if (
    !normalized
    || normalized === '.'
    || isAbsolute(value)
    || /^[A-Za-z]:/.test(normalized)
    || parts.some((part) => !part || part === '.' || part === '..')
    || ['.alflow-worktrees', '.git'].includes(parts[0]!)
  ) {
    throw new ProjectRepositoryError(`仓库相对路径不安全：${value}`, 'invalid_repository_path', 422)
  }
  return normalized
}

function safeBranch(value: string | undefined): string | undefined {
  const branch = value?.trim()
  if (!branch) return undefined
  const bad = branch.startsWith('-')
    || branch.endsWith('/')
    || branch.endsWith('.')
    || branch.includes('..')
    || branch.includes('//')
    || branch.endsWith('.lock')
    || /[\s~^:?*\[\]\\]/.test(branch)
  if (bad) throw new ProjectRepositoryError(`Git 分支名不安全：${branch}`, 'invalid_branch_name', 422)
  return branch
}

function isWithin(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

async function repositoryRoot(path: string): Promise<string | undefined> {
  const raw = await git(path, ['rev-parse', '--show-toplevel']).catch(() => undefined)
  return raw ? canonicalPath(raw) : undefined
}

async function discoverNestedRepositories(root: string): Promise<string[]> {
  const found = new Set<string>()
  const rootReal = await repositoryRoot(root)
  if (!rootReal) return []
  found.add(rootReal)
  const queue: Array<{ path: string; depth: number }> = [{ path: rootReal, depth: 0 }]
  while (queue.length) {
    const current = queue.shift()!
    if (current.depth >= SCAN_DEPTH) continue
    const entries = await readdir(current.path, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory() || SCAN_SKIP.has(entry.name) || entry.name.startsWith('.')) continue
      const child = join(current.path, entry.name)
      if (await exists(join(child, '.git'))) {
        const real = await repositoryRoot(child)
        if (real) found.add(real)
        continue
      }
      queue.push({ path: child, depth: current.depth + 1 })
    }
  }
  return [...found]
}

async function detectBaseBranch(repoPath: string): Promise<string | undefined> {
  for (const branch of ['main', 'master']) {
    if (await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).then(() => true).catch(() => false)) {
      return branch
    }
  }
  const current = await git(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '')
  return current || undefined
}

/**
 * 从项目当前绑定在本机的仓库读取 origin，并发现主仓库内嵌套的关联 Git 仓库。
 * 只写入可跨设备的网络地址；本机 file:// / 绝对路径不会进入共享项目。
 */
export async function discoverProjectRepositories(project: Project): Promise<{
  project: Project
  changed: boolean
}> {
  const next = JSON.parse(JSON.stringify(project)) as Project
  // #118 SR-1：关联仓库 id 占用保留键（primary / 原型保留键）的历史 / 外部数据不能继续保留；
  // 发现阶段直接丢弃这些坏绑定，并让自动生成的 id 避开整个保留命名空间。
  const hadReservedId = (next.repositories ?? []).some((repo) => isReservedRepositoryId(repo.id))
  const existing = (next.repositories ?? []).filter((repo) => !isReservedRepositoryId(repo.id))

  const roots = new Set<string>()
  let primaryRoot: string | undefined
  if (project.repoPath) {
    primaryRoot = await repositoryRoot(project.repoPath)
    if (primaryRoot) {
      roots.add(primaryRoot)
      for (const discovered of await discoverNestedRepositories(primaryRoot)) roots.add(discovered)
    }
  }
  for (const repo of existing) {
    if (!repo.repoPath) continue
    const found = await repositoryRoot(repo.repoPath)
    if (found) roots.add(found)
  }

  if (primaryRoot) {
    const detected = portableRemoteUrl(await detectRemote(primaryRoot))
    if (detected) {
      next.gitRemoteUrl = detected
      next.gitProvider = detectProvider(detected)
    } else {
      const existingPortable = portableRemoteUrl(next.gitRemoteUrl)
      if (existingPortable) next.gitRemoteUrl = existingPortable
      else {
        delete next.gitRemoteUrl
        delete next.gitProvider
      }
    }
    if (!next.baseBranch) {
      const base = await detectBaseBranch(primaryRoot)
      if (base) {
        next.baseBranch = base
        next.releaseBranch = next.releaseBranch || base
      }
    }
  }

  const secondaryRoots = [...roots]
    .filter((path) => path !== primaryRoot)
    .sort((left, right) => left.localeCompare(right))
  // 主仓键与原型保留键永远不能被自动发现分配（否则 primary 会覆盖主仓 HEAD，__proto__ 会被静默丢键）。
  const usedIds = new Set<string>([...RESERVED_REPOSITORY_IDS, ...existing.map((repo) => repo.id)])
  const usedPaths = new Set<string>()
  const updated: ProjectRepositoryBinding[] = []

  for (const repo of existing) {
    const path = repo.repoPath ? await canonicalPath(repo.repoPath) : undefined
    if (path && roots.has(path) && path !== primaryRoot) {
      usedPaths.add(path)
      const detected = portableRemoteUrl(await detectRemote(path))
      const portableExisting = portableRemoteUrl(repo.gitRemoteUrl)
      const baseBranch = repo.baseBranch || await detectBaseBranch(path)
      updated.push({
        id: repo.id,
        name: repo.name,
        relativePath: repo.relativePath,
        repoPath: path,
        ...(repo.worktreesRoot ? { worktreesRoot: repo.worktreesRoot } : {}),
        ...(detected ? { gitRemoteUrl: detected } : portableExisting ? { gitRemoteUrl: portableExisting } : {}),
        ...(baseBranch ? { baseBranch } : {}),
      })
    } else {
      updated.push(repo)
    }
  }

  for (const path of secondaryRoots) {
    if (usedPaths.has(path)) continue
    const relativeFromPrimary = primaryRoot ? relative(primaryRoot, path).replace(/\\/g, '/') : ''
    const relativePath = relativeFromPrimary && !relativeFromPrimary.startsWith('..')
      ? safeRelative(relativeFromPrimary)
      : safeSegment(basename(path))
    const declared = updated.find((repo) => (
      !repo.repoPath
      && repo.relativePath.replace(/\\/g, '/').replace(/^\.\/+/, '') === relativePath
    ))
    const detected = portableRemoteUrl(await detectRemote(path))
    if (declared) {
      if (!detected && !portableRemoteUrl(declared.gitRemoteUrl)) continue
      declared.repoPath = path
      if (detected) declared.gitRemoteUrl = detected
      if (!declared.baseBranch) {
        const base = await detectBaseBranch(path)
        if (base) declared.baseBranch = base
      }
      usedPaths.add(path)
      continue
    }
    let id = safeSegment(relativePath === '.' ? basename(path) : relativePath)
    if (usedIds.has(id)) {
      let index = 2
      while (usedIds.has(`${id}-${index}`)) index += 1
      id = `${id}-${index}`
    }
    usedIds.add(id)
    // 自动发现只纳入能跨设备定位的仓库，避免把测试夹具/临时嵌套仓库误当成项目依赖。
    // 已经显式记录在 project.repositories 中的仓库即使暂缺 remote 也会在上一循环保留。
    if (!detected) continue
    const base = await detectBaseBranch(path)
    updated.push({
      id,
      name: basename(path),
      relativePath,
      repoPath: path,
      gitRemoteUrl: detected,
      ...(base ? { baseBranch: base } : {}),
    })
  }

  if (updated.length) next.repositories = updated
  else if (hadReservedId) delete next.repositories
  const changed = JSON.stringify(project.gitRemoteUrl) !== JSON.stringify(next.gitRemoteUrl)
    || JSON.stringify(project.gitProvider) !== JSON.stringify(next.gitProvider)
    || JSON.stringify(project.baseBranch) !== JSON.stringify(next.baseBranch)
    || JSON.stringify(project.releaseBranch) !== JSON.stringify(next.releaseBranch)
    || JSON.stringify(project.repositories ?? []) !== JSON.stringify(next.repositories ?? [])
  return { project: next, changed }
}

interface RepositorySpec {
  kind: 'primary' | 'secondary'
  id: string
  name: string
  remoteUrl: string
  targetPath: string
  existingPath?: string
  requestedBase?: string
}

export interface PreparedProjectRepositories {
  project: Project
  createdRepoPaths: string[]
  /** 原本存在且为空、被本次直接 clone 占用的目录；回滚时删除仓库后需要恢复为空目录。 */
  emptyDirsToRestore: string[]
  reusedRepoPaths: string[]
  cloned: Array<{ id: string; name: string; repoPath: string; remoteUrl: string; baseBranch: string }>
}

function hasRepositoryDeclaration(project: Project): boolean {
  return !!project.gitRemoteUrl || (project.repositories?.length ?? 0) > 0
}

function repositorySpecs(
  project: Project,
  workspacePath: string,
  options: { primaryAtWorkspace?: boolean } = {},
): RepositorySpec[] {
  if (!hasRepositoryDeclaration(project)) return []
  if (!project.gitRemoteUrl) {
    throw new ProjectRepositoryError(
      `项目「${project.name}」的来源设备没有提供主仓库 Git 地址；请先在来源设备配置共享 origin 并完成一次同步。`,
      'project_git_remote_missing',
      422,
    )
  }
  const primaryRemote = safeCloneSource(project.gitRemoteUrl)
  if (!primaryRemote) {
    throw new ProjectRepositoryError(
      `项目「${project.name}」的主仓库 Git 地址不安全或不可用。`,
      'project_git_remote_invalid',
      422,
    )
  }
  const primaryDir = safeSegment(
    remoteRepositoryName(primaryRemote)
      || project.name.replace(/[^A-Za-z0-9._-]+/g, '-')
      || `project-${project.id.slice(0, 8)}`,
  )
  const specs: RepositorySpec[] = [{
    kind: 'primary',
    id: 'primary',
    name: project.name,
    remoteUrl: primaryRemote,
    targetPath: options.primaryAtWorkspace ? workspacePath : join(workspacePath, primaryDir),
    ...(project.repoPath
      && isAbsolute(project.repoPath)
      && isWithin(workspacePath, project.repoPath)
      ? { existingPath: resolve(project.repoPath) }
      : {}),
    requestedBase: safeBranch(project.baseBranch || project.releaseBranch),
  }]
  for (const repo of project.repositories ?? []) {
    const remote = safeCloneSource(repo.gitRemoteUrl)
    if (!remote) {
      throw new ProjectRepositoryError(
        `项目关联仓库「${repo.name}」没有可用的 Git 地址；来源设备需配置共享 origin 后重新同步。`,
        'project_git_remote_missing',
        422,
      )
    }
    const relativePath = safeRelative(repo.relativePath || repo.name)
    const targetPath = join(workspacePath, relativePath)
    if (!isWithin(workspacePath, targetPath)) {
      throw new ProjectRepositoryError(`仓库目标路径越出工作区：${repo.relativePath}`, 'invalid_repository_path', 422)
    }
    specs.push({
      kind: 'secondary',
      id: repo.id,
      name: repo.name,
      remoteUrl: remote,
      targetPath,
      ...(repo.repoPath
        && isAbsolute(repo.repoPath)
        && isWithin(workspacePath, repo.repoPath)
        ? { existingPath: resolve(repo.repoPath) }
        : {}),
      requestedBase: safeBranch(repo.baseBranch || project.baseBranch || project.releaseBranch),
    })
  }
  const seen = new Map<string, RepositorySpec>()
  for (const spec of specs) {
    const key = resolve(spec.targetPath)
    const previous = seen.get(key)
    if (previous) {
      throw new ProjectRepositoryError(
        `仓库「${previous.name}」和「${spec.name}」会落到同一目录：${spec.targetPath}`,
        'repository_path_collision',
        409,
      )
    }
    seen.set(key, spec)
  }
  return specs
}

function classifiedRemoteError(
  spec: RepositorySpec,
  rawError: string,
  includeUnknown = false,
): ProjectRepositoryError | undefined {
  if (!portableRemoteUrl(spec.remoteUrl)) return undefined
  const failure = classifyGitRemoteFailure(spec.remoteUrl, spec.name, rawError)
  if (!includeUnknown && failure.code === 'git_remote_access_failed') return undefined
  return new ProjectRepositoryError(failure.message, failure.code, 422)
}

async function probeRepositoryAccess(spec: RepositorySpec, signal?: AbortSignal): Promise<void> {
  // 本地路径只用于同机测试和离线仓库；跨设备使用的网络 remote 才做认证/连通性预检。
  if (!portableRemoteUrl(spec.remoteUrl)) return
  throwIfAborted(signal)
  const probe = await lsRemote(spec.remoteUrl, {
    timeoutMs: 15_000,
    ...(signal ? { signal } : {}),
  })
  throwIfAborted(signal)
  if (probe.ok) return
  throw classifiedRemoteError(spec, probe.error || 'Git 服务拒绝访问', true)!
}

async function repositoryBase(repoPath: string, requested?: string): Promise<string> {
  if (requested) {
    const local = await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${requested}`]).then(() => true).catch(() => false)
    const remote = await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${requested}`]).then(() => true).catch(() => false)
    if (local || remote) return requested
    throw new ProjectRepositoryError(
      `仓库 ${basename(repoPath)} 找不到基线分支 ${requested}。`,
      'repository_base_branch_missing',
      422,
    )
  }
  const remoteHead = await git(repoPath, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).catch(() => '')
  const fromRemoteHead = remoteHead.replace(/^origin\//, '')
  if (fromRemoteHead) return fromRemoteHead
  const detected = await detectBaseBranch(repoPath)
  if (detected) return detected
  throw new ProjectRepositoryError(
    `仓库 ${basename(repoPath)} 没有可用的基线分支。`,
    'repository_base_branch_missing',
    422,
  )
}

async function prepareFreshClone(
  repoPath: string,
  requested?: string,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal)
  const base = await repositoryBase(repoPath, requested)
  const current = await git(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '')
  if (current === base) return base
  const local = await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${base}`]).then(() => true).catch(() => false)
  if (local) {
    await git(repoPath, ['checkout', base], remoteGitTransferTimeoutMs(), signal)
  } else {
    await git(
      repoPath,
      ['checkout', '-b', base, '--track', `origin/${base}`],
      remoteGitTransferTimeoutMs(),
      signal,
    )
  }
  return base
}

async function prepareExistingRepository(spec: RepositorySpec, signal?: AbortSignal): Promise<string> {
  throwIfAborted(signal)
  const repoPath = spec.targetPath
  const remoteUrl = spec.remoteUrl
  const requested = spec.requestedBase
  const origin = await detectRemote(repoPath)
  if (origin) {
    if (!sameGitRemote(origin, remoteUrl)) {
      throw new ProjectRepositoryError(
        `目标仓库路径已存在，但 origin 与项目不一致：${repoPath}`,
        'target_repository_conflict',
        409,
      )
    }
  } else {
    await git(repoPath, ['remote', 'add', 'origin', remoteUrl])
  }
  const base = await repositoryBase(repoPath, requested)
  const local = await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${base}`]).then(() => true).catch(() => false)
  if (local) return base
  if (!await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`]).then(() => true).catch(() => false)) {
    try {
      await git(
        repoPath,
        ['fetch', '--quiet', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`],
        remoteGitTransferTimeoutMs(),
        signal,
      )
    } catch (error) {
      throwIfAborted(signal)
      throw classifiedRemoteError(spec, errorText(error)) ?? new ProjectRepositoryError(
        `仓库 ${basename(repoPath)} 找不到基线分支 ${base}。`,
        'repository_base_branch_missing',
        422,
      )
    }
  }
  await git(repoPath, ['branch', '--track', base, `origin/${base}`])
  return base
}

export async function removePreparedRepositoryPaths(
  paths: string[],
  emptyDirsToRestore: string[] = [],
): Promise<void> {
  for (const path of [...paths].reverse()) {
    await rm(path, { recursive: true, force: true }).catch(() => undefined)
  }
  for (const path of emptyDirsToRestore) {
    await mkdir(path, { recursive: true, mode: 0o700 }).catch(() => undefined)
  }
}

/**
 * 用户明确选择“拉取代码”后，把项目 Git 配置声明的全部仓库克隆到目标工作区。
 *
 * - 新仓库先 clone 到独立 staging，全部成功后才移动到最终目录；
 * - 已存在且 origin 相同的仓库直接复用，不切换用户当前分支，也不覆盖文件；
 * - 路径冲突、缺失 remote、clone 或基线分支失败都会清理本次新建内容。
 */
export async function prepareProjectRepositories(input: {
  project: Project
  workspacePath: string
  signal?: AbortSignal
}): Promise<PreparedProjectRepositories> {
  throwIfAborted(input.signal)
  const workspacePath = resolve(input.workspacePath)
  const workspaceStat = await stat(workspacePath).catch(() => undefined)
  if (!workspaceStat?.isDirectory()) {
    throw new ProjectRepositoryError(`目标工作区目录不存在：${workspacePath}`, 'workspace_path_missing', 422)
  }
  let workspaceEntries: string[]
  try {
    workspaceEntries = await readdir(workspacePath)
  } catch (error) {
    throw new ProjectRepositoryError(
      `无法读取目标工作区目录 ${workspacePath}：${errorText(error)}`,
      'workspace_path_unreadable',
      422,
    )
  }
  const workspaceIsRepository = await repositoryRoot(workspacePath) === await canonicalPath(workspacePath)
  const primarySource = safeCloneSource(input.project.gitRemoteUrl)
  const primaryName = primarySource ? remoteRepositoryName(primarySource) : undefined
  const sameWorkspaceName = !!primaryName
    && safeSegment(basename(workspacePath)).toLowerCase() === safeSegment(primaryName).toLowerCase()
  const primaryAtWorkspace = (input.project.repositories?.length ?? 0) === 0
    && !!primarySource
    && (workspaceIsRepository || (workspaceEntries.length === 0 && sameWorkspaceName))
  const specs = repositorySpecs(input.project, workspacePath, { primaryAtWorkspace })
  if (!specs.length) {
    return {
      project: input.project,
      createdRepoPaths: [],
      emptyDirsToRestore: [],
      reusedRepoPaths: [],
      cloned: [],
    }
  }
  const projectWorktreesRoot =
    input.project.worktreesRoot
    && isAbsolute(input.project.worktreesRoot)
    && isWithin(workspacePath, input.project.worktreesRoot)
      ? resolve(input.project.worktreesRoot)
      : primaryAtWorkspace
        ? join(workspacePath, '.dsh-worktrees', 'alflow-workbench')
        : join(workspacePath, '.alflow-worktrees', safeSegment(input.project.id))
  if (specs.some((spec) => resolve(spec.targetPath) === projectWorktreesRoot)) {
    throw new ProjectRepositoryError(
      `仓库目录与 worktree 根目录冲突：${projectWorktreesRoot}`,
      'repository_path_collision',
      409,
    )
  }

  const existingSpecs: RepositorySpec[] = []
  const newSpecs: RepositorySpec[] = []
  for (const spec of specs) {
    if (
      spec.existingPath
      && resolve(spec.existingPath) !== resolve(spec.targetPath)
      && !await exists(spec.targetPath)
    ) {
      const existingRoot = await repositoryRoot(spec.existingPath)
      const existingOrigin = existingRoot ? await detectRemote(existingRoot) : undefined
      if (
        existingRoot
        && existingRoot === await canonicalPath(spec.existingPath)
        && (!existingOrigin || sameGitRemote(existingOrigin, spec.remoteUrl))
      ) {
        spec.targetPath = existingRoot
      }
    }
    const info = await lstat(spec.targetPath).catch(() => undefined)
    if (!info) {
      newSpecs.push(spec)
      continue
    }
    // DSH 的工作区本身经常就是目标仓库目录。空目录是合法落点，clone 后直接作为仓库根目录，
    // 不能误判成“非 Git 目录冲突”，也不能再套一层 <workspace>/<repoName>。
    if (spec.targetPath === workspacePath && workspaceEntries.length === 0) {
      newSpecs.push(spec)
      continue
    }
    if (!info.isDirectory() && !info.isSymbolicLink()) {
      throw new ProjectRepositoryError(
        `目标路径已存在且不是仓库目录：${spec.targetPath}`,
        'target_repository_conflict',
        409,
      )
    }
    const root = await repositoryRoot(spec.targetPath)
    if (!root || root !== await canonicalPath(spec.targetPath)) {
      throw new ProjectRepositoryError(
        `目标路径已存在且不是 Git 仓库根目录：${spec.targetPath}`,
        'target_repository_conflict',
        409,
      )
    }
    const origin = await detectRemote(root)
    if (origin && !sameGitRemote(origin, spec.remoteUrl)) {
      throw new ProjectRepositoryError(
        `目标仓库路径已存在，但 origin 与项目不一致：${spec.targetPath}`,
        'target_repository_conflict',
        409,
      )
    }
    existingSpecs.push(spec)
  }

  const createdRepoPaths: string[] = []
  const emptyDirsToRestore: string[] = []
  const bases = new Map<string, string>()
  const probed = new Set<string>()
  // 用户明确点击“拉取代码”时，同样先验证已有仓库的 remote 在当前设备可用；
  // 不能因为本机碰巧有本地分支，就跳过认证、权限、网络和服务地址检查。
  for (const spec of specs) {
    const key = portableRemoteUrl(spec.remoteUrl) ?? spec.remoteUrl
    if (probed.has(key)) continue
    probed.add(key)
    await probeRepositoryAccess(spec, input.signal)
  }
  throwIfAborted(input.signal)

  const workspaceRootSpec = newSpecs.find((spec) => spec.targetPath === workspacePath)
  if (workspaceRootSpec) {
    if (newSpecs.length !== 1 || existingSpecs.length > 0) {
      throw new ProjectRepositoryError(
        `工作区根目录只能用于单一项目仓库；当前还有关联仓库无法同时落到 ${workspacePath}`,
        'repository_path_collision',
        409,
      )
    }
    // 即使主仓直接使用工作区根目录，也先 clone 到同级临时目录。长时间拉取被取消、
    // Host 重启或网络中断时，最终工作区仍保持原来的空目录，不会留下半截 `.git`。
    const stagingRoot = join(
      dirname(workspacePath),
      `.alflow-root-staging-${process.pid}-${randomUUID()}`,
    )
    try {
      await cloneRemote(workspaceRootSpec.remoteUrl, stagingRoot, {
        ...(input.signal ? { signal: input.signal } : {}),
      })
      const baseBranch = await prepareFreshClone(
        stagingRoot,
        workspaceRootSpec.requestedBase,
        input.signal,
      )
      const currentEntries = await readdir(workspacePath)
      if (currentEntries.length) {
        throw new ProjectRepositoryError(
          `目标工作区在拉取期间出现新内容，已保留原目录：${workspacePath}`,
          'target_repository_conflict',
          409,
        )
      }
      throwIfAborted(input.signal)
      await rm(workspacePath, { recursive: true, force: true })
      try {
        await rename(stagingRoot, workspacePath)
      } catch (error) {
        await mkdir(workspacePath, { recursive: true, mode: 0o700 }).catch(() => undefined)
        throw error
      }
      createdRepoPaths.push(workspacePath)
      emptyDirsToRestore.push(workspacePath)
      bases.set(workspaceRootSpec.id, baseBranch)
    } catch (error) {
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined)
      if (!await exists(workspacePath)) {
        await mkdir(workspacePath, { recursive: true, mode: 0o700 }).catch(() => undefined)
      }
      if (input.signal?.aborted) throw repositoryCancelled()
      if (error instanceof ProjectRepositoryError) throw error
      const classified = classifiedRemoteError(workspaceRootSpec, errorText(error))
      if (classified) throw classified
      throw new ProjectRepositoryError(
        `仓库「${workspaceRootSpec.name}」克隆失败：${errorText(error)}`,
        'git_clone_failed',
        422,
      )
    }
  } else {
    // staging 放在工作区同级目录。进程异常退出时不会把“工作区非空”的脏状态留给下次拉取。
    const stagingRoot = join(
      dirname(workspacePath),
      `.alflow-bind-staging-${process.pid}-${randomUUID()}`,
    )
    const staged: Array<{ spec: RepositorySpec; path: string; baseBranch: string }> = []
    try {
      await mkdir(stagingRoot, { recursive: true, mode: 0o700 })
      for (const spec of newSpecs) {
        throwIfAborted(input.signal)
        const stagedPath = join(stagingRoot, `repo-${safeSegment(spec.id)}`)
        try {
          await cloneRemote(spec.remoteUrl, stagedPath, {
            ...(input.signal ? { signal: input.signal } : {}),
          })
        } catch (error) {
          if (input.signal?.aborted) throw repositoryCancelled()
          const classified = classifiedRemoteError(spec, errorText(error))
          if (classified) throw classified
          throw new ProjectRepositoryError(
            `仓库「${spec.name}」克隆失败：${errorText(error)}`,
            'git_clone_failed',
            422,
          )
        }
        const baseBranch = await prepareFreshClone(stagedPath, spec.requestedBase, input.signal)
        staged.push({ spec, path: stagedPath, baseBranch })
      }

      for (const spec of existingSpecs) {
        bases.set(spec.id, await prepareExistingRepository(spec, input.signal))
      }

      for (const item of staged) {
        if (await exists(item.spec.targetPath)) {
          throw new ProjectRepositoryError(
            `目标目录在准备期间被占用：${item.spec.targetPath}`,
            'target_repository_conflict',
            409,
          )
        }
        await mkdir(dirname(item.spec.targetPath), { recursive: true })
        await rename(item.path, item.spec.targetPath)
        createdRepoPaths.push(item.spec.targetPath)
        bases.set(item.spec.id, item.baseBranch)
      }
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined)
    } catch (error) {
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined)
      await removePreparedRepositoryPaths(createdRepoPaths, emptyDirsToRestore)
      if (input.signal?.aborted) throw repositoryCancelled()
      if (error instanceof ProjectRepositoryError) throw error
      throw new ProjectRepositoryError(`准备项目仓库失败：${errorText(error)}`, 'project_repository_failed', 422)
    }
  }

  const next = JSON.parse(JSON.stringify(input.project)) as Project
  const cloned: PreparedProjectRepositories['cloned'] = []
  for (const spec of specs) {
    const baseBranch = bases.get(spec.id)!
    cloned.push({
      id: spec.id,
      name: spec.name,
      repoPath: spec.targetPath,
      remoteUrl: spec.remoteUrl,
      baseBranch,
    })
    if (spec.kind === 'primary') {
      next.repoPath = spec.targetPath
      next.worktreesRoot = projectWorktreesRoot
      next.gitRemoteUrl = spec.remoteUrl
      next.gitProvider = detectProvider(spec.remoteUrl)
      next.baseBranch = baseBranch
      next.releaseBranch = baseBranch
      continue
    }
    const repo = next.repositories?.find((item) => item.id === spec.id)
    if (!repo) continue
    repo.repoPath = spec.targetPath
    repo.worktreesRoot = join(projectWorktreesRoot, safeSegment(repo.id))
    repo.gitRemoteUrl = spec.remoteUrl
    repo.baseBranch = baseBranch
  }
  return {
    project: next,
    createdRepoPaths,
    emptyDirsToRestore,
    reusedRepoPaths: existingSpecs.map((spec) => spec.targetPath),
    cloned,
  }
}
