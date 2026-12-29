// #102 · C：发版事实对账的纯数据层（normalize + 期望版本推导）。
// 只读校验：这里的任何结果都不参与拒绝判定。
import type { Ticket, TicketReleaseVerification } from './types'

const text = (value: unknown, max = 300): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

const timestamp = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined

export function normalizeReleaseVerification(value: unknown): TicketReleaseVerification | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const out: TicketReleaseVerification = {}
  const expectedVersion = text(raw.expectedVersion, 120)
  const observedVersion = text(raw.observedVersion, 120)
  const observedSha = text(raw.observedSha, 160)
  const source = text(raw.source, 500)
  const detail = text(raw.detail, 1000)
  if (expectedVersion) out.expectedVersion = expectedVersion
  if (observedVersion) out.observedVersion = observedVersion
  if (observedSha) out.observedSha = observedSha
  if (source) out.source = source
  if (detail) out.detail = detail
  const matchedAt = timestamp(raw.matchedAt)
  if (matchedAt !== undefined) out.matchedAt = matchedAt
  const checkedAt = timestamp(raw.checkedAt)
  if (checkedAt !== undefined) out.checkedAt = checkedAt
  if (raw.mismatch === true) out.mismatch = true
  if (raw.docsOnly === true) out.docsOnly = true
  const autoRecordedAt = timestamp(raw.autoRecordedAt)
  if (autoRecordedAt !== undefined) out.autoRecordedAt = autoRecordedAt
  const autoRecordError = text(raw.autoRecordError, 500)
  if (autoRecordError) out.autoRecordError = autoRecordError
  return Object.keys(out).length ? out : undefined
}

/**
 * #114 B2：两次对账的「结论」是否相同 —— 除 checkedAt 外全部字段一致。
 * 相同就不要再写票面 / 刷新 checkedAt（否则 updatedAt 变 → 同步 outbox 增长 → 永动写入）。
 */
export function sameReleaseVerificationOutcome(
  before: TicketReleaseVerification | undefined,
  next: TicketReleaseVerification,
): boolean {
  if (!before) return false
  return before.mismatch === next.mismatch
    && before.expectedVersion === next.expectedVersion
    && before.observedVersion === next.observedVersion
    && before.observedSha === next.observedSha
    && before.matchedAt === next.matchedAt
    && before.source === next.source
    && before.detail === next.detail
    && before.docsOnly === next.docsOnly
    && before.autoRecordedAt === next.autoRecordedAt
    && before.autoRecordError === next.autoRecordError
}

export function cleanVersion(value: string | undefined | null): string | undefined {
  const trimmed = text(value, 120)
  if (!trimmed) return undefined
  return trimmed.replace(/^v/i, '').trim() || undefined
}

/** 版本相等（忽略首尾空白 / 前导 v）。只做事实比对，从不作为拒绝依据。 */
export function versionsMatch(expected: string | undefined, observed: string | undefined): boolean {
  const a = cleanVersion(expected)
  const b = cleanVersion(observed)
  return !!a && !!b && a.toLowerCase() === b.toLowerCase()
}

function versionFromText(value: string | undefined, preferLabelled = false): string | undefined {
  if (!value) return undefined
  // #70 M1：版本号可带站点等前缀（site-1.0.0），需整段捕获以定位 docs/releases/<version>.md；也允许前导 v。
  const token = '((?:[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*[-_])?v?\\d+\\.\\d+\\.\\d+(?:[-+][0-9A-Za-z.-]+)?)'
  const all = () => [...value.matchAll(new RegExp(token, 'g'))].map((m) => m[1] as string)
  // 描述：「版本号：1.36.44」或「**1.36.43**」
  const labelled = value.match(new RegExp('版本号?\\s*[：:]\\s*' + token))
  // 标题：「发版 1.36.44：…」「发版 1.36.43（hotfix #81）…」
  const titled = value.match(new RegExp('(?:^|[\\s（(：:])' + token))
  // #102 审查 L1：描述里可能先提到别的版本（「基于 1.36.42 修复，版本号：1.36.43」）——描述优先取标注「版本号」的。
  if (preferLabelled) return labelled?.[1] ?? titled?.[1]
  // #86 R6-2：标题派生优先级 ——
  // ① 「发版 <版本>」/「发版：<版本>」（允许 v 前缀）直接取它；
  const releasePrefixed = value.match(new RegExp('发版\\s*[：:]?\\s*' + token))
  if (releasePrefixed) return releasePrefixed[1]
  // ② 否则若同时存在「无字母前缀的纯数字版本」与「带前缀版本」，优先纯数字；
  const versions = all()
  const plain = versions.find((item) => /^[vV]?\d/.test(item))
  if (plain) return plain
  // ③ 否则取第一个（含 labelled 兜底）。
  return versions[0] ?? titled?.[1] ?? labelled?.[1]
}

/** 发版票的期望版本：完成方式 / 发布记录优先，其次标题 / 描述里的版本号。 */
export function expectedReleaseVersion(
  ticket: Pick<Ticket, 'title' | 'description' | 'completion' | 'releaseRecord'>,
): string | undefined {
  return cleanVersion(ticket.completion?.version)
    ?? cleanVersion(ticket.releaseRecord?.version)
    // #70 R6-1（非阻断顺手修）：标题 / 描述里允许前导 v（「发版 v1.2.3」），版本号统一去掉前导 v 再定位发版记录。
    ?? cleanVersion(versionFromText(ticket.title))
    ?? cleanVersion(versionFromText(ticket.description, true))
}

/** 文档票（无 update.json / 无公网产物）：只记 docs-only，跳过版本比对。 */
export function isDocsOnlyReleaseTicket(ticket: Pick<Ticket, 'title' | 'description'>): boolean {
  return /docs-only|无公网产物|文档票/i.test(`${ticket.title}\n${ticket.description}`)
}
