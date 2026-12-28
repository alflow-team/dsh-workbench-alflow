// 节点轮次（详情「执行记录」）：最新一轮在 nodeSessions，被新一轮取代的在 nodeHistory。
// nodeHistory 出现之前就被覆盖掉的轮次（老票），按活动流里的派发记录找回：
// 活动文本里有 agentName（= 平台 subagent 的 name），拿它查父会话 catalog 得到 sessionId，再记进 nodeHistory。
import type { Activity, NodeRound, NodeSessionRef, Ticket } from '../domain/types'
import { listChildCatalog, matchChildByDispatch, type CatalogSources } from './child-session'
import { agentIsRunning } from './platform-services'

/** 详情里的一轮：引用 + 是否当前最新一轮。 */
export interface NodeRoundView extends NodeSessionRef {
  nodeId: string
  latest: boolean
  /** 宿主 agents 里还常驻 = 真在跑；false = 会话已经不在了（没回写结果）；undefined = 还没绑定会话。 */
  live?: boolean
  remote?: boolean
  deviceId?: string
  deviceName?: string
}

/** 活动流里的一条派发记录：`派发节点 <nodeId> 第 N 轮（<agentName>）`。 */
export interface DispatchRecord {
  nodeId: string
  round: number
  agentName: string
  at: number
}

const DISPATCH_RE = /^派发节点 (\S+) 第 (\d+) 轮（(.+)）$/

export function parseDispatchActivity(a: Activity): DispatchRecord | undefined {
  const to = a.to
  if (a.type !== 'dispatch' || !to) return undefined
  const m = DISPATCH_RE.exec(a.text.trim())
  if (!m) return undefined
  return { nodeId: to, round: Number(m[2]), agentName: m[3] ?? '', at: a.at }
}

/** 当前票全部轮次（历史 + 最新），按开始时间排。 */
export function roundViews(ticket: Ticket): NodeRoundView[] {
  const out: NodeRoundView[] = []
  for (const h of ticket.nodeHistory ?? []) out.push({ ...h, latest: false })
  for (const [nodeId, ref] of Object.entries(ticket.nodeSessions ?? {})) out.push({ ...ref, nodeId, latest: true })
  return out.sort((a, b) => a.startedAt - b.startedAt || a.round - b.round)
}

/**
 * 轮次视图 + 真实存活：只看 finishedAt 会把「子代理已经没了但没回写」的一轮当成运行中
 * （Harness 重启、一次性子代理跑完、崩溃都会这样）。live 以宿主 agents 为准。
 */
export function roundsWithLiveness(ticket: Ticket, agents?: { get(id: string): unknown }): NodeRoundView[] {
  return roundViews(ticket).map((r) => (r.sessionId
    ? { ...r, live: agents ? agentIsRunning(agents.get(r.sessionId)) : undefined }
    : r))
}

/**
 * 把执行记录（executionRecords）合并成可展示的轮次：
 * - 只有执行记录、没有本地 nodeSessions 时也能形成“第 N 轮”；
 * - 同一轮已有引用时只补记录里的设备信息，不复制成两轮；
 * - 运行中的 `live` 只信实时状态，避免轮次在本地被误判成仍在运行。
 */
export function mergeExecutionRecordRounds(input: {
  rounds: NodeRoundView[]
  ticket: Pick<Ticket, 'id' | 'status' | 'executionRecords' | 'remoteExecutionStatus' | 'executionDeviceId'>
  activities?: Activity[]
  localDeviceId?: string
}): NodeRoundView[] {
  const byKey = new Map<string, NodeRoundView>()
  for (const round of input.rounds) byKey.set(`${round.nodeId}:${round.round}`, { ...round })
  const remoteStatus = input.ticket.remoteExecutionStatus
  const readAt = (nodeId: string, round: number): number => {
    const records = (input.ticket.executionRecords ?? []).filter((record) => (
      (record.nodeId ?? input.ticket.status) === nodeId &&
      (record.round ?? 1) === round
    ))
    return records.sort((left, right) => left.at - right.at)[0]?.at ?? 0
  }
  for (const record of input.ticket.executionRecords ?? []) {
    const nodeId = record.nodeId ?? input.ticket.status
    const round = record.round ?? 1
    const key = `${nodeId}:${round}`
    let view = byKey.get(key)
    if (!view) {
      const startedAt = readAt(nodeId, round) || record.at
      const settled = (input.activities ?? [])
        .filter((activity) => activity.type === 'result' && activity.nodeId === nodeId && activity.at >= startedAt)
        .filter((activity) => activity.round === undefined || activity.round === round)
        .sort((left, right) => right.at - left.at)[0]
      let agentName = '执行记录'
      let remote = false
      let live: boolean | undefined
      view = {
        nodeId,
        round,
        agentName,
        sessionId: '',
        startedAt,
        ...(settled
          ? {
              finishedAt: settled.at,
              summary: settled.text.replace(/^\[兜底\] ?/, '').replace(/^\[[^\]]*\] ?/, ''),
            }
          : {}),
        latest: false,
        remote,
        ...(record.sourceDeviceId ? { deviceId: record.sourceDeviceId } : {}),
        ...(record.sourceDeviceName ? { deviceName: record.sourceDeviceName } : {}),
        ...(live === undefined ? {} : { live }),
      }
      byKey.set(key, view)
    } else {
      if (record.sourceDeviceId) {
        view.deviceId = view.deviceId ?? record.sourceDeviceId
        if (input.localDeviceId && record.sourceDeviceId !== input.localDeviceId) view.remote = true
      }
      if (record.sourceDeviceName && !view.deviceName) view.deviceName = record.sourceDeviceName
    }
  }
  const rounds = [...byKey.values()]
  const latestByNode = new Map<string, number>()
  for (const round of rounds) {
    latestByNode.set(round.nodeId, Math.max(latestByNode.get(round.nodeId) ?? -1, round.round))
  }
  return rounds
    .map((round) => ({ ...round, latest: round.round === latestByNode.get(round.nodeId) }))
    .sort((left, right) => left.startedAt - right.startedAt || left.round - right.round)
}

