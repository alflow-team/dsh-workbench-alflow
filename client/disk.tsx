// M12-D / M26：磁盘水位（各项目 worktree 占用 + 阈值）与可配天数清理入口。挂在项目环境面板里。
import { useEffect, useState } from 'react'
import { columnLabel, command, formatBytes, type Project, type Ticket, type WorkbenchSettings } from './api'

interface DiskReport {
  projects: { projectId: string; bytes: number }[]
  totalBytes: number
  thresholdBytes: number
  created: { id: string; detail: string }[]
}

export interface CleanupCandidate {
  ticket: Ticket
  missing: boolean
  dirty: boolean
  idleDays: number
}

const STATUS_LABEL: Record<string, string> = { done: '完成', cancelled: '取消', blocked: '阻塞' }
const btn: React.CSSProperties = { padding: '3px 8px', fontSize: 12, cursor: 'pointer' }

export function DiskPanel(props: {
  projectId: string
  projects: Project[]
  settings?: WorkbenchSettings
  onChanged: () => Promise<void>
  onError: (msg: string) => void
}) {
  const { projectId, projects, settings, onChanged, onError } = props
  const [report, setReport] = useState<DiskReport | null>(null)
  const [busy, setBusy] = useState(false)
  const [gb, setGb] = useState('')
  const [days, setDays] = useState('')
  const [candidates, setCandidates] = useState<CleanupCandidate[] | null>(null)

  useEffect(() => {
    setGb(settings?.diskWarnBytes ? String(+(settings.diskWarnBytes / 1024 ** 3).toFixed(2)) : '')
  }, [settings?.diskWarnBytes])
  useEffect(() => {
    setDays(settings?.cleanupAfterDays ? String(settings.cleanupAfterDays) : '')
  }, [settings?.cleanupAfterDays])

  const scan = async () => {
    setBusy(true)
    try {
      const r = await command<DiskReport>({ op: 'disk.scan', input: {} })
      if (!r.ok || !r.result) return onError(r.error?.message ?? '统计占用失败')
      setReport(r.result)
      if (r.result.created.length) await onChanged()
    } finally {
      setBusy(false)
    }
  }
  // 打开环境面板时统计一次（du 异步跑，期间显示「统计中」）。
  useEffect(() => {
    void scan()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const saveThreshold = async () => {
    const value = gb.trim() ? Number(gb) : null
    if (value !== null && (!Number.isFinite(value) || value < 0.1)) return onError('阈值请填不小于 0.1 GB 的数字')
    const dayValue = days.trim() ? Number(days) : null
    if (dayValue !== null && (!Number.isInteger(dayValue) || dayValue < 1 || dayValue > 365)) return onError('清理天数请填 1–365 的整数')
    const r = await command<WorkbenchSettings>({
      op: 'settings.update',
      input: { diskWarnBytes: value === null ? null : Math.round(value * 1024 ** 3), cleanupAfterDays: dayValue === null ? null : dayValue },
    })
    if (!r.ok) return onError(r.error?.message ?? '保存失败')
    await onChanged()
    await scan()
  }

  const cleanupAll = async () => {
    if (!window.confirm('将清理当前项目所有已结束 / 归档且达到清理天数的工作区；有未提交改动的会跳过。任务本身保留。确定？')) return
    setBusy(true)
    try {
      const r = await command<{ cleaned: unknown[]; skipped: { ticketId: string; reason: string }[] }>({
        op: 'disk.cleanupAll',
        input: { projectId },
      })
      if (!r.ok || !r.result) return onError(r.error?.message ?? '清理失败')
      const skipped = r.result.skipped
      const dirty = skipped.filter((s) => s.reason === 'dirty').length
      await onChanged()
      await scan()
      onError(`已清理 ${r.result.cleaned.length} 个工作区${dirty ? `，${dirty} 个有未提交改动已跳过` : ''}`)
    } finally {
      setBusy(false)
    }
  }

  const openCleanup = async () => {
    const r = await command<CleanupCandidate[]>({ op: 'disk.candidates', input: { projectId } })
    if (!r.ok) return onError(r.error?.message ?? '读取可清理列表失败')
    setCandidates(r.result ?? [])
  }

  const over = !!report && report.totalBytes > report.thresholdBytes
  const nameOf = (id: string) => projects.find((p) => p.id === id)?.name ?? id

  return (
    <div style={{ minWidth: 0 }} data-testid="disk-panel">
      <div style={{ fontSize: 12, fontWeight: 600 }}>
        工作区磁盘占用
        <span style={{ fontWeight: 400, opacity: 0.55, marginLeft: 6 }}>阈值 {report ? formatBytes(report.thresholdBytes) : settings?.diskWarnBytes ? formatBytes(settings.diskWarnBytes) : '默认 5 GiB'}</span>
      </div>
      {report ? (
        <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 2 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
            <span style={{ fontWeight: 600, color: over ? 'var(--af-danger)' : 'inherit' }}>总计 {formatBytes(report.totalBytes)}</span>
            {over && <span style={{ color: 'var(--af-danger)', fontSize: 11 }}>超过阈值，已提醒到收件箱</span>}
            {report.projects.length === 0 && <span style={{ opacity: 0.5 }}>还没有工作区</span>}
          </div>
          {report.projects.map((p) => (
            <div key={p.projectId} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, opacity: 0.8 }}>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{nameOf(p.projectId)}</span>
              <span style={{ fontFamily: 'ui-monospace, monospace', flexShrink: 0 }}>{formatBytes(p.bytes)}</span>
            </div>
          ))}
        </div>
      ) : (
        <div style={{ opacity: 0.5 }}>{busy ? '统计中…' : '未统计'}</div>
      )}
      <div style={{ display: 'flex', gap: 4, marginTop: 4, flexWrap: 'wrap', alignItems: 'center' }}>
        <input type="number" min={0.1} step={0.1} value={gb} onChange={(e) => setGb(e.target.value)} placeholder="5" style={{ width: 64, fontSize: 12, padding: '3px 6px' }} title="告警阈值（GB）" />
        <span style={{ fontSize: 11, opacity: 0.6 }}>GB</span>
        <button type="button" style={btn} onClick={() => void saveThreshold()}>
          保存阈值
        </button>
        <button type="button" style={btn} onClick={() => void scan()} disabled={busy}>
          重新统计
        </button>
        <input type="number" min={1} max={365} step={1} value={days} onChange={(e) => setDays(e.target.value)} placeholder="7" style={{ width: 48, fontSize: 12, padding: '3px 6px' }} title="终态 / 归档后多少天可清理" />
        <span style={{ fontSize: 11, opacity: 0.6 }}>天后可清理</span>
        <button type="button" style={btn} onClick={() => void openCleanup()}>
          清理工作区…
        </button>
        <button type="button" style={btn} onClick={() => void cleanupAll()} disabled={busy}>
          清理全部已完成任务
        </button>
      </div>
      <div style={{ fontSize: 10, opacity: 0.5, marginTop: 4 }}>超过阈值每个项目只提醒一次；清理只列终态 / 归档且达到清理天数（默认 7 天）的任务。</div>
      {candidates && (
        <CleanupDialog
          candidates={candidates}
          onClose={() => setCandidates(null)}
          onError={onError}
          onDone={async (msg) => {
            setCandidates(null)
            onError(msg)
            await onChanged()
            await scan()
          }}
        />
      )}
    </div>
  )
}

