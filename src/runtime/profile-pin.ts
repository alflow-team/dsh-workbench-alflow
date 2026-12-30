import { randomUUID } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { renameWithRetry } from '../utils/rename-retry'
import type {
  HotUpdateProfileSync,
  ProfileGenerationInstallRequest,
  ProfileInstallResult,
} from './hot-update'

/** Bounded / sanitized diagnostics: pnpm output may contain registry tokens or ANSI noise. */
const MAX_ERROR_CHARS = 2_000

export interface ProfilePackageResult {
  exitCode: number
  output?: string
  truncated?: boolean
  logPath?: string
  timedOut?: boolean
  kind?: string
  unmet?: string
}

/**
 * The subset of a DSH plugin-manager ChangeResult we consume. Operations are
 * driven through the manager's own `change` + `runPnpm` methods so the profile
 * package.json lock and .plugin-manager run record are honoured and no
 * HMR recomposition/reload is triggered.
 */
export interface ProfileChangeResult {
  application?: string
  stage?: string
  target?: string
  bundle?: string
  version?: string
  packageResult?: ProfilePackageResult
  error?: { code?: string; diagnostic?: string }
}

/** DSH `pluginManager` service (production: @deepseek-ai/dsh-plugin-manager). */
export interface ProfilePluginManagerLike {
  /**
   * Serialized management operation; holds the profile package.json lock and
   * records the operation. Our custom operation runs pnpm, verifies and rolls
   * back inside this lock, then returns `restart-required` without
   * publishAndReload/installBundle.
   */
  change?(operation: (result: ProfileChangeResult) => Promise<string | void>, request: {
    stage: 'install' | 'enable' | 'remove'
    target: string
    enabled?: boolean
  }, reason: 'install' | 'remove' | 'bundle' | 'plugin', identity?: {
    target: string | null
    version?: string
  }): Promise<ProfileChangeResult>
  /** Runs one pnpm command through the manager's locked service path, with run record and tree kill. */
  runPnpm?(args: readonly string[], signal?: AbortSignal, requestId?: string, expected?: {
    name: string
    version: string
  }): Promise<ProfilePackageResult>
  /**
   * Generation-managed profile 的官方安装入口：由 pluginManager 的 generation
   * backend 更新 desired pointer / projection，并返回 restart-required。
   */
  installBundle?(
    spec: string,
    options?: {
      expectedName?: string
      expectedVersion?: string
      replace?: boolean
      enabled?: boolean
      requestId?: string
    },
  ): Promise<ProfileChangeResult>
}

