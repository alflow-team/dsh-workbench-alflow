// 会话存在性检查（#157）：不物化 agent。
//
// 编排会话可达性探测原本走 `sessionController.resolveAgent`，而它会把冷会话重新物化成
// live agent —— 整个会话日志进入宿主堆（实测单个 main 会话 44,699 条事件 / 258 MB），
// 并且因为没人 `disposeOwned` 而一直常驻。探测只需要「这个会话还在不在」，DSH 的会话目录
// （`listSessions` / `filterSessions`）读的是持久化头信息，不创建 agent，也不拉日志。
//
// 一次列举覆盖整个目录并缓存一个 TTL：同一周期内所有候选都命中缓存，不再逐个列举。
// 宿主没有列举能力或列举失败时返回 undefined，调用方必须回退到原来的冷恢复探测。

export interface SessionRecordLike {
  header?: { id?: string } | undefined
  id?: string | undefined
  formatStatus?: string | undefined
}

export interface SessionDirectoryLike {
  filterSessions?(filters: Array<{ kind: 'id'; values: string[] }>): Promise<SessionRecordLike[]>
  listSessions?(): Promise<SessionRecordLike[]>
}

export interface SessionExistenceChecker {
  /**
   * true = 会话存在且格式可用；false = 目录里没有 / 格式不可用；
   * undefined = 宿主不支持列举或列举失败，调用方必须回退到冷恢复探测。
   */
  check(sessionId: string): Promise<boolean | undefined>
  /** 丢弃缓存（会话被删 / 重建后调用）。 */
  invalidate(): void
}

const recordId = (record: SessionRecordLike): string | undefined => record.header?.id ?? record.id
/** 目录里存在但格式不是 current 的会话，冷恢复同样会失败，按不可达处理。 */
const usable = (record: SessionRecordLike): boolean => !record.formatStatus || record.formatStatus === 'current'

export function createSessionExistenceChecker(options: {
  query: () => SessionDirectoryLike | undefined
  ttlMs?: number
  now?: () => number
  log?: (message: string) => void
}): SessionExistenceChecker {
  const now = options.now ?? (() => Date.now())
  const ttlMs = options.ttlMs ?? 30_000
  const log = options.log ?? (() => undefined)
  let known: Map<string, boolean> | undefined
  let listedAt = Number.NEGATIVE_INFINITY
  let inFlight: Promise<Map<string, boolean> | undefined> | undefined

  const list = async (): Promise<Map<string, boolean> | undefined> => {
    const query = options.query()
    let records: SessionRecordLike[] | undefined
    try {
      if (typeof query?.listSessions === 'function') records = await query.listSessions()
      else if (typeof query?.filterSessions === 'function') records = await query.filterSessions([])
    } catch (error) {
      log(`会话目录列举失败，回退冷恢复探测：${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
    if (!records) return undefined
    const next = new Map<string, boolean>()
    for (const record of records) {
      const id = recordId(record)
      if (id) next.set(id, usable(record))
    }
    known = next
    listedAt = now()
    return next
  }

  const refresh = async (): Promise<Map<string, boolean> | undefined> => {
    if (inFlight) return inFlight
    inFlight = list().finally(() => { inFlight = undefined })
    return inFlight
  }

  return {
    async check(sessionId) {
      if (!sessionId) return undefined
      const query = options.query()
      if (typeof query?.listSessions !== 'function' && typeof query?.filterSessions !== 'function') return undefined
      const fresh = known !== undefined && now() - listedAt < ttlMs
      const snapshot = fresh ? known : await refresh()
      if (!snapshot) return undefined
      return snapshot.get(sessionId) ?? false
    },
    invalidate() {
      known = undefined
      listedAt = Number.NEGATIVE_INFINITY
    },
  }
}
