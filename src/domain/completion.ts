// 完成方式（done 细分）与「待发版」判定：纯函数，host / 工具 / 客户端共用。
//
// 规则：
// - 完成方式必须由本票流程声明；没声明的流程（老模板 / software-dev-standard）不接受完成方式。
// - 声明了 requiresVersion 的方式，迁 done 必须带版本号。
// - 老票没有 completion 字段：显示「完成」，不做任何迁移。
// - 「待发版」节点：显式 awaitingRelease=true，或节点标题 / 名称正好是「待发版」。

import type { CompletionModeDef, Ticket, TicketCompletion, TicketReleaseRecord, WorkflowDef, WorkflowStepDef } from './types'
import { findStep } from './workflow'

export const RELEASE_WAITING_LABEL = '待发版'
/** 发版回写默认写入的方式：id 优先 `released`，其次名称「已上线」。 */
export const RELEASED_MODE_ID = 'released'
export const RELEASED_MODE_NAME = '已上线'

export interface CompletionInput {
  modeId: string
  version?: string
  releaseTicketId?: string
}

/** 发布记录入参（与完成方式解耦）：版本号必填。 */
export interface ReleaseRecordInput {
  version: string
  releaseTicketId?: string
}

export type ReleaseRecordErrorCode =
  | 'release_version_required'
  | 'invalid_version'
  | 'release_ticket_not_found'
  | 'release_record_only_on_done'

export type ReleaseRecordCheck =
  | { ok: true; record: TicketReleaseRecord }
  | { ok: false; code: ReleaseRecordErrorCode; message: string }

export type CompletionErrorCode =
  | 'completion_only_on_done'
  | 'completion_mode_not_declared'
  | 'invalid_completion_mode'
  | 'completion_version_required'
  | 'invalid_version'
  | 'release_ticket_not_found'

export type CompletionCheck =
  | { ok: true; mode: CompletionModeDef; record: TicketCompletion }
  | { ok: false; code: CompletionErrorCode; message: string }

const MAX_MODES = 20
const MAX_ID = 120
const MAX_NAME = 200
const MAX_VERSION = 120

const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '')

/**
 * 审计文本控制字符集（#24 FR-7.1，单一常量）：C0 控制字符 + DEL / C1（含 U+0085 NEL）+ 行 / 段分隔符
 * U+2028 / U+2029 + bidi override U+202A–U+202E + bidi isolate U+2066–U+2069。
 * 这些字符会原样进活动文本 / 下拉 / 看板列标题，带换行就能伪造一行，bidi 还能视觉倒序。
 */
export const AUDIT_CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]/
const AUDIT_CONTROL_CHARS_GLOBAL = /[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]+/g

/** 把控制字符折叠成单个空格（#24 FR-7.3：落盘 / 同步入站 / 审计 reason 用清洗而不是拒绝）。 */
export function foldAuditText(value: string): string {
  return value.replace(AUDIT_CONTROL_CHARS_GLOBAL, ' ').trim()
}

export type VersionCheck = { ok: true; version: string } | { ok: false; message: string }

/**
 * 版本号归一化 + 校验（安全审查 L-S7）：
 * - 非字符串按「缺失」处理（沿用必填错误码，不改成类型错误）；
 * - 含控制字符 / 换行直接拒绝（不静默清洗，避免调用方以为写进去了）；
 * - 长度沿用现有上限（超出按上限截断）。
 * 发版回写、迁 done 带完成方式 / 发布记录、补写三条路径都走这里。
 */
export function normalizeVersion(value: unknown): VersionCheck {
  if (typeof value !== 'string') return { ok: true, version: '' }
  if (AUDIT_CONTROL_CHARS.test(value)) return { ok: false, message: '版本号不能包含换行或控制字符。' }
  return { ok: true, version: value.trim().slice(0, MAX_VERSION) }
}

/**
 * 归一化模板里的完成方式声明：去空、去重、截断；不做合法性判定。
 * 落盘 / 同步入站也走这里，所以 id / name 的控制字符在这里折叠成空格（写入路径的校验是另一层，会先拒绝）。
 */
export function normalizeCompletionModes(raw: unknown): CompletionModeDef[] {
  if (!Array.isArray(raw)) return []
  const out: CompletionModeDef[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const o = (item ?? {}) as Record<string, unknown>
    const id = text(typeof o.id === 'string' ? foldAuditText(o.id) : o.id, MAX_ID)
    const name = text(typeof o.name === 'string' ? foldAuditText(o.name) : o.name, MAX_NAME)
    if (!id || !name || seen.has(id)) continue
    seen.add(id)
    out.push({ id, name, ...(o.requiresVersion === true ? { requiresVersion: true } : {}) })
    if (out.length >= MAX_MODES) break
  }
  return out
}