/** 活动流里有派发记录、但 nodeSessions / nodeHistory 里都没有的轮次（老票被覆盖掉的）。 */
export function missingRounds(ticket: Ticket, activities: Activity[]): DispatchRecord[] {
  const known = new Set<string>()
  for (const h of ticket.nodeHistory ?? []) known.add(`${h.nodeId}:${h.round}`)
  for (const [nodeId, ref] of Object.entries(ticket.nodeSessions ?? {})) known.add(`${nodeId}:${ref.round}`)
  const out: DispatchRecord[] = []
  for (const a of activities) {
    if (a.ticketId !== ticket.id) continue
    const rec = parseDispatchActivity(a)
    if (rec && !known.has(`${rec.nodeId}:${rec.round}`)) out.push(rec)
  }
  return out.sort((a, b) => a.at - b.at)
}

/**
 * 某一轮的结算：该轮派发之后、同节点下一轮派发之前的最后一条 result 活动。
 * 摘要去掉 `[completed/pass]` / `[兜底]` 前缀；找不到就是没回写（被打断或被新一轮取代）。
 */
export function settlementFor(activities: Activity[], rec: DispatchRecord): { finishedAt: number; summary: string } | undefined {
  const dispatches = activities
    .filter((a) => a.type === 'dispatch' && a.to === rec.nodeId)
    .map(parseDispatchActivity)
    .filter((d): d is DispatchRecord => !!d)
  const next = dispatches.find((d) => d.at > rec.at)
  const results = activities.filter((a) => a.type === 'result' && a.from === rec.nodeId && a.at >= rec.at && (!next || a.at < next.at))
  const last = results.at(-1)
  if (!last) return undefined
  return { finishedAt: last.at, summary: last.text.replace(/^\[兜底\] ?/, '').replace(/^\[[^\]]*\] ?/, '') }
}

/** 所有票已经引用的子会话 id（nodeSessions + nodeHistory）：找回老票时不能把它们再分配给别的轮次。 */
export function knownSessionIds(tickets: Ticket[]): Set<string> {
  const out = new Set<string>()
  for (const t of tickets) {
    for (const r of Object.values(t.nodeSessions ?? {})) if (r.sessionId) out.add(r.sessionId)
    for (const r of t.nodeHistory ?? []) if (r.sessionId) out.add(r.sessionId)
  }
  return out
}

/**
 * 老票找回：缺失的轮次到父会话的 subagent catalog 里按派发时间找子会话（名字不可靠，见 matchChildByDispatch），
 * 找到就记进 nodeHistory。返回找回的条数。
 */
export async function backfillRounds(input: {
  ticket: Ticket
  activities: Activity[]
  sources: CatalogSources
  /** 其它票已引用的 sessionId；不传则只排除本票自己的。 */
  taken?: Iterable<string>
  remember: (round: NodeRound) => Promise<unknown>
}): Promise<number> {
  const { ticket, activities, sources, remember } = input
  if (!ticket.sessionId) return 0
  const taken = new Set(input.taken ?? [])
  for (const r of Object.values(ticket.nodeSessions ?? {})) if (r.sessionId) taken.add(r.sessionId)
  for (const r of ticket.nodeHistory ?? []) if (r.sessionId) taken.add(r.sessionId)
  const children = await listChildCatalog(ticket.sessionId, sources)
  let found = 0
  for (const rec of missingRounds(ticket, activities)) {
    const real = matchChildByDispatch(rec, children, taken)
    if (!real) continue
    taken.add(real)
    const settled = settlementFor(activities, rec)
    await remember({ nodeId: rec.nodeId, agentName: rec.agentName, sessionId: real, startedAt: rec.at, round: rec.round, ...(settled ?? {}) })
    found++
  }
  return found
}
