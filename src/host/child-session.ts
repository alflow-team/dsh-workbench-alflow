// 子代理 id 解析（03 §10 已知坑）：
// Desktop 的 subagent 工具返回 {kind:'continuable', subagentId}，subagentId 是 startContinuable 给的短名
// （如 "cr-node"），不是平台 sessionId；sessionQuery.readSurface / subagents.interruptByParent 只认 sessionId。
// 真机：M4 pm-req-review 与 M11 cr-node 回放都因此 500，interrupt 对短名返回 accepted:true 但实际不中断。
// 短名只出现在父会话原始日志的 subagent/catalog 事件里（data.name；catalog 投影只剩 label），
// 所以按 sessionQuery.readSession(parent) 读原始事件解析；subagents.listChildren 只能按 id/label 命中，作补充。

export interface ChildCatalogEntry {
  id: string
  label?: string
  name?: string
  /** 子会话的创建时间（原始日志事件的 time / 投影里的 childCreatedAt）；老票按派发时间找回轮次要用。 */
  at?: number
}

export interface ChildCatalogListSource {
  listChildren?(parentSessionId: string): Promise<ChildCatalogEntry[]>
}

export interface SurfaceSource {
  readSurface(sessionId: string): Promise<unknown>
}

export interface RawLogSource {
  readSession?(sessionId: string): Promise<{
    events: Array<{ type: string; time?: number; data?: { childId?: string; label?: string; name?: string; childCreatedAt?: number; createdAt?: number } }>
  }>
}

export interface CatalogSources {
  query?: RawLogSource
  subagents?: ChildCatalogListSource
}

/** 父会话的全部 direct child：catalog 投影（id/label）+ 原始 subagent/catalog 事件（id/label/name），按 id 去重。 */
export async function listChildCatalog(parentSessionId: string | undefined, sources: CatalogSources): Promise<ChildCatalogEntry[]> {
  if (!parentSessionId) return []
  const out: ChildCatalogEntry[] = []
  if (sources.subagents?.listChildren) {
    try {
      for (const entry of await sources.subagents.listChildren(parentSessionId)) {
        const raw = entry as ChildCatalogEntry & { childCreatedAt?: unknown; createdAt?: unknown }
        out.push({ ...entry, at: timeOf(raw) })
      }
    } catch {}
  }
  if (sources.query?.readSession) {
    try {
      const log = await sources.query.readSession(parentSessionId)
      for (const event of log.events) {
        if (event.type !== 'subagent/catalog' || !event.data?.childId) continue
        out.push({ id: event.data.childId, label: event.data.label, name: event.data.name, at: timeOf(event.data) ?? event.time })
      }
    } catch {}
  }
  const byId = new Map<string, ChildCatalogEntry>()
  for (const entry of out) {
    const prev = byId.get(entry.id)
    if (!prev) byId.set(entry.id, entry)
    else byId.set(entry.id, { ...prev, label: entry.label ?? prev.label, name: entry.name ?? prev.name, at: entry.at ?? prev.at })
  }
  return [...byId.values()]
}

function timeOf(value: { childCreatedAt?: unknown; createdAt?: unknown }): number | undefined {
  const v = typeof value.childCreatedAt === 'number' ? value.childCreatedAt : value.createdAt
  return typeof v === 'number' ? v : undefined
}

/**
 * 老票找回用：一条派发记录 → 子会话 id。main 给子代理起的名字是自由文本（dev-fe-node / cr-addlist…），不等于 agentName，
 * 所以按时间对：派发活动写下的时刻之后最近创建的那个子会话（真机：派发后 6–10ms）。名字恰好等于 agentName 时直接用。
 * taken = 已经归属别处（任何票的 nodeSessions / nodeHistory）的 sessionId，避免抢别的票的子会话。
 */
export function matchChildByDispatch(rec: { at: number; agentName: string }, children: ChildCatalogEntry[], taken: Set<string>): string | undefined {
  const free = children.filter((c) => !taken.has(c.id))
  const named = free.find((c) => c.name === rec.agentName)
  if (named) return named.id
  let best: { id: string; diff: number } | undefined
  for (const c of free) {
    if (typeof c.at !== 'number') continue
    const diff = c.at - rec.at
    if (diff < -5000 || diff > 180_000) continue
    if (!best || diff < best.diff) best = { id: c.id, diff }
  }
  return best?.id
}

/** 在父会话 catalog 里按 id / 短名 / label 找子代理的真实 sessionId。 */
export async function resolveChildByCatalog(
  child: string,
  parentSessionId: string | undefined,
  sources: CatalogSources | undefined,
): Promise<string | undefined> {
  if (!child || !parentSessionId || !sources) return undefined
  const children = await listChildCatalog(parentSessionId, sources)
  return (
    children.find((c) => c.id === child)?.id ??
    children.find((c) => c.name === child)?.id ??
    children.find((c) => c.label === child)?.id
  )
}

/**
 * 读子代理会话表层：存的是 label 时 readSurface 会失败，这时按 catalog 解析成 sessionId 再读一次。
 * resolvedFromLabel=true 表示调用方应把 resolvedId 回写，下次直接命中。
 */
export async function readChildSurface(input: {
  child: string
  parentSessionId?: string
  query?: SurfaceSource
  subagents?: ChildCatalogListSource
}): Promise<{ sessionId: string; surface: unknown; resolvedFromLabel: boolean }> {
  const { child, parentSessionId, query, subagents } = input
  if (!query?.readSurface) throw new Error('宿主没有提供 sessionQuery。')
  try {
    return { sessionId: child, surface: await query.readSurface(child), resolvedFromLabel: false }
  } catch (first) {
    const real = await resolveChildByCatalog(child, parentSessionId, {
      query: typeof (query as unknown as RawLogSource).readSession === 'function' ? (query as unknown as RawLogSource) : undefined,
      subagents,
    })
    if (!real || real === child) throw first
    return { sessionId: real, surface: await query.readSurface(real), resolvedFromLabel: true }
  }
}
