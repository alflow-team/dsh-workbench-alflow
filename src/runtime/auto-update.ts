import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { renameWithRetry } from '../utils/rename-retry'
import {
  compareVersions,
  readPackageIdentityFromTgz,
  type HotUpdateManager,
  type HotUpdateNotice,
  type HotUpdateManifest,
} from './hot-update'
import { WORKBENCH_VARIANT } from '../variant'

export const WORKBENCH_PACKAGE_NAME = 'dsh-workbench-alflow'
export const DEFAULT_WORKBENCH_UPDATE_FEED = 'https://alflow.cn/sync/workbench/update.json'

const MAX_PACKAGE_BYTES = 32 * 1024 * 1024
const DEFAULT_CHECK_INTERVAL_MS = 5 * 60_000
const DEFAULT_RETRY_INTERVAL_MS = 5 * 60_000
const DEFAULT_INITIAL_DELAY_MS = 20_000
const DEFAULT_TICK_INTERVAL_MS = 5_000
/** #133：waiting（等任务空闲再安装）最长等待，超过升级为需人工重启提醒。 */
export const DEFAULT_RESTART_WAIT_TIMEOUT_MS = 30 * 60_000
const DEFAULT_UPDATED_DISPLAY_MS = 12_000
const MANUAL_CHECK_GAP_MS = 60_000
const NETWORK_TIMEOUT_MS = 30_000
const APPLIED_DISPLAY_WINDOW_MS = 120_000

/** 更新类 incident 的 dedupeKey；对账没有未结问题时统一自动关闭。 */
export const HOT_UPDATE_NOTICE_CODES = [
  'update_restart_again',
  'update_dependency_change',
  'update_staged_corrupt',
  'update_install_failed',
] as const

export function hotUpdateIncidentKey(code: HotUpdateNotice['code']): string {
  return `update:${code}`
}

/**
 * 宿主启动入口（#41 §3.3）：先做更新对账，再启动自动更新。对账不受自动更新
 * 开关影响，任何异常都只变成 incident / 日志，绝不阻塞宿主启动。
 */
export async function bootHotUpdates(input: {
  hotUpdates: Pick<HotUpdateManager, 'reconcileOnStartup'>
  autoUpdates: Pick<AutoUpdateManager, 'start'>
  currentVersion: string
  onNotice: (notice: HotUpdateNotice, version: string | undefined) => Promise<void>
  clearNotices: () => Promise<void>
  onIncident: (error: unknown) => Promise<void>
  log?: (message: string) => void
  warn?: (message: string) => void
}): Promise<void> {
  const log = input.log ?? ((message) => console.log(`[alflow-workbench] ${message}`))
  const warn = input.warn ?? ((message) => console.warn(`[alflow-workbench] ${message}`))
  let started = false
  const start = async () => {
    if (started) return
    started = true
    await input.autoUpdates.start()
  }
  try {
    const report = await input.hotUpdates.reconcileOnStartup({ runningVersion: input.currentVersion, log })
    if (report.log) log(`启动更新对账：${report.action} · ${report.log}`)
    if (report.notice) await input.onNotice(report.notice, report.version)
    else await input.clearNotices()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    warn(`启动更新对账失败（不影响宿主启动）：${message}`)
    await input.onIncident(error).catch(() => undefined)
  }
  await start()
}

export type AutoUpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'restart-choice'
  | 'waiting'
  | 'installing'
  | 'restarting'
  | 'updated'
  | 'error'

export interface AutoUpdateStatus {
  phase: AutoUpdatePhase
  currentVersion: string
  version?: string
  summary?: string
  changes?: string[]
  waitingReason?: 'active_tasks'
  /** #133：waiting 开始时刻（超时窗口起点）。 */
  waitingSince?: number
  /** #133：waiting 最长等待截止时刻。 */
  waitingTimeoutAt?: number
  /** #133：阻塞重启的任务摘要（`#编号 标题 · 节点`）。 */
  blockingTasks?: string[]
  /** #133：安装 / 启动对账带出的非致命警告（例如 profile 依赖钉未同步）。 */
  warnings?: string[]
  error?: string
  restartRequired?: boolean
  /** Changes whenever the user or updater starts a new native DSH restart request. */
  restartRequestId?: string
  updatedAt: number
}

export interface WorkbenchUpdateFeed {
  packageName: typeof WORKBENCH_PACKAGE_NAME
  version: string
  tgzUrl: string
  sha256: string
  summary?: string
  changes?: string[]
  /** Legacy one-line notes field kept for older clients. */
  notes?: string
  publishedAt?: string
}

