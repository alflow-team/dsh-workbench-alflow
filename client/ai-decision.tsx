// #155 · 任务轨迹里的「AI 自主决策」标记行（设计 §3.7 / §9）。
// 合入现有任务轨迹时间流：同一容器、同一 rolePill + 行盒语法；只用
// 虚线左边框 + 「◆ AI 自主决策」标志 chip + 固定 actor「AI」区分。不新建区块 / 面板 / 卡片列表。
import { useId, useState } from 'react'
import type { Activity } from './api'
import { AI_INTERVENTION_LABEL, isAiIntervention } from '../src/domain/ai-intervention'
import { RichText } from './rich-text'

export const AI_DECISION_LABEL = 'AI 自主决策'
export const AI_DECISION_CHIP_TITLE = 'AI 自主决策：AI 自己决定，没有来问你'

export interface AiDecisionView {
  hasDetails: boolean
  summary: string
  source: string
  request: string
  decision: string
  rationale: string
  /** 折叠行尾的 `· {档位}`；档位缺失时退化为 `· 来源：{来源}`，都没有则为空串。 */
  meta: string
  /** 展开体「当时档位」的值：{档位} · 来源：{来源} · {节点} · 第 {N} 轮。 */
  originLine: string
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function tierText(value: unknown): string {
  if (isAiIntervention(value)) return AI_INTERVENTION_LABEL[value]
  return clean(value)
}

/** Activity.aiDecision 的展示读模型（纯函数，供行组件与测试共用）。 */
export function aiDecisionView(activity: Activity, nodeLabel?: (nodeId: string) => string): AiDecisionView {
  const record = activity.aiDecision
  const request = clean(record?.request)
  const decision = clean(record?.decision)
  const rationale = clean(record?.rationale)
  const source = clean(record?.source)
  const tier = tierText(record?.tier)
  const hasDetails = !!(request || decision || rationale)
  const summary = decision || request || clean(activity.text).split('\n')[0] || AI_DECISION_LABEL
  const meta = tier ? `· ${tier}` : source ? `· 来源：${source}` : ''
  const originParts: string[] = []
  if (tier) originParts.push(tier)
  if (source) originParts.push(`来源：${source}`)
  if (activity.nodeId) originParts.push(nodeLabel ? (nodeLabel(activity.nodeId) || activity.nodeId) : activity.nodeId)
  if (typeof activity.round === 'number') originParts.push(`第 ${activity.round} 轮`)
  return {
    hasDetails,
    summary,
    source,
    request,
    decision,
    rationale,
    meta,
    originLine: originParts.join(' · ') || '—',
  }
}

/** AI 自主决策行（默认折叠，点「展开」在同一行内展开四字段；无结构化字段时降级为 text 全文）。 */
export function AiDecisionRow({
  activity,
  nodeLabel,
}: {
  activity: Activity
  nodeLabel?: (nodeId: string) => string
}) {
  const [expanded, setExpanded] = useState(false)
  const [rawExpanded, setRawExpanded] = useState(false)
  const bodyId = useId()
  const view = aiDecisionView(activity, nodeLabel)
  const text = activity.text || ''
  const long = text.length > 420
  const time = new Date(activity.at).toLocaleTimeString('zh-CN', { hour12: false })
  const actorChip = (
    <span
      title="AI"
      style={{
        fontSize: 11,
        flexShrink: 0,
        padding: '1px 6px',
        borderRadius: 999,
        border: '1px solid var(--af-border-soft)',
        background: 'var(--af-surface-2)',
        color: 'var(--af-text-2)',
        maxHeight: 18,
        lineHeight: '14px',
        whiteSpace: 'nowrap',
      }}
    >
      AI
    </span>
  )
  const flagChip = (
    <span
      data-testid="ai-decision-chip"
      title={AI_DECISION_CHIP_TITLE}
      aria-label={AI_DECISION_CHIP_TITLE}
      style={{
        fontSize: 11,
        fontWeight: 600,
        height: 18,
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        padding: '0 7px',
        borderRadius: 999,
        background: 'var(--af-accent-soft)',
        color: 'var(--af-accent)',
        whiteSpace: 'nowrap',
        flexShrink: 0,
      }}
    >
      <span aria-hidden="true">◆</span>
      {AI_DECISION_LABEL}
    </span>
  )
  const timeSpan = (
    <span style={{ fontSize: 11, opacity: 0.55, fontVariantNumeric: 'tabular-nums', flexShrink: 0, paddingTop: 2 }}>
      {time}
    </span>
  )

  return (
    <div
      data-testid="ai-decision-row"
      data-ai-decision-id={activity.id}
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '6px 8px',
        padding: '7px 9px',
        borderRadius: 8,
        background: 'transparent',
        borderLeft: '2px dashed var(--af-accent)',
      }}
    >
      {timeSpan}
      {actorChip}
      {flagChip}
      {view.hasDetails ? (
        <>
          <span
            title={view.summary}
            style={{
              flex: '1 1 120px',
              minWidth: 120,
              fontSize: 12,
              fontWeight: 600,
              color: 'var(--af-text)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {view.summary}
          </span>
          {view.meta && <span style={{ fontSize: 11, color: 'var(--af-text-2)', flexShrink: 0 }}>{view.meta}</span>}
          <button
            type="button"
            data-testid="ai-decision-toggle"
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => setExpanded((value) => !value)}
            style={{
              border: 0,
              background: 'transparent',
              color: 'var(--af-accent)',
              fontSize: 11,
              padding: '2px 4px',
              cursor: 'pointer',
              minHeight: 24,
              flexShrink: 0,
            }}
          >
            {expanded ? '收起' : '展开'}
          </button>
          {expanded && (
            <dl
              id={bodyId}
              data-testid="ai-decision-body"
              style={{
                flexBasis: '100%',
                margin: '6px 0 0',
                display: 'grid',
                gap: 6,
              }}
            >
              {[
                ['原请求', view.request],
                ['决定', view.decision],
                ['理由 · 证据', view.rationale],
                ['当时档位', view.originLine],
              ].map(([label, value]) => (
                <div key={label} style={{ display: 'grid', gridTemplateColumns: '76px 1fr', gap: 8 }}>
                  <dt style={{ fontSize: 11, color: 'var(--af-text-2)' }}>{label}</dt>
                  <dd style={{ margin: 0, fontSize: 12, color: 'var(--af-text)', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>
                    {value || '—'}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </>
      ) : (
        <div style={{ flexBasis: '100%', minWidth: 0, marginTop: 2 }}>
          <div style={long && !rawExpanded ? { maxHeight: 132, overflow: 'hidden', position: 'relative' } : undefined}>
            <RichText text={text} ticketId={activity.ticketId} style={{ fontSize: 12 }} />
          </div>
          {long && (
            <button
              type="button"
              onClick={() => setRawExpanded((value) => !value)}
              style={{
                border: 0,
                background: 'transparent',
                color: 'var(--af-accent)',
                fontSize: 11,
                padding: '2px 4px',
                cursor: 'pointer',
              }}
            >
              {rawExpanded ? '收起' : `展开全文（${text.length} 字）`}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
