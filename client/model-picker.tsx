// 新建会话前的模型选择：先选 provider/model/effort，再创建会话。
// 目录来自 platform.modelCatalog；选择结果由 startTaskSession 在会话创建后应用到 session。
import { useEffect, useState } from 'react'
import type { ModelCatalogView } from '../src/host/agent-session'
import { command } from './api'
import { useEnterSubmit } from './enter-submit'

export interface ModelPick {
  provider: string
  model: string
  effort?: string
}

const btn: React.CSSProperties = {
  padding: '6px 12px',
  fontSize: 13,
  lineHeight: '18px',
  borderRadius: 6,
  border: '1px solid var(--af-border)',
  background: 'var(--af-surface-2)',
  color: 'var(--af-text)',
  cursor: 'pointer',
}

export function ModelPickerDialog(props: {
  open: boolean
  title?: string
  onConfirm: (model: ModelPick | null, sessionTitle: string) => void
  onCancel: () => void
  busy?: boolean
}) {
  const { open, title = '新建会话：选择模型', onConfirm, onCancel, busy } = props
  const [catalog, setCatalog] = useState<ModelCatalogView>({ providers: [] })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [modelKey, setModelKey] = useState('')
  const [effort, setEffort] = useState('')
  const [sessionTitle, setSessionTitle] = useState('')

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setError('')
    setSessionTitle('')
    void command<ModelCatalogView>({ op: 'platform.modelCatalog', input: {} })
      .then((r) => {
        if (cancelled) return
        setLoading(false)
        if (!r.ok || !r.result) {
          setError(r.error?.message ?? '读取模型目录失败')
          return
        }
        setCatalog(r.result)
        if (r.result.error) setError(r.result.error)
        const def = r.result.defaultModel
        setModelKey(def ? `${def.provider}::${def.model}` : '')
        setEffort(def?.effort ?? '')
      })
      .catch((e) => {
        if (cancelled) return
        setLoading(false)
        setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      cancelled = true
    }
  }, [open])

  const providerOf = (key: string) => key.slice(0, Math.max(0, key.indexOf('::')))
  const modelOf = (key: string) => key.slice(key.indexOf('::') + 2)
  const entry = catalog.providers.find((p) => p.id === providerOf(modelKey))?.models.find((m) => m.id === modelOf(modelKey))
  const efforts = entry?.efforts ?? []
  const selectedEffort = efforts.some((e) => e.id === effort) ? effort : entry?.defaultEffort ?? ''
  const pick: ModelPick | null = modelKey
    ? { provider: providerOf(modelKey), model: modelOf(modelKey), ...(selectedEffort ? { effort: selectedEffort } : {}) }
    : null
  const defaultLabel = catalog.defaultModel ? `跟随默认（${catalog.defaultModel.model}）` : '跟随 DSH 默认模型'
  // #116：会话标题框在中文输入法组合中按回车只上屏，不创建会话。
  const enterSubmit = useEnterSubmit(() => onConfirm(pick, sessionTitle.trim()), { enabled: !busy })

  if (!open) return null

  return (
    <div
      style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
      onClick={busy ? undefined : onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        style={{ width: 'min(520px, 100%)', background: 'var(--af-surface)', border: '1px solid var(--af-border)', borderRadius: 8, padding: 16, boxShadow: 'var(--af-shadow-soft)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 4 }}>{title}</div>
        <div style={{ fontSize: 12, opacity: 0.6, marginBottom: 12 }}>填写会话标题并选择模型。标题留空时由系统自动命名。</div>
        {loading && <div style={{ fontSize: 12, opacity: 0.6, marginBottom: 8 }}>读取模型目录…</div>}
        {error && <div style={{ fontSize: 12, color: 'var(--af-danger)', marginBottom: 8 }}>{error}；将使用默认模型创建。</div>}
        {!loading && !error && catalog.providers.length === 0 && (
          <div style={{ fontSize: 12, opacity: 0.6, marginBottom: 8 }}>当前 DSH 没有可用模型目录；将使用默认模型创建。</div>
        )}

        <label htmlFor="af-new-session-title" style={{ display: 'block', fontSize: 12, opacity: 0.7, marginBottom: 4 }}>
          会话标题
        </label>
        <input
          id="af-new-session-title"
          autoFocus
          aria-label="会话标题"
          value={sessionTitle}
          maxLength={120}
          placeholder="例如：修复登录失败"
          onChange={(e) => setSessionTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              if (!busy) onCancel()
              return
            }
            enterSubmit.onKeyDown(e)
          }}
          onCompositionStart={enterSubmit.onCompositionStart}
          onCompositionEnd={enterSubmit.onCompositionEnd}
          style={{ width: '100%', fontSize: 13, padding: '6px 8px', borderRadius: 6, marginBottom: 10, boxSizing: 'border-box' }}
        />

        <label style={{ display: 'block', fontSize: 12, opacity: 0.7, marginBottom: 4 }}>模型</label>
        <select
          aria-label="模型"
          value={modelKey}
          onChange={(e) => {
            const nextKey = e.target.value
            setModelKey(nextKey)
            const nextEntry = catalog.providers.find((p) => p.id === providerOf(nextKey))?.models.find((m) => m.id === modelOf(nextKey))
            setEffort(nextEntry?.defaultEffort ?? '')
          }}
          style={{ width: '100%', fontSize: 13, padding: '6px 8px', borderRadius: 6, marginBottom: 10, boxSizing: 'border-box' }}
        >
          <option value="">{defaultLabel}</option>
          {catalog.providers.map((p) => (
            <optgroup key={p.id} label={p.name}>
              {p.models.map((m) => (
                <option key={`${p.id}::${m.id}`} value={`${p.id}::${m.id}`}>
                  {m.name}
                </option>
              ))}
            </optgroup>
          ))}
        </select>

        {efforts.length > 0 && (
          <>
            <label style={{ display: 'block', fontSize: 12, opacity: 0.7, marginBottom: 4 }}>思考档位</label>
            <select
              aria-label="思考档位"
              value={selectedEffort}
              onChange={(e) => setEffort(e.target.value)}
              style={{ width: '100%', fontSize: 13, padding: '6px 8px', borderRadius: 6, marginBottom: 10, boxSizing: 'border-box' }}
            >
              {efforts.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </select>
          </>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
          <button type="button" style={btn} onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            style={{ ...btn, background: 'var(--af-accent)', borderColor: 'var(--af-accent)', color: '#fff' }}
            onClick={() => onConfirm(pick, sessionTitle.trim())}
            disabled={busy}
          >
            {busy ? '创建中…' : '创建会话'}
          </button>
        </div>
      </div>
    </div>
  )
}