/** 开源版产物条目（`update.json` 的可选字段 `oss`）。 */
export interface OssUpdateEntry {
  tgzUrl: string
  sha256: string
}

export type OssFeedParseResult =
  | { ok: true; feed: WorkbenchUpdateFeed }
  | { ok: false; reason: 'invalid-manifest' | 'oss-missing' | 'oss-invalid'; message: string }

export interface AutoUpdateOptions {
  hotUpdates: HotUpdateManager
  currentVersion: string
  feedUrl?: string
  enabled?: boolean
  fetch?: typeof fetch
  now?: () => number
  hasActiveWork?: () => boolean | Promise<boolean>
  /** #133：waiting 时列出阻塞任务（票 / 节点）；为空则只显示超时。 */
  describeActiveWork?: () => string[] | Promise<string[]>
  /** #133：waiting 最长等待（默认 30 分钟）。 */
  waitTimeoutMs?: number
  /** #133：超时升级为需人工重启时写收件箱提醒。 */
  onRestartTimeout?: (info: { version: string; waitedMs: number; blockingTasks: string[] }) => void | Promise<void>
  checkIntervalMs?: number
  retryIntervalMs?: number
  initialDelayMs?: number
  tickIntervalMs?: number
  updatedDisplayMs?: number
  log?: (message: string) => void
}

/** A durable Run that is executing or waiting for automatic recovery must block an update restart. */
export function hasActiveRuntimeWork(state: {
  runs: Record<string, {
    phase: string
    kind?: string
    checkpoint?: { turnOpen?: boolean }
    owner?: { leaseUntil?: number }
  }>
}, now = Date.now()): boolean {
  return Object.values(state.runs).some((run) => {
    if (run.phase === 'recovering') return true
    if (run.phase !== 'active') return false
    // 子代理运行中、或主会话确有打开的 turn，才代表正在消耗模型/执行工具。
    if (run.kind === 'child' || run.checkpoint?.turnOpen === true) return true
    // 明确 turn/end 的 active 是旧版本残留，不能阻塞更新。
    if (run.checkpoint?.turnOpen === false) return false
    // 兼容没有 checkpoint 字段的旧记录：仅在 owner 租约仍有效时保守认定为运行中。
    return (run.owner?.leaseUntil ?? 0) > now
  })
}

/**
 * A restart can only be pending while the host is still on an older version.
 * Once the running host reports the target version, restoring the interface
 * is already complete: no caller may put the state machine back into a
 * restarting/error state or expose another restart action.
 */
export function normalizeAutoUpdateStatus(status: AutoUpdateStatus): AutoUpdateStatus {
  if (!status.version) return status
  const order = compareVersions(status.version, status.currentVersion)
  const alreadyRunning = order === undefined
    ? status.version === status.currentVersion
    : order <= 0
  if (!alreadyRunning) return status
  const restartState = status.phase === 'restart-choice'
    || status.phase === 'waiting'
    || status.phase === 'installing'
    || status.phase === 'restarting'
    || (status.phase === 'error' && status.restartRequired === true)
  if (!restartState) return status
  return {
    phase: 'updated',
    currentVersion: status.currentVersion,
    version: status.version,
    ...(status.summary ? { summary: status.summary } : {}),
    ...(status.changes?.length ? { changes: [...status.changes] } : {}),
    ...(status.warnings?.length ? { warnings: [...status.warnings] } : {}),
    updatedAt: status.updatedAt,
  }
}

function isAllowedDownloadProtocol(resolved: URL): boolean {
  const localHttp = resolved.protocol === 'http:'
    && (resolved.hostname === 'localhost' || resolved.hostname === '127.0.0.1' || resolved.hostname === '[::1]')
  return resolved.protocol === 'https:' || localHttp
}

function readFeedText(raw: Record<string, unknown>): Pick<WorkbenchUpdateFeed, 'summary' | 'changes' | 'notes' | 'publishedAt'> {
  const notes = typeof raw.notes === 'string' ? raw.notes.trim().slice(0, 1_000) : ''
  const summary = typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 500) : notes
  const changes = Array.isArray(raw.changes)
    ? raw.changes
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 20)
      .map((item) => item.slice(0, 500))
    : []
  return {
    ...(summary ? { summary } : {}),
    ...(changes.length ? { changes } : {}),
    ...(notes ? { notes } : {}),
    ...(typeof raw.publishedAt === 'string' && raw.publishedAt.trim() ? { publishedAt: raw.publishedAt.trim() } : {}),
  }
}

