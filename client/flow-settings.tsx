// #155 · 流程设置中的全局「AI 介入频率」入口与弹窗。
// 设计：docs/工作台宿主/30-UI设计-AI介入频率-全局三档配置.md §3.1–3.6 / §9（文案逐字）。
// 唯一入口在「流程」页工具栏；不提供任何单票 / 单项目 / 单模板设置。
import { useEffect, useId, useRef, useState } from 'react'
import { command, type WorkbenchSettings } from './api'
import {
  AI_INTERVENTION_LABEL,
  AI_INTERVENTION_MODES,
  normalizeAiIntervention,
  type AiIntervention,
} from '../src/domain/ai-intervention'

export const TIER_ONE_LINE: Record<AiIntervention, string> = {
  autonomous: '除人工确认 gate 外，AI 自己决定并继续，不再等你回复。',
  key_only: '只有关键决策才问你，其余 AI 自己决定并留理由。',
  ask_on_doubt: 'AI 有实质疑问时就问你。',
}

export const KEY_DECISION_ITEMS: readonly string[] = [
  '改需求、范围或验收标准',
  '不可逆或对外：合并、发布、删数据、对外发送、花钱',
  '需要你提供的权限、账号、凭据或业务取舍',
  '多个合理方案代价差很大',
]

export const GATE_NOTE = '人工确认 gate 节点始终会停下来等你确认，不受此设置影响。'

