/**
 * macOS 无原生重启桥时的 DSH 桌面重启计划。
 *
 * 只依赖当前插件 Host 自己所在的 Electron 可执行文件和应用父进程，不再猜测
 * 「DSH Desktop」之类会随应用改名 / 换 Bundle ID 失效的固定名称。
 */

export const MAC_RESTART_BOOTSTRAP_DELAY_MS = 1_200
export const MAC_RESTART_GRACE_MS = 4_000

export interface MacDesktopRestartPlan {
  executable: '/bin/sh'
  args: string[]
  appPath: string
  appName: string
  parentPid: number
}

export type MacDesktopRestartPlanResult =
  | { ok: true; plan: MacDesktopRestartPlan }
  | { ok: false; error: string }

/** 从 Electron 可执行文件路径（…/Foo.app/Contents/MacOS/Foo）反推应用包。 */
export function resolveMacAppFromExecPath(execPath: string): { appPath: string; appName: string } | undefined {
  const match = /^(.*\.app)\/Contents\/MacOS\//.exec(execPath)
  if (!match) return undefined
  const appPath = match[1]!
  const appName = appPath.slice(appPath.lastIndexOf('/') + 1).replace(/\.app$/, '')
  if (!appName) return undefined
  return { appPath, appName }
}

export function buildMacDesktopRestartArgs(plan: MacDesktopRestartPlan): string[] {
  const delaySeconds = (MAC_RESTART_BOOTSTRAP_DELAY_MS / 1000).toFixed(1)
  const graceTicks = Math.max(1, Math.ceil(MAC_RESTART_GRACE_MS / 100))
  // 参数只经位置参数传入 Shell，避免应用路径或进程号被当作 Shell 代码解释。
  const script = [
    'app_path=$1',
    'target_pid=$2',
    `sleep ${delaySeconds}`,
    'kill -TERM "$target_pid" 2>/dev/null || true',
    `ticks=0; while kill -0 "$target_pid" 2>/dev/null && [ "$ticks" -lt ${graceTicks} ]; do sleep 0.1; ticks=$((ticks + 1)); done`,
    'if kill -0 "$target_pid" 2>/dev/null; then kill -KILL "$target_pid" 2>/dev/null || true; sleep 1; fi',
    'sleep 1',
    'open "$app_path"',
  ].join('\n')
  return ['-c', script, 'alflow-restart-desktop', plan.appPath, String(plan.parentPid)]
}

export function planMacDesktopRestart(input: {
  platform?: NodeJS.Platform
  execPath?: string
  parentPid?: number
} = {}): MacDesktopRestartPlanResult {
  const platform = input.platform ?? process.platform
  if (platform !== 'darwin') {
    return { ok: false, error: `restartViaShell 仅实现了 macOS；当前 ${platform}。请手动退出并重新打开 DSH。` }
  }
  const execPath = input.execPath ?? process.execPath
  const located = resolveMacAppFromExecPath(execPath)
  if (!located) {
    return {
      ok: false,
      error: `无法从当前进程定位 DSH 桌面应用（${execPath}）。请手动退出并重新打开 DSH。`,
    }
  }
  const parentPid = input.parentPid ?? process.ppid
  if (!Number.isInteger(parentPid) || parentPid <= 1 || parentPid === process.pid) {
    return { ok: false, error: '无法定位 DSH 桌面主进程。请手动退出并重新打开 DSH。' }
  }
  const plan: MacDesktopRestartPlan = {
    executable: '/bin/sh',
    args: [],
    appPath: located.appPath,
    appName: located.appName,
    parentPid,
  }
  plan.args = buildMacDesktopRestartArgs(plan)
  return { ok: true, plan }
}
