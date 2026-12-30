// #142：仓库级合并锁（文件锁 + TTL，持有者周期心跳续期，崩溃自动过期）。
// 同一仓库同一时刻只允许一个合并 / 回滚 / 撤销操作；锁被占用时等待（默认最多 10 分钟，轮询 1.5s），
// 超时才返回 merge_lock_held（retryable）。
//
// 互斥不变量（代码审查 r1 B2/M2）：
//  - 取锁：完整内容先写唯一临时文件，再 hard-link 到锁路径（不存在时原子成功，已存在 → EEXIST），
//    不会出现「文件已创建但内容为空」的窗口；读不到完整 JSON 的锁按损坏锁处理。
//  - 心跳：读锁确认 token 仍是自己 → 写临时文件 → rename 原子替换（绝不原位截断，读者永远看到完整 JSON）。
//  - 回收过期锁：rename 到唯一 quarantine 路径再校验并删除（rename 是原子操作，多个回收者只有一个成功），
//    不会先 unlink 再被另一个回收者把新锁删掉。
//  - 释放：停止心跳定时器 → 等已发起的心跳结束 → 校验 token → rename 到 release 路径后删除；
//    已发起的心跳在 rename 前还会再校验 token，因此释放后锁不会被心跳复活。
import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ServiceError } from '../domain/service-error'

export const MERGE_LOCK_TTL_MS = 10 * 60_000
export const MERGE_LOCK_HEARTBEAT_MS = 30_000
export const MERGE_LOCK_WAIT_MS = 10 * 60_000
export const MERGE_LOCK_POLL_MS = 1_500
const LOCK_DIR = join(tmpdir(), 'alflow-merge-locks')

export interface MergeLockInfo {
  token: string
  ticketId: string
  ticketNumber?: number
  pid: number
  hostname: string
  acquiredAt: number
  heartbeatAt: number
  expiresAt: number
}

export interface MergeLockAcquireOptions {
  /** 等待锁释放的最长时间（默认 10 分钟）；超时返回 merge_lock_held。 */
  waitMs?: number
  /** 重试轮询间隔（默认 1.5s）。 */
  pollMs?: number
  /** 心跳间隔（默认 30s；测试可注入较小值）。 */
  heartbeatMs?: number
}

function lockFileFor(repoPath: string): string {
  const abs = resolve(repoPath)
  const digest = createHash('sha1').update(abs).digest('hex')
  return join(LOCK_DIR, `${digest}.lock`)
}

async function readLock(file: string): Promise<MergeLockInfo | undefined> {
  try {
    const raw = await readFile(file, 'utf8')
    const parsed = JSON.parse(raw) as Partial<MergeLockInfo>
    if (!parsed || typeof parsed.token !== 'string' || typeof parsed.expiresAt !== 'number') return undefined
    return parsed as MergeLockInfo
  } catch {
    return undefined
  }
}

const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms))

export interface MergeLockHandle {
  repoPath: string
  lockFile: string
  info: MergeLockInfo
  release: () => Promise<void>
}

function writeTempNear(file: string, token: string, payload: unknown, suffix: string): string {
  return `${file}.${token}.${suffix}.${randomUUID()}.tmp`
}

/** 写入完整的锁 JSON 到临时文件（调用方负责 link / rename / 清理）。 */
async function writeLockTemp(file: string, token: string, info: MergeLockInfo): Promise<string> {
  const tmp = writeTempNear(file, token, info, 'write')
  await writeFile(tmp, JSON.stringify(info), 'utf8')
  return tmp
}

/**
 * 回收一个已过期 / 损坏的锁：原子 rename 到 quarantine → 校验仍是过期锁 → 删除。
 * 若 rename 后读到的其实是新持有者的锁（竞态），尽力 link 回原位，绝不无条件 unlink 新锁。
 */
async function reclaimStaleLock(file: string, nowMs: number): Promise<void> {
  const quarantine = `${file}.quarantine.${randomUUID()}`
  try {
    await rename(file, quarantine)
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code === 'ENOENT') return
    throw error
  }
  const moved = await readLock(quarantine)
  const stale = !moved || moved.expiresAt <= nowMs
  if (stale) {
    await unlink(quarantine).catch(() => undefined)
    return
  }
  // 我们在读旧锁之后、rename 之前，新持有者刚好建了锁：把它放回去（link 是原子的，目标已存在则放弃）。
  try {
    await link(quarantine, file)
  } catch {
    // 目标已存在：说明又有新锁；保留它，只清理 quarantine，不能删掉别人的锁。
  }
  await unlink(quarantine).catch(() => undefined)
}

/**
 * 取仓库级合并锁。成功返回 handle（must release）。
 * 被有效持有者占用时等待（默认最多 waitMs=10 分钟，pollMs 轮询），超时抛 409 merge_lock_held
 * （details: retryable=true / expiresAt / holder）；过期锁自动回收（崩溃恢复）。
 */
