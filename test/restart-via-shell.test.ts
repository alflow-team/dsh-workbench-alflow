import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { planMacDesktopRestart, resolveMacAppFromExecPath } from '../src/runtime/restart-via-shell'

describe('restartViaShell：按当前 DSH 应用定位重启目标', () => {
  it('从 DeepSeek Harness 的 Electron 可执行文件反推应用包与实际进程 PID', () => {
    const execPath = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
    expect(resolveMacAppFromExecPath(execPath)).toEqual({
      appPath: '/Applications/DeepSeek Harness.app',
      appName: 'DeepSeek Harness',
    })
    const planned = planMacDesktopRestart({ platform: 'darwin', execPath, parentPid: 29838 })
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    expect(planned.plan.executable).toBe('/bin/sh')
    expect(planned.plan.appPath).toBe('/Applications/DeepSeek Harness.app')
    expect(planned.plan.appName).toBe('DeepSeek Harness')
    expect(planned.plan.parentPid).toBe(29838)
    expect(planned.plan.args.slice(0, 3)).toEqual(['-c', expect.any(String), 'alflow-restart-desktop'])
    expect(planned.plan.args.slice(-2)).toEqual(['/Applications/DeepSeek Harness.app', '29838'])
    const script = planned.plan.args[1]!
    expect(script).toContain('kill -TERM "$target_pid"')
    expect(script).toContain('kill -KILL "$target_pid"')
    expect(script).toContain('open "$app_path"')
    // 不再依赖会随应用改名 / 换 Bundle ID 失效的固定身份。
    expect(script).not.toContain('DSH Desktop')
    expect(script).not.toContain('io.dsh.desktop')
    if (process.platform !== 'win32') {
      expect(spawnSync('/bin/sh', ['-n', '-c', script]).status).toBe(0)
    }
  })

  it('旧应用名同样由当前进程路径决定，不写死任何候选名称', () => {
    const execPath = '/Applications/DSH Desktop.app/Contents/MacOS/DSH Desktop'
    const planned = planMacDesktopRestart({ platform: 'darwin', execPath, parentPid: 4321 })
    expect(planned).toMatchObject({
      ok: true,
      plan: { appPath: '/Applications/DSH Desktop.app', appName: 'DSH Desktop', parentPid: 4321 },
    })
  })

  it('无法可靠定位应用或主进程时明确失败，不调度危险命令', () => {
    expect(planMacDesktopRestart({ platform: 'win32', execPath: 'C:/DSH.exe', parentPid: 10 })).toEqual({
      ok: false,
      error: 'restartViaShell 仅实现了 macOS；当前 win32。请手动退出并重新打开 DSH。',
    })
    expect(planMacDesktopRestart({ platform: 'darwin', execPath: '/usr/local/bin/node', parentPid: 10 })).toMatchObject({
      ok: false,
      error: expect.stringContaining('无法从当前进程定位 DSH 桌面应用'),
    })
    expect(planMacDesktopRestart({
      platform: 'darwin',
      execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
      parentPid: 1,
    })).toEqual({ ok: false, error: '无法定位 DSH 桌面主进程。请手动退出并重新打开 DSH。' })
  })
})
