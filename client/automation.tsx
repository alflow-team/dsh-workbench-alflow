// 自动化：宿主定时任务（schedule）+ 本项目的绑定。
// 名称 / 下次触发时间 / 启停以宿主为唯一事实来源；「触发后建的票用哪套流程」存在项目里（随项目同步）。
// 主行只放名称、下次触发、启停、绑定流程；prompt、任务 id、上次触发时间放 hover。
import { useCallback, useEffect, useState } from 'react'
import { command, projectWorkflowIds, type Project, type WorkflowDef } from './api'

export interface AutomationItem {
  id: string
  title: string
  /** #24 FR-13：绑定条目才带 200 字预览（换行已折叠）；未绑定条目没有任何 prompt 字段。 */
  promptPreview?: string
  promptTruncated?: boolean
  /** 下次触发时间（宿主给的 ISO 字符串）。 */
  scheduledAt?: string
  status: 'active' | 'paused' | 'ended' | 'unknown'
  /** 是否已绑定到本项目。 */
  bound: boolean
  /** 触发后建票用哪套流程；缺省用项目默认流程。 */
  workflowId?: string
  lastDeliveredAt?: string
}

export interface AutomationState {
  supported: boolean
  automations: AutomationItem[]
  /** 读取失败原因（宿主异常 / 断开）；显示错误态，不弹提示。 */
  error?: string
}

const STATUS_LABEL: Record<AutomationItem['status'], string> = {
  active: '已启用',
  paused: '已暂停',
  ended: '已结束',
  unknown: '未知',
}

/** 绑定下拉的三个取值：不绑定 / 项目默认流程 / 具体流程 id。 */
const NONE = '__none__'
const DEFAULT = '__default__'

const btn: React.CSSProperties = { fontSize: 12, padding: '3px 8px', cursor: 'pointer' }
const select: React.CSSProperties = { fontSize: 12, padding: '3px 6px', maxWidth: 180, minWidth: 0 }
const GRID = 'minmax(0, 1fr) 150px 120px 180px'

function formatTime(iso: string | undefined): string {
  if (!iso) return '—'
  const at = new Date(iso)
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleString()
}

/** hover 里的技术细节：绑定条目显示 prompt 预览，未绑定条目没有任何 prompt。 */
function detailOf(item: AutomationItem): string {
  return [
    item.bound && item.promptPreview ? `prompt 预览：${item.promptPreview}${item.promptTruncated ? '…' : ''}` : '',
    `任务 id：${item.id}`,
    item.lastDeliveredAt ? `上次触发：${formatTime(item.lastDeliveredAt)}` : '',
  ].filter(Boolean).join('\n')
}

