// M13 设备侧：MuMu 多开（mumutool）+ adb。全部走 EnvRuntime，测试可注入假实现。
// 实测（2026-12-07，本机 MuMuPlayer 1.9.9）：
// - `mumutool show` 返回空（不可用），枚举靠 `mumutool info <index>`；
// - `clone <base>` 秒级（CoW，基线 13G），返回新 index；
// - 实例 running 后 `info` 才带 `adb_port`（实例 0 = 16384，实例 1 = 16416，即 16384 + 32 × index）；
// - `adb connect 127.0.0.1:<adb_port>` + `adb -s <serial> reverse tcp:<p> tcp:<p>` 均可用。
import { homedir } from 'node:os'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { EnvRuntime } from './runtime'

export interface MumuInfo {
  index: number
  name?: string
  state: string
  adbPort?: number
  pid?: number
}

export interface AdbDevice {
  serial: string
  state: string
  /** true = USB 真机；false = 网络设备（MuMu 的 127.0.0.1:port）。 */
  usb: boolean
}

/** 真机 serial：USB 或 Wi-Fi ADB；排除 MuMu 的 127.0.0.1:port 和 AVD 的 emulator-<port>。 */
export function isRealAdbSerial(d: AdbDevice): boolean {
  return !d.serial.startsWith('127.0.0.1:') && !d.serial.startsWith('emulator-')
}

/** 可用的真机：状态必须是 device（未授权 / offline 只登记，不用于开通）。 */
export function isRealAdbDevice(d: AdbDevice): boolean {
  return d.state === 'device' && isRealAdbSerial(d)
}

export interface AdbPathOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  preferred?: readonly string[]
  exists?: (path: string) => boolean
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name]?.trim()
  if (direct) return direct
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase())
  const value = key ? env[key]?.trim() : undefined
  return value || undefined
}

/**
 * ADB 的安装位置因系统、Android Studio、Homebrew 和项目 SDK 而异。
 * 找到第一个真实存在的候选；全部不存在时返回首选候选，方便错误信息指出尝试过的位置。
 */
export function adbPathCandidates(options: AdbPathOptions = {}): string[] {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const executable = platform === 'win32' ? 'adb.exe' : 'adb'
  const candidates: string[] = []
  const add = (value: string | undefined): void => {
    if (!value) return
    const normalized = value.trim().replace(/^"(.*)"$/, '$1')
    if (normalized && !candidates.includes(normalized)) candidates.push(normalized)
  }
  const addSdk = (sdk: string | undefined): void => {
    if (sdk) add(join(sdk, 'platform-tools', executable))
  }

  if (envValue(env, 'ADB_BIN')) add(envValue(env, 'ADB_BIN'))
  for (const path of options.preferred ?? []) add(path)
  addSdk(envValue(env, 'ANDROID_HOME'))
  addSdk(envValue(env, 'ANDROID_SDK_ROOT'))

  if (platform === 'win32') {
    addSdk(envValue(env, 'LOCALAPPDATA')
      ? join(envValue(env, 'LOCALAPPDATA')!, 'Android', 'Sdk')
      : join(home, 'AppData', 'Local', 'Android', 'Sdk'))
  } else if (platform === 'darwin') {
    addSdk(join(home, 'Library', 'Android', 'sdk'))
    add('/opt/homebrew/bin/adb')
    add('/usr/local/bin/adb')
  } else {
    addSdk(join(home, 'Android', 'Sdk'))
  }

  const searchPath = envValue(env, 'PATH') ?? ''
  for (const directory of searchPath.split(platform === 'win32' ? ';' : delimiter)) {
    add(directory ? join(directory, executable) : undefined)
  }
  add(join(home, '.local', 'bin', executable))
  add(join(home, 'bin', executable))
  return candidates
}

export function defaultAdbPath(options: AdbPathOptions = {}): string {
  const candidates = adbPathCandidates(options)
  const exists = options.exists ?? existsSync
  return candidates.find((candidate) => exists(candidate)) ?? candidates[0] ?? 'adb'
}

