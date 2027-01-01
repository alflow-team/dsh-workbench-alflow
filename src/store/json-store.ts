// 分片 JSON 存储（格式 2，M12-A）：index.json（项目 / 模板 / 角色 / 收件箱 / 项目级活动 + revision）
// + tickets/<id>.json（票 + 该票的活动）。单票写只重写自己的文件；revision CAS 与单写者队列语义不变；
// /api/alflow/state 仍返回完整状态（客户端不改）。旧的 state.json 启动时自动迁移（见 migrateLegacy）。
// 整库快照在 <root>/backups/<时间戳>/，恢复走二次确认。模式参考已验证可用的 dsh-workbench-project-console/dsh/store.js。

import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  AGENT_MESSAGE_KINDS,
  normalizeDispatchQueueAlertAfterMs,
  normalizeHeldReleaseMs,
  normalizeDiskWarnBytes,
  normalizeEnvReconcileMode,
  normalizeOrchestratorOrphanAfterMs,
  normalizeOrchestratorProbeIntervalMs,
  normalizeUnboundRoundExpireMs,
  normalizeWorktreeRetentionDays,
  type Activity,
  type AgentMessageKind,
  type DiskUsageCandidate,
  type DiskUsagePayload,
  type ExecMode,
  type InboxEvent,
  type InboxType,
  type ModeApplication,
  type Project,
  type Store,
  type SyncTombstone,
  type Ticket,
  type TaskEvidence,
  type TaskRuntimeSnapshot,
  type WorkObligation,
} from '../domain/types'
import { normalizeMaxConcurrentDispatches } from '../domain/rate-limit'
import { remotePreviewIsHttpUrl } from '../domain/remote-preview'
import { isAiIntervention, type AiDecisionRecord, type BlockedAttempt, type BlockedReport } from '../domain/ai-intervention'
import { parseEnvTemplate } from '../env/template'
import { normalizeEnvLease } from '../env/lease'
import { isReservedRepositoryId, isUnsafeRepositoryKey } from '../domain/preview-commits'
import {
  normalizeExecutionRecord,
  normalizeRemoteExecutionStatus,
} from '../domain/execution-records'
import { settleSupersededRounds } from '../domain/rounds'
import { isFinalStatus } from '../domain/system-states'
import { foldAuditText, normalizeCompletionModes } from '../domain/completion'
import { sanitizeStoredWorkflow } from '../domain/workflow-spec'
import { normalizeReleaseVerification } from '../domain/release-verification'
import { renameWithRetry } from '../utils/rename-retry'
import {
  MESSAGE_STATUSES,
  RESOLVE_CONDITIONS,
  defaultWhatUserMustDo,
  getMessageEntry,
  normalizeMessageAction,
  trimInboxCapacity,
} from '../domain/messages'
import type { MessageAction, MessageRecipient, MessageSource, MessageStatus, WorkbenchSettings } from '../domain/types'

export const SCHEMA_VERSION = 1 as const
/** 磁盘布局版本：2 = index + tickets/<id>.json。 */
export const FORMAT_VERSION = 2 as const
export const INDEX_FILE = 'index.json'
/** 格式 1 的单文件；迁移后改名保留为 .bak。 */
export const LEGACY_STATE_FILE = 'state.json'
export const TICKETS_DIR = 'tickets'
export const BACKUPS_DIR = 'backups'
/** 单文件（index 或单票）上限，超过拒绝写入。 */
export const MAX_STATE_BYTES = 8 * 1024 * 1024
/** 每票保留的活动条数，超出截断最旧的。 */
export const ACTIVITY_PER_TICKET = 200
/** 项目级活动（密钥审计等）每项目保留条数。 */
const ACTIVITY_PER_PROJECT = 100
/** 收件箱上限，超出丢最旧。 */
export const INBOX_MAX = 500
/** 快照保留份数（含 pre-restore），超出删最旧。 */
export const BACKUP_KEEP = 20

export class StoreError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = 'store_error',
  ) {
    super(message)
    this.name = 'StoreError'
  }
}

export function emptyStore(): Store {
  return { schemaVersion: SCHEMA_VERSION, projects: [], tickets: [], activities: [], workflows: [], roles: [], inbox: [], tombstones: [], obligations: [] }
}

/**
 * 允许出现在任务活动流里的类型。同步引擎按它判断远端事件的 kind 是否该转成活动：
 * inbox / inbox.read / execution.* 等非活动 kind 各自有处理器，未知 kind 忽略。
 */
export const ACTIVITY_TYPES = ['created', 'transition', 'dispatch', 'worktree', 'setup', 'comment', 'result', 'commit', 'assigned', 'merge', 'secret', 'env', 'reply', 'mode', 'deploy', 'delivery', 'acceptance', 'release', 'workflow', 'takeover', 'main_lease_takeover', 'main_lease_release', 'execution_device_transfer', 'stop', 'generation_stale', 'side_effect_blocked', 'side_effect_reconciled', 'error', 'ai_decision', 'main', 'owner_rebound'] as const
type ActivityType = (typeof ACTIVITY_TYPES)[number]

export function isActivityType(value: unknown): value is ActivityType {
  return typeof value === 'string' && (ACTIVITY_TYPES as readonly string[]).includes(value)
}

const text = (v: unknown, max = 4000) => (typeof v === 'string' ? v.slice(0, max) : '')
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

const EXEC_MODES: readonly ExecMode[] = ['default', 'plan', 'goal']

/** #155：AI 自主决策审计载荷（活动白名单字段；缺字段不补默认、不猜测）。 */
export function normalizeAiDecisionRecord(value: unknown): AiDecisionRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const o = value as Record<string, unknown>
  const source = text(o.source, 120).trim()
  const request = text(o.request, 4000).trim()
  const decision = text(o.decision, 4000).trim()
  const rationale = text(o.rationale, 8000).trim()
  const tier = isAiIntervention(o.tier) ? o.tier : undefined
  if (!source && !request && !decision && !rationale && !tier) return undefined
  return {
    ...(source ? { source } : {}),
    ...(request ? { request } : {}),
    ...(decision ? { decision } : {}),
    ...(rationale ? { rationale } : {}),
    ...(tier ? { tier } : {}),
  }
}

/** #155：blocked 四要素报告（写入侧校验；持久化只保留合法完整报告）。 */
function normalizeBlockedReport(value: unknown): BlockedReport | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const o = value as Record<string, unknown>
  const where = text(o.where, 2000).trim()
  const why = text(o.why, 4000).trim()
  const whatYouMustDo = text(o.whatYouMustDo, 2000).trim()
  const tried: BlockedAttempt[] = []
  for (const item of list(o.tried)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const raw = item as Record<string, unknown>
    const attempt = text(raw.attempt, 2000).trim()
    const outcome = text(raw.outcome, 2000).trim()
    const evidence = text(raw.evidence, 4000).trim()
    if (!attempt && !outcome && !evidence) continue
    tried.push({ attempt: attempt || outcome, ...(outcome ? { outcome } : {}), ...(evidence ? { evidence } : {}) })
  }
  if (!where || !why || !whatYouMustDo || tried.length === 0) return undefined
  return {
    where, tried, why, whatYouMustDo,
    ...(text(o.nodeId, 120).trim() ? { nodeId: text(o.nodeId, 120).trim() } : {}),
    ...(typeof o.round === 'number' && Number.isSafeInteger(o.round) ? { round: o.round } : {}),
    ...(num(o.at) ? { at: num(o.at) } : {}),
  }
}

/**
 * 活动必须在所有写路径上收敛。同步拉取会直接 push 远端事件，不能只依赖
 * WorkbenchService.pushActivity() 的裁剪，否则长期运行的单票文件会无限膨胀。
 * 从后向前保留每票最新 N 条，同时保持原时间顺序。
 */
export function pruneActivities(activities: readonly Activity[]): Activity[] {
  const kept: Activity[] = []
  const counts = new Map<string, number>()
  for (let index = activities.length - 1; index >= 0; index -= 1) {
    const activity = activities[index]
    if (!activity) continue
    const scope = activity.ticketId
      ? `ticket:${activity.ticketId}`
      : activity.projectId
        ? `project:${activity.projectId}`
        : activity.workspaceId
          ? `workspace:${activity.workspaceId}`
          : undefined
    if (!scope) continue
    const limit = activity.ticketId ? ACTIVITY_PER_TICKET : ACTIVITY_PER_PROJECT
    const count = counts.get(scope) ?? 0
    if (count >= limit) continue
    counts.set(scope, count + 1)
    kept.push(activity)
  }
  return kept.reverse()
}

const OBLIGATION_KINDS = ['dispatch', 'advance', 'recover', 'decision', 'held'] as const
const OBLIGATION_STATES = ['pending', 'leased', 'done', 'failed', 'waiting_user'] as const

function normalizeExecutionRecords(raw: unknown): NonNullable<Ticket['executionRecords']> {
  const byId = new Map<string, NonNullable<Ticket['executionRecords']>[number]>()
  for (const item of list(raw)) {
    const record = normalizeExecutionRecord(item)
    if (record) byId.set(record.id, record)
  }
  return [...byId.values()]
    .sort((left, right) => left.at - right.at || left.id.localeCompare(right.id))
    .slice(-300)
}

function normalizeObligations(raw: unknown): WorkObligation[] {
  const byKey = new Map<string, WorkObligation>()
  for (const item of list(raw)) {
    const o = (item ?? {}) as Record<string, unknown>
    const ticketId = text(o.ticketId, 120)
    const projectId = text(o.projectId, 120)
    const nodeId = text(o.nodeId, 120)
    const dedupeKey = text(o.dedupeKey, 260)
    const kind = (OBLIGATION_KINDS as readonly string[]).includes(String(o.kind)) ? o.kind as WorkObligation['kind'] : undefined
    const state = (OBLIGATION_STATES as readonly string[]).includes(String(o.state)) ? o.state as WorkObligation['state'] : undefined
    if (!ticketId || !projectId || !nodeId || !dedupeKey || !kind || !state) continue
    const createdAt = num(o.createdAt) || Date.now()
    const value: WorkObligation = {
      id: text(o.id, 120) || randomUUID(),
      dedupeKey,
      engineVersion: Math.max(0, Math.trunc(num(o.engineVersion))),
      ticketId,
      projectId,
      nodeId,
      kind,
      state,
      reason: text(o.reason, 500),
      attempts: Math.max(0, Math.trunc(num(o.attempts))),
      availableAt: num(o.availableAt) || createdAt,
      createdAt,
      updatedAt: num(o.updatedAt) || createdAt,
      ...(text(o.targetNodeId, 120) ? { targetNodeId: text(o.targetNodeId, 120) } : {}),
      ...(o.verdict === 'pass' || o.verdict === 'fail' ? { verdict: o.verdict } : {}),
      ...(text(o.extraBrief, 8_000) ? { extraBrief: text(o.extraBrief, 8_000) } : {}),
      ...(EXEC_MODES.includes(o.execMode as ExecMode) ? { execMode: o.execMode as ExecMode } : {}),
      ...(text(o.execObjective, 2_000) ? { execObjective: text(o.execObjective, 2_000) } : {}),
      ...(o.force === true ? { force: true } : {}),
      ...(text(o.orchestratorSessionId, 160) ? { orchestratorSessionId: text(o.orchestratorSessionId, 160) } : {}),
      ...(o.manualOnly === true ? { manualOnly: true } : {}),
      ...(o.holdReason === 'alternative-evidence' ? { holdReason: 'alternative-evidence' as const } : {}),
      // #55 R1-2 / R4-2：决策归属与排队告警时间；老数据没有 decisionKind 时按 user 保守处理（不在这里补默认）。
      ...(o.decisionKind === 'user' || o.decisionKind === 'orchestration' ? { decisionKind: o.decisionKind } : {}),
      ...(typeof o.alertedAt === 'number' && Number.isFinite(o.alertedAt) ? { alertedAt: o.alertedAt } : {}),
      ...(normalizeObligationGateSkip(o.gateSkip) ? { gateSkip: normalizeObligationGateSkip(o.gateSkip)! } : {}),
      ...(normalizeObligationRateLimit(o.rateLimit) ? { rateLimit: normalizeObligationRateLimit(o.rateLimit)! } : {}),
      ...(text(o.leasedBy, 160) ? { leasedBy: text(o.leasedBy, 160) } : {}),
      ...(typeof o.leaseUntil === 'number' && Number.isFinite(o.leaseUntil) ? { leaseUntil: o.leaseUntil } : {}),
      ...(typeof o.completedAt === 'number' && Number.isFinite(o.completedAt) ? { completedAt: o.completedAt } : {}),
      ...(text(o.lastError, 500) ? { lastError: text(o.lastError, 500) } : {}),
      ...(text(o.closedReason, 120) ? { closedReason: text(o.closedReason, 120) } : {}),
    }
    byKey.set(dedupeKey, value)
  }
  return [...byKey.values()].sort((a, b) => a.createdAt - b.createdAt).slice(-5000)
}

/** #80：并发闸门跳过标记白名单（形状不对就丢掉，不阻塞领取）。 */
function normalizeObligationGateSkip(raw: unknown): WorkObligation['gateSkip'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  if (o.reason !== 'concurrency_limit') return undefined
  const since = num(o.since)
  const lastSeenAt = num(o.lastSeenAt)
  const running = num(o.running)
  const limit = num(o.limit)
  if (!Number.isFinite(since) || !Number.isFinite(running) || !Number.isFinite(limit)) return undefined
  return {
    reason: 'concurrency_limit',
    since,
    lastSeenAt: Number.isFinite(lastSeenAt) ? lastSeenAt : since,
    running: Math.max(0, Math.trunc(running)),
    limit: Math.max(1, Math.trunc(limit)),
  }
}

/** #80：工作项限流标记（429 独立退避）白名单。 */
function normalizeObligationRateLimit(raw: unknown): WorkObligation['rateLimit'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const at = num(o.at)
  const strike = num(o.strike)
  const retryAt = num(o.retryAt)
  if (!Number.isFinite(at) || !Number.isFinite(strike) || !Number.isFinite(retryAt) || strike < 1) return undefined
  return { at, strike: Math.trunc(strike), retryAt }
}

/** #112 R0：票面路线白名单；字段 / 枚举不合法就当没有（对账会按现状推断一次）。 */
function normalizeTicketRoute(raw: unknown): Ticket['route'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  if (typeof o.uiDesign !== 'boolean') return undefined
  if (o.devKind !== 'backend' && o.devKind !== 'frontend' && o.devKind !== 'fullstack') return undefined
  const source = o.source === 'inferred' || o.source === 'changed' ? o.source : 'create'
  return {
    uiDesign: o.uiDesign,
    devKind: o.devKind,
    source,
    ...(text(o.reason, 500) ? { reason: text(o.reason, 500) } : {}),
    ...(typeof o.changedAt === 'number' && Number.isFinite(o.changedAt) ? { changedAt: o.changedAt } : {}),
  }
}

/** #80：票面连续限流计数（ticket.rateLimit）白名单；blockedAt 存在 = 已熔断。 */
function normalizeTicketRateLimit(raw: unknown): Ticket['rateLimit'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const nodeId = text(o.nodeId, 120)
  const strikes = num(o.strikes)
  if (!nodeId || !Number.isFinite(strikes) || strikes < 1) return undefined
  const blockedAt = num(o.blockedAt)
  return {
    nodeId,
    strikes: Math.trunc(strikes),
    firstAt: num(o.firstAt) || 0,
    lastAt: num(o.lastAt) || 0,
    ...(Number.isFinite(blockedAt) && blockedAt > 0 ? { blockedAt } : {}),
  }
}