/** 校验完成方式声明：id / 名称非空、id 唯一。返回归一化结果和错误列表。 */
export function validateCompletionModes(raw: unknown): { ok: boolean; modes: CompletionModeDef[]; errors: string[] } {
  const errors: string[] = []
  if (raw === undefined || raw === null) return { ok: true, modes: [], errors }
  if (!Array.isArray(raw)) return { ok: false, modes: [], errors: ['completionModes 必须是数组'] }
  const ids = new Set<string>()
  raw.forEach((item, index) => {
    const o = (item ?? {}) as Record<string, unknown>
    const id = text(o.id, MAX_ID)
    const name = text(o.name, MAX_NAME)
    if (!id) errors.push(`完成方式 #${index + 1} 缺少 id`)
    if (!name) errors.push(`完成方式 ${id || `#${index + 1}`} 缺少名称`)
    if (id && ids.has(id)) errors.push(`完成方式 id 重复：${id}`)
    if (id) ids.add(id)
  })
  if (raw.length > MAX_MODES) errors.push(`完成方式最多 ${MAX_MODES} 个`)
  return { ok: errors.length === 0, modes: normalizeCompletionModes(raw), errors }
}

/** 本票流程声明的完成方式：优先票快照，老票回落到当前模板。 */
export function declaredCompletionModes(
  ticket: Pick<Ticket, 'workflowCompletionModes' | 'workflowId'>,
  workflow?: Pick<WorkflowDef, 'completionModes'> | undefined,
): CompletionModeDef[] {
  if (ticket.workflowCompletionModes?.length) return ticket.workflowCompletionModes
  return normalizeCompletionModes(workflow?.completionModes)
}

/**
 * 校验一次完成方式写入。releaseTicketExists 由调用方提供（纯函数不碰 store）。
 * 返回可直接落盘的记录（方式名做快照）。
 */
export function resolveCompletion(
  ticket: Pick<Ticket, 'workflowCompletionModes' | 'workflowId' | 'status'>,
  workflow: Pick<WorkflowDef, 'completionModes'> | undefined,
  input: CompletionInput | undefined,
  options: { now: number; releaseTicketExists?: (id: string) => boolean; requireDone?: boolean } = { now: Date.now() },
): CompletionCheck {
  const modeId = text(input?.modeId, MAX_ID)
  if (!modeId) {
    return { ok: false, code: 'invalid_completion_mode', message: '完成方式必须给 modeId。' }
  }
  if (options.requireDone && ticket.status !== 'done') {
    return { ok: false, code: 'completion_only_on_done', message: '只有已完成的票才能写完成方式。' }
  }
  const modes = declaredCompletionModes(ticket, workflow)
  if (!modes.length) {
    return {
      ok: false,
      code: 'completion_mode_not_declared',
      message: '本票流程没有声明完成方式，不能带完成方式；请先在模板里声明 completionModes。',
    }
  }
  const mode = modes.find((m) => m.id === modeId)
  if (!mode) {
    return {
      ok: false,
      code: 'invalid_completion_mode',
      message: `完成方式 ${modeId} 不在本票流程声明里（可选：${modes.map((m) => `${m.id}=${m.name}`).join('、')}）。`,
    }
  }
  const versionCheck = normalizeVersion(input?.version)
  if (!versionCheck.ok) return { ok: false, code: 'invalid_version', message: versionCheck.message }
  const version = versionCheck.version
  if (mode.requiresVersion && !version) {
    return { ok: false, code: 'completion_version_required', message: `完成方式「${mode.name}」必须带版本号。` }
  }
  const releaseTicketId = text(input?.releaseTicketId, MAX_ID)
  if (releaseTicketId && options.releaseTicketExists && !options.releaseTicketExists(releaseTicketId)) {
    return { ok: false, code: 'release_ticket_not_found', message: `发版票不存在：${releaseTicketId}` }
  }
  return {
    ok: true,
    mode,
    record: {
      modeId: mode.id,
      modeName: mode.name,
      ...(version ? { version } : {}),
      ...(releaseTicketId ? { releaseTicketId } : {}),
      at: options.now,
    },
  }
}

/** 发版回写默认写哪个方式：id=released，其次名称「已上线」；都没有则不猜。 */
export function pickReleasedMode(modes: readonly CompletionModeDef[]): CompletionModeDef | undefined {
  return modes.find((m) => m.id === RELEASED_MODE_ID) ?? modes.find((m) => m.name === RELEASED_MODE_NAME)
}

/** 这个节点是不是「待发版」节点。 */
export function isAwaitingReleaseStep(step: WorkflowStepDef | null | undefined): boolean {
  if (!step) return false
  if (step.awaitingRelease === true) return true
  return step.title === RELEASE_WAITING_LABEL || step.name === RELEASE_WAITING_LABEL
}

/**
 * 发版票身份（L-S6 / #24 安全整改 S-10）：**读时派生** —— 按票冻结的 workflowId 查本机当前流程模板，
 * 只有 `WorkflowDef.kind === 'release'` 才是发版票。票上的 `releaseTicket` 布尔只是快照缓存，
 * 不再作为授权依据（同步入站给普通票打 releaseTicket:true 不能把它变成发版票；只改 kind 的覆盖导入
 * 也无需逐票刷新，下一次判定自然用新 kind，R2-M1 / R2-M2）。
 *
 * - 子任务永不单独发版（R2-L2）：有 parentId 直接 false。
 * - 模板缺失 → false（fail-closed）。
 * - 不再按「流程里有待发版 / 发布审批节点」推断：req-flow / software-dev-standard 都带这类节点。
 */
export function isReleaseTicket(
  ticket: Pick<Ticket, 'workflowId' | 'parentId'>,
  workflows: readonly Pick<WorkflowDef, 'templateId' | 'kind'>[],
): boolean {
  if (ticket.parentId) return false
  return workflows.some((workflow) => workflow.templateId === ticket.workflowId && workflow.kind === 'release')
}

/**
 * 票当前是否停在「待发版」节点。
 * #30：子任务永远不单独发版（随父任务级联写发布记录），即使流程把它挪到待发版节点也不算。
 */
export function isAwaitingRelease(ticket: Pick<Ticket, 'status' | 'workflowSteps' | 'parentId'>): boolean {
  if (ticket.parentId) return false
  return isAwaitingReleaseStep(findStep(ticket.workflowSteps, ticket.status))
}

/**
 * done 票的展示文案：「完成 · 已上线 · 1.36.31」/「完成 · 未发布」/「完成」。
 * - done + 完成方式 + 版本 → 「完成 · 已上线 · 1.36.31」
 * - done + 完成方式（无版本）→ 「完成 · 未发布」
 * - done + 只有发布记录（流程没声明完成方式）→ 「完成 · 已随 1.36.31 发布」
 * - 老票两者都没有 → 「完成」。
 */
export function completionLabel(
  ticket: Pick<Ticket, 'status' | 'completion' | 'releaseRecord' | 'workflowCompletionModes' | 'workflowId'>,
  workflow?: Pick<WorkflowDef, 'completionModes'> | undefined,
  base = '完成',
): string {
  if (ticket.status !== 'done') return base
  const completion = ticket.completion
  const version = ticket.releaseRecord?.version ?? completion?.version
  if (completion) {
    const modes = declaredCompletionModes(ticket, workflow)
    const name = completion.modeName || modes.find((m) => m.id === completion.modeId)?.name || completion.modeId
    return [base, name, version].filter(Boolean).join(' · ')
  }
  if (ticket.releaseRecord) return `${base} · 已随 ${ticket.releaseRecord.version} 发布`
  return base
}

/**
 * 列表「已上线」筛选：有发布记录，或完成方式是「已上线」（id=released / 名称「已上线」）。
 * 流程没声明完成方式、但发版回写写了发布记录的票也算已上线。
 */
export function isReleasedTicket(
  ticket: Pick<Ticket, 'status' | 'completion' | 'releaseRecord' | 'workflowCompletionModes' | 'workflowId'>,
  workflow?: Pick<WorkflowDef, 'completionModes'> | undefined,
): boolean {
  if (ticket.status !== 'done') return false
  if (ticket.releaseRecord) return true
  const completion = ticket.completion
  if (!completion) return false
  // #24 FR-11：统一按本票声明里被 pickReleasedMode 选中的那个方式判定（id=released 优先，其次 name=已上线）。
  const picked = pickReleasedMode(declaredCompletionModes(ticket, workflow))
  if (picked) return completion.modeId === picked.id
  // 声明被改过的老票没有可选项时回落旧规则。
  return completion.modeId === RELEASED_MODE_ID || completion.modeName === RELEASED_MODE_NAME
}
/** 校验一次发布记录写入：版本号必填；发版票 id 给了就必须存在。 */
export function resolveReleaseRecord(
  input: ReleaseRecordInput | undefined,
  options: { now: number; releaseTicketExists?: (id: string) => boolean } = { now: Date.now() },
): ReleaseRecordCheck {
  const versionCheck = normalizeVersion(input?.version)
  if (!versionCheck.ok) return { ok: false, code: 'invalid_version', message: versionCheck.message }
  const version = versionCheck.version
  if (!version) {
    return { ok: false, code: 'release_version_required', message: '发布记录必须带版本号。' }
  }
  const releaseTicketId = text(input?.releaseTicketId, MAX_ID)
  if (releaseTicketId && options.releaseTicketExists && !options.releaseTicketExists(releaseTicketId)) {
    return { ok: false, code: 'release_ticket_not_found', message: `发版票不存在：${releaseTicketId}` }
  }
  return {
    ok: true,
    record: { version, ...(releaseTicketId ? { releaseTicketId } : {}), at: options.now },
  }
}
