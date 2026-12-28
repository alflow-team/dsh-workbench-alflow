// 本机文档定位：任务 worktree → 已合并主仓（文件须在 mergedRev 树里）→ 本机缓存 → 裸文件名搜索。
//
// util.open / util.resolvePath / util.image 的本机路径解析只依赖这些函数，不需要登录、也不联网，
// 因此独立成文件，供本机打开与文档数据层共用。
import { execFile } from 'node:child_process'
import { readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, posix } from 'node:path'
import { promisify } from 'node:util'
import type { Project, ProjectRepositoryBinding, Ticket } from '../domain/types'
import type { WorkbenchService } from '../domain/service'
import { secretFileNameRule } from '../utils/secret-names'
import { readServiceSnapshot, type ReadableWorkbenchService } from './read-service'

/** 文档类型（与 docs-types.ts / client 侧同一套取值；本文件不 import 闭源模块，故在此定义）。 */
export type DocKind = 'text' | 'markdown' | 'code' | 'image' | 'pdf' | 'html' | 'office' | 'archive' | 'binary' | 'other'

const execFileAsync = promisify(execFile)
const BARE_NAME_SEARCH_LIMIT = 50_000
const CACHE_DIR_NAME = 'docs-cache'

// ── 缓存路径与只读查询（原 docs-cache.ts；写入 / 淘汰仍在 docs-cache.ts）────────────

export interface DocsCacheEntry {
  href: string
  repo?: string
  /** 票目录内的文件名。 */
  file: string
  kind: DocKind
  bytes: number
  fetchedAt: number
}

export interface ResolvedWorktreeRoots {
  /** 项目显式配置的 worktreesRoot；缺省时与 service.worktreesRootForProject 同口径。 */
  worktreesRoot?: string
}

/** 缓存根：<worktreesRoot>/<projectId>/docs-cache。 */
export function docsCacheRoot(project: ResolvedWorktreeRoots, projectId: string, dataRoot?: string): string {
  const root = project.worktreesRoot
    ?? join(dataRoot ?? join(homedir(), '.alflow-workbench'), 'worktrees')
  return join(root, projectId, CACHE_DIR_NAME)
}

export function docsCacheTicketDir(cacheRoot: string, ticketId: string): string {
  // ticketId 只可能是 uuid / 安全 id；仍过滤路径分隔符，杜绝穿越。
  const safe = ticketId.replace(/[^A-Za-z0-9._-]/g, '_')
  return join(cacheRoot, safe)
}

export function docsCacheKey(href: string, repo?: string): string {
  return `${repo ?? ''}:${href}`
}

export async function readDocsManifest(ticketDir: string): Promise<DocsCacheEntry[]> {
  try {
    const parsed = JSON.parse(await readFile(join(ticketDir, 'manifest.json'), 'utf8')) as unknown
    return Array.isArray(parsed) ? parsed.filter((entry) => entry && typeof entry === 'object' && typeof entry.file === 'string') : []
  } catch {
    return []
  }
}

export function findDocsCacheEntry(entries: DocsCacheEntry[], href: string, repo?: string): DocsCacheEntry | undefined {
  const key = docsCacheKey(href, repo)
  return entries.find((entry) => docsCacheKey(entry.href, entry.repo) === key)
}

// ── 小工具：href / 密钥规则（原 docs.ts）────────────────────────────────────────
export function baseNameOfPath(href: string): string {
  const cleaned = href.replace(/\\/g, '/').replace(/[?#].*$/, '').replace(/\/+$/, '')
  return cleaned.slice(cleaned.lastIndexOf('/') + 1) || cleaned
}

export function isUrlHref(href: string): boolean {
  return /^(https?:|mailto:)/i.test(href)
}

/** 把 `..` / 重复分隔符收敛成 POSIX 相对路径；越界（以 .. 开头）返回 undefined。 */
export function normalizeRelativeHref(href: string): string | undefined {
  const unified = href.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!unified || unified.startsWith('/')) return undefined
  const normalized = posix.normalize(unified)
  if (normalized === '..' || normalized.startsWith('../') || posix.isAbsolute(normalized)) return undefined
  return normalized
}

export function secretRuleFor(href: string): string | undefined {
  return secretFileNameRule(baseNameOfPath(href))
}

export function compareCodePoints(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

// ── 仓库 / worktree 引用 ──────────────────────────────────────────────────────

export interface RepoRef {
  /** 主仓库为 undefined；关联仓库 = ProjectRepositoryBinding.id。 */
  id?: string
  name: string
  repoPath?: string
  worktreePath?: string
  branch?: string
  base?: string
  mergedRev?: string
  mergedAt?: number
  /** 关联仓库文件在清单里的路径前缀（nested = mountPath，sibling = relativePath）。 */
  prefix: string
  layout: 'primary' | 'nested' | 'sibling'
}

export function normalizeMountPath(binding: ProjectRepositoryBinding): string {
  const explicit = binding.mountPath?.trim()
  if (explicit) return explicit.replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '')
  return binding.name.replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '')
}