export function parseFeed(value: unknown, feedUrl: string): WorkbenchUpdateFeed {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('更新清单不是 JSON 对象。')
  }
  const raw = value as Record<string, unknown>
  const packageName = typeof raw.packageName === 'string' ? raw.packageName.trim() : ''
  if (packageName !== WORKBENCH_PACKAGE_NAME) throw new Error(`更新清单包名不匹配：${packageName || '缺少'}`)
  const version = typeof raw.version === 'string' ? raw.version.trim() : ''
  if (compareVersions(version, version) === undefined) throw new Error(`更新清单版本不合法：${version || '缺少'}`)
  const rawUrl = typeof raw.tgzUrl === 'string' ? raw.tgzUrl.trim() : ''
  if (!rawUrl) throw new Error('更新清单缺少下载地址。')
  const resolved = new URL(rawUrl, feedUrl)
  if (!isAllowedDownloadProtocol(resolved)) {
    throw new Error(`更新包下载地址必须使用 HTTPS：${resolved.toString()}`)
  }
  const sha256 = typeof raw.sha256 === 'string' ? raw.sha256.trim().toLowerCase() : ''
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('更新清单缺少合法的 SHA-256。')
  return {
    packageName: WORKBENCH_PACKAGE_NAME,
    version,
    tgzUrl: resolved.toString(),
    sha256,
    ...readFeedText(raw),
  }
}

/**
 * 开源版产物地址：必须是相对清单地址的 `packages/oss/dsh-workbench-alflow-<version>.tgz`。
 * 整串匹配意味着绝对 URL、`//` 开头、查询串 / 片段 / 反斜杠 / `..` 段一律非法，
 * 也因此永远不可能指向完整版产物（完整版在 `packages/` 根下）。
 */
const OSS_TGZ_URL_PATTERN = /^packages\/oss\/dsh-workbench-alflow-(\d+\.\d+\.\d+)\.tgz$/

/**
 * 开源版清单解析：**只读 `oss` 字段**，顶层 `tgzUrl` / `sha256` 完全不参与判断。
 * `oss` 缺失或非法时返回 `ok: false`，调用方必须按「无更新」处理（保持 idle、
 * 不下载、不报错），绝不回退到完整版产物。
 */
export function parseOssFeed(value: unknown, feedUrl: string): OssFeedParseResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'invalid-manifest', message: '更新清单不是 JSON 对象。' }
  }
  const raw = value as Record<string, unknown>
  const packageName = typeof raw.packageName === 'string' ? raw.packageName.trim() : ''
  if (packageName !== WORKBENCH_PACKAGE_NAME) {
    return { ok: false, reason: 'invalid-manifest', message: `更新清单包名不匹配：${packageName || '缺少'}` }
  }
  const version = typeof raw.version === 'string' ? raw.version.trim() : ''
  if (compareVersions(version, version) === undefined) {
    return { ok: false, reason: 'invalid-manifest', message: `更新清单版本不合法：${version || '缺少'}` }
  }
  if (raw.oss === undefined || raw.oss === null) {
    return { ok: false, reason: 'oss-missing', message: '更新清单没有开源版产物。' }
  }
  const oss = raw.oss
  if (typeof oss !== 'object' || Array.isArray(oss)) {
    return { ok: false, reason: 'oss-invalid', message: '开源版产物字段不是对象。' }
  }
  const entry = oss as Record<string, unknown>
  const rawUrl = typeof entry.tgzUrl === 'string' ? entry.tgzUrl.trim() : ''
  const match = OSS_TGZ_URL_PATTERN.exec(rawUrl)
  if (!match) {
    return { ok: false, reason: 'oss-invalid', message: `开源版产物下载地址不合法：${rawUrl || '缺少'}` }
  }
  if (match[1] !== version) {
    return { ok: false, reason: 'oss-invalid', message: `开源版产物版本与清单不一致：${match[1]} ≠ ${version}` }
  }
  const sha256 = typeof entry.sha256 === 'string' ? entry.sha256.trim().toLowerCase() : ''
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    return { ok: false, reason: 'oss-invalid', message: '开源版产物缺少合法的 SHA-256。' }
  }
  const resolved = new URL(rawUrl, feedUrl)
  if (!isAllowedDownloadProtocol(resolved)) {
    return { ok: false, reason: 'oss-invalid', message: `开源版产物下载地址必须使用 HTTPS：${resolved.toString()}` }
  }
  return {
    ok: true,
    feed: {
      packageName: WORKBENCH_PACKAGE_NAME,
      version,
      tgzUrl: resolved.toString(),
      sha256,
      ...readFeedText(raw),
    },
  }
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * Workbench updater with an explicit confirmation boundary:
 * check → notify user → user confirms → silent download → hot apply if possible,
 * otherwise ask the user to restart now or wait for running tasks to finish.
 */
