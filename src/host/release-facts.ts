// #102 · C：发版事实对账（只读校验 + 自动回写，不加门禁）。
// - 对 release-flow 已上线 / 已 done 的发版票查公网事实源：插件票查 update.json（version / sha256），
//   站点票查项目 delivery 目标的版本端点，文档票只记 docs-only（无公网产物）。
// - 观测版本匹配 → 写 releaseVerification（matchedAt）→ 自动对装车成员 record_release；
// - 不匹配 → 只写 mismatch + 活动流 warning，不回写，等下一轮定时器重试；
// - 任何失败只告警，不拒绝、不抛错、不阻塞主流程。
import type { WorkbenchService } from '../domain/service'
import type { Project, Store, Ticket, TicketReleaseVerification } from '../domain/types'
import { expectedReleaseVersion, isDocsOnlyReleaseTicket, versionsMatch } from '../domain/release-verification'
import { isAwaitingRelease, isReleaseTicket } from '../domain/completion'
import { DEFAULT_WORKBENCH_UPDATE_FEED } from '../runtime/auto-update'

const PROBE_TIMEOUT_MS = 8000

/** #114 B3：发版事实对账间隔 —— 60s（#102）→ 5min（历史 done 票已跳过，在途票才探测）。 */
export const RELEASE_FACTS_INTERVAL_MS = 5 * 60_000

export interface ReleaseFactsDeps {
  service: WorkbenchService
  fetchImpl?: typeof fetch
  now?: () => number
  feedUrl?: string
  log?: (message: string) => void
  warn?: (message: string) => void
  /** 只对账这一张发版票（record_deploy 钩子用）；不给 = 全部候选发版票。 */
  ticketId?: string
  /** 版本匹配后是否自动 record_release；默认 true。 */
  autoRecordRelease?: boolean
}

export interface ReleaseFactsSummary {
  checked: number
  matched: number
  mismatch: number
  skipped: number
  autoRecorded: number
  errors: number
}

interface ObservedFacts {
  version?: string
  sha?: string
  source: string
  detail?: string
}

function joinUrl(base: string, path?: string): string {
  if (!path) return base
  if (/^https?:\/\//i.test(path)) return path
  return `${base.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`
}

function versionFromJson(text: string): { version?: string; commit?: string } {
  try {
    const value = JSON.parse(text) as Record<string, unknown>
    const pick = (keys: string[]): string | undefined => {
      for (const key of keys) {
        const raw = value[key]
        if (typeof raw === 'string' && raw.trim()) return raw.trim().slice(0, 120)
      }
      return undefined
    }
    return {
      // #102 审查 L2：name 不能当版本；buildId 只当 commit 候选。
      version: pick(['version', 'versionName']),
      commit: pick(['commit', 'gitCommit', 'sha', 'revision', 'buildId']),
    }
  } catch {
    return {}
  }
}

async function fetchJson(fetchImpl: typeof fetch, url: string): Promise<{ ok: boolean; status: number; text: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
  try {
    // S1（安全审查 r1）：与 service.ts fetchText 对齐，禁止跟随重定向（盲 GET SSRF 面）
    const response = await fetchImpl(url, { signal: controller.signal, headers: { accept: 'application/json' }, redirect: 'manual' })
    const text = await response.text()
    return { ok: response.ok, status: response.status, text: text.slice(0, 200_000) }
  } finally {
    clearTimeout(timer)
  }
}

async function probePluginFeed(fetchImpl: typeof fetch, feedUrl: string): Promise<ObservedFacts> {
  const result = await fetchJson(fetchImpl, feedUrl)
  if (!result.ok) throw new Error(`update.json HTTP ${result.status}`)
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(result.text) as Record<string, unknown>
  } catch {
    throw new Error('update.json 不是合法 JSON')
  }
  return {
    version: typeof raw.version === 'string' ? raw.version.trim() : undefined,
    sha: typeof raw.sha256 === 'string' ? raw.sha256.trim() : undefined,
    source: feedUrl,
  }
}

