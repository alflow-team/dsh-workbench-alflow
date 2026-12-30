import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { lstat, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { renameWithRetry } from '../utils/rename-retry'
import type { TaskRuntimeSnapshot } from '../domain/types'

export { renameWithRetry } from '../utils/rename-retry'

const execFileAsync = promisify(execFile)

const PACKAGE_NAME = 'dsh-workbench-alflow'
const HOST_ENTRY = 'dsh/server.js'
const MANIFEST = 'package.json'
const HOT_APPLY_PATHS = new Set([MANIFEST, 'lib/client.js'])

/** 工具层 / incident 用的结构化错误码（PRD #41 §3.1–3.3）。 */
export type HotUpdateErrorCode =
  | 'update_dependency_change'
  | 'update_staged_corrupt'
  | 'update_install_failed'

export const RESTART_USER_ACTION = '文件已写入磁盘：完整退出并重新打开 DSH 后生效（只需重启一次）。'
export const DEPENDENCY_CHANGE_GUIDE = '候选包的运行时依赖发生变化，工作台不会自动覆盖：请在插件目录执行依赖安装后重新调用，或按发版流程整包重装。'

/** 启动对账得到的「需要用户知道 / 处理」的事实；宿主把它写进问题与诊断中心。 */
export interface HotUpdateNotice {
  code: 'update_restart_again' | HotUpdateErrorCode
  severity: 'error' | 'warning' | 'info'
  title: string
  message: string
  actionRequired: boolean
}

export interface HotUpdateStartupReport {
  /** none = 没有需要处理的更新记录。 */
  action: 'none' | 'applied' | 'installed' | 'restart-required' | 'dependency-change' | 'corrupt' | 'failed' | 'superseded'
  version?: string
  /** 当前清单里带出的、仍需用户处理的问题；undefined = 没有未结的更新问题。 */
  notice?: HotUpdateNotice
  log: string
}

export interface HotUpdateHmr {
  runExclusive<T>(operation: () => Promise<T>): Promise<T>
  reconcileProfile(requiredIds?: readonly string[]): Promise<{
    warnings: string[]
    pending: Array<{ url: string; reason: string }>
    restartReason?: string
  }>
}

/** 运行时安装器（生产为 DSH pluginManager，测试为桩）的入参。 */
export interface ProfileInstallRequest {
  packageName: string
  version: string
  /** 已复制到 profile 本地 imports 目录的 tgz 绝对路径，profile 依赖应固定到它。 */
  tgzPath: string
  profileDir: string
  /**
   * 必须在 DSH profile 写锁内（pluginManager.change 的 operation 中）执行；
   * 校验 profile 清单 / lockfile 根 importer / node_modules 版本，失败抛错后由
   * 安装器在同一把锁内恢复 package.json 与 pnpm-lock.yaml。
   */
  verify(): Promise<void>
}

/**
 * Generation-managed Desktop profile（DSH Desktop / NEXT 当前默认形态）：
 * package.json 里是版本号依赖 + pnpm.overrides link 到 .generations/live，
 * 由宿主 pluginManager 的 generation backend 负责安装和 projection。
 */
export interface ProfileGenerationInstallRequest {
  packageName: string
  version: string
  /** 已暂存并校验过的候选 tgz 绝对路径。 */
  tgzPath: string
  profileDir: string
  expectedHash?: string
}

export interface ProfileInstallResult {
  ok: boolean
  error?: string
}

/**
 * Workbench self-update 需要的 profile 安装能力。真实实现必须通过 DSH 的受锁
 * 包操作（pluginManager.change + runPnpm，不触发 HMR reload）更新
 * `<profile>/package.json` 与 `pnpm-lock.yaml`，不得只手写 lockfile；安装与
 * 校验失败的回滚也必须在这把锁内完成。
 */
export interface HotUpdateProfileSync {
  /** 含 package.json / pnpm-lock.yaml 的 DSH profile 目录。 */
  profileDir: string
  /** profile 本地 tgz 目录；不传时从现有 file: 依赖推导（缺省 <profile>/../../imports）。 */
  importsDir?: string
  install(input: ProfileInstallRequest): Promise<ProfileInstallResult>
  /**
   * Generation-managed profile 的安装入口：必须调用宿主 pluginManager 的
   * installBundle，让 generation backend 更新 desired/projection，而不是手写
   * package.json / pnpm-lock.yaml。旧式 imports profile 不实现此方法。
   */
  installGeneration?(input: ProfileGenerationInstallRequest): Promise<ProfileInstallResult>
}

export interface HotUpdateResult {
  ok: boolean
  application: 'applied' | 'restart-required' | 'failed'
  version: string
  packageHash: string
  stagedAt: string
  installed: string[]
  warnings: string[]
  restartReason?: string
  error?: string
  /** 结构化错误码；`error` 仍是人读的消息。 */
  errorCode?: HotUpdateErrorCode
  /** 返回 restart-required 且磁盘已是新包时为 restart：用户动作只有「完整重启一次」。 */
  nextStep?: 'restart'
  userAction?: string
}

export interface HotUpdateManifest {
  id: string
  packageName: string
  version: string
  packageHash: string
  packagePath: string
  stageDir: string
  state: 'staged' | 'installing' | 'installed' | 'applied' | 'failed'
  requestedAt: number
  updatedAt: number
  installed?: string[]
  warnings?: string[]
  error?: string
  dependencySignature?: string
  restartReason?: string
  /** 依赖变更被拒绝时的人工步骤。 */
  blockedReason?: string
  appliedAt?: number
  /** profile 依赖（package.json + pnpm-lock.yaml）已固定到的本地 tgz。 */
  profileTgz?: string
  /** 上一次安装是否已经同步 profile 依赖；false/缺省表示没有同步。 */
  profileSynced?: boolean
}

function isRuntimeArtifact(path: string): boolean {
  return path === HOST_ENTRY
    || path === 'cordis.patch.yml'
    || path.startsWith('roles/')
    || path.startsWith('templates/')
}

/**
 * A browser-only package can be reconciled in place. Host code and the static
 * runtime data loaded by the host must go through a process restart: AlFlow
 * owns timers, sync streams and platform subscriptions that cannot be replaced
 * safely alongside a still-running Host closure.
 */
async function runtimeArtifacts(root: string): Promise<Map<string, string>> {
  const paths = (await packageFiles(root)).filter(isRuntimeArtifact)
  return new Map(await Promise.all(paths.map(async (path) => [path, await sha256File(join(root, path))] as const)))
}

function sameRuntimeArtifacts(current: ReadonlyMap<string, string>, candidate: ReadonlyMap<string, string>): boolean {
  if (current.size !== candidate.size) return false
  for (const [path, hash] of current) {
    if (candidate.get(path) !== hash) return false
  }
  return true
}

function parseVersion(value: string): number[] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value.trim())
  return match ? match.slice(1, 4).map(Number) : undefined
}

export function compareVersions(left: string, right: string): number | undefined {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) return undefined
  for (let index = 0; index < 3; index += 1) {
    if (a[index]! !== b[index]!) return a[index]! - b[index]!
  }
  return 0
}

export async function sha256File(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

function assertSafeRelative(path: string): void {
  const normalized = path.replaceAll('\\', '/')
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)
    || normalized.split('/').includes('..')) {
    throw new Error(`候选更新包含不安全路径：${path}`)
  }
}

async function packageFiles(root: string): Promise<string[]> {
  const out: string[] = []
  async function visit(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      const rel = relative(root, full).replaceAll(sep, '/')
      assertSafeRelative(rel)
      const info = await lstat(full)
      if (info.isSymbolicLink()) throw new Error(`候选更新不允许符号链接：${rel}`)
      if (info.isDirectory()) await visit(full)
      else if (info.isFile()) out.push(rel)
    }
  }
  await visit(root)
  return out.sort()
}

/**
 * Allowed artifact set. Code cannot use an update archive to overwrite
 * arbitrary paths outside the workbench package.
 */