export function repoRefs(ticket: Ticket, project: Project): RepoRef[] {
  const refs: RepoRef[] = [{
    name: project.name,
    repoPath: project.repoPath,
    worktreePath: ticket.worktree?.path,
    branch: ticket.worktree?.branch,
    base: ticket.worktree?.base ?? project.baseBranch,
    mergedRev: ticket.mergedRev,
    mergedAt: ticket.mergedAt,
    prefix: '',
    layout: 'primary',
  }]
  for (const binding of project.repositories ?? []) {
    const worktree = binding.id ? ticket.repositoryWorktrees?.[binding.id] : undefined
    const merge = binding.id ? ticket.repositoryMerges?.[binding.id] : undefined
    const layout = binding.layout ?? 'nested'
    refs.push({
      id: binding.id,
      name: binding.name,
      repoPath: binding.repoPath,
      worktreePath: worktree?.path,
      branch: worktree?.branch,
      base: worktree?.base ?? binding.baseBranch ?? project.baseBranch,
      mergedRev: merge?.mergedRev,
      mergedAt: merge?.mergedAt,
      prefix: layout === 'nested' ? normalizeMountPath(binding) : (binding.relativePath || binding.name).replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, ''),
      layout,
    })
  }
  return refs
}

export async function pathExists(path: string | undefined): Promise<false | 'file' | 'dir'> {
  if (!path) return false
  const info = await stat(path).catch(() => undefined)
  if (!info) return false
  return info.isDirectory() ? 'dir' : 'file'
}

/** 任务 worktree 目录须仍存在且是 git worktree（linked worktree 有 .git 文件）。 */
export async function worktreeAlive(path: string | undefined): Promise<boolean> {
  if (!path) return false
  if ((await pathExists(path)) !== 'dir') return false
  return (await pathExists(join(path, '.git'))) !== false
}

export async function gitText(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    })
    return stdout
  } catch {
    return undefined
  }
}

/**
 * 列路径的 git 调用统一走 `-z`（与 `git/commit-worktree.ts` 同一做法）。git 默认把非 ASCII / 含引号 / 含控制字符的路径
 * 输出成 C 风格引号 + 八进制转义（`"docs/\346\212\245.pdf"`，core.quotePath），`-c core.quotePath=false` 也仍会给含 `"` 的路径加引号；
 * `-z` 下路径原样、按 NUL 分隔，Windows / macOS 都用 `/`。返回去掉空字段后的字段列表；git 失败返回 undefined。
 */
export async function gitFieldsZ(cwd: string, args: string[]): Promise<string[] | undefined> {
  const out = await gitText(cwd, [...args, '-z'])
  return out === undefined ? undefined : out.split('\0').filter((field) => field.length > 0)
}

/** 文件是否存在于某个提交的树里（已合并回退主仓的前提）。 */
export async function existsInCommit(repoPath: string, commit: string, relativePath: string): Promise<boolean> {
  const out = await gitText(repoPath, ['cat-file', '-e', `${commit}:${relativePath.replace(/\\/g, '/')}`])
  return out !== undefined
}

export function stripPrefix(href: string, prefix: string): string {
  return prefix && href.startsWith(`${prefix}/`) ? href.slice(prefix.length + 1) : href
}

export const KNOWN_KINDS = new Set(['text', 'markdown', 'code', 'image', 'pdf', 'html', 'office', 'archive', 'binary', 'other'])

