import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { lstat, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { renameWithRetry } from '../utils/rename-retry'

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

async function readManifest(path: string): Promise<{
  name?: string
  version?: string
  dependencies?: Record<string, string>
}> {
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
  return {
    ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
    ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
    dependencies,
  }
}

function dependencySignature(dependencies: Record<string, string> | undefined): string {
  return JSON.stringify(Object.entries(dependencies ?? {}).sort(([a], [b]) => a.localeCompare(b)))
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

  constructor(readonly root: string, readonly packageRoot: string) {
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

  async stage(input: {
    tgzPath: string
    expectedSha256?: string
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
    const order = current.version && candidate.version
      ? compareVersions(candidate.version, current.version)
      : undefined
    if (order === undefined) throw new Error(`无法比较版本：${current.version ?? '?'} → ${candidate.version}`)
    if (order <= 0) throw new Error(`更新包版本必须高于当前版本：${current.version} → ${candidate.version}`)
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
      const applied: HotUpdateManifest = {
        ...installing,
        state: 'applied',
        updatedAt: now(),
        installed: result.installed,
        warnings: result.reconciled.warnings,
      }
      await writeJsonAtomic(this.currentPath, applied)
      return {
        ...base,
        ok: true,
        application: 'applied',
        installed: result.installed,
        warnings: result.reconciled.warnings,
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
      await writeJsonAtomic(this.currentPath, {
        ...installing,
        state: 'installed',
        updatedAt: now(),
        installed,
        restartReason,
      } satisfies HotUpdateManifest)
      return {
        ...base,
        ok: true,
        application: 'restart-required',
        installed,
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

  /** Mark an installed package as active after the restarted host reports the new version. */
  async markApplied(version?: string, input: { now?: () => number } = {}): Promise<HotUpdateManifest | undefined> {
    const current = await this.current()
    if (!current || current.state !== 'installed' || (version && current.version !== version)) return current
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
      if (!newerThanRunning) return { action: 'none', version: current.version, log: '' }
      const message = `更新 ${current.version} 标记为已应用，但当前仍在运行 ${input.runningVersion}。请完整重启 DSH；仍不一致请按发版流程整包重装。`
      return {
        action: 'restart-required',
        version: current.version,
        notice: { code: 'update_restart_again', severity: 'warning', title: '工作台更新未生效', message, actionRequired: true },
        log: message,
      }
    }
    if (current.state === 'installed') {
      if (!newerThanRunning) {
        await this.markApplied(current.version, { now }).catch(() => undefined)
        const message = `工作台已更新到 ${current.version}。`
        log(message)
        return { action: 'applied', version: current.version, log: message }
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
