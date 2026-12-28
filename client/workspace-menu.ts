import {
  command,
  fetchState,
  type CommandResponse,
  type Project,
  type StateResponse,
} from './api'
import type { WorkspaceInfo } from './platform'

/** DSH 工作区菜单提供的目标。字段来自公开的 contextMenus `workspace` 目标。 */
export interface WorkspaceMenuTarget {
  readonly workspaceId: string
  readonly path: string
  readonly displayTitle: string
}

export interface WorkspaceSessionRow {
  readonly workspaceId: string
  readonly title?: string
  readonly path?: string
  readonly sessionIds?: readonly string[]
}

export interface WorkspaceProjectApi {
  fetchState(): Promise<StateResponse>
  command(payload: unknown): Promise<CommandResponse<Project>>
}


export type WorkspacePanelAction = 'bind-cloud-project'

export const EMPTY_WORKSPACE_PROJECT_ACTIONS = [
  { id: 'create', label: '新建 AlFlow 项目' },
] as const

const defaultApi: WorkspaceProjectApi = {
  fetchState,
  command: (payload) => command<Project>(payload),
}

function cleanWorkspaceName(target: WorkspaceMenuTarget): string {
  const display = target.displayTitle.trim()
  if (display) return display.slice(0, 120)
  const path = target.path.replace(/[\\/]+$/, '')
  const leaf = path.split(/[\\/]/).filter(Boolean).at(-1)
  return (leaf || 'AlFlow 项目').slice(0, 120)
}

/** 一个工作区可以保留多个 AlFlow 项目；菜单优先选择与工作区路径精确匹配的项目。 */
export function findWorkspaceProject(
  state: StateResponse['state'],
  workspaceId: string,
  workspacePath?: string,
): Project | undefined {
  const candidates = state?.projects.filter((project) => !project.archived && project.workspaceId === workspaceId) ?? []
  if (workspacePath) {
    const norm = (value: string | undefined) => (value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    const exact = candidates.find((project) => !!project.repoPath && norm(project.repoPath) === norm(workspacePath))
    if (exact) return exact
  }
  return candidates[0]
}

export function workspaceTargetFromRow(row: WorkspaceSessionRow): WorkspaceMenuTarget {
  const path = row.path ?? ''
  return {
    workspaceId: row.workspaceId,
    path,
    displayTitle: row.title || path || row.workspaceId,
  }
}

/** 会话所属工作区 → 工作区菜单使用的目标结构。 */
export function workspaceTargetForSession(
  rows: readonly WorkspaceSessionRow[],
  sessionId: string | undefined,
): WorkspaceMenuTarget | undefined {
  if (!sessionId) return undefined
  const row = rows.find((workspace) => workspace.sessionIds?.includes(sessionId))
  if (!row) return undefined
  return workspaceTargetFromRow(row)
}

/** 旧版 DSH 的工作区行只暴露 DOM row key；优先按 id，退化时按行内标题匹配。 */
export function workspaceTargetForKey(
  rows: readonly WorkspaceSessionRow[],
  key: string,
  rowText = '',
): WorkspaceMenuTarget | undefined {
  const byId = rows.find((row) => row.workspaceId === key)
  if (byId) return workspaceTargetFromRow(byId)
  const matches = rows
    .filter((row) => row.title && rowText.includes(row.title))
    .sort((left, right) => (right.title?.length ?? 0) - (left.title?.length ?? 0))
  return matches[0] ? workspaceTargetFromRow(matches[0]) : undefined
}

export async function resolveWorkspaceProject(
  target: WorkspaceMenuTarget,
  api: WorkspaceProjectApi = defaultApi,
): Promise<Project | undefined> {
  const response = await api.fetchState()
  return findWorkspaceProject(response.state, target.workspaceId, target.path)
}


/**
 * 取得工作区项目；没有就创建。若另一个窗口抢先创建，按“一个工作区一个项目”
 * 重新读取并复用已有项目，而不把并发冲突暴露给用户。
 */
export async function ensureWorkspaceProject(
  target: WorkspaceMenuTarget,
  api: WorkspaceProjectApi = defaultApi,
): Promise<{ project: Project; created: boolean }> {
  const existing = await resolveWorkspaceProject(target, api)
  if (existing) return { project: existing, created: false }
  const response = await api.command({
    op: 'project.create',
    input: {
      name: cleanWorkspaceName(target),
      workspaceId: target.workspaceId,
    },
  })
  if (response.ok && response.result) {
    return { project: response.result, created: true }
  }
  if (response.error?.code === 'workspace_has_project') {
    const raced = await resolveWorkspaceProject(target, api)
    if (raced) return { project: raced, created: false }
  }
  throw new Error(response.error?.message || '创建 AlFlow 项目失败')
}

/** 传给 DSH 右侧标签页的可序列化导航参数。 */
export function workspaceTabParams(
  target: WorkspaceMenuTarget,
  projectId?: string,
  action?: WorkspacePanelAction,
): Record<string, unknown> {
  return {
    workspaceId: target.workspaceId,
    workspaceTitle: target.displayTitle,
    workspacePath: target.path,
    ...(projectId ? { projectId } : {}),
    ...(action ? { workspaceAction: action } : {}),
  }
}

export function workspaceActionFromTabParams(params: unknown): WorkspacePanelAction | undefined {
  if (!params || typeof params !== 'object') return undefined
  const action = (params as Record<string, unknown>).workspaceAction
  return action === 'bind-cloud-project' ? action : undefined
}

/** 从右侧标签页的导航参数恢复固定工作区；无活动作普通 AlFlow 标签。 */
export function workspaceInfoFromTabParams(params: unknown): WorkspaceInfo | undefined {
  if (!params || typeof params !== 'object') return undefined
  const raw = params as Record<string, unknown>
  if (typeof raw.workspaceId !== 'string' || !raw.workspaceId.trim()) return undefined
  const workspaceId = raw.workspaceId.trim()
  const path = typeof raw.workspacePath === 'string' && raw.workspacePath.trim()
    ? raw.workspacePath
    : undefined
  const title = typeof raw.workspaceTitle === 'string' && raw.workspaceTitle.trim()
    ? raw.workspaceTitle
    : path || workspaceId
  return { workspaceId, title, ...(path ? { path } : {}) }
}