/** 站点票：用项目 delivery 的 web/backend 目标的版本端点（与 verifyDeliveryTarget 同一套 url + versionPath）。 */
async function probeSiteTargets(fetchImpl: typeof fetch, project: Project | undefined): Promise<ObservedFacts | undefined> {
  const targets = (project?.delivery?.targets ?? []).filter((target) =>
    (target.kind === 'web' || target.kind === 'backend') && !!target.url && (!!target.versionPath || !!target.healthPath))
  if (!targets.length) return undefined
  let lastDetail = ''
  for (const target of targets) {
    if (target.versionPath) {
      const url = joinUrl(target.url!, target.versionPath)
      try {
        const result = await fetchJson(fetchImpl, url)
        if (!result.ok) { lastDetail = `${url} HTTP ${result.status}`; continue }
        const parsed = versionFromJson(result.text)
        if (parsed.version) {
          return { version: parsed.version, ...(parsed.commit ? { sha: parsed.commit } : {}), source: url }
        }
        lastDetail = `${url} 没有版本号`
      } catch (error) {
        lastDetail = `${url} 请求失败：${error instanceof Error ? error.message : String(error)}`
      }
      continue
    }
    if (target.healthPath) {
      const url = joinUrl(target.url!, target.healthPath)
      try {
        const result = await fetchJson(fetchImpl, url)
        lastDetail = result.ok ? `${url} 健康检查正常，但没有版本端点` : `${url} HTTP ${result.status}`
      } catch (error) {
        lastDetail = `${url} 请求失败：${error instanceof Error ? error.message : String(error)}`
      }
    }
  }
  return { source: 'site', detail: lastDetail || '站点版本端点没有可用结果' }
}

export type ReleaseArtifactKind = 'plugin' | 'site' | 'docs-only'

export function releaseArtifactKind(ticket: Ticket, project: Project | undefined): ReleaseArtifactKind {
  if (isDocsOnlyReleaseTicket(ticket)) return 'docs-only'
  if (/^site-/i.test(ticket.completion?.version ?? '') || /官网|站点/.test(ticket.title)) return 'site'
  if ((project?.delivery?.targets ?? []).some((target) =>
    (target.kind === 'web' || target.kind === 'backend') && !!target.url && (!!target.versionPath || !!target.healthPath))) return 'site'
  return 'plugin'
}

/** 进入当前节点（待发版）的时间：最近一次 transition 活动的 at，没有活动回落 createdAt。 */
function enteredAwaitingReleaseAt(state: Pick<Store, 'activities'>, ticket: Ticket): number {
  let at = 0
  for (const activity of state.activities) {
    if (activity.ticketId === ticket.id && activity.type === 'transition' && activity.to === ticket.status) {
      at = Math.max(at, activity.at)
    }
  }
  return at || ticket.createdAt
}

/**
 * 装车成员：与这张发版票已经关联过的成员，加上同项目里「待发版」节点的父任务票。
 * #102 审查 B1：还要早于这张发版票上线（deployedAt / completion.at / releaseRecord.at / matchedAt）之前
 * 就已进入「待发版」——之后才进入的票属于下一班车，不能被回写成旧版本。
 * （当前数据模型没有独立的装车成员清单字段；这是最保守、可回退的推导，只用于自动回写。）
 */
export function releaseMemberTicketIds(state: Pick<Store, 'tickets' | 'activities'>, releaseTicket: Ticket): string[] {
  const ids = new Set<string>()
  const cutoff = releaseTicket.deployedAt
    ?? releaseTicket.completion?.at
    ?? releaseTicket.releaseRecord?.at
    ?? releaseTicket.releaseVerification?.matchedAt
    ?? releaseTicket.updatedAt
  for (const ticket of state.tickets) {
    if (ticket.id === releaseTicket.id || ticket.projectId !== releaseTicket.projectId || ticket.archived) continue
    if (ticket.parentId) continue
    const linked = ticket.releaseRecord?.releaseTicketId === releaseTicket.id
      || ticket.completion?.releaseTicketId === releaseTicket.id
    if (linked) { ids.add(ticket.id); continue }
    if (!isAwaitingRelease(ticket)) continue
    if (enteredAwaitingReleaseAt(state, ticket) > cutoff) continue
    ids.add(ticket.id)
  }
  return [...ids]
}