export async function acquireMergeLock(
  repoPath: string,
  owner: { ticketId: string; ticketNumber?: number },
  now: () => number = () => Date.now(),
  ttlMs = MERGE_LOCK_TTL_MS,
  options: MergeLockAcquireOptions = {},
): Promise<MergeLockHandle> {
  await mkdir(LOCK_DIR, { recursive: true }).catch(() => undefined)
  const file = lockFileFor(repoPath)
  const token = randomUUID()
  const waitMs = Math.max(0, options.waitMs ?? MERGE_LOCK_WAIT_MS)
  const pollMs = Math.max(20, options.pollMs ?? MERGE_LOCK_POLL_MS)
  const heartbeatMs = Math.max(5, options.heartbeatMs ?? MERGE_LOCK_HEARTBEAT_MS)
  const startedAt = now()
  const deadline = startedAt + waitMs

  for (;;) {
    const at = now()
    const info: MergeLockInfo = {
      token,
      ticketId: owner.ticketId,
      ...(owner.ticketNumber !== undefined ? { ticketNumber: owner.ticketNumber } : {}),
      pid: process.pid,
      hostname: hostname(),
      acquiredAt: at,
      heartbeatAt: at,
      expiresAt: at + ttlMs,
    }
    const tmp = await writeLockTemp(file, token, info)
    try {
      // hard link 原子创建：成功 = 锁路径此前不存在，且文件内容完整；已存在 = EEXIST。
      await link(tmp, file)
    } catch (error) {
      const code = (error as { code?: string }).code
      await unlink(tmp).catch(() => undefined)
      if (code !== 'EEXIST') throw error
      const existing = await readLock(file)
      if (!existing || existing.expiresAt <= now()) {
        // 过期 / 损坏锁：rename 回收后立即重试（多个回收者只有一个成功，其余下一轮重新读锁）。
        await reclaimStaleLock(file, now())
        continue
      }
      if (now() >= deadline) {
        throw new ServiceError(
          `仓库正在被票 #${existing.ticketNumber ?? '?'} 合并（持有者 ${existing.hostname} pid=${existing.pid}，锁剩余 ${Math.max(0, Math.ceil((existing.expiresAt - now()) / 1000))} 秒）；已等待 ${Math.round((now() - startedAt) / 1000)} 秒，请稍后重试。`,
          409,
          'merge_lock_held',
          { retryable: true, expiresAt: existing.expiresAt, holderTicketId: existing.ticketId, waitedMs: now() - startedAt },
        )
      }
      // 在真实时间上小步轮询；用 now() 的测试注入时同样能推进 deadline。
      await sleep(Math.min(pollMs, Math.max(1, deadline - now())))
      continue
    }
    // 拿到锁：link 成功后删除临时文件（锁路径与临时文件指向同一 inode，删除临时文件名不影响锁）。
    await unlink(tmp).catch(() => undefined)

    let stopped = false
    let heartbeatInFlight: Promise<void> | undefined
    const timer = setInterval(() => {
      if (stopped || heartbeatInFlight) return
      heartbeatInFlight = (async () => {
        const current = await readLock(file)
        if (!current || current.token !== token) {
          // 锁已不属于自己（被回收 / 被替换）：停止续期，不再写锁。
          stopped = true
          clearInterval(timer)
          return
        }
        const beatAt = now()
        const next: MergeLockInfo = { ...info, heartbeatAt: beatAt, expiresAt: beatAt + ttlMs }
        const beatTmp = await writeLockTemp(file, token, next)
        try {
          if (stopped) return
          // rename 前再确认一次 token：释放 / 回收已发生时不覆盖新锁。
          const check = await readLock(file)
          if (!check || check.token !== token) {
            stopped = true
            clearInterval(timer)
            return
          }
          await rename(beatTmp, file)
          info.heartbeatAt = beatAt
          info.expiresAt = next.expiresAt
        } finally {
          await unlink(beatTmp).catch(() => undefined)
        }
      })()
        .catch(() => undefined)
        .finally(() => {
          heartbeatInFlight = undefined
        })
    }, heartbeatMs)
    timer.unref?.()
    return {
      repoPath: resolve(repoPath),
      lockFile: file,
      info,
      release: async () => {
        // 先停心跳并等已发起的心跳结束，再校验 token 后原子移走并删除（rename-then-unlink）。
        stopped = true
        clearInterval(timer)
        await heartbeatInFlight
        const current = await readLock(file)
        if (!current || current.token !== token) return
        const trash = `${file}.release.${token}.${randomUUID()}`
        try {
          await rename(file, trash)
        } catch {
          return
        }
        const moved = await readLock(trash)
        if (moved && moved.token !== token) {
          // 极端竞态：移走的不是自己的锁，尽力放回原位。
          await link(trash, file).catch(() => undefined)
        }
        await unlink(trash).catch(() => undefined)
      },
    }
  }
}

export interface WithMergeLocksOptions extends MergeLockAcquireOptions {}

/** 按固定顺序获取多个仓库的锁并执行；释放时逆序释放。 */
export async function withMergeLocks<T>(
  repoPaths: string[],
  owner: { ticketId: string; ticketNumber?: number },
  fn: () => Promise<T>,
  options: WithMergeLocksOptions = {},
): Promise<T> {
  const paths = Array.from(new Set(repoPaths.filter((p) => !!p).map((p) => resolve(p)))).sort()
  const handles: MergeLockHandle[] = []
  try {
    for (const path of paths) handles.push(await acquireMergeLock(path, owner, () => Date.now(), MERGE_LOCK_TTL_MS, options))
    return await fn()
  } finally {
    for (const handle of handles.reverse()) await handle.release().catch(() => undefined)
  }
}
