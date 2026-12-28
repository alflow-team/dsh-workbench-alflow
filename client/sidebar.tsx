// Desktop 左侧栏「新建会话」行里的 AlFlow 入口。平台 slot `sidebar.session.action`（root 作用域 HOC 层，见 docs/06 §13）：
// 占用方收到 { wide, children }，children 是平台自己的「新建会话」按钮，必须原样返回，可以把自己的控件和它放在一起。
// 平台在工作台激活时把那个按钮藏了（CSS：html[data-dsh-workbench-active] [data-dsh-sidebar-new-session]{display:none!important}），
// 所以这里在 AlFlow 工作台激活时补两个带文字的入口：新建会话（= 新任务）、添加工作区；其它情况只返回 children。
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { startTaskSession, type WorkbenchService } from './platform'
import { ModelPickerDialog, type ModelPick } from './model-picker'

const SLOT = 'sidebar.session.action'
const STYLE_ID = 'alflow-sidebar-actions-style'

interface SlotProps {
  /** 侧栏是展开的（false = 56px 窄条）。 */
  wide: boolean
  children?: ReactNode
}

interface SlotsApi {
  inject(name: string, setup: () => unknown): unknown
  register(options: { name: string; id: string; order?: number }, component: (props: SlotProps) => ReactNode): unknown
}

/** 本工作台在平台 catalog 里的 id：按注册时的 Panel 组件对（catalog 条目带着 Component），不把包名写死。 */
function ownWorkbenchId(service: WorkbenchService, panel: unknown): string | undefined {
  const catalog = service.catalog
  const items: unknown[] = catalog instanceof Map ? [...catalog.values()] : Array.isArray(catalog) ? catalog : []
  for (const item of items) {
    const entry = item as { id?: unknown; Component?: unknown } | null
    if (entry && entry.Component === panel && typeof entry.id === 'string') return entry.id
  }
  return undefined
}

function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  // 颜色全部走平台的设计变量（和侧栏自己的按钮同一套 token），深浅色都跟着主题走。
  style.textContent = `
.afSideWrap{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px}
.afSideRow{display:flex;align-items:center;gap:4px;min-width:0}
.afSideBtn{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;padding:0 10px;box-sizing:border-box;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35));background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;line-height:1;white-space:nowrap;cursor:pointer}
.afSideBtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
.afSideBtn:disabled{opacity:.55;cursor:default}
.afSideBtn:focus-visible{outline:2px solid var(--dsw-alias-button-primary-fill,#4f6ef7);outline-offset:1px}
.afSidePrimary{flex:1 1 auto;min-width:0;background:var(--dsw-alias-button-primary-fill,#4f6ef7);border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff)}
.afSidePrimary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,#3f5be0)}
.afSideIcon{flex:0 0 28px;width:28px;padding:0}
.afSideWrapRail{flex:0 0 auto;align-items:center}
.afSideWrapRail .afSideRow{flex-direction:column}
.afSideErr{font-size:11px;line-height:14px;color:var(--dsw-alias-label-danger,#c62828);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
`
  document.head.append(style)
}

const icon = {
  width: 14,
  height: 14,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
}
const PlusIcon = () => (
  <svg {...icon}>
    <path d="M8 3.5v9M3.5 8h9" />
  </svg>
)
const FolderPlusIcon = () => (
  <svg {...icon}>
    <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.4 1.5h5A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5z" />
    <path d="M8 7.5v3.5M6.25 9.25h3.5" />
  </svg>
)