export class AutoUpdateManager {
  readonly feedUrl: string
  private readonly enabled: boolean
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly hasActiveWork: () => boolean | Promise<boolean>
  private readonly describeActiveWork: () => string[] | Promise<string[]>
  private readonly waitTimeoutMs: number
  private readonly onRestartTimeout: (info: { version: string; waitedMs: number; blockingTasks: string[] }) => void | Promise<void>
  private readonly checkIntervalMs: number
  private readonly retryIntervalMs: number
  private readonly initialDelayMs: number
  private readonly tickIntervalMs: number
  private readonly updatedDisplayMs: number
  private readonly log: (message: string) => void
  private statusValue: AutoUpdateStatus
  private availableFeed: WorkbenchUpdateFeed | undefined
  private lastCheckAt = 0
  private lastCheckFailed = false
  private staged: HotUpdateManifest | undefined
  private checkPromise: Promise<AutoUpdateStatus> | undefined
  private installPromise: Promise<void> | undefined
  private initialTimer: ReturnType<typeof setTimeout> | undefined
  private tickTimer: ReturnType<typeof setInterval> | undefined
  private disposed = false

  constructor(private readonly options: AutoUpdateOptions) {
    this.feedUrl = options.feedUrl?.trim() || DEFAULT_WORKBENCH_UPDATE_FEED
    this.enabled = options.enabled !== false
    this.fetchImpl = options.fetch ?? fetch
    this.now = options.now ?? (() => Date.now())
    this.hasActiveWork = options.hasActiveWork ?? (() => false)
    this.describeActiveWork = options.describeActiveWork ?? (() => [])
    this.waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_RESTART_WAIT_TIMEOUT_MS
    this.onRestartTimeout = options.onRestartTimeout ?? (() => undefined)
    this.checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS
    this.retryIntervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS
    this.initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS
    this.updatedDisplayMs = options.updatedDisplayMs ?? DEFAULT_UPDATED_DISPLAY_MS
    this.log = options.log ?? ((message) => console.log(`[alflow-workbench] ${message}`))
    this.statusValue = {
      phase: 'idle',
      currentVersion: options.currentVersion,
      updatedAt: this.now(),
    }
  }

  status(): AutoUpdateStatus {
    const normalized = normalizeAutoUpdateStatus(this.statusValue)
    return {
      ...normalized,
      ...(normalized.changes ? { changes: [...normalized.changes] } : {}),
      ...(normalized.warnings ? { warnings: [...normalized.warnings] } : {}),
      ...(normalized.blockingTasks ? { blockingTasks: [...normalized.blockingTasks] } : {}),
    }
  }

  async start(): Promise<void> {
    if (!this.enabled || this.disposed || this.tickTimer) return
    await this.recoverInstalledState()
    if (this.disposed) return
    this.initialTimer = setTimeout(() => void this.checkNow(), this.initialDelayMs)
    this.initialTimer.unref?.()
    this.tickTimer = setInterval(() => void this.tick(), this.tickIntervalMs)
    this.tickTimer.unref?.()
  }

  dispose(): void {
    this.disposed = true
    if (this.initialTimer) clearTimeout(this.initialTimer)
    if (this.tickTimer) clearInterval(this.tickTimer)
    this.initialTimer = undefined
    this.tickTimer = undefined
  }

  async checkNow(options: { force?: boolean } = {}): Promise<AutoUpdateStatus> {
    if (!this.enabled) return this.status()
    if (this.checkPromise) return this.checkPromise
    const refreshingAvailable = this.statusValue.phase === 'available'
    if (this.statusValue.phase !== 'idle' && !refreshingAvailable) return this.status()
    const now = this.now()
    if (!options.force && this.lastCheckAt > 0 && now - this.lastCheckAt < MANUAL_CHECK_GAP_MS) {
      return this.status()
    }
    this.checkPromise = this.runCheck(refreshingAvailable)
    try {
      return await this.checkPromise
    } finally {
      this.checkPromise = undefined
    }
  }