export function defaultMumuTool(): string {
  if (process.env.MUMU_TOOL) return process.env.MUMU_TOOL
  if (process.platform === 'win32') {
    const candidates = [
      join(process.env.ProgramFiles || 'C:\\Program Files', 'Netease', 'MuMuPlayer-12.0', 'shell', 'mumutool.exe'),
      join(process.env.ProgramFiles || 'C:\\Program Files', 'Netease', 'MuMu Player 12', 'shell', 'mumutool.exe'),
      join(process.env.ProgramFiles || 'C:\\Program Files', 'MuMuPlayer', 'shell', 'mumutool.exe'),
    ]
    return candidates.find((path) => existsSync(path)) ?? candidates[0]!
  }
  return '/Applications/MuMuPlayer.app/Contents/MacOS/mumutool'
}

function parseJson(stdout: string): Record<string, unknown> | undefined {
  const start = stdout.indexOf('{')
  if (start < 0) return undefined
  try {
    return JSON.parse(stdout.slice(start)) as Record<string, unknown>
  } catch {
    return undefined
  }
}

function infoOf(value: unknown): MumuInfo | undefined {
  if (!value || typeof value !== 'object') return undefined
  const o = value as Record<string, unknown>
  const index = Number(o.index)
  if (!Number.isSafeInteger(index)) return undefined
  return {
    index,
    ...(typeof o.name === 'string' ? { name: o.name } : {}),
    state: typeof o.state === 'string' ? o.state : 'unknown',
    ...(Number.isSafeInteger(o.adb_port) ? { adbPort: o.adb_port as number } : {}),
    ...(Number.isSafeInteger(o.pid) ? { pid: o.pid as number } : {}),
  }
}

/** mumutool <args>；errcode != 0 或没有 return 视为失败。 */
async function mumu(rt: EnvRuntime, tool: string, args: string[]): Promise<{ ok: boolean; value?: unknown; message?: string }> {
  const r = await rt.exec(tool, args, { timeoutMs: 120_000 })
  const doc = parseJson(r.stdout)
  if (!doc) return { ok: false, message: `mumutool ${args.join(' ')} 没有返回 JSON：${(r.stderr || r.stdout).slice(0, 300)}` }
  if (doc.errcode !== 0) return { ok: false, message: `mumutool ${args.join(' ')} 失败：${String(doc.message ?? '')}` }
  return { ok: true, value: doc.return }
}

export async function mumuInfo(rt: EnvRuntime, tool: string, index: number): Promise<MumuInfo | undefined> {
  const r = await mumu(rt, tool, ['info', String(index)])
  return r.ok ? infoOf(r.value) : undefined
}

/** 克隆基线实例，返回新实例信息（stopped）。 */
export async function mumuClone(rt: EnvRuntime, tool: string, baseIndex: number): Promise<MumuInfo> {
  const r = await mumu(rt, tool, ['clone', String(baseIndex)])
  const info = r.ok ? infoOf(r.value) : undefined
  if (!info) throw new Error(r.message ?? `克隆 MuMu 实例 ${baseIndex} 失败。`)
  return info
}

export async function mumuOpen(rt: EnvRuntime, tool: string, index: number): Promise<void> {
  const r = await mumu(rt, tool, ['open', String(index)])
  if (!r.ok) throw new Error(r.message ?? `打开 MuMu 实例 ${index} 失败。`)
}

export async function mumuClose(rt: EnvRuntime, tool: string, index: number): Promise<void> {
  const r = await mumu(rt, tool, ['close', String(index)])
  if (!r.ok) throw new Error(r.message ?? `关闭 MuMu 实例 ${index} 失败。`)
}

export async function mumuDelete(rt: EnvRuntime, tool: string, index: number): Promise<void> {
  const r = await mumu(rt, tool, ['delete', String(index)])
  if (!r.ok) throw new Error(r.message ?? `删除 MuMu 实例 ${index} 失败。`)
}

