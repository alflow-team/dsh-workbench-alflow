import { execFile, spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const NETWORK_PROTOCOLS = new Set(['http:', 'https:', 'ssh:', 'git:'])
const SCP_REMOTE = /^([^@\s/:]+)@([^:\s/]+):(.+)$/
const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/
const DEFAULT_REMOTE_GIT_TIMEOUT_MS = 4 * 60 * 60 * 1000
const MIN_CONFIGURED_REMOTE_GIT_TIMEOUT_MS = 30_000
const MAX_CONFIGURED_REMOTE_GIT_TIMEOUT_MS = 24 * 60 * 60 * 1000

export type GitProvider = 'github' | 'gitlab' | 'gitea' | 'other'

export interface RemoteProbe {
  ok: boolean
  url: string
  provider: GitProvider
  error?: string
}

function errorText(error: unknown): string {
  const e = error as { stderr?: string; stdout?: string; message?: string }
  return redactErrorText(e.stderr || e.stdout || e.message || String(error))
}

function redactErrorText(value: string): string {
  return value
    .trim()
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1***@')
    .replace(/([?&](?:token|access_token|auth|password|secret)=)[^&\s]+/gi, '$1***')
    .slice(0, 4000)
}

/** 大仓库可能包含多 GB 历史；默认给足完整 clone 时间，并允许部署侧按网络调整。 */
export function remoteGitTransferTimeoutMs(): number {
  const raw = Number(process.env.ALFLOW_GIT_TIMEOUT_MS)
  if (
    Number.isFinite(raw)
    && raw >= MIN_CONFIGURED_REMOTE_GIT_TIMEOUT_MS
    && raw <= MAX_CONFIGURED_REMOTE_GIT_TIMEOUT_MS
  ) {
    return Math.floor(raw)
  }
  return DEFAULT_REMOTE_GIT_TIMEOUT_MS
}

function abortError(signal?: AbortSignal): Error {
  const error = new Error(
    signal?.reason instanceof Error
      ? signal.reason.message
      : 'Git 远程操作已取消。',
  )
  error.name = 'AbortError'
  return error
}

function durationText(ms: number): string {
  if (ms < 1000) return `${ms} 毫秒`
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟`
  return `${Math.round(ms / 3_600_000)} 小时`
}

function killProcessTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (!pid) return
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    killer.unref()
    return
  }
  try {
    // detached 后子进程拥有独立进程组；负 PID 会连同 git-remote-https / index-pack 一起终止。
    process.kill(-pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      /* 已退出 */
    }
  }
}

async function runRemoteGit(
  args: string[],
  options: {
    env: NodeJS.ProcessEnv
    timeoutMs: number
    maxBuffer: number
    signal?: AbortSignal
  },
): Promise<{ stdout: string; stderr: string }> {
  if (options.signal?.aborted) throw abortError(options.signal)
  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', args, {
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let failure: Error | undefined
    let settled = false
    let forceKill: ReturnType<typeof setTimeout> | undefined

    const cleanup = () => {
      clearTimeout(timeout)
      if (forceKill) clearTimeout(forceKill)
      options.signal?.removeEventListener('abort', onAbort)
    }
    const failAndTerminate = (error: Error) => {
      if (failure) return
      failure = error
      killProcessTree(child, 'SIGTERM')
      forceKill = setTimeout(() => killProcessTree(child, 'SIGKILL'), 5_000)
      forceKill.unref?.()
    }
    const append = (current: string, chunk: Buffer, channel: 'stdout' | 'stderr') => {
      const next = current + chunk.toString('utf8')
      if (Buffer.byteLength(next) > options.maxBuffer) {
        failAndTerminate(new Error(`git ${channel} 输出超过 ${options.maxBuffer} 字节上限。`))
        return current
      }
      return next
    }
    const onAbort = () => failAndTerminate(abortError(options.signal))
    const timeout = setTimeout(
      () => failAndTerminate(new Error(`Git 远程操作超过 ${durationText(options.timeoutMs)}，已终止。`)),
      options.timeoutMs,
    )
    timeout.unref?.()
    options.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout.on('data', (chunk: Buffer) => {
      stdout = append(stdout, chunk, 'stdout')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = append(stderr, chunk, 'stderr')
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      cleanup()
      rejectPromise(error)
    })
    child.on('close', (code, closeSignal) => {
      if (settled) return
      settled = true
      cleanup()
      if (failure) {
        rejectPromise(failure)
        return
      }
      if (code === 0) {
        resolvePromise({ stdout, stderr })
        return
      }
      const detail = redactErrorText(
        stderr || stdout || `git ${args[0] || '命令'} 退出${closeSignal ? `（${closeSignal}）` : `，状态码 ${code}`}`,
      )
      rejectPromise(Object.assign(new Error(detail), {
        code: code ?? undefined,
        signal: closeSignal ?? undefined,
        stderr: redactErrorText(stderr),
        stdout: redactErrorText(stdout),
      }))
    })
  })
}

function remoteGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    ...(process.env.GIT_SSH_COMMAND ? {} : { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }),
  }
}

function trimRemotePath(value: string): string {
  return value.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/^\/+/, '')
}

function scpRemoteParts(value: string): { user: string; host: string; path: string } | undefined {
  if (WINDOWS_ABSOLUTE.test(value)) return undefined
  const match = SCP_REMOTE.exec(value)
  if (!match) return undefined
  return { user: match[1]!, host: match[2]!, path: match[3]! }
}

/**
 * 可移植的 Git 地址：网络协议或 SSH SCP 形式，且不带密码、token、query。
 * 本地路径 / file:// 只在本机有效，写进需要跨机器复用的配置里时别的机器用不了。
 */
export function portableRemoteUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  const scp = scpRemoteParts(value)
  if (scp) return `${scp.user}@${scp.host}:${scp.path.replace(/\/+$/, '')}`
  try {
    const parsed = new URL(value)
    if (!NETWORK_PROTOCOLS.has(parsed.protocol)) return undefined
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'git:') {
      parsed.username = ''
      parsed.password = ''
    } else if (parsed.protocol === 'ssh:') {
      parsed.password = ''
    }
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString().replace(/\/+$/, '')
  } catch {
    return undefined
  }
}

/**
 * 真正执行 clone 时额外允许本机 file:// 与绝对路径，便于同一台机器上的离线仓库和测试；
 * 它们不是可移植地址（portableRemoteUrl 会拒绝）。
 */
export function safeCloneSource(raw: string | undefined): string | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  const portable = portableRemoteUrl(value)
  if (portable) return portable
  if (value.startsWith('/') || WINDOWS_ABSOLUTE.test(value)) return value
  try {
    const parsed = new URL(value)
    if (
      parsed.protocol !== 'file:'
      || (parsed.hostname && parsed.hostname !== 'localhost')
      || parsed.username
      || parsed.password
      || parsed.search
      || parsed.hash
    ) {
      return undefined
    }
    return value
  } catch {
    return undefined
  }
}

/** 同一个仓库的不同合法写法等价；比较前同样移除凭据、query 和末尾 .git。 */
export function sameGitRemote(left: string | undefined, right: string | undefined): boolean {
  const key = (raw: string | undefined): string | undefined => {
    const value = safeCloneSource(raw)
    if (!value) return undefined
    if (value.startsWith('/') || WINDOWS_ABSOLUTE.test(value)) return `file://${resolve(value)}`
    const scp = scpRemoteParts(value)
    if (scp) {
      return `ssh://${scp.user}@${scp.host.toLowerCase()}/${trimRemotePath(scp.path)}`
    }
    try {
      const parsed = new URL(value)
      if (parsed.protocol === 'file:' || !NETWORK_PROTOCOLS.has(parsed.protocol)) {
        return value.replace(/\/+$/, '')
      }
      parsed.hostname = parsed.hostname.toLowerCase()
      parsed.search = ''
      parsed.hash = ''
      parsed.pathname = `/${trimRemotePath(parsed.pathname)}`
      return parsed.toString().replace(/\/+$/, '')
    } catch {
      return undefined
    }
  }
  const a = key(left)
  const b = key(right)
  return !!a && a === b
}

