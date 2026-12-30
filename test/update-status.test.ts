import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AutoUpdateStatus } from '../src/runtime/auto-update'

// #138：无 restartHarness 桥时客户端回退到 Host 的 workbench.restartViaShell；这里 mock 掉命令通道。
const commandMock = vi.fn()
vi.mock('../client/api', () => ({
  command: (...args: unknown[]) => commandMock(...args),
  fetchRuntime: vi.fn(),
}))
afterEach(() => { commandMock.mockReset() })
import {
  UpdateStatusBar,
  DSH_RESTART_TIMEOUT_MS,
  autoUpdateNotice,
  blockingTasksSummary,
  launchNativeRestart,
  requiresNativeRestart,
  restartDshHarness,
  restartDshHarnessWithTimeout,
  startUpdateWatcher,
} from '../client/update-status'

const status = (patch: Partial<AutoUpdateStatus>): AutoUpdateStatus => ({
  phase: 'idle',
  currentVersion: '1.33.0',
  updatedAt: 1,
  ...patch,
})

describe('AlFlow 顶部更新提示', () => {
  it('发现更新先提醒并展示确认入口；下载、重启选择、热更新完成分别有独立状态', () => {
    expect(autoUpdateNotice(status({ phase: 'idle' }))).toBeUndefined()
    expect(autoUpdateNotice(status({ phase: 'checking' }))).toBeUndefined()
    expect(autoUpdateNotice(status({
      phase: 'available',
      version: '1.33.1',
      summary: '顶部轻量更新提醒',
      changes: ['修复 A', '优化 B'],
    }))).toMatchObject({
      text: '发现新版本 1.33.1 · 顶部轻量更新提醒',
      tone: 'info',
      active: false,
      actions: ['details', 'confirm'],
    })
    expect(autoUpdateNotice(status({ phase: 'downloading', version: '1.33.1' }))).toMatchObject({
      text: '正在下载新版本 1.33.1…',
      tone: 'info',
      active: true,
      actions: [],
    })
    expect(autoUpdateNotice(status({ phase: 'restart-choice', version: '1.33.1' }))).toMatchObject({
      text: '新版本 1.33.1 已下载',
      actions: ['details', 'restart-now', 'restart-when-idle'],
    })
    expect(autoUpdateNotice(status({ phase: 'waiting', version: '1.33.1', waitingReason: 'active_tasks' }))).toMatchObject({
      text: '新版本 1.33.1 已就绪 · 当前任务结束后自动重启',
      active: false,
      actions: ['details', 'restart-now'],
    })
    expect(autoUpdateNotice(status({ phase: 'installing', version: '1.33.1' }))?.text).toContain('正在准备重启 1.33.1')
    expect(autoUpdateNotice(status({ phase: 'restarting', version: '1.33.1' }))).toMatchObject({
      text: '正在重启以应用新版本 1.33.1…',
      actions: ['restart-now'],
    })
    expect(autoUpdateNotice(status({
      phase: 'restarting',
      version: '1.33.1',
      currentVersion: '1.33.1',
    }))).toMatchObject({
      text: '已更新到 1.33.1',
      tone: 'ok',
      active: false,
      actions: [],
    })
    expect(autoUpdateNotice(status({ phase: 'updated', version: '1.33.1' }))).toMatchObject({
      text: '已更新到 1.33.1',
      tone: 'ok',
    })
    expect(autoUpdateNotice(status({ phase: 'error', version: '1.33.1', restartRequired: true }))?.text)
      .toBe('新版本 1.33.1 已安装 · 请完整退出并重开 DSH')
    expect(autoUpdateNotice(status({ phase: 'error', version: '1.33.1', restartRequired: true }))?.actions)
      .toEqual(['details', 'retry-restart'])
    expect(autoUpdateNotice(status({ phase: 'error', version: '1.33.1' }))).toMatchObject({
      text: '更新 1.33.1 未完成 · 请重试',
      actions: ['details', 'retry'],
    })
  })

  it('#133 waiting 主行显示阻塞任务摘要（最多 3 条 + 数量）与截止时间，完整列表与 warnings 进 hover', () => {
    const deadline = new Date(2026, 11, 29, 16, 45, 0, 0).getTime()
    const blocking = [
      '#133 发版事故修复 · dev-backend',
      '#134 另一张票 · tester',
      '#135 第三张票 · developer',
      '#136 第四张票 · tester',
    ]
    const waiting = status({
      phase: 'waiting',
      version: '1.33.1',
      waitingReason: 'active_tasks',
      waitingSince: deadline - 30 * 60_000,
      waitingTimeoutAt: deadline,
      blockingTasks: blocking,
      warnings: ['profile 依赖钉未同步'],
    })
    const notice = autoUpdateNotice(waiting)!
    expect(notice.text).toBe(
      '新版本 1.33.1 已就绪 · 等待 4 个任务：#133 发版事故修复 · dev-backend、#134 另一张票 · tester、#135 第三张票 · developer 等 · 截止 16:45',
    )
    expect(notice.text).not.toContain('#136 第四张票')
    expect(notice.title).toContain('运行中：#133 发版事故修复 · dev-backend、#134 另一张票 · tester、#135 第三张票 · developer、#136 第四张票 · tester')
    expect(notice.title).toContain('最长等待至 16:45')
    expect(notice.title).toContain('profile 依赖钉未同步')
    expect(notice.actions).toEqual(['details', 'restart-now'])

    const html = renderToStaticMarkup(React.createElement(UpdateStatusBar, { status: waiting }))
    expect(html).toContain('等待 4 个任务')
    expect(html).toContain('截止 16:45')
    expect(html).toContain('data-auto-update-warnings')
    expect(html).toContain('profile 依赖钉未同步')

    // 没有可列出的阻塞任务（或超时缺省）时保持原有文案，只补截止时间。
    const bare = status({
      phase: 'waiting',
      version: '1.33.1',
      waitingReason: 'active_tasks',
      waitingTimeoutAt: deadline,
    })
    expect(autoUpdateNotice(bare)?.text).toBe('新版本 1.33.1 已就绪 · 当前任务结束后自动重启 · 截止 16:45')

    expect(blockingTasksSummary(['a', 'b', 'c', 'd'])).toBe('等待 4 个任务：a、b、c 等')
    expect(blockingTasksSummary([' a ', '', 'b'])).toBe('等待 2 个任务：a、b')
    expect(blockingTasksSummary([])).toBeUndefined()
  })

  it('#133 安装 warnings 在 restarting / updated 等状态以次要文案展示，不只在 error 里', () => {
    const warning = 'DSH profile 上下文未注入（profileContext.dir 缺失）：已写入工作台文件，但 profile 依赖钉、pnpm-lock 与 imports tgz 没有同步。'
    const restarting = renderToStaticMarkup(React.createElement(UpdateStatusBar, {
      status: status({ phase: 'restarting', version: '1.33.1', warnings: [warning] }),
    }))
    expect(restarting).toContain('data-auto-update-warnings')
    expect(restarting).toContain(warning)
    const updated = renderToStaticMarkup(React.createElement(UpdateStatusBar, {
      status: status({ phase: 'updated', version: '1.33.1', warnings: [warning] }),
    }))
    expect(updated).toContain('data-auto-update-warnings')
    expect(updated).toContain(warning)
    expect(autoUpdateNotice(status({ phase: 'updated', version: '1.33.1', warnings: [warning] }))?.title).toContain(warning)
    expect(renderToStaticMarkup(React.createElement(UpdateStatusBar, {
      status: status({ phase: 'restarting', version: '1.33.1' }),
    }))).not.toContain('data-auto-update-warnings')
  })

  it('渲染为顶部轻量状态行和操作按钮，不出现对话框', () => {
    const html = renderToStaticMarkup(React.createElement(UpdateStatusBar, {
      status: status({
        phase: 'available',
        version: '1.33.1',
        summary: '顶部轻量更新提醒',
        changes: ['修复 A'],
      }),
    }))
    expect(html).toContain('role="status"')
    expect(html).toContain('data-auto-update="available"')
    expect(html).toContain('发现新版本 1.33.1')
    expect(html).toContain('了解详情')
    expect(html).toContain('确认更新')
    expect(html).not.toContain('role="dialog"')
    expect(html).not.toContain('flex:1 1 180px')
    expect(html).toContain('flex:0 1 auto')
    expect(html).toContain('display:inline-flex')

    const choice = renderToStaticMarkup(React.createElement(UpdateStatusBar, {
      status: status({ phase: 'restart-choice', version: '1.33.1' }),
    }))
    expect(choice).toContain('立即重启')
    expect(choice).toContain('任务结束后重启')

    const restarting = renderToStaticMarkup(React.createElement(UpdateStatusBar, {
      status: status({ phase: 'restarting', version: '1.33.1' }),
    }))
    expect(restarting).toContain('正在重启以应用新版本 1.33.1')
    expect(restarting).toContain('立即重启')

    const alreadyRunning = renderToStaticMarkup(React.createElement(UpdateStatusBar, {
      status: status({
        phase: 'restarting',
        version: '1.33.0',
        currentVersion: '1.33.0',
        restartRequestId: 'legacy-request',
      }),
    }))
    expect(alreadyRunning).toContain('已更新到 1.33.0')
    expect(alreadyRunning).not.toContain('正在恢复界面')
    expect(alreadyRunning).not.toContain('立即重启')
  })

  it('通过 DSH 桌面的 restartHarness 桥接重启，桥接缺失或失败时返回轻量错误', async () => {
    await expect(restartDshHarness({ dshDesktop: { restartHarness: async () => ({ ok: true }) } }))
      .resolves.toEqual({ ok: true })
    let commandType: string | undefined
    await expect(restartDshHarness({
      desktopNext: {
        command: async (input) => {
          commandType = input.type
        },
      },
    })).resolves.toEqual({ ok: true })
    expect(commandType).toBe('restart-app')
    await expect(restartDshHarness({
      desktopNext: { command: async () => false },
    })).resolves.toEqual({ ok: false, error: 'DSH NEXT 没有开始退出重启。' })
    // #138：无任何桥 → 走 Host restartViaShell（这里 Host 返回非 macOS 错误）
    commandMock.mockResolvedValue({ ok: true, result: { ok: false, error: 'restartViaShell 仅实现了 macOS；当前 win32。' } })
    await expect(restartDshHarness({})).resolves.toEqual({
      ok: false,
      retryable: false,
      error: 'restartViaShell 仅实现了 macOS；当前 win32。',
    })
    await expect(restartDshHarness({ dshDesktop: { restartHarness: async () => ({ ok: false, error: 'no' }) } }))
      .resolves.toEqual({ ok: false, error: 'no' })
    await expect(restartDshHarness({ dshDesktop: { restartHarness: async () => false } }))
      .resolves.toEqual({ ok: false, error: 'DSH 没有开始自动重启。' })
  })

  it('Desktop 壳在但版本没有 restartHarness 桥 → #138 回退到 Host restartViaShell（macOS 可自动重启）', async () => {
    // DeepSeek Harness 0.3.0-rc.4 / 0.4.0-rc.1：preload 只暴露 fileActions/browser/…/updates，整个 asar 没有重启桥。
    // #138 之前这里返回「请 ⌘Q」；现在由 Host 用 osascript+open 兜底。
    commandMock.mockResolvedValue({ ok: true, result: { ok: true, method: 'osascript+open' } })
    await expect(restartDshHarness({ dshDesktop: {} })).resolves.toEqual({ ok: true })
    expect(commandMock.mock.calls[0]?.[0]).toMatchObject({ op: 'workbench.restartViaShell' })
    // Host 失败时透传错误（不可重试）
    commandMock.mockResolvedValue({ ok: true, result: { ok: false, error: 'Host 拉起失败' } })
    await expect(restartDshHarness({ dshDesktop: {} })).resolves.toEqual({ ok: false, retryable: false, error: 'Host 拉起失败' })
    // 有 desktopNext.command 时仍优先走 DSH NEXT 官方退出重启，不会被上面的分支截走。
    let commandType: string | undefined
    await expect(restartDshHarness({
      dshDesktop: {},
      desktopNext: { command: async (input) => { commandType = input.type } },
    })).resolves.toEqual({ ok: true })
    expect(commandType).toBe('restart-app')
  })

  it('DSH 重启桥一直不返回时按超时失败处理，不会永久卡在正在重启', async () => {
    await expect(restartDshHarnessWithTimeout({
      dshDesktop: { restartHarness: () => new Promise(() => undefined) },
    }, 5)).resolves.toEqual({ ok: false, retryable: false, error: 'DSH 重启桥在 1 秒内没有响应。' })
    expect(DSH_RESTART_TIMEOUT_MS).toBeGreaterThan(200_000)
  })

  it('常驻客户端看到 restarting 后只触发一次自动重启，面板未打开也能完成更新', async () => {
    let restarted = false
    const restart = vi.fn(async () => {
      restarted = true
      return { ok: true as const }
    })
    const report = vi.fn(async () => undefined)
    const dispose = startUpdateWatcher({
      readRuntime: async () => ({
        autoUpdate: restarted
          ? status({ phase: 'updated', version: '1.33.2', currentVersion: '1.33.2' })
          : status({ phase: 'restarting', version: '1.33.2' }),
      }),
      restart,
      reportRestartFailed: report,
      checkUpdate: async () => undefined,
      intervalMs: 5,
      verifyDelayMs: 0,
    })
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(restart).toHaveBeenCalledTimes(1)
    expect(report).not.toHaveBeenCalled()
    dispose()
  })

  it('目标版本已经运行时，watcher 和面板直连都不会再调用原生重启桥', async () => {
    const running = status({
      phase: 'restarting',
      version: '1.33.3',
      currentVersion: '1.33.3',
      restartRequestId: 'already-running',
    })
    expect(requiresNativeRestart(running)).toBe(false)
    const panelRestart = vi.fn(async () => ({ ok: true as const }))
    expect(launchNativeRestart(running, { restart: panelRestart })).toBe(false)

    const watcherRestart = vi.fn(async () => ({ ok: true as const }))
    const dispose = startUpdateWatcher({
      readRuntime: async () => ({ autoUpdate: running }),
      restart: watcherRestart,
      reportRestartFailed: async () => undefined,
      checkUpdate: async () => undefined,
      intervalMs: 5,
      verifyDelayMs: 0,
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(panelRestart).not.toHaveBeenCalled()
    expect(watcherRestart).not.toHaveBeenCalled()
    dispose()
  })

  it('面板与 watcher 同时看到同一个重启请求时只调用一次原生重启桥', async () => {
    const pending = status({
      phase: 'restarting',
      version: '9.9.9',
      currentVersion: '9.9.8',
      restartRequestId: 'shared-request',
    })
    const restart = vi.fn(async () => ({ ok: true as const }))
    expect(launchNativeRestart(pending, {
      restart,
      readRuntime: async () => ({ autoUpdate: status({ phase: 'updated', version: '9.9.9', currentVersion: '9.9.9' }) }),
      verifyDelayMs: 0,
      verifyTimeoutMs: 100,
    })).toBe(true)
    const dispose = startUpdateWatcher({
      readRuntime: async () => ({ autoUpdate: pending }),
      restart,
      reportRestartFailed: async () => undefined,
      checkUpdate: async () => undefined,
      intervalMs: 5,
      verifyDelayMs: 0,
    })
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(restart).toHaveBeenCalledTimes(1)
    dispose()
  })

  it('原生重启桥失败时只调用一次并显示手动退出提示，不重复触发窗口闪烁', async () => {
    const restart = vi.fn(async () => ({ ok: false as const, error: '重启桥不可用' }))
    const report = vi.fn(async () => undefined)
    const dispose = startUpdateWatcher({
      readRuntime: async () => ({ autoUpdate: status({ phase: 'restarting', version: '1.33.2' }) }),
      restart,
      reportRestartFailed: report,
      checkUpdate: async () => undefined,
      intervalMs: 5,
      verifyDelayMs: 0,
    })
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith('重启桥不可用'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(restart).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledTimes(1)
    dispose()
  })

  it('桥返回失败但回读已经运行目标版本时，不重载窗口也不报手动重启', async () => {
    let reads = 0
    const report = vi.fn(async () => undefined)
    const dispose = startUpdateWatcher({
      readRuntime: async () => {
        reads += 1
        return {
          autoUpdate: reads === 1
            ? status({ phase: 'restarting', version: '1.33.2', currentVersion: '1.33.1' })
            : status({ phase: 'updated', version: '1.33.2', currentVersion: '1.33.2' }),
        }
      },
      restart: async () => ({ ok: false as const, error: 'root reload returned false' }),
      reportRestartFailed: report,
      checkUpdate: async () => undefined,
      intervalMs: 5,
      verifyDelayMs: 0,
    })
    await vi.waitFor(() => expect(reads).toBeGreaterThan(1))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(report).not.toHaveBeenCalled()
    dispose()
  })

  it('桥谎报成功后回读仍是旧版本时只报错，不反复调用原生重启', async () => {
    const restart = vi.fn(async () => ({ ok: true as const }))
    const report = vi.fn(async () => undefined)
    const dispose = startUpdateWatcher({
      readRuntime: async () => ({
        autoUpdate: status({ phase: 'restarting', version: '1.33.2', currentVersion: '1.33.1' }),
      }),
      restart,
      reportRestartFailed: report,
      checkUpdate: async () => undefined,
      intervalMs: 5,
      verifyDelayMs: 0,
      verifyTimeoutMs: 0,
    })
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(
      'DSH 报告已重启，但运行版本仍为 1.33.1。请完整退出并重开 DSH。',
    ))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(restart).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledTimes(1)
    dispose()
  })

  it('挂载时先处理 restarting，不等待很慢的更新源检查', async () => {
    const restart = vi.fn(async () => ({ ok: true as const }))
    const dispose = startUpdateWatcher({
      readRuntime: async () => ({ autoUpdate: status({ phase: 'restarting', version: '1.33.2' }) }),
      restart,
      reportRestartFailed: async () => undefined,
      checkUpdate: () => new Promise(() => undefined),
      intervalMs: 50,
      verifyDelayMs: 0,
      verifyTimeoutMs: 0,
    })
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1))
    dispose()
  })

  it('shell 重启后 Host 短暂不可达、稍后才切到新版本：持续回读，不误报重启失败', async () => {
    let clock = 1_000
    let reads = 0
    const restart = vi.fn(async () => ({ ok: true as const }))
    const report = vi.fn(async () => undefined)
    const dispose = startUpdateWatcher({
      readRuntime: async () => {
        reads += 1
        if (reads <= 2) return { autoUpdate: status({ phase: 'restarting', version: '1.33.2', currentVersion: '1.33.1' }) }
        if (reads <= 4) throw new Error('connect ECONNREFUSED 127.0.0.1')
        return { autoUpdate: status({ phase: 'updated', version: '1.33.2', currentVersion: '1.33.2' }) }
      },
      restart,
      reportRestartFailed: report,
      checkUpdate: async () => undefined,
      intervalMs: 60_000,
      verifyDelayMs: 1_200,
      verifyPollMs: 1_000,
      verifyTimeoutMs: 15_000,
      wait: async (ms) => { clock += ms },
      now: () => clock,
    })
    await vi.waitFor(() => expect(reads).toBeGreaterThanOrEqual(5))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(restart).toHaveBeenCalledTimes(1)
    expect(report).not.toHaveBeenCalled()
    dispose()
  })

  it('shell 重启返回成功但预算内始终未换版：只报一次失败并交回手动退出指引', async () => {
    let clock = 1_000
    let reads = 0
    const restart = vi.fn(async () => ({ ok: true as const }))
    const report = vi.fn(async () => undefined)
    const dispose = startUpdateWatcher({
      readRuntime: async () => {
        reads += 1
        return { autoUpdate: status({ phase: 'restarting', version: '1.33.2', currentVersion: '1.33.1' }) }
      },
      restart,
      reportRestartFailed: report,
      checkUpdate: async () => undefined,
      intervalMs: 60_000,
      verifyDelayMs: 1_200,
      verifyPollMs: 1_000,
      verifyTimeoutMs: 5_000,
      wait: async (ms) => { clock += ms },
      now: () => clock,
    })
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(
      'DSH 报告已重启，但运行版本仍为 1.33.1。请完整退出并重开 DSH。',
    ))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(reads).toBeGreaterThan(2)
    expect(restart).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledTimes(1)
    dispose()
  })

  it('多个客户端实例看到同一版本时只有一个能占用重启租约', async () => {
    let activeOwner = ''
    const claimRestart = (_version: string, owner: string, _now: number) => {
      if (activeOwner && activeOwner !== owner) return false
      activeOwner = owner
      return true
    }
    const releaseRestart = (_version: string, owner: string) => {
      if (activeOwner === owner) activeOwner = ''
    }
    const restart = vi.fn(() => new Promise<{ ok: true }>(() => undefined))
    const first = startUpdateWatcher({
      readRuntime: async () => ({ autoUpdate: status({ phase: 'restarting', version: '1.33.2' }) }),
      restart,
      reportRestartFailed: async () => undefined,
      checkUpdate: async () => undefined,
      claimRestart,
      releaseRestart,
      ownerId: 'window-a',
      intervalMs: 5,
      verifyDelayMs: 0,
    })
    const second = startUpdateWatcher({
      readRuntime: async () => ({ autoUpdate: status({ phase: 'restarting', version: '1.33.2' }) }),
      restart,
      reportRestartFailed: async () => undefined,
      checkUpdate: async () => undefined,
      claimRestart,
      releaseRestart,
      ownerId: 'window-b',
      intervalMs: 5,
      verifyDelayMs: 0,
    })
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(activeOwner).toBe('window-a')
    expect(restart).toHaveBeenCalledTimes(1)
    first()
    second()
  })

  it('面板直连重启返回成功后同样持续回读；超时仍旧版时上报失败并释放租约允许重试', async () => {
    let clock = 1_000
    const pending = status({
      phase: 'restarting',
      version: '9.9.7',
      currentVersion: '9.9.6',
      restartRequestId: 'panel-verify-request',
    })
    const restart = vi.fn(async () => ({ ok: true as const }))
    const report = vi.fn(async () => undefined)
    const deps = {
      restart,
      reportRestartFailed: report,
      readRuntime: async () => ({ autoUpdate: status({ phase: 'restarting', version: '9.9.7', currentVersion: '9.9.6' }) }),
      wait: async (ms: number) => { clock += ms },
      now: () => clock,
      verifyDelayMs: 0,
      verifyPollMs: 100,
      verifyTimeoutMs: 500,
    }
    expect(launchNativeRestart(pending, deps)).toBe(true)
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(
      'DSH 报告已重启，但运行版本仍为 9.9.6。请完整退出并重开 DSH。',
    ))
    expect(restart).toHaveBeenCalledTimes(1)
    // 失败后 direct key / 本地租约已释放，同一请求可再次由面板发起。
    restart.mockImplementationOnce(() => new Promise(() => undefined))
    expect(launchNativeRestart(pending, deps)).toBe(true)
    expect(restart).toHaveBeenCalledTimes(2)
  })
})
