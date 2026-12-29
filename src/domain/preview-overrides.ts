// #74 D 段（#42 PRD D1–D4）：从 activity.mainOverride.bypassed 派生「预览类 override」计数。
//
// 无状态：不新增持久计数器，任何设备从活动流都能重算出同一个数（跨设备也能对上）。
import type { Activity } from './types'

/** D3：同票预览类 override 达到这个次数就提示「环境模板可能配错了」。常量，不做项目级配置项。 */
export const ENV_OVERRIDE_HINT_THRESHOLD = 2

/**
 * D1 计数口径：bypassed 里含 `preview_not_current` / `functional_test_not_current` / `preview_*`
 * 的 main override。`functional_test_not_passed` 不在 PRD 列出的口径里，不计。
 */
export function isPreviewOverrideCode(code: string): boolean {
  return code === 'preview_not_current' || code === 'functional_test_not_current' || code.startsWith('preview_')
}

/** 取出预览类 bypassed 代码（去重、保持出现顺序）。 */
export function previewOverrideCodes(bypassed: readonly string[] | undefined): string[] {
  if (!bypassed?.length) return []
  const out: string[] = []
  for (const code of bypassed) {
    if (isPreviewOverrideCode(code) && !out.includes(code)) out.push(code)
  }
  return out
}

/** 单票聚合结果：{count, lastAt, codes}。 */
export interface PreviewOverrideSummary {
  count: number
  lastAt?: number
  codes: string[]
}

type OverrideActivity = Pick<Activity, 'ticketId' | 'type' | 'at' | 'mainOverride'>

/**
 * 按票聚合预览类 override。
 *
 * 只统计 `type === 'transition'`（D1 说「... 的 transition」）：同一次 main 覆盖流转还会写
 * acceptance / release / merge 活动，它们带的是同一份 bypassed，不能再计一次。
 */
export function previewOverrideSummaries(activities: readonly OverrideActivity[]): Map<string, PreviewOverrideSummary> {
  const out = new Map<string, PreviewOverrideSummary>()
  for (const activity of activities) {
    if (activity.type !== 'transition' || !activity.ticketId) continue
    const codes = previewOverrideCodes(activity.mainOverride?.bypassed)
    if (!codes.length) continue
    const prev = out.get(activity.ticketId)
    out.set(activity.ticketId, {
      count: (prev?.count ?? 0) + 1,
      lastAt: Math.max(prev?.lastAt ?? 0, activity.at) || activity.at,
      codes: [...new Set([...(prev?.codes ?? []), ...codes])],
    })
  }
  return out
}

/** 单票的预览类 override 统计；没有命中时返回 count=0。 */
export function previewOverrideSummary(activities: readonly OverrideActivity[], ticketId: string): PreviewOverrideSummary {
  let count = 0
  let lastAt = 0
  const codes: string[] = []
  for (const activity of activities) {
    if (activity.type !== 'transition' || activity.ticketId !== ticketId) continue
    const matched = previewOverrideCodes(activity.mainOverride?.bypassed)
    if (!matched.length) continue
    count += 1
    lastAt = Math.max(lastAt, activity.at)
    for (const code of matched) if (!codes.includes(code)) codes.push(code)
  }
  return { count, ...(count ? { lastAt } : {}), codes }
}
