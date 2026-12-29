// M13 运行期抽象：端口探测 / 命令 / 后台进程 / 健康检查 / 文件。
// 生产用 Node 实现，测试注入假实现（env.test.ts），所以领域层不直接 import node:child_process。
import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import { mkdir, access, chmod, rename, rm, appendFile, open, stat } from 'node:fs/promises'
import { dirname } from 'node:path'

export interface EnvRunResult {
  code: number
  stdout: string
  stderr: string
}

export interface EnvRunOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

export interface EnvRuntime {
  now(): number
  /** 端口没人监听 = 空闲（TCP connect 探测，不依赖 lsof）。 */
  portFree(port: number): Promise<boolean>
  /** 跑一条 shell 命令（模板渲染后的字符串）。 */
  shell(command: string, options?: EnvRunOptions): Promise<EnvRunResult>
  /** 按 argv 跑一个程序（adb / mumutool 用，避免 shell 拼接）。 */
  exec(file: string, args: string[], options?: EnvRunOptions): Promise<EnvRunResult>
  /** 后台起一个服务进程（detached + unref），日志追加到 logFile。 */
  spawnShell(command: string, options: { cwd?: string; env?: NodeJS.ProcessEnv; logFile?: string; redact?: readonly string[] }): Promise<{ pid: number }>
  /** 按 argv 后台起进程（不经过 shell）。AVD 等用这个，避免对来自设备配置的字符串做 shell 拼接。 */
  spawnExec?(file: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; logFile?: string; redact?: readonly string[] }): Promise<{ pid: number }>
  /** 读文本文件尾部（服务日志诊断用）；不存在 / 读不到返回 undefined。读取方负责脱敏。 */
  readText?(path: string, maxBytes?: number): Promise<string | undefined>
  /** 结束进程：按进程组 SIGTERM，2s 后还活着再 SIGKILL（P1-6）。 */
  kill(pid: number): Promise<boolean>
  /** P1-6 对账：列出本机 TCP LISTEN 的 { port, pid }（可选能力，测试假实现可不提供）。 */
  listListeners?(): Promise<Array<{ port: number; pid: number }>>
  /** P1-6 对账：某进程的 cwd（可选能力）。 */
  processCwd?(pid: number): Promise<string | undefined>
  sleep(ms: number): Promise<void>
  mkdir(path: string): Promise<void>
  exists(path: string): Promise<boolean>
  removeFile(path: string): Promise<void>
  /** 建空文件（sqlite 独立库的建库）。 */
  touch(path: string): Promise<void>
  /** HTTP 健康检查：2xx / 3xx 算健康。 */
  httpOk(url: string, timeoutMs?: number): Promise<boolean>
}

