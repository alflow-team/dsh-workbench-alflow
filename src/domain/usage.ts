// 轮次 token 用量：字段按「已上报的最大值」合并。同一轮可能被 fallback、main、
// 节点子会话各回写一次，取最大值不会重复计数，也不会被一次空上报清零。
import type { RoundUsage } from './types'

export function mergeUsage(a?: RoundUsage, b?: RoundUsage): RoundUsage | undefined {
  if (!a && !b) return undefined
  const max = (x?: number, y?: number) => Math.max(x ?? 0, y ?? 0)
  const merged: RoundUsage = {
    inputTokens: max(a?.inputTokens, b?.inputTokens),
    outputTokens: max(a?.outputTokens, b?.outputTokens),
    cacheReadTokens: max(a?.cacheReadTokens, b?.cacheReadTokens),
    cacheWriteTokens: max(a?.cacheWriteTokens, b?.cacheWriteTokens),
    reasoningTokens: max(a?.reasoningTokens, b?.reasoningTokens),
    totalTokens: max(a?.totalTokens, b?.totalTokens),
  }
  for (const key of Object.keys(merged) as Array<keyof RoundUsage>) {
    if (!merged[key]) delete merged[key]
  }
  return Object.keys(merged).length ? merged : undefined
}

/** 同一轮内多次模型请求的用量相加（每条 assistant/message 只上报自己那一次）。 */
export function addUsage(a: RoundUsage | undefined, b: RoundUsage | undefined): RoundUsage | undefined {
  if (!a && !b) return undefined
  const sum = (x?: number, y?: number) => {
    const v = (x ?? 0) + (y ?? 0)
    return v > 0 ? v : undefined
  }
  const out: RoundUsage = {
    inputTokens: sum(a?.inputTokens, b?.inputTokens),
    outputTokens: sum(a?.outputTokens, b?.outputTokens),
    cacheReadTokens: sum(a?.cacheReadTokens, b?.cacheReadTokens),
    cacheWriteTokens: sum(a?.cacheWriteTokens, b?.cacheWriteTokens),
    reasoningTokens: sum(a?.reasoningTokens, b?.reasoningTokens),
    totalTokens: sum(a?.totalTokens, b?.totalTokens),
  }
  for (const key of Object.keys(out) as Array<keyof RoundUsage>) {
    if (!out[key]) delete out[key]
  }
  return Object.keys(out).length ? out : undefined
}