export const FLOW_SETTINGS_CSS = `
.af-fs-entry{position:relative}
.af-fs-chip{display:inline-flex;align-items:center;gap:4px;height:18px;padding:0 7px;border-radius:999px;font-size:11px;line-height:1;background:var(--af-hover);color:var(--af-text-2);white-space:nowrap;border:1px solid transparent}
.af-fs-chip.is-on{background:var(--af-accent-soft);color:var(--af-accent);border-color:color-mix(in srgb,var(--af-accent) 26%,transparent)}
.af-fs-chip-dot{width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.55;flex:none}
.af-fs-chip.is-on .af-fs-chip-dot{opacity:1}
.af-fs-overlay{position:fixed;inset:0;z-index:1200;background:var(--af-mask, rgba(0,0,0,.35));display:flex;align-items:center;justify-content:center;padding:16px}
.af-fs-dialog{width:520px;max-width:100%;max-height:min(88vh,720px);display:flex;flex-direction:column;min-height:0;background:var(--af-surface);border:1px solid var(--af-border);border-radius:12px;box-shadow:var(--aff-sh-3, 0 20px 48px -16px rgba(0,0,0,.28));color:var(--af-text);outline:none}
.af-fs-head{flex:none;display:flex;align-items:center;gap:8px;padding:12px 14px 0}
.af-fs-title{font-size:14px;font-weight:650;line-height:1.35;margin:0}
.af-fs-global{font-size:11px;font-weight:600;height:18px;display:inline-flex;align-items:center;padding:0 7px;border-radius:999px;background:var(--af-hover);color:var(--af-text-2)}
.af-fs-x{margin-left:auto;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border:0;background:transparent;color:var(--af-text-2);border-radius:8px;cursor:pointer;font-size:16px}
.af-fs-x:hover{background:var(--af-hover);color:var(--af-text)}
.af-fs-body{flex:1;min-height:0;overflow:auto;padding:4px 14px 10px}
.af-fs-scope{font-size:12px;color:var(--af-text-2);line-height:1.55;margin:2px 0 12px}
.af-fs-grouptitle{font-size:13px;font-weight:650;line-height:1.35;margin:0}
.af-fs-groupdesc{font-size:12px;color:var(--af-text-2);line-height:1.55;margin:2px 0 8px}
.af-fs-tiers{display:flex;flex-direction:column;gap:6px}
.af-fs-tier{display:flex;align-items:flex-start;gap:10px;min-height:44px;padding:10px 12px;border:1px solid var(--af-border);border-radius:12px;background:var(--af-surface);cursor:pointer;transition:border-color .15s,background-color .15s,box-shadow .15s;box-sizing:border-box}
.af-fs-tier:hover{background:var(--af-hover)}
.af-fs-tier.is-on{border-color:var(--af-accent);background:var(--af-accent-soft);box-shadow:0 0 0 3px var(--af-accent-soft)}
.af-fs-tier:focus-within{outline:2px solid var(--af-accent);outline-offset:2px}
.af-fs-tier.is-disabled{opacity:.5;cursor:not-allowed}
.af-fs-radio{position:absolute;opacity:0;width:1px;height:1px;pointer-events:none}
.af-fs-dot{width:15px;height:15px;flex:none;margin-top:2px;border-radius:50%;border:1.5px solid var(--af-border);background:var(--af-surface);box-sizing:border-box}
.af-fs-tier.is-on .af-fs-dot{border-color:var(--af-accent);box-shadow:inset 0 0 0 4px var(--af-accent)}
.af-fs-tier-main{min-width:0;flex:1}
.af-fs-tier-name{font-size:13px;font-weight:600;line-height:1.35;display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.af-fs-tier-desc{font-size:12px;line-height:1.5;color:var(--af-text-2);margin-top:1px}
.af-fs-default{font-size:10px;font-weight:600;border-radius:999px;background:var(--af-surface);color:var(--af-text-2);padding:1px 6px;border:1px solid var(--af-border-soft)}
.af-fs-detail{margin-top:10px;font-size:12px;line-height:1.55}
.af-fs-callout{border-radius:8px;padding:8px 10px;font-size:12px;line-height:1.55;display:flex;gap:6px}
.af-fs-callout.is-warn{background:var(--af-warn-soft);color:var(--af-warn)}
.af-fs-callout.is-neutral{background:var(--af-hover);color:var(--af-text-2)}
.af-fs-kd{background:var(--af-hover);border-radius:8px;padding:8px 10px}
.af-fs-kd h4{font-size:12px;font-weight:600;margin:0 0 4px}
.af-fs-kd ul{margin:0;padding-left:18px;color:var(--af-text-2);font-size:12px;line-height:1.55}
.af-fs-kd li{margin:2px 0}
.af-fs-kd-foot{font-size:11px;color:var(--af-text-2);margin-top:4px}
.af-fs-foot{flex:none;border-top:1px solid var(--af-border-soft);padding:10px 14px 12px;display:flex;flex-direction:column;gap:8px;background:var(--af-surface);border-radius:0 0 12px 12px}
.af-fs-gate{font-size:12px;color:var(--af-text-2);line-height:1.55}
.af-fs-error{border-radius:8px;background:var(--af-danger-soft);color:var(--af-danger);font-size:12px;line-height:1.5;padding:6px 8px}
.af-fs-actions{display:flex;justify-content:flex-end;gap:8px}
.af-fs-btn{height:32px;padding:0 14px;border-radius:8px;border:1px solid var(--af-border);background:var(--af-surface);color:var(--af-text);font-size:12px;cursor:pointer}
.af-fs-btn:hover{background:var(--af-hover)}
.af-fs-btn.is-primary{border-color:var(--af-accent);background:var(--af-accent);color:#fff;font-weight:600}
.af-fs-btn:disabled{opacity:.45;cursor:not-allowed}
.af-fs-confirm{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px}
.af-fs-confirm .af-fs-confirm-text{flex:1;min-width:120px}
.af-fs-skeleton{display:flex;flex-direction:column;gap:6px;padding:6px 0}
.af-fs-skeleton span{height:44px;border-radius:12px;background:var(--af-hover);display:block}
.af-fs-toast{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:1300;max-width:min(92vw,440px);background:var(--af-surface);border:1px solid var(--af-border);border-radius:10px;box-shadow:var(--aff-sh-3, 0 20px 48px -16px rgba(0,0,0,.28));padding:9px 12px;display:flex;gap:10px;align-items:flex-start}
.af-fs-toast b{display:block;font-size:13px;font-weight:600;line-height:1.35}
.af-fs-toast small{display:block;font-size:12px;color:var(--af-text-2);line-height:1.55;margin-top:2px}
.af-fs-toast-x{border:0;background:transparent;color:var(--af-text-2);font-size:11px;cursor:pointer;padding:2px 4px}
@container (max-width:720px){.af-fs-entry-label{display:none}}
@container (max-width:480px){
  .af-fs-chip-label{display:none}
  .af-fs-overlay{align-items:flex-end;padding:0}
  .af-fs-dialog{width:100%;max-height:88%;border-radius:16px 16px 0 0;border-bottom:0}
  .af-fs-foot{border-radius:0}
}
@media (prefers-reduced-motion:reduce){.af-fs-tier,.af-fs-btn{transition:none}}
`