/** #55 R3-2：孤儿标记白名单；reason 不合法或不是对象时视为没有标记。 */
function normalizeOrchestratorOrphaned(raw: unknown): Ticket['orchestratorOrphaned'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  if (o.reason !== 'no_session' && o.reason !== 'session_gone') return undefined
  const sessionId = text(o.sessionId, 120)
  return {
    since: num(o.since) || Date.now(),
    reason: o.reason,
    ...(sessionId ? { sessionId } : {}),
    probedAt: num(o.probedAt) || Date.now(),
  }
}

/** sessionId → 应用结果；形状不对的条目直接丢掉，不让脏数据进档。 */
function normalizeModeApplied(raw: unknown): Record<string, ModeApplication> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, ModeApplication> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const sessionId = text(key, 120)
    const v = (value ?? {}) as Record<string, unknown>
    const mode = text(v.mode, 20) as ExecMode
    if (!sessionId || !EXEC_MODES.includes(mode)) continue
    out[sessionId] = {
      mode,
      at: num(v.at),
      ok: v.ok === true,
      result: text(v.result, 60),
      ...(v.error ? { error: text(v.error, 500) } : {}),
    }
  }
  return Object.keys(out).length ? out : undefined
}

function normalizePendingMainReply(raw: unknown): Ticket['pendingMainReply'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const sessionId = text(o.sessionId, 120)
  if (!sessionId) return undefined
  return { sessionId, askedAt: num(o.askedAt), ...(o.nodeId ? { nodeId: text(o.nodeId, 120) } : {}) }
}

/** #42 C1：按仓库的 commit 快照收敛（repositoryId → sha，非空字符串；最多 20 个仓库）。 */
function normalizeRepositoryCommits(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(0, 20)) {
    const id = text(key, 120)
    const sha = text(value, 80)
    // #118 SR-1：__proto__ / constructor / prototype 不能作为 map 键（普通对象上赋值会丢键 / 污染原型），
    // 这类坏键直接丢弃；主仓键 primary 正常保留（见 preview-commits 的保留命名空间说明）。
    if (id && sha && !isUnsafeRepositoryKey(id)) out[id] = sha
  }
  return Object.keys(out).length ? out : undefined
}

function normalizePreviewRuns(raw: unknown): Ticket['previewRuns'] {
  if (!Array.isArray(raw)) return undefined
  const statuses = ['waiting', 'provisioning', 'ready', 'failed', 'released']
  return raw
    .map((item) => {
      const o = (item ?? {}) as Record<string, unknown>
      const id = text(o.id, 120)
      const branch = text(o.branch, 300)
      const commit = text(o.commit, 80)
      const status = statuses.includes(o.status as string) ? (o.status as NonNullable<Ticket['previewRuns']>[number]['status']) : undefined
      const startedAt = num(o.startedAt)
      if (!id || !branch || !commit || !status || !startedAt) return null
      return {
        id,
        branch,
        commit,
        ...(normalizeRepositoryCommits(o.commits) ? { commits: normalizeRepositoryCommits(o.commits) } : {}),
        status,
        ...(text(o.artifactHash, 128) ? { artifactHash: text(o.artifactHash, 128) } : {}),
        ...(text(o.basePath, 500) ? { basePath: text(o.basePath, 500) } : {}),
        ...(Array.isArray(o.services) ? { services: o.services as NonNullable<Ticket['previewRuns']>[number]['services'] } : {}),
        ...(o.db && typeof o.db === 'object' && !Array.isArray(o.db) ? { db: o.db as NonNullable<Ticket['previewRuns']>[number]['db'] } : {}),
        ...(o.device && typeof o.device === 'object' && !Array.isArray(o.device)
          ? { device: o.device as NonNullable<Ticket['previewRuns']>[number]['device'] }
          : {}),
        startedAt,
        ...(num(o.readyAt) ? { readyAt: num(o.readyAt) } : {}),
        ...(num(o.releasedAt) ? { releasedAt: num(o.releasedAt) } : {}),
        ...(text(o.error, 1000) ? { error: text(o.error, 1000) } : {}),
      }
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .slice(-20)
}

/** #150 S2：远程预览控件状态（ticket.remotePreview）的结构收敛。 */
export function normalizeRemotePreview(raw: unknown): Ticket['remotePreview'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const states = ['unpaired', 'idle', 'building', 'uploading', 'deploying', 'waiting', 'ready', 'expired', 'limited', 'failed']
  if (!states.includes(o.state as string)) return undefined
  const out: NonNullable<Ticket['remotePreview']> = { state: o.state as NonNullable<Ticket['remotePreview']>['state'] }
  if (o.readyMode === 'remote' || o.readyMode === 'local') out.readyMode = o.readyMode
  if (o.readyReason === 'storage' || o.readyReason === 'active' || o.readyReason === 'incompatible' || o.readyReason === 'too_large') out.readyReason = o.readyReason
  if (o.failedReason === 'build' || o.failedReason === 'network' || o.failedReason === 'server' || o.failedReason === 'invalid_query') out.failedReason = o.failedReason
  // 中-1：归一化也只保留 http(s) 链接，丢同步来的 javascript: / file:。
  if (typeof o.url === 'string' && remotePreviewIsHttpUrl(o.url.trim())) out.url = o.url.trim().slice(0, 1000)
  for (const key of ['expiresAt', 'retryCount', 'retryAt', 'max', 'sizeBytes', 'sent', 'total', 'progressAt', 'since', 'queuePosition', 'changedAt'] as const) {
    if (typeof o[key] === 'number' && Number.isFinite(o[key] as number)) out[key] = o[key] as number
  }
  for (const key of ['runId', 'basePath', 'siteKey', 'error'] as const) {
    const value = text(o[key], key === 'error' ? 500 : 300)
    if (value) out[key] = value
  }
  if (o.phase === 'build' || o.phase === 'serve' || o.phase === 'queue') out.phase = o.phase
  if (o.waitingFor === 'upload' || o.waitingFor === 'incompatible' || o.waitingFor === 'storage' || o.waitingFor === 'active' || o.waitingFor === 'too_large') out.waitingFor = o.waitingFor
  if (o.notice && typeof o.notice === 'object' && !Array.isArray(o.notice)) {
    const n = o.notice as Record<string, unknown>
    const count = typeof n.count === 'number' && Number.isFinite(n.count) ? Math.max(0, Math.floor(n.count)) : 0
    const tickets = Array.isArray(n.tickets)
      ? n.tickets
          .map((item) => {
            if (typeof item === 'string') return { ticketId: item.slice(0, 120) }
            if (!item || typeof item !== 'object') return null
            const t = item as Record<string, unknown>
            const ticketId = text(t.ticketId, 120)
            if (!ticketId) return null
            const number = typeof t.number === 'number' && Number.isFinite(t.number) ? t.number : undefined
            return { ticketId, ...(number !== undefined ? { number } : {}) }
          })
          .filter((item): item is NonNullable<typeof item> => item !== null)
          .slice(0, 50)
      : []
    if (count > 0) out.notice = { count, tickets }
  }
  if (o.quota && typeof o.quota === 'object' && !Array.isArray(o.quota)) {
    const q = o.quota as Record<string, unknown>
    const quota: NonNullable<Ticket['remotePreview']>['quota'] = {}
    for (const key of ['used', 'quota', 'max', 'active', 'maxActive'] as const) {
      if (typeof q[key] === 'number' && Number.isFinite(q[key] as number)) quota[key] = q[key] as number
    }
    if (Object.keys(quota).length) out.quota = quota
  }
  return out
}

function normalizeFunctionalTest(raw: unknown): Ticket['functionalTest'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const runId = text(o.runId, 120)
  const commit = text(o.commit, 80)
  const verdict = o.verdict === 'pass' || o.verdict === 'fail' ? o.verdict : undefined
  const testedAt = num(o.testedAt)
  if (!runId || !commit || !verdict || !testedAt) return undefined
  return {
    runId,
    commit,
    ...(normalizeRepositoryCommits(o.commits) ? { commits: normalizeRepositoryCommits(o.commits) } : {}),
    verdict,
    summary: text(o.summary, 4000),
    actor: text(o.actor, 200) || 'test',
    testedAt,
    ...(o.evidenceKind === 'alternative' || o.evidenceKind === 'preview' ? { evidenceKind: o.evidenceKind } : {}),
    ...(text(o.evidenceReason, 1000) ? { evidenceReason: text(o.evidenceReason, 1000) } : {}),
    ...(text(o.evidenceDetail, 2000) ? { evidenceDetail: text(o.evidenceDetail, 2000) } : {}),
  }
}

/**
 * P1-7：关联仓库的合并记录；形状不对的条目直接丢掉。
 * backupRef 可选（审查 F3）：手工补录没有备份 ref，不能因为缺它就把整条记录丢掉。
 */
function normalizeRepositoryMerges(raw: unknown): Ticket['repositoryMerges'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: NonNullable<Ticket['repositoryMerges']> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const id = text(key, 120)
    const o = (value ?? {}) as Record<string, unknown>
    const mergedRev = text(o.mergedRev, 80)
    const mergedAt = num(o.mergedAt)
    const backupRef = text(o.backupRef, 300)
    if (!id || !mergedRev || !mergedAt) continue
    out[id] = { mergedRev, mergedAt, pushed: o.pushed === true, ...(backupRef ? { backupRef } : {}) }
  }
  return Object.keys(out).length ? out : undefined
}

/**
 * #30 父任务的子任务分支集成记录：status / updatedAt 必填，merged / skipped / conflict 逐条收敛，
 * 形状不对的条目直接丢掉。白名单漏掉会重启即丢（M20 parentId 的教训）。
 */
export function normalizeTicketIntegration(raw: unknown): Ticket['integration'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const status = o.status === 'deferred' || o.status === 'conflict' || o.status === 'integrated' ? o.status : undefined
  const updatedAt = num(o.updatedAt)
  if (!status || !updatedAt) return undefined
  const entries = (value: unknown) => (Array.isArray(value) ? value : []) as Record<string, unknown>[]
  const merged = entries(o.merged)
    .map((m) => ({
      ticketId: text(m?.ticketId, 120),
      number: num(m?.number),
      branch: text(m?.branch, 200),
      commit: text(m?.commit, 80),
      at: num(m?.at),
      // #30 M2：并入发生在哪个仓库（多仓库项目同一子任务有多条）。
      ...(text(m?.repositoryId, 120) ? { repositoryId: text(m?.repositoryId, 120) } : {}),
    }))
    .filter((m) => m.ticketId && m.branch && m.commit && m.at)
  const skipped = entries(o.skipped)
    .map((s) => ({ ticketId: text(s?.ticketId, 120), number: num(s?.number), reason: text(s?.reason, 500) }))
    .filter((s) => s.ticketId && s.reason)
  const conflictRaw = o.conflict && typeof o.conflict === 'object' && !Array.isArray(o.conflict)
    ? (o.conflict as Record<string, unknown>)
    : undefined
  const conflict = conflictRaw
    ? {
        ticketId: text(conflictRaw.ticketId, 120),
        number: num(conflictRaw.number),
        branch: text(conflictRaw.branch, 200),
        files: (Array.isArray(conflictRaw.files) ? conflictRaw.files : []).map((f) => text(f, 500)).filter(Boolean).slice(0, 50),
        at: num(conflictRaw.at),
        // #30 M2：冲突所在仓库（缺省 = 主仓库）；经 sanitize / 同步重载后不能丢，否则关联仓冲突无法收尾。
        ...(text(conflictRaw.repositoryId, 120) ? { repositoryId: text(conflictRaw.repositoryId, 120) } : {}),
        // #43 QA-2：merge 阶段一 abort 后登记的冲突（无留置 merge）；经 sanitize / 同步重载后不能丢，否则 worker 会把它当成留置冲突跳过。
        ...(conflictRaw.aborted === true ? { aborted: true } : {}),
      }
    : undefined
  const head = text(o.head, 80) || undefined
  const deferredReason = text(o.deferredReason, 500) || undefined
  // #30 M3：兜底路径预览失败后的重试时间。
  const previewRetryAt = num(o.previewRetryAt) || undefined
  return {
    status,
    merged,
    skipped,
    ...(conflict?.ticketId && conflict.branch ? { conflict } : {}),
    ...(deferredReason ? { deferredReason } : {}),
    ...(head ? { head } : {}),
    ...(previewRetryAt ? { previewRetryAt } : {}),
    updatedAt,
  }
}

function normalizeAcceptance(raw: unknown): Ticket['acceptance'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const decision = o.decision === 'accepted' || o.decision === 'rejected' ? o.decision : undefined
  const commit = text(o.commit, 80)
  const runId = text(o.runId, 120)
  const decidedBy = o.decidedBy === 'user' || o.decidedBy === 'main' ? o.decidedBy : undefined
  const overrideReason = text(o.overrideReason, 2000)
  const decidedAt = num(o.decidedAt)
  if (!decision || !commit || !decidedAt || !decidedBy) return undefined
  if (decidedBy === 'user' && !runId) return undefined
  if (decidedBy === 'main' && !overrideReason) return undefined
  return {
    decision,
    commit,
    ...(normalizeRepositoryCommits(o.commits) ? { commits: normalizeRepositoryCommits(o.commits) } : {}),
    ...(runId ? { runId } : {}),
    decidedBy,
    ...(overrideReason ? { overrideReason } : {}),
    decidedAt,
    ...(text(o.artifactHash, 128) ? { artifactHash: text(o.artifactHash, 128) } : {}),
    ...(text(o.note, 2000) ? { note: text(o.note, 2000) } : {}),
  }
}

function normalizeStagingRegression(raw: unknown): Ticket['stagingRegression'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const id = text(o.id, 120)
  const commit = text(o.commit, 80)
  const verdict = o.verdict === 'pass' || o.verdict === 'fail' ? o.verdict : undefined
  const testedAt = num(o.testedAt)
  if (!id || !commit || !verdict || !testedAt) return undefined
  return {
    id,
    commit,
    targetIds: list(o.targetIds).map((x) => text(x, 120)).filter(Boolean),
    verdict,
    summary: text(o.summary, 4000),
    actor: text(o.actor, 200) || 'tester',
    testedAt,
  }
}

function normalizeRelease(raw: unknown): Ticket['release'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  const release: NonNullable<Ticket['release']> = {}
  if (value.plan && typeof value.plan === 'object' && !Array.isArray(value.plan)) {
    const p = value.plan as Record<string, unknown>
    const id = text(p.id, 120)
    const commit = text(p.commit, 80)
    const hash = text(p.hash, 128)
    if (id && commit && hash && Array.isArray(p.targets)) {
      release.plan = {
        id,
        commit,
        hash,
        ...(text(p.stagingRegressionId, 120) ? { stagingRegressionId: text(p.stagingRegressionId, 120) } : {}),
        createdAt: num(p.createdAt) || Date.now(),
        targets: p.targets as NonNullable<NonNullable<Ticket['release']>['plan']>['targets'],
      }
    }
  }
  if (release.plan && value.approval && typeof value.approval === 'object' && !Array.isArray(value.approval)) {
    const a = value.approval as Record<string, unknown>
    const decidedBy = a.decidedBy === 'user' || a.decidedBy === 'main' ? a.decidedBy : undefined
    const overrideReason = text(a.overrideReason, 2000)
    if ((a.decision === 'approved' || a.decision === 'rejected') && decidedBy && (decidedBy === 'user' || overrideReason)) {
      release.approval = {
        planId: text(a.planId, 120),
        planHash: text(a.planHash, 128),
        decision: a.decision,
        decidedBy,
        ...(overrideReason ? { overrideReason } : {}),
        decidedAt: num(a.decidedAt) || Date.now(),
        ...(text(a.note, 2000) ? { note: text(a.note, 2000) } : {}),
        // #70 C：审批来源 / 用户原话 / 落审批的会话与设备（全部可选，老票反序列化不受影响）。
        ...(a.via === 'workbench' || a.via === 'chat' ? { via: a.via as 'workbench' | 'chat' } : {}),
        ...(text(a.quote, 500) ? { quote: text(a.quote, 500) } : {}),
        ...(text(a.sessionId, 120) ? { sessionId: text(a.sessionId, 120) } : {}),
        ...(text(a.deviceId, 120) ? { deviceId: text(a.deviceId, 120) } : {}),
      }
    }
  }
  if (release.plan && value.execution && typeof value.execution === 'object' && !Array.isArray(value.execution)) {
    const e = value.execution as Record<string, unknown>
    const status = ['running', 'waiting_external', 'live', 'failed'].includes(e.status as string)
      ? (e.status as NonNullable<NonNullable<Ticket['release']>['execution']>['status'])
      : undefined
    if (status && Array.isArray(e.targets)) {
      release.execution = {
        planId: text(e.planId, 120),
        planHash: text(e.planHash, 128),
        status,
        startedAt: num(e.startedAt) || Date.now(),
        ...(num(e.completedAt) ? { completedAt: num(e.completedAt) } : {}),
        targets: e.targets as NonNullable<NonNullable<Ticket['release']>['execution']>['targets'],
      }
    }
  }
  if (release.plan && value.rollback && typeof value.rollback === 'object' && !Array.isArray(value.rollback)) {
    const r = value.rollback as Record<string, unknown>
    const id = text(r.id, 120)
    const startedAt = num(r.startedAt)
    const completedAt = num(r.completedAt)
    const status = r.status === 'rolled_back' || r.status === 'partial' || r.status === 'failed' ? r.status : undefined
    if (id && startedAt && completedAt && status && Array.isArray(r.targets)) {
      release.rollback = {
        id,
        planId: text(r.planId, 120),
        planHash: text(r.planHash, 128),
        reason: text(r.reason, 2000),
        status,
        startedAt,
        completedAt,
        targets: r.targets as NonNullable<NonNullable<Ticket['release']>['rollback']>['targets'],
      }
    }
  }
  return release.plan ? release : undefined
}

function normalizeTaskBrief(raw: unknown): Ticket['taskBrief'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const rawRequest = text(o.rawRequest, 20_000)
  const goal = text(o.goal, 2000)
  const runtime = normalizeTaskRuntime(o.runtime)
  const evidence = normalizeTaskEvidence(o.evidence)
  if (!rawRequest && !goal && !runtime && !evidence?.length) return undefined
  return {
    rawRequest,
    goal,
    constraints: list(o.constraints).map((c) => text(c, 500)).filter(Boolean),
    definitionOfDone: text(o.definitionOfDone, 4000),
    revision: num(o.revision) || 1,
    ...(runtime ? { runtime } : {}),
    ...(evidence?.length ? { evidence } : {}),
  }
}

function normalizeTaskRuntime(raw: unknown): TaskRuntimeSnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const capturedAt = num(o.capturedAt)
  if (!capturedAt) return undefined
  return {
    capturedAt,
    deviceId: text(o.deviceId, 120) || undefined,
    deviceName: text(o.deviceName, 200) || undefined,
    profileMode:
      o.profileMode === 'generation' || o.profileMode === 'legacy'
        ? o.profileMode
        : 'unknown',
    installedVersion: text(o.installedVersion, 100) || undefined,
    runningVersion: text(o.runningVersion, 100) || undefined,
    profilePinOk: typeof o.profilePinOk === 'boolean' ? o.profilePinOk : undefined,
    profilePinError: text(o.profilePinError, 1000) || undefined,
    lastError: text(o.lastError, 2000) || undefined,
    reachable: o.reachable === true,
    source: o.source === 'probe' || o.source === 'main' || o.source === 'agent' ? o.source : 'probe',
  }
}