/** 已完成对账闭环的发版票不再每轮探测（#102 审查 M2）：docs-only 或已自动回写成功。 */
function releaseFactsSettled(ticket: Ticket): boolean {
  const verification = ticket.releaseVerification
  if (!verification) return false
  if (verification.docsOnly === true) return true
  return verification.autoRecordedAt !== undefined
}

function candidateReleaseTickets(state: Pick<Store, 'tickets' | 'workflows'>, ticketId?: string): Ticket[] {
  return state.tickets.filter((ticket) =>
    // #161：发版身份按模板 kind==='release' 派生（迁移副本 / 任意新 id 的发版模板同样对账），不再看固定 templateId。
    isReleaseTicket(ticket, state.workflows)
    && !ticket.archived
    // #114 B1：只对在途发版票（stocking / pending-release / production-deploy / production-smoke 等）
    // 对账。done / cancelled 是终态：历史发版票不再复核（否则 mismatch 永远 true → 每轮重写票面
    // → updatedAt 变 → outbox 永不空、两台设备互相写互相拉）。
    && ticket.status !== 'done'
    && ticket.status !== 'cancelled'
    && !releaseFactsSettled(ticket)
    && (!ticketId || ticket.id === ticketId))
}

const releaseFactsInFlight = new WeakSet<WorkbenchService>()

/** #102 审查 M2：同一 service 的上一轮还没跑完时不重叠启动（下一轮 60s 定时器会再做）。 */
export async function runReleaseFactsReconciliation(deps: ReleaseFactsDeps): Promise<ReleaseFactsSummary> {
  if (releaseFactsInFlight.has(deps.service)) {
    return { checked: 0, matched: 0, mismatch: 0, skipped: 0, autoRecorded: 0, errors: 0 }
  }
  releaseFactsInFlight.add(deps.service)
  try {
    return await reconcileReleaseFacts(deps)
  } finally {
    releaseFactsInFlight.delete(deps.service)
  }
}

