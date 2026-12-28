// 项目环境初始化：worktree 创建后按 setupCommands 执行，per-worktree 完成标记，secrets 走 .env + 子进程环境。
// 参考技术方案_项目环境配置系统 §5.1/§5.2，个人版差异：没有 daemon，setup 由 host 直接跑；
// 平台拉起的子代理无法注入进程环境，secrets 通过 worktree/.env 提供，上下文只带 key 名。

import { exec, execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const runText = promisify(exec)

export const SETUP_COMMAND_TIMEOUT_MS = 10 * 60 * 1000
const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'requirements.txt', 'Pipfile.lock', 'poetry.lock', 'go.mod', 'Cargo.lock']
const LOG_TAIL = 2000

export class SetupError extends Error {
  constructor(message: string, readonly code = 'setup_failed', readonly status =  422) {
    super(message)
    this.name = 'SetupError'
  }
}

export interface SetupResult {
  skipped: boolean
  hash: string
  ok: boolean
  results: { cmd: string; ok: boolean; exitCode: number | null; durationMs: number; tail: string }[]
  marker: string
}

const tail = (s: string) => (s.length > LOG_TAIL ? `…${s.slice(-LOG_TAIL)}` : s)

/** setupHash = SHA256(命令拼接 + lockfile 内容)，前 16 位；lockfile 变化 → 新标记 → 重跑。 */
export async function setupHash(worktreePath: string, commands: string[]): Promise<string> {
  const h = createHash('sha256')
  h.update(commands.join('\n'))
  for (const name of LOCKFILES) {
    try {
      h.update(name)
      h.update(await readFile(join(worktreePath, name)))
    } catch {
      /* 无此 lockfile */
    }
  }
  return h.digest('hex').slice(0, 16)
}

export function markerPath(root: string, projectId: string, worktreePath: string, hash: string): string {
  return join(root, 'setup-done', projectId, basename(worktreePath), hash)
}

/**
 * 在 worktree 里顺序执行 setupCommands。标记存在 → 跳过。
 * 任一失败 → ok=false 并返回摘要（调用方决定是否标 setupFailed），不抛错中断。
 */
export async function runSetup(input: {
  root: string
  projectId: string
  worktreePath: string
  commands: string[]
  env: NodeJS.ProcessEnv
}): Promise<SetupResult> {
  const { root, projectId, worktreePath, commands, env } = input
  const hash = await setupHash(worktreePath, commands)
  const marker = markerPath(root, projectId, worktreePath, hash)
  if (await exists(marker)) return { skipped: true, hash, ok: true, results: [], marker }

  const results: SetupResult['results'] = []
  let ok = true
  for (const cmd of commands) {
    const t0 = Date.now()
    try {
      const { stdout, stderr } = await runText(cmd, {
        cwd: worktreePath,
        env,
        timeout: SETUP_COMMAND_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      })
      results.push({ cmd, ok: true, exitCode: 0, durationMs: Date.now() - t0, tail: tail(`${stdout}${stderr}`.trim()) })
    } catch (error) {
      ok = false
      const e = error as { code?: number | string; stdout?: string; stderr?: string; killed?: boolean; message?: string }
      const exitCode = typeof e.code === 'number' ? e.code : null
      const out = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim()
      results.push({
        cmd,
        ok: false,
        exitCode,
        durationMs: Date.now() - t0,
        tail: tail(e.killed ? `超时（>${SETUP_COMMAND_TIMEOUT_MS / 60_000}min）` : out || e.message || 'unknown'),
      })
      break
    }
  }
  if (ok) {
    await mkdir(join(marker, '..'), { recursive: true })
    await writeFile(marker, `${new Date().toISOString()}\n`, 'utf8')
  }
  return { skipped: false, hash, ok, results, marker }
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p)
    return true
  } catch {
    return false
  }
}

/**
 * 写 worktree/.env（0600）。若 .env 已是指向别处的 symlink，先 unlink 再新建，绝不跟随写入
 * （恶意仓库可提交 `.env -> ~/.zshrc`）。返回是否覆盖了已跟踪文件的提示。
 */
export async function writeEnvFile(worktreePath: string, secrets: Record<string, string>): Promise<{ written: number; tracked: boolean }> {
  const file = join(worktreePath, '.env')
  let tracked = false
  try {
    const st = await lstat(file)
    if (st.isSymbolicLink()) await unlink(file)
  } catch {
    /* 不存在 */
  }
  try {
    const { stdout } = await run('git', ['ls-files', '--error-unmatch', '.env'], { cwd: worktreePath })
    tracked = stdout.trim().length > 0
  } catch {
    tracked = false
  }
  const body = Object.entries(secrets)
    .map(([k, v]) => `${k}=${JSON.stringify(String(v))}`)
    .join('\n')
  await writeFile(file, body.length ? `${body}\n` : '', { mode: 0o600 })
  return { written: Object.keys(secrets).length, tracked }
}

/** 创建共享缓存目录（per-project），供 setup 与节点会话复用。 */
export async function ensureSharedCache(root: string, projectId: string): Promise<string> {
  const dir = join(root, 'cache', projectId)
  await mkdir(dir, { recursive: true })
  return dir
}
