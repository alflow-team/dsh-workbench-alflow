// M21：迁 done 时还有后续节点，必须显式确认跳过并写原因（看板拖拽 / 详情按钮共用）。
import { useState } from 'react'

export interface SkipAsk {
  to: string
  nodes: Array<{ nodeId: string; title: string }>
}

export function SkipRemainingDialog(props: {
  ask: SkipAsk | null
  onConfirm: (reason: string) => void
  onCancel: () => void
}) {
  const { ask, onConfirm, onCancel } = props
  const [reason, setReason] = useState('')
  if (!ask) return null
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="跳过剩余节点"
      style={{ position: 'fixed', inset: 0, background: 'var(--af-mask)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 80 }}
      onClick={onCancel}
    >
      <div
        style={{ background: 'var(--af-surface)', color: 'var(--af-text)', borderRadius: 6, padding: 14, width: 420, maxWidth: '92vw' }}
        onClick={(e) => e.stopPropagation()}
      >
        <strong style={{ fontSize: 14 }}>还有后续节点没走</strong>
        <div style={{ fontSize: 12, opacity: 0.75, marginTop: 6 }}>
          直接完成会跳过：{ask.nodes.map((n) => n.title).join('、')}。确实不需要走完（本地交付 / 收编 / hotfix）时，写清原因再继续。
        </div>
        <textarea
          autoFocus
          rows={3}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="跳过原因（必填，写进活动流）"
          aria-label="跳过原因"
          style={{ width: '100%', boxSizing: 'border-box', marginTop: 8, fontSize: 13, padding: 6 }}
        />
        <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', marginTop: 8 }}>
          <button type="button" onClick={onCancel} style={{ fontSize: 12, padding: '4px 10px' }}>
            取消
          </button>
          <button
            type="button"
            disabled={!reason.trim()}
            onClick={() => onConfirm(reason.trim())}
            style={{ fontSize: 12, padding: '4px 10px', background: 'var(--af-accent)', color: '#fff', border: 'none', borderRadius: 4 }}
          >
            确认跳过并完成
          </button>
        </div>
      </div>
    </div>
  )
}