async function reconcileReleaseFacts(deps: ReleaseFactsDeps): Promise<ReleaseFactsSummary> {
  const now = deps.now ?? (() => Date.now())
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const feedUrl = deps.feedUrl ?? DEFAULT_WORKBENCH_UPDATE_FEED
  const summary: ReleaseFactsSummary = { checked: 0, matched: 0, mismatch: 0, skipped: 0, autoRecorded: 0, errors: 0 }
  if (typeof fetchImpl !== 'function') return summary
  const log = deps.log ?? ((message: string) => console.info(message))
  const { state } = await deps.service.snapshot()
  const tickets = candidateReleaseTickets(state, deps.ticketId)
  if (!tickets.length) return summary

  // #102 审查 M2：同一轮里插件 feed 只拉一次；站点按项目复用同一版本端点。
  let feedProbePromise: Promise<ObservedFacts> | undefined
  const feedProbe = (): Promise<ObservedFacts> => (feedProbePromise ??= probePluginFeed(fetchImpl, feedUrl))
  const siteProbes = new Map<string, Promise<ObservedFacts | undefined>>()
  const siteProbe = (project: Project | undefined): Promise<ObservedFacts | undefined> => {
    const key = project?.id ?? ''
    let promise = siteProbes.get(key)
    if (!promise) {
      promise = probeSiteTargets(fetchImpl, project)
      siteProbes.set(key, promise)
    }
    return promise
  }

  for (const ticket of tickets) {
    summary.checked += 1
    const expected = expectedReleaseVersion(ticket)
    if (!expected) {
      summary.skipped += 1
      await deps.service.recordReleaseVerification(ticket.id, { checkedAt: now(), detail: '发版票没有可解析的期望版本' }, { replaceOutcome: true })
      continue
    }
    const project = state.projects.find((p) => p.id === ticket.projectId)
    const kind = releaseArtifactKind(ticket, project)
    if (kind === 'docs-only') {
      summary.skipped += 1
      await deps.service.recordReleaseVerification(ticket.id, {
        expectedVersion: expected,
        checkedAt: now(),
        docsOnly: true,
        detail: 'docs-only 无公网产物',
      }, { replaceOutcome: true })
      continue
    }

    let observed: ObservedFacts | undefined
    try {
      observed = kind === 'site'
        ? await siteProbe(project)
        : await feedProbe()
    } catch (error) {
      summary.errors += 1
      await deps.service.recordReleaseVerification(ticket.id, {
        expectedVersion: expected,
        checkedAt: now(),
        detail: `对账请求失败（只告警）：${error instanceof Error ? error.message : String(error)}`.slice(0, 1000),
      }, { replaceOutcome: true })
      continue
    }
    if (!observed?.version) {
      summary.skipped += 1
      await deps.service.recordReleaseVerification(ticket.id, {
        expectedVersion: expected,
        checkedAt: now(),
        source: observed?.source ?? (kind === 'site' ? 'site' : feedUrl),
        detail: observed?.detail ?? '事实源没有版本号（跳过）',
      }, { replaceOutcome: true })
      continue
    }

    const matched = versionsMatch(expected, observed.version)
    const verification: TicketReleaseVerification = {
      expectedVersion: expected,
      observedVersion: observed.version,
      ...(observed.sha ? { observedSha: observed.sha } : {}),
      ...(matched ? { matchedAt: now() } : {}),
      ...(matched ? {} : { mismatch: true }),
      checkedAt: now(),
      source: observed.source,
      ...(observed.detail ? { detail: observed.detail } : {}),
    }
    if (matched) summary.matched += 1
    else summary.mismatch += 1
    // N1（代码审查 r3）：无装车成员时只写一次并安置（autoRecordedAt），避免每轮双写 + 永不安置
    const members = matched && deps.autoRecordRelease !== false && !ticket.releaseVerification?.autoRecordedAt ? releaseMemberTicketIds(state, ticket) : []
    if (matched && deps.autoRecordRelease !== false && !ticket.releaseVerification?.autoRecordedAt && !members.length) {
      await deps.service.recordReleaseVerification(ticket.id, { ...verification, autoRecordedAt: now(), detail: `${verification.detail ? `${verification.detail}；` : ''}匹配但无装车成员，已安置` }, { replaceOutcome: true })
      summary.matched += 1
      continue
    }
    await deps.service.recordReleaseVerification(ticket.id, verification, { replaceOutcome: true })

    if (!matched || deps.autoRecordRelease === false) continue
    if (ticket.releaseVerification?.autoRecordedAt) continue
    if (!members.length) continue
    try {
      const result = await deps.service.recordReleaseCompletion({
        releaseTicketId: ticket.id,
        version: expected,
        ticketIds: members,
        actor: 'host',
      })
      if (result.updated.length) {
        summary.autoRecorded += 1
        await deps.service.recordReleaseVerification(ticket.id, { ...verification, autoRecordedAt: now() })
      } else {
        await deps.service.recordReleaseVerification(ticket.id, { ...verification, autoRecordError: 'record_release 未写入任何成员票（见返回 failed）' })
      }
    } catch (error) {
      summary.errors += 1
      await deps.service.recordReleaseVerification(ticket.id, {
        ...verification,
        autoRecordError: `自动 record_release 失败（只告警）：${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
      })
    }
  }
  if (summary.matched > 0 || summary.mismatch > 0 || summary.errors > 0) {
    log(`[alflow-workbench] 发版事实对账：checked=${summary.checked} matched=${summary.matched} mismatch=${summary.mismatch} skipped=${summary.skipped} autoRecorded=${summary.autoRecorded} errors=${summary.errors}`)
  }
  return summary
}