export async function selectUpdateArtifacts(stagedPackage: string): Promise<string[]> {
  const allFiles = await packageFiles(stagedPackage)
  const files = new Set(allFiles)
  if (!files.has(HOST_ENTRY) || !files.has(MANIFEST)) {
    throw new Error('候选更新不是完整工作台包：缺少 package.json 或 dsh/server.js。')
  }
  const selected = [
    ...(files.has('lib/client.js') ? ['lib/client.js'] : []),
    ...(files.has('cordis.patch.yml') ? ['cordis.patch.yml'] : []),
    // 角色定义与角色 skill 同属静态指令数据，必须和 host/client 一起换新；
    // 只同步 default.json 会漏掉新增的 roles/skills/*.md。
    ...allFiles.filter((path) => path.startsWith('roles/')),
    ...allFiles.filter((path) => path.startsWith('templates/')),
    MANIFEST,
    HOST_ENTRY,
  ]
  // Static data must be in place before the new host entry starts. The manifest
  // is refreshed after the client bundle and before the host entry.
  return [...new Set(selected)].filter((path) => files.has(path))
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await renameWithRetry(temporary, path)
}

async function copyAtomic(source: string, destination: string, mode = 0o600): Promise<void> {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, await readFile(source), { flag: 'wx', mode })
  await renameWithRetry(temporary, destination)
}

async function backupFiles(packageRoot: string, paths: readonly string[], backupRoot: string): Promise<void> {
  for (const path of paths) {
    const source = join(packageRoot, path)
    const exists = await stat(source).then((info) => info.isFile()).catch(() => false)
    if (!exists) continue
    const destination = join(backupRoot, path)
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
    await writeFile(destination, await readFile(source), { mode: 0o600 })
  }
}

async function rollbackFiles(packageRoot: string, paths: readonly string[], backupRoot: string): Promise<void> {
  for (const path of paths) {
    const backup = join(backupRoot, path)
    const exists = await stat(backup).then((info) => info.isFile()).catch(() => false)
    if (exists) await copyAtomic(backup, join(packageRoot, path))
  }
}

async function readManifest(path: string): Promise<ProfileManifest> {
  let value: unknown
  try {
    value = JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch {
    throw new Error(`无法读取 package.json：${path}`)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('package.json 格式错误。')
  const raw = value as Record<string, unknown>
  const dependencies = raw.dependencies && typeof raw.dependencies === 'object' && !Array.isArray(raw.dependencies)
    ? Object.fromEntries(Object.entries(raw.dependencies).filter((entry): entry is [string, string] =>
        typeof entry[1] === 'string'))
    : {}
  const pnpm = raw.pnpm && typeof raw.pnpm === 'object' && !Array.isArray(raw.pnpm)
    ? raw.pnpm as ProfileManifest['pnpm']
    : undefined
  const dsh = raw.dsh && typeof raw.dsh === 'object' && !Array.isArray(raw.dsh)
    ? raw.dsh as ProfileManifest['dsh']
    : undefined
  return {
    ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
    ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
    dependencies,
    ...(pnpm ? { pnpm } : {}),
    ...(dsh ? { dsh } : {}),
  }
}

function dependencySignature(dependencies: Record<string, string> | undefined): string {
  return JSON.stringify(Object.entries(dependencies ?? {}).sort(([a], [b]) => a.localeCompare(b)))
}

async function readTextIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function writeBytesAtomic(path: string, bytes: Buffer, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, bytes, { flag: 'wx', mode })
  await renameWithRetry(temporary, path)
}

/**
 * `file:` tgz 依赖解析为绝对路径。其它 spec（link:/git/registry）返回 undefined：
 * 那些安装方式不由 workbench 自更新接管，绝不擅自把开发链接改写成 tgz。
 */
function localTgzSpecPath(spec: string | undefined, profileDir: string): string | undefined {
  if (!spec) return undefined
  const trimmed = spec.trim()
  if (!trimmed.startsWith('file:')) return undefined
  let raw = trimmed.slice('file:'.length)
  if (!raw) return undefined
  if (raw.startsWith('//')) {
    // `file:///C:/...`（Windows 盘符）与 `file://server/share/...`（UNC）交给
    // Node 的 file URL 解析，避免手工拼路径把盘符 / UNC 根丢掉。
    try {
      raw = fileURLToPath(`file:${raw}`)
    } catch {
      return undefined
    }
  } else if (raw.startsWith('~')) {
    raw = join(homedir(), raw.slice(1))
  } else {
    // pnpm 也可能把 Windows 绝对路径保存成 `file:C:/...` 或 `file:/C:/...`。
    const drive = /^\/?([A-Za-z]:[\\/].*)$/.exec(raw)
    if (drive?.[1]) raw = drive[1]
  }
  if (!/\.tgz$/i.test(raw)) return undefined
  return resolve(profileDir, raw)
}

interface ProfileManifest {
  name?: string
  version?: string
  dependencies?: Record<string, string>
  pnpm?: { overrides?: Record<string, string> }
  dsh?: {
    desktop?: {
      generationProjection?: {
        version?: number
        plugins?: Record<string, { generationId?: string; visibleVersion?: string }>
      }
    }
  }
}

/**
 * DSH Desktop / NEXT 的 generation-managed profile：package.json 里是版本号依赖，
 * 实际包由 pnpm.overrides link 到 .generations/live，并由 generationProjection 登记。
 * 这类 profile 必须交给宿主 pluginManager 的 generation backend 安装；旧式
 * imports-tgz profile 才走 file:*.tgz + pnpm add。
 */
function isGenerationManagedProfile(manifest: ProfileManifest | undefined): boolean {
  const spec = manifest?.dependencies?.[PACKAGE_NAME]
  if (!spec || /^file:.*\.tgz$/i.test(spec.trim())) return false
  const override = manifest?.pnpm?.overrides?.[PACKAGE_NAME]
  if (typeof override === 'string' && override.includes('/.generations/live/')) return true
  const projection = manifest?.dsh?.desktop?.generationProjection?.plugins?.[PACKAGE_NAME]
  return typeof projection?.generationId === 'string' && projection.generationId.length > 0
}

interface LockImporterPin {
  specifier?: string
  version?: string
}

function indentOf(line: string): number {
  let indent = 0
  while (line[indent] === ' ') indent += 1
  return indent
}

function unquoteYamlScalar(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'")
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replaceAll('\\"', '"')
  }
  return trimmed
}

function yamlEntry(line: string): { indent: number; key: string; rest: string } | undefined {
  const indent = indentOf(line)
  const content = line.slice(indent)
  if (!content || content.startsWith('#') || content.startsWith('- ')) return undefined
  const colon = content.indexOf(':')
  if (colon <= 0) return undefined
  return {
    indent,
    key: unquoteYamlScalar(content.slice(0, colon)),
    rest: content.slice(colon + 1).trim(),
  }
}

/**
 * 读取 pnpm-lock.yaml 根 importer 的依赖条目。只认真正位于
 * `importers -> . -> dependencies -> dsh-workbench-alflow` 下的
 * specifier / version，不把文件其它位置出现同名字符串当作已锁定。
 * 支持 lockfile v6+ 的嵌套写法与更早的 inline 写法；格式无法识别返回 undefined。
 */
function readLockImporterDependency(lockText: string, packageName: string): LockImporterPin | undefined {
  const lines = lockText.split(/\r?\n/)
  const importersStart = lines.findIndex((line) => /^importers:\s*$/.test(line))
  if (importersStart < 0) return undefined
  let importerIndent: number | undefined
  let importerStart = -1
  for (let index = importersStart + 1; index < lines.length; index += 1) {
    const line = lines[index]!
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    if (indentOf(line) === 0) break
    const entry = yamlEntry(line)
    if (entry && entry.rest === '' && (entry.key === '.' || entry.key === './')) {
      importerIndent = entry.indent
      importerStart = index
      break
    }
  }
  if (importerStart < 0 || importerIndent === undefined) return undefined
  let importerEnd = lines.length
  for (let index = importerStart + 1; index < lines.length; index += 1) {
    const line = lines[index]!
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    if (indentOf(line) <= importerIndent) {
      importerEnd = index
      break
    }
  }
  let dependenciesIndent: number | undefined
  let dependenciesStart = -1
  for (let index = importerStart + 1; index < importerEnd; index += 1) {
    const line = lines[index]!
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const entry = yamlEntry(line)
    if (entry && entry.key === 'dependencies' && entry.rest === '') {
      dependenciesIndent = entry.indent
      dependenciesStart = index
      break
    }
  }
  if (dependenciesStart < 0 || dependenciesIndent === undefined) return undefined
  let dependenciesEnd = importerEnd
  for (let index = dependenciesStart + 1; index < importerEnd; index += 1) {
    const line = lines[index]!
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    if (indentOf(line) <= dependenciesIndent) {
      dependenciesEnd = index
      break
    }
  }
  for (let index = dependenciesStart + 1; index < dependenciesEnd; index += 1) {
    const line = lines[index]!
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const entry = yamlEntry(line)
    if (!entry || entry.key !== packageName) continue
    if (entry.rest !== '') {
      const inline = unquoteYamlScalar(entry.rest)
      return { specifier: inline, version: inline }
    }
    const pin: LockImporterPin = {}
    for (let childIndex = index + 1; childIndex < dependenciesEnd; childIndex += 1) {
      const childLine = lines[childIndex]!
      if (!childLine.trim() || childLine.trimStart().startsWith('#')) continue
      if (indentOf(childLine) <= entry.indent) break
      const field = yamlEntry(childLine)
      if (!field) continue
      if (field.key === 'specifier') pin.specifier = unquoteYamlScalar(field.rest)
      else if (field.key === 'version') pin.version = unquoteYamlScalar(field.rest)
    }
    return pin
  }
  return undefined
}