// ── 本机解析 ─────────────────────────────────────────────────────────────────

export interface LocalResolutionScope {
  /** mention 层允许回退到客户端传入的 workspacePath。 */
  allowWorkspace: boolean
  /** 票已合并时允许回退主仓 checkout（文件须在 mergedRev 树里）。 */
  allowMergedMain: boolean
  /** 本机缓存（按 repo:href 查 manifest）。 */
  allowCache: boolean
  changedPaths?: Set<string>
}

export type LocalResolution =
  | { status: 'denied'; rule: string }
  | { status: 'external' }
  | { status: 'invalid'; reason: string }
  | {
      status: 'found'
      absolutePath: string
      /** 规范化后的 href：worktree 相对路径或绝对路径。 */
      href: string
      via: 'worktree' | 'workspace' | 'merged' | 'cache' | 'absolute'
      bytes: number
      isDirectory: boolean
      repo?: string
      fromCache: boolean
    }
  | { status: 'missing'; reason?: string }

export interface LocalContext {
  ticket: Ticket
  project: Project
  refs: RepoRef[]
  workspacePath?: string
  cacheTicketDir?: string
  cacheEntries?: DocsCacheEntry[]
  /**
   * 一次请求内按 worktree 缓存的 `git ls-files -co --exclude-standard` 结果（裸文件名搜索用，P3-1）：
   * 列表中转一次可能带几百个裸文件名候选，不缓存就是每个候选起一轮 git 子进程。key = worktree 路径；undefined = git 失败。
   */
  listedFiles?: Map<string, string[] | undefined>
}

export async function statFile(path: string): Promise<{ bytes: number; isDirectory: boolean } | undefined> {
  const info = await stat(path).catch(() => undefined)
  if (!info) return undefined
  return { bytes: info.size, isDirectory: info.isDirectory() }
}

/**
 * 本机定位到文件 / 目录。`absolutePath` 是 realpath：符号链接按真实目标算。
 * realpath 的 basename 再过一遍密钥规则（安全审查 P2-1）：href 本身是朴素名（`docs/notes.md`）但指向 `.env` / `secrets.json`
 * 时按命中规则拒绝——list 标 denied、fetch 回 forbidden、归属设备侧回传前拦下。Windows 上的 8.3 短名（`CREDE~1.JSON`）
 * 也靠这一道覆盖（`fs.promises.realpath` 在 Windows 返回长名）。本机打开本来不受作用域限制，这里是为了 denied 标记一致。
 */
export async function found(path: string, href: string, via: Extract<LocalResolution, { status: 'found' }>['via'], repo?: string): Promise<LocalResolution> {
  const info = await statFile(path)
  if (!info) return { status: 'missing' }
  const absolutePath = await realpath(path).catch(() => path)
  const rule = secretRuleFor(absolutePath)
  if (rule) return { status: 'denied', rule }
  return {
    status: 'found',
    absolutePath,
    href,
    via,
    bytes: info.isDirectory ? 0 : info.bytes,
    isDirectory: info.isDirectory,
    ...(repo ? { repo } : {}),
    fromCache: via === 'cache',
  }
}

export async function lookupCache(ctx: LocalContext, href: string, repo?: string): Promise<LocalResolution | undefined> {
  if (!ctx.cacheTicketDir) return undefined
  if (!ctx.cacheEntries) ctx.cacheEntries = await readDocsManifest(ctx.cacheTicketDir)
  const entry = findDocsCacheEntry(ctx.cacheEntries, href, repo)
  if (!entry) return undefined
  const resolved = await found(join(ctx.cacheTicketDir, entry.file), href, 'cache', repo)
  if (resolved.status === 'found') {
    resolved.bytes = entry.bytes
    resolved.href = href
  }
  return resolved
}

/**
 * 相对路径（含 `/`）按顺序尝试：任务 worktree → workspacePath → 已合并主仓 → 缓存。
 * repo 指定关联仓库时只在该仓库的 worktree / 主仓里找；否则先主仓库再关联仓库（nested 布局直接落在主 worktree 下）。
 */
