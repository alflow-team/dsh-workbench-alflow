// AlFlow 自己冷恢复出来的 agent 租约（#157）。
//
// `sessionController.resolveAgent(sessionId)` 会把持久化会话重新物化成 live agent：
// 整个会话日志（实测单个 main 会话 44,699 条事件 / 258 MB）随之进入宿主堆。物化它的
// 控制器会持有一把 handle，只有 `disposeOwned(sessionId)` 能放掉；AlFlow 之前从不释放，
// 于是「探测过 / 恢复过」的会话一直常驻，宿主堆只涨不落。
//
// 这里登记「由 AlFlow 物化」的会话，供内存压力下按 LRU 释放：
//   - 只释放 AlFlow 自己物化（owned）、当前没有活动租约（active === 0）且宿主确认空闲的 agent；
//   - 释放走宿主 `disposeOwned`，它只处理本控制器持有的 handle，不会碰别人的 agent；
//   - 常规路径不释放，只有内存调节器进入 elevated / critical 时才由调用方触发。

export type AgentLeasePurpose = 'probe' | 'recovery' | 'work'

export interface AgentLeaseEntry {
  sessionId: string
  purpose: AgentLeasePurpose
  /** AlFlow 是否是把它从冷会话物化成 live agent 的那一方。 */
  owned: boolean
  /** 正在进行的操作数；> 0 时一律不释放。 */
  active: number
  firstAt: number
  lastAt: number
}

export interface AgentLeaseRegistry {
  /**
   * 登记一次使用。`materialized` 表示这次调用把冷会话物化成了 live agent。
   * 返回释放函数（幂等），操作结束必须调用。
   */
  acquire(sessionId: string, purpose: AgentLeasePurpose, options?: { materialized?: boolean }): () => void
  /** 标记最近使用时间（用于 LRU 排序）。 */
  touch(sessionId: string): void
  entries(): AgentLeaseEntry[]
  size(): number
  /** 忘掉一条记录（agent 已不在 / 不再由 AlFlow 持有）。 */
  forget(sessionId: string): void
  /**
   * 压力下释放：按最近使用时间从旧到新，释放 owned、active === 0 且 isIdle 的 agent，
   * 最多保留 maxKeep 个。dispose 返回 false（宿主不认这把 handle）时同样忘掉记录。
   */
  releaseIdle(options: {
    maxKeep: number
    isIdle: (sessionId: string) => boolean
    dispose: (sessionId: string) => Promise<boolean>
  }): Promise<string[]>
}

export function createAgentLeaseRegistry(options: { now?: () => number } = {}): AgentLeaseRegistry {
  const now = options.now ?? (() => Date.now())
  const entries = new Map<string, AgentLeaseEntry>()

  const ensure = (sessionId: string, purpose: AgentLeasePurpose, materialized: boolean): AgentLeaseEntry => {
    const at = now()
    const existing = entries.get(sessionId)
    if (existing) {
      existing.lastAt = at
      existing.purpose = purpose
      if (materialized) existing.owned = true
      return existing
    }
    const entry: AgentLeaseEntry = { sessionId, purpose, owned: materialized, active: 0, firstAt: at, lastAt: at }
    entries.set(sessionId, entry)
    return entry
  }

  return {
    acquire(sessionId, purpose, acquireOptions) {
      if (!sessionId) return () => undefined
      const entry = ensure(sessionId, purpose, acquireOptions?.materialized === true)
      entry.active += 1
      let released = false
      return () => {
        if (released) return
        released = true
        const current = entries.get(sessionId)
        if (!current) return
        current.active = Math.max(0, current.active - 1)
        current.lastAt = now()
      }
    },
    touch(sessionId) {
      const entry = entries.get(sessionId)
      if (entry) entry.lastAt = now()
    },
    entries: () => [...entries.values()].map((entry) => ({ ...entry })),
    size: () => entries.size,
    forget(sessionId) {
      entries.delete(sessionId)
    },
    async releaseIdle({ maxKeep, isIdle, dispose }) {
      const candidates = [...entries.values()]
        .filter((entry) => entry.owned && entry.active === 0)
        .sort((a, b) => b.lastAt - a.lastAt)
      const released: string[] = []
      let kept = 0
      for (const entry of candidates) {
        if (kept < maxKeep) {
          if (isIdle(entry.sessionId)) kept += 1
          continue
        }
        if (!isIdle(entry.sessionId)) continue
        let disposed = false
        try {
          disposed = await dispose(entry.sessionId)
        } catch {
          // 释放失败（宿主拒绝 / 正在收尾）就保留记录，下一轮再试。
          continue
        }
        entries.delete(entry.sessionId)
        if (disposed) released.push(entry.sessionId)
      }
      return released
    },
  }
}

/**
 * #157：释放冷恢复 agent 的能力探测。
 *
 * 宿主把 `disposeOwned` 放在 sessionController 内部的 agent 控制器上
 * （`sessionController.agents.disposeOwned`，实测 DSH Desktop 0.16.0 / Harness 0.3.0），
 * 也有版本可能直接挂在 sessionController 上。两者都取不到时返回 undefined：
 * 压力清扫只丢 AlFlow 自己的缓存，不释放 agent（释放不了就不能假装释放）。
 */
export interface DisposableControllerLike {
  disposeOwned?(sessionId: string): Promise<boolean>
  agents?: { disposeOwned?(sessionId: string): Promise<boolean> }
}

export function pickDisposeOwned(
  controller: DisposableControllerLike | undefined,
): ((sessionId: string) => Promise<boolean>) | undefined {
  if (typeof controller?.disposeOwned === 'function') {
    const dispose = controller.disposeOwned.bind(controller)
    return (sessionId) => dispose(sessionId)
  }
  const inner = controller?.agents
  if (typeof inner?.disposeOwned === 'function') {
    const dispose = inner.disposeOwned.bind(inner)
    return (sessionId) => dispose(sessionId)
  }
  return undefined
}
