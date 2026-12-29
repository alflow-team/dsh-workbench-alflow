// 任务轨迹分页：默认只渲染最近一页，更早的执行记录 / 轮次按需加载，避免长票一次渲染几百张卡片。
export const TRACE_PAGE_SIZE = 20

export interface TracePage<T> {
  visible: T[]
  hidden: number
  nextLimit: number
}

/** 当前页实际渲染的行数：永远不超过总数，也不少于第一页。 */
export function tracePageLimit(requested: number, total: number): number {
  const safeRequested = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : TRACE_PAGE_SIZE
  return Math.min(total, Math.max(TRACE_PAGE_SIZE, safeRequested))
}

export function tracePage<T>(rows: readonly T[], limit: number): TracePage<T> {
  const effective = tracePageLimit(limit, rows.length)
  return {
    visible: rows.slice(0, effective),
    hidden: Math.max(0, rows.length - effective),
    nextLimit: effective + TRACE_PAGE_SIZE,
  }
}

/** 导航到某个轮次时，把那一行也纳入渲染范围（否则「展开并滚动」会找不到卡片）。 */
export function traceLimitForIndex(index: number, current: number): number {
  if (index < 0) return current
  return Math.max(current, index + 1)
}
