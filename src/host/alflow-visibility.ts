// AlFlow 会话可见性：工具 schema 与角色 skill 必须按 Agent scope 隔离。
//
// 只在工具 guard 里拒绝调用是不够的：全局注册的 alflow_* 工具会先进入模型上下文，
// 非 AlFlow 工作区的普通会话仍会看到几十个工具和全部角色 skill。这里统一判断
// 「这个 Agent 是否属于 AlFlow」，再由宿主 tools.restrict / skills provider 从源头裁剪。
import { isAbsolute, parse, relative, resolve, sep } from 'node:path'

export interface AlflowVisibilityProject {
  id: string
  mainSessionId?: string
  workspaceId?: string
  repoPath?: string
  worktreesRoot?: string
  archived?: boolean
}

export interface AlflowVisibilityNodeRef {
  sessionId?: string
}

export interface AlflowVisibilityTicket {
  archived?: boolean
  projectId?: string
  sessionId?: string
  creatorSessionId?: string
  nodeSessions?: Record<string, AlflowVisibilityNodeRef>
  nodeHistory?: AlflowVisibilityNodeRef[]
  worktree?: { path?: string }
}

export interface AlflowVisibilityState {
  projects: readonly AlflowVisibilityProject[]
  tickets: readonly AlflowVisibilityTicket[]
}

export interface AlflowVisibilityFacts {
  sessionId?: string
  cwd?: string
  parentSession?: string
  workspaceId?: string
}

