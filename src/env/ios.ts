// iOS 模拟器：xcrun simctl。没有 adb；模拟器直接访问 host 的 localhost，不需要 reverse。
import type { EnvRuntime } from './runtime'

export function defaultSimctlPath(): string {
  return '/usr/bin/xcrun'
}

async function simctl(rt: EnvRuntime, simctlPath: string, args: string[], timeoutMs = 120_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return await rt.exec(simctlPath, ['simctl', ...args], { timeoutMs })
}

export async function simctlBoot(rt: EnvRuntime, simctlPath: string, udid: string): Promise<void> {
  const r = await simctl(rt, simctlPath, ['boot', udid])
  const out = `${r.stdout}${r.stderr}`.trim()
  // 已经 booted 时 simctl 返回非 0，但状态是我们要的。
  if (r.code !== 0 && !/already booted/i.test(out)) throw new Error(out.slice(0, 500))
}

export async function simctlWaitBooted(rt: EnvRuntime, simctlPath: string, udid: string, timeoutMs = 180_000): Promise<void> {
  const deadline = rt.now() + timeoutMs
  while (rt.now() < deadline) {
    const r = await simctl(rt, simctlPath, ['list', 'devices', 'booted', '-j'], 30_000)
    if (r.code === 0 && r.stdout.includes(udid)) return
    await rt.sleep(2000)
  }
  throw new Error(`iOS 模拟器 ${udid} 在 ${Math.round(timeoutMs / 1000)}s 内没有启动。`)
}

export async function simctlInstall(rt: EnvRuntime, simctlPath: string, udid: string, appPath: string): Promise<void> {
  const r = await simctl(rt, simctlPath, ['install', udid, appPath], 300_000)
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().slice(0, 500))
}

export async function simctlLaunch(rt: EnvRuntime, simctlPath: string, udid: string, bundleId: string): Promise<void> {
  const r = await simctl(rt, simctlPath, ['launch', udid, bundleId])
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().slice(0, 500))
}

export async function simctlShutdown(rt: EnvRuntime, simctlPath: string, udid: string): Promise<void> {
  const r = await simctl(rt, simctlPath, ['shutdown', udid])
  const out = `${r.stdout}${r.stderr}`.trim()
  if (r.code !== 0 && !/not booted|already shut down/i.test(out)) throw new Error(out.slice(0, 500))
}
