// #49：副作用手动确认区从工作台顶部横幅迁到任务详情页。
// - 面板顶部只保留 UpdateStatusBar；这里不再导出任何顶部横幅。
// - 详情页只展示该票「未委派 / 委派失败」的 unknown 副作用 + 两个确认按钮；
//   已委派（任务 agent 核实中）、「正在接回运行中任务」、「已确认」历史行都不再展示（活动流可查）。
import { useMemo, useState } from 'react'
import type { RuntimeEffect } from '../src/runtime/types'
import type { RuntimeView } from './api'
import { command } from './api'

const KIND_LABEL: Record<RuntimeEffect['intent']['kind'], string> = {
  commit: 'Git 提交',
  push: 'Git push',
  merge: '合并',
  pr: '创建 PR',
  deploy: '部署 / 发布',
  notify: '发送通知',
  other: '外部操作',
}

interface ConfirmationRowProps {
  effect: RuntimeEffect
  onConfirmed: () => void
  onError: (message: string) => void
}

function EffectHeader({ effect }: { effect: RuntimeEffect }) {
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 13 }}>{KIND_LABEL[effect.intent.kind]}</strong>
        <span style={{ fontSize: 11, opacity: 0.65 }}>
          {new Date(effect.startedAt).toLocaleString('zh-CN', { hour12: false })}
        </span>
        {effect.intent.target && <code style={{ fontSize: 11 }}>{effect.intent.target}</code>}
      </div>
      <div style={{ marginTop: 4, fontSize: 12, overflowWrap: 'anywhere' }}>
        <code>{effect.intent.summary}</code>
      </div>
      {effect.intent.cwd && (
        <div style={{ marginTop: 2, fontSize: 11, opacity: 0.62, overflowWrap: 'anywhere' }}>
          目录：{effect.intent.cwd}
        </div>
      )}
    </>
  )
}

function ManualConfirmation({ effect, onConfirmed, onError }: ConfirmationRowProps) {
  const [evidence, setEvidence] = useState('')
  const [busy, setBusy] = useState<'executed' | 'not_executed' | null>(null)
  const [failure, setFailure] = useState('')

  const confirm = async (outcome: 'executed' | 'not_executed') => {
    if (!evidence.trim() || busy) return
    setBusy(outcome)
    setFailure('')
    try {
      const response = await command({
        op: 'runtime.confirmSideEffect',
        input: { effectId: effect.id, outcome, evidence: evidence.trim() },
      })
      if (!response.ok) throw new Error(response.error?.message ?? '确认失败')
      onConfirmed()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // 顶部不再有 error 行：确认失败就地显示，避免点了没反应。
      setFailure(message)
      onError(message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div style={{ display: 'flex', gap: 5, marginTop: 7, flexWrap: 'wrap' }}>
      <input
        value={evidence}
        onChange={(event) => setEvidence(event.target.value)}
        placeholder="填写确认依据，例如提交记录、部署版本，或说明尚未执行"
        aria-label={`${KIND_LABEL[effect.intent.kind]}结果证据`}
        style={{
          flex: '1 1 260px',
          minWidth: 180,
          padding: '5px 9px',
          fontSize: 12,
          borderRadius: 8,
          boxSizing: 'border-box',
        }}
      />
      <button
        type="button"
        disabled={!evidence.trim() || busy !== null}
        onClick={() => void confirm('executed')}
        style={{ padding: '4px 9px', fontSize: 12, borderRadius: 8, cursor: 'pointer' }}
      >
        {busy === 'executed' ? '确认中…' : '确认已执行'}
      </button>
      <button
        type="button"
        disabled={!evidence.trim() || busy !== null}
        onClick={() => void confirm('not_executed')}
        style={{ padding: '4px 9px', fontSize: 12, borderRadius: 8, cursor: 'pointer' }}
      >
        {busy === 'not_executed' ? '确认中…' : '确认未执行'}
      </button>
      {failure && (
        <div role="alert" style={{ flexBasis: '100%', fontSize: 12, color: 'var(--af-danger)' }}>
          {failure}
        </div>
      )}
    </div>
  )
}

function ConfirmationRow({ effect, onConfirmed, onError }: ConfirmationRowProps) {
  return (
    <div
      data-runtime-effect={effect.id}
      data-delegated="false"
      style={{
        border: '1px solid var(--af-warn)',
        borderRadius: 10,
        padding: '8px 10px',
        background: 'var(--af-warn-soft)',
      }}
    >
      <EffectHeader effect={effect} />
      <div style={{ marginTop: 5, fontSize: 12, opacity: 0.82 }}>
        DSH 在确认结果前退出了。这项操作可能已经执行，也可能只执行了一部分，系统不会自动重试。
      </div>
      <ManualConfirmation effect={effect} onConfirmed={onConfirmed} onError={onError} />
    </div>
  )
}

/** effect 是否已交给任务 agent 核实（投递成功且未耗尽）。failed = 投递失败 / 耗尽后转用户兜底，仍需用户确认。 */
export function effectNeedsUserConfirmation(effect: RuntimeEffect): boolean {
  return effect.state === 'unknown' && !(!!effect.delegation && !effect.delegation.failed)
}

/**
 * 该票需要用户手动确认的 unknown 副作用。归属顺序：effect 自带 ticketId → runId 所属 run →
 * 都没有时（resolveRun 失败写入的 effect 只带 sessionId）按同 sessionId 的 run 归属到当前票。
 */
export function pendingConfirmationEffects(runtime: RuntimeView | null | undefined, ticketId: string | undefined): RuntimeEffect[] {
  if (!runtime || !ticketId) return []
  const runs = runtime.runs.filter((run) => run.ticketId === ticketId)
  const runIds = new Set(runs.map((run) => run.id))
  return runtime.effects.filter((effect) => {
    if (!effectNeedsUserConfirmation(effect)) return false
    if (effect.ticketId) return effect.ticketId === ticketId
    if (effect.runId !== undefined) return runIds.has(effect.runId)
    return runs.some((run) => run.sessionId === effect.sessionId)
  })
}

/**
 * 任务详情页内的副作用确认区：只展示该票 run 中未委派 / 委派失败的 unknown 副作用。
 * 没有待确认项时不渲染任何内容。
 */
export function EffectConfirmationPanel(props: {
  runtime: RuntimeView | null
  ticketId: string | undefined
  onChanged: () => void
  onError: (message: string) => void
}) {
  const pending = useMemo(() => pendingConfirmationEffects(props.runtime, props.ticketId), [props.runtime, props.ticketId])
  if (pending.length === 0) return null
  return (
    <section
      aria-label="操作结果待确认"
      data-runtime-effect-panel
      style={{
        border: '1px solid var(--af-warn)',
        borderRadius: 10,
        padding: '9px 12px',
        marginTop: 10,
        background: 'var(--af-warn-soft)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 13, color: 'var(--af-warn)' }}>请确认操作结果</strong>
        <span style={{ fontSize: 12, opacity: 0.8 }}>
          {pending.length > 1 ? `${pending.length} 项操作` : '一项操作'}在 DSH 退出前没有拿到结果；确认前不会继续执行，也不会自动重试。
        </span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 7 }} data-runtime-run={pending.map((effect) => effect.runId ?? '').join(',')}>
        {pending.map((effect) => (
          <ConfirmationRow key={effect.id} effect={effect} onConfirmed={props.onChanged} onError={props.onError} />
        ))}
      </div>
    </section>
  )
}