export async function resolveRelative(ctx: LocalContext, rawHref: string, repo: string | undefined, scope: LocalResolutionScope): Promise<LocalResolution> {
  const href = normalizeRelativeHref(rawHref)
  if (href === undefined) return { status: 'invalid', reason: '路径不合法（含 .. 或绝对路径）' }
  // 关联仓库只在该 href 带它的前缀、或显式指定 repo 时参与；否则裸相对路径只按主仓库解析。
  const targets = repo
    ? ctx.refs.filter((ref) => ref.id === repo)
    : ctx.refs.filter((ref) => ref.layout === 'primary' || !ref.prefix || href.startsWith(`${ref.prefix}/`))
  if (repo && !targets.length) return { status: 'missing', reason: `仓库 ${repo} 未登记` }

  // 1. 任务 worktree（主仓库 nested 布局的关联仓库文件就在主 worktree 下；sibling 布局在并列目录）。
  for (const ref of targets) {
    if (!ref.worktreePath || !(await worktreeAlive(ref.worktreePath))) continue
    const inner = stripPrefix(href, ref.prefix)
    const candidate = join(ref.worktreePath, inner)
    const hit = await found(candidate, href, 'worktree', ref.id)
    if (hit.status === 'denied' || hit.status === 'found') return hit
  }
  // 2. 客户端随请求传入的会话工作区（只有 mention 层）。
  if (scope.allowWorkspace && ctx.workspacePath) {
    const hit = await found(join(ctx.workspacePath, href), href, 'workspace')
    if (hit.status === 'denied' || hit.status === 'found') return hit
  }
  // 3. 票已合并：主仓 checkout，且文件必须存在于 mergedRev 这棵树里（checkout 可能停在别的分支）。
  if (scope.allowMergedMain) {
    for (const ref of targets) {
      if (!ref.repoPath || !ref.mergedRev) continue
      const inner = stripPrefix(href, ref.prefix)
      if (!(await existsInCommit(ref.repoPath, ref.mergedRev, inner))) continue
      const hit = await found(join(ref.repoPath, inner), href, 'merged', ref.id)
      if (hit.status === 'denied' || hit.status === 'found') return hit
    }
  }
  // 4. 本机缓存。
  if (scope.allowCache) {
    const hit = await lookupCache(ctx, href, repo)
    if (hit) return hit
  }
  return { status: 'missing' }
}

/**
 * 裸文件名：在任务 worktree 内用 `git ls-files -co --exclude-standard` 枚举后按 basename 匹配。
 * 唯一命中采用；多命中优先 docs/ 下 → 在 changed 列表里 → 路径最短 → 码位序。
 */
export async function resolveBareName(ctx: LocalContext, name: string, scope: LocalResolutionScope): Promise<LocalResolution & { matchedFrom?: string }> {
  // 不含 / 的名字先按 worktree 根下的直接路径看一眼，但只认目录（目录不参与 basename 搜索与多命中排序）。
  for (const ref of ctx.refs) {
    if (!ref.worktreePath || !(await worktreeAlive(ref.worktreePath))) continue
    const direct = await found(join(ref.worktreePath, name), name, 'worktree', ref.id)
    if (direct.status === 'denied') return direct
    if (direct.status === 'found' && direct.isDirectory) return direct
  }
  const matches: Array<{ path: string; ref: RepoRef }> = []
  for (const ref of ctx.refs) {
    if (!ref.worktreePath || !(await worktreeAlive(ref.worktreePath))) continue
    const listed = await listedFilesOf(ctx, ref.worktreePath)
    if (!listed) continue
    for (const rel of listed.slice(0, BARE_NAME_SEARCH_LIMIT)) {
      if (baseNameOfPath(rel) !== name) continue
      matches.push({ path: ref.prefix ? `${ref.prefix}/${rel}` : rel, ref })
    }
  }
  if (!matches.length) {
    if (scope.allowWorkspace && ctx.workspacePath) {
      const hit = await found(join(ctx.workspacePath, name), name, 'workspace')
      if (hit.status === 'denied') return hit
      if (hit.status === 'found') return hit
    }
    if (scope.allowCache) {
      const hit = await lookupCache(ctx, name)
      if (hit) return hit
    }
    return { status: 'missing' }
  }
  const unique = [...new Set(matches.map((match) => match.path))]
  unique.sort((left, right) => {
    const inDocs = Number(!left.startsWith('docs/')) - Number(!right.startsWith('docs/'))
    if (inDocs !== 0) return inDocs
    const inChanged = Number(!scope.changedPaths?.has(left)) - Number(!scope.changedPaths?.has(right))
    if (inChanged !== 0) return inChanged
    const length = left.length - right.length
    if (length !== 0) return length
    return compareCodePoints(left, right)
  })
  const picked = unique[0]!
  const ref = matches.find((match) => match.path === picked)!.ref
  const hit = await found(join(ref.worktreePath!, stripPrefix(picked, ref.prefix)), picked, 'worktree', ref.id)
  if (hit.status === 'denied') return hit
  if (hit.status !== 'found') return { status: 'missing' }
  return unique.length > 1 ? { ...hit, matchedFrom: `多个同名文件，已选 ${picked}` } : hit
}