  /** Called only after the user explicitly confirms the update notification. */
  async confirmUpdate(): Promise<AutoUpdateStatus> {
    if (!this.enabled) return this.status()
    if (this.checkPromise) await this.checkPromise
    if (!this.availableFeed) return this.status()
    if (this.statusValue.phase !== 'available' && this.statusValue.phase !== 'error') return this.status()
    if (this.statusValue.phase === 'error' && this.statusValue.restartRequired) return this.status()

    // Confirmation is the last safe boundary before downloading. Always
    // re-read the feed so a candidate that became stale while the notice was
    // open is replaced by the latest published version instead of downloading
    // an intermediate release first.
    const refreshPromise = this.runCheck(true)
    this.checkPromise = refreshPromise
    try {
      await refreshPromise
    } finally {
      if (this.checkPromise === refreshPromise) this.checkPromise = undefined
    }
    const feed = this.availableFeed
    if (!feed) return this.status()
    if (this.lastCheckFailed) {
      this.setStatus({
        phase: 'error',
        version: feed.version,
        ...(feed.summary ? { summary: feed.summary } : {}),
        ...(feed.changes?.length ? { changes: feed.changes } : {}),
        error: '确认最新版本失败，请检查网络后重试。',
      })
      return this.status()
    }
    this.setStatus({
      phase: 'downloading',
      version: feed.version,
      ...(feed.summary ? { summary: feed.summary } : {}),
      ...(feed.changes?.length ? { changes: feed.changes } : {}),
    })
    try {
      const tgzPath = await this.downloadPackage(feed)
      if (WORKBENCH_VARIANT === 'oss') {
        // 开源版 stage 前额外校验：包内 name / version 必须与清单一致。
        // 不一致视为清单非法 → 无更新（idle），不进入 error，也不安装任何东西。
        const identity = await readPackageIdentityFromTgz(tgzPath)
        if (identity.name !== WORKBENCH_PACKAGE_NAME || identity.version !== feed.version) {
          this.availableFeed = undefined
          this.setStatus({ phase: 'idle' })
          this.log(`开源版更新包与清单不一致，已忽略：${identity.name ?? '缺少'}@${identity.version ?? '缺少'}`)
          return this.status()
        }
      }
      this.staged = await this.options.hotUpdates.stage({
        tgzPath,
        expectedSha256: feed.sha256,
        // 以正在运行的 Host 版本为基线：磁盘 node_modules 已被写成新版而内存
        // 仍在跑旧版时，同一版本的包仍然可以恢复，不算降级。
        runningVersion: this.options.currentVersion,
        now: this.now,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.setStatus({
        phase: 'error',
        version: feed.version,
        ...(feed.summary ? { summary: feed.summary } : {}),
        ...(feed.changes?.length ? { changes: feed.changes } : {}),
        error: message,
      })
      this.log(`下载或校验工作台更新失败：${message}`)
      return this.status()
    }

    // AlFlow's package version is compiled into the Host entry, and every
    // published package carries Host code. DSH HMR can reconcile a profile
    // without returning restartReason, but that only proves activation
    // completed; it does not prove old timers, sync streams and subscriptions
    // were stopped. Treat automatic package updates as restart-required so a
    // new package version can never run beside an old Host closure.
    this.setStatus({
      phase: 'restart-choice',
      version: feed.version,
      ...(feed.summary ? { summary: feed.summary } : {}),
      ...(feed.changes?.length ? { changes: feed.changes } : {}),
    })
    return this.status()
  }

  /** User choice after a restart-required update was downloaded. */
  async chooseRestart(mode: 'now' | 'when_idle'): Promise<AutoUpdateStatus> {
    if (mode === 'now' && (this.statusValue.phase === 'restarting' || (this.statusValue.phase === 'error' && this.statusValue.restartRequired))) {
      this.setStatus({
        phase: 'restarting',
        ...(this.statusValue.version ? { version: this.statusValue.version } : {}),
        ...(this.statusValue.summary ? { summary: this.statusValue.summary } : {}),
        ...(this.statusValue.changes?.length ? { changes: this.statusValue.changes } : {}),
        restartRequestId: randomUUID(),
      })
      return this.status()
    }
    if (!this.staged) return this.status()
    if (this.statusValue.phase !== 'restart-choice' && this.statusValue.phase !== 'waiting') return this.status()
    if (mode === 'now') {
      await this.maybeInstall(true)
      return this.status()
    }
    this.setStatus({
      phase: 'waiting',
      version: this.staged.version,
      ...(this.statusValue.summary ? { summary: this.statusValue.summary } : {}),
      ...(this.statusValue.changes?.length ? { changes: this.statusValue.changes } : {}),
      waitingReason: 'active_tasks',
      waitingSince: this.now(),
      waitingTimeoutAt: this.now() + this.waitTimeoutMs,
    })
    await this.maybeInstall(false)
    return this.status()
  }

  markRestartFailed(message?: string): AutoUpdateStatus {
    if (this.statusValue.phase !== 'restarting') return this.status()
    this.setStatus({
      phase: 'error',
      version: this.statusValue.version,
      ...(this.statusValue.summary ? { summary: this.statusValue.summary } : {}),
      ...(this.statusValue.changes?.length ? { changes: this.statusValue.changes } : {}),
      restartRequired: true,
      error: message || '自动重启没有开始，请完整退出 DSH 后重新打开。',
    })
    return this.status()
  }

  /** Let the user retry the DSH restart bridge after a transient failure. */
  retryRestart(): AutoUpdateStatus {
    if (this.statusValue.phase !== 'error' || !this.statusValue.restartRequired) return this.status()
    this.setStatus({
      phase: 'restarting',
      ...(this.statusValue.version ? { version: this.statusValue.version } : {}),
      ...(this.statusValue.summary ? { summary: this.statusValue.summary } : {}),
      ...(this.statusValue.changes?.length ? { changes: this.statusValue.changes } : {}),
      restartRequestId: randomUUID(),
    })
    return this.status()
  }

  private setStatus(patch: Omit<AutoUpdateStatus, 'currentVersion' | 'updatedAt'>): void {
    this.statusValue = normalizeAutoUpdateStatus({
      currentVersion: this.options.currentVersion,
      updatedAt: this.now(),
      ...patch,
    })
  }

  private async recoverInstalledState(): Promise<void> {
    let current: HotUpdateManifest | undefined
    try {
      current = await this.options.hotUpdates.current()
    } catch {
      return
    }
    if (!current) return
    const manifestWarnings = current.warnings?.length ? { warnings: [...current.warnings] } : {}
    if (
      current.version === this.options.currentVersion
      && (current.state === 'installed' || current.state === 'applied')
    ) {
      // Only report `updated` when the running host, on-disk package and profile
      // pin all agree. markApplied returns the unchanged manifest otherwise.
      if (current.state === 'installed') {
        const applied = await this.options.hotUpdates.markApplied(current.version, {
          now: this.now,
          runningVersion: this.options.currentVersion,
        }).catch(() => undefined)
        if (applied?.state === 'applied') {
          this.setStatus({ phase: 'updated', version: current.version, ...manifestWarnings })
          return
        }
      } else {
        const verified = await this.options.hotUpdates.verifyApplied(
          current.version,
          this.options.currentVersion,
        ).catch(() => false)
        if (verified) {
          if (this.now() - current.updatedAt < APPLIED_DISPLAY_WINDOW_MS) {
            this.setStatus({ phase: 'updated', version: current.version, ...manifestWarnings })
          }
          return
        }
      }
      this.setStatus({
        phase: 'error',
        version: current.version,
        ...manifestWarnings,
        error: '更新已写入，但磁盘版本或 profile 依赖与目标版本不一致，尚未生效。请重新执行一次工作台更新或整包重装。',
      })
      return
    }
    if (
      (compareVersions(current.version, this.options.currentVersion) ?? 0) > 0
      && (current.state === 'installed' || current.state === 'applied')
    ) {
      // #133：磁盘已装 X、宿主仍运行 Y。禁止再走下载/确认（phase=error 且
      // restartRequired，checkNow / confirmUpdate 都会原地返回），只提示完整重启。
      this.availableFeed = undefined
      this.staged = undefined
      this.setStatus({
        phase: 'error',
        version: current.version,
        restartRequired: true,
        ...manifestWarnings,
        error: `已安装 ${current.version}，但 DSH 仍在运行 ${this.options.currentVersion}，请完整退出并重新打开 DSH。`,
      })
    }
  }

  private async tick(): Promise<void> {
    if (this.disposed || !this.enabled) return
    const now = this.now()
    if (this.statusValue.phase === 'updated' && now - this.statusValue.updatedAt >= this.updatedDisplayMs) {
      this.setStatus({ phase: 'idle' })
      return
    }
    if (this.statusValue.phase === 'waiting') {
      await this.maybeInstall(false)
      return
    }
    const due = this.lastCheckAt === 0
      ? false
      : now - this.lastCheckAt >= (this.lastCheckFailed ? this.retryIntervalMs : this.checkIntervalMs)
    if ((this.statusValue.phase === 'idle' || this.statusValue.phase === 'available') && due) {
      await this.checkNow({ force: true })
    }
  }

  private async runCheck(refreshingAvailable: boolean): Promise<AutoUpdateStatus> {
    const now = this.now()
    if (this.statusValue.phase === 'updated' && now - this.statusValue.updatedAt < this.updatedDisplayMs) {
      return this.status()
    }
    const pendingFeed = refreshingAvailable ? this.availableFeed : undefined
    if (!refreshingAvailable) this.setStatus({ phase: 'checking' })
    let feed: WorkbenchUpdateFeed
    try {
      const response = await this.fetchWithTimeout(this.feedUrl)
      if (!response.ok) throw new Error(`更新清单请求失败：HTTP ${response.status}`)
      const payload: unknown = await response.json()
      if (WORKBENCH_VARIANT === 'oss') {
        const parsed = parseOssFeed(payload, this.feedUrl)
        if (!parsed.ok) {
          // 开源版：清单没有（或给出非法的）开源版产物 → 视为无更新。
          // 保持 idle、不下载、不报错，绝不回退到完整版产物；已发现的候选一并作废。
          this.lastCheckAt = this.now()
          this.lastCheckFailed = false
          this.availableFeed = undefined
          if (parsed.reason === 'invalid-manifest') this.log(`检查工作台更新失败：${parsed.message}`)
          this.setStatus({ phase: 'idle' })
          return this.status()
        }
        feed = parsed.feed
      } else {
        feed = parseFeed(payload, this.feedUrl)
      }
    } catch (error) {
      this.lastCheckAt = this.now()
      this.lastCheckFailed = true
      if (!pendingFeed) this.setStatus({ phase: 'idle' })
      this.log(`检查工作台更新失败：${error instanceof Error ? error.message : String(error)}`)
      return this.status()
    }
    this.lastCheckAt = this.now()
    this.lastCheckFailed = false
    const order = compareVersions(feed.version, this.options.currentVersion)
    if (order === undefined || order <= 0) {
      // A cached/rolled-back feed must not erase or downgrade an update that
      // this process has already discovered. The running version can only
      // advance after the user confirms the pending candidate.
      if (pendingFeed) return this.status()
      this.setStatus({ phase: 'idle' })
      return this.status()
    }
    if (pendingFeed) {
      const candidateOrder = compareVersions(feed.version, pendingFeed.version)
      if (candidateOrder === undefined || candidateOrder < 0) return this.status()
    }
    this.availableFeed = feed
    this.setStatus({
      phase: 'available',
      version: feed.version,
      ...(feed.summary ? { summary: feed.summary } : {}),
      ...(feed.changes?.length ? { changes: feed.changes } : {}),
    })
    return this.status()
  }

  private async downloadPackage(feed: WorkbenchUpdateFeed): Promise<string> {
    const response = await this.fetchWithTimeout(feed.tgzUrl)
    if (!response.ok) throw new Error(`更新包下载失败：HTTP ${response.status}`)
    const declared = Number(response.headers.get('content-length') ?? 0)
    if (Number.isFinite(declared) && declared > MAX_PACKAGE_BYTES) {
      throw new Error('更新包超过允许大小。')
    }
    const body = Buffer.from(await response.arrayBuffer())
    if (body.length === 0) throw new Error('更新包为空。')
    if (body.length > MAX_PACKAGE_BYTES) throw new Error('更新包超过允许大小。')
    const actual = sha256(body)
    if (actual !== feed.sha256) {
      throw new Error(`更新包 SHA-256 不匹配：期望 ${feed.sha256}，实际 ${actual}`)
    }
    const downloads = join(this.options.hotUpdates.updateRoot, 'downloads')
    await mkdir(downloads, { recursive: true, mode: 0o700 })
    const target = join(downloads, `${feed.version}-${feed.sha256.slice(0, 12)}.tgz`)
    const temporary = `${target}.${process.pid}.tmp`
    await writeFile(temporary, body, { mode: 0o600 })
    await renameWithRetry(temporary, target)
    return target
  }

  private async fetchWithTimeout(url: string): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS)
    try {
      return await this.fetchImpl(url, {
        redirect: 'follow',
        signal: controller.signal,
        headers: {
          accept: 'application/json, application/octet-stream',
          'user-agent': `dsh-workbench-alflow/${this.options.currentVersion}`,
        },
      })
    } finally {
      clearTimeout(timer)
    }
  }