function SidebarActions({ wide, children, service, panel }: SlotProps & { service: WorkbenchService; panel: unknown }) {
  useEffect(ensureStyle, [])
  const subscribe = useMemo(() => (service.subscribe ? service.subscribe.bind(service) : () => () => {}), [service])
  const getSnapshot = useMemo(() => (service.getSnapshot ? service.getSnapshot.bind(service) : () => null), [service])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot) as { state?: { active?: string | null } } | null
  const [busy, setBusy] = useState<'' | 'session' | 'workspace'>('')
  const [error, setError] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  useEffect(() => {
    if (!error) return
    const timer = setTimeout(() => setError(''), 6000)
    return () => clearTimeout(timer)
  }, [error])

  // 只在 AlFlow 工作台激活时出现：平台按钮这时是藏起来的，由这里顶上；别的工作台 / 普通模式原样返回平台按钮。
  const ownId = ownWorkbenchId(service, panel)
  if (!ownId || snapshot?.state?.active !== ownId) return <>{children}</>

  const newTask = async () => {
    const wsId = service.defaultWorkspace?.()?.workspaceId
    if (!wsId) return setError('没有可用的工作区：先点「添加工作区」选一个项目文件夹。')
    setPickerOpen(true)
  }
  const createTask = async (model: ModelPick | null, sessionTitle?: string) => {
    const wsId = service.defaultWorkspace?.()?.workspaceId
    if (!wsId) return setError('没有可用的工作区：先点「添加工作区」选一个项目文件夹。')
    setBusy('session')
    try {
      const r = await startTaskSession(service, wsId, undefined, model, sessionTitle)
      if (r.titleResult && !r.titleResult.ok) setError(`会话已创建，但标题设置失败：${r.titleResult.error ?? '未知原因'}`)
      if (r.modelResult && !r.modelResult.ok) setError(`会话已创建，但模型应用失败：${r.modelResult.error ?? '未知原因'}`)
      if (r.seedResult && !r.seedResult.ok) setError(`会话已创建，但初始任务说明发送失败：${r.seedResult.error ?? '未知原因'}`)
    } catch (e) {
      setError(`新建会话失败：${(e as Error).message}`)
    } finally {
      setBusy('')
    }
  }
  const newWorkspace = async () => {
    if (!service.newWorkspaceSession) return setError('当前 Desktop 不支持从工作台新建工作区。')
    setBusy('workspace')
    try {
      const pending = service.newWorkspaceSession()
      service.run?.(pending)
      await pending // 用户在目录选择器里取消时返回 undefined，不算失败
    } catch (e) {
      setError(`新建工作区失败：${(e as Error).message}`)
    } finally {
      setBusy('')
    }
  }

  const iconOnly = !wide
  return (
    <>
      <div className={iconOnly ? 'afSideWrap afSideWrapRail' : 'afSideWrap'}>
        <div className="afSideRow">
          <button
            type="button"
            className={iconOnly ? 'afSideBtn afSidePrimary afSideIcon' : 'afSideBtn afSidePrimary'}
            aria-label="新建会话"
            title="新建会话：先选择模型，再在当前工作区开一个新任务"
            disabled={busy !== ''}
            onClick={() => void newTask()}
          >
            <PlusIcon />
            {!iconOnly && (busy === 'session' ? '新建中…' : '新建会话')}
          </button>
          <button
            type="button"
            className={iconOnly ? 'afSideBtn afSideIcon' : 'afSideBtn'}
            aria-label="添加工作区"
            title="添加工作区：选一个项目文件夹，注册工作区并开始对话"
            disabled={busy !== ''}
            onClick={() => void newWorkspace()}
          >
            <FolderPlusIcon />
            {!iconOnly && (busy === 'workspace' ? '选择文件夹…' : '添加工作区')}
          </button>
        </div>
        {error && (
          <div className="afSideErr" role="alert">
            {error}
          </div>
        )}
      </div>
      <ModelPickerDialog
        open={pickerOpen}
        onConfirm={(model, sessionTitle) => {
          setPickerOpen(false)
          void createTask(model, sessionTitle)
        }}
        onCancel={() => setPickerOpen(false)}
        busy={busy === 'session'}
      />
      {children}
    </>
  )
}

export function registerSidebarActions(ctx: { slots: SlotsApi }, service: WorkbenchService, panel: unknown) {
  ctx.slots.inject(SLOT, () =>
    ctx.slots.register({ name: SLOT, id: 'alflow', order: 100 }, (props: SlotProps) => (
      <SidebarActions {...props} service={service} panel={panel} />
    )),
  )
}
