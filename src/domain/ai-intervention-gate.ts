// #155 · AI 介入频率的宿主侧判定（纯函数，无 IO）。
// 三档语义（PRD §4.3）：
//   autonomous   → 除人工确认 gate / 硬门禁外，非 gate 等待回复请求一律由 AI 自决；
//   key_only     → 只有 PRD §4.2 的四类关键决策才问用户，其余自决；
//   ask_on_doubt → 现状：AI 有实质疑问就问（默认）。
// 这里只判断「这一次非 gate 的等待回复请求要不要问用户」；人工确认 gate 的判定在
// service.isHumanWorkflowGate / route.humanGateOf，二者不受本模块影响。
import { AI_INTERVENTION_LABEL, normalizeAiIntervention, type AiIntervention } from './ai-intervention'
import type { BlockedAttempt, BlockedReport } from './ai-intervention'

/** 等待回复请求的来源（与 PRD §4.4 的 S1–S5 对应）。 */
export type AiInterventionSource = 'ask_user' | 'questions' | 'open_question' | 'decision' | 'review' | 'feedback'

/** PRD §4.2 的四类关键决策。 */
export const KEY_DECISION_CATEGORIES = ['K1', 'K2', 'K3', 'K4'] as const
export type KeyDecisionCategory = (typeof KEY_DECISION_CATEGORIES)[number]

export const KEY_DECISION_CATEGORY_LABEL: Record<KeyDecisionCategory, string> = {
  K1: '改需求 / 范围 / 验收标准',
  K2: '不可逆或对外（合并、发布、删数据、对外发送、花钱）',
  K3: '需要用户提供的权限、账号、凭据或业务取舍',
  K4: '多个合理方案代价差很大',
}

export interface AiDecisionClassification {
  /** 关键决策类别 K1–K4；给出即按关键决策处理。 */
  keyCategory?: string
  /** true=关键决策；false=非关键；缺省=拿不准（key_only 下按关键决策保守问用户）。 */
  keyDecision?: boolean
}

export interface AiInterventionVerdict {
  tier: AiIntervention
  action: 'ask' | 'self_decide'
  /** 是否按关键决策归类（含「拿不准 → 保守按关键」）。 */
  key: boolean
  /** 判定依据（一句话，审计 rationale 的固定前缀）。 */
  basis: string
}

export function normalizeKeyDecisionCategory(value: unknown): KeyDecisionCategory | undefined {
  if (typeof value !== 'string') return undefined
  const upper = value.trim().toUpperCase()
  return (KEY_DECISION_CATEGORIES as readonly string[]).includes(upper) ? (upper as KeyDecisionCategory) : undefined
}

/** 合法性校验：keyDecision 必须是 boolean（或缺省）；keyCategory 必须是 K1–K4（或缺省）。 */
export function invalidClassificationReason(classification: AiDecisionClassification | undefined): string | undefined {
  if (!classification) return undefined
  if (classification.keyDecision !== undefined && typeof classification.keyDecision !== 'boolean') {
    return 'keyDecision 必须是 boolean。'
  }
  if (classification.keyCategory !== undefined && classification.keyCategory !== '' && !normalizeKeyDecisionCategory(classification.keyCategory)) {
    return 'keyCategory 只能是 K1 / K2 / K3 / K4（或省略）。'
  }
  return undefined
}

/** 是否按「关键决策」归类：给了 K1–K4 类别，或 keyDecision === true；都不给 = 拿不准（保守按关键）。 */
export function isKeyDecision(classification: AiDecisionClassification | undefined): boolean {
  if (normalizeKeyDecisionCategory(classification?.keyCategory)) return true
  if (classification?.keyDecision === true) return true
  if (classification?.keyDecision === false) return false
  // 拿不准且误判代价可能大 → 按关键决策，问用户（PRD §4.2 硬规则 3）。
  return true
}

/** 只做判定、不改状态：返回这一次非 gate 等待回复请求该不该问用户。 */
export function judgeAiIntervention(
  tierInput: unknown,
  classification?: AiDecisionClassification,
): AiInterventionVerdict {
  const tier = normalizeAiIntervention(tierInput)
  const key = isKeyDecision(classification)
  const label = AI_INTERVENTION_LABEL[tier]
  if (tier === 'autonomous') {
    return {
      tier, action: 'self_decide', key,
      basis: `按「${label}」档位：除人工确认 gate 与硬门禁外，非 gate 的等待回复请求一律由 AI 自决。`,
    }
  }
  if (tier === 'ask_on_doubt') {
    return { tier, action: 'ask', key, basis: `按「${label}」档位：AI 有实质疑问就问用户（现状）。` }
  }
  // key_only
  if (key) {
    const category = normalizeKeyDecisionCategory(classification?.keyCategory)
    return {
      tier, action: 'ask', key: true,
      basis: category
        ? `按「${label}」档位：命中关键决策 ${category}（${KEY_DECISION_CATEGORY_LABEL[category]}），问用户。`
        : `按「${label}」档位：关键决策（或分类不确定，按关键决策保守处理），问用户。`,
    }
  }
  return {
    tier, action: 'self_decide', key: false,
    basis: `按「${label}」档位：不属于 K1–K4 关键决策（可查证、可回滚、惯例内），由 AI 自决并留理由。`,
  }
}

/** 调用方没给 decision / rationale 时的兜底文本（结论式，不编造证据）。 */
export function defaultAiDecisionText(tier: AiIntervention, source: AiInterventionSource): { decision: string; rationale: string } {
  const label = AI_INTERVENTION_LABEL[tier]
  return {
    decision: `按「${label}」档位不等待用户回复：沿用当前任务上下文的最合理方案继续推进。`,
    rationale: `AI 介入频率 = ${label}；本次来源 ${source} 属于非人工确认 gate 的等待回复请求，按档位由 AI 自决。` +
      '未收到用户补充信息，按现有上下文取最合理默认；该决定可在本记录中回看。',
  }
}

