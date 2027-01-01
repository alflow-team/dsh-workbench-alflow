// #159：文档卡片打开状态控制器——置 / 清 loading、同 href 防重入、切票守卫。
// 置 loading 是同步回调，先于任何一次打开调用；详情页与单测共用这一个 seam（不依赖 React / DOM，打开实现由 run 注入）。
import type { OpenDocItem, OpenDocOutcome } from './open'

export interface DocOpenRunInput<T extends OpenDocItem> {
  ticketId: string
  href: string
  item: T
  forceExternal?: boolean
}

export interface DocOpenControllerDeps<T extends OpenDocItem> {
  /** 真正发起打开（详情页传 openDocHref）。 */
  run: (input: DocOpenRunInput<T>) => Promise<OpenDocOutcome>
  /** loading 集合变化（每次给出新 Set；详情页直接 setState）。 */
  onLoading: (loading: ReadonlySet<string>) => void
  /** 已置 loading、尚未调用 run 时同步回调（详情页清掉旧反馈）。 */
  onStart?: (ticketId: string, item: T) => void
  /** run 返回且仍是同一张票时回调（详情页写成功 / 失败反馈）。 */
  onOutcome?: (ticketId: string, item: T, outcome: OpenDocOutcome) => void
}

export interface DocOpenController<T extends OpenDocItem> {
  /** 当前票变化：清空 loading（旧票迟到的结果不会再写新票）。 */
  setTicket(ticketId: string): void
  isCurrent(ticketId: string): boolean
  loadingHrefs(): ReadonlySet<string>
  /** 打开一个条目；同 href 加载中 / deleted 直接忽略并返回 undefined。 */
  open(ticketId: string, item: T, forceExternal?: boolean): Promise<OpenDocOutcome | undefined>
}

function failedOutcome(error: unknown): OpenDocOutcome {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return { ok: false, failure: { code: 'open_failed', text: `打开失败：${message.trim() || '未知错误'}`, retryable: true } }
}

export function createDocOpenController<T extends OpenDocItem = OpenDocItem>(
  deps: DocOpenControllerDeps<T>,
): DocOpenController<T> {
  let currentTicket: string | null = null
  const loading = new Set<string>()
  const emit = () => deps.onLoading(new Set(loading))
  const controller: DocOpenController<T> = {
    setTicket(ticketId) {
      if (currentTicket === ticketId) return
      currentTicket = ticketId
      if (loading.size > 0) {
        loading.clear()
        emit()
      }
    },
    isCurrent: (ticketId) => currentTicket === ticketId,
    loadingHrefs: () => new Set(loading),
    async open(ticketId, item, forceExternal = false) {
      if (item.change === 'deleted') return undefined
      if (currentTicket !== ticketId) controller.setTicket(ticketId)
      if (loading.has(item.href)) return undefined
      // 同步顺序：置 loading → 清旧反馈（onStart）→ 发起打开。
      loading.add(item.href)
      emit()
      deps.onStart?.(ticketId, item)
      let outcome: OpenDocOutcome
      try {
        outcome = await deps.run({
          ticketId,
          href: item.href,
          item,
          ...(forceExternal ? { forceExternal: true } : {}),
        })
      } catch (error) {
        outcome = failedOutcome(error)
      }
      // 切票后迟到的结果不写新票反馈、不动新票 loading（setTicket 已清空旧集合）。
      if (controller.isCurrent(ticketId)) {
        try {
          deps.onOutcome?.(ticketId, item, outcome)
        } finally {
          loading.delete(item.href)
          emit()
        }
      }
      return outcome
    },
  }
  return controller
}
