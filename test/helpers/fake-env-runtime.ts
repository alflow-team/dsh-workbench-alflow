// 测试用的假 EnvRuntime：记录每一次调用，行为由测试改字段控制。
// 不碰真机、不起真进程、不连真库——env.test.ts 与 env-host.test.ts 共用。
import type { EnvRunResult, EnvRuntime } from '../../src/env/runtime'

export interface FakeDevice {
  serial: string
  state: string
  usb: boolean
}

export class FakeRuntime implements EnvRuntime {
  busyPorts = new Set<number>()
  shells: string[] = []
  execs: string[] = []
  execFiles: string[] = []
  spawns: { pid: number; command: string; cwd?: string; env?: NodeJS.ProcessEnv; logFile?: string; redact?: readonly string[] }[] = []
  /** readText 的返回值（路径 → 文本）：用来模拟服务日志内容。 */
  logTexts = new Map<string, string>()
  killed: number[] = []
  files = new Set<string>()
  dirs = new Set<string>()
  httpUrls: string[] = []
  healthOk = true
  spawnFails = false
  /** 命中子串的 shell 命令失败（退出码 1）。 */
  failShell: string[] = []
  /** #58：每次 shell 前先问一遍：返回结果就照用（用来模拟 already exists / 日志尾部）。 */
  shellHook?: (command: string) => EnvRunResult | undefined
  /** 命中子串的 exec 调用失败（退出码 1）。 */
  failExec: string[] = []
  /** 每次 exec 前先问一遍：返回结果就照用（用来模拟「前两次失败、第三次成功」）。 */
  execHook?: (line: string) => EnvRunResult | undefined
  /** spawnShell 前的钩子：用来模拟 AVD 启动后 adb devices 里出现 emulator-<port>。 */
  spawnHook?: (command: string) => void | Promise<void>
  /** iOS 模拟器测试：simctl list devices booted -j 返回的 UDID。 */
  bootedUdid?: string
  portFreeHook?: (port: number) => void | Promise<void>
  devices: FakeDevice[] = [{ serial: 'FEC0219A18013970', state: 'device', usb: true }]
  instances = new Map<number, string>()
  cloned: number[] = []
  opened: number[] = []
  closed: number[] = []
  deleted: number[] = []
  reversed: string[] = []
  installed: string[] = []
  private nextIndex = 1
  private nextPid = 9000

  constructor(private readonly clock: { t: number }) {}

  now(): number {
    return this.clock.t
  }

  async portFree(port: number): Promise<boolean> {
    await this.portFreeHook?.(port)
    return !this.busyPorts.has(port)
  }

  async shell(command: string): Promise<EnvRunResult> {
    this.shells.push(command)
    const hooked = this.shellHook?.(command)
    if (hooked) return hooked
    if (this.failShell.some((f) => command.includes(f))) return { code: 1, stdout: '', stderr: `命令失败：${command}` }
    return { code: 0, stdout: 'ok', stderr: '' }
  }

  async exec(file: string, args: string[]): Promise<EnvRunResult> {
    const line = `${file.split('/').pop() ?? file} ${args.join(' ')}`
    this.execs.push(line)
    this.execFiles.push(file)
    const hooked = this.execHook?.(line)
    if (hooked) return hooked
    if (this.failExec.some((f) => line.includes(f))) return { code: 1, stdout: '', stderr: `调用失败：${line}` }
    if (file.includes('emulator')) return this.emulator(args)
    if (file.includes('xcrun')) return this.simctl(args)
    return file.includes('mumutool') ? this.mumu(args) : this.adb(args)
  }

  async spawnShell(command: string, options: { cwd?: string; env?: NodeJS.ProcessEnv; logFile?: string; redact?: readonly string[] } = {}): Promise<{ pid: number }> {
    if (this.spawnFails) throw new Error('服务进程启动失败（没有 pid）。')
    await this.spawnHook?.(command)
    const pid = this.nextPid++
    this.spawns.push({ pid, command, ...options })
    return { pid }
  }

