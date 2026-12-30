import { useEffect, useState, type CSSProperties } from 'react'
import type { AutoUpdateStatus } from '../src/runtime/auto-update'
import { command, fetchRuntime } from './api'

export type AutoUpdateAction = 'details' | 'confirm' | 'restart-now' | 'restart-when-idle' | 'retry' | 'retry-restart'

export interface AutoUpdateNotice {
  text: string
  tone: 'info' | 'ok' | 'warn'
  active: boolean
  title?: string
  actions: AutoUpdateAction[]
}

function versionParts(value: string): number[] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value.trim())
  return match ? match.slice(1, 4).map(Number) : undefined
}

function targetVersionIsRunning(status: AutoUpdateStatus): boolean {
  if (!status.version) return false
  const current = versionParts(status.currentVersion)
  const target = versionParts(status.version)
  if (!current || !target) return status.currentVersion === status.version
  for (let index = 0; index < 3; index += 1) {
    if (current[index]! !== target[index]!) return current[index]! > target[index]!
  }
  return true
}

/** #133：waiting 截止时间以本地 HH:mm 显示；无效时间不显示。 */
function formatWaitDeadline(at: number | undefined): string | undefined {
  if (at === undefined || !Number.isFinite(at)) return undefined
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** #133：waiting 期阻塞任务摘要——主行最多 3 条 + 总数，完整列表放 hover / 详情。 */
export function blockingTasksSummary(tasks: string[] | undefined): string | undefined {
  const list = (tasks ?? []).map((task) => task.trim()).filter(Boolean)
  if (list.length === 0) return undefined
  const shown = list.slice(0, 3).join('、')
  return `等待 ${list.length} 个任务：${shown}${list.length > 3 ? ` 等` : ''}`
}

/** Only an older running host may request the native restart bridge. */
export function requiresNativeRestart(status: AutoUpdateStatus | undefined): status is AutoUpdateStatus {
  return status?.phase === 'restarting'
    && Boolean(status.version)
    && !targetVersionIsRunning(status)
}

/** Pure copy mapping for the single quiet status line under the AlFlow toolbar. */
export function autoUpdateNotice(status: AutoUpdateStatus | undefined): AutoUpdateNotice | undefined {
  if (!status || status.phase === 'idle' || status.phase === 'checking') return undefined
  const version = status.version ? ` ${status.version}` : ''
  const warnings = status.warnings ?? []
  const title = [status.summary, status.error, ...warnings].filter(Boolean).join('\n') || undefined
  if (status.phase === 'available') {
    return {
      text: `发现新版本${version}${status.summary ? ` · ${status.summary}` : ''}`,
      tone: 'info',
      active: false,
      title,
      actions: ['details', 'confirm'],
    }
  }
  if (status.phase === 'downloading') {
    return { text: `正在下载新版本${version}…`, tone: 'info', active: true, title, actions: [] }
  }
  if (status.phase === 'restart-choice') {
    return {
      text: `新版本${version} 已下载`,
      tone: 'info',
      active: false,
      title,
      actions: ['details', 'restart-now', 'restart-when-idle'],
    }
  }
  if (status.phase === 'waiting') {
    const blockingTasks = (status.blockingTasks ?? []).map((task) => task.trim()).filter(Boolean)
    const deadline = formatWaitDeadline(status.waitingTimeoutAt)
    const blocking = blockingTasksSummary(blockingTasks) ?? '当前任务结束后自动重启'
    const waitingParts = [
      status.summary,
      blockingTasks.length > 0 ? `运行中：${blockingTasks.join('、')}` : '',
      deadline ? `最长等待至 ${deadline}，超时后安装更新并提示重启` : '',
      ...warnings,
    ].filter(Boolean)
    return {
      text: `新版本${version} 已就绪 · ${blocking}${deadline ? ` · 截止 ${deadline}` : ''}`,
      tone: 'info',
      active: false,
      title: waitingParts.join('\n') || undefined,
      actions: ['details', 'restart-now'],
    }
  }
  if (status.phase === 'installing') {
    return { text: `正在准备重启${version}…`, tone: 'info', active: true, title, actions: [] }
  }
  if (status.phase === 'restarting') {
    if (targetVersionIsRunning(status)) {
      return {
        text: `已更新到 ${status.version || status.currentVersion}`,
        tone: 'ok',
        active: false,
        title,
        actions: [],
      }
    }
    return {
      text: `正在重启以应用新版本${version}…`,
      tone: 'info',
      active: true,
      title,
      actions: ['restart-now'],
    }
  }
  if (status.phase === 'updated') {
    return { text: `已更新到${version || ` ${status.currentVersion}`}`, tone: 'ok', active: false, title, actions: [] }
  }
  if (status.phase === 'error') {
    return {
      text: status.restartRequired
        ? `新版本${version} 已安装 · 请完整退出并重开 DSH`
        : `更新${version} 未完成 · 请重试`,
      tone: 'warn',
      active: false,
      title,
      actions: status.restartRequired ? ['details', 'retry-restart'] : ['details', 'retry'],
    }
  }
  return undefined
}

type DesktopBridge = {
  dshDesktop?: {
    restartHarness?: () => Promise<{ ok?: boolean; error?: string } | boolean | void>
  }
  desktopNext?: {
    command?: (input: { type: string }) => Promise<unknown>
  }
}

export const DSH_RESTART_TIMEOUT_MS = 210_000

type RuntimeReader = () => Promise<{ autoUpdate?: AutoUpdateStatus }>

type RestartBridgeResult =
  | { ok: true }
  | { ok: false; error: string; retryable?: boolean }

const directRestartKeys = new Set<string>()
const panelRestartOwner = `alflow-panel-${Date.now()}-${Math.random().toString(36).slice(2)}`

function restartKeyOf(status: AutoUpdateStatus): string | undefined {
  if (!status.version) return undefined
  return `${status.version}:${status.restartRequestId || '0'}`
}

function claimRestartLease(key: string, claimOwner: string, now: number): boolean {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return true
  const storageKey = `alflow.restart.claim.${key}`
  try {
    const previous = JSON.parse(window.localStorage.getItem(storageKey) || 'null') as {
      owner?: string
      expiresAt?: number
    } | null
    if (previous?.owner && Number(previous.expiresAt) > now) return false
    window.localStorage.setItem(storageKey, JSON.stringify({
      owner: claimOwner,
      expiresAt: now + DSH_RESTART_TIMEOUT_MS + 30_000,
    }))
    return true
  } catch {
    return true
  }
}

function releaseRestartLease(key: string, claimOwner: string): void {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return
  const storageKey = `alflow.restart.claim.${key}`
  try {
    const previous = JSON.parse(window.localStorage.getItem(storageKey) || 'null') as { owner?: string } | null
    if (!previous?.owner || previous.owner === claimOwner) window.localStorage.removeItem(storageKey)
  } catch {
    // 本地存储不可用时没有可释放的租约。
  }
}

interface RunningVersionVerifyOptions {
  readRuntime: RuntimeReader
  wait: (ms: number) => Promise<void>
  now: () => number
  verifyDelayMs: number
  verifyPollMs: number
  verifyTimeoutMs: number
  isCancelled?: () => boolean
}

/**
 * #138 后续：shell 兜底先返回「已安排重启」，随后才退出应用、再重新拉起。
 * 固定 1.5s 单次回读既可能撞上退出窗口，也可能在慢启动时误报失败；改为在总预算内
 * 轮询运行版本，只有真正超时仍是旧版才交给用户手动处理。
 */
async function waitForRunningVersion(
  status: AutoUpdateStatus,
  options: RunningVersionVerifyOptions,
): Promise<{ switched: boolean; lastVersion?: string; cancelled: boolean }> {
  const deadline = options.now() + options.verifyTimeoutMs
  let lastVersion: string | undefined = status.currentVersion
  await options.wait(options.verifyDelayMs)
  while (!(options.isCancelled?.() ?? false)) {
    let version: string | undefined
    try {
      version = (await options.readRuntime()).autoUpdate?.currentVersion
    } catch {
      // 重启期间 Host / 本地端口会短暂不可达，属于预期状态。
    }
    if (version !== undefined) {
      lastVersion = version
      if (version === status.version) return { switched: true, lastVersion, cancelled: false }
    }
    const remaining = deadline - options.now()
    if (remaining <= 0) break
    await options.wait(Math.min(options.verifyPollMs, remaining))
  }
  return { switched: false, lastVersion, cancelled: options.isCancelled?.() ?? false }
}

export function launchNativeRestart(
  status: AutoUpdateStatus,
  deps: {
    restart?: () => Promise<RestartBridgeResult>
    reportRestartFailed?: (message: string) => Promise<unknown>
    readRuntime?: RuntimeReader
    wait?: (ms: number) => Promise<void>
    now?: () => number
    verifyDelayMs?: number
    verifyPollMs?: number
    verifyTimeoutMs?: number
  } = {},
): boolean {
  if (!requiresNativeRestart(status)) return false
  const key = restartKeyOf(status)
  if (!key || directRestartKeys.has(key)) return false
  if (!claimRestartLease(key, panelRestartOwner, (deps.now ?? Date.now)())) return false
  directRestartKeys.add(key)
  const restart = deps.restart ?? (() => restartDshHarness())
  const reportRestartFailed = deps.reportRestartFailed
    ?? ((message: string) => command({ op: 'workbench.restartFailed', input: { message } }))
  const release = () => {
    directRestartKeys.delete(key)
    releaseRestartLease(key, panelRestartOwner)
  }
  void restart().then(async (result) => {
    if (!result.ok) {
      release()
      await reportRestartFailed(result.error)
      return
    }
    const verified = await waitForRunningVersion(status, {
      readRuntime: deps.readRuntime ?? (() => fetchRuntime()),
      wait: deps.wait ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
      now: deps.now ?? Date.now,
      verifyDelayMs: deps.verifyDelayMs ?? 1_500,
      verifyPollMs: deps.verifyPollMs ?? 1_500,
      verifyTimeoutMs: deps.verifyTimeoutMs ?? DSH_RESTART_TIMEOUT_MS,
    })
    if (verified.switched || verified.cancelled) return
    release()
    await reportRestartFailed(
      `DSH 报告已重启，但运行版本仍为 ${verified.lastVersion || '旧版本'}。请完整退出并重开 DSH。`,
    )
  }).catch(() => {
    release()
  })
  return true
}

/**
 * Call DSH's own desktop bridge; absence of the bridge is a soft inline failure.
 * DSH Desktop exposes restartHarness directly. DSH NEXT exposes its official
 * quit-and-relaunch flow through desktopNext.command({type:'restart-app'}).
 * `reload` is only a UI/plugin hot reload and does not replace the Host process.
 *
 * 两条桥都没有时按情况给出可执行的指引（均返回 retryable:false；状态栏的「重试自动重启」按钮仍由
 * restartRequired 决定是否显示，本函数不控制它）：
 * - 有 window.dshDesktop 但没有 restartHarness：DeepSeek Harness 0.3.0-rc.4 / 0.4.0-rc.1 这类
 *   版本的 preload 只暴露 fileActions/browser/…/updates，整个 asar 都没有重启桥，只能 ⌘Q 完整退出重开；
 * - 连 dshDesktop 都没有（非 Desktop 壳）：提示完整退出后重新打开。
 */
export async function restartDshHarness(target?: DesktopBridge): Promise<RestartBridgeResult> {
  return restartDshHarnessWithTimeout(target, DSH_RESTART_TIMEOUT_MS)
}

export async function restartDshHarnessWithTimeout(
  target: DesktopBridge | undefined,
  timeoutMs: number,
): Promise<RestartBridgeResult> {
  const host = target ?? (typeof window === 'undefined' ? undefined : window as unknown as DesktopBridge)
  const bridge = host?.dshDesktop
  const restart = bridge?.restartHarness
  const timeout = Symbol('restart-timeout')
  const withTimeout = async (operation: Promise<unknown>): Promise<unknown | typeof timeout> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        operation,
        new Promise<typeof timeout>((resolve) => {
          timer = setTimeout(() => resolve(timeout), timeoutMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  try {
    if (typeof restart === 'function') {
      const result = await withTimeout(Promise.resolve(bridge!.restartHarness!()))
      if (result === timeout) {
        return {
          ok: false,
          retryable: false,
          error: `DSH 重启桥在 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒内没有响应。`,
        }
      }
      if (result === false || (result && typeof result === 'object' && 'ok' in result && result.ok === false)) {
        const error = result && typeof result === 'object' && 'error' in result && typeof result.error === 'string'
          ? result.error
          : undefined
        return { ok: false, error: error || 'DSH 没有开始自动重启。' }
      }
      return { ok: true }
    }
    if (typeof host?.desktopNext?.command === 'function') {
      const result = await withTimeout(Promise.resolve(host.desktopNext.command({ type: 'restart-app' })))
      if (result === timeout) {
        return {
          ok: false,
          retryable: false,
          error: `DSH NEXT 官方退出重启在 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒内没有完成。`,
        }
      }
      if (result === false || (result && typeof result === 'object' && 'ok' in result && result.ok === false)) {
        const error = result && typeof result === 'object' && 'error' in result && typeof result.error === 'string'
          ? result.error
          : undefined
        return { ok: false, error: error || 'DSH NEXT 没有开始退出重启。' }
      }
      return { ok: true }
    }
    // #138：DSH Desktop 当前版本没有 restartHarness 桥——改由 Host 用系统命令退出并重新拉起（macOS）。
    const viaShell = await withTimeout(command({ op: 'workbench.restartViaShell', input: {} }))
    if (viaShell === timeout) {
      return { ok: false, retryable: false, error: `Host 重启命令在 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒内没有响应。` }
    }
    // command() 返回 { ok, result, error? } 包装：看包装层 ok 与 result.ok，两层任一失败都算失败。
    const wrapped = viaShell as { ok?: boolean; result?: { ok?: boolean; error?: string }; error?: { message?: string } } | undefined
    const shellResult = wrapped?.result
    if (wrapped?.ok && shellResult?.ok) return { ok: true }
    const shellError = shellResult && typeof shellResult.error === 'string'
      ? shellResult.error
      : wrapped?.error?.message
    if (shellError) return { ok: false, retryable: false, error: shellError }
    return { ok: false, retryable: false, error: '当前 DSH 不支持自动重启，请完整退出后重新打开。' }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export interface UpdateWatcherDeps {
  readRuntime?: RuntimeReader
  restart?: () => Promise<RestartBridgeResult>
  reportRestartFailed?: (message: string) => Promise<unknown>
  checkUpdate?: () => Promise<unknown>
  intervalMs?: number
  verifyDelayMs?: number
  /** 重启命令返回成功后，等待运行版本真正切换的最长时间；期间 Host 暂时不可达不算失败。 */
  verifyTimeoutMs?: number
  verifyPollMs?: number
  wait?: (ms: number) => Promise<void>
  now?: () => number
  claimRestart?: (version: string, owner: string, now: number) => boolean
  releaseRestart?: (version: string, owner: string) => void
  ownerId?: string
}

/**
 * Client-level watcher, registered independent of whether the AlFlow right
 * panel is mounted. It triggers the DSH restart bridge as soon as the host
 * reports `restarting`, so an accepted update can finish while the user is in chat.
 */
export function startUpdateWatcher(deps: UpdateWatcherDeps = {}): () => void {
  if (!deps.readRuntime && (typeof window === 'undefined' || typeof document === 'undefined')) {
    return () => undefined
  }
  const readRuntime = deps.readRuntime ?? (() => fetchRuntime())
  const restart = deps.restart ?? (() => restartDshHarness())
  const reportRestartFailed = deps.reportRestartFailed ?? ((message: string) =>
    command({ op: 'workbench.restartFailed', input: { message } }))
  const checkUpdate = deps.checkUpdate ?? (() => command({ op: 'workbench.checkUpdate', input: {} }))
  const intervalMs = deps.intervalMs ?? 5_000
  const verifyDelayMs = deps.verifyDelayMs ?? 1_500
  const verifyTimeoutMs = deps.verifyTimeoutMs ?? DSH_RESTART_TIMEOUT_MS
  const verifyPollMs = deps.verifyPollMs ?? 1_500
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const now = deps.now ?? Date.now
  const owner = deps.ownerId ?? `alflow-client-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const claimRestart = deps.claimRestart ?? claimRestartLease
  const releaseRestart = deps.releaseRestart ?? releaseRestartLease
  let disposed = false
  let running = false
  let attemptedVersion: string | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  const claimedKeys = new Set<string>()

  const releaseClaims = () => {
    for (const key of claimedKeys) {
      directRestartKeys.delete(key)
      releaseRestart(key, owner)
    }
    claimedKeys.clear()
  }

  const readCurrentVersion = async (): Promise<string | undefined> => {
    try {
      return (await readRuntime()).autoUpdate?.currentVersion
    } catch {
      // 重启期间 Host / 本地端口会短暂不可达，属于预期状态。
      return undefined
    }
  }

  const tick = async () => {
    if (disposed || running) return
    running = true
    try {
      const runtime = await readRuntime()
      const status = runtime.autoUpdate
      const checkedAt = now()
      if (requiresNativeRestart(status)) {
        const restartKey = restartKeyOf(status)!
        if (
          !directRestartKeys.has(restartKey)
          && attemptedVersion !== restartKey
          && claimRestart(restartKey, owner, checkedAt)
        ) {
          attemptedVersion = restartKey
          directRestartKeys.add(restartKey)
          claimedKeys.add(restartKey)
          const result = await restart()
          if (!result.ok) {
            await wait(verifyDelayMs)
            const settledVersion = await readCurrentVersion()
            directRestartKeys.delete(restartKey)
            claimedKeys.delete(restartKey)
            releaseRestart(restartKey, owner)
            if (settledVersion !== status.version) {
              await reportRestartFailed(result.error).catch(() => undefined)
            }
          } else {
            const verified = await waitForRunningVersion(status, {
              readRuntime,
              wait,
              now,
              verifyDelayMs,
              verifyPollMs,
              verifyTimeoutMs,
              isCancelled: () => disposed,
            })
            if (!verified.switched && !verified.cancelled) {
              directRestartKeys.delete(restartKey)
              claimedKeys.delete(restartKey)
              releaseRestart(restartKey, owner)
              await reportRestartFailed(
                `DSH 报告已重启，但运行版本仍为 ${verified.lastVersion || '旧版本'}。请完整退出并重开 DSH。`,
              ).catch(() => undefined)
            }
          }
        }
      } else {
        attemptedVersion = undefined
        releaseClaims()
      }
    } catch {
      // 更新轮询失败不能影响会话与面板本身。
    } finally {
      running = false
    }
  }

  // 已安装待重启时必须立刻处理，不能被一次可能很慢的更新源请求延迟。
  void tick()
  void checkUpdate().catch(() => undefined).finally(() => void tick())
  timer = setInterval(() => void tick(), intervalMs)
  return () => {
    disposed = true
    releaseClaims()
    if (timer) clearInterval(timer)
    timer = undefined
  }
}

const actionBtn: CSSProperties = {
  padding: '1px 7px',
  fontSize: 11,
  lineHeight: '18px',
  borderRadius: 6,
  border: '1px solid var(--af-border-soft)',
  background: 'transparent',
  color: 'var(--af-accent)',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}

function actionLabel(action: AutoUpdateAction, detailsOpen: boolean, busy: boolean): string {
  if (busy) return '处理中…'
  if (action === 'details') return detailsOpen ? '收起详情' : '了解详情'
  if (action === 'confirm' || action === 'retry') return action === 'confirm' ? '确认更新' : '重试'
  if (action === 'restart-now') return '立即重启'
  if (action === 'retry-restart') return '重试自动重启'
  return '任务结束后重启'
}

export function UpdateStatusBar(props: {
  status?: AutoUpdateStatus
  onRefresh?: () => void
}) {
  const notice = autoUpdateNotice(props.status)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [busyAction, setBusyAction] = useState<AutoUpdateAction | ''>('')
  useEffect(() => {
    setDetailsOpen(false)
  }, [props.status?.version])
  useEffect(() => {
    if (!notice?.active || !props.onRefresh) return
    const timer = setInterval(props.onRefresh, 1_000)
    return () => clearInterval(timer)
  }, [notice?.active, props.onRefresh])
  // 与 1.33.0 已验证路径一致：面板本身看到 restarting 就立即触发一次；
  // 全局 watcher 仍在面板未挂载时兜底，directRestartKeys 保证两边只调用一次。
  useEffect(() => {
    if (requiresNativeRestart(props.status)) launchNativeRestart(props.status)
  }, [
    props.status?.phase,
    props.status?.version,
    props.status?.currentVersion,
    props.status?.restartRequestId,
  ])
  if (!notice) return null

  const execute = async (action: AutoUpdateAction, op: string, input: Record<string, unknown>) => {
    if (busyAction) return
    setBusyAction(action)
    try {
      await command({ op, input })
    } finally {
      setBusyAction('')
      props.onRefresh?.()
    }
  }
  const requestNativeRestart = async () => {
    if (busyAction) return
    setBusyAction('restart-now')
    let status: AutoUpdateStatus | undefined
    try {
      const response = await command<AutoUpdateStatus>({
        op: 'workbench.chooseRestart',
        input: { mode: 'now' },
      })
      if (response.ok) status = response.result
    } finally {
      setBusyAction('')
      props.onRefresh?.()
    }
    if (status?.phase !== 'restarting') return
    launchNativeRestart(status)
  }
  const onAction = (action: AutoUpdateAction) => {
    if (action === 'details') {
      setDetailsOpen((value) => !value)
      return
    }
    if (action === 'confirm' || action === 'retry') {
      void execute(action, 'workbench.confirmUpdate', {})
      return
    }
    if (action === 'restart-now') {
      void requestNativeRestart()
      return
    }
    if (action === 'retry-restart') {
      void execute(action, 'workbench.retryRestart', {})
      return
    }
    void execute(action, 'workbench.chooseRestart', { mode: 'when_idle' })
  }

  const color = notice.tone === 'warn'
    ? 'var(--af-warn)'
    : notice.tone === 'ok'
      ? 'var(--af-ok)'
      : 'var(--af-text-2)'
  const dot = notice.tone === 'warn'
    ? 'var(--af-warn)'
    : notice.tone === 'ok'
      ? 'var(--af-ok)'
      : 'var(--af-accent)'
  const summary = props.status?.summary
  const changes = props.status?.changes ?? []
  const blockingTasks = props.status?.blockingTasks ?? []
  const warnings = props.status?.warnings ?? []
  return (
    <div
      data-auto-update-root={props.status?.phase}
      style={{
        flexShrink: 0,
        marginTop: -6,
        borderBottom: '1px solid var(--af-border-soft)',
      }}
    >
      <style>{`@keyframes af-update-pulse{0%,100%{opacity:1}50%{opacity:.35}}.af-update-dot{width:6px;height:6px;border-radius:3px;flex:0 0 auto;animation:af-update-pulse 1.5s ease-in-out infinite}@media(prefers-reduced-motion:reduce){.af-update-dot{animation:none}}`}</style>
      <div
        role="status"
        aria-live="polite"
        title={notice.title}
        data-auto-update={props.status?.phase}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 7,
          minHeight: 24,
          padding: '2px 2px 4px',
          color,
          fontSize: 12,
          lineHeight: '18px',
          flexWrap: 'wrap',
          rowGap: 3,
        }}
      >
        <span
          aria-hidden="true"
          className={notice.active ? 'af-update-dot' : undefined}
          style={{ width: 6, height: 6, borderRadius: 3, background: dot, flexShrink: 0 }}
        />
        <span style={{ minWidth: 0, flex: '0 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {notice.text}
        </span>
        {notice.actions.length > 0 && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
            {notice.actions.map((action) => (
              <button
                key={action}
                type="button"
                style={actionBtn}
                disabled={busyAction !== ''}
                title={
                  action === 'restart-now'
                    ? '立即重启 DSH 并应用更新；运行中的任务会被中断'
                    : action === 'restart-when-idle'
                      ? '等当前运行中的任务结束后自动重启'
                      : undefined
                }
                onClick={() => onAction(action)}
              >
                {actionLabel(action, detailsOpen, busyAction === action)}
              </button>
            ))}
          </span>
        )}
      </div>
      {warnings.length > 0 && (
        <div
          data-auto-update-warnings=""
          title={warnings.join('\n')}
          style={{
            padding: '0 2px 4px 15px',
            color: 'var(--af-text-2)',
            fontSize: 11,
            lineHeight: 1.55,
            overflowWrap: 'anywhere',
          }}
        >
          {warnings.map((warning, index) => (
            <div key={index} style={{ color: 'var(--af-warn)' }}>{warning}</div>
          ))}
        </div>
      )}
      {detailsOpen && (
        <div style={{ padding: '0 2px 8px 15px', color: 'var(--af-text-2)', fontSize: 12, lineHeight: 1.6 }}>
          <div style={{ fontWeight: 650, color: 'var(--af-text)', marginBottom: 3 }}>
            {props.status?.version ? `更新到 ${props.status.version}` : '更新内容'}
          </div>
          {summary && <div style={{ marginBottom: changes.length ? 4 : 0 }}>{summary}</div>}
          {props.status?.error && (
            <div style={{ marginBottom: changes.length ? 4 : 0, color: 'var(--af-warn)' }}>
              {props.status.error}
            </div>
          )}
          {blockingTasks.length > 0 && (
            <div style={{ marginBottom: changes.length ? 4 : 0 }}>
              <div>正在运行，等待其结束：</div>
              <ul style={{ margin: 0, paddingLeft: 18 }}>
                {blockingTasks.map((task, index) => <li key={index}>{task}</li>)}
              </ul>
            </div>
          )}
          {changes.length > 0 ? (
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {changes.map((item, index) => <li key={index}>{item}</li>)}
            </ul>
          ) : !summary ? (
            <div>本次更新包含问题修复和体验改进。</div>
          ) : null}
        </div>
      )}
    </div>
  )
}