/** 从 Git 地址提取仓库目录名；只保留仓库 slug，不信任调用方传入的路径。 */
export function remoteRepositoryName(raw: string | undefined): string | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  const scp = scpRemoteParts(value)
  let pathname: string | undefined
  if (scp) pathname = scp.path
  else {
    try {
      const parsed = new URL(value)
      pathname = parsed.protocol === 'file:' ? decodeURIComponent(parsed.pathname) : parsed.pathname
    } catch {
      pathname = value
    }
  }
  const last = pathname?.replace(/\\/g, '/').split('/').filter(Boolean).at(-1)
  if (!last) return undefined
  let decoded = last
  try {
    decoded = decodeURIComponent(last)
  } catch {
    /* 保留原始 slug */
  }
  return decoded.replace(/\.git$/i, '') || undefined
}

/** 只按公开 host 推断平台；自建 Gitea 允许用户显式选择，不猜测私有域名。 */
export function detectProvider(url: string): GitProvider {
  const value = url.trim()
  const scp = scpRemoteParts(value)
  let host = scp?.host
  if (!host) {
    try {
      host = new URL(value).hostname
    } catch {
      const matched = /^(?:[^@\s/]+@)?([^:/\s]+):/.exec(value)
      host = matched?.[1]
    }
  }
  const normalized = host?.toLowerCase() ?? ''
  if (normalized === 'github.com' || normalized.startsWith('github.')) return 'github'
  if (normalized === 'gitlab.com' || normalized.startsWith('gitlab.')) return 'gitlab'
  if (normalized === 'gitea.com' || normalized.startsWith('gitea.')) return 'gitea'
  return 'other'
}

export async function detectRemote(repoPath: string): Promise<string | undefined> {
  try {
    const { stdout } = await run('git', ['remote', 'get-url', 'origin'], {
      cwd: repoPath,
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
    })
    return stdout.trim() || undefined
  } catch {
    return undefined
  }
}

export async function lsRemote(
  url: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<RemoteProbe> {
  try {
    await runRemoteGit(['ls-remote', '--heads', url], {
      env: remoteGitEnv(),
      maxBuffer: 4 * 1024 * 1024,
      timeoutMs: options.timeoutMs ?? 10_000,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    return { ok: true, url, provider: detectProvider(url) }
  } catch (error) {
    return { ok: false, url, provider: detectProvider(url), error: errorText(error) }
  }
}

export async function cloneRemote(
  url: string,
  path: string,
  options: { timeoutMs?: number; recurseSubmodules?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await runRemoteGit(
    ['clone', ...(options.recurseSubmodules === false ? [] : ['--recurse-submodules']), '--', url, path],
    {
      env: remoteGitEnv(),
      maxBuffer: 16 * 1024 * 1024,
      timeoutMs: options.timeoutMs ?? remoteGitTransferTimeoutMs(),
      ...(options.signal ? { signal: options.signal } : {}),
    },
  )
}
