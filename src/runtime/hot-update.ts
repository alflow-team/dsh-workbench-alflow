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
   * Atomically replace allowlisted artifacts and ask DSH HMR to reconcile the
   * current linked profile package. No generation directory/link is moved.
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
    if (!input.hmr) {
      return {
        ...base,
        application: 'restart-required',
        restartReason: 'no-hmr',
        error: '当前 DSH 没有暴露 HMR 服务；已经暂存，不覆盖运行中的插件文件。',
      }
    }
    const currentManifest = await readManifest(join(this.packageRoot, MANIFEST))
    const candidateManifest = await readManifest(join(extracted, MANIFEST))
    if (dependencySignature(currentManifest.dependencies) !== dependencySignature(candidateManifest.dependencies)) {
      return {
        ...base,
        application: 'restart-required',
        restartReason: 'dependency-change',
        error: '候选包的运行时依赖发生变化；当前目录没有执行 pnpm install，已拒绝原地覆盖。',
      }
    }
    if (!sameRuntimeArtifacts(
      await runtimeArtifacts(this.packageRoot),
      await runtimeArtifacts(extracted),
    )) {
      return {
        ...base,
        application: 'restart-required',
        restartReason: 'runtime-change',
        error: '候选包包含 Host 或运行时资源变更；这些改动必须在重启后加载，不能原地热替换。',
      }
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
        const failed: HotUpdateManifest = {
          ...installing,
          state: 'failed',
          updatedAt: now(),
          error: `DSH HMR 仍要求重启：${result.reconciled.restartReason}`,
        }
        await writeJsonAtomic(this.currentPath, failed)
        return {
          ...base,
          application: 'restart-required',
          restartReason: result.reconciled.restartReason,
          installed: result.installed,
          warnings: result.reconciled.warnings,
          error: failed.error,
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
   */
  async installForRestart(staged: HotUpdateManifest, input: {
    now?: () => number
  } = {}): Promise<HotUpdateResult> {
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
      return {
        ...base,
        application: 'restart-required',
        restartReason: 'dependency-change',
        error: '候选包的运行时依赖发生变化；当前目录不能自动安装，需要先执行依赖安装。',
      }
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
      } satisfies HotUpdateManifest)
      return {
        ...base,
        ok: true,
        application: 'restart-required',
        installed,
        restartReason: 'auto-update',
      }
    } catch (error) {
      await rollbackFiles(this.packageRoot, artifacts, backup)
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

  /** Mark an installed package as active after the restarted host reports the new version. */
  async markApplied(version?: string, input: { now?: () => number } = {}): Promise<HotUpdateManifest | undefined> {
    const current = await this.current()
    if (!current || current.state !== 'installed' || (version && current.version !== version)) return current
    const applied: HotUpdateManifest = { ...current, state: 'applied', updatedAt: (input.now ?? Date.now)() }
    await writeJsonAtomic(this.currentPath, applied)
    return applied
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
