import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNodeEnvRuntime, redactSecretValues, SERVICE_LOG_MAX_BYTES } from '../src/env/runtime'

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (!port) throw new Error('没有拿到测试端口')
  return port
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('等待条件超时')
}

describe('Node 环境运行期', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'alflow-runtime-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it.runIf(process.platform !== 'win32')('停止 detached shell 时同时结束子进程并释放端口', async () => {
    const port = await freePort()
    const script = join(root, 'service.cjs')
    await writeFile(
      script,
      [
        "const net = require('node:net')",
        `const server = net.createServer((socket) => socket.end('ok'))`,
        `server.listen(${port}, '127.0.0.1')`,
        'setInterval(() => undefined, 1000)',
      ].join('\n'),
    )
    const runtime = createNodeEnvRuntime()
    let pid = 0
    try {
      const started = await runtime.spawnShell(`${JSON.stringify(process.execPath)} ${JSON.stringify(script)}; :`, { cwd: root })
      pid = started.pid
      await waitFor(async () => !(await runtime.portFree(port)))
      expect(await runtime.portFree(port)).toBe(false)
      expect(await runtime.kill(pid)).toBe(true)
      await waitFor(() => runtime.portFree(port))
      expect(await runtime.portFree(port)).toBe(true)
    } finally {
      if (pid) await runtime.kill(pid).catch(() => false)
    }
  })

  it.runIf(process.platform !== 'win32')('后台服务启动失败时，stderr 会进入日志便于定位（标记不出现在命令头里：stdio 改回 ignore 必红）', async () => {
    const runtime = createNodeEnvRuntime()
    const logFile = join(root, 'service.log')
    // #9 R2-F2：旧用例把标记写在命令里，而日志头会写整条命令 → stdio 改回 ignore 也能过（假阳性）。
    // 现在标记在运行时拼出来：命令头里只有 BOOT_%s，日志里的 BOOT_FAIL 只能来自子进程 stderr。
    await runtime.spawnShell("printf 'BOOT_%s\\n' FAIL >&2; exit 7", { cwd: root, logFile })
    await waitFor(async () => (await readFile(logFile, 'utf8').catch(() => '')).includes('BOOT_FAIL'))
    const text = await readFile(logFile, 'utf8')
    expect(text).toContain('BOOT_FAIL')
    const header = text.split('\n').filter((line) => line.startsWith('#')).join('\n')
    expect(header).toContain('pid=unknown')
    expect(header).not.toContain('BOOT_FAIL')
  })

  it.runIf(process.platform !== 'win32')('服务日志文件 0600、目录 0700；历史 0644 文件与 0755 目录在下次启动时被收紧', async () => {
    const runtime = createNodeEnvRuntime()
    const dir = join(root, 'env', 'ticket-1')
    await mkdir(dir, { recursive: true })
    await chmod(dir, 0o755)
    const logFile = join(dir, 'service-web.log')
    await writeFile(logFile, '历史日志\n')
    await chmod(logFile, 0o644)
    await runtime.spawnShell('true', { cwd: root, logFile })
    expect((await stat(logFile)).mode & 0o777).toBe(0o600)
    expect((await stat(dir)).mode & 0o777).toBe(0o700)
    // 历史内容仍在（只收紧权限，不丢日志）。
    expect(await readFile(logFile, 'utf8')).toContain('历史日志')
  })

  it.runIf(process.platform !== 'win32')('日志头里的命令串先脱敏：已知密钥值不写进日志', async () => {
    const runtime = createNodeEnvRuntime()
    const logFile = join(root, 'service.log')
    const secret = 'sk-live-0123456789'
    await runtime.spawnShell(`true --token ${secret}`, { cwd: root, logFile, redact: [secret, 'dev', '', '1'] })
    const text = await readFile(logFile, 'utf8')
    expect(text).not.toContain(secret)
    expect(text).toContain('***')
    // 短值 / 空值不替换（否则日志会被替换得没法看）。
    expect(redactSecretValues('dev 1 --token sk-live-0123456789', [secret, 'dev', '', '1'])).toBe('dev 1 --token ***')
    expect(redactSecretValues('原样', undefined)).toBe('原样')
  })

  it.runIf(process.platform !== 'win32')('日志超过阈值时轮转一代：旧内容进 <log>.1，新文件从头写', async () => {
    const runtime = createNodeEnvRuntime()
    const logFile = join(root, 'service.log')
    await writeFile(logFile, 'x'.repeat(SERVICE_LOG_MAX_BYTES + 1))
    await runtime.spawnShell('true', { cwd: root, logFile })
    expect((await readFile(`${logFile}.1`, 'utf8')).length).toBe(SERVICE_LOG_MAX_BYTES + 1)
    const fresh = await readFile(logFile, 'utf8')
    expect(fresh).not.toContain('xxxx')
    expect(fresh).toContain('pid=unknown')
  })

  it('readText 只读文件尾部；不存在的文件返回 undefined（读取方负责脱敏）', async () => {
    const runtime = createNodeEnvRuntime()
    const file = join(root, 'tail.log')
    await writeFile(file, `head-${'y'.repeat(50)}-TAILMARK`)
    expect(await runtime.readText!(file, 8)).toBe('TAILMARK')
    expect(await runtime.readText!(file)).toContain('head-')
    expect(await runtime.readText!(join(root, 'missing.log'))).toBeUndefined()
  })
})