  async readText(path: string): Promise<string | undefined> {
    return this.logTexts.get(path)
  }

  async kill(pid: number): Promise<boolean> {
    this.killed.push(pid)
    return true
  }

  async sleep(ms: number): Promise<void> {
    this.clock.t += ms
  }

  async mkdir(path: string): Promise<void> {
    this.dirs.add(path)
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path)
  }

  async removeFile(path: string): Promise<void> {
    this.files.delete(path)
  }

  async touch(path: string): Promise<void> {
    this.files.add(path)
  }

  async httpOk(url: string): Promise<boolean> {
    this.httpUrls.push(url)
    return this.healthOk
  }

  private mumu(args: string[]): EnvRunResult {
    const [cmd, raw] = args
    const index = Number(raw)
    const ok = (value: unknown): EnvRunResult => ({ code: 0, stdout: JSON.stringify({ errcode: 0, return: value }), stderr: '' })
    if (cmd === 'clone') {
      const next = this.nextIndex++
      this.instances.set(next, 'stopped')
      this.cloned.push(next)
      return ok({ index: next, state: 'stopped', name: `clone-${next}` })
    }
    if (cmd === 'open') {
      this.instances.set(index, 'running')
      this.opened.push(index)
      return ok({ index, state: 'running' })
    }
    if (cmd === 'close') {
      this.instances.set(index, 'stopped')
      this.closed.push(index)
      return ok({ index, state: 'stopped' })
    }
    if (cmd === 'delete') {
      this.instances.delete(index)
      this.deleted.push(index)
      return ok({ index })
    }
    if (cmd === 'info') {
      const state = this.instances.get(index) ?? 'unknown'
      // 实测：实例 index 的 adb 端口 = 16384 + 32 × index。
      return ok({ index, state, ...(state === 'running' ? { adb_port: 16384 + 32 * index, pid: 5000 + index } : {}) })
    }
    return { code: 1, stdout: '', stderr: `未知 mumutool 调用：${args.join(' ')}` }
  }

  private emulator(args: string[]): EnvRunResult {
    if (args[0] === '-list-avds') return { code: 0, stdout: 'Pixel_7_API_34\n', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }

  private simctl(args: string[]): EnvRunResult {
    const sub = args[1]
    if (sub === 'list') {
      const udid = this.bootedUdid ?? ''
      return { code: 0, stdout: JSON.stringify({ devices: { iOS: [{ udid, state: 'Booted' }] } }), stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }

  private adb(args: string[]): EnvRunResult {
    const out = (stdout: string): EnvRunResult => ({ code: 0, stdout, stderr: '' })
    if (args[0] === 'devices') {
      return out(['List of devices attached', ...this.devices.map((d) => `${d.serial}\t${d.state}`)].join('\n') + '\n')
    }
    if (args[0] === 'connect') return out(`connected to ${args[1] ?? ''}`)
    if (args[0] === 'disconnect') return out(`disconnected ${args[1] ?? ''}`)
    if (args[0] === '-s') {
      const serial = args[1] ?? ''
      const rest = args.slice(2)
      if (rest[0] === 'get-state') return out('device')
      if (rest[0] === 'reverse') {
        if (rest[1] === '--remove') {
          this.reversed.push(`remove ${serial} ${rest[2] ?? ''}`)
          return out('')
        }
        this.reversed.push(`${serial} ${rest[1] ?? ''}`)
        return out('')
      }
      if (rest[0] === 'install') {
        this.installed.push(`${serial} ${rest[rest.length - 1] ?? ''}`)
        return out('Success')
      }
      if (rest[0] === 'uninstall') {
        this.installed.push(`卸载 ${serial}`)
        return out('Success')
      }
    }
    return { code: 1, stdout: '', stderr: `未知 adb 调用：${args.join(' ')}` }
  }
}