  private async maybeInstall(forceNow = false): Promise<void> {
    if (this.installPromise) return this.installPromise
    const staged = this.staged
    if (!staged) return
    this.installPromise = (async () => {
      const details = {
        ...(this.statusValue.summary ? { summary: this.statusValue.summary } : {}),
        ...(this.statusValue.changes?.length ? { changes: this.statusValue.changes } : {}),
      }
      if (!forceNow) {
        let busy = true
        try {
          busy = await this.hasActiveWork()
        } catch {
          busy = true
        }
        if (busy) {
          const waitingSince = this.statusValue.phase === 'waiting' && this.statusValue.waitingSince !== undefined
            ? this.statusValue.waitingSince
            : this.now()
          const blockingTasks = await this.collectBlockingTasks()
          const waitedMs = Math.max(0, this.now() - waitingSince)
          if (waitedMs >= this.waitTimeoutMs) {
            // #133 B1：超时后不能只把仅 staged 的状态标成 restartRequired——客户端会显示
            // 「已安装 · 请完整退出并重开 DSH」并只给 retry-restart，而暂存包从未写盘，
            // 重启后仍是旧版本。这里按「立即重启」的语义先把暂存包安装到磁盘（写盘不会
            // 打断运行中的任务），成功后才置 restartRequired，保证一次重启即生效；
            // 安装失败则保留 staged，给出不带 restartRequired 的可重试 error。
            const installed = await this.installStaged(staged, details)
            if (!installed.ok) {
              this.setStatus({
                phase: 'error',
                version: staged.version,
                ...details,
                ...(blockingTasks.length > 0 ? { blockingTasks } : {}),
                error: installed.error,
              })
              this.log(`等待任务空闲超时后安装工作台更新失败：${installed.error}`)
              return
            }
            const minutes = Math.max(1, Math.round(this.waitTimeoutMs / 60_000))
            const taskText = blockingTasks.length > 0 ? blockingTasks.join('、') : '未知任务'
            this.setStatus({
              phase: 'error',
              version: staged.version,
              ...details,
              ...(installed.warnings?.length ? { warnings: installed.warnings } : {}),
              restartRequired: true,
              ...(blockingTasks.length > 0 ? { blockingTasks } : {}),
              error: `工作台更新 ${staged.version} 已安装到磁盘，但等待任务空闲超过 ${minutes} 分钟（运行中：${taskText}）。请完整退出并重新打开 DSH 使新版本生效；一次重启即可。`,
            })
            await this.notifyRestartTimeout(staged.version, waitedMs, blockingTasks)
            return
          }
          this.setStatus({
            phase: 'waiting',
            version: staged.version,
            ...details,
            waitingReason: 'active_tasks',
            waitingSince,
            waitingTimeoutAt: waitingSince + this.waitTimeoutMs,
            ...(blockingTasks.length > 0 ? { blockingTasks } : {}),
          })
          return
        }
      }
      const installed = await this.installStaged(staged, details)
      if (!installed.ok) {
        this.setStatus({
          phase: 'error',
          version: staged.version,
          ...details,
          error: installed.error,
        })
        return
      }
      // #133：profile 钉未同步等非致命警告必须出现在自动更新状态里，不能静默。
      const warnings = installed.warnings?.length ? { warnings: installed.warnings } : {}
      this.setStatus({ phase: 'restarting', version: staged.version, ...details, ...warnings, restartRequestId: randomUUID() })
    })().finally(() => {
      this.installPromise = undefined
    })
    return this.installPromise
  }

