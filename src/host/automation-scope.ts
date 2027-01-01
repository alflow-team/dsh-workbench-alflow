// #69 → #163：项目自动化会话身份判定（owner 模型下重落）。
//
// 事实来源仍是 project.automations[].sessionId（唯一判定函数 = service.automationSessionFor）。
// 本模块只负责「按根会话传播」：自动化会话派生的未登记子代理继承同一 allowlist 与绑定项目范围。
// guard 同步路径用内存 Map 快路径，execute / 宿主 routine 用 store 权威判定。

import type { Store } from '../domain/types'
import { automationSessionFor } from '../domain/service'
import { alflowVisibilityFacts } from './alflow-visibility'
import { PlatformServices } from './platform-services'

export interface AutomationHostLike {
  get?(name: string): unknown
}

/**
 * 取平台 agent 记录的 parentSession。
 * `alflowVisibilityFacts` 优先读 `session.header`——当 `session.header` 存在但没写 parentSession 时，
 * 它不会再回落到 `agent.header.parentSession`。这里在它之后补同一层的兜底（不改共享的可见性判定）。
 */
function automationParentSessionOf(agent: unknown): string | undefined {
  const parent = alflowVisibilityFacts(agent).parentSession
  if (parent) return parent
  const root = agent && typeof agent === 'object' ? (agent as Record<string, unknown>) : undefined
  const header = root?.header && typeof root.header === 'object' ? (root.header as Record<string, unknown>) : undefined
  const fallback = header?.parentSession
  return typeof fallback === 'string' && fallback.trim() ? fallback.trim() : undefined
}

/**
 * 沿平台会话的 parentSession 链向上找「自动化会话」根。
 * 父链形状经 `alflowVisibilityFacts` 统一解析（与工作台可见性判定同源），兼容四种宿主形状：
 *   session.header.parentSession / session.parentSession / agent.parentSession / agent.header.parentSession。
 * 链断 / 取不到平台 registry 时返回 undefined（不能证明是自动化派生物就不加边界）。
 */
export function automationAncestorOf(
  host: AutomationHostLike | undefined,
  sessionId: string | undefined,
  isAutomation: (sessionId: string) => boolean,
): string | undefined {
  if (!sessionId) return undefined
  try {
    const agents = PlatformServices.agents(host)
    let current: string | undefined = sessionId
    const seen = new Set<string>()
    while (current && !seen.has(current)) {
      if (isAutomation(current)) return current
      seen.add(current)
      if (typeof agents?.get !== 'function') return undefined
      current = automationParentSessionOf(agents.get(current))
    }
  } catch {
    return undefined
  }
  return undefined
}

export interface AutomationScope {
  /** 自动化根会话 id（登记在 project.automations[].sessionId 的那个）。 */
  sessionId: string
  /** 实际调用方会话 id（根自身，或未登记派生子代理）。 */
  viaSessionId: string
  /** 根会话绑定的项目 id。 */
  projectId: string
  /** 调用方是否是派生子代理（root !== 调用方）。 */
  inherited: boolean
}

/**
 * 有效自动化身份（纯函数，唯一形状 = string）。根会话 → 绑定项目；未登记派生子代理继承根的绑定项目。
 *
 * @param nodeRoundSession 调用方已登记为任务节点轮次子代理时传 true → 豁免自动化边界（权限保持既有语义）。
 */
export function automationScopeOf(
  state: Pick<Store, 'projects'>,
  host: AutomationHostLike | undefined,
  sessionId: string | undefined,
  nodeRoundSession = false,
): AutomationScope | undefined {
  if (!sessionId) return undefined
  const root = automationAncestorOf(host, sessionId, (id) => !!automationSessionFor(state, id))
  if (!root) return undefined
  const inherited = root !== sessionId
  if (inherited && nodeRoundSession) return undefined
  const projectId = automationSessionFor(state, root)
  if (!projectId) return undefined
  return { sessionId: root, viaSessionId: sessionId, projectId, inherited }
}

/**
 * 这个 id 在工作台里是否已有明确的「不能登记为自动化会话」归宿：
 * 调用方自己 / 别的项目已登记的自动化会话 / 节点轮次子会话 / 任意票当前 owner（含 sessionAliases）。
 * 这类 id 由 service.setProjectAutomation 报原来的 automation_session_conflict（既有契约），
 * 宿主侧的 id 形态校验不得抢先拦掉。
 */
export function automationSessionRegistrationConflict(
  state: Pick<Store, 'projects' | 'tickets'>,
  projectId: string,
  sessionId: string,
  actorSessionId?: string,
): boolean {
  if (actorSessionId && sessionId === actorSessionId) return true
  if (
    state.projects.some(
      (project) => project.id !== projectId && (project.automations ?? []).some((item) => item.sessionId === sessionId),
    )
  ) {
    return true
  }
  for (const ticket of state.tickets) {
    if (ticket.sessionId === sessionId) return true
    if ((ticket.sessionAliases ?? []).includes(sessionId)) return true
    const nodeRounds = [...Object.values(ticket.nodeSessions ?? {}), ...(ticket.nodeHistory ?? [])]
    if (nodeRounds.some((round) => round.sessionId === sessionId)) return true
  }
  return false
}