function CleanupDialog(props: { candidates: CleanupCandidate[]; onClose: () => void; onDone: (msg: string) => Promise<void>; onError: (msg: string) => void }) {
  const { candidates, onClose, onDone, onError } = props
  const [selected, setSelected] = useState<Set<string>>(() => new Set(candidates.filter((c) => !c.dirty).map((c) => c.ticket.id)))
  const [discard, setDiscard] = useState(false)
  const [busy, setBusy] = useState(false)
  const hasDirty = candidates.some((c) => c.dirty)
  // Esc 只关这个对话框，不冒泡到 Desktop 的全局 Esc（会把整个嵌入面板关掉）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])
  const toggle = (id: string, dirty: boolean) => {
    if (dirty && !discard) return
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const run = async () => {
    const chosen = candidates.filter((c) => selected.has(c.ticket.id))
    if (chosen.length === 0) return
    const dirtyCount = chosen.filter((c) => c.dirty).length
    const msg = `将清理 ${chosen.length} 个工作区（目录 + 分支）${dirtyCount ? `，其中 ${dirtyCount} 个有未提交改动会被放弃` : ''}。任务本身保留。确定？`
    if (!window.confirm(msg)) return
    setBusy(true)
    try {
      const r = await command<{ cleaned: unknown[]; skipped: { ticketId: string; reason: string }[] }>({
        op: 'disk.cleanup',
        input: { ticketIds: chosen.map((c) => c.ticket.id), force: discard },
      })
      if (!r.ok || !r.result) return onError(r.error?.message ?? '清理失败')
      const skippedText = r.result.skipped.length ? `，跳过 ${r.result.skipped.length} 个（${r.result.skipped.map((s) => s.reason).join(', ')}）` : ''
      await onDone(`已清理 ${r.result.cleaned.length} 个工作区${skippedText}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      role="dialog"
      aria-label="清理工作区"
      onClick={onClose}
      style={{ position: 'absolute', inset: 0, background: 'var(--af-mask)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50 }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{ background: 'var(--af-surface)', color: 'var(--af-text)', border: '1px solid var(--af-border)', borderRadius: 6, padding: 14, width: 580, maxWidth: '92%', maxHeight: '70%', overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12 }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <strong>可清理的工作区（已结束 / 归档且达到清理天数）</strong>
          <button style={btn} onClick={onClose}>
            关闭
          </button>
        </div>
        {candidates.length === 0 && <div style={{ opacity: 0.6 }}>没有可清理的工作区</div>}
        {candidates.map((c) => {
          const checked = selected.has(c.ticket.id)
          const disabled = c.dirty && !discard
          return (
            <label key={c.ticket.id} style={{ display: 'flex', gap: 8, alignItems: 'baseline', padding: '4px 0', borderTop: '1px solid rgba(127,127,127,0.2)', opacity: disabled ? 0.5 : 1 }}>
              <input type="checkbox" checked={checked} disabled={disabled} onChange={() => toggle(c.ticket.id, c.dirty)} />
              <span style={{ flexShrink: 0 }}>#{c.ticket.number}</span>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{c.ticket.title}</span>
              <span style={{ opacity: 0.6, flexShrink: 0 }}>{c.ticket.archived ? '已归档' : (STATUS_LABEL[c.ticket.status] ?? columnLabel(c.ticket.workflowSteps, c.ticket.status))}</span>
              <span style={{ opacity: 0.6, flexShrink: 0 }}>闲置 {c.idleDays} 天</span>
              <span style={{ color: c.dirty ? 'var(--af-danger)' : c.missing ? 'var(--af-warn)' : 'inherit', opacity: 0.85, flexShrink: 0 }}>
                {c.missing ? '目录已不存在' : c.dirty ? '有未提交改动' : '干净'}
              </span>
            </label>
          )
        })}
        {hasDirty && (
          <label style={{ display: 'flex', gap: 6, alignItems: 'center', color: 'var(--af-danger)' }}>
            <input
              type="checkbox"
              checked={discard}
              onChange={(e) => {
                setDiscard(e.target.checked)
                if (!e.target.checked) setSelected((prev) => new Set([...prev].filter((id) => !candidates.find((c) => c.ticket.id === id)?.dirty)))
              }}
            />
            放弃选中任务的未提交改动
          </label>
        )}
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', alignItems: 'center' }}>
          <span style={{ opacity: 0.6, marginRight: 'auto' }}>
            已选 {selected.size} / {candidates.length}
          </span>
          <button style={btn} onClick={onClose}>
            取消
          </button>
          <button style={{ ...btn, background: 'var(--af-danger-soft)', color: 'var(--af-danger)' }} disabled={busy || selected.size === 0} onClick={() => void run()}>
            清理选中
          </button>
        </div>
      </div>
    </div>
  )
}