/** Windows 的模板命令按 cmd.exe 语法渲染；Unix 保持 /bin/sh -c。 */
export function shellInvocation(
  command: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[] } {
  if (platform === 'win32') {
    // cmd.exe /s /c 会剥掉最外层一对引号；再包一层才能可靠执行
    // `"C:\Program Files\...\node.exe" script.js` 这类带空格的绝对路径命令。
    return { file: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`] }
  }
  return { file: '/bin/sh', args: ['-c', command] }
}

const DEFAULT_TIMEOUT_MS = 120_000
const TAIL = 4000

/** 脱敏最小长度：空值与很短的取值（1 / dev 这类）不替换，否则日志会被替换得没法看。 */
export const MIN_REDACT_LENGTH = 4
/** 服务日志轮转阈值：单文件 ≥ 2 MiB 时，下次启动前轮转到 `<log>.1`（只保留一代）。 */
export const SERVICE_LOG_MAX_BYTES = 2 * 1024 * 1024

/**
 * #9 P2-3：把已知密钥值替换成 ***（写日志头 / 读日志时用）。
 * 子进程直接持有日志 fd，父进程没有「写盘前」的拦截点，所以护栏是三件事：
 * 文件 0600 + 目录 0700、写入的日志头先脱敏、任何读取都过这个函数。
 */
export function redactSecretValues(text: string, values: readonly string[] | undefined): string {
  if (!text || !values?.length) return text
  let out = text
  for (const value of values) {
    if (typeof value !== 'string' || value.length < MIN_REDACT_LENGTH) continue
    if (!out.includes(value)) continue
    out = out.split(value).join('***')
  }
  return out
}

/** 日志超过阈值就轮转一代（`<log>.1`），避免长期运行的服务把磁盘写满。 */
async function rotateLogFile(logFile: string): Promise<void> {
  const info = await stat(logFile).catch(() => undefined)
  if (!info?.isFile() || info.size < SERVICE_LOG_MAX_BYTES) return
  const rotated = `${logFile}.1`
  await rm(rotated, { force: true }).catch(() => undefined)
  await rename(logFile, rotated).catch(() => undefined)
}

function tail(value: string): string {
  return value.length > TAIL ? `…${value.slice(-TAIL)}` : value
}

/** TCP 探测：能连上 = 被占用；ECONNREFUSED / 超时 = 空闲。 */
export function probePort(port: number, host = '127.0.0.1', timeoutMs = 700): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host })
    let settled = false
    const done = (free: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(free)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(false))
    socket.once('timeout', () => done(true))
    socket.once('error', () => done(true))
  })
}

export function createNodeEnvRuntime(): EnvRuntime {
  const runChild = (file: string, args: string[], options: EnvRunOptions = {}, shell = false): Promise<EnvRunResult> =>
    new Promise((resolve) => {
      const child = spawn(file, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        shell,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = (code: number) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ code, stdout: tail(stdout), stderr: tail(stderr) })
      }
      const timer = setTimeout(() => {
        stderr += `\n[timeout ${options.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms]`
        child.kill('SIGKILL')
        finish(124)
      }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      child.once('error', (error: Error) => {
        stderr += `\n${error.message}`
        finish(127)
      })
      child.once('close', (code: number | null) => finish(code ?? 1))
    })

  return {
    now: () => Date.now(),
    portFree: (port) => probePort(port),
    shell: (command, options) => {
      // Windows 必须让 Node 自己拼 cmd.exe 的命令行；手工构造 /s /c 引号会把
      // `"C:\Program Files\...\node.exe" script.js` 里的路径拆坏。
      if (process.platform === 'win32') return runChild(command, [], options, true)
      const invocation = shellInvocation(command)
      return runChild(invocation.file, invocation.args, options, false)
    },
    exec: (file, args, options) => runChild(file, args, options, false),
    async spawnShell(command, options) {
      const logFile = options.logFile
      if (logFile) {
        // #9 P2-3：目录 0700、文件 0600（open 的 mode 只对新建生效，历史 0644 文件必须补 chmod）。
        const dir = dirname(logFile)
        await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => undefined)
        await chmod(dir, 0o700).catch(() => undefined)
        await rotateLogFile(logFile)
        await open(logFile, 'a', 0o600).then((handle) => handle.close()).catch(() => undefined)
        await chmod(logFile, 0o600).catch(() => undefined)
      } else {
        await mkdir(options.cwd ?? '.', { recursive: true }).catch(() => undefined)
      }
      const invocation = shellInvocation(command)
      if (logFile) {
        // 日志头和子进程输出写同一个文件；health failed 时用户 / agent 才能看到
        // `cd: site: No such file or directory` 这类真正的启动错误（并入 codex/fix-env-preview-isolation）。
        // #9 P2-3：日志头里的命令串先脱敏（模板变量不含密钥值，但命令可能回显 env）。
        await appendFile(logFile, `# ${new Date().toISOString()} pid=unknown ${redactSecretValues(command, options.redact)}\n`).catch(() => undefined)
      }
      const logHandle = logFile ? await open(logFile, 'a').catch(() => undefined) : undefined
      const stdio: ['ignore', 'ignore' | number, 'ignore' | number] = ['ignore', logHandle?.fd ?? 'ignore', logHandle?.fd ?? 'ignore']
      const child = process.platform === 'win32'
        ? spawn(command, {
            cwd: options.cwd,
            env: options.env ?? process.env,
            detached: true,
            windowsHide: true,
            shell: true,
            stdio,
          })
        : spawn(invocation.file, invocation.args, {
            cwd: options.cwd,
            env: options.env ?? process.env,
            detached: true,
            windowsHide: true,
            stdio,
          })
      // 父进程这边的手柄用完即关；子进程持有自己的 fd 副本，继续往日志里写。
      if (logHandle) await logHandle.close().catch(() => undefined)
      if (logFile) {
        // 保留带真实 PID 的启动头，后续清理时可以和进程组对应。
        await appendFile(logFile, `# spawned pid=${child.pid ?? 0}\n`).catch(() => undefined)
      }
      child.unref()
      if (!child.pid) throw new Error('服务进程启动失败（没有 pid）。')
      return { pid: child.pid }
    },
    async spawnExec(file, args, options) {
      const logFile = options.logFile
      if (logFile) {
        const dir = dirname(logFile)
        await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => undefined)
        await chmod(dir, 0o700).catch(() => undefined)
        await rotateLogFile(logFile)
        await open(logFile, 'a', 0o600).then((h) => h.close()).catch(() => undefined)
        await chmod(logFile, 0o600).catch(() => undefined)
      } else {
        await mkdir(options.cwd ?? '.', { recursive: true }).catch(() => undefined)
      }
      if (logFile) {
        await appendFile(logFile, `# ${new Date().toISOString()} pid=unknown ${redactSecretValues([file, ...args].join(' '), options.redact)}\n`).catch(() => undefined)
      }
      const logHandle = logFile ? await open(logFile, 'a').catch(() => undefined) : undefined
      const stdio: ['ignore', 'ignore' | number, 'ignore' | number] = ['ignore', logHandle?.fd ?? 'ignore', logHandle?.fd ?? 'ignore']
      const child = spawn(file, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        detached: true,
        windowsHide: true,
        stdio,
      })
      if (logHandle) await logHandle.close().catch(() => undefined)
      if (logFile) await appendFile(logFile, `# spawned pid=${child.pid ?? 0}\n`).catch(() => undefined)
      child.unref()
      if (!child.pid) throw new Error('服务进程启动失败（没有 pid）。')
      return { pid: child.pid }
    },
    async readText(path, maxBytes = 8000) {
      const info = await stat(path).catch(() => undefined)
      if (!info?.isFile()) return undefined
      const handle = await open(path, 'r').catch(() => undefined)
      if (!handle) return undefined
      try {
        const size = Math.min(Math.max(0, Math.floor(maxBytes)), info.size)
        if (!size) return ''
        const buffer = Buffer.alloc(size)
        const { bytesRead } = await handle.read(buffer, 0, size, info.size - size)
        return buffer.subarray(0, bytesRead).toString('utf8')
      } finally {
        await handle.close().catch(() => undefined)
      }
    },
    async kill(pid) {
      if (!Number.isSafeInteger(pid) || pid <= 1) return false
      const alive = (target = pid): boolean => {
        try {
          process.kill(target, 0)
          return true
        } catch {
          return false
        }
      }
      // 组长早已不在时不凭 pgid 猜测（pid 可能已被别的进程复用）：那种孤儿交给对账按 cwd 认领后再回收。
      if (!alive()) return false
      if (process.platform === 'win32') {
        return new Promise((resolve) => {
          const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
          killer.once('error', () => resolve(false))
          killer.once('close', (code) => resolve(code === 0))
        })
      }
      // P1-6：spawnShell 以 detached=true 启动（pgid = pid），只杀 shell 会让 `npm run serve` 下的 node
      // 成为孤儿继续监听端口。按进程组发信号：SIGTERM → 最多等 2s → SIGKILL，最后对残留的 pid 本身补刀。
      const signal = (target: number, sig: NodeJS.Signals): boolean => {
        try {
          process.kill(target, sig)
          return true
        } catch {
          return false
        }
      }
      const groupAlive = (): boolean => {
        try {
          process.kill(-pid, 0)
          return true
        } catch {
          return false
        }
      }
      // 审查 F7：组长先退出不等于整组退出——忽略 SIGTERM 的孙进程会留在组里继续监听端口。
      // 以「pid 与整个进程组都不在了」为准，组长退出后仍对 -pid 补 SIGKILL（组已消失时 ESRCH，无副作用）。
      const gone = (): boolean => !alive() && !groupAlive()
      signal(-pid, 'SIGTERM')
      signal(pid, 'SIGTERM')
      for (let i = 0; i < 20; i += 1) {
        await new Promise((r) => setTimeout(r, 100))
        if (gone()) return true
      }
      signal(-pid, 'SIGKILL')
      signal(pid, 'SIGKILL')
      for (let i = 0; i < 10 && !gone(); i += 1) await new Promise((r) => setTimeout(r, 100))
      return true
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    // macOS / Linux：lsof；Windows：netstat -ano。拿不到命令时返回空表而不是抛错（对账只是尽力而为）。
    listListeners: async () => {
      if (process.platform === 'win32') {
        const r = await runChild('netstat', ['-ano', '-p', 'TCP'], { timeoutMs: 20_000 })
        const out: Array<{ port: number; pid: number }> = []
        for (const line of r.stdout.split('\n')) {
          const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line)
          if (m) out.push({ port: Number(m[1]), pid: Number(m[2]) })
        }
        return out
      }
      const r = await runChild('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'], { timeoutMs: 20_000 })
      const out: Array<{ port: number; pid: number }> = []
      let pid = 0
      for (const line of r.stdout.split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1))
        else if (line.startsWith('n')) {
          const m = /[:.](\d+)$/.exec(line.slice(1))
          if (m && pid) out.push({ port: Number(m[1]), pid })
        }
      }
      return out
    },
    processCwd: async (pid) => {
      if (process.platform === 'win32') {
        // Windows 没有廉价的 cwd 查询；对账在 Windows 上只按端口池 + 租约判断，拿不到 cwd 的不杀。
        return undefined
      }
      const r = await runChild('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { timeoutMs: 10_000 })
      const line = r.stdout.split('\n').find((l) => l.startsWith('n'))
      return line ? line.slice(1).trim() || undefined : undefined
    },
    mkdir: async (path) => {
      await mkdir(path, { recursive: true })
    },
    exists: async (path) => {
      try {
        await access(path)
        return true
      } catch {
        return false
      }
    },
    removeFile: async (path) => {
      await rm(path, { force: true, recursive: false })
    },
    touch: async (path) => {
      await appendFile(path, '')
    },
    async httpOk(url, timeoutMs = 3000) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await fetch(url, { signal: controller.signal, redirect: 'manual' })
        return response.status >= 200 && response.status < 400
      } catch {
        return false
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