  /**
   * #133：把暂存包写盘（只改 node_modules / profile 钉，不重启、不打断运行中的任务）。
   * 失败时保留 `staged` 供用户重试；成功后清掉 `staged` 并返回非致命 warnings。
   */
  private async installStaged(
    staged: HotUpdateManifest,
    details: { summary?: string; changes?: string[] },
  ): Promise<{ ok: true; warnings?: string[] } | { ok: false; error: string }> {
    this.setStatus({ phase: 'installing', version: staged.version, ...details })
    const result = await this.options.hotUpdates.installForRestart(staged, { now: this.now })
    if (!result.ok) {
      return { ok: false, error: result.error || '安装更新失败。' }
    }
    this.staged = undefined
    void this.options.hotUpdates.cleanupStages(3).catch(() => undefined)
    return {
      ok: true,
      ...(result.warnings?.length ? { warnings: [...result.warnings] } : {}),
    }
  }

  /** #133：读取阻塞任务摘要；回调缺失 / 抛错时退化为空列表，不影响状态机。 */
  private async collectBlockingTasks(): Promise<string[]> {
    try {
      const tasks = await this.describeActiveWork()
      if (!Array.isArray(tasks)) return []
      return tasks
        .filter((task): task is string => typeof task === 'string')
        .map((task) => task.trim())
        .filter(Boolean)
        .slice(0, 10)
    } catch {
      return []
    }
  }

  /** #133：waiting 超时后写收件箱提醒。 */
  private async notifyRestartTimeout(version: string, waitedMs: number, blockingTasks: string[]): Promise<void> {
    try {
      await this.onRestartTimeout({ version, waitedMs, blockingTasks })
    } catch (error) {
      this.log(`写入工作台更新等待超时提醒失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