/**
 * 裸文件名搜索用的 worktree 文件清单：一次请求内每个 worktree 只向 git 问一次（P3-1）。
 * git 失败（undefined）同样缓存——用 has() 判断而不是 get() !== undefined，否则同一请求里每个裸文件名候选都会再起一次注定失败的子进程
 * （代码审查第 3 轮 N-2）。
 */
export async function listedFilesOf(ctx: LocalContext, worktreePath: string): Promise<string[] | undefined> {
  if (!ctx.listedFiles) return gitFieldsZ(worktreePath, ['ls-files', '-co', '--exclude-standard'])
  if (ctx.listedFiles.has(worktreePath)) return ctx.listedFiles.get(worktreePath)
  const listed = await gitFieldsZ(worktreePath, ['ls-files', '-co', '--exclude-standard'])
  ctx.listedFiles.set(worktreePath, listed)
  return listed
}

/** 本机解析总入口（密钥 → URL → 绝对路径 → 相对路径 → 裸文件名）。 */
export async function resolveLocal(ctx: LocalContext, rawHref: string, repo: string | undefined, scope: LocalResolutionScope): Promise<LocalResolution & { matchedFrom?: string }> {
  const href = rawHref.trim()
  const rule = secretRuleFor(href)
  if (rule) return { status: 'denied', rule }
  if (isUrlHref(href)) return { status: 'external' }
  let expanded = href.replace(/^file:\/\//, '')
  if (expanded === '~') expanded = homedir()
  else if (expanded.startsWith('~/')) expanded = join(homedir(), expanded.slice(2))
  if (isAbsolute(expanded)) {
    // 绝对路径本机存在就用；绝对路径只在产生它的机器上有意义，不作为可移植引用。
    return found(expanded, expanded, 'absolute')
  }
  const withoutQuery = expanded.replace(/[?#].*$/, '')
  if (withoutQuery.includes('/')) return resolveRelative(ctx, withoutQuery, repo, scope)
  return resolveBareName(ctx, withoutQuery, scope)
}

/**
 * util.open / util.resolvePath 复用（#21 C12）：任务详情里的相对路径 / 裸文件名按
 * 任务 worktree → 已合并主仓 → 本机缓存 → 裸文件名在 worktree 内搜索 定位；不再回退到项目主仓任意路径或进程 cwd。
 */
export async function resolveLocalDocForTicket(
  service: ReadableWorkbenchService & Partial<Pick<WorkbenchService, 'worktreesRootForProject'>>,
  ticket: Ticket,
  rel: string,
  dataRoot?: string,
): Promise<string | undefined> {
  const { state } = await readServiceSnapshot(service)
  const project = state.projects.find((item) => item.id === ticket.projectId)
  if (!project) return undefined
  const merged = !!(ticket.mergedAt || ticket.mergedRev)
  const cacheRoot = docsCacheRoot({ worktreesRoot: project.worktreesRoot ?? service.worktreesRootForProject?.(project) }, project.id, dataRoot)
  const ctx: LocalContext = { ticket, project, refs: repoRefs(ticket, project), cacheTicketDir: docsCacheTicketDir(cacheRoot, ticket.id) }
  const resolved = await resolveLocal(ctx, rel, undefined, { allowWorkspace: false, allowMergedMain: merged, allowCache: true })
  return resolved.status === 'found' ? resolved.absolutePath : undefined
}