/** 纯展示：读到的定时任务 + 绑定关系；数据读取和写操作在 AutomationPanel。 */
export function AutomationListView(props: {
  state: AutomationState | null
  projectId: string
  workflowIds: string[]
  workflowNames: Map<string, string>
  busyId?: string
  onToggle: (item: AutomationItem) => void
  onBind: (item: AutomationItem, value: string) => void
  onRefresh: () => void
}) {
  const { state, projectId, workflowIds, workflowNames, busyId, onToggle, onBind, onRefresh } = props
  const [fullPrompts, setFullPrompts] = useState<Record<string, { open: boolean; loading?: boolean; text?: string; error?: string }>>({})
  const toggleFullPrompt = async (item: AutomationItem) => {
    const current = fullPrompts[item.id]
    if (current?.open) {
      setFullPrompts((prev) => ({ ...prev, [item.id]: { ...current, open: false } }))
      return
    }
    if (current?.text !== undefined) {
      setFullPrompts((prev) => ({ ...prev, [item.id]: { ...current, open: true } }))
      return
    }
    setFullPrompts((prev) => ({ ...prev, [item.id]: { open: true, loading: true } }))
    try {
      const r = await command<{ prompt?: string }>({ op: 'automation.prompt', input: { projectId, scheduleId: item.id } })
      if (!r.ok || !r.result) {
        setFullPrompts((prev) => ({ ...prev, [item.id]: { open: true, error: r.error?.message ?? '读取失败' } }))
        return
      }
      setFullPrompts((prev) => ({ ...prev, [item.id]: { open: true, text: r.result?.prompt ?? '' } }))
    } catch (error) {
      setFullPrompts((prev) => ({ ...prev, [item.id]: { open: true, error: (error as Error).message || '读取失败' } }))
    }
  }
  return (
    <div style={{ flex: 1, minHeight: 0, overflow: 'auto', fontSize: 12 }} data-testid="automation-panel">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <strong style={{ fontSize: 13 }} title="宿主定时任务触发后建的票用哪套流程；启停和下次触发时间由宿主管">
          自动化
        </strong>
        <span style={{ flex: 1 }} />
        <button type="button" style={btn} onClick={onRefresh}>
          刷新
        </button>
      </div>
      {state === null ? (
        <div style={{ opacity: 0.55 }}>读取中…</div>
      ) : !state.supported ? (
        <div style={{ opacity: 0.6 }}>当前宿主没有定时任务接口，自动化不可用。</div>
      ) : state.error ? (
        <div style={{ color: 'var(--af-danger)' }} title={state.error}>
          读取失败：{state.error}（点「刷新」重试）
        </div>
      ) : state.automations.length === 0 ? (
        <div style={{ opacity: 0.6 }}>宿主里还没有定时任务。</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ display: 'grid', gridTemplateColumns: GRID, gap: 8, padding: '0 10px', fontSize: 11, opacity: 0.5 }}>
            <span>名称</span>
            <span>下次触发</span>
            <span>状态</span>
            <span>绑定流程</span>
          </div>
          {state.automations.map((item) => (
            <div
              key={item.id}
              style={{
                display: 'grid',
                gridTemplateColumns: GRID,
                gap: 8,
                alignItems: 'center',
                padding: '7px 10px',
                border: '1px solid var(--af-border-soft)',
                borderRadius: 8,
                background: 'var(--af-surface-2)',
              }}
            >
              <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                <span
                  title={detailOf(item)}
                  style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13 }}
                >
                  {item.title}
                </span>
                {item.bound && (
                  <button type="button" style={btn} onClick={() => void toggleFullPrompt(item)}>
                    {fullPrompts[item.id]?.open ? '收起全文' : '查看全文'}
                  </button>
                )}
              </span>
              <span
                title={item.scheduledAt}
                style={{ opacity: item.status === 'ended' ? 0.4 : 0.8, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
              >
                {item.status === 'ended' ? '—' : formatTime(item.scheduledAt)}
              </span>
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ color: item.status === 'active' ? 'var(--af-ok)' : undefined, opacity: item.status === 'active' ? 1 : 0.6 }}>
                  {STATUS_LABEL[item.status]}
                </span>
                {item.status !== 'ended' && (
                  <button type="button" style={btn} disabled={busyId === item.id} onClick={() => onToggle(item)}>
                    {item.status === 'active' ? '暂停' : '启用'}
                  </button>
                )}
              </span>
              <select
                value={item.bound ? item.workflowId ?? DEFAULT : NONE}
                onChange={(e) => onBind(item, e.target.value)}
                disabled={busyId === item.id}
                aria-label={`${item.title} 绑定流程`}
                title="触发后建的票用哪套流程；「不绑定」表示这条定时任务与本项目无关"
                style={select}
              >
                <option value={NONE}>不绑定</option>
                <option value={DEFAULT}>项目默认流程</option>
                {workflowIds.map((id) => (
                  <option key={id} value={id}>{workflowNames.get(id) ?? id}</option>
                ))}
                {item.bound && item.workflowId && !workflowIds.includes(item.workflowId) && (
                  <option value={item.workflowId}>{workflowNames.get(item.workflowId) ?? item.workflowId}（未登记）</option>
                )}
              </select>
              {fullPrompts[item.id]?.open && (
                <div style={{ gridColumn: '1 / -1', whiteSpace: 'pre-wrap', fontSize: 12, opacity: 0.85 }}>
                  {fullPrompts[item.id]?.loading
                    ? '读取中…'
                    : fullPrompts[item.id]?.error
                      ? `读取失败：${fullPrompts[item.id]!.error}`
                      : fullPrompts[item.id]?.text}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function AutomationPanel(props: {
  project: Project
  workflows: WorkflowDef[]
  onChanged: () => Promise<void>
  onError: (msg: string) => void
}) {
  const { project, workflows, onChanged, onError } = props
  const [state, setState] = useState<AutomationState | null>(null)
  const [busyId, setBusyId] = useState('')
  const workflowIds = projectWorkflowIds(project, workflows)
  const workflowNames = new Map(workflows.map((w) => [w.templateId, w.name]))

  const load = useCallback(async () => {
    // 读取失败一律进错误态：30s 轮询下不能反复弹同一条错误。
    try {
      const r = await command<AutomationState>({ op: 'automation.list', input: { projectId: project.id } })
      if (!r.ok || !r.result) {
        setState({ supported: true, automations: [], error: r.error?.message ?? '读取自动化失败' })
        return
      }
      setState(r.result)
    } catch (e) {
      setState({ supported: true, automations: [], error: (e as Error).message || '读取自动化失败' })
    }
  }, [project.id])
  useEffect(() => {
    void load()
    // 下次触发时间随时间变化：页在前台时每 30s 刷一次。
    const timer = setInterval(() => {
      if (!document.hidden) void load()
    }, 30_000)
    return () => clearInterval(timer)
  }, [load])

  const toggle = async (item: AutomationItem) => {
    setBusyId(item.id)
    try {
      const r = await command<{ ok: boolean; message?: string }>({
        op: 'automation.setActive',
        input: { projectId: project.id, scheduleId: item.id, active: item.status !== 'active' },
      })
      if (!r.ok) return onError(r.error?.message ?? '启停失败')
      // 宿主拒绝时外层 ok 仍为 true，失败原因在 result 里。
      if (r.result?.ok === false) return onError(r.result.message ?? '宿主拒绝了启停操作')
      await load()
    } catch (e) {
      onError((e as Error).message || '启停失败')
    } finally {
      setBusyId('')
    }
  }

  const bind = async (item: AutomationItem, value: string) => {
    setBusyId(item.id)
    try {
      const r = await command({
        op: 'automation.bind',
        input: {
          projectId: project.id,
          scheduleId: item.id,
          title: item.title,
          ...(value === NONE ? { remove: true } : value === DEFAULT ? {} : { workflowId: value }),
        },
      })
      if (!r.ok) return onError(r.error?.message ?? '绑定失败')
      await onChanged()
      await load()
    } catch (e) {
      onError((e as Error).message || '绑定失败')
    } finally {
      setBusyId('')
    }
  }

  return (
    <AutomationListView
      state={state}
      projectId={project.id}
      workflowIds={workflowIds}
      workflowNames={workflowNames}
      busyId={busyId}
      onToggle={(item) => void toggle(item)}
      onBind={(item, value) => void bind(item, value)}
      onRefresh={() => void load()}
    />
  )
}