export interface CreateProfileSyncOptions {
  profileDir: string
  /**
   * Resolve the CURRENT pluginManager at each install attempt. The service may
   * appear after this plugin's apply phase, or be replaced by DSH HMR; never
   * capture an instance once at startup.
   */
  getPluginManager: () => ProfilePluginManagerLike | undefined
  log?: (message: string) => void
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** Strip ANSI/control characters, redact obvious credentials, then bound the message. */
export function sanitizePnpmOutput(text: string): string {
  const clean = text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, '//***:***@')
    .replace(/((?:_authToken|authToken|token|password|passwd|secret|authorization)\s*[:=]\s*)[^\s]+/gi, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .trim()
  if (clean.length <= MAX_ERROR_CHARS) return clean
  // Keep the diagnostic prefix (error class / command) and the tail (pnpm's
  // summary), redacting the middle entirely.
  const head = clean.slice(0, 600)
  const tail = clean.slice(clean.length - (MAX_ERROR_CHARS - head.length - 1))
  return `${head}…${tail}`
}

function sanitizeErrorText(error: unknown): string {
  return sanitizePnpmOutput(messageOf(error)) || '未知错误'
}

function describeRunFailure(run: ProfilePackageResult): string {
  const facts = [
    `退出码 ${run.exitCode}`,
    ...(run.timedOut === true ? ['超时被终止'] : []),
    ...(run.kind ? [`类型 ${run.kind}`] : []),
    ...(run.unmet ? [`校验 ${run.unmet}`] : []),
  ].join('，')
  const output = sanitizePnpmOutput(run.output ?? '')
  return output ? `${facts}：${output}` : facts
}

async function snapshotFile(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Atomic restore used only from inside pluginManager.change's profile lock. */
async function restoreSnapshot(path: string, bytes: Buffer | undefined): Promise<void> {
  if (bytes === undefined) {
    await rm(path, { force: true })
    return
  }
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
  await renameWithRetry(temporary, path)
}

/**
 * Build the profile installer. Every install resolves the live pluginManager
 * and fails closed when it is absent, inactive/disposed, or lacks the locked
 * `change` + `runPnpm` entry points. There is deliberately NO raw-pnpm fallback:
 * running pnpm outside pluginManager would bypass the profile write lock and
 * .plugin-manager run record and could race another plugin installation.
 */
export function createProfileSync(options: CreateProfileSyncOptions): HotUpdateProfileSync {
  return {
    profileDir: options.profileDir,
    async install(input): Promise<ProfileInstallResult> {
      const manager = options.getPluginManager()
      if (!manager) {
        return {
          ok: false,
          error: 'DSH pluginManager 服务当前不可用或尚未激活；工作台不会直接调用 pnpm 绕过 profile 写锁与安装记录。请稍后重试，或重启 DSH 后再试。',
        }
      }
      if (typeof manager.change !== 'function' || typeof manager.runPnpm !== 'function') {
        return {
          ok: false,
          error: '当前 DSH pluginManager 没有提供 change/runPnpm 受锁安装入口；为避免在 HMR 运行时触发插件重载或绕过 profile 写锁，工作台拒绝直接安装 profile 依赖。请升级 DSH 后重试，或整包重装工作台。',
        }
      }
      const change = manager.change.bind(manager)
      const runPnpm = manager.runPnpm.bind(manager)
      try {
        const result = await change(async (changeResult) => {
          const manifestPath = join(input.profileDir, 'package.json')
          const lockPath = join(input.profileDir, 'pnpm-lock.yaml')
          // Snapshot INSIDE the lock, immediately before any mutation, so a
          // rollback preserves every other plugin entry installed before us.
          const before = {
            manifest: await snapshotFile(manifestPath),
            lock: await snapshotFile(lockPath),
          }
          try {
            const run = await runPnpm(
              ['add', `file:${input.tgzPath}`],
              undefined,
              undefined,
              { name: input.packageName, version: input.version },
            )
            changeResult.packageResult = run
            changeResult.stage = 'install'
            changeResult.target = input.packageName
            changeResult.bundle = input.packageName
            changeResult.version = input.version
            if (run.exitCode !== 0 || run.timedOut === true || run.unmet !== undefined) {
              throw new Error(`pnpm add 失败：${describeRunFailure(run)}`)
            }
            // Verify manifest / lockfile importer / node_modules version while
            // the profile lock is still held. A throw rolls back below.
            await input.verify()
            // Deliberately no publishAndReload/installBundle: the workbench host
            // needs a clean restart, and HMR mid-update would race old/new code.
            return 'restart-required'
          } catch (error) {
            try {
              await restoreSnapshot(manifestPath, before.manifest)
              await restoreSnapshot(lockPath, before.lock)
            } catch (restoreError) {
              throw new Error(`${messageOf(error)}；profile 回滚失败：${messageOf(restoreError)}`)
            }
            throw error
          }
        }, { stage: 'install', target: input.packageName, enabled: false }, 'install', {
          target: input.packageName,
          version: input.version,
        })
        if (result.application === 'failed' || result.application === 'cancelled') {
          return {
            ok: false,
            error: `pluginManager 受锁安装失败：${sanitizePnpmOutput(result.error?.diagnostic ?? result.error?.code ?? result.application ?? '未知错误')}`,
          }
        }
        if (result.application !== 'restart-required') {
          return {
            ok: false,
            error: `pluginManager 受锁安装返回了非预期状态 ${result.application ?? '未知'}（应等待重启，不应在运行中热重载）。`,
          }
        }
        if (result.bundle !== undefined && result.bundle !== input.packageName) {
          return { ok: false, error: `pluginManager 安装的包不匹配：${result.bundle}` }
        }
        if (result.version !== undefined && result.version !== input.version) {
          return { ok: false, error: `pluginManager 安装的版本不匹配：${result.version}` }
        }
        return { ok: true }
      } catch (error) {
        return { ok: false, error: `pluginManager 受锁安装异常：${sanitizeErrorText(error)}` }
      }
    },
    async installGeneration(input: ProfileGenerationInstallRequest): Promise<ProfileInstallResult> {
      const manager = options.getPluginManager()
      if (!manager || typeof manager.installBundle !== 'function') {
        return {
          ok: false,
          error: 'DSH pluginManager 没有提供 installBundle；当前 DSH 版本不支持 generation-managed 自更新，请升级 DSH 后重试，或整包重装工作台。',
        }
      }
      try {
        const result = await manager.installBundle(`file:${input.tgzPath}`, {
          expectedName: input.packageName,
          expectedVersion: input.version,
          replace: true,
        })
        if (result.application !== 'restart-required' && result.application !== 'applied') {
          return {
            ok: false,
            error: `pluginManager installBundle 返回 ${result.application ?? '未知'}：${sanitizePnpmOutput(result.error?.diagnostic ?? result.error?.code ?? '未提供错误详情')}`,
          }
        }
        if (result.bundle !== undefined && result.bundle !== input.packageName) {
          return { ok: false, error: `pluginManager 安装的包不匹配：${result.bundle}` }
        }
        if (result.version !== undefined && result.version !== input.version) {
          return { ok: false, error: `pluginManager 安装的版本不匹配：${result.version}` }
        }
        return { ok: true }
      } catch (error) {
        return { ok: false, error: `pluginManager installBundle 异常：${sanitizeErrorText(error)}` }
      }
    },
  }
}