export interface FlowSettingsCopy {
  label: string
  oneLine: string
}

function settingsFromResponse(result: unknown): AiIntervention {
  const raw = (result as { aiIntervention?: unknown } | null | undefined)?.aiIntervention
  return normalizeAiIntervention(raw)
}

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string') return (error as { message: string }).message
  if (typeof error === 'string') return error
  return '未知错误'
}

/**
 * 流程设置入口 + 弹窗（唯一入口，全局本机设置）。
 * - value：当前状态里的 aiIntervention（chip 的初始值）；每次打开仍会 settings.get 回读，避免展示假默认值。
 * - onChanged：保存成功后让外层轮询状态刷新（chip 也会同步）；onError：失败时的兜底提示。
 */
export function FlowSettings({
  value,
  onChanged,
  onError,
}: {
  value?: unknown
  onChanged: () => Promise<void> | void
  onError: (message: string) => void
}) {
  const [current, setCurrent] = useState<AiIntervention>(() => normalizeAiIntervention(value))
  const [open, setOpen] = useState(false)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [saved, setSaved] = useState<AiIntervention>(() => normalizeAiIntervention(value))
  const [selected, setSelected] = useState<AiIntervention>(() => normalizeAiIntervention(value))
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [confirmClose, setConfirmClose] = useState(false)
  const [toast, setToast] = useState<AiIntervention | null>(null)
  const [reducedMotion, setReducedMotion] = useState(false)
  const dialogRef = useRef<HTMLDivElement>(null)
  const entryRef = useRef<HTMLButtonElement>(null)
  const continueRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const descId = useId()
  const groupTitleId = useId()

  useEffect(() => {
    if (!open) setCurrent(normalizeAiIntervention(value))
  }, [value, open])

  useEffect(() => {
    if (toast === null) return
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      setReducedMotion(window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    }
    const reduce = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduce) return
    const timer = window.setTimeout(() => setToast(null), 4000)
    return () => window.clearTimeout(timer)
  }, [toast])

  const load = () => {
    setPhase('loading')
    setSaveError('')
    setConfirmClose(false)
    void command<WorkbenchSettings>({ op: 'settings.get', input: {} })
      .then((r) => {
        if (!r.ok) {
          setPhase('error')
          return
        }
        const next = settingsFromResponse(r.result)
        setSaved(next)
        setSelected(next)
        setCurrent(next)
        setPhase('ready')
      })
      .catch(() => setPhase('error'))
  }

  const openDialog = () => {
    setOpen(true)
    load()
  }

  const close = () => {
    setOpen(false)
    setConfirmClose(false)
    setSaveError('')
    setSaving(false)
    // 关闭后焦点回到工具栏入口（设计 §8 / DC-09）。
    if (typeof window !== 'undefined') window.setTimeout(() => entryRef.current?.focus(), 0)
  }

  const hasChanges = phase === 'ready' && selected !== saved

  const requestClose = () => {
    if (saving) return
    if (hasChanges) {
      setConfirmClose(true)
      return
    }
    close()
  }

  useEffect(() => {
    if (!open) return
    if (phase === 'ready') {
      const el = dialogRef.current?.querySelector<HTMLInputElement>('input[type="radio"]:checked')
      el?.focus()
    }
  }, [open, phase])

  useEffect(() => {
    if (confirmClose) continueRef.current?.focus()
  }, [confirmClose])

  const save = () => {
    if (saving || phase !== 'ready' || selected === saved) return
    setSaving(true)
    setSaveError('')
    void command<WorkbenchSettings>({ op: 'settings.update', input: { aiIntervention: selected } })
      .then(async (r) => {
        if (!r.ok) {
          const message = r.error?.message ?? '未知错误'
          setSaveError(`没有保存成功：${message}。你的选择还在，可以重试。`)
          onError(message)
          setSaving(false)
          return
        }
        const next = settingsFromResponse(r.result ?? { aiIntervention: selected })
        setSaved(next)
        setSelected(next)
        setCurrent(next)
        setSaving(false)
        setOpen(false)
        setConfirmClose(false)
        setToast(next)
        try {
          await onChanged()
        } catch {
          // 保存已经成功：刷新失败不回滚已保存的值，轮询还会再拉一次。
        }
        if (typeof window !== 'undefined') window.setTimeout(() => entryRef.current?.focus(), 0)
      })
      .catch((error) => {
        setSaving(false)
        const message = errorMessage(error)
        setSaveError(`没有保存成功：${message}。你的选择还在，可以重试。`)
        onError(message)
      })
  }

  const onDialogKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      event.preventDefault()
      requestClose()
      return
    }
    if (event.key !== 'Tab') return
    const root = dialogRef.current
    if (!root) return
    const focusable = Array.from(root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )).filter((el) => el.offsetParent !== null || el === document.activeElement)
    if (focusable.length === 0) return
    const first = focusable[0]!
    const last = focusable[focusable.length - 1]!
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  const isDefault = current === 'ask_on_doubt'
  const chipLabel = AI_INTERVENTION_LABEL[current]

  return (
    <>
      <style>{FLOW_SETTINGS_CSS}</style>
      <button
        ref={entryRef}
        type="button"
        className="af-flow-btn af-fs-entry"
        data-testid="flow-settings-entry"
        aria-haspopup="dialog"
        aria-label={`流程设置，AI 介入频率当前为${chipLabel}`}
        title="流程设置：AI 介入频率（全局，本机）"
        onClick={openDialog}
      >
        <span aria-hidden="true">⚙</span>
        <span className="af-fs-entry-label">流程设置</span>
        <span className={`af-fs-chip${isDefault ? '' : ' is-on'}`} data-testid="flow-settings-chip">
          <span className="af-fs-chip-dot" aria-hidden="true" />
          <span className="af-fs-chip-label">{chipLabel}</span>
        </span>
      </button>

      {open && (
        <div
          className="af-fs-overlay"
          onClick={(event) => {
            if (event.target === event.currentTarget) requestClose()
          }}
        >
          <div
            ref={dialogRef}
            className="af-fs-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={descId}
            tabIndex={-1}
            data-testid="flow-settings-dialog"
            onKeyDown={onDialogKeyDown}
          >
            <div className="af-fs-head">
              <h2 className="af-fs-title" id={titleId}>流程设置</h2>
              <span className="af-fs-global">全局 · 本机</span>
              <button type="button" className="af-fs-x" aria-label="关闭" onClick={requestClose}>
                ×
              </button>
            </div>
            <div className="af-fs-body">
              <p className="af-fs-scope" id={descId}>
                对本机所有项目、流程和任务生效，不随设备同步。
              </p>

              {phase === 'loading' && (
                <div className="af-fs-skeleton" aria-busy="true" aria-label="读取设置中">
                  <span /><span /><span /><span />
                </div>
              )}

              {phase === 'error' && (
                <div className="af-fs-error" role="alert" data-testid="flow-settings-error">
                  读取设置失败
                </div>
              )}

              {phase === 'ready' && (
                <>
                  <h3 className="af-fs-grouptitle" id={groupTitleId}>AI 介入频率</h3>
                  <p className="af-fs-groupdesc">AI 遇到需要你回复的问题时，多频繁地来问你。</p>
                  <div className="af-fs-tiers" role="radiogroup" aria-labelledby={groupTitleId}>
                    {AI_INTERVENTION_MODES.map((tier) => {
                      const on = selected === tier
                      return (
                        <label
                          key={tier}
                          className={`af-fs-tier${on ? ' is-on' : ''}`}
                          data-testid={`tier-option-${tier}`}
                        >
                          <input
                            className="af-fs-radio"
                            type="radio"
                            name="af-ai-intervention"
                            value={tier}
                            checked={on}
                            onChange={() => {
                              setSelected(tier)
                              setSaveError('')
                            }}
                          />
                          <span className="af-fs-dot" aria-hidden="true" />
                          <span className="af-fs-tier-main">
                            <span className="af-fs-tier-name">
                              {AI_INTERVENTION_LABEL[tier]}
                              {tier === 'ask_on_doubt' && <span className="af-fs-default">默认</span>}
                            </span>
                            <span className="af-fs-tier-desc">{TIER_ONE_LINE[tier]}</span>
                          </span>
                        </label>
                      )
                    })}
                  </div>
                  <div className="af-fs-detail" data-testid="tier-detail" aria-live="polite">
                    {selected === 'autonomous' && (
                      <div className="af-fs-callout is-warn">
                        <span aria-hidden="true">!</span>
                        <span>
                          全自动下，原本会问你的问题（含不可逆、对外的事）也由 AI 决定。要保留把关，请用「关键决策才问」或在流程里设人工确认 gate。每次自决都会在任务轨迹里留下一条带「AI 自主决策」标志的记录。
                        </span>
                      </div>
                    )}
                    {selected === 'key_only' && (
                      <div className="af-fs-kd">
                        <h4>会来问你的四类关键决策</h4>
                        <ul>
                          {KEY_DECISION_ITEMS.map((item) => <li key={item}>{item}</li>)}
                        </ul>
                        <div className="af-fs-kd-foot">其余能查证、可回滚、惯例内的选择由 AI 自己决定并写理由。</div>
                      </div>
                    )}
                    {selected === 'ask_on_doubt' && (
                      <div className="af-fs-callout is-neutral">
                        当下 AI 有实质疑问才问，不等同于每一步都来问。这一档与现在的行为一致。
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>

            <div className="af-fs-foot">
              <div className="af-fs-gate" data-testid="gate-note">
                <span aria-hidden="true">🔒 </span>
                {GATE_NOTE}
              </div>
              {phase === 'error' && (
                <div className="af-fs-actions">
                  <button type="button" className="af-fs-btn" onClick={() => setOpen(false)}>取消</button>
                  <button type="button" className="af-fs-btn is-primary" onClick={load}>重试</button>
                </div>
              )}
              {phase === 'ready' && saveError && (
                <div className="af-fs-error" role="alert" data-testid="flow-settings-error">
                  {saveError}
                </div>
              )}
              {phase === 'ready' && confirmClose && (
                <div className="af-fs-confirm" role="alertdialog" aria-live="assertive" data-testid="unsaved-confirm">
                  <span className="af-fs-confirm-text">放弃未保存的修改？</span>
                  <button ref={continueRef} type="button" className="af-fs-btn" onClick={() => setConfirmClose(false)}>继续编辑</button>
                  <button type="button" className="af-fs-btn" onClick={close}>放弃修改</button>
                </div>
              )}
              {phase === 'ready' && !confirmClose && (
                <div className="af-fs-actions">
                  <button type="button" className="af-fs-btn" data-testid="flow-settings-cancel" onClick={requestClose}>取消</button>
                  <button
                    type="button"
                    className="af-fs-btn is-primary"
                    data-testid="flow-settings-save"
                    disabled={!hasChanges || saving}
                    onClick={save}
                  >
                    {saving ? '保存中…' : '保存'}
                  </button>
                </div>
              )}
              {phase === 'loading' && (
                <div className="af-fs-actions">
                  <button type="button" className="af-fs-btn" onClick={() => setOpen(false)}>取消</button>
                  <button type="button" className="af-fs-btn is-primary" disabled>保存</button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {toast !== null && (
        <div className="af-fs-toast" role="status" aria-live="polite" data-testid="saved-toast">
          <div>
            <b>已保存：{AI_INTERVENTION_LABEL[toast]}</b>
            <small>已存在的等待不受影响，仍需要你回复或由 main 重新评估。</small>
          </div>
          {reducedMotion && (
            <button type="button" className="af-fs-toast-x" aria-label="关闭提示" onClick={() => setToast(null)}>关闭</button>
          )}
        </div>
      )}
    </>
  )
}
