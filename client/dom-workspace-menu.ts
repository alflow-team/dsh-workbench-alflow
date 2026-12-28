import {
  EMPTY_WORKSPACE_PROJECT_ACTIONS,
  ensureWorkspaceProject,
  resolveWorkspaceProject,
  workspaceTargetForKey,
  workspaceTabParams,
  type WorkspaceMenuTarget,
  type WorkspacePanelAction,
  type WorkspaceSessionRow,
} from './workspace-menu'
import type { Project } from './api'

interface DomWorkspaceMenuDeps {
  getRows(): readonly WorkspaceSessionRow[]
  openPanel(target: WorkspaceMenuTarget, projectId?: string, action?: WorkspacePanelAction): void
}

const ACTION_ATTR = 'data-alflow-workspace-action'

function isWorkspaceMenu(menu: Element): boolean {
  const text = menu.textContent ?? ''
  const rename = /重命名|Rename/i.test(text)
  const remove = /删除工作区|Delete workspace/i.test(text)
  return rename && remove
}

function dismiss(menu: Element) {
  document.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Escape',
    code: 'Escape',
    bubbles: true,
    cancelable: true,
  }))
  document.dispatchEvent(new PointerEvent('pointerdown', {
    bubbles: true,
    cancelable: true,
  }))
  if (menu.isConnected) menu.remove()
}

function styleAction(button: HTMLButtonElement) {
  button.type = 'button'
  button.role = 'menuitem'
  button.tabIndex = -1
  button.setAttribute(ACTION_ATTR, '1')
  button.style.cssText = [
    'box-sizing:border-box',
    'width:100%',
    'min-height:32px',
    'display:flex',
    'align-items:center',
    'border:0',
    'border-radius:6px',
    'padding:6px 10px',
    'background:transparent',
    'color:var(--dsw-alias-label-primary,inherit)',
    'font:inherit',
    'font-size:13px',
    'text-align:left',
    'white-space:nowrap',
    'cursor:pointer',
  ].join(';')
  button.addEventListener('mouseenter', () => {
    button.style.background = 'var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))'
  })
  button.addEventListener('mouseleave', () => {
    button.style.background = 'transparent'
  })
}

/**
 * DSH Desktop 2.0.18 使用 workspace 0.2.1-rc.2；这一版的工作区菜单只允许
 * 内置的“重命名 / 删除”，没有 contextMenus.workspace 服务。这里在公开的
 * `data-row-key="workspace:*"` 行与菜单 DOM 上补一个兼容项；DSH 新版本有
 * contextMenus 时不会加载本适配。
 */
export function registerDomWorkspaceMenuFallback(deps: DomWorkspaceMenuDeps): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {}

  let pending: { target: WorkspaceMenuTarget; at: number } | undefined
  let revision = 0

  const captureWorkspaceClick = (event: Event) => {
    const target = event.target
    if (!(target instanceof Element)) return
    const row = target.closest<HTMLElement>('[data-row-key^="workspace:"]')
    if (!row) return
    const key = row.dataset.rowKey?.slice('workspace:'.length) ?? ''
    const workspace = workspaceTargetForKey(deps.getRows(), key, row.textContent ?? '')
    if (workspace) pending = { target: workspace, at: Date.now() }
  }

  const inject = async (menu: Element) => {
    const active = pending
    if (!active || Date.now() - active.at > 8000 || menu.querySelector(`[${ACTION_ATTR}]`)) return
    const thisRevision = ++revision
    const button = document.createElement('button')
    styleAction(button)
    button.textContent = 'AlFlow…'
    button.disabled = true
    button.style.opacity = '0.65'
    menu.insertBefore(button, menu.firstElementChild)

    let project: Project | undefined
    try {
      project = await resolveWorkspaceProject(active.target)
      if (project) {
      }
      if (thisRevision !== revision || !button.isConnected) return
      if (!project) {
        button.remove()
        const createButton = document.createElement('button')
        styleAction(createButton)
        createButton.disabled = false
        createButton.textContent = EMPTY_WORKSPACE_PROJECT_ACTIONS[0].label
        createButton.addEventListener('click', async (event) => {
          event.preventDefault()
          event.stopPropagation()
          createButton.disabled = true
          try {
            const created = await ensureWorkspaceProject(active.target)
            deps.openPanel(active.target, created.project.id)
            createButton.dataset.alflowParams = JSON.stringify(workspaceTabParams(active.target, created.project.id))
            dismiss(menu)
          } catch (error) {
            createButton.disabled = false
            createButton.textContent = `新建 AlFlow 项目失败：${error instanceof Error ? error.message : String(error)}`
            console.error('[alflow-workbench] 新建工作区项目失败：', error)
          }
        })
        menu.insertBefore(createButton, menu.firstElementChild)
        return
      }

      button.textContent =
        '打开 AlFlow 任务看板'
      button.disabled = false
      button.style.opacity = '1'
    } catch (error) {
      if (button.isConnected) {
        button.textContent = 'AlFlow 暂时不可用'
        button.title = error instanceof Error ? error.message : String(error)
      }
      return
    }

    button.addEventListener('click', async (event) => {
      event.preventDefault()
      event.stopPropagation()
      button.disabled = true
      try {
        const resolved = project
        deps.openPanel(active.target, resolved.id)
        button.dataset.alflowParams = JSON.stringify(workspaceTabParams(active.target, resolved.id))
        dismiss(menu)
      } catch (error) {
        button.disabled = false
        button.textContent = `AlFlow 操作失败：${error instanceof Error ? error.message : String(error)}`
        console.error('[alflow-workbench] 工作区菜单操作失败：', error)
      }
    })
  }

  const observer = new MutationObserver(() => {
    if (!pending) return
    for (const menu of Array.from(document.querySelectorAll('[role="menu"]'))) {
      if (!isWorkspaceMenu(menu)) continue
      void inject(menu)
      break
    }
  })
  observer.observe(document.body, { childList: true, subtree: true })
  document.addEventListener('click', captureWorkspaceClick, true)

  return () => {
    revision += 1
    pending = undefined
    observer.disconnect()
    document.removeEventListener('click', captureWorkspaceClick, true)
    for (const node of Array.from(document.querySelectorAll(`[${ACTION_ATTR}]`))) node.remove()
  }
}