function normalizeTaskEvidence(raw: unknown): TaskEvidence[] | undefined {
  if (!Array.isArray(raw)) return undefined
  return raw
    .slice(-50)
    .map((x) => {
      const o = x as Record<string, unknown>
      const claim = text(o?.claim, 1000)
      if (!claim) return null
      const detail = text(o?.detail, 2000) || undefined
      const item: TaskEvidence = {
        at: num(o?.at) || Date.now(),
        claim,
        status: o?.status === 'verified' || o?.status === 'refuted' ? o!.status : 'unverified',
        source: text(o?.source, 200) || 'unknown',
        ...(detail ? { detail } : {}),
      }
      return item
    })
    .filter((x): x is TaskEvidence => x !== null)
}

function normalizeTaskDecisions(raw: unknown): Ticket['decisionLog'] {
  if (!Array.isArray(raw)) return undefined
  return raw
    .map((x) => {
      const o = x as Record<string, unknown>
      const decision = text(o?.decision, 1000)
      if (!decision) return null
      return {
        at: num(o?.at),
        actor: ['user', 'main', 'agent'].includes(o?.actor as string) ? (o!.actor as 'user' | 'main' | 'agent') : 'main',
        decision,
        rationale: text(o?.rationale, 2000) || undefined,
        rejectedAlternatives: list(o?.rejectedAlternatives).map((s) => text(s, 500)).filter(Boolean),
      }
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
}

function normalizeTaskOpenQuestions(raw: unknown): Ticket['openQuestions'] {
  if (!Array.isArray(raw)) return undefined
  return raw
    .map((x) => {
      const o = x as Record<string, unknown>
      const question = text(o?.question, 1000)
      if (!question) return null
      return {
        id: text(o?.id, 120) || randomUUID(),
        question,
        nodeId: text(o?.nodeId, 120) || undefined,
        blocking: o?.blocking !== false,
        resolvedAt: num(o?.resolvedAt) || undefined,
        repliedAt: num(o?.repliedAt) || undefined,
        answer: text(o?.answer, 2000) || undefined,
      }
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
}

function normalizeTaskFeedback(raw: unknown): Ticket['feedbackLog'] {
  if (!Array.isArray(raw)) return undefined
  return raw
    .map((x) => {
      const o = x as Record<string, unknown>
      const body = text(o?.text, 4000)
      if (!body) return null
      return {
        at: num(o?.at),
        from: o?.from === 'user' ? ('user' as const) : ('main' as const),
        text: body,
        nodeId: text(o?.nodeId, 120) || undefined,
      }
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
}

function normalizeAutoAdvance(raw: unknown): Ticket['autoAdvance'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const fromNodeId = text(o.fromNodeId, 120)
  const toNodeId = text(o.toNodeId, 120)
  if (!fromNodeId || !toNodeId) return undefined
  return { fromNodeId, toNodeId, at: num(o.at), deadlineAt: num(o.deadlineAt) }
}

/**
 * 版本号清洗（#24 FR-7.3）：落盘 / 同步入站把控制字符折叠成单个空格 → trim → 截断 120；
 * 清洗后为空 → 返回 ''（调用方按「缺必填」丢掉整条）。写入路径的拒绝在 normalizeVersion 里，不在这里。
 */
function normalizeStoredVersion(raw: unknown): string {
  return typeof raw === 'string' ? foldAuditText(raw).slice(0, 120).trim() : ''
}

/** 完成方式记录：modeId 必填；缺字段就整条丢掉（老票没有该字段）。 */
export function normalizeTicketCompletion(raw: unknown): Ticket['completion'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  // S-4：落盘 / 同步入站的 modeId / modeName 与 version 同一口径折叠控制字符。
  const modeId = text(typeof o.modeId === 'string' ? foldAuditText(o.modeId) : o.modeId, 120)
  if (!modeId) return undefined
  const modeName = text(typeof o.modeName === 'string' ? foldAuditText(o.modeName) : o.modeName, 200)
  const version = normalizeStoredVersion(o.version)
  const releaseTicketId = text(o.releaseTicketId, 120)
  return {
    modeId,
    ...(modeName ? { modeName } : {}),
    ...(version ? { version } : {}),
    ...(releaseTicketId ? { releaseTicketId } : {}),
    at: num(o.at) || Date.now(),
  }
}

/** 项目登记的流程 id：去空、去重、截断。 */
function normalizeProjectWorkflowIds(raw: unknown): string[] {
  return [...new Set(list(raw).map((item) => text(item, 120)).filter(Boolean))].slice(0, 50)
}

/** 自动化绑定：scheduleId 必填。 */
function normalizeProjectAutomations(raw: unknown): NonNullable<Project['automations']> {
  return list(raw)
    .map((item) => {
      const o = (item ?? {}) as Record<string, unknown>
      const scheduleId = text(o.scheduleId, 120)
      if (!scheduleId) return null
      const workflowId = text(o.workflowId, 120)
      const title = text(o.title, 200)
      // #77 / #69：自动化会话 id 必须落盘保留（sanitize 往返不丢），否则重载即丢身份判据。
      const sessionId = text(o.sessionId, 128).trim()
      return {
        scheduleId,
        ...(workflowId ? { workflowId } : {}),
        ...(title ? { title } : {}),
        ...(sessionId ? { sessionId } : {}),
      }
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
}

/** 发布记录：版本号必填；缺字段就整条丢掉（版本号只有控制字符时清洗后为空 → 整条丢）。 */
export function normalizeTicketReleaseRecord(raw: unknown): Ticket['releaseRecord'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const version = normalizeStoredVersion(o.version)
  if (!version) return undefined
  const releaseTicketId = text(o.releaseTicketId, 120)
  return { version, ...(releaseTicketId ? { releaseTicketId } : {}), at: num(o.at) || Date.now() }
}

/** 发布记录历史（#24 FR-10.1）：最新在前，最多 20 条；每条走与 releaseRecord 相同的 normalizer。 */
export function normalizeTicketReleaseRecords(raw: unknown): Ticket['releaseRecords'] {
  if (!Array.isArray(raw)) return undefined
  const out = raw
    .map((item) => normalizeTicketReleaseRecord(item))
    .filter((item): item is NonNullable<Ticket['releaseRecord']> => !!item)
    .slice(0, 20)
  return out.length ? out : undefined
}

/**
 * #118 SR-4（纵深防御）：项目级 envTemplate 不接受显式 `services: []`——只有任务级覆盖可用它
 * 声明无验收预览（`setProjectEnvTemplate` 已在服务入口 422 拒绝）。同步 / handoff / 磁盘导入绕过
 * 服务入口时在这里收敛：丢掉显式空 services，保留模板其余字段，回到「空数组等于未声明」的口径，
 * 避免整个项目被误判成无预览而整体放宽门禁。
 */
function normalizeProjectEnvTemplate(raw: unknown): Project['envTemplate'] {
  const parsed = parseEnvTemplate(raw).template
  const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined
  if (record && Array.isArray(record.services) && record.services.length === 0) delete parsed.services
  return Object.keys(parsed).length ? parsed : undefined
}

/** 结构性收敛：形状不对的输入变成合法文档，而不是直接落盘。 */
export function sanitizeStore(raw: unknown): Store {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new StoreError('数据文件必须是一个对象。', 500)
  }
  const r = raw as Partial<Store>
  const projects = list(r.projects)
    .map((p) => {
      const o = p as Record<string, unknown>
      const name = text(o?.name, 200).trim()
      if (!name) return null
      return {
        id: text(o?.id, 120) || randomUUID(),
        name,
        description: text(o?.description, 20_000),
        workspaceId: text(o?.workspaceId, 120) || undefined,
        repoPath: text(o?.repoPath, 1024) || undefined,
        gitRemoteUrl: text(o?.gitRemoteUrl, 2048) || undefined,
        gitProvider: ['github', 'gitlab', 'gitea', 'other'].includes(o?.gitProvider as string)
          ? (o?.gitProvider as Project['gitProvider'])
          : undefined,
        ...(Array.isArray(o?.repositories)
          ? {
              repositories: o.repositories
                .map((item) => {
                  const repo = item as Record<string, unknown>
                  const id = text(repo?.id, 120)
                  const repoName = text(repo?.name, 200)
                  // #118 SR-1：关联仓库 id 占用保留键（primary / 原型保留键）的同步 / handoff / 磁盘数据
                  // 在这里拒绝（整条绑定丢弃），不允许主仓 HEAD 被关联仓覆盖或键被静默丢弃。
                  if (!id || !repoName || isReservedRepositoryId(id)) return null
                  return {
                    id,
                    name: repoName,
                    relativePath: text(repo?.relativePath, 500) || repoName,
                    // 审查 F1：mountPath / layout 是项目配置（PRD §3.7），白名单漏掉会让用户设置的挂载路径保存即丢。
                    ...(repo?.layout === 'nested' || repo?.layout === 'sibling' ? { layout: repo.layout as 'nested' | 'sibling' } : {}),
                    ...(text(repo?.mountPath, 500) ? { mountPath: text(repo?.mountPath, 500) } : {}),
                    repoPath: text(repo?.repoPath, 1024) || undefined,
                    worktreesRoot: text(repo?.worktreesRoot, 1024) || undefined,
                    gitRemoteUrl: text(repo?.gitRemoteUrl, 2048) || undefined,
                    baseBranch: text(repo?.baseBranch, 200) || undefined,
                  }
                })
                .filter((repo): repo is NonNullable<typeof repo> => repo !== null),
            }
          : {}),
        worktreesRoot: text(o?.worktreesRoot, 1024) || undefined,
        baseBranch: text(o?.baseBranch, 200) || undefined,
        releaseBranch: text(o?.releaseBranch, 200) || undefined,
        defaultWorkflowId: text(o?.defaultWorkflowId, 120) || undefined,
        // #161：创建会话 / 首会话引导记录。
        ...(text(o?.creatorSessionId, 120) ? { creatorSessionId: text(o?.creatorSessionId, 120) } : {}),
        ...(o?.builderOnboarding && typeof o.builderOnboarding === 'object' && !Array.isArray(o.builderOnboarding)
          ? {
              builderOnboarding: {
                ...(text((o.builderOnboarding as Record<string, unknown>).sessionId, 120)
                  ? { sessionId: text((o.builderOnboarding as Record<string, unknown>).sessionId, 120) }
                  : {}),
                deliveredAt: num((o.builderOnboarding as Record<string, unknown>).deliveredAt) || Date.now(),
              },
            }
          : {}),
        // 项目多流程 / 自动化绑定：白名单漏掉会落盘即丢（#18）。
        ...(normalizeProjectWorkflowIds(o?.workflowIds).length
          ? { workflowIds: normalizeProjectWorkflowIds(o?.workflowIds) }
          : {}),
        ...(normalizeProjectAutomations(o?.automations).length
          ? { automations: normalizeProjectAutomations(o?.automations) }
          : {}),
        // #55 R2-1：项目级替代证据策略；非法值视为未声明（回退 ask）。
        ...(o?.evidencePolicy && typeof o.evidencePolicy === 'object' && !Array.isArray(o.evidencePolicy)
          && ((o.evidencePolicy as Record<string, unknown>).alternativeEvidence === 'ask'
            || (o.evidencePolicy as Record<string, unknown>).alternativeEvidence === 'accept')
          ? { evidencePolicy: { alternativeEvidence: (o.evidencePolicy as Record<string, unknown>).alternativeEvidence as 'ask' | 'accept' } }
          : {}),
        setupCommands: list(o?.setupCommands).map((c) => text(c, 500)).filter(Boolean),
        ...(o?.envTemplate !== undefined ? { envTemplate: normalizeProjectEnvTemplate(o.envTemplate) } : {}),
        ...(o?.delivery !== undefined ? { delivery: o.delivery as Project['delivery'] } : {}),
        // #59：漏白名单会落盘即丢。非法值按未设置处理（继承全局 / 默认值）。
        ...(normalizeWorktreeRetentionDays(o?.worktreeRetentionDays) !== undefined
          ? { worktreeRetentionDays: normalizeWorktreeRetentionDays(o.worktreeRetentionDays) }
          : {}),
        ...(normalizeDiskWarnBytes(o?.diskThresholdBytes) !== undefined
          ? { diskThresholdBytes: normalizeDiskWarnBytes(o.diskThresholdBytes) }
          : {}),
        createdAt: num(o?.createdAt) || Date.now(),
        archived: o?.archived === true,
      }
    })
    .filter((p): p is NonNullable<typeof p> => p !== null)

  const tickets = list(r.tickets)
    .map((t) => {
      const o = t as Record<string, unknown>
      const title = text(o?.title, 500).trim()
      if (!title) return null
      const executionRecords = normalizeExecutionRecords(o?.executionRecords)
      const remoteExecutionStatus = normalizeRemoteExecutionStatus(o?.remoteExecutionStatus)
      const execObjective = text(o?.execObjective, 2_000) || undefined
      const requestedExecMode = EXEC_MODES.includes(o?.execMode as ExecMode) ? o.execMode as ExecMode : undefined
      // goal 只能由 Agent 带着明确目标进入；旧数据缺目标时退回 default，等待 main 重新选择。
      const execMode = requestedExecMode === 'goal' && !execObjective ? undefined : requestedExecMode
      const modeStateValid = requestedExecMode !== 'goal' || execMode === 'goal'
      return {
        id: text(o?.id, 120) || randomUUID(),
        projectId: text(o?.projectId, 120),
        number: num(o?.number),
        title,
        description: text(o?.description),
        status: text(o?.status, 120) || 'todo',
        priority: ['urgent', 'high', 'medium', 'low', 'none'].includes(o?.priority as string) ? (o?.priority as Ticket['priority']) : 'none',
        assigneeRole: text(o?.assigneeRole, 120) || undefined,
        workflowId: text(o?.workflowId, 120),
        workflowVersion: text(o?.workflowVersion, 40) || undefined,
        ...(typeof o?.workflowRevision === 'number'
          && Number.isSafeInteger(o.workflowRevision)
          && o.workflowRevision >= 1
          ? { workflowRevision: o.workflowRevision }
          : {}),
        ...(typeof o?.workflowMigratedAt === 'number'
          && Number.isSafeInteger(o.workflowMigratedAt)
          && o.workflowMigratedAt >= 0
          ? { workflowMigratedAt: o.workflowMigratedAt }
          : {}),
        ...(text(o?.workflowMigratedFrom, 120) ? { workflowMigratedFrom: text(o?.workflowMigratedFrom, 120) } : {}),
        workflowSteps: list(o?.workflowSteps) as Ticket['workflowSteps'],
        workflowEdges: list(o?.workflowEdges) as Ticket['workflowEdges'],
        ...(normalizeCompletionModes(o?.workflowCompletionModes).length
          ? { workflowCompletionModes: normalizeCompletionModes(o?.workflowCompletionModes) }
          : {}),
        // L-S6：显式发版票标记（只由流程 kind='release' 快照写入）；白名单漏掉会落盘即丢。
        ...(o?.releaseTicket === true ? { releaseTicket: true } : {}),
        // #158：建发版票时通过版本硬检查的目标版本（共享字段；白名单漏掉会落盘即丢）。
        ...(text(o?.releaseVersion, 80) ? { releaseVersion: text(o?.releaseVersion, 80) } : {}),
        // #70 v3.5：票级持久化发版审批意图（单调置位，白名单漏掉会落盘 / 重启即丢锚）。
        ...(o?.releaseApprovalRequired === true ? { releaseApprovalRequired: true } : {}),
        // #70 v3.7（M9）：曾在带 release 审批门禁快照里的单调标记（白名单漏掉会落盘 / 重启即丢锚）。
        ...(o?.releaseGateSeen === true ? { releaseGateSeen: true } : {}),
        ...(normalizeTicketCompletion(o?.completion) ? { completion: normalizeTicketCompletion(o?.completion)! } : {}),
        ...(normalizeTicketReleaseRecord(o?.releaseRecord) ? { releaseRecord: normalizeTicketReleaseRecord(o?.releaseRecord)! } : {}),
        ...(normalizeTicketReleaseRecords(o?.releaseRecords) ? { releaseRecords: normalizeTicketReleaseRecords(o?.releaseRecords)! } : {}),
        ...(normalizeReleaseVerification(o?.releaseVerification) ? { releaseVerification: normalizeReleaseVerification(o?.releaseVerification)! } : {}),
        agentOutput: text(o?.agentOutput, 20_000) || undefined,
        labels: list(o?.labels).map((l) => text(l, 60)).filter(Boolean).slice(0, 20),
        // #112 R0：路线必须落盘（白名单漏掉会在下次落盘 / 同步时静默丢失）。
        ...(normalizeTicketRoute(o?.route) ? { route: normalizeTicketRoute(o?.route)! } : {}),
        // #142 安全审查 R-5：与服务端同口径，sessionId / sessionAliases 拒绝控制字符（\u0000-\u001F / \u007F）。
        sessionId: (() => {
          const value = text(o?.sessionId, 120)
          return value && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined
        })(),
        // #142：同一对话恢复 / rewind 后的旧 owner 会话 id 别名。真实 DSH 会话 id 是 UUID，不限定前缀；
        // 与服务端同口径：非空字符串、trim 后 ≤120、最多 16 条、去重（服务端拒绝的别名在本机也不落盘）。
        ...(Array.isArray(o?.sessionAliases)
          ? (() => {
              const aliases = Array.from(new Set(
                (o!.sessionAliases as unknown[])
                  .filter((value): value is string => typeof value === 'string')
                  .map((value) => value.trim())
                  .filter((value) => !!value && value.length <= 120 && !/[\u0000-\u001f\u007f]/.test(value)),
              )).slice(-16)
              return aliases.length ? { sessionAliases: aliases } : {}
            })()
          : {}),
        // #55 R3-2：孤儿标记是共享字段（同步可见，信息性）；形状不对就当没有。
        ...(normalizeOrchestratorOrphaned(o?.orchestratorOrphaned) ? { orchestratorOrphaned: normalizeOrchestratorOrphaned(o?.orchestratorOrphaned)! } : {}),
        ...(normalizeTicketRateLimit(o?.rateLimit) ? { rateLimit: normalizeTicketRateLimit(o?.rateLimit)! } : {}),
        creatorSessionId: text(o?.creatorSessionId, 120) || undefined,
        ...(normalizeTaskBrief(o?.taskBrief) ? { taskBrief: normalizeTaskBrief(o?.taskBrief) } : {}),
        ...(normalizeTaskDecisions(o?.decisionLog)?.length ? { decisionLog: normalizeTaskDecisions(o?.decisionLog) } : {}),
        ...(normalizeTaskOpenQuestions(o?.openQuestions)?.length ? { openQuestions: normalizeTaskOpenQuestions(o?.openQuestions) } : {}),
        ...(normalizeTaskFeedback(o?.feedbackLog)?.length ? { feedbackLog: normalizeTaskFeedback(o?.feedbackLog) } : {}),
        ...(normalizePendingMainReply(o?.pendingMainReply) ? { pendingMainReply: normalizePendingMainReply(o?.pendingMainReply) } : {}),
        parentId: text(o?.parentId, 120) || undefined,
        ...(normalizeTicketIntegration(o?.integration) ? { integration: normalizeTicketIntegration(o.integration)! } : {}),
        skippedSteps: Array.isArray(o?.skippedSteps)
          ? (o.skippedSteps
              .map((s) => ({ nodeId: text(s?.nodeId, 120), title: text(s?.title, 200), at: num(s?.at), reason: text(s?.reason, 500) || undefined }))
              .filter((s) => s.nodeId) as Ticket['skippedSteps'])
          : undefined,
        deployedAt: num(o?.deployedAt) || undefined,
        deployedRev: text(o?.deployedRev, 120) || undefined,
        deployedBranch: text(o?.deployedBranch, 200) || undefined,
        deployedArtifactSha256: text(o?.deployedArtifactSha256, 128) || undefined,
        nodeSessions: (o?.nodeSessions && typeof o.nodeSessions === 'object' ? o.nodeSessions : {}) as Ticket['nodeSessions'],
        nodeHistory: (Array.isArray(o?.nodeHistory) ? o.nodeHistory : undefined) as Ticket['nodeHistory'],
        legacyStepLabels:
          o?.legacyStepLabels && typeof o.legacyStepLabels === 'object'
            ? (Object.fromEntries(
                Object.entries(o.legacyStepLabels as Record<string, unknown>)
                  .map(([k, v]) => [text(k, 120), text(v, 200)] as const)
                  .filter(([k, v]) => k && v),
              ) as Ticket['legacyStepLabels'])
            : undefined,
        worktree: (o?.worktree && typeof o.worktree === 'object' ? o.worktree : undefined) as Ticket['worktree'],
        ...(o?.repositoryWorktrees && typeof o.repositoryWorktrees === 'object' && !Array.isArray(o.repositoryWorktrees)
          ? { repositoryWorktrees: o.repositoryWorktrees as Ticket['repositoryWorktrees'] }
          : {}),
        ...(normalizeRepositoryMerges(o?.repositoryMerges) ? { repositoryMerges: normalizeRepositoryMerges(o?.repositoryMerges) } : {}),
        ...(o?.mergeAlreadyContained && typeof o.mergeAlreadyContained === 'object' && !Array.isArray(o.mergeAlreadyContained)
          && text((o.mergeAlreadyContained as Record<string, unknown>).containedBy, 80)
          ? {
              mergeAlreadyContained: {
                containedBy: text((o.mergeAlreadyContained as Record<string, unknown>).containedBy, 80)!,
                at: num((o.mergeAlreadyContained as Record<string, unknown>).at) || Date.now(),
              },
            }
          : {}),
        ...(o?.envOverride !== undefined ? { envOverride: parseEnvTemplate(o.envOverride).template } : {}),
        ...(normalizeEnvLease(o?.env) ? { env: normalizeEnvLease(o?.env) } : {}),
        ...(normalizePreviewRuns(o?.previewRuns) ? { previewRuns: normalizePreviewRuns(o?.previewRuns) } : {}),
        ...(normalizeRemotePreview(o?.remotePreview) ? { remotePreview: normalizeRemotePreview(o?.remotePreview) } : {}),
        ...(normalizeFunctionalTest(o?.functionalTest) ? { functionalTest: normalizeFunctionalTest(o?.functionalTest) } : {}),
        ...(normalizeAcceptance(o?.acceptance) ? { acceptance: normalizeAcceptance(o?.acceptance) } : {}),
        ...(normalizeStagingRegression(o?.stagingRegression)
          ? { stagingRegression: normalizeStagingRegression(o?.stagingRegression) }
          : {}),
        ...(normalizeRelease(o?.release) ? { release: normalizeRelease(o?.release) } : {}),
        // 旧版 execModeAuto=true 是关键词推断出的模式，升级后不能继续冒充 Agent 选择。
        ...(o?.execModeAuto === true
          ? {}
          : {
              ...(execMode ? { execMode } : {}),
              ...(execObjective ? { execObjective } : {}),
              ...(modeStateValid && normalizeModeApplied(o?.modeApplied)
                ? { modeApplied: normalizeModeApplied(o.modeApplied) }
                : {}),
            }),
        mergedAt: num(o?.mergedAt) || undefined,
        mergedRev: text(o?.mergedRev, 80) || undefined,
        revertedAt: num(o?.revertedAt) || undefined,
        revertedMergeRev: text(o?.revertedMergeRev, 80) || undefined,
        revertRev: text(o?.revertRev, 80) || undefined,
        revertReason: text(o?.revertReason, 1000) || undefined,
        ...(normalizeAutoAdvance(o?.autoAdvance) ? { autoAdvance: normalizeAutoAdvance(o.autoAdvance)! } : {}),
        ...(o?.delivery !== undefined ? { delivery: o.delivery as Ticket['delivery'] } : {}),
        blockedFrom: text(o?.blockedFrom, 120) || undefined,
        ...(normalizeBlockedReport(o?.blockedReport) ? { blockedReport: normalizeBlockedReport(o.blockedReport) } : {}),
        ...(o?.blockedBy === 'env-circuit-break' ? { blockedBy: 'env-circuit-break' as const } : {}),
        waitReason: ['waiting_human', 'waiting_env', 'no_agent', 'agent_died', 'waiting_host'].includes(o?.waitReason as string)
          ? (o!.waitReason as Ticket['waitReason'])
          : undefined,
        // P1-8：只有显式 false 才落盘（true / 缺省等价）。
        ...(o?.autoDispatch === false ? { autoDispatch: false } : {}),
        needsMapping: o?.needsMapping === true,
        version: num(o?.version),
        executionState: ['idle', 'running', 'waiting_human', 'blocked', 'side_effect', 'handoff_pending', 'done'].includes(
          o?.executionState as string,
        )
          ? (o?.executionState as Ticket['executionState'])
          : 'idle',
        activeOperation: ['merge', 'deploy', 'pr', 'notify', 'acceptance', 'env_provision'].includes(o?.activeOperation as string)
          ? (o?.activeOperation as Ticket['activeOperation'])
          : undefined,
        activeOperationStartedAt: num(o?.activeOperationStartedAt) || undefined,
        executionDeviceId: text(o?.executionDeviceId, 120) || undefined,
        lastExecutionDeviceId: text(o?.lastExecutionDeviceId, 120) || undefined,
        ...(executionRecords.length ? { executionRecords } : {}),
        ...(remoteExecutionStatus ? { remoteExecutionStatus } : {}),
        ...(o?.handoffReadiness && typeof o.handoffReadiness === 'object' && !Array.isArray(o.handoffReadiness)
          ? { handoffReadiness: o.handoffReadiness as Ticket['handoffReadiness'] }
          : {}),
        ...(o?.legacyHandoffRecovery && typeof o.legacyHandoffRecovery === 'object' && !Array.isArray(o.legacyHandoffRecovery)
          ? { legacyHandoffRecovery: o.legacyHandoffRecovery as Ticket['legacyHandoffRecovery'] }
          : {}),
        generation: Math.max(0, Math.floor(num(o?.generation))),
        sideEffectHold: o?.sideEffectHold === true,
        sideEffectHoldReason: ['forced_takeover', 'operation_unknown', 'reconciliation_required'].includes(
          o?.sideEffectHoldReason as string,
        )
          ? (o?.sideEffectHoldReason as Ticket['sideEffectHoldReason'])
          : undefined,
        archived: o?.archived === true,
        createdAt: num(o?.createdAt) || Date.now(),
        updatedAt: num(o?.updatedAt) || Date.now(),
      }
    })
    .filter((t): t is NonNullable<typeof t> => t !== null)

  // #102：票对象进入 store 的统一入口（本地加载）——
  // 存量 superseded 轮次幂等回填 finishedAt / settledAt（PRD D2 b），终态票丢弃残留的 remoteExecutionStatus（D3 c）。
  for (const ticket of tickets) {
    settleSupersededRounds(ticket)
    if (isFinalStatus(ticket.status)) delete ticket.remoteExecutionStatus
  }

  const activities = list(r.activities)
    .map((a) => {
      const o = a as Record<string, unknown>
      const ticketId = text(o?.ticketId, 120)
      const projectId = text(o?.projectId, 120)
      // #161：工作区级模板审计活动（无项目的作用域）也保留，不能因为没有 projectId 被丢。
      const workspaceId = text(o?.workspaceId, 240)
      if (!ticketId && !projectId && !workspaceId) return null
      return {
        id: text(o?.id, 120) || randomUUID(),
        ticketId: ticketId || undefined,
        projectId: projectId || undefined,
        ...(workspaceId ? { workspaceId } : {}),
        type: (ACTIVITY_TYPES as readonly string[]).includes(text(o?.type, 40))
          ? (text(o?.type, 40) as ActivityType)
          : 'comment',
        from: text(o?.from, 120) || undefined,
        to: text(o?.to, 120) || undefined,
        actor: text(o?.actor, 200) || 'system',
        actorDeviceId: text(o?.actorDeviceId, 120) || undefined,
        actorDeviceName: text(o?.actorDeviceName, 200) || undefined,
        // M-S2：调用方会话 id 是审计字段，落盘白名单必须带上，否则重启后归属信息全丢。
        actorSessionId: text(o?.actorSessionId, 120) || undefined,
        text: text(o?.text, 4000),
        at: num(o?.at) || Date.now(),
        ...(typeof o?.round === 'number' && Number.isSafeInteger(o.round) ? { round: o.round } : {}),
        nodeId: text(o?.nodeId, 120) || undefined,
        replyCommandId: text(o?.replyCommandId, 120) || undefined,
        ...(o?.deliveryMethod === 'steer' || o?.deliveryMethod === 'queue'
          ? { deliveryMethod: o.deliveryMethod as 'steer' | 'queue' }
          : {}),
        ...(o?.source === 'fallback' ? { source: 'fallback' as const } : {}),
        ...(o?.mainOverride && typeof o.mainOverride === 'object' && !Array.isArray(o.mainOverride)
          ? (() => {
              const override = o.mainOverride as Record<string, unknown>
              const reason = text(override.reason, 2000)
              if (!reason) return {}
              return {
                mainOverride: {
                  reason,
                  bypassed: list(override.bypassed).map((item) => text(item, 120)).filter(Boolean),
                },
              }
            })()
          : {}),
        // #21：result 活动声明的产出文件（≤50 条、每条 ≤1024 字），随活动同步到其它设备。
        ...(Array.isArray(o?.outputs)
          ? { outputs: (o.outputs as unknown[]).filter((item): item is string => typeof item === 'string').map((item) => text(item, 1024)).filter(Boolean).slice(0, 50) }
          : {}),
        // #155：AI 自主决策的结构化审计载荷（落盘 / 同步白名单，缺失则前端降级用 text）。
        ...(normalizeAiDecisionRecord(o?.aiDecision) ? { aiDecision: normalizeAiDecisionRecord(o.aiDecision) } : {}),
        // #53：副作用活动语义去重键与宿主自动流转幂等键；落盘白名单必须带上，否则重启后丢失。
        ...(text(o?.effectId, 400) ? { effectId: text(o?.effectId, 400) } : {}),
        ...(text(o?.transitionKey, 400) ? { transitionKey: text(o?.transitionKey, 400) } : {}),
        // #53 审查 S-1：本机宿主审计密封只在本机落盘（远端同步的活动不会带这个字段）。
        ...(o?.hostAudit === true ? { hostAudit: true as const } : {}),
      }
    })
    .filter((a): a is NonNullable<typeof a> => a !== null)

  const workflows = list(r.workflows)
    // #24 安全整改 S-2：落盘 / 整档导入对 workflow 也走同一份字段规格清洗（类型收敛 / 审计字符折叠 / 上限截断）。
    // 未知字段原样保留（自定义模板 / 历史数据 / 模板库净增量的旧行为都依赖它）。
    .map((w) => sanitizeStoredWorkflow(w))
    .filter((w): w is NonNullable<typeof w> => w !== null)

  const inbox = list(r.inbox)
    .map((e) => {
      const o = e as Record<string, unknown>
      const ticketId = text(o?.ticketId, 120)
      const projectId = text(o?.projectId, 120)
      if (!ticketId && !projectId) return null
      const type = text(o?.type, 40)
      const knownInboxTypes = [
        'task_stuck', 'task_timeout', 'user_action_required', 'disk_usage', 'env_ready', 'env_failed', 'agent_message',
      ] as const
      const isKnownType = knownInboxTypes.includes(type as InboxType)
      const inboxType: InboxType = isKnownType ? (type as InboxType) : 'task_stuck'
      // #103：未知类型退化成 task_stuck 时保留来源类型（≤40），供 migrateInbox 识别「退化事件」；
      // 退化事件再次 sanitize（已是 task_stuck）必须保留来源标记；其它已知类型不带该字段。
      const degradedFrom = !isKnownType
        ? type || undefined
        : inboxType === 'task_stuck'
          ? text(o?.degradedFrom, 40) || undefined
          : undefined
      // #130 审查 F3：canonical 消息（messageType 已登记且收件人为 user/main/log）的字段保留/长度/枚举
      // 与写入侧 validateMessageWrite 同一把尺子，不再按 legacy `type` 决定保留什么；非法字段 fail-closed 到
      // log.unknown_legacy（保留 degradedMessageType / degradedFrom 审计），绝不默认成 user pending。
      const messageTypeRaw = text(o?.messageType, 120) || undefined
      const registered = messageTypeRaw ? getMessageEntry(messageTypeRaw) : undefined
      const registeredQueue = registered
        && (registered.recipient === 'user' || registered.recipient === 'main' || registered.recipient === 'log')
        ? registered : undefined
      let messageType = messageTypeRaw
      let canonicalRecipient: MessageRecipient | undefined
      let canonicalStatus: MessageStatus | undefined
      let canonicalResolve: string | undefined
      let degradedMessageType: string | undefined
      let degradeReason: string | undefined
      let canonicalDegraded = false
      // M30：title / kind / nodeId 只属于 agent_message；canonical 记录（任意 legacy type）都保留这些字段。
      const isMessage = inboxType === 'agent_message'
      const isAttention = inboxType === 'user_action_required'
      // #58：env_failed / env_ready 同 dedupeKey 合并计数；dedupeKey / count / lastAt 跨重启保留。
      const isEnv = inboxType === 'env_failed' || inboxType === 'env_ready'
      const title = registeredQueue || isMessage ? text(o?.title, 80) || undefined : undefined
      const nodeId = registeredQueue || isMessage || isAttention ? text(o?.nodeId, 120) || undefined : undefined
      const round = (registeredQueue || isAttention) && typeof o?.round === 'number' && Number.isSafeInteger(o.round) ? o.round : undefined
      const reason = (registeredQueue || isAttention) ? text(o?.reason, 80) || undefined : undefined
      // #42 D3：host 的 info 收件箱提示（agent_message）也要跨重启保留 dedupeKey 做同票去重。
      const dedupeKey = registeredQueue || isAttention || isMessage || isEnv ? text(o?.dedupeKey, 240) || undefined : undefined
      const kindRaw = registeredQueue || isMessage ? text(o?.kind, 40) : ''
      const kind = (AGENT_MESSAGE_KINDS as readonly string[]).includes(kindRaw)
        ? (kindRaw as AgentMessageKind)
        : registeredQueue?.legacyKind
      // #86 S12：保留远端来源设备（只对远端 inbox 事件写入；本地事件没有该字段）。
      const originDeviceId = text(o?.originDeviceId, 120) || undefined
      let factKey: string | undefined
      let whatUserMustDo: string | undefined
      let action: MessageAction | undefined
      if (registeredQueue) {
        canonicalRecipient = registeredQueue.recipient as MessageRecipient
        const statusRaw = text(o?.status, 20)
        const resolveRaw = text(o?.resolveCondition, 40)
        let invalid = false
        if (statusRaw && !(MESSAGE_STATUSES as readonly string[]).includes(statusRaw)) invalid = true
        if (resolveRaw && (!(RESOLVE_CONDITIONS as readonly string[]).includes(resolveRaw) || resolveRaw !== registeredQueue.resolveCondition)) invalid = true
        canonicalStatus = (statusRaw || 'pending') as MessageStatus
        canonicalResolve = registeredQueue.resolveCondition
        const rawFactKey = typeof o?.factKey === 'string' ? o.factKey.trim() : ''
        if (!rawFactKey || [...rawFactKey].length > 240) invalid = true
        else factKey = rawFactKey
        if (canonicalRecipient === 'user') {
          const mustRaw = typeof o?.whatUserMustDo === 'string' ? o.whatUserMustDo.trim() : ''
          if (o?.whatUserMustDo !== undefined) {
            if (!mustRaw || [...mustRaw].length > 200) invalid = true
            else whatUserMustDo = mustRaw
          } else if (canonicalStatus === 'pending') {
            if (registeredQueue.hostFact || registeredQueue.actionPolicy.mode === 'fixed') whatUserMustDo = defaultWhatUserMustDo(registeredQueue.messageType)
            else if (registeredQueue.actionPolicy.mode !== 'reserved') invalid = true
          }
          if (o?.action !== undefined) {
            const normalized = normalizeMessageAction(registeredQueue, o.action, ticketId, projectId)
            if (normalized.error) invalid = true
            else action = normalized.action
          } else if (canonicalStatus === 'pending') {
            const policy = registeredQueue.actionPolicy
            if (policy.mode === 'fixed' && policy.default) {
              const normalized = normalizeMessageAction(registeredQueue, { label: policy.default.label, focus: policy.default.focus }, ticketId, projectId)
              if (normalized.error) invalid = true
              else action = normalized.action
            } else if (policy.mode === 'whitelist') invalid = true
          }
        }
        if (invalid) {
          canonicalDegraded = true
          degradedMessageType = registeredQueue.messageType.slice(0, 120)
          degradeReason = 'invalid_canonical_fields'
          messageType = 'log.unknown_legacy'
          canonicalRecipient = 'log'
          canonicalStatus = 'resolved'
          canonicalResolve = 'log.recorded'
          whatUserMustDo = undefined
          action = undefined
        } else {
          messageType = registeredQueue.messageType
          // #130 审查 N8：已降级记录（log.unknown_legacy）再次 sanitize（每次 store.update / 重启）时
          // 保留原 degradedMessageType 审计字段，保证往返幂等，不再被清掉。
          if (registeredQueue.messageType === 'log.unknown_legacy') {
            degradedMessageType = text(o?.degradedMessageType, 120) || undefined
          }
        }
      } else if (messageTypeRaw) {
        // 未登记 messageType：fail-closed 到 log.unknown_legacy（保留 degraded 审计），绝不作为 user pending。
        canonicalDegraded = true
        degradedMessageType = messageTypeRaw.slice(0, 120)
        degradeReason = 'unknown_message_type'
        messageType = 'log.unknown_legacy'
        canonicalRecipient = 'log'
        canonicalStatus = 'resolved'
        canonicalResolve = 'log.recorded'
      }
      const sourceRaw = o?.source && typeof o.source === 'object' && !Array.isArray(o.source) ? o.source as Record<string, unknown> : undefined
      const source: MessageSource | undefined = canonicalRecipient && sourceRaw && typeof sourceRaw.actor === 'string'
        ? {
            actor: sourceRaw.actor.slice(0, 200),
            ...(typeof sourceRaw.nodeId === 'string' ? { nodeId: sourceRaw.nodeId.slice(0, 120) } : {}),
            ...(typeof sourceRaw.round === 'number' && Number.isFinite(sourceRaw.round) ? { round: sourceRaw.round } : {}),
            ...(typeof sourceRaw.sessionId === 'string' ? { sessionId: sourceRaw.sessionId.slice(0, 120) } : {}),
            ...(typeof sourceRaw.producer === 'string' ? { producer: sourceRaw.producer.slice(0, 120) } : {}),
          }
        : undefined
      const revisionRaw = o?.revision
      const revision = canonicalRecipient && typeof revisionRaw === 'number' && Number.isSafeInteger(revisionRaw) && revisionRaw >= 1
        ? revisionRaw
        : canonicalRecipient ? 1 : undefined
      const updatedAtRaw = num(o?.updatedAt)
      const resolvedAtRaw = num(o?.resolvedAt) || (canonicalDegraded ? Date.now() : undefined)
      const resolutionReason = canonicalRecipient
        ? text(o?.resolutionReason, 120) || (canonicalDegraded ? degradeReason : undefined)
        : undefined
      const legacyMigratedAtRaw = num(o?.legacyMigratedAt)
      const migratedFrom = canonicalRecipient ? text(o?.migratedFrom, 80) || undefined : undefined
      // #130：user/main/log 的 canonical 读取口径与注册表一致；recipient 一律以注册表解析结果为准。
      const effectiveType = degradedMessageType && inboxType === 'task_stuck' ? 'task_stuck' as InboxType : inboxType
      const detailMax = canonicalRecipient ? (canonicalRecipient === 'user' ? 1000 : 2000) : (isMessage ? 2000 : 1000)
      const emitKind = registeredQueue ? (kind ?? registeredQueue.legacyKind) : isMessage ? (kind ?? ('info' as AgentMessageKind)) : undefined
      const count = isEnv && typeof o?.count === 'number' && Number.isSafeInteger(o.count) && o.count >= 1 ? o.count : undefined
      const lastAt = isEnv && typeof o?.lastAt === 'number' && Number.isSafeInteger(o.lastAt) && o.lastAt >= 0 ? o.lastAt : undefined
      // #59：只有 disk_usage 携带结构化清单；其它类型即使档里有 payload 也剔除。
      const payload = inboxType === 'disk_usage' ? normalizeDiskUsagePayload(o?.payload) : undefined
      return {
        id: text(o?.id, 120) || randomUUID(),
        type: effectiveType,
        ...(degradedFrom ? { degradedFrom } : {}),
        ...(ticketId ? { ticketId, ticketNumber: num(o?.ticketNumber) } : {}),
        ...(projectId ? { projectId } : {}),
        actor: text(o?.actor, 200) || 'host',
        // 正文写入上限 1000 字（按码点计）；按 UTF-16 截断要留一倍余量，否则 emoji 多的留言重启后会被截短。
        detail: text(o?.detail, detailMax),
        createdAt: num(o?.createdAt) || Date.now(),
        read: o?.read === true,
        ...((registeredQueue || isMessage || canonicalDegraded) && title ? { title } : {}),
        // agent_message 没有合法 kind 时回退 info（PRD §5.4）；其它类型不带 kind。
        ...(emitKind ? { kind: emitKind } : {}),
        // P2-14：合并留言计数（≥2 才落盘）。
        ...((registeredQueue || isMessage || canonicalDegraded) && typeof o?.mergedCount === 'number' && Number.isSafeInteger(o.mergedCount) && o.mergedCount >= 2 ? { mergedCount: o.mergedCount } : {}),
        ...(nodeId ? { nodeId } : {}),
        ...(round !== undefined ? { round } : {}),
        ...(reason ? { reason } : {}),
        ...(dedupeKey ? { dedupeKey } : {}),
        // #55 R3-4：项目级聚合事件关联的任务 id（仅 user_action_required）。
        ...(isAttention && Array.isArray(o?.relatedTicketIds)
          ? { relatedTicketIds: (o.relatedTicketIds as unknown[]).map((item) => text(item, 120)).filter(Boolean).slice(0, 200) }
          : {}),
        ...(originDeviceId ? { originDeviceId } : {}),
        ...(messageType ? { messageType } : {}),
        ...(factKey ? { factKey } : {}),
        ...(canonicalRecipient ? { recipient: canonicalRecipient } : {}),
        ...(canonicalStatus ? { status: canonicalStatus } : {}),
        ...(canonicalResolve ? { resolveCondition: canonicalResolve } : {}),
        ...(whatUserMustDo ? { whatUserMustDo } : {}),
        ...(action ? { action } : {}),
        ...(source ? { source } : {}),
        ...(revision !== undefined ? { revision } : {}),
        ...(updatedAtRaw ? { updatedAt: updatedAtRaw } : {}),
        ...(resolvedAtRaw ? { resolvedAt: resolvedAtRaw } : {}),
        ...(resolutionReason ? { resolutionReason } : {}),
        ...(legacyMigratedAtRaw ? { legacyMigratedAt: legacyMigratedAtRaw } : {}),
        ...(migratedFrom ? { migratedFrom } : {}),
        ...(degradedMessageType ? { degradedMessageType } : {}),
        ...(text(o?.effectId, 200) ? { effectId: text(o?.effectId, 200) } : {}),
        // #53 审查 B-2：notify 内容核实的 messageHash 与写入会话必须随收件箱落盘，否则重启后核实器判不出。
        ...(Array.isArray(o?.messageHashes)
          ? {
              messageHashes: (o.messageHashes as unknown[])
                .filter((item): item is string => typeof item === 'string')
                .map((item) => text(item, 100))
                .filter(Boolean)
                .slice(-20),
            }
          : {}),
        ...(text(o?.actorSessionId, 200) ? { actorSessionId: text(o?.actorSessionId, 200) } : {}),
        ...(count !== undefined ? { count } : {}),
        ...(lastAt !== undefined ? { lastAt } : {}),
        ...(payload ? { payload } : {}),
      } satisfies InboxEvent
    })
    .filter((e): e is InboxEvent => e !== null)
  const inboxTrimmed = trimInboxCapacity(inbox, INBOX_MAX)

  const diskWarnBytes = normalizeDiskWarnBytes((r.settings as Record<string, unknown> | undefined)?.diskWarnBytes)
  const cleanupDaysRaw = (r.settings as Record<string, unknown> | undefined)?.cleanupAfterDays
  const cleanupAfterDays =
    typeof cleanupDaysRaw === 'number' && Number.isInteger(cleanupDaysRaw) && cleanupDaysRaw >= 1 && cleanupDaysRaw <= 365 ? cleanupDaysRaw : undefined
  const settingsRaw = r.settings as Record<string, unknown> | undefined
  const syncEnabled = settingsRaw?.syncEnabled === true
  const syncServerUrl = text(settingsRaw?.syncServerUrl, 2048) || undefined
  const syncProjectIds = Array.isArray(settingsRaw?.syncProjectIds)
    ? [...new Set(
        settingsRaw.syncProjectIds
          .map((value) => text(value, 120))
          .filter(Boolean),
      )]
    : undefined
  // #9 D3：P0-1 未绑定超时 / P1-6 对账模式原先漏在白名单外，落盘即丢；非法值按未设置处理（回退默认）。
  const unboundRoundExpireMs = normalizeUnboundRoundExpireMs(settingsRaw?.unboundRoundExpireMs)
  const envReconcileMode = normalizeEnvReconcileMode(settingsRaw?.envReconcileMode)
  // #55：孤儿阈值 / 探测缓存 / 排队告警阈值 / 隐式继承开关；非法值按未设置处理（回退默认）。
  const orchestratorOrphanAfterMs = normalizeOrchestratorOrphanAfterMs(settingsRaw?.orchestratorOrphanAfterMs)
  const orchestratorProbeIntervalMs = normalizeOrchestratorProbeIntervalMs(settingsRaw?.orchestratorProbeIntervalMs)
  const dispatchQueueAlertAfterMs = normalizeDispatchQueueAlertAfterMs(settingsRaw?.dispatchQueueAlertAfterMs)
  const implicitOrchestratorInherit = settingsRaw?.implicitOrchestratorInherit === false ? false : undefined
  // #80：并发闸门上限（1–32 的整数）；非法值按未设置处理（回退默认 6）。
  const maxConcurrentDispatches = normalizeMaxConcurrentDispatches(settingsRaw?.maxConcurrentDispatches)
  // #112 R2：held 超时阈值（毫秒）；非法值按未设置处理（回退默认 10 分钟）。
  const heldReleaseMs = normalizeHeldReleaseMs(settingsRaw?.heldReleaseMs)
  // #155：AI 介入频率（三档枚举；非法值按未设置处理 = 有疑必问）。
  const aiIntervention = isAiIntervention(settingsRaw?.aiIntervention) ? settingsRaw.aiIntervention : undefined
  const tombstones = list(r.tombstones)
    .map((item): SyncTombstone | null => {
      const o = (item ?? {}) as Record<string, unknown>
      const entityType = text(o.entityType, 20)
      const entityId = text(o.entityId, 120)
      if (!entityId || !['project', 'ticket', 'workflow'].includes(entityType)) return null
      return {
        entityType: entityType as SyncTombstone['entityType'],
        entityId,
        deletedAt: num(o.deletedAt) || Date.now(),
        ...(text(o.actorDeviceId, 120) ? { actorDeviceId: text(o.actorDeviceId, 120) } : {}),
      }
    })
    .filter((item): item is SyncTombstone => item !== null)
  const obligations = normalizeObligations(r.obligations)
  const prunedActivities = pruneActivities(activities)
  const migrationReportRaw = r.inboxMigrationReport && typeof r.inboxMigrationReport === 'object' && !Array.isArray(r.inboxMigrationReport)
    ? r.inboxMigrationReport as unknown as Record<string, unknown>
    : undefined
  const migrationReport = migrationReportRaw ? {
    at: num(migrationReportRaw.at),
    totalLegacy: num(migrationReportRaw.totalLegacy),
    keptUser: num(migrationReportRaw.keptUser),
    withdrawn: num(migrationReportRaw.withdrawn),
    movedToMain: num(migrationReportRaw.movedToMain),
    movedToLog: num(migrationReportRaw.movedToLog),
    generatedUserFacts: num(migrationReportRaw.generatedUserFacts),
    unknown: num(migrationReportRaw.unknown),
    keptRead: num(migrationReportRaw.keptRead),
    reasons: Object.fromEntries(Object.entries((migrationReportRaw.reasons ?? {}) as Record<string, unknown>).map(([k, v]) => [k, num(v)])),
  } : undefined
  const inboxMigrationVersionRaw = num(r.inboxMigrationVersion)

  return {
    schemaVersion: SCHEMA_VERSION,
    projects,
    tickets,
    activities: prunedActivities,
    workflows,
    roles: list(r.roles),
    inbox: inboxTrimmed,
    ...(inboxMigrationVersionRaw ? { inboxMigrationVersion: inboxMigrationVersionRaw } : {}),
    ...(migrationReport ? { inboxMigrationReport: migrationReport } : {}),
    tombstones,
    obligations,
    ...(diskWarnBytes || cleanupAfterDays || syncEnabled || syncServerUrl || syncProjectIds !== undefined
      || unboundRoundExpireMs || envReconcileMode
      || orchestratorOrphanAfterMs || orchestratorProbeIntervalMs || dispatchQueueAlertAfterMs || implicitOrchestratorInherit === false || maxConcurrentDispatches || heldReleaseMs || aiIntervention
      || (r as { settings?: { workflowWorkspaceMigrationVersion?: unknown } }).settings?.workflowWorkspaceMigrationVersion !== undefined
      || (r as { settings?: { workflowWorkspaceMigrationReport?: unknown } }).settings?.workflowWorkspaceMigrationReport !== undefined
      ? {
          settings: {
            ...(diskWarnBytes ? { diskWarnBytes } : {}),
            ...(cleanupAfterDays ? { cleanupAfterDays } : {}),
            ...(syncEnabled ? { syncEnabled: true } : {}),
            ...(syncServerUrl ? { syncServerUrl } : {}),
            ...(syncProjectIds !== undefined ? { syncProjectIds } : {}),
            ...(unboundRoundExpireMs ? { unboundRoundExpireMs } : {}),
            ...(envReconcileMode ? { envReconcileMode } : {}),
            ...(orchestratorOrphanAfterMs ? { orchestratorOrphanAfterMs } : {}),
            ...(orchestratorProbeIntervalMs ? { orchestratorProbeIntervalMs } : {}),
            ...(dispatchQueueAlertAfterMs ? { dispatchQueueAlertAfterMs } : {}),
            ...(implicitOrchestratorInherit === false ? { implicitOrchestratorInherit: false } : {}),
            ...(maxConcurrentDispatches ? { maxConcurrentDispatches } : {}),
            ...(heldReleaseMs ? { heldReleaseMs } : {}),
            ...(aiIntervention ? { aiIntervention } : {}),
            ...(typeof (r as { settings?: { workflowWorkspaceMigrationVersion?: unknown } }).settings?.workflowWorkspaceMigrationVersion === 'number'
              ? { workflowWorkspaceMigrationVersion: (r as { settings: { workflowWorkspaceMigrationVersion: number } }).settings.workflowWorkspaceMigrationVersion }
              : {}),
            ...((r as { settings?: { workflowWorkspaceMigrationReport?: unknown } }).settings?.workflowWorkspaceMigrationReport
              ? { workflowWorkspaceMigrationReport: (r as { settings: { workflowWorkspaceMigrationReport: unknown } }).settings.workflowWorkspaceMigrationReport as WorkbenchSettings['workflowWorkspaceMigrationReport'] }
              : {}),
          },
        }
      : {}),
  }
}

/** #59：disk_usage 事件 payload 的白名单重建（只保留结构 / 数值 / 枚举，防旧档脏字段流进 UI / 工具返回）。 */
function normalizeDiskUsagePayload(raw: unknown): DiskUsagePayload | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const merged = (value: unknown): 'merged' | 'unmerged' | 'unknown' =>
    value === 'merged' || value === 'unmerged' ? value : 'unknown'
  const size = (value: unknown): number => {
    const n = num(value)
    return n > 0 ? Math.floor(n) : 0
  }
  const candidates: DiskUsageCandidate[] = []
  for (const item of list(o.candidates).slice(0, 50)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const c = item as Record<string, unknown>
    const ticketId = text(c.ticketId, 120)
    if (!ticketId) continue
    const repositories = []
    for (const repo of list(c.repositories).slice(0, 50)) {
      if (!repo || typeof repo !== 'object' || Array.isArray(repo)) continue
      const r = repo as Record<string, unknown>
      const id = text(r.id, 120)
      if (!id) continue
      repositories.push({
        id,
        path: text(r.path, 1024),
        sizeBytes: size(r.sizeBytes),
        dirty: r.dirty === true,
        ignored: r.ignored === true,
        merged: merged(r.merged),
      })
    }
    candidates.push({
      ticketId,
      number: num(c.number),
      status: text(c.status, 120),
      archived: c.archived === true,
      path: text(c.path, 1024),
      sizeBytes: size(c.sizeBytes),
      idleDays: Math.max(0, Math.floor(num(c.idleDays))),
      dirty: c.dirty === true,
      ignored: c.ignored === true,
      merged: merged(c.merged),
      pastRetention: c.pastRetention === true,
      repositories,
    })
  }
  const orphans = list(o.orphans)
    .slice(0, 50)
    .map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null
      const entry = item as Record<string, unknown>
      const path = text(entry.path, 1024)
      return path ? { path, bytes: size(entry.bytes) } : null
    })
    .filter((item): item is { path: string; bytes: number } => item !== null)
  return {
    scannedAt: num(o.scannedAt),
    totalBytes: size(o.totalBytes),
    thresholdBytes: size(o.thresholdBytes),
    rule: o.rule === 'project' ? 'project' : 'total',
    projectBytes: size(o.projectBytes),
    retentionDays: Math.max(0, Math.floor(num(o.retentionDays))),
    candidates,
    totalCandidates: Math.max(0, Math.floor(num(o.totalCandidates))),
    candidatesBytes: size(o.candidatesBytes),
    orphans,
  }
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new StoreError(`${what}无法解析。`, 500, 'corrupt')
  }
}

/** 兼容格式 1 的整档 { revision, state } 与导出文件；index.json 也是这个形状（state 里 tickets 为空）。 */
function parseDocument(raw: unknown): { revision: number; state: Store } {
  if (typeof raw === 'string' || Buffer.isBuffer(raw)) raw = parseJson(String(raw), '数据文件')
  if (!raw || typeof raw !== 'object' || !('state' in (raw as object))) {
    throw new StoreError('数据文件格式不正确。', 500, 'corrupt')
  }
  const doc = raw as { revision?: unknown; state?: unknown }
  const revision = Number.isSafeInteger(doc.revision) && (doc.revision as number) >= 0 ? (doc.revision as number) : 0
  return { revision, state: sanitizeStore(doc.state) }
}

/** 一张票的磁盘文件：票 + 该票的活动。 */
interface TicketFile {
  format: typeof FORMAT_VERSION
  ticket: Ticket
  activities: Activity[]
}

export interface BackupManifest {
  id: string
  createdAt: number
  revision: number
  tickets: number
  projects: number
  label?: string
}

export interface StoreChange {
  /**
   * inbox：收件箱新增或内容变化（主要是 read 翻转）。只对非 remote 写入产生，
   * 由同步引擎决定上云（新增 → 云端 inbox 事件；未读 → 已读 → 已读同步）。
   */
  entityType: 'project' | 'ticket' | 'workflow' | 'roles' | 'event' | 'inbox'
  entityId: string
  action: 'upsert' | 'delete'
  before?: unknown
  after?: unknown
  /**
   * #103：本次收件箱「未读 → 已读」只落本机，不进入同步引擎的已读待发队列（不上云）。
   * 仅 migrateInbox 清理无法区分来源的历史停滞提醒（superseded）时标记；用户显式标已读与
   * 归档 / 孤儿 / 过期迁移不标记，仍按原语义传播。
   */
  localOnlyInboxRead?: boolean
}

export interface StoreUpdateOptions {
  /** remote 写入只更新本地投影，绝不进入同步 outbox。 */
  source?: 'local' | 'remote'
  operationId?: string
  /** 周期对账可先检查是否真的写入；返回 false 时不递增 revision、不落盘、不通知。 */
  shouldCommit?: (result: unknown) => boolean
  /**
   * #103：这些收件箱事件在本次写入里的「未读 → 已读」只落本机、不上云（变更上会带
   * localOnlyInboxRead）。migrateInbox 用它静默清理旧版本遗留的 task_stuck / task_timeout。
   */
  localOnlyInboxReadIds?: ReadonlySet<string>
}

export interface JsonStore {
  /**
   * 只读快照：返回当前不可变 cache 的引用，不做整库 structuredClone。
   * 调用方绝不能修改返回值；需要隔离副本时仍用 read()。
   */
  snapshot(): Promise<{ revision: number; state: Store }>
  /** 返回独立副本，供外部写入型调用或导出使用。 */
  read(): Promise<{ revision: number; state: Store }>
  /** 串行执行一次变更；mutator 直接修改传入的 state 对象。只重写内容变化的票文件。 */
  update<T>(mutator: (state: Store) => T | Promise<T>, options?: StoreUpdateOptions): Promise<{ revision: number; result: T }>
  /** 非 remote 写入成功后通知；返回取消函数。同步关闭时不注册。 */
  onChange(listener: (changes: StoreChange[]) => void): () => void
  meta(): Promise<{ root: string; file: string; format: number; revision: number; tickets: number; projects: number; backups: number }>
  /** 导出整档（含 revision），用于导入导出 / 迁移。 */
  export(): Promise<{ revision: number; state: Store }>
  /** 导入整档：覆盖当前数据，返回新 revision。 */
  import(document: unknown): Promise<{ revision: number; tickets: number; projects: number }>
  /** 整库快照到 <root>/backups/<时间戳>/，保留最近 BACKUP_KEEP 份。 */
  backup(label?: string): Promise<BackupManifest>
  listBackups(): Promise<BackupManifest[]>
  /** 从快照恢复（覆盖全部数据）；必须显式 confirm，恢复前自动留一份 pre-restore 快照。 */
  restore(id: string, options: { confirm: true }): Promise<BackupManifest & { restoredRevision: number }>
}

function jsonEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function plainChangeValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function diffStore(previous: Store, next: Store): StoreChange[] {
  const out: StoreChange[] = []
  const collections: Array<{
    entityType: 'project' | 'ticket' | 'workflow'
    before: Array<{ id: string }>
    after: Array<{ id: string }>
  }> = [
    { entityType: 'project', before: previous.projects, after: next.projects },
    { entityType: 'ticket', before: previous.tickets, after: next.tickets },
    { entityType: 'workflow', before: previous.workflows.map((item) => ({ ...item, id: item.templateId })), after: next.workflows.map((item) => ({ ...item, id: item.templateId })) },
  ]
  for (const collection of collections) {
    const beforeById = new Map(collection.before.map((item) => [item.id, item]))
    const afterById = new Map(collection.after.map((item) => [item.id, item]))
    for (const [id, value] of afterById) {
      const old = beforeById.get(id)
      if (!old || !jsonEqual(old, value)) {
        out.push({
          entityType: collection.entityType,
          entityId: id,
          action: 'upsert',
          ...(old ? { before: plainChangeValue(old) } : {}),
          after: plainChangeValue(value),
        })
      }
    }
    for (const [id, value] of beforeById) {
      if (!afterById.has(id)) {
        out.push({
          entityType: collection.entityType,
          entityId: id,
          action: 'delete',
          before: plainChangeValue(value),
        })
      }
    }
  }
  if (!jsonEqual(previous.roles, next.roles)) {
    out.push({
      entityType: 'roles',
      entityId: 'roles',
      action: 'upsert',
      before: plainChangeValue(previous.roles),
      after: plainChangeValue(next.roles),
    })
  }
  const knownActivities = new Set(previous.activities.map((activity) => activity.id))
  for (const activity of next.activities) {
    if (!knownActivities.has(activity.id)) {
      out.push({ entityType: 'event', entityId: activity.id, action: 'upsert', after: plainChangeValue(activity) })
    }
  }
  // 收件箱只报告新增与字段变化；超过上限被裁掉的旧事件不产生删除（云端没有删除语义）。
  const previousInboxById = new Map((previous.inbox ?? []).map((event) => [event.id, event]))
  for (const event of next.inbox ?? []) {
    const old = previousInboxById.get(event.id)
    if (!old || !jsonEqual(old, event)) {
      out.push({
        entityType: 'inbox',
        entityId: event.id,
        action: 'upsert',
        ...(old ? { before: plainChangeValue(old) } : {}),
        after: plainChangeValue(event),
      })
    }
  }
  // 墓碑在正常删除路径里与实体删除同时出现；这里只补“实体早已没有、后来又补写墓碑”的情况。
  const previousTombstones = new Set((previous.tombstones ?? []).map((item) => `${item.entityType}:${item.entityId}`))
  for (const tombstone of next.tombstones ?? []) {
    const key = `${tombstone.entityType}:${tombstone.entityId}`
    if (!previousTombstones.has(key)) {
      out.push({ entityType: tombstone.entityType, entityId: tombstone.entityId, action: 'delete' })
    }
  }
  return out
}

/** 票 id 直接当文件名不安全（导入的文档可能带 ../ 之类），非安全字符走 base64url。 */
function ticketFileName(id: string): string {
  return /^[A-Za-z0-9_-]{1,100}$/.test(id) ? `${id}.json` : `enc-${Buffer.from(id, 'utf8').toString('base64url')}.json`
}

/** 活动按归属拆分：有票的跟票走，项目级 / 孤儿活动留在 index。 */
function splitActivities(state: Store): { byTicket: Map<string, Activity[]>; rest: Activity[] } {
  const ids = new Set(state.tickets.map((t) => t.id))
  const byTicket = new Map<string, Activity[]>()
  const rest: Activity[] = []
  for (const activity of state.activities) {
    if (activity.ticketId && ids.has(activity.ticketId)) {
      const list = byTicket.get(activity.ticketId) ?? []
      list.push(activity)
      byTicket.set(activity.ticketId, list)
    } else {
      rest.push(activity)
    }
  }
  return { byTicket, rest }
}

function indexDocument(revision: number, state: Store): { format: typeof FORMAT_VERSION; revision: number; state: Store } {
  return { format: FORMAT_VERSION, revision, state: { ...state, tickets: [], activities: splitActivities(state).rest } }
}

function mergeLoaded(indexState: Store, files: TicketFile[]): Store {
  const state: Store = {
    ...indexState,
    tickets: files.map((f) => f.ticket),
    activities: [...indexState.activities, ...files.flatMap((f) => f.activities)],
  }
  state.tickets.sort((a, b) => a.createdAt - b.createdAt || a.number - b.number)
  state.activities.sort((a, b) => a.at - b.at)
  return state
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** 文件不存在 → undefined；存在但主文件和 .bak 都解析不了 → 抛 corrupt（绝不静默当空数据）。 */
async function readWithBak(path: string): Promise<{ raw: unknown; fromBak: boolean } | undefined> {
  let primary: Buffer
  try {
    primary = await readFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
    throw new StoreError('无法读取数据文件。', 500)
  }
  const candidates: Buffer[] = [primary]
  try {
    candidates.push(await readFile(`${path}.bak`))
  } catch {
    /* 没有 .bak */
  }
  let lastError: unknown
  for (const [index, buffer] of candidates.entries()) {
    if (buffer.length > MAX_STATE_BYTES) {
      lastError = new StoreError('数据文件过大。', 500)
      continue
    }
    try {
      return { raw: parseJson(buffer.toString('utf8'), '数据文件'), fromBak: index > 0 }
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof StoreError ? lastError : new StoreError('数据文件无法解析。', 500, 'corrupt')
}

/** 解析一个票文件；形状不对返回 undefined（调用方记日志跳过，不影响其他票）。 */
function parseTicketFile(raw: unknown): TicketFile | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const file = raw as { ticket?: unknown; activities?: unknown }
  if (!file.ticket || typeof file.ticket !== 'object') return undefined
  const state = sanitizeStore({ ...emptyStore(), tickets: [file.ticket], activities: Array.isArray(file.activities) ? file.activities : [] })
  const ticket = state.tickets[0]
  if (!ticket) return undefined
  return { format: FORMAT_VERSION, ticket, activities: state.activities }
}

function localStamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

// ── 写路径：写时复制 ──
// mutator 可能改任意票的任意层级。若每次 update 都 structuredClone 全部票，批量建票时每次写入都是 O(N)。
// 这里给每张票套一层 Proxy：第一次写它（含嵌套的 nodeSessions / worktree / 数组）时才克隆这一张，
// 没碰过的票保持原引用，持久化时直接跳过。mutator 抛错时缓存里什么都没改。
const ARRAY_MUTATORS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin'])

/** 票的两层克隆：顶层 + 嵌套容器（nodeSessions / worktree / 各数组）各复制一份，再深的引用不复制（服务层从不原地改）。 */
function cloneTicket(source: Ticket): Ticket {
  // 只克隆真正要写的一张票；必须深到 nodeSessions 等嵌套对象，否则只读快照消费者会观察到
  // 尚未提交的中间值。整库仍保持 copy-on-write，不会回到 O(N) 全量复制。
  return structuredClone(source)
}

interface Draft {
  draft: Store
  /** 被写过的票：id → 克隆（已应用全部修改）。 */
  changed: Map<string, Ticket>
  /** draft.tickets 里的 Proxy 还原成缓存里的原对象（新 push 进来的原样返回）。 */
  resolve(): Ticket[]
}

/** draft 里所有 Proxy → 「读出它当前指向的原值」。跨 draft 也认（服务层会把上一次的引用带进下一次写）。 */
const PROXY_READ = new WeakMap<object, () => unknown>()
const UNWRAP_DEPTH = 12

/**
 * 写回 draft 的值里可能夹着 draft 自己的 Proxy（例如 `[...lease.steps]` 展开后再赋值回去）。
 * 直接存进去，读路径会自己指回自己（RangeError: Maximum call stack size exceeded）。
 * 写之前把 Proxy 还原成它当前指向的原值；没夹 Proxy 就原样返回，不额外分配。
 */
function unwrapDraftValue(value: unknown, depth = 0): unknown {
  if (!value || typeof value !== 'object' || value instanceof Date) return value
  const read = PROXY_READ.get(value as object)
  if (read) {
    const raw = read()
    return raw === value ? value : unwrapDraftValue(raw, depth)
  }
  if (depth >= UNWRAP_DEPTH) return value
  if (Array.isArray(value)) {
    let changed = false
    const out = value.map((item) => {
      const next = unwrapDraftValue(item, depth + 1)
      if (next !== item) changed = true
      return next
    })
    return changed ? out : value
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  let changed = false
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    const next = unwrapDraftValue(item, depth + 1)
    if (next !== item) changed = true
    out[key] = next
  }
  return changed ? out : value
}

function createDraft(state: Store): Draft {
  const changed = new Map<string, Ticket>()
  const sources = new WeakMap<object, Ticket>()
  const proxies = new WeakMap<object, object>()
  const live = (source: Ticket): Ticket => changed.get(source.id) ?? source
  const touch = (source: Ticket): Ticket => {
    const existing = changed.get(source.id)
    if (existing) return existing
    const clone = cloneTicket(source)
    changed.set(source.id, clone)
    return clone
  }
  const readAt = (root: Ticket, path: string[]): unknown => path.reduce<unknown>((node, key) => (node == null ? node : (node as Record<string, unknown>)[key]), live(root))
  const writeAt = (root: Ticket, path: string[]): unknown =>
    path.reduce<unknown>((node, key) => (node == null ? node : (node as Record<string, unknown>)[key]), touch(root))

  const track = (root: Ticket, path: string[], value: unknown): unknown => {
    if (!value || typeof value !== 'object' || value instanceof Date) return value
    const cached = proxies.get(value as object)
    if (cached) return cached
    const traps = {
      get(target: object, prop: string | symbol, receiver: unknown): unknown {
        const inner = Reflect.get(readAt(root, path) as object, prop, receiver)
        if (typeof prop === 'symbol') return inner
        if (Array.isArray(target) && typeof inner === 'function') {
          if (!ARRAY_MUTATORS.has(prop)) return (inner as (...args: unknown[]) => unknown).bind(receiver)
          return (...args: unknown[]) =>
            (writeAt(root, path) as Record<string, (...a: unknown[]) => unknown>)[prop]!(...args.map((arg) => unwrapDraftValue(arg)))
        }
        return track(root, [...path, prop], inner)
      },
      set(_target: object, prop: string | symbol, value: unknown): boolean {
        ;(writeAt(root, path) as Record<string | symbol, unknown>)[prop] = unwrapDraftValue(value)
        return true
      },
      deleteProperty(_target: object, prop: string | symbol): boolean {
        delete (writeAt(root, path) as Record<string | symbol, unknown>)[prop]
        return true
      },
      defineProperty(_target: object, prop: string | symbol, descriptor: PropertyDescriptor): boolean {
        Object.defineProperty(writeAt(root, path), prop, 'value' in descriptor ? { ...descriptor, value: unwrapDraftValue(descriptor.value) } : descriptor)
        return true
      },
      has(_target: object, prop: string | symbol): boolean {
        return prop in (readAt(root, path) as object)
      },
      ownKeys(_target: object): ArrayLike<string | symbol> {
        return Reflect.ownKeys(readAt(root, path) as object)
      },
      getOwnPropertyDescriptor(_target: object, prop: string | symbol): PropertyDescriptor | undefined {
        return Reflect.getOwnPropertyDescriptor(readAt(root, path) as object, prop)
      },
    }
    const proxy = new Proxy(value as object, traps)
    proxies.set(value as object, proxy)
    PROXY_READ.set(proxy, () => readAt(root, path))
    return proxy
  }

  const tickets = state.tickets.map((source) => {
    const proxy = new Proxy(source, {
      get(target: Ticket, prop: string | symbol, receiver: unknown): unknown {
        const inner = Reflect.get(live(source), prop, receiver)
        return typeof prop === 'symbol' ? inner : track(source, [prop], inner)
      },
      set(_target: Ticket, prop: string | symbol, value: unknown): boolean {
        ;(touch(source) as unknown as Record<string | symbol, unknown>)[prop] = unwrapDraftValue(value)
        return true
      },
      deleteProperty(_target: Ticket, prop: string | symbol): boolean {
        delete (touch(source) as unknown as Record<string | symbol, unknown>)[prop]
        return true
      },
      defineProperty(_target: Ticket, prop: string | symbol, descriptor: PropertyDescriptor): boolean {
        Object.defineProperty(touch(source), prop, 'value' in descriptor ? { ...descriptor, value: unwrapDraftValue(descriptor.value) } : descriptor)
        return true
      },
      has(_target: Ticket, prop: string | symbol): boolean {
        return prop in live(source)
      },
      ownKeys(_target: Ticket): ArrayLike<string | symbol> {
        return Reflect.ownKeys(live(source))
      },
      getOwnPropertyDescriptor(_target: Ticket, prop: string | symbol): PropertyDescriptor | undefined {
        return Reflect.getOwnPropertyDescriptor(live(source), prop)
      },
    })
    sources.set(proxy as object, source)
    PROXY_READ.set(proxy as object, () => live(source))
    return proxy
  })

  const draft: Store = {
    ...state,
    projects: state.projects.map((p) => ({ ...p, setupCommands: p.setupCommands ? [...p.setupCommands] : p.setupCommands })),
    tickets,
    activities: state.activities.slice(),
    workflows: state.workflows.slice(),
    roles: state.roles.slice(),
    inbox: state.inbox?.map((e) => ({ ...e })),
    // 工作项对象本身按不可变方式替换（见 WorkbenchService），这里只复制数组容器，
    // 避免每次建票/写票都深拷贝整个 outbox 造成 O(n²)。
    obligations: state.obligations?.slice(),
  }
  return {
    draft,
    changed,
    // Proxy → 被写过的克隆（若写过），否则缓存里的原对象；mutator 新 push 进来的对象原样返回。
    resolve: () =>
      draft.tickets.map((t) => {
        const source = sources.get(t as object)
        return source ? (changed.get(source.id) ?? source) : t
      }),
  }
}

/** 活动数组按票归属做引用比较（活动对象只新增不原地改），找出活动集合变了的票。 */
function ticketsWithChangedActivities(next: Activity[], previous: Activity[]): Set<string> {
  const group = (activities: Activity[]) => {
    const map = new Map<string, Activity[]>()
    for (const activity of activities) {
      if (!activity.ticketId) continue
      const list = map.get(activity.ticketId)
      if (list) list.push(activity)
      else map.set(activity.ticketId, [activity])
    }
    return map
  }
  const a = group(next)
  const b = group(previous)
  const out = new Set<string>()
  for (const [id, list] of a) {
    const prev = b.get(id)
    if (!prev || prev.length !== list.length || list.some((x, i) => x !== prev[i])) out.add(id)
  }
  for (const id of b.keys()) if (!a.has(id)) out.add(id)
  return out
}

export function createStore(root: string): JsonStore {
  if (typeof root !== 'string' || !root.trim()) throw new Error('alflow-workbench: 数据目录未配置')
  const indexPath = join(root, INDEX_FILE)
  const legacyPath = join(root, LEGACY_STATE_FILE)
  const ticketsDir = join(root, TICKETS_DIR)
  const backupsDir = join(root, BACKUPS_DIR)
  const syncMigrationMarker = join(backupsDir, '.sync-v2-migrated')
  let cache: { revision: number; state: Store } | undefined
  const listeners = new Set<(changes: StoreChange[]) => void>()
  let queue: Promise<unknown> = Promise.resolve()

  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task)
    queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** tmp → .bak → rename；单文件超限拒绝写；失败不留 tmp。 */
  async function atomicWrite(path: string, payload: string): Promise<void> {
    if (Buffer.byteLength(payload) > MAX_STATE_BYTES) throw new StoreError('数据过大，未保存。', 413, 'too_large')
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, payload, 'utf8')
      try {
        await copyFile(path, `${path}.bak`)
      } catch {
        /* 首次写入没有旧文件 */
      }
      await renameWithRetry(temporary, path)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      if (error instanceof StoreError) throw error
      throw new StoreError(`数据写入失败：${(error as Error)?.message ?? String(error)}`, 500)
    }
  }

  async function removeStaleTemps(dir: string): Promise<void> {
    try {
      for (const name of await readdir(dir)) {
        if (name.endsWith('.tmp')) await rm(join(dir, name), { force: true })
      }
    } catch {
      /* 目录不存在 */
    }
  }

  /** 恢复中途崩溃：tickets 被挪走但新目录还没就位时，优先回滚到 previous-*，否则完成 restoring。 */
  async function recoverTicketsDir(): Promise<void> {
    if (await exists(ticketsDir)) {
      await rm(join(root, 'tickets.restoring'), { recursive: true, force: true }).catch(() => undefined)
      for (const name of await readdir(root).catch(() => [] as string[])) {
        if (name.startsWith('tickets.previous-')) await rm(join(root, name), { recursive: true, force: true }).catch(() => undefined)
      }
      return
    }
    const entries = await readdir(root).catch(() => [] as string[])
    const previous = entries.filter((n) => n.startsWith('tickets.previous-')).sort().at(-1)
    if (previous) {
      await rename(join(root, previous), ticketsDir)
      return
    }
    if (await exists(join(root, 'tickets.restoring'))) await rename(join(root, 'tickets.restoring'), ticketsDir)
  }

  async function readTicketFiles(dir: string, options: { lenient: boolean }): Promise<TicketFile[]> {
    const lenient = options.lenient
    if (!(await exists(dir))) return []
    const out: TicketFile[] = []
    for (const name of (await readdir(dir)).filter((n) => n.endsWith('.json')).sort()) {
      const path = join(dir, name)
      let read: { raw: unknown; fromBak: boolean } | undefined
      try {
        read = await readWithBak(path)
      } catch (error) {
        if (!lenient) throw error
        console.error(`[alflow-workbench] 票文件损坏且无可用 .bak，已跳过：${path}`)
        continue
      }
      if (!read) continue
      const parsed = parseTicketFile(read.raw)
      if (!parsed) {
        if (!lenient) throw new StoreError(`票文件格式不正确：${name}`, 500, 'corrupt')
        console.error(`[alflow-workbench] 票文件格式不正确，已跳过：${path}`)
        continue
      }
      if (read.fromBak) console.error(`[alflow-workbench] 票文件损坏，已回退 .bak：${path}`)
      out.push(parsed)
    }
    return out
  }

  /** 格式 1（state.json 整档）→ 格式 2：先写全部票文件，再写 index.json（切换点），最后把旧文件留作 .bak。 */
  async function migrateLegacy(): Promise<{ revision: number; state: Store }> {
    const buffer = await readFile(legacyPath)
    if (buffer.length > MAX_STATE_BYTES) throw new StoreError('数据文件过大。', 500)
    const { revision, state } = parseDocument(buffer)
    await mkdir(ticketsDir, { recursive: true })
    await removeStaleTemps(ticketsDir)
    const split = splitActivities(state)
    const keep = new Set<string>()
    for (const ticket of state.tickets) {
      const name = ticketFileName(ticket.id)
      keep.add(name)
      const file: TicketFile = { format: FORMAT_VERSION, ticket, activities: split.byTicket.get(ticket.id) ?? [] }
      await atomicWrite(join(ticketsDir, name), `${JSON.stringify(file, null, 2)}\n`)
    }
    for (const name of await readdir(ticketsDir)) {
      if (name.endsWith('.json') && !keep.has(name)) await rm(join(ticketsDir, name), { force: true })
    }
    const indexState: Store = { ...state, tickets: [], activities: split.rest }
    await atomicWrite(indexPath, `${JSON.stringify(indexDocument(revision, { ...indexState, tickets: state.tickets }), null, 2)}\n`)
    try {
      await rename(legacyPath, `${legacyPath}.bak`)
    } catch {
      /* 已被上一次迁移移走 */
    }
    console.error(`[alflow-workbench] 已从 ${LEGACY_STATE_FILE} 迁移到 ${INDEX_FILE} + ${TICKETS_DIR}/（${state.tickets.length} 张票，rev ${revision}）`)
    return { revision, state }
  }

  async function load(): Promise<{ revision: number; state: Store }> {
    if (cache) return cache
    await mkdir(root, { recursive: true })
    await removeStaleTemps(root)
    await recoverTicketsDir()
    const indexRead = await readWithBak(indexPath)
    if (!indexRead) {
      if (await exists(legacyPath)) {
        cache = await migrateLegacy()
        return cache
      }
      cache = { revision: 0, state: emptyStore() }
      return cache
    }
    if (indexRead.fromBak) console.error(`[alflow-workbench] ${INDEX_FILE} 损坏，已回退 .bak`)
    const doc = parseDocument(indexRead.raw)
    // 上次迁移在「写完 index.json、还没挪走 state.json」之间崩溃：补上收尾。
    if (await exists(legacyPath)) await rename(legacyPath, `${legacyPath}.bak`).catch(() => undefined)
    const files = await readTicketFiles(ticketsDir, { lenient: true })
    cache = { revision: doc.revision, state: mergeLoaded(doc.state, files) }
    if (!(await exists(syncMigrationMarker))) {
      // 白名单新增的字段由 sanitizeStore 在内存里补齐；首次迁移前保留一份完整旧档，之后每次写入再自然落盘。
      if (cache.revision > 0) await backupUnlocked('pre-sync-migration')
      await mkdir(backupsDir, { recursive: true })
      await writeFile(syncMigrationMarker, '1\n', 'utf8')
    }
    return cache
  }

  /** 只写脏票（改动 / 新增 / 活动变化）；删掉的票连 .bak 一起删；index.json 每次都写（revision 在里面）。 */
  async function persist(next: { revision: number; state: Store }, previous: Store, dirty: Set<string>): Promise<void> {
    await mkdir(ticketsDir, { recursive: true })
    const nextById = new Map(next.state.tickets.map((t) => [t.id, t]))
    const nextSplit = splitActivities(next.state)
    const prevIds = new Set(previous.tickets.map((t) => t.id))
    for (const id of prevIds) {
      if (nextById.has(id)) continue
      const name = ticketFileName(id)
      await rm(join(ticketsDir, name), { force: true })
      await rm(join(ticketsDir, `${name}.bak`), { force: true })
    }
    for (const [id, ticket] of nextById) {
      if (!dirty.has(id)) continue
      const file: TicketFile = { format: FORMAT_VERSION, ticket, activities: nextSplit.byTicket.get(id) ?? [] }
      await atomicWrite(join(ticketsDir, ticketFileName(id)), `${JSON.stringify(file, null, 2)}\n`)
    }
    await atomicWrite(indexPath, `${JSON.stringify(indexDocument(next.revision, next.state), null, 2)}\n`)
  }

  async function readManifest(dir: string): Promise<BackupManifest> {
    const raw = await readWithBak(join(dir, 'manifest.json'))
    const parsed = raw?.raw as Partial<BackupManifest> | undefined
    const info = await stat(dir).catch(() => undefined)
    return {
      id: parsed?.id ?? dir.split('/').at(-1) ?? 'unknown',
      createdAt: parsed?.createdAt ?? info?.mtimeMs ?? 0,
      revision: parsed?.revision ?? 0,
      tickets: parsed?.tickets ?? 0,
      projects: parsed?.projects ?? 0,
      label: parsed?.label,
    }
  }

  async function backupUnlocked(label?: string): Promise<BackupManifest> {
    const current = await load()
    const id = `${localStamp()}-${randomUUID().slice(0, 8)}`
    const dir = join(backupsDir, id)
    await mkdir(join(dir, TICKETS_DIR), { recursive: true })
    await writeFile(join(dir, INDEX_FILE), `${JSON.stringify(indexDocument(current.revision, current.state), null, 2)}\n`, 'utf8')
    for (const name of await readdir(ticketsDir).catch(() => [] as string[])) {
      if (name.endsWith('.json')) await copyFile(join(ticketsDir, name), join(dir, TICKETS_DIR, name))
    }
    const manifest: BackupManifest = {
      id,
      createdAt: Date.now(),
      revision: current.revision,
      tickets: current.state.tickets.length,
      projects: current.state.projects.length,
      label,
    }
    await writeFile(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    const all = (await readdir(backupsDir).catch(() => [] as string[])).sort()
    for (const stale of all.slice(0, Math.max(0, all.length - BACKUP_KEEP))) {
      await rm(join(backupsDir, stale), { recursive: true, force: true }).catch(() => undefined)
    }
    return manifest
  }

  return {
    snapshot() {
      return serialize(async () => {
        const current = await load()
        return { revision: current.revision, state: current.state }
      })
    },
    read() {
      return serialize(async () => {
        const current = await load()
        return { revision: current.revision, state: structuredClone(current.state) }
      })
    },
    update<T>(mutator: (state: Store) => T | Promise<T>, options: StoreUpdateOptions = {}) {
      return serialize(async () => {
        const current = await load()
        const { draft, changed, resolve } = createDraft(current.state)
        const result = await mutator(draft)
        if (options.shouldCommit && !options.shouldCommit(result)) {
          return { revision: current.revision, result }
        }
        const prevById = new Map(current.state.tickets.map((t) => [t.id, t]))
        const draftTickets = resolve()
        const dirty = new Set(changed.keys())
        for (const ticket of draftTickets) {
          // 远端合并会直接替换数组项，不经过票内 Proxy 的 changed 表；对象引用变化也必须视为脏。
          if (!prevById.has(ticket.id) || prevById.get(ticket.id) !== ticket) dirty.add(ticket.id)
        }
        for (const id of ticketsWithChangedActivities(draft.activities, current.state.activities)) dirty.add(id)
        // mutator 可能用 .map()/展开 从带 Proxy 的数组派生出新数组再赋回去（如 workflowSteps.map），
        // 里面会残留 Proxy；落盘前按 JSON 往返把脏票实体化成纯数据（读取走 Proxy 的 get，拿到的是最新值）。
        const dirtyTickets = draftTickets.filter((t) => dirty.has(t.id)).map((t) => JSON.parse(JSON.stringify(t)) as Ticket)
        // 只收敛改动过的票；没改的票保持原引用，不做 O(N) 重建。
        const sanitized = {
          ...sanitizeStore({ ...draft, tickets: dirtyTickets, obligations: [] }),
          obligations: draft.obligations ?? [],
        }
        const sanitizedById = new Map(sanitized.tickets.map((t) => [t.id, t]))
        const tickets = draftTickets.flatMap((t) =>
          dirty.has(t.id) ? (sanitizedById.has(t.id) ? [sanitizedById.get(t.id)!] : []) : [prevById.get(t.id) ?? t],
        )
        const next = { revision: current.revision + 1, state: { ...sanitized, tickets } }
        await persist(next, current.state, dirty)
        cache = next
        if (options.source !== 'remote' && listeners.size) {
          const changes = diffStore(current.state, next.state)
          if (options.localOnlyInboxReadIds?.size) {
            for (const change of changes) {
              if (change.entityType === 'inbox' && options.localOnlyInboxReadIds.has(change.entityId)) {
                change.localOnlyInboxRead = true
              }
            }
          }
          if (changes.length) {
            for (const listener of listeners) {
              try {
                listener(changes)
              } catch (error) {
                console.error('[alflow-workbench] store change listener failed:', error)
              }
            }
          }
        }
        return { revision: next.revision, result }
      })
    },
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async meta() {
      const current = await serialize(() => load())
      return {
        root,
        file: indexPath,
        format: FORMAT_VERSION,
        revision: current.revision,
        tickets: current.state.tickets.length,
        projects: current.state.projects.length,
        backups: (await readdir(backupsDir).catch(() => [] as string[])).length,
      }
    },
    export() {
      return serialize(async () => {
        const current = await load()
        return structuredClone({ revision: current.revision, state: current.state })
      })
    },
    import(document: unknown) {
      return serialize(async () => {
        const current = await load()
        const parsed = parseDocument(document)
        const next = { revision: parsed.revision + 1, state: parsed.state }
        await persist(next, current.state, new Set(next.state.tickets.map((t) => t.id)))
        cache = next
        return { revision: next.revision, tickets: next.state.tickets.length, projects: next.state.projects.length }
      })
    },
    backup(label) {
      return serialize(() => backupUnlocked(label))
    },
    listBackups() {
      return serialize(async () => {
        const dirs = (await readdir(backupsDir).catch(() => [] as string[])).sort().reverse()
        const out: BackupManifest[] = []
        for (const id of dirs) {
          const info = await stat(join(backupsDir, id)).catch(() => null)
          if (!info?.isDirectory()) continue
          out.push(await readManifest(join(backupsDir, id)))
        }
        return out
      })
    },
    restore(id, options) {
      return serialize(async () => {
        if (options?.confirm !== true) throw new StoreError('恢复快照会覆盖当前全部数据，需要二次确认。', 428, 'confirm_required')
        if (!/^[0-9A-Za-z-]{1,80}$/.test(id)) throw new StoreError('快照 id 不合法。', 400, 'invalid_backup_id')
        const dir = join(backupsDir, id)
        if (!(await exists(dir))) throw new StoreError(`快照不存在：${id}`, 404, 'backup_not_found')
        const current = await load()
        await backupUnlocked('pre-restore')
        const indexRaw = await readWithBak(join(dir, INDEX_FILE))
        if (!indexRaw) throw new StoreError(`快照 ${id} 缺少 ${INDEX_FILE}。`, 500, 'backup_corrupt')
        const snapshot = parseDocument(indexRaw.raw)
        const files = await readTicketFiles(join(dir, TICKETS_DIR), { lenient: false })
        const state = mergeLoaded(snapshot.state, files)
        const revision = Math.max(current.revision, snapshot.revision) + 1
        const staging = join(root, 'tickets.restoring')
        await rm(staging, { recursive: true, force: true })
        await mkdir(staging, { recursive: true })
        for (const file of files) {
          await writeFile(join(staging, ticketFileName(file.ticket.id)), `${JSON.stringify(file, null, 2)}\n`, 'utf8')
        }
        const previous = join(root, `tickets.previous-${Date.now()}`)
        let moved = false
        try {
          await rename(ticketsDir, previous)
          moved = true
        } catch {
          /* 还没有 tickets 目录 */
        }
        await rename(staging, ticketsDir)
        if (moved) await rm(previous, { recursive: true, force: true })
        await atomicWrite(indexPath, `${JSON.stringify(indexDocument(revision, state), null, 2)}\n`)
        cache = { revision, state }
        return { ...(await readManifest(dir)), restoredRevision: revision }
      })
    },
  }
}
