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
import { docLabelFallback, isGitInternalHref } from '../domain/doc-links'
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

/**
 * 票是否已合并（允许回退主仓）：主仓库 mergedRev/mergedAt，或任一关联仓库有合并记录（P1-7 多仓库：发版类票可能只合并了插件仓，
 * 主仓库 mergedRev 为空——#63）。每个 ref 仍只按自己的 mergedRev 回退，这里只是总开关。
 */
export function ticketMerged(ticket: Ticket): boolean {
  return !!(ticket.mergedAt || ticket.mergedRev) || Object.keys(ticket.repositoryMerges ?? {}).length > 0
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
  /**
   * #73 E：允许回退到项目登记的仓库检出（主仓 + 关联仓 repoPath），仅 mention 层且 href 不在本票 changed 列表；
   * output / changed 层保持严格作用域（AC-28）。打开请求与归属设备侧不知道层级，与清单对同一 href 放行一致。
   */
  allowProjectCheckout?: boolean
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
      via: 'worktree' | 'workspace' | 'merged' | 'cache' | 'absolute' | 'project-checkout'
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
  /** #73 B：按仓库路径缓存的老票关联仓 mergedRev 回退（origin/<base> HEAD）；undefined = 没有。 */
  mergedRevFallback?: Map<string, string | undefined>
  /** #73 D：按 href 缓存的「本机 worktree / 绝对路径是否存在」。 */
  existence?: Map<string, boolean>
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
 * 安全审查 S-1：href 层的 `.git` 拦截可被符号链接绕过（`docs/gitlink.md → ../.git/config`），所以 realpath 之后
 * 还要过一遍 isGitInternalHref —— found() 是 worktree / workspace / merged / cache / project-checkout / absolute 的共用出口。
 */
export async function found(path: string, href: string, via: Extract<LocalResolution, { status: 'found' }>['via'], repo?: string): Promise<LocalResolution> {
  const info = await statFile(path)
  if (!info) return { status: 'missing' }
  const absolutePath = await realpath(path).catch(() => path)
  if (isGitInternalHref(absolutePath)) return { status: 'invalid', reason: '不读取 .git 元数据' }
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
 * 相对路径（含 `/`）按顺序尝试：
 * 1. 任务 worktree（主仓库 nested 布局的关联仓库文件就在主 worktree 下；sibling 布局在并列目录）
 * 2. 客户端随请求传入的会话工作区（只有 mention 层）
 * 3. 票已合并：主仓 checkout，且文件必须存在于 mergedRev 这棵树里（checkout 可能停在别的分支）
 * 4. 本机缓存
 * 5. #73 A/B：其余关联仓库的 worktree → 已合并主仓（裸相对路径回退关联仓；主仓与前缀命中的仓库始终优先，同路径歧义不改变现有行为）
 * 6. #73 E：mention 层且不在本票 changed 列表 → 项目登记的仓库检出（标「主仓版本（非任务产出）」）
 * repo 指定关联仓库时只在该仓库的 worktree / 主仓里找；否则第一轮先主仓库、再 href 带其前缀的关联仓库（nested 布局直接落在主 worktree 下）。
 */
export async function resolveRelative(ctx: LocalContext, rawHref: string, repo: string | undefined, scope: LocalResolutionScope): Promise<LocalResolution> {
  const href = normalizeRelativeHref(rawHref)
  if (href === undefined) return { status: 'invalid', reason: '路径不合法（含 .. 或绝对路径）' }
  const first = repo
    ? ctx.refs.filter((ref) => ref.id === repo)
    : ctx.refs.filter((ref) => ref.layout === 'primary' || !ref.prefix || href.startsWith(`${ref.prefix}/`))
  if (repo && !first.length) return { status: 'missing', reason: `仓库 ${repo} 未登记` }
  const fallback = repo ? [] : ctx.refs.filter((ref) => !first.includes(ref))
  // href 带关联仓前缀、文件经主 worktree（nested 布局）命中时，repo 仍回填该关联仓，客户端打开请求原样回传。
  const prefixedRepo = repo ? undefined : ctx.refs.find((ref) => ref.prefix && href.startsWith(`${ref.prefix}/`))?.id

  const tryWorktrees = async (refs: RepoRef[]): Promise<LocalResolution | undefined> => {
    for (const ref of refs) {
      if (!ref.worktreePath || !(await worktreeAlive(ref.worktreePath))) continue
      const inner = stripPrefix(href, ref.prefix)
      const hit = await found(join(ref.worktreePath, inner), href, 'worktree', ref.id ?? prefixedRepo)
      if (hit.status === 'denied' || hit.status === 'found' || hit.status === 'invalid') return hit
    }
    return undefined
  }
  const tryMerged = async (refs: RepoRef[]): Promise<LocalResolution | undefined> => {
    if (!scope.allowMergedMain) return undefined
    for (const ref of refs) {
      if (!ref.repoPath) continue
      const mergedRev = await effectiveMergedRev(ctx, ref)
      if (!mergedRev) continue
      const inner = stripPrefix(href, ref.prefix)
      if (!(await existsInCommit(ref.repoPath, mergedRev, inner))) continue
      const hit = await found(join(ref.repoPath, inner), href, 'merged', ref.id ?? prefixedRepo)
      if (hit.status === 'denied' || hit.status === 'found' || hit.status === 'invalid') return hit
    }
    return undefined
  }

  // 1. 任务 worktree。
  const viaWorktree = await tryWorktrees(first)
  if (viaWorktree) return viaWorktree
  // 2. 客户端随请求传入的会话工作区（只有 mention 层）。
  if (scope.allowWorkspace && ctx.workspacePath) {
    const hit = await found(join(ctx.workspacePath, href), href, 'workspace')
    if (hit.status === 'denied' || hit.status === 'found' || hit.status === 'invalid') return hit
  }
  // 3. 票已合并：主仓 checkout。
  const viaMerged = await tryMerged(first)
  if (viaMerged) return viaMerged
  // 4. 本机缓存。
  if (scope.allowCache) {
    const hit = await lookupCache(ctx, href, repo)
    if (hit) return hit
  }
  // 5. #73 A / B：其余关联仓库（worktree → 已合并主仓）。
  const viaSecondaryWorktree = await tryWorktrees(fallback)
  if (viaSecondaryWorktree) return viaSecondaryWorktree
  const viaSecondaryMerged = await tryMerged(fallback)
  if (viaSecondaryMerged) return viaSecondaryMerged
  // 6. #73 E：mention 层回退项目登记的仓库检出；在本票 changed 列表里的文件不回退（那是本任务产出，缺失就该显示缺失）。
  if (scope.allowProjectCheckout && !isChangedPath(ctx, scope.changedPaths, href)) {
    for (const ref of ctx.refs) {
      if (!ref.repoPath) continue
      const inner = stripPrefix(href, ref.prefix)
      const hit = await found(join(ref.repoPath, inner), href, 'project-checkout', ref.id ?? prefixedRepo)
      if (hit.status === 'denied' || hit.status === 'found' || hit.status === 'invalid') return hit
    }
  }
  return { status: 'missing' }
}

/**
 * 关联仓库回退主仓用的 mergedRev：优先逐仓合并记录（P1-7 repositoryMerges）；#73 B：P1-7 之前合并的老票没有逐仓记录时，
 * 用该仓 `origin/<base>`（再退本地 `<base>`）的 HEAD 并仍按 via: 'merged' 处理。有逐仓记录却缺这一仓 = 该仓未合并，不回退。
 */
export async function effectiveMergedRev(ctx: LocalContext, ref: RepoRef): Promise<string | undefined> {
  if (ref.mergedRev) return ref.mergedRev
  if (ref.layout === 'primary' || !ref.id || !ref.repoPath || !ticketMerged(ctx.ticket)) return undefined
  if (Object.keys(ctx.ticket.repositoryMerges ?? {}).length) return undefined
  if (!ctx.mergedRevFallback) ctx.mergedRevFallback = new Map()
  if (ctx.mergedRevFallback.has(ref.repoPath)) return ctx.mergedRevFallback.get(ref.repoPath)
  const base = ref.base ?? 'main'
  const rev = (await gitText(ref.repoPath, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}^{commit}`]))
    ?? (await gitText(ref.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${base}^{commit}`]))
  const value = rev?.trim() || undefined
  ctx.mergedRevFallback.set(ref.repoPath, value)
  return value
}

