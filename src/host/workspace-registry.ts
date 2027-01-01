import type { WorkspaceRegistryLike, WorkspaceRegistryWorkspace } from './platform-services'

function workspaceIdOf(row: WorkspaceRegistryWorkspace | undefined): string {
  return row?.workspaceId ?? (row?.id ? String(row.id) : '')
}

function listWorkspaceRows(registry: WorkspaceRegistryLike): WorkspaceRegistryWorkspace[] {
  try {
    const rows = registry.list?.()
    return Array.isArray(rows) ? rows : []
  } catch {
    return []
  }
}

function pathFromEnvironment(registry: WorkspaceRegistryLike, environmentId: string | undefined): string | undefined {
  if (!environmentId) return undefined
  const environments = registry.environments
  if (!environments) return undefined
  try {
    const main = environments.mainDirectory?.(environmentId)
    if (typeof main === 'string' && main.trim()) return main
  } catch {
    // 单个环境读不到不能拖垮其余 workspace 的映射。
  }
  try {
    const snapshot = environments.get?.(environmentId)
    if (typeof snapshot?.mainDirectory === 'string' && snapshot.mainDirectory.trim()) return snapshot.mainDirectory
    const directory = snapshot?.resources?.find((resource) => (
      typeof resource?.path === 'string' && resource.path.trim().length > 0
    ))
    if (directory?.path) return directory.path
  } catch {
    // 同上，按不可解析处理。
  }
  return undefined
}

function pathWithoutGet(registry: WorkspaceRegistryLike, row: WorkspaceRegistryWorkspace | undefined): string | undefined {
  if (!row) return undefined
  if (typeof row.path === 'string' && row.path.trim()) return row.path
  return pathFromEnvironment(registry, row.defaultEnvironmentId)
}

function pathForRow(registry: WorkspaceRegistryLike, row: WorkspaceRegistryWorkspace | undefined): string | undefined {
  const direct = pathWithoutGet(registry, row)
  if (direct) return direct
  const id = workspaceIdOf(row)
  if (!id) return undefined
  try {
    return pathWithoutGet(registry, registry.get?.(id))
  } catch {
    return undefined
  }
}

/** 本机全部 workspaceId → 路径；旧 {path} 行与 DSH 0.4 环境形状都支持。 */
export function workspacePathsFromRegistry(
  registry: WorkspaceRegistryLike | undefined,
): ReadonlyMap<string, string> | undefined {
  if (!registry) return undefined
  const paths = new Map<string, string>()
  for (const row of listWorkspaceRows(registry)) {
    const id = workspaceIdOf(row)
    if (!id) continue
    const path = pathForRow(registry, row)
    if (path) paths.set(id, path)
  }
  return paths.size > 0 ? paths : undefined
}

/** 单个 workspaceId → 路径；list 无结果时用 get(id) 兜底。 */
export function workspacePathFromRegistry(
  registry: WorkspaceRegistryLike | undefined,
  workspaceId: string | undefined,
): string | undefined {
  if (!registry || !workspaceId) return undefined
  const row = listWorkspaceRows(registry).find((item) => workspaceIdOf(item) === workspaceId)
  const path = pathForRow(registry, row)
  if (path) return path
  try {
    return pathWithoutGet(registry, registry.get?.(workspaceId))
  } catch {
    return undefined
  }
}

/** 按会话 id 反查所属 workspace 的路径（docs 中转 / 归属设备侧作用域）。 */
export function sessionWorkspacePathFromRegistry(
  registry: WorkspaceRegistryLike | undefined,
  sessionId: string | undefined,
): string | undefined {
  if (!registry || !sessionId) return undefined
  for (const row of listWorkspaceRows(registry)) {
    if (!row.sessionIds?.includes(sessionId)) continue
    const path = pathForRow(registry, row)
    if (path) return path
  }
  return undefined
}

/** #161：按会话 id 反查所属工作区 id（模板作用域解析；优先 workspaceId，其次 registry 行 id）。 */
export function sessionWorkspaceIdFromRegistry(
  registry: WorkspaceRegistryLike | undefined,
  sessionId: string | undefined,
): string | undefined {
  if (!registry || !sessionId) return undefined
  for (const row of listWorkspaceRows(registry)) {
    if (!row.sessionIds?.includes(sessionId)) continue
    const id = workspaceIdOf(row)
    if (id) return id
  }
  return undefined
}
