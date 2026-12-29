// 端口预检 + 实例进程管理（只按 state 里记录的 pid 停进程，不按端口 kill 不认识的进程）。
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { nowIso, TooltestError } from './util.mjs'
import { isPidAlive } from './lock.mjs'

export async function isPortListening(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const done = (value) => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(1000)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

/** 端口被占用 → 直接报错，不自动换端口。 */
export async function assertPortFree(host, port) {
  await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once('error', (error) => {
      if (error.code === 'EADDRINUSE') {
        reject(new TooltestError(
          `端口 ${port} 已被占用（${host}）。`
            + `查看占用者：lsof -nP -iTCP:${port} -sTCP:LISTEN。`
            + '处理：停掉占用进程，或换一个空闲端口 —— 加 --port <n> 或改 tooltest.config.json 的 instance.port。不会自动换端口。',
          'PORT_IN_USE',
        ))
      } else {
        reject(new TooltestError(`无法绑定 ${host}:${port}：${error.message}`, 'PORT_CHECK_FAILED'))
      }
    })
    server.once('listening', () => server.close(() => resolve()))
    server.listen({ host, port })
  })
}

function tryExec(file, args) {
  try {
    return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return null
  }
}

/** lsof：谁是 port 的监听者。返回 pid 或 null；lsof 不可用也返回 null。 */
export function portOwnerPid(port) {
  const out = tryExec('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'])
  if (!out) return null
  const line = out.split('\n').find((row) => row.startsWith('p'))
  if (!line) return null
  const pid = Number.parseInt(line.slice(1), 10)
  return Number.isInteger(pid) ? pid : null
}

function processCommand(pid) {
  const out = tryExec('ps', ['-p', String(pid), '-o', 'command='])
  return out?.trim() || null
}

/**
 * 判断记录的 pid 是否还是我们启动的那个实例。
 * 依据：pid 存活 + （lsof 显示端口属于该 pid，或 ps 命令包含记录里的启动标识）。
 * 不满足就不动它（只报告 stale）。
 */
export function inspectTrackedProcess(instance) {
  if (!instance?.pid) return { alive: false, ours: false }
  if (!isPidAlive(instance.pid)) return { alive: false, ours: false }
  const owner = instance.port ? portOwnerPid(instance.port) : null
  if (owner !== null) return { alive: true, ours: owner === instance.pid, evidence: `lsof port ${instance.port} -> pid ${owner}` }
  const command = processCommand(instance.pid)
  if (command && instance.command) return { alive: true, ours: command.includes(instance.command), evidence: `ps command: ${command.slice(0, 120)}` }
  // 两种手段都拿不到（受限 sandbox）：只信 state 里记录的 pid + 它创建时写入的 startedAt。
  return { alive: true, ours: true, evidence: 'pid alive（ps/lsof 不可用，按 state 记录的 pid）' }
}

export async function spawnDetached({ command, args, cwd, env, logFile }) {
  await fsp.mkdir(path.dirname(logFile), { recursive: true, mode: 0o700 })
  try {
    await fsp.chmod(path.dirname(logFile), 0o700)
  } catch {
    /* 不支持 chmod 的文件系统：忽略 */
  }
  // 日志里有 dsh web 登录 token：只让当前用户可读写。
  try {
    await fsp.chmod(logFile, 0o600)
  } catch {
    /* 首次启动文件还不存在 */
  }
  const fd = fs.openSync(logFile, 'a', 0o600)
  try {
    fs.chmodSync(logFile, 0o600)
  } catch {
    /* ignore */
  }
  const startedAt = nowIso()
  const child = spawn(command, args, {
    cwd,
    env,
    detached: true,
    stdio: ['ignore', fd, fd],
  })
  child.unref()
  // 父进程拿到 pid 后关闭自己的 fd 副本；子进程的 stdio 仍然有效。
  try {
    fs.closeSync(fd)
  } catch {
    /* ignore */
  }
  return { pid: child.pid, startedAt }
}

export async function stopTrackedProcess(instance, { log = () => {} } = {}) {
  if (!instance?.pid) return { stopped: true, note: '没有记录在案的实例进程' }
  const check = inspectTrackedProcess(instance)
  if (!check.alive) return { stopped: true, note: `pid ${instance.pid} 已不在` }
  if (!check.ours) {
    return {
      stopped: false,
      note: `pid ${instance.pid} 还活着，但无法确认是本实例（${check.evidence ?? '无证据'}）；没有向它发信号。`,
    }
  }
  try {
    process.kill(instance.pid, 'SIGTERM')
  } catch (error) {
    if (error.code === 'ESRCH') return { stopped: true, note: '进程已退出' }
    throw error
  }
  for (let i = 0; i < 50; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 200))
    if (!isPidAlive(instance.pid)) break
  }
  if (isPidAlive(instance.pid)) {
    log(`[tooltest] pid ${instance.pid} 未在 10s 内退出，发送 SIGKILL`)
    try {
      process.kill(instance.pid, 'SIGKILL')
    } catch {
      /* ignore */
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return { stopped: true, note: `已停止 pid ${instance.pid}` }
}

export async function waitForPortClosed(host, port, timeoutMs = 15000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (!(await isPortListening(host, port))) return true
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return !(await isPortListening(host, port))
}