export interface AlflowVisibilityIndex {
  sessions: Set<string>
  workspaces: Set<string>
  roots: string[]
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Agent 的 session header 是新版 DSH 的稳定事实源；同时兼容旧宿主把 id/cwd
 * 直接挂在 Agent 或 scope 上的形状。skills provider 实际收到的 scope 就是 Agent。
 */
export function alflowVisibilityFacts(agentOrScope: unknown, fallbackCwd?: string): AlflowVisibilityFacts {
  const root = asRecord(agentOrScope)
  const session = asRecord(root?.session)
  const header = asRecord(session?.header) ?? asRecord(root?.header)
  const cwd = nonEmptyString(header?.cwd)
    ?? nonEmptyString(session?.cwd)
    ?? nonEmptyString(root?.cwd)
    ?? nonEmptyString(fallbackCwd)
  const sessionId = nonEmptyString(root?.sessionId)
    ?? nonEmptyString(root?.id)
    ?? nonEmptyString(session?.sessionId)
    ?? nonEmptyString(session?.id)
    ?? nonEmptyString(header?.id)
  const parentSession = nonEmptyString(header?.parentSession)
    ?? nonEmptyString(session?.parentSession)
    ?? nonEmptyString(root?.parentSession)
  const workspaceId = nonEmptyString(header?.workspaceId)
    ?? nonEmptyString(session?.workspaceId)
    ?? nonEmptyString(root?.workspaceId)
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(parentSession ? { parentSession } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  }
}

function normalizePath(path: string): string {
  let value = path.replace(/^\\\\\?\\/, '')
  value = resolve(value)
  if (process.platform === 'win32') value = value.toLowerCase()
  return parse(value).root === value ? value : value.replace(/[\\/]+$/, '')
}

/** root 本身或 root 下的任意子目录算命中；同前缀兄弟目录（project-2）不算。 */
export function isPathWithin(root: string, candidate: string): boolean {
  if (!root || !candidate || !isAbsolute(root) || !isAbsolute(candidate)) return false
  const normalizedRoot = normalizePath(root)
  const normalizedCandidate = normalizePath(candidate)
  const rel = relative(normalizedRoot, normalizedCandidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export function buildAlflowVisibilityIndex(
  state: AlflowVisibilityState,
  workspacePaths?: ReadonlyMap<string, string>,
): AlflowVisibilityIndex {
  const sessions = new Set<string>()
  const workspaces = new Set<string>()
  const roots: string[] = []
  const addRoot = (path: unknown) => {
    const value = nonEmptyString(path)
    if (value) roots.push(value)
  }

  for (const project of state.projects) {
    if (project.mainSessionId) sessions.add(project.mainSessionId)
    if (project.workspaceId) {
      workspaces.add(project.workspaceId)
      addRoot(workspacePaths?.get(project.workspaceId))
    }
    addRoot(project.repoPath)
    addRoot(project.worktreesRoot)
  }

  for (const ticket of state.tickets) {
    if (ticket.archived) continue
    if (ticket.sessionId) sessions.add(ticket.sessionId)
    if (ticket.creatorSessionId) sessions.add(ticket.creatorSessionId)
    for (const ref of Object.values(ticket.nodeSessions ?? {})) {
      if (ref?.sessionId) sessions.add(ref.sessionId)
    }
    for (const ref of ticket.nodeHistory ?? []) {
      if (ref?.sessionId) sessions.add(ref.sessionId)
    }
    addRoot(ticket.worktree?.path)
  }

  return { sessions, workspaces, roots }
}

export function isAlflowSessionVisible(facts: AlflowVisibilityFacts, index: AlflowVisibilityIndex): boolean {
  if (facts.workspaceId && index.workspaces.has(facts.workspaceId)) return true
  if (facts.sessionId && index.sessions.has(facts.sessionId)) return true
  if (facts.parentSession && index.sessions.has(facts.parentSession)) return true
  if (facts.cwd && index.roots.some((root) => isPathWithin(root, facts.cwd!))) return true
  return false
}

export interface IsAlflowVisibleInput {
  agent?: unknown
  cwd?: string
  workspacePaths?: ReadonlyMap<string, string>
}

/** 一次快照 + 一个 Agent/scope 的纯判断，供 skills provider 与工具裁剪共用。 */
export function isAlflowVisible(
  input: IsAlflowVisibleInput,
  state: AlflowVisibilityState,
): boolean {
  const facts = alflowVisibilityFacts(input.agent, input.cwd)
  return isAlflowSessionVisible(facts, buildAlflowVisibilityIndex(state, input.workspacePaths))
}

type ToolRestrict = (filter: { allow?: readonly string[]; deny?: readonly string[] }) => unknown

interface RestrictableAgent {
  ctx?: { tools?: { restrict?: ToolRestrict } }
}

interface RestrictionRecord {
  agent: object
  sessionId?: string
  dispose?: () => void
}

export interface AgentVisibilitySyncResult {
  visible: boolean
  changed: boolean
  restricted: boolean
}

export interface SyncAllVisibilityResult {
  checked: number
  changed: number
  restricted: number
}

export interface AgentVisibilityManagerDeps {
  snapshot(): Promise<{ state: AlflowVisibilityState }>
  agents?: () => {
    get?(id: string): unknown
    list?(): unknown[]
  } | undefined
  resolveAgent?: (sessionId: string) => Promise<unknown> | unknown
  workspacePaths?: () => ReadonlyMap<string, string> | undefined
  denyTools: readonly string[]
  log?: (message: string) => void
  warn?: (message: string) => void
  onChanged?: (change: { sessionId?: string; visible: boolean }) => void
}

/**
 * 管理每个 live Agent scope 的 deny 限制。restriction 随 Agent scope 生命周期自动
 * 释放；这里保留 disposer，使 claimMain / bind 后能在同一进程立即恢复工具可见性。
 */
export function createAlflowVisibilityManager(deps: AgentVisibilityManagerDeps) {
  const restrictions = new Map<object, RestrictionRecord>()
  const lastVisibility = new Map<object, boolean>()
  const failureNotified = new Map<object, string>()
  let disposed = false

  const disposeRecord = (agentKey: object, record: RestrictionRecord) => {
    restrictions.delete(agentKey)
    try {
      record.dispose?.()
    } catch (error) {
      deps.warn?.(`解除会话工具隔离失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const applyAgent = (agent: unknown, index: AlflowVisibilityIndex): AgentVisibilitySyncResult | undefined => {
    if (!agent || typeof agent !== 'object') return undefined
    const key = agent as object
    const facts = alflowVisibilityFacts(agent)
    const visible = isAlflowSessionVisible(facts, index)
    const existing = restrictions.get(key)
    const previous = lastVisibility.get(key)
    let changed = false

    if (visible) {
      if (existing) {
        disposeRecord(key, existing)
        changed = true
      }
    } else if (!existing) {
      const restrict = (agent as RestrictableAgent).ctx?.tools?.restrict
      if (typeof restrict === 'function') {
        try {
          const result = restrict.call((agent as RestrictableAgent).ctx!.tools, {
            deny: [...deps.denyTools],
          })
          restrictions.set(key, {
            agent: key,
            ...(facts.sessionId ? { sessionId: facts.sessionId } : {}),
            ...(typeof result === 'function' ? { dispose: result as () => void } : {}),
          })
          failureNotified.delete(key)
          changed = true
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (failureNotified.get(key) !== message) {
            failureNotified.set(key, message)
            deps.warn?.(`会话工具隔离失败（下一轮重试）：${message}`)
          }
        }
      }
    }

    if (previous !== undefined && previous !== visible) changed = true
    lastVisibility.set(key, visible)
    const applied = restrictions.has(key)
    if (changed) {
      deps.onChanged?.({ ...(facts.sessionId ? { sessionId: facts.sessionId } : {}), visible })
    }
    return { visible, changed, restricted: applied }
  }

  const syncAgent = async (agent: unknown): Promise<AgentVisibilitySyncResult | undefined> => {
    if (disposed) return undefined
    const { state } = await deps.snapshot()
    const index = buildAlflowVisibilityIndex(state, deps.workspacePaths?.())
    return applyAgent(agent, index)
  }

  const syncAll = async (): Promise<SyncAllVisibilityResult> => {
    if (disposed) return { checked: 0, changed: 0, restricted: 0 }
    const { state } = await deps.snapshot()
    const index = buildAlflowVisibilityIndex(state, deps.workspacePaths?.())
    const live = deps.agents?.()?.list?.() ?? []
    let changed = 0
    let restricted = 0
    for (const agent of live) {
      const result = applyAgent(agent, index)
      if (!result) continue
      if (result.changed) changed += 1
      if (result.restricted) restricted += 1
    }
    return { checked: live.length, changed, restricted }
  }

  const syncSession = async (sessionId: string | undefined): Promise<AgentVisibilitySyncResult | undefined> => {
    if (disposed || !sessionId) return undefined
    let agent = deps.agents?.()?.get?.(sessionId)
    if (!agent && deps.resolveAgent) {
      try {
        const resolved = await deps.resolveAgent(sessionId)
        agent = resolved && typeof resolved === 'object' && 'agent' in resolved
          ? (resolved as { agent?: unknown }).agent
          : resolved
      } catch {
        agent = undefined
      }
    }
    if (!agent) return undefined
    return syncAgent(agent)
  }

  const forgetAgent = (agent: unknown) => {
    if (!agent || typeof agent !== 'object') return
    const key = agent as object
    restrictions.delete(key)
    lastVisibility.delete(key)
    failureNotified.delete(key)
  }

  return {
    syncAgent,
    syncAll,
    syncSession,
    forgetAgent,
    dispose() {
      disposed = true
      for (const [key, record] of restrictions) {
        restrictions.delete(key)
        try {
          record.dispose?.()
        } catch {}
      }
      lastVisibility.clear()
      failureNotified.clear()
    },
  }
}
