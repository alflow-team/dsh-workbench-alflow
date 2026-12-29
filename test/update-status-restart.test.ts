import { afterEach, describe, expect, it, vi } from 'vitest'

// #138：DSH Desktop 没有 restartHarness 桥时，restartDshHarness 应回退到 Host 的 restartViaShell 命令。
const commandMock = vi.fn()
vi.mock('../client/api', () => ({
  command: (...args: unknown[]) => commandMock(...args),
  fetchRuntime: vi.fn(),
}))

const { restartDshHarnessWithTimeout } = await import('../client/update-status')

afterEach(() => {
  commandMock.mockReset()
  delete (globalThis as { window?: unknown }).window
})

describe('#138 restartDshHarnessWithTimeout：无 restartHarness 桥时走 Host restartViaShell', () => {
  it('window.dshDesktop 存在但无 restartHarness → 调 workbench.restartViaShell，ok 时返回 ok', async () => {
    ;(globalThis as { window?: unknown }).window = { dshDesktop: {} }
    commandMock.mockResolvedValue({ ok: true, result: { ok: true, method: 'osascript+open' } })
    const result = await restartDshHarnessWithTimeout(undefined, 2000)
    expect(commandMock).toHaveBeenCalledTimes(1)
    expect(commandMock.mock.calls[0]?.[0]).toMatchObject({ op: 'workbench.restartViaShell' })
    expect(result).toEqual({ ok: true })
  })

  it('Host 返回 error（非 macOS）→ 透传错误', async () => {
    ;(globalThis as { window?: unknown }).window = { dshDesktop: {} }
    commandMock.mockResolvedValue({ ok: true, result: { ok: false, error: 'restartViaShell 仅实现了 macOS；当前 win32。' } })
    const result = await restartDshHarnessWithTimeout(undefined, 2000)
    expect(result).toEqual({ ok: false, retryable: false, error: 'restartViaShell 仅实现了 macOS；当前 win32。' })
  })

  it('有 restartHarness 桥时优先走桥，不调 Host 命令', async () => {
    const restartHarness = vi.fn().mockResolvedValue(undefined)
    ;(globalThis as { window?: unknown }).window = { dshDesktop: { restartHarness } }
    const result = await restartDshHarnessWithTimeout(undefined, 2000)
    expect(restartHarness).toHaveBeenCalledTimes(1)
    expect(commandMock).not.toHaveBeenCalled()
    expect(result).toEqual({ ok: true })
  })
})
