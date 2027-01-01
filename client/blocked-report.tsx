// #155 · blocked 四要素卡（任务详情顶部；设计 §3.8）。
// 旧 blocked（无结构化 blockedReport）回退为一行原文，不渲染空的四要素标签块。
import type { Activity, Ticket } from './api'
import type { BlockedAttempt, BlockedReport } from '../src/domain/ai-intervention'

export const BLOCKED_CARD_CSS = `
.af-blocked{border:1px solid color-mix(in srgb,var(--af-danger) 30%,var(--af-border));background:var(--af-danger-soft);border-radius:12px;padding:12px 14px;margin-top:10px;outline:none}
.af-blocked-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.af-blocked-title{font-size:14px;font-weight:650;color:var(--af-danger);margin:0;line-height:1.35}
.af-blocked-meta{font-size:11px;color:var(--af-text-2);margin-left:auto}
.af-blocked-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.af-blocked-cell{background:var(--af-surface);border:1px solid var(--af-border-soft);border-radius:8px;padding:8px 10px;min-width:0}
.af-blocked-cell.is-action{border-color:color-mix(in srgb,var(--af-accent) 40%,transparent);background:var(--af-accent-soft)}
.af-blocked-cell.is-action .af-blocked-label{color:var(--af-accent)}
.af-blocked-label{font-size:11px;font-weight:600;color:var(--af-text-2);margin:0 0 3px}
.af-blocked-text{font-size:12px;line-height:1.55;color:var(--af-text);overflow-wrap:anywhere;white-space:pre-wrap;margin:0}
.af-blocked-tried{margin:0;padding-left:18px;font-size:12px;line-height:1.55;color:var(--af-text);overflow-wrap:anywhere}
.af-blocked-tried li{margin:2px 0}
.af-blocked-attempt-outcome{display:block;color:var(--af-text-2)}
.af-blocked-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
.af-blocked-btn{height:30px;padding:0 12px;border-radius:8px;border:1px solid var(--af-border);background:var(--af-surface);color:var(--af-text);font-size:12px;cursor:pointer}
.af-blocked-btn.is-primary{border-color:var(--af-accent);background:var(--af-accent);color:#fff;font-weight:600}
.af-blocked-legacy{font-size:12px;line-height:1.55;color:var(--af-text);overflow-wrap:anywhere;white-space:pre-wrap}
@container (max-width:560px){.af-blocked-grid{grid-template-columns:minmax(0,1fr)}}
`

function nonEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 四要素是否完整（写入侧校验的读侧同口径）：四块都必须有非空内容，tried 至少 1 条。 */
export function isBlockedReportComplete(report: BlockedReport | undefined | null): report is BlockedReport {
  if (!report || typeof report !== 'object') return false
  const tried = Array.isArray(report.tried) ? report.tried : []
  const validTried = tried.some((item) => {
    return !!item && typeof item === 'object' && (nonEmpty((item as BlockedAttempt).attempt) || nonEmpty((item as BlockedAttempt).outcome) || nonEmpty((item as BlockedAttempt).evidence))
  })
  return !!nonEmpty(report.where) && !!nonEmpty(report.why) && !!nonEmpty(report.whatYouMustDo) && validTried
}

/** 历史 blocked 的原始记录：取最近一条进入 blocked 的流转活动文案（读不到时返回空串）。 */
export function legacyBlockedReason(activities: readonly Activity[]): string {
  for (let index = activities.length - 1; index >= 0; index -= 1) {
    const activity = activities[index]!
    if (activity.type === 'transition' && activity.to === 'blocked' && nonEmpty(activity.text)) return activity.text.trim()
  }
  for (let index = activities.length - 1; index >= 0; index -= 1) {
    const activity = activities[index]!
    if (activity.type === 'stop' && nonEmpty(activity.text)) return activity.text.trim()
  }
  return ''
}

function attemptedText(item: BlockedAttempt): { attempt: string; outcome: string; evidence: string } {
  return { attempt: nonEmpty(item.attempt), outcome: nonEmpty(item.outcome), evidence: nonEmpty(item.evidence) }
}

export function BlockedReportCard({
  ticket,
  activities,
  nodeLabel,
  onReply,
  onViewTrace,
}: {
  ticket: Ticket
  activities: readonly Activity[]
  nodeLabel: (nodeId: string) => string
  onReply: () => void
  onViewTrace: () => void
}) {
  if (ticket.status !== 'blocked') return null
  const report = ticket.blockedReport
  const complete = isBlockedReportComplete(report)
  if (!complete) {
    const reason = legacyBlockedReason(activities)
    return (
      <div className="af-blocked" data-testid="blocked-card" data-focus="deliverable" tabIndex={-1}>
        <style>{BLOCKED_CARD_CSS}</style>
        <div className="af-blocked-head">
          <h3 className="af-blocked-title">任务被阻塞</h3>
        </div>
        <div className="af-blocked-legacy">
          这条阻塞记录没有结构化原因（历史数据）。原始记录：{reason || '未留下原始记录'}
        </div>
      </div>
    )
  }
  const structured = report!
  const nodeId = structured.nodeId ?? ticket.blockedFrom
  const metaParts: string[] = []
  if (nodeId) metaParts.push(nodeLabel(nodeId))
  if (typeof structured.round === 'number') metaParts.push(`第 ${structured.round} 轮`)
  if (typeof structured.at === 'number' && structured.at > 0) metaParts.push(new Date(structured.at).toLocaleString('zh-CN', { hour12: false }))
  return (
    <div className="af-blocked" data-testid="blocked-card" data-focus="deliverable" tabIndex={-1}>
      <style>{BLOCKED_CARD_CSS}</style>
      <div className="af-blocked-head">
        <h3 className="af-blocked-title">任务被阻塞，AI 解决不了</h3>
        {metaParts.length > 0 && <span className="af-blocked-meta">{metaParts.join(' · ')}</span>}
      </div>
      <div className="af-blocked-grid">
        <div className="af-blocked-cell" data-testid="blocked-where">
          <div className="af-blocked-label">卡在哪</div>
          <p className="af-blocked-text">{structured.where}</p>
        </div>
        <div className="af-blocked-cell" data-testid="blocked-why">
          <div className="af-blocked-label">为什么解不了</div>
          <p className="af-blocked-text">{structured.why}</p>
        </div>
        <div className="af-blocked-cell" data-testid="blocked-tried">
          <div className="af-blocked-label">试过什么</div>
          <ul className="af-blocked-tried">
            {structured.tried.map((item, index) => {
              const attempt = attemptedText(item)
              return (
                <li key={index}>
                  {attempt.attempt}
                  {attempt.outcome && <span className="af-blocked-attempt-outcome">结果：{attempt.outcome}</span>}
                  {attempt.evidence && <span className="af-blocked-attempt-outcome">证据：{attempt.evidence}</span>}
                </li>
              )
            })}
          </ul>
        </div>
        <div className="af-blocked-cell is-action" data-testid="blocked-action">
          <div className="af-blocked-label">需要你做什么</div>
          <p className="af-blocked-text">{structured.whatYouMustDo}</p>
        </div>
      </div>
      <div className="af-blocked-actions">
        <button type="button" className="af-blocked-btn is-primary" onClick={onReply}>回复并继续</button>
        <button type="button" className="af-blocked-btn" onClick={onViewTrace}>查看尝试记录</button>
      </div>
    </div>
  )
}