async function extractPackage(tgzPath: string, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true, mode: 0o700 })
  const listing = await execFileAsync('tar', ['-tzf', tgzPath], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 })
  for (const path of listing.stdout.split(/\r?\n/).filter(Boolean)) assertSafeRelative(path.replace(/^\.\//, ''))
  const verbose = await execFileAsync('tar', ['-tvzf', tgzPath], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 })
  if (verbose.stdout.split(/\r?\n/).some((line) => /^[lh]/i.test(line.trim()))) {
    throw new Error('候选更新不允许符号链接或硬链接。')
  }
  await execFileAsync('tar', ['-xzf', tgzPath, '-C', destination, '--no-same-owner', '--no-same-permissions'], {
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  const top = await readdir(destination, { withFileTypes: true })
  // npm pack uses a single package/ directory. Accept a flat archive too.
  if (top.length === 1 && top[0]?.isDirectory() && top[0].name === 'package') {
    return
  }
}

async function rootPackage(stageDir: string): Promise<string> {
  const nested = join(stageDir, 'package')
  return await stat(join(nested, MANIFEST)).then(() => nested).catch(() => stageDir)
}

/**
 * 只读候选 tgz 里的 package.json（不解包、不落盘），返回包名与版本。
 * 自动更新在 stage 之前用它核对「包内版本 === 清单版本」，不一致就当作清单非法。
 */
export async function readPackageIdentityFromTgz(tgzPath: string): Promise<{ name?: string; version?: string }> {
  const listing = await execFileAsync('tar', ['-tzf', tgzPath], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 })
  const paths = listing.stdout.split(/\r?\n/).filter(Boolean).map((path) => path.replace(/^\.\//, ''))
  const manifestPath = paths.find((path) => /^[^/]+\/package\.json$/.test(path))
    ?? paths.find((path) => path === MANIFEST)
  if (!manifestPath) return {}
  // `--` 结束选项：成员名来自 tar 清单，以 `-` 开头的成员名不会被当成选项。
  const extracted = await execFileAsync('tar', ['-xzOf', tgzPath, '--', manifestPath], {
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  let value: unknown
  try {
    value = JSON.parse(extracted.stdout) as unknown
  } catch {
    return {}
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const raw = value as Record<string, unknown>
  return {
    ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
    ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
  }
}

export class HotUpdateManager {
  readonly updateRoot: string
  readonly currentPath: string

  constructor(readonly root: string, readonly packageRoot: string, readonly profile?: HotUpdateProfileSync) {
    this.updateRoot = join(root, 'runtime', 'updates')
    this.currentPath = join(this.updateRoot, 'current.json')
  }

  async current(): Promise<HotUpdateManifest | undefined> {
    try {
      return JSON.parse(await readFile(this.currentPath, 'utf8')) as HotUpdateManifest
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  /**
   * 只读运行时探测：给 TaskEnvelope / handoff 提供“当前设备到底是什么版本”的现场事实。
   * 不改文件、不触发安装；profile 缺失或读取失败都如实返回 unknown / lastError。
   */
  async probe(input: {
    runningVersion: string
    device?: { id?: string; name?: string }
  }): Promise<TaskRuntimeSnapshot> {
    const installedVersion = await this.installedVersion()
    let profileMode: TaskRuntimeSnapshot['profileMode'] = 'unknown'
    let profilePinOk: boolean | undefined
    let profilePinError: string | undefined
    let lastError: string | undefined
    if (this.profile) {
      try {
        const manifest = await readManifest(join(this.profile.profileDir, MANIFEST))
        profileMode = isGenerationManagedProfile(manifest) ? 'generation' : 'legacy'
      } catch (error) {
        profileMode = 'unknown'
        lastError = `无法读取 profile 清单：${error instanceof Error ? error.message : String(error)}`
      }
      if (installedVersion) {
        const pin = await this.profilePinStatus(installedVersion)
        profilePinOk = pin.ok
        profilePinError = pin.error
        if (!pin.ok) lastError ??= pin.error
      }
    }
    const current = await this.current().catch(() => undefined)
    if (current?.error) lastError = current.error
    return {
      capturedAt: Date.now(),
      ...(input.device?.id ? { deviceId: input.device.id } : {}),
      ...(input.device?.name ? { deviceName: input.device.name } : {}),
      profileMode,
      ...(installedVersion ? { installedVersion } : {}),
      runningVersion: input.runningVersion,
      ...(profilePinOk !== undefined ? { profilePinOk } : {}),
      ...(profilePinError ? { profilePinError } : {}),
      ...(lastError ? { lastError } : {}),
      reachable: true,
      source: 'probe',
    }
  }

  async stage(input: {
    tgzPath: string
    expectedSha256?: string
    /**
     * 正在运行的 Host 版本。更新必须高于它；但它可以等于磁盘上已安装的版本，
     * 这样「磁盘已是新包、内存仍在跑旧版」时还能用同一版本包恢复。
     */
    runningVersion?: string
    now?: () => number
  }): Promise<HotUpdateManifest> {
    const now = input.now ?? (() => Date.now())
    const tgzPath = resolve(input.tgzPath)
    const packageHash = await sha256File(tgzPath)
    if (input.expectedSha256 && packageHash !== input.expectedSha256.toLowerCase()) {
      throw new Error(`更新包 SHA-256 不匹配：期望 ${input.expectedSha256}，实际 ${packageHash}`)
    }
    const id = `${now()}-${packageHash.slice(0, 12)}-${randomUUID().slice(0, 8)}`
    const stageDir = join(this.updateRoot, id)
    await extractPackage(tgzPath, stageDir)
    const extracted = await rootPackage(stageDir)
    const candidate = await readManifest(join(extracted, MANIFEST))
    const current = await readManifest(join(this.packageRoot, MANIFEST))
    if (candidate.name !== PACKAGE_NAME || candidate.name !== current.name) {
      throw new Error(`更新包包名不匹配：${candidate.name ?? '缺少'}`)
    }
    if (!candidate.version) throw new Error('更新包缺少 version。')
    const runningVersion = input.runningVersion ?? current.version
    const runningOrder = runningVersion && candidate.version
      ? compareVersions(candidate.version, runningVersion)
      : undefined
    if (runningOrder === undefined) throw new Error(`无法比较版本：${runningVersion ?? '?'} → ${candidate.version}`)
    if (runningOrder <= 0) {
      throw new Error(`更新包版本必须高于当前运行版本：${runningVersion} → ${candidate.version}`)
    }
    const installedOrder = current.version && candidate.version
      ? compareVersions(candidate.version, current.version)
      : undefined
    // 磁盘比运行版本新时，同版本包是恢复路径；但比磁盘还旧仍是真实降级，拒绝。
    if (installedOrder !== undefined && installedOrder < 0) {
      throw new Error(`更新包版本不得低于已安装版本：${current.version} → ${candidate.version}`)
    }
    await selectUpdateArtifacts(extracted)
    const manifest: HotUpdateManifest = {
      id,
      packageName: PACKAGE_NAME,
      version: candidate.version,
      packageHash,
      packagePath: tgzPath,
      stageDir,
      state: 'staged',
      requestedAt: now(),
      updatedAt: now(),
      dependencySignature: dependencySignature(candidate.dependencies),
    }
    await writeJsonAtomic(this.currentPath, manifest)
    return manifest
  }

  /**
   * 兼容更新：原子替换 allowlist 产物并交给 DSH HMR。候选包含宿主侧改动、或
   * HMR 仍要求重启时，不留在「只暂存」状态（#41 §3.4）：当场走 installForRestart
   * 把新包写盘，用户只需完整重启一次。依赖变更不自动安装，返回明确错误码。
  */
  async activate(staged: HotUpdateManifest, input: {
    hmr?: HotUpdateHmr
    now?: () => number
  }): Promise<HotUpdateResult> {
    const now = input.now ?? (() => Date.now())
    const extracted = await rootPackage(staged.stageDir)
    const artifacts = await selectUpdateArtifacts(extracted)
    const backup = join(staged.stageDir, 'backup')
    const base: HotUpdateResult = {
      ok: false,
      application: 'failed',
      version: staged.version,
      packageHash: staged.packageHash,
      stagedAt: new Date(staged.requestedAt).toISOString(),
      installed: [],
      warnings: [],
    }
    const currentManifest = await readManifest(join(this.packageRoot, MANIFEST))
    const candidateManifest = await readManifest(join(extracted, MANIFEST))
    if (dependencySignature(currentManifest.dependencies) !== dependencySignature(candidateManifest.dependencies)) {
      return this.refuseDependencyChange(staged, base, now)
    }
    if (!input.hmr) {
      return this.installForRestart(staged, { now, restartReason: 'no-hmr' })
    }
    if (!sameRuntimeArtifacts(
      await runtimeArtifacts(this.packageRoot),
      await runtimeArtifacts(extracted),
    )) {
      return this.installForRestart(staged, { now, restartReason: 'runtime-change' })
    }

    await backupFiles(this.packageRoot, artifacts, backup)
    const installing: HotUpdateManifest = { ...staged, state: 'installing', updatedAt: now() }
    await writeJsonAtomic(this.currentPath, installing)
    try {
      const result = await input.hmr.runExclusive(async () => {
        const installed: string[] = []
        for (const path of artifacts) {
          if (!HOT_APPLY_PATHS.has(path)) continue
          await copyAtomic(join(extracted, path), join(this.packageRoot, path))
          installed.push(path)
        }
        const reconciled = await input.hmr!.reconcileProfile()
        return { installed, reconciled }
      })
      if (result.reconciled.restartReason) {
        await rollbackFiles(this.packageRoot, artifacts, backup)
        await input.hmr.reconcileProfile().catch(() => undefined)
        // 热替换已回滚到安装前文件；转入「为重启安装」，磁盘以新包为准（§3.4）。
        const restartReason = `hmr:${result.reconciled.restartReason}`
        const installed = await this.installForRestart(installing, { now, restartReason })
        return {
          ...installed,
          warnings: [...installed.warnings, ...result.reconciled.warnings],
        }
      }
      const profileResult = await this.syncProfilePin({ version: staged.version, sourceTgz: staged.packagePath, expectedHash: staged.packageHash, now })
      if (!profileResult.ok) {
        throw new Error(`profile 依赖更新失败：${profileResult.error || '未知错误'}`)
      }
      // #133：profile 未注入时不再静默跳过；warning 必须进入结果与清单，重启后仍可见。
      const warnings = [...result.reconciled.warnings, ...(profileResult.warning ? [profileResult.warning] : [])]
      const applied: HotUpdateManifest = {
        ...installing,
        state: 'applied',
        updatedAt: now(),
        installed: result.installed,
        warnings,
        profileSynced: profileResult.tgzPath !== undefined,
        ...(profileResult.tgzPath ? { profileTgz: profileResult.tgzPath } : {}),
      }
      await writeJsonAtomic(this.currentPath, applied)
      return {
        ...base,
        ok: true,
        application: 'applied',
        installed: result.installed,
        warnings,
      }
    } catch (error) {
      await rollbackFiles(this.packageRoot, artifacts, backup)
      await input.hmr.reconcileProfile().catch(() => undefined)
      const message = error instanceof Error ? error.message : String(error)
      await writeJsonAtomic(this.currentPath, {
        ...installing,
        state: 'failed',
        updatedAt: now(),
        error: message,
      } satisfies HotUpdateManifest)
      return { ...base, error: message }
    } finally {
      await rm(backup, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /** 依赖变更：不覆盖任何文件，清单留在 staged 并写明原因；返回结构化错误（§3.2）。 */
  private async refuseDependencyChange(
    staged: HotUpdateManifest,
    base: HotUpdateResult,
    now: () => number,
  ): Promise<HotUpdateResult> {
    await writeJsonAtomic(this.currentPath, {
      ...staged,
      state: 'staged',
      updatedAt: now(),
      restartReason: 'dependency-change',
      blockedReason: DEPENDENCY_CHANGE_GUIDE,
    } satisfies HotUpdateManifest)
    return {
      ...base,
      application: 'failed',
      restartReason: 'dependency-change',
      errorCode: 'update_dependency_change',
      error: DEPENDENCY_CHANGE_GUIDE,
    }
  }

  async installFromPackage(input: {
    tgzPath: string
    expectedSha256?: string
    runningVersion?: string
    hmr?: HotUpdateHmr
    now?: () => number
  }): Promise<HotUpdateResult> {
    const staged = await this.stage(input)
    return this.activate(staged, {
      ...(input.hmr ? { hmr: input.hmr } : {}),
      ...(input.now ? { now: input.now } : {}),
    })
  }

  /**
   * Install allowlisted artifacts for a pending DSH restart without invoking
   * live HMR. Used by automatic updates so the next host start loads the new
   * package exactly once instead of loading it in-place and then restarting.
   * #41：手动工具的 restart-required 分支与启动对账共用同一入口。
   */
  async installForRestart(staged: HotUpdateManifest, input: {
    now?: () => number
    /** 写进清单与返回值的重启原因：auto-update / runtime-change / no-hmr / hmr:*。 */
    restartReason?: string
  } = {}): Promise<HotUpdateResult> {
    const now = input.now ?? (() => Date.now())
    const restartReason = input.restartReason ?? 'auto-update'
    const extracted = await rootPackage(staged.stageDir)
    const artifacts = await selectUpdateArtifacts(extracted)
    const backup = join(staged.stageDir, 'backup')
    const base: HotUpdateResult = {
      ok: false,
      application: 'failed',
      version: staged.version,
      packageHash: staged.packageHash,
      stagedAt: new Date(staged.requestedAt).toISOString(),
      installed: [],
      warnings: [],
    }
    const currentManifest = await readManifest(join(this.packageRoot, MANIFEST))
    const candidateManifest = await readManifest(join(extracted, MANIFEST))
    if (dependencySignature(currentManifest.dependencies) !== dependencySignature(candidateManifest.dependencies)) {
      return this.refuseDependencyChange(staged, base, now)
    }
    await backupFiles(this.packageRoot, artifacts, backup)
    const installing: HotUpdateManifest = { ...staged, state: 'installing', updatedAt: now() }
    await writeJsonAtomic(this.currentPath, installing)
    try {
      const installed: string[] = []
      for (const path of artifacts) {
        await copyAtomic(join(extracted, path), join(this.packageRoot, path))
        installed.push(path)
      }
      // 关键：只复制 node_modules 而不更新 profile 依赖，会让下一次 pnpm install
      // 按旧清单把工作台静默装回旧版本。profile 更新失败时必须整体回滚并标 failed；
      // profile 未注入（缺 DSH profileContext）时保留安装但必须返回 warning（#133）。
      const profileResult = await this.syncProfilePin({ version: staged.version, sourceTgz: staged.packagePath, expectedHash: staged.packageHash, now })
      if (!profileResult.ok) {
        throw new Error(`profile 依赖更新失败：${profileResult.error || '未知错误'}`)
      }
      const warnings = [...(installing.warnings ?? []), ...(profileResult.warning ? [profileResult.warning] : [])]
      await writeJsonAtomic(this.currentPath, {
        ...installing,
        state: 'installed',
        updatedAt: now(),
        installed,
        restartReason,
        warnings,
        profileSynced: profileResult.tgzPath !== undefined,
        ...(profileResult.tgzPath ? { profileTgz: profileResult.tgzPath } : {}),
      } satisfies HotUpdateManifest)
      return {
        ...base,
        ok: true,
        application: 'restart-required',
        installed,
        warnings,
        restartReason,
        nextStep: 'restart',
        userAction: RESTART_USER_ACTION,
      }
    } catch (error) {
      await rollbackFiles(this.packageRoot, artifacts, backup)
      const message = error instanceof Error ? error.message : String(error)
      await writeJsonAtomic(this.currentPath, {
        ...installing,
        state: 'failed',
        updatedAt: now(),
        error: message,
        restartReason,
      } satisfies HotUpdateManifest)
      return { ...base, error: message, errorCode: 'update_install_failed', restartReason }
    } finally {
      await rm(backup, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private async installedVersion(): Promise<string | undefined> {
    try {
      return (await readManifest(join(this.packageRoot, MANIFEST))).version
    } catch {
      return undefined
    }
  }

  private async profileImportsDir(): Promise<string | undefined> {
    if (!this.profile) return undefined
    if (this.profile.importsDir) return resolve(this.profile.importsDir)
    try {
      const manifest = await readManifest(join(this.profile.profileDir, MANIFEST))
      const existing = localTgzSpecPath(manifest.dependencies?.[PACKAGE_NAME], this.profile.profileDir)
      if (existing) return dirname(existing)
    } catch {
      // 没有可读的 profile 清单时退回 DSH 约定目录。
    }
    return resolve(this.profile.profileDir, '..', '..', 'imports')
  }

  /**
   * profile 依赖是否固定到目标版本的本地 tgz，且 lockfile 根 importer 真正固定了它。
   * 配置了 profile 集成但依赖缺失 / 非 file:*.tgz 时返回 ok=false（unsupported），
   * 不再沉默当作成功，避免掩盖 link/git/registry/全局安装或让对账误标 applied。
   */
  private async profilePinStatus(version: string): Promise<{
    managed: boolean
    ok: boolean
    generation?: boolean
    error?: string
    expectedTgz?: string
    spec?: string
  }> {
    if (!this.profile) return { managed: false, ok: true }
    let manifest: ProfileManifest
    try {
      manifest = await readManifest(join(this.profile.profileDir, MANIFEST))
    } catch (error) {
      return { managed: true, ok: false, error: `无法读取 profile 清单：${error instanceof Error ? error.message : String(error)}` }
    }
    const spec = manifest.dependencies?.[PACKAGE_NAME]
    if (!spec) {
      return {
        managed: false,
        ok: false,
        error: `profile ${this.profile.profileDir} 没有声明 ${PACKAGE_NAME} 的依赖；该安装方式（全局或非 profile 管理）不受工作台自更新接管，请按原安装方式更新。`,
      }
    }
    if (isGenerationManagedProfile(manifest)) {
      // Generation profile 的包不在 imports 目录，版本由 generationProjection /
      // desired pointer 管理；这里不能按旧式 file:*.tgz 规则拒绝。安装走
      // profile.installGeneration -> pluginManager.installBundle。
      return { managed: true, ok: true, generation: true, spec }
    }
    const specPath = localTgzSpecPath(spec, this.profile.profileDir)
    if (!specPath) {
      return {
        managed: false,
        ok: false,
        spec,
        error: `profile 依赖 ${spec} 不是受支持的 file:*.tgz 本地包；工作台自更新不会擅自改写 link/git/registry 安装，请按该安装方式更新。`,
      }
    }
    const importsDir = (await this.profileImportsDir()) ?? dirname(specPath)
    const expectedTgz = join(importsDir, `${PACKAGE_NAME}-${version}.tgz`)
    if (resolve(specPath) !== resolve(expectedTgz)) {
      return { managed: true, ok: false, spec, expectedTgz, error: `profile 依赖仍固定 ${spec}，期望 ${expectedTgz}` }
    }
    const exists = await stat(expectedTgz).then((info) => info.isFile()).catch(() => false)
    if (!exists) {
      return { managed: true, ok: false, spec, expectedTgz, error: `profile 依赖指向的更新包不存在：${expectedTgz}` }
    }
    const lock = await readTextIfExists(join(this.profile.profileDir, 'pnpm-lock.yaml'))
    if (lock === undefined) {
      return {
        managed: true,
        ok: false,
        spec,
        expectedTgz,
        error: 'profile 缺少 pnpm-lock.yaml，无法确认依赖已被锁定；拒绝按已安装处理。',
      }
    }
    const importer = readLockImporterDependency(lock, PACKAGE_NAME)
    const specifierPath = localTgzSpecPath(importer?.specifier, this.profile.profileDir)
    if (!importer || !specifierPath || resolve(specifierPath) !== resolve(expectedTgz)) {
      return {
        managed: true,
        ok: false,
        spec,
        expectedTgz,
        error: `pnpm-lock.yaml 根 importer 的 specifier 未固定到 ${expectedTgz}（实际 ${importer?.specifier ?? '缺失'}）。`,
      }
    }
    const lockVersionPath = localTgzSpecPath(importer.version, this.profile.profileDir)
    const versionMatches = importer.version === version
      || (lockVersionPath !== undefined && resolve(lockVersionPath) === resolve(expectedTgz))
    if (!versionMatches) {
      return {
        managed: true,
        ok: false,
        spec,
        expectedTgz,
        error: `pnpm-lock.yaml 根 importer 的 version 字段未指向 ${basename(expectedTgz)} / ${version}（实际 ${importer.version ?? '缺失'}）。`,
      }
    }
    return { managed: true, ok: true, spec, expectedTgz }
  }

  /**
   * 把候选 tgz 放到 profile 本地 imports 目录，再调用真实安装器更新 profile
   * 的 package.json / pnpm-lock.yaml（以及 node_modules）。安装器必须在同一把
   * DSH profile 写锁内执行 verify，并在失败时恢复清单 / lockfile；调用方负责
   * 回滚插件产物与本次复制进去的 imports tgz。
   */
  private async syncProfilePin(input: {
    version: string
    sourceTgz?: string
    /** current.json 记录的候选包 SHA-256；复用 imports tgz 前必须核对。 */
    expectedHash?: string
    now: () => number
  }): Promise<{ ok: boolean; error?: string; warning?: string; tgzPath?: string }> {
    const profile = this.profile
    if (!profile) {
      // #133：DSH profile 上下文未注入时不能静默当作已同步。包文件照常写盘，
      // 但把「profile 钉 / lockfile / imports tgz 未更新」明确暴露到结果与状态。
      return {
        ok: true,
        warning: 'DSH profile 上下文未注入（profileContext.dir 缺失）：已写入工作台文件，但 profile 依赖钉、pnpm-lock 与 imports tgz 没有同步。下次 pnpm install 或重启重装可能把工作台装回旧版本；请完整退出并重新打开 DSH 后重试，仍失败请用新 tgz 整包重装。',
      }
    }
    let manifest: ProfileManifest
    try {
      manifest = await readManifest(join(profile.profileDir, MANIFEST))
    } catch (error) {
      return { ok: false, error: `无法读取 profile 清单：${error instanceof Error ? error.message : String(error)}` }
    }
    const spec = manifest.dependencies?.[PACKAGE_NAME]
    if (!spec) {
      return {
        ok: false,
        error: `profile ${profile.profileDir} 没有声明 ${PACKAGE_NAME} 的依赖；该安装方式不受工作台自更新接管，拒绝修改 profile。`,
      }
    }
    if (isGenerationManagedProfile(manifest)) {
      if (!profile.installGeneration) {
        return {
          ok: false,
          error: '当前 DSH profile 是 generation-managed 安装，但 pluginManager 没有提供 installBundle 入口；请升级 DSH 后重试，或整包重装工作台。',
        }
      }
      const source = input.sourceTgz ? resolve(input.sourceTgz) : undefined
      if (!source) {
        return { ok: false, error: 'generation profile 安装缺少候选 tgz 路径。' }
      }
      const sourceExists = await stat(source).then((info) => info.isFile()).catch(() => false)
      if (!sourceExists) {
        return { ok: false, error: `找不到版本 ${input.version} 的更新包：${source}` }
      }
      if (input.expectedHash !== undefined) {
        const hash = await sha256File(source).catch(() => undefined)
        if (hash !== input.expectedHash) {
          return { ok: false, error: `更新包 SHA-256 校验失败：${source}` }
        }
      }
      const result = await profile.installGeneration({
        packageName: PACKAGE_NAME,
        version: input.version,
        tgzPath: source,
        profileDir: profile.profileDir,
        ...(input.expectedHash === undefined ? {} : { expectedHash: input.expectedHash }),
      })
      if (!result.ok) {
        return { ok: false, error: result.error || 'generation profile 安装失败，未提供错误详情。' }
      }
      return { ok: true, tgzPath: source }
    }
    const specPath = localTgzSpecPath(spec, profile.profileDir)
    if (!specPath) {
      return {
        ok: false,
        error: `profile 依赖 ${spec} 不是受支持的 file:*.tgz 本地包；工作台自更新不会擅自改写 link/git/registry 安装。`,
      }
    }
    const importsDir = (await this.profileImportsDir()) ?? dirname(specPath)
    const target = join(importsDir, `${PACKAGE_NAME}-${input.version}.tgz`)
    const source = input.sourceTgz ? resolve(input.sourceTgz) : target
    const sourceExists = await stat(source).then((info) => info.isFile()).catch(() => false)
    const targetExists = await stat(target).then((info) => info.isFile()).catch(() => false)
    const expected = async (path: string): Promise<boolean> => {
      if (input.expectedHash !== undefined) {
        return await sha256File(path).catch(() => undefined) === input.expectedHash
      }
      const identity = await readPackageIdentityFromTgz(path).catch(() => undefined)
      return identity?.name === PACKAGE_NAME && identity.version === input.version
    }
    const useSource = sourceExists && await expected(source)
      ? source
      : targetExists && await expected(target)
        ? target
        : undefined
    if (useSource === undefined) {
      return {
        ok: false,
        error: `找不到版本 ${input.version} 的完整更新包（文件缺失或 SHA-256 校验失败）：${source}。请重新获取更新包后再试。`,
      }
    }
    const targetBefore = targetExists ? await readFile(target) : undefined
    const sourceBytes = await readFile(useSource)
    let targetCopied = false
    // Verification MUST run inside the installer's locked profile operation
    // (pluginManager.change -> runPnpm). If it throws, the installer restores
    // package.json / pnpm-lock.yaml under the same lock before releasing it.
    const verify = async (): Promise<void> => {
      const status = await this.profilePinStatus(input.version)
      if (!status.ok) throw new Error(status.error || 'profile 依赖未固定到目标版本。')
      const installed = await this.installedVersion()
      if (installed !== input.version) {
        throw new Error(`profile 安装后 node_modules 中的工作台版本是 ${installed ?? '未知'}，期望 ${input.version}。`)
      }
    }
    try {
      if (resolve(useSource) !== resolve(target) || !targetExists) {
        await writeBytesAtomic(target, sourceBytes)
        targetCopied = true
      }
      const result = await profile.install({
        packageName: PACKAGE_NAME,
        version: input.version,
        tgzPath: target,
        profileDir: profile.profileDir,
        verify,
      })
      if (!result.ok) throw new Error(result.error || 'profile 依赖安装失败，未提供错误详情。')
      return { ok: true, tgzPath: target }
    } catch (error) {
      // package.json / pnpm-lock.yaml are restored by the installer inside its
      // profile write lock. Never touch them out here. Only the imports tgz we
      // copied (outside the profile manifest lock) is cleaned up, and only if it
      // still equals the bytes we wrote.
      if (targetCopied && sourceBytes !== undefined) {
        const currentTarget = await readFile(target).catch(() => undefined)
        if (currentTarget !== undefined && Buffer.compare(currentTarget, sourceBytes) === 0) {
          if (targetBefore === undefined) await rm(target, { force: true }).catch(() => undefined)
          else await writeBytesAtomic(target, targetBefore).catch(() => undefined)
        }
      }
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  private async findTgzForVersion(
    version: string,
    preferred: Array<string | undefined> = [],
    expectedHash?: string,
  ): Promise<string | undefined> {
    const importsDir = await this.profileImportsDir()
    const candidates = [
      ...preferred.filter((path): path is string => typeof path === 'string' && path.length > 0),
      ...(importsDir ? [join(importsDir, `${PACKAGE_NAME}-${version}.tgz`)] : []),
    ]
    for (const candidate of candidates) {
      const exists = await stat(candidate).then((info) => info.isFile()).catch(() => false)
      if (!exists) continue
      if (expectedHash !== undefined) {
        // Never reuse a tampered / half-written imports tgz: it must match the
        // SHA-256 recorded in current.json for this version.
        const hash = await sha256File(candidate).catch(() => undefined)
        if (hash !== expectedHash) continue
      } else {
        const identity = await readPackageIdentityFromTgz(candidate).catch(() => undefined)
        if (identity?.name !== PACKAGE_NAME || identity.version !== version) continue
      }
      return candidate
    }
    return undefined
  }

  /** 启动对账自愈：重新写盘并重新固定 profile 依赖；失败时保留原状态并报告。 */
  private async healInstalledUpdate(current: HotUpdateManifest, now: () => number): Promise<{ ok: boolean; error?: string }> {
    const disk = await this.installedVersion()
    const pin = await this.profilePinStatus(current.version)
    if (disk === current.version && pin.ok) return { ok: true }
    const corrupted = await this.stagedPackageProblem(current)
    if (!corrupted) {
      const result = await this.installForRestart(current, {
        now,
        restartReason: current.restartReason || 'startup-reconcile',
      })
      if (result.ok) return { ok: true }
      return { ok: false, error: result.error || `重新安装 ${current.version} 失败。` }
    }
    if (disk === current.version && !pin.ok) {
      const tgz = await this.findTgzForVersion(current.version, [current.packagePath], current.packageHash)
      if (!tgz) {
        return {
          ok: false,
          error: `无法修复 profile 依赖：找不到 ${current.version} 的更新包，且暂存包不可用（${corrupted}）。请重新执行一次工作台更新或整包重装。`,
        }
      }
      const pinResult = await this.syncProfilePin({ version: current.version, sourceTgz: tgz, expectedHash: current.packageHash, now })
      return pinResult.ok ? { ok: true } : { ok: false, error: pinResult.error }
    }
    return {
      ok: false,
      error: `磁盘上的工作台版本与 profile 依赖不一致，且 ${current.version} 的暂存包缺失或损坏（${corrupted}），无法自动修复。请重新执行一次工作台更新或整包重装。`,
    }
  }

  /** 运行版本已经不低于清单版本时，把 profile 依赖修到真正在运行的版本。 */
  private async healProfileToRunning(
    version: string,
    now: () => number,
    preferred: Array<string | undefined> = [],
    expectedHash?: string,
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.profile) return { ok: true }
    const pin = await this.profilePinStatus(version)
    const disk = await this.installedVersion()
    if (disk === version && pin.ok) return { ok: true }
    const tgz = await this.findTgzForVersion(version, preferred, expectedHash)
    if (!tgz) {
      return {
        ok: false,
        error: `无法修复 profile 依赖：找不到版本 ${version} 的本地更新包。请重新执行一次工作台更新或整包重装。`,
      }
    }
    const pinResult = await this.syncProfilePin({ version, sourceTgz: tgz, ...(expectedHash === undefined ? {} : { expectedHash }), now })
    if (!pinResult.ok) return { ok: false, error: pinResult.error }
    return { ok: true }
  }

  /**
   * Mark an installed package as active after the restarted host reports the new
   * version. Requires running version == target, disk package == target, and the
   * profile pin/lockfile consistent; otherwise returns the unchanged manifest.
   */
  async markApplied(version: string, input: { now?: () => number; runningVersion: string }): Promise<HotUpdateManifest | undefined> {
    const current = await this.current()
    if (!current || current.state !== 'installed' || current.version !== version) return current
    if (input.runningVersion !== version) return current
    if (await this.installedVersion() !== version) return current
    const pin = await this.profilePinStatus(version)
    // 只有 profile 依赖也固定到目标版本时才能宣称 applied；否则留给启动对账
    // 修复或报告明确错误，避免下一次 pnpm install 静默回退。
    if (!pin.ok) return current
    const applied: HotUpdateManifest = {
      ...current,
      state: 'applied',
      updatedAt: (input.now ?? Date.now)(),
      appliedAt: (input.now ?? Date.now)(),
    }
    await writeJsonAtomic(this.currentPath, applied)
    return applied
  }

  /**
   * Complete consistency check used by the auto-updater before reporting
   * `updated`: running host, on-disk package, and profile pin/lockfile must all
   * agree with the target version.
   */
  async verifyApplied(version: string, runningVersion: string): Promise<boolean> {
    if (runningVersion !== version) return false
    const current = await this.current()
    if (!current || current.version !== version || (current.state !== 'applied' && current.state !== 'installed')) return false
    if (await this.installedVersion() !== version) return false
    const pin = await this.profilePinStatus(version)
    return pin.ok
  }

  /**
   * 旁路安装（手工替换 / 包管理器）把运行版本升到高于旧更新清单时，清单本身也应归一到
   * 实际运行版本；否则 current.json 永久停在旧 version，诊断与 verifyApplied 都失真。
   */
  private async normalizeSupersededManifest(
    current: HotUpdateManifest,
    runningVersion: string,
    now: () => number,
  ): Promise<HotUpdateManifest | undefined> {
    if (await this.installedVersion() !== runningVersion) return undefined
    const pin = await this.profilePinStatus(runningVersion)
    if (!pin.ok) return undefined
    const packagePath = pin.expectedTgz ?? current.packagePath
    const packageHash = pin.expectedTgz
      ? await sha256File(pin.expectedTgz).catch(() => current.packageHash)
      : current.packageHash
    const at = now()
    return {
      ...current,
      version: runningVersion,
      packageHash,
      packagePath,
      state: 'applied',
      updatedAt: at,
      appliedAt: current.appliedAt ?? at,
      ...(pin.expectedTgz ? { profileTgz: pin.expectedTgz, profileSynced: true } : {}),
      warnings: [
        ...(current.warnings ?? []).filter((line) => !line.startsWith('启动对账：运行版本')),
        `启动对账：旧清单 ${current.version} 已被手动/旁路安装的运行版本 ${runningVersion} 取代，已归一到实际版本。`,
      ],
    }
  }

  /**
   * 启动对账（#41 §3.3）：任何情况下都不允许 staged / failed 静默存在。
   * 只读 `current.json` 与暂存目录、只写 allowlist 产物；调用方负责把 report.notice
   * 写成 incident。重复执行结果一致；版本不高于运行版本时绝不降级安装。
   */
  async reconcileOnStartup(input: {
    runningVersion: string
    now?: () => number
    log?: (message: string) => void
  }): Promise<HotUpdateStartupReport> {
    const now = input.now ?? (() => Date.now())
    const log = input.log ?? (() => undefined)
    const current = await this.current()
    if (!current) return { action: 'none', log: '' }
    const order = compareVersions(current.version, input.runningVersion)
    const newerThanRunning = order === undefined ? current.version !== input.runningVersion : order > 0

    if (current.state === 'applied') {
      // applied 只允许在「运行版本 = 磁盘版本 = profile 固定版本」时成立。
      // 旧清单可能是在 node_modules 已被原地改掉时写下的；启动时必须核对
      // running / packageRoot / profile package.json + lockfile 四者。
      const targetVersion = newerThanRunning ? current.version : input.runningVersion
      const disk = await this.installedVersion()
      const pin = await this.profilePinStatus(targetVersion)
      const drift = disk !== targetVersion || !pin.ok
      if (drift) {
        const heal = newerThanRunning
          ? await this.healInstalledUpdate(current, now)
          : await this.healProfileToRunning(targetVersion, now, [
              current.version === targetVersion ? current.packagePath : undefined,
            ], current.version === targetVersion ? current.packageHash : undefined)
        if (!heal.ok) {
          const message = `工作台更新状态不一致（清单 ${current.version}，运行 ${input.runningVersion}，磁盘 ${disk ?? '未知'}）：${heal.error || '无法自动修复'} 修复前不会按已应用处理。请重新获取更新包或整包重装。`
          await writeJsonAtomic(this.currentPath, {
            ...current,
            state: 'failed',
            updatedAt: now(),
            error: message,
          } satisfies HotUpdateManifest).catch(() => undefined)
          return {
            action: 'failed',
            version: current.version,
            notice: {
              code: 'update_install_failed',
              severity: 'error',
              title: '工作台更新与 profile 依赖不一致',
              message,
              actionRequired: true,
            },
            log: message,
          }
        }
      }
      if (!newerThanRunning) {
        if (current.version !== input.runningVersion) {
          const normalized = await this.normalizeSupersededManifest(current, input.runningVersion, now)
          if (normalized) {
            await writeJsonAtomic(this.currentPath, normalized)
            const message = `工作台旧清单 ${current.version} 已归一到实际运行版本 ${input.runningVersion}。`
            log(message)
            return { action: 'applied', version: input.runningVersion, log: message }
          }
        }
        return { action: 'none', version: current.version, log: '' }
      }
      // 运行中的 Host 仍是旧版：绝不能继续报告 applied，降级为待重启。
      const message = `更新 ${current.version} 曾被标记为已应用，但当前仍在运行 ${input.runningVersion}。已核对并修复 profile 依赖，改为等待完整重启 DSH；重启后才会生效。`
      await writeJsonAtomic(this.currentPath, {
        ...current,
        state: 'installed',
        updatedAt: now(),
        ...(this.profile ? { profileSynced: true } : {}),
        warnings: [
          ...(current.warnings ?? []),
          `启动对账：运行版本 ${input.runningVersion} 低于清单 ${current.version}，已撤销 applied 标记。`,
        ],
      } satisfies HotUpdateManifest).catch(() => undefined)
      log(message)
      return {
        action: 'restart-required',
        version: current.version,
        notice: { code: 'update_restart_again', severity: 'warning', title: '工作台更新未生效', message, actionRequired: true },
        log: message,
      }
    }
    if (current.state === 'installed') {
      if (!newerThanRunning) {
        const targetVersion = input.runningVersion
        const disk = await this.installedVersion()
        const pin = await this.profilePinStatus(targetVersion)
        if (disk !== targetVersion || !pin.ok) {
          const heal = await this.healProfileToRunning(targetVersion, now, [
            current.version === targetVersion ? current.packagePath : undefined,
          ], current.version === targetVersion ? current.packageHash : undefined)
          if (!heal.ok) {
            const message = `工作台正在运行 ${input.runningVersion}，但磁盘版本 ${disk ?? '未知'} 或 profile 依赖与它不一致：${heal.error || '无法自动修复'} 修复前不会标记为已应用。请重新获取更新包或整包重装。`
            await writeJsonAtomic(this.currentPath, {
              ...current,
              state: 'failed',
              updatedAt: now(),
              error: message,
            } satisfies HotUpdateManifest).catch(() => undefined)
            return {
              action: 'failed',
              version: current.version,
              notice: {
                code: 'update_install_failed',
                severity: 'error',
                title: '工作台更新与 profile 依赖不一致',
                message,
                actionRequired: true,
              },
              log: message,
            }
          }
        }
        if (current.version !== targetVersion) {
          // 清单版本比正在运行的版本旧（手动装过更新版本）：标记结束，绝不降级。
          const normalized = await this.normalizeSupersededManifest(current, targetVersion, now)
          const message = `工作台清单版本 ${current.version} 已被运行中的 ${targetVersion} 取代，未重复安装${normalized ? '并已归一到实际版本' : ''}。`
          await writeJsonAtomic(this.currentPath, normalized ?? {
            ...current,
            state: 'applied',
            updatedAt: now(),
            appliedAt: now(),
            warnings: [...(current.warnings ?? []), `启动对账：运行版本 ${targetVersion} 已高于 ${current.version}。`],
          } satisfies HotUpdateManifest).catch(() => undefined)
          log(message)
          return { action: 'applied', version: normalized?.version ?? current.version, log: message }
        }
        const applied = await this.markApplied(current.version, {
          now,
          runningVersion: input.runningVersion,
        }).catch(() => undefined)
        if (applied?.state !== 'applied') {
          const message = `工作台已运行 ${current.version}，但 profile 依赖仍不一致，未标记为已应用。请重新获取更新包或整包重装。`
          return {
            action: 'failed',
            version: current.version,
            notice: {
              code: 'update_install_failed',
              severity: 'error',
              title: '工作台更新与 profile 依赖不一致',
              message,
              actionRequired: true,
            },
            log: message,
          }
        }
        const message = `工作台已更新到 ${current.version}。`
        log(message)
        return { action: 'applied', version: current.version, log: message }
      }
      const disk = await this.installedVersion()
      const pin = await this.profilePinStatus(current.version)
      if (disk !== current.version || !pin.ok) {
        const heal = await this.healInstalledUpdate(current, now)
        if (!heal.ok) {
          const message = `工作台 ${current.version} 已写入磁盘，但运行版本仍是 ${input.runningVersion}，且无法修复 profile 依赖：${heal.error || '未知错误'} 修复前不会按已安装生效处理。请重新获取更新包或整包重装。`
          await writeJsonAtomic(this.currentPath, {
            ...current,
            state: 'failed',
            updatedAt: now(),
            error: message,
          } satisfies HotUpdateManifest).catch(() => undefined)
          return {
            action: 'failed',
            version: current.version,
            notice: {
              code: 'update_install_failed',
              severity: 'error',
              title: '工作台更新与 profile 依赖不一致',
              message,
              actionRequired: true,
            },
            log: message,
          }
        }
      }
      const message = `工作台 ${current.version} 已写入磁盘，但当前仍在运行 ${input.runningVersion}。请完整退出并重新打开 DSH。`
      return {
        action: 'restart-required',
        version: current.version,
        notice: { code: 'update_restart_again', severity: 'warning', title: '工作台更新待重启生效', message, actionRequired: true },
        log: message,
      }
    }
    if (current.state === 'failed') {
      const detail = current.error || '安装过程失败，未提供错误详情。'
      const message = `工作台更新 ${current.version} 安装失败：${detail} 未自动回滚或重试；修复后请重新调用 alflow_install_workbench_update，或按发版流程整包重装。`
      return {
        action: 'failed',
        version: current.version,
        notice: { code: 'update_install_failed', severity: 'error', title: '工作台更新安装失败', message, actionRequired: true },
        log: message,
      }
    }

    // staged / installing：修复前遗留，或安装过程中崩溃。
    const corrupted = await this.stagedPackageProblem(current)
    if (corrupted) {
      await writeJsonAtomic(this.currentPath, {
        ...current,
        state: 'failed',
        updatedAt: now(),
        error: corrupted,
        restartReason: current.restartReason ?? 'staged-corrupt',
      } satisfies HotUpdateManifest).catch(() => undefined)
      const message = `暂存的工作台更新 ${current.version} 已损坏（${corrupted}），未安装，当前版本不受影响。请重新获取更新包后再试。`
      return {
        action: 'corrupt',
        version: current.version,
        notice: { code: 'update_staged_corrupt', severity: 'error', title: '暂存的工作台更新已损坏', message, actionRequired: true },
        log: message,
      }
    }
    const extracted = await rootPackage(current.stageDir)
    const running = await readManifest(join(this.packageRoot, MANIFEST)).catch(() => ({ dependencies: {} }))
    const candidate = await readManifest(join(extracted, MANIFEST)).catch(() => ({ dependencies: {} }))
    if (dependencySignature(running.dependencies) !== dependencySignature(candidate.dependencies)) {
      const message = `暂存的工作台更新 ${current.version} 依赖发生变化，未自动安装。${DEPENDENCY_CHANGE_GUIDE}`
      if (current.restartReason !== 'dependency-change') {
        await writeJsonAtomic(this.currentPath, {
          ...current,
          state: 'staged',
          updatedAt: now(),
          restartReason: 'dependency-change',
          blockedReason: DEPENDENCY_CHANGE_GUIDE,
        } satisfies HotUpdateManifest).catch(() => undefined)
      }
      return {
        action: 'dependency-change',
        version: current.version,
        notice: { code: 'update_dependency_change', severity: 'warning', title: '工作台更新需要手动安装依赖', message, actionRequired: true },
        log: message,
      }
    }
    if (!newerThanRunning) {
      const targetVersion = input.runningVersion
      const disk = await this.installedVersion()
      const pin = await this.profilePinStatus(targetVersion)
      if (disk !== targetVersion || !pin.ok) {
        const heal = await this.healProfileToRunning(targetVersion, now, [
          current.version === targetVersion ? current.packagePath : undefined,
        ], current.version === targetVersion ? current.packageHash : undefined)
        if (!heal.ok) {
          const message = `暂存的工作台更新 ${current.version} 已被运行中的 ${targetVersion} 取代，但磁盘版本 ${disk ?? '未知'} 或 profile 依赖与它不一致：${heal.error || '无法自动修复'} 修复前不会标记为已应用。请重新获取更新包或整包重装。`
          await writeJsonAtomic(this.currentPath, {
            ...current,
            state: 'failed',
            updatedAt: now(),
            error: message,
          } satisfies HotUpdateManifest).catch(() => undefined)
          return {
            action: 'failed',
            version: current.version,
            notice: {
              code: 'update_install_failed',
              severity: 'error',
              title: '工作台更新与 profile 依赖不一致',
              message,
              actionRequired: true,
            },
            log: message,
          }
        }
      }
      // 已经通过别的途径装到同版本或更高版本（例如手工覆盖过插件目录）：标记结束，绝不降级。
      await writeJsonAtomic(this.currentPath, {
        ...current,
        state: 'applied',
        updatedAt: now(),
        appliedAt: now(),
        warnings: [`启动对账：运行版本 ${input.runningVersion} 已不低于 ${current.version}，未重复安装。`],
      } satisfies HotUpdateManifest).catch(() => undefined)
      const message = `暂存的工作台更新 ${current.version} 已被运行中的 ${input.runningVersion} 取代，未重复安装。`
      log(message)
      return { action: 'superseded', version: current.version, log: message }
    }
    const result = await this.installForRestart(current, { now, restartReason: current.restartReason || 'startup-reconcile' })
    if (!result.ok) {
      return {
        action: 'failed',
        version: current.version,
        notice: {
          code: 'update_install_failed',
          severity: 'error',
          title: '工作台更新安装失败',
          message: `工作台更新 ${current.version} 安装失败：${result.error || '未知错误'} 已回滚到安装前文件。`,
          actionRequired: true,
        },
        log: result.error ?? '安装失败',
      }
    }
    const message = `工作台 ${current.version} 已在启动时写入磁盘：需要再完整重启一次 DSH 才生效（旧代码已在内存中运行）。`
    log(message)
    return {
      action: 'installed',
      version: current.version,
      notice: { code: 'update_restart_again', severity: 'warning', title: '工作台更新需要再重启一次', message, actionRequired: true },
      log: message,
    }
  }

  /** 暂存包不可用的问题描述；完好返回 undefined。tgz 仍在时校验 SHA-256。 */
  async stagedPackageProblem(current: HotUpdateManifest): Promise<string | undefined> {
    try {
      await selectUpdateArtifacts(await rootPackage(current.stageDir))
    } catch (error) {
      return `暂存目录缺失或不完整：${error instanceof Error ? error.message : String(error)}`
    }
    if (!current.packagePath) return undefined
    const exists = await stat(current.packagePath).then((info) => info.isFile()).catch(() => false)
    if (!exists) return undefined
    const hash = await sha256File(current.packagePath).catch(() => undefined)
    if (hash && hash !== current.packageHash) return '更新包 SHA-256 与暂存记录不符'
    return undefined
  }

  async cleanupStages(keep = 3): Promise<void> {
    const entries = await readdir(this.updateRoot, { withFileTypes: true }).catch(() => [])
    const dirs = entries.filter((entry) => entry.isDirectory() && entry.name !== 'package' && entry.name !== 'downloads')
    const info = await Promise.all(dirs.map(async (entry) => ({
      name: entry.name,
      mtime: (await stat(join(this.updateRoot, entry.name))).mtimeMs,
    })))
    for (const old of info.sort((a, b) => b.mtime - a.mtime).slice(keep)) {
      await rm(join(this.updateRoot, old.name), { recursive: true, force: true })
    }
  }
}
