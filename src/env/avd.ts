// Android 官方模拟器（AVD）：emulator CLI + adb。和 MuMu 一样走 adb，但生命周期由 emulator 进程管理。
import { join } from 'node:path'
import { adbDevices, adbWaitDevice } from './mumu'
import type { EnvRuntime } from './runtime'

export function defaultEmulatorPath(): string {
  const home = process.env.HOME ?? ''
  const sdk = process.env.ANDROID_HOME ?? (home ? `${home}/Library/Android/sdk` : '')
  return sdk ? `${sdk}/emulator/emulator` : 'emulator'
}

/** emulator-<port> 的 console 端口是偶数；从 5554 起找一个空闲的。 */
export async function freeAvdPort(rt: EnvRuntime, from = 5554, count = 16): Promise<number> {
  for (let i = 0; i < count; i++) {
    const port = from + i * 2
    if (await rt.portFree(port)) return port
  }
  throw new Error(`没有空闲的 AVD 端口（${from}–${from + (count - 1) * 2}）。`)
}

export async function avdStart(rt: EnvRuntime, emulator: string, avdName: string, port: number, logFile: string, readOnly = false): Promise<number> {
  const args = ['-avd', avdName, '-port', String(port), '-no-snapshot-save', ...(readOnly ? ['-read-only'] : [])]
  const { pid } = await rt.spawnShell(`${emulator} ${args.join(' ')}`, { logFile })
  return pid
}

/** 等 adb devices 里出现 emulator-<port> 且状态为 device。 */
export async function avdWaitReady(rt: EnvRuntime, adb: string, serial: string, timeoutMs = 180_000): Promise<void> {
  const deadline = rt.now() + timeoutMs
  let last = 'not found'
  while (rt.now() < deadline) {
    const devices = await adbDevices(rt, adb)
    const hit = devices.find((d) => d.serial === serial)
    if (hit?.state === 'device') {
      await adbWaitDevice(rt, adb, serial)
      return
    }
    last = hit?.state ?? 'not found'
    await rt.sleep(2000)
  }
  throw new Error(`AVD ${serial} 在 ${Math.round(timeoutMs / 1000)}s 内没有就绪（最后状态：${last}）。`)
}

export function avdLogFile(root: string, ticketId: string, port: number): string {
  return join(root, 'env', ticketId, `avd-${port}.log`)
}
