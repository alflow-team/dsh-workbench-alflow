import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AutoUpdateStatus } from '../src/runtime/auto-update'
import {
  UpdateStatusBar,
  DSH_RESTART_TIMEOUT_MS,
  autoUpdateNotice,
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
    await expect(restartDshHarness({})).resolves.toEqual({
      ok: false,
      retryable: false,
      error: '当前 DSH 不支持自动重启，请完整退出后重新打开。',
    })
    await expect(restartDshHarness({ dshDesktop: { restartHarness: async () => ({ ok: false, error: 'no' }) } }))
      .resolves.toEqual({ ok: false, error: 'no' })
    await expect(restartDshHarness({ dshDesktop: { restartHarness: async () => false } }))
      .resolves.toEqual({ ok: false, error: 'DSH 没有开始自动重启。' })
  })

  it('Desktop 壳在但版本没有 restartHarness 桥 → 明确要求 ⌘Q 完整退出重开，且不可重试', async () => {
    // DeepSeek Harness 0.3.0-rc.4 / 0.4.0-rc.1：preload 只暴露 fileActions/browser/…/updates，整个 asar 没有重启桥。
    await expect(restartDshHarness({ dshDesktop: {} })).resolves.toEqual({
      ok: false,
      retryable: false,
      error: '当前 DSH Desktop 版本未提供重启桥（restartHarness），无法自动重启；请用 ⌘Q（Windows 用退出菜单）完整退出 DSH 后重新打开，已安装的更新会在重启后生效。',
    })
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
    expect(launchNativeRestart(pending, { restart })).toBe(true)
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
    })
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1))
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
})