/** href 是否在本票 changed 列表（关联仓条目带前缀，裸路径按各关联仓前缀各比一次）。 */
function isChangedPath(ctx: LocalContext, changedPaths: Set<string> | undefined, href: string): boolean {
  if (!changedPaths?.size) return false
  if (changedPaths.has(href)) return true
  return ctx.refs.some((ref) => !!ref.prefix && changedPaths.has(`${ref.prefix}/${href}`))
}

/** 本机任务 worktree（主仓 + 关联仓）或绝对路径下是否存在该文件 / 目录（#73 D 保留「本机确实有」的产物；按 href 缓存）。 */
export async function hrefExistsLocally(ctx: Pick<LocalContext, 'refs' | 'existence'>, href: string): Promise<boolean> {
  if (!ctx.existence) ctx.existence = new Map()
  const cached = ctx.existence.get(href)
  if (cached !== undefined) return cached
  let exists = false
  // #96 O4：`~/…` 与 resolveLocalOnce 同一展开规则（产物类引用本机确有才保留）。
  let expanded = href
  if (expanded === '~') expanded = homedir()
  else if (expanded.startsWith('~/')) expanded = join(homedir(), expanded.slice(2))
  if (isAbsolute(expanded)) {
    exists = (await pathExists(expanded)) !== false
  } else {
    for (const ref of ctx.refs) {
      if (!ref.worktreePath || !(await worktreeAlive(ref.worktreePath))) continue
      if ((await pathExists(join(ref.worktreePath, stripPrefix(href, ref.prefix)))) !== false) {
        exists = true
        break
      }
    }
  }
  ctx.existence.set(href, exists)
  return exists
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
    if (direct.status === 'denied' || direct.status === 'invalid') return direct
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
      if (hit.status === 'denied' || hit.status === 'invalid') return hit
      if (hit.status === 'found') return hit
    }
    if (scope.allowCache) {
      const hit = await lookupCache(ctx, name)
      if (hit) return hit
    }
    // #96 B3（O5 + O8）：省略前缀 / 裸文件名仅在 mention 层回退项目登记的仓库检出。
    // 全项目（跨仓合计）唯一命中才采用；多命中不选、零命中仍 missing；沿用 changed / 密钥 / .git / 作用域既有约束。
    if (scope.allowProjectCheckout) {
      const checkoutMatches: Array<{ path: string; rel: string; ref: RepoRef }> = []
      for (const ref of ctx.refs) {
        if (!ref.repoPath) continue
        const listed = await listedFilesOf(ctx, ref.repoPath)
        if (!listed) continue
        for (const rel of listed.slice(0, BARE_NAME_SEARCH_LIMIT)) {
          if (baseNameOfPath(rel) !== name) continue
          const path = ref.prefix ? `${ref.prefix}/${rel}` : rel
          // 任务分支里 changed 的文件不从检出复活（与路径形 E 同一守卫）。
          if (isChangedPath(ctx, scope.changedPaths, path)) continue
          checkoutMatches.push({ path, rel, ref })
        }
      }
      if (checkoutMatches.length === 1) {
        const picked = checkoutMatches[0]!
        const hit = await found(join(picked.ref.repoPath!, picked.rel), picked.path, 'project-checkout', picked.ref.id)
        if (hit.status === 'denied' || hit.status === 'invalid') return hit
        return hit.status === 'found' ? hit : { status: 'missing' }
      }
      if (checkoutMatches.length > 1) return { status: 'missing', reason: '多个同名文件（项目检出），未自动选择' }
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
  if (hit.status === 'denied' || hit.status === 'invalid') return hit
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
  const resolved = await resolveLocalOnce(ctx, rawHref, repo, scope)
  if (resolved.status !== 'missing') return resolved
  // #73 复审问题 3 的兼容兜底：cleanDocPath 不再剥「标签：裸文件名」前缀（余下部分不含 `/`）。
  // 完整 href 未命中时再剥一次标签试（如 `依赖/合规：package.json`），保住既有的可打开性；
  // 完整路径存在时优先命中它，不会被剥成同名但不同的裸文件名。
  const fallback = docLabelFallback(rawHref)
  if (!fallback) return resolved
  const retried = await resolveLocalOnce(ctx, fallback, repo, scope)
  return retried.status === 'missing' ? resolved : retried
}