export function clampText(value: unknown, max: number): string {
  return typeof value === 'string' ? [...value.trim()].slice(0, max).join('') : ''
}

export interface NormalizedBlockedReport {
  ok: true
  report: BlockedReport
}
export interface InvalidBlockedReport {
  ok: false
  code: string
  message: string
}

/** 写入侧 blocked 四要素校验（PRD F5 / AC-18）：四块必须非空，tried 至少一条且每条有 attempt + 结果或证据。 */
export function normalizeBlockedReportInput(raw: unknown): NormalizedBlockedReport | InvalidBlockedReport {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'blocked_report_required', message: '置 blocked 必须提供结构化 blockedReport：{ where, tried, why, whatYouMustDo }。' }
  }
  const source = raw as Record<string, unknown>
  const where = clampText(source.where, 2000)
  const why = clampText(source.why, 4000)
  const whatYouMustDo = clampText(source.whatYouMustDo, 2000)
  const missing: string[] = []
  if (!where) missing.push('卡在哪（where）')
  if (!why) missing.push('为什么解不了（why）')
  if (!whatYouMustDo) missing.push('需要你做什么（whatYouMustDo）')
  if (!Array.isArray(source.tried) || source.tried.length === 0) missing.push('试过什么（tried 至少一条）')
  if (missing.length) {
    return { ok: false, code: 'blocked_report_incomplete', message: `blocked 四要素不完整，缺少：${missing.join('、')}。` }
  }
  const tried: BlockedAttempt[] = []
  const bad: string[] = []
  for (const item of source.tried as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) { bad.push('tried 项必须是对象 { attempt, outcome?, evidence? }'); continue }
    const o = item as Record<string, unknown>
    const attempt = clampText(o.attempt, 2000)
    const outcome = clampText(o.outcome, 2000)
    const evidence = clampText(o.evidence, 4000)
    if (!attempt) { bad.push('tried 项缺 attempt'); continue }
    if (!outcome && !evidence) { bad.push(`「${attempt.slice(0, 40)}」缺结果 / 证据`); continue }
    tried.push({ attempt, ...(outcome ? { outcome } : {}), ...(evidence ? { evidence } : {}) })
  }
  if (tried.length === 0 || bad.length > 0) {
    return {
      ok: false, code: 'blocked_report_incomplete',
      message: `试过什么（tried）每条都要有尝试 + 结果或证据（至少一条有效尝试）：${bad.slice(0, 5).join('；') || '没有有效尝试'}。`,
    }
  }
  const nodeId = clampText(source.nodeId, 120)
  const round = typeof source.round === 'number' && Number.isSafeInteger(source.round) ? source.round : undefined
  const at = typeof source.at === 'number' && Number.isFinite(source.at) && source.at > 0 ? source.at : undefined
  return {
    ok: true,
    report: {
      where, tried, why, whatYouMustDo,
      ...(nodeId ? { nodeId } : {}),
      ...(round !== undefined ? { round } : {}),
      ...(at !== undefined ? { at } : {}),
    },
  }
}

/** blocked 上报的收件箱标题：任务被阻塞：<卡在哪 一句话>（≤40 字）。 */
export function blockedFailureTitle(where: string): string {
  const flat = where.replace(/\s+/g, ' ').trim()
  const chars = [...flat]
  const head = chars.length <= 30 ? flat : chars.slice(0, 30).join('') + '…'
  return [...`任务被阻塞：${head || '需要你处理'}`].slice(0, 40).join('')
}

/** user.blocking_failure 消息 detail 的写入上限（与 domain/messages.ts 的 recipient=user 上限一致）。 */
export const BLOCKED_FAILURE_DETAIL_MAX = 1000
const BLOCKED_FAILURE_DETAIL_NOTE = '\n…（完整四要素见任务详情 blocked 卡）'

/**
 * #155 · 审查 B2：blocked 四要素入库的 detail 摘要，按码点保证 ≤ 1000 字。
 * 四要素校验允许 where 2000 / why 4000 / whatYouMustDo 2000 字；若直接拼接会超过
 * messages.ts 的 detail 上限（1000）并让合法 blockedReport 的 moveTicket 抛 detail_too_long。
 * 超长时截断并注明完整四要素见任务详情 blocked 卡（Ticket.blockedReport 保留全文）。
 */
export function blockedFailureDetail(report: Pick<BlockedReport, 'where' | 'tried' | 'why' | 'whatYouMustDo'>): string {
  const tried = (report.tried ?? []).map((item, index) => {
    const prefix = `${index + 1}. `
    if (typeof item === 'string') return `${prefix}${item}`
    const evidence = item.evidence ? `（证据：${item.evidence}）` : ''
    return `${prefix}${item.attempt}${item.outcome ? ` → ${item.outcome}` : ''}${evidence}`
  }).join('\n')
  const full = [`卡在哪：${report.where}`, `试过什么：${tried}`, `为什么解不了：${report.why}`, `需要你做什么：${report.whatYouMustDo}`].join('\n')
  const chars = [...full]
  if (chars.length <= BLOCKED_FAILURE_DETAIL_MAX) return full
  const note = [...BLOCKED_FAILURE_DETAIL_NOTE]
  return chars.slice(0, BLOCKED_FAILURE_DETAIL_MAX - note.length).join('') + BLOCKED_FAILURE_DETAIL_NOTE
}