/** 等实例 running 且拿到 adb_port。 */
export async function waitMumuRunning(rt: EnvRuntime, tool: string, index: number, timeoutMs = 180_000): Promise<MumuInfo> {
  const deadline = rt.now() + timeoutMs
  let last: MumuInfo | undefined
  while (rt.now() < deadline) {
    last = await mumuInfo(rt, tool, index)
    if (last?.state === 'running' && last.adbPort) return last
    await rt.sleep(2000)
  }
  throw new Error(`MuMu 实例 ${index} 在 ${Math.round(timeoutMs / 1000)}s 内没有就绪（最后状态：${last?.state ?? '未知'}）。`)
}

export async function adbDevices(rt: EnvRuntime, adb: string): Promise<AdbDevice[]> {
  const r = await rt.exec(adb, ['devices'], { timeoutMs: 30_000 })
  if (r.code !== 0) {
    const detail = (r.stderr || r.stdout).trim().slice(0, 300)
    throw new Error(`adb 不可用（${adb}，退出码 ${r.code}）${detail ? `：${detail}` : ''}`)
  }
  const out: AdbDevice[] = []
  for (const line of r.stdout.split('\n').slice(1)) {
    const [serial, state] = line.trim().split(/\s+/)
    if (!serial || !state || state === 'List') continue
    out.push({ serial, state, usb: !/^\d+\.\d+\.\d+\.\d+:\d+$/.test(serial) })
  }
  return out
}

/**
 * adb connect：MuMu 报 running 之后 adb 端口还要过几秒才接受连接（实测第一台会先 failed to connect），
 * 所以重试到超时为止，不要让「今天第一张票」必然失败。
 */
export async function adbConnect(rt: EnvRuntime, adb: string, port: number, timeoutMs = 45_000): Promise<string> {
  const serial = `127.0.0.1:${port}`
  const deadline = rt.now() + timeoutMs
  let last = ''
  while (rt.now() < deadline) {
    const r = await rt.exec(adb, ['connect', serial], { timeoutMs: 30_000 })
    last = (r.stdout || r.stderr).trim()
    if (/connected/i.test(last) && !/cannot|failed|refused/i.test(last)) return serial
    await rt.sleep(2000)
  }
  throw new Error(`adb connect ${serial} 在 ${Math.round(timeoutMs / 1000)}s 内没连上：${last.slice(0, 300)}`)
}

export async function adbDisconnect(rt: EnvRuntime, adb: string, serial: string): Promise<void> {
  await rt.exec(adb, ['disconnect', serial], { timeoutMs: 30_000 })
}

/** 等设备进入 device 状态（MuMu 刚 connect 上可能还是 offline）。 */
export async function adbWaitDevice(rt: EnvRuntime, adb: string, serial: string, timeoutMs = 60_000): Promise<void> {
  const deadline = rt.now() + timeoutMs
  let last = ''
  while (rt.now() < deadline) {
    const r = await rt.exec(adb, ['-s', serial, 'get-state'], { timeoutMs: 15_000 })
    last = (r.stdout || r.stderr).trim()
    if (last === 'device') return
    await rt.sleep(1500)
  }
  throw new Error(`设备 ${serial} 在 ${Math.round(timeoutMs / 1000)}s 内没有就绪（最后状态：${last || '未知'}）。`)
}

export async function adbReverse(rt: EnvRuntime, adb: string, serial: string, port: number): Promise<void> {
  const r = await rt.exec(adb, ['-s', serial, 'reverse', `tcp:${port}`, `tcp:${port}`], { timeoutMs: 30_000 })
  if (r.code !== 0) throw new Error(`adb reverse ${port} 失败：${(r.stderr || r.stdout).trim().slice(0, 300)}`)
}

export async function adbReverseRemove(rt: EnvRuntime, adb: string, serial: string, port: number): Promise<void> {
  await rt.exec(adb, ['-s', serial, 'reverse', '--remove', `tcp:${port}`], { timeoutMs: 30_000 })
}

export async function adbInstall(rt: EnvRuntime, adb: string, serial: string, apkPath: string): Promise<void> {
  const r = await rt.exec(adb, ['-s', serial, 'install', '-r', apkPath], { timeoutMs: 600_000 })
  if (r.code !== 0 || !/Success/i.test(r.stdout)) {
    throw new Error(`安装 ${apkPath} 失败：${(r.stdout || r.stderr).trim().slice(0, 400)}`)
  }
}