async function resolveLocalOnce(ctx: LocalContext, rawHref: string, repo: string | undefined, scope: LocalResolutionScope): Promise<LocalResolution & { matchedFrom?: string }> {
  const href = rawHref.trim()
  const rule = secretRuleFor(href)
  if (rule) return { status: 'denied', rule }
  if (isUrlHref(href)) return { status: 'external' }
  let expanded = href.replace(/^file:\/\//, '')
  if (expanded === '~') expanded = homedir()
  else if (expanded.startsWith('~/')) expanded = join(homedir(), expanded.slice(2))
  const withoutQuery = expanded.replace(/[?#].*$/, '')
  // #73 复审问题 2：项目检出回退（E）不得成为读取 `.git` 内部（config / HEAD / objects）的入口。
  // 放在绝对路径分支之前，裸路径 / 绝对路径 / 裸文件名一并拦下（relay 的 invalid → forbidden）。
  if (isGitInternalHref(withoutQuery)) return { status: 'invalid', reason: '不读取 .git 元数据' }
  if (isAbsolute(expanded)) {
    // 绝对路径本机存在就用；绝对路径只在产生它的机器上有意义，不作为可移植引用。
    return found(expanded, expanded, 'absolute')
  }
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
  const merged = ticketMerged(ticket)
  const cacheRoot = docsCacheRoot({ worktreesRoot: project.worktreesRoot ?? service.worktreesRootForProject?.(project) }, project.id, dataRoot)
  const ctx: LocalContext = { ticket, project, refs: repoRefs(ticket, project), cacheTicketDir: docsCacheTicketDir(cacheRoot, ticket.id) }
  const resolved = await resolveLocal(ctx, rel, undefined, { allowWorkspace: false, allowMergedMain: merged, allowCache: true })
  return resolved.status === 'found' ? resolved.absolutePath : undefined
}
