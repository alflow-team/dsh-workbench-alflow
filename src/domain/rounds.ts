// #102 · A：被取代轮次的「已关闭」口径。
// PRD D1：state 保持 superseded（不改 settled、不写 resultStatus / verdict / summary），
// 只补 finishedAt / settledAt（缺省 = supersededAt）；纯函数，幂等。
import type { NodeSessionRef, Ticket } from './types'

/** 标记一轮被取代，并同时关闭它（finishedAt / settledAt = supersededAt）。 */
export function markRoundSuperseded(ref: NodeSessionRef, at: number): void {
  if (!ref.supersededAt) ref.supersededAt = at
  ref.state = 'superseded'
  if (!ref.finishedAt) ref.finishedAt = ref.supersededAt
  if (!ref.settledAt) ref.settledAt = ref.finishedAt
}

/** 存量回填：已有 supersededAt 但缺 finishedAt / settledAt 的轮次，幂等补齐。 */
export function settleSupersededRound(ref: NodeSessionRef): boolean {
  if (!ref.supersededAt) return false
  let changed = false
  if (!ref.finishedAt) {
    ref.finishedAt = ref.supersededAt
    changed = true
  }
  if (!ref.settledAt) {
    ref.settledAt = ref.finishedAt
    changed = true
  }
  return changed
}

/** 票对象进入 store 的统一入口（本地加载 / 远端合并）调用：nodeSessions + nodeHistory 一起回填。 */
export function settleSupersededRounds(ticket: Pick<Ticket, 'nodeSessions' | 'nodeHistory'>): boolean {
  let changed = false
  for (const ref of Object.values(ticket.nodeSessions ?? {})) {
    if (settleSupersededRound(ref)) changed = true
  }
  for (const ref of ticket.nodeHistory ?? []) {
    if (settleSupersededRound(ref)) changed = true
  }
  return changed
}
