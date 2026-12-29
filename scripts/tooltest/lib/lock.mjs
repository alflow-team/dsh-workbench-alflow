// 变更操作串行锁：同一时刻只允许一个 up/deploy/rollback/snapshot/clean。
import fsp from 'node:fs/promises'
import path from 'node:path'
import { nowIso, TooltestError, secureDir } from './util.mjs'

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * 获取 <stateDir>/lock.json。用 O_EXCL 创建，避免两个进程同时进来。
 * 只有持有者 pid 已死（或锁文件损坏）才视为残留锁自动回收。
 * pid 存活但锁很旧 → 仍拒绝：长操作（build / verify / pack）可能超过任何固定超时，不能按时间抢锁。
 */
export async function acquireLock(ctx, { command } = {}) {
  const file = path.join(ctx.paths.stateDir, 'lock.json')
  await secureDir(ctx.paths.stateDir)
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const payload = JSON.stringify({ pid: process.pid, command, token, startedAt: nowIso() })

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const handle = await fsp.open(file, 'wx', 0o600)
      await handle.writeFile(payload, 'utf8')
      await handle.close()
      return async () => {
        try {
          const current = JSON.parse(await fsp.readFile(file, 'utf8'))
          if (current.token === token) await fsp.rm(file, { force: true })
        } catch {
          /* 锁文件已不存在或损坏：不影响本次结束 */
        }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let holder = null
      try {
        holder = JSON.parse(await fsp.readFile(file, 'utf8'))
      } catch {
        holder = null
      }
      const alive = holder ? isPidAlive(holder.pid) : false
      const stale = !holder || !alive
      if (!stale) {
        const ageMs = holder.startedAt ? Date.now() - Date.parse(holder.startedAt) : NaN
        const ageNote = Number.isFinite(ageMs) ? `，已运行 ${Math.max(0, Math.round(ageMs / 60000))} 分钟` : ''
        throw new TooltestError(
          `另一个 tooltest 变更操作正在进行（pid=${holder.pid}, command=${holder.command ?? '?'}, `
            + `startedAt=${holder.startedAt}${ageNote}）。锁不会因超时自动回收；等它结束后重试。`
            + `确认该 pid 已不再执行 tooltest 后可手动删除锁文件：${file}`,
          'LOCKED',
        )
      }
      ctx.warn(`[tooltest] 回收残留锁（pid=${holder?.pid ?? '?'} 已不在）：${file}`)
      await fsp.rm(file, { force: true })
    }
  }
  throw new TooltestError(`无法获取 tooltest 锁：${file}`, 'LOCKED')
}
