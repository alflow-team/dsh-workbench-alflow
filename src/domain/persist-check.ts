// #102 · C：持久化回读（persistCheck）调度器。
// `record_release` / `move_ticket` 返回 persistCheck 提示（仅提示，不阻塞返回）；
// 宿主 afterMs（30s）后只读回读一次——状态回退到迁移前（fromStatus）才记 persist_lost warning 并重放本方写入。
// 回读到别的状态（不是 expected、也不是 fromStatus）= 票已被更新的合法流转推进 / 打回：只记 info，不重放。
import type { PersistCheckHint } from './types'

export const PERSIST_CHECK_AFTER_MS = 30_000

export interface PersistCheckTask {
  hint: PersistCheckHint
  /** 回读不一致时重放本方写入（只写本方字段；失败只告警）。 */
  replay: () => Promise<unknown>
}

export interface PersistCheckScheduler {
  schedule(task: PersistCheckTask): void
  dispose(): void
  /** 等所有已触发的回读 / 重放跑完（测试与清理用）。 */
  waitForIdle(): Promise<void>
}

export interface PersistCheckSchedulerDeps {
  /** 只读回读（只读，不写）。返回 undefined 表示票不存在。 */
  readStatus: (ticketId: string) => Promise<string | undefined> | string | undefined
  /** 不一致时写一条 persist_lost warning 活动。 */
  onPersistLost: (hint: PersistCheckHint, actualStatus: string | undefined) => Promise<void> | void
  /** 票已被更新的合法流转推进（回读既不是 expected 也不是 fromStatus）时记 info；不重放。 */
  onPersistSuperseded?: (hint: PersistCheckHint, actualStatus: string | undefined) => Promise<void> | void
  warn?: (message: string) => void
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export function createPersistCheckScheduler(deps: PersistCheckSchedulerDeps): PersistCheckScheduler {
  const pending = new Map<string, { timer: unknown }>()
  let disposed = false
  let inflight: Promise<void> = Promise.resolve()
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => {
    const timer = setTimeout(fn, ms)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    return timer
  })
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const warn = deps.warn ?? ((message: string) => console.warn(`[alflow-workbench] ${message}`))

  const run = async (task: PersistCheckTask): Promise<void> => {
    try {
      const actual = await deps.readStatus(task.hint.ticketId)
      if (actual === task.hint.expectedStatus) return
      // #102 审查 M1：只有回读回到「迁移前状态」才说明写入丢失（要告警 + 重放）。
      // 既不是 expected、也不是 fromStatus → 票已被别的合法流转推进 / 打回：只记 info，不重放、不告警。
      if (task.hint.fromStatus !== undefined && actual !== task.hint.fromStatus) {
        await deps.onPersistSuperseded?.(task.hint, actual)
        return
      }
      await deps.onPersistLost(task.hint, actual)
      try {
        await task.replay()
      } catch (error) {
        warn(`persist_lost 重放失败：${error instanceof Error ? error.message : String(error)}`)
      }
    } catch (error) {
      warn(`persistCheck 回读失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return {
    schedule(task) {
      if (disposed) return
      const key = task.hint.ticketId
      const previous = pending.get(key)
      if (previous) clearTimer(previous.timer)
      const timer = setTimer(() => {
        pending.delete(key)
        inflight = inflight.then(() => run(task)).catch(() => undefined)
      }, task.hint.afterMs)
      pending.set(key, { timer })
    },
    dispose() {
      disposed = true
      for (const entry of pending.values()) clearTimer(entry.timer)
      pending.clear()
    },
    waitForIdle: () => inflight,
  }
}
