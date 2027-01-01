// 监听 DSH 串行事件 `agent/created`：在子代理发出第一轮 LLM 请求之前，
// 按父会话与刚派发的未绑定轮次（或冷恢复时已绑定的 sessionId）匹配对应角色，
// 立刻调用 applyRoleModelToAgent 切换角色专属大模型并写入活动留痕。
import type { WorkbenchService } from '../domain/service'
import { isFinalStatus } from '../domain/system-states'
import { applyRoleModelToAgent, type ApplyRoleModelResult, type ModelCatalogServices } from './agent-session'
import type { AgentLike, SessionControllerLike } from './platform-services'
import { isMergeNode, nodeAgentTools, restrictToolsForAgent } from './tool-scope'
import { pruneNodeSessionGrants } from '../tools'

export interface AgentCreatedPayload {
  agent?: AgentLike
  source?: string
}

export interface RoleModelHookDeps {
  service: WorkbenchService
  on?: (handler: (payload: AgentCreatedPayload) => void | Promise<void>) => () => void
  getSessionController?: () => SessionControllerLike | undefined
  /** DSH 0.3+ 目录服务；旧 getSessionController 保留作兼容。 */
  getModelCatalogServices?: () => Omit<ModelCatalogServices, 'sessionController'> | undefined
  /** 节点子会话第一轮请求前登记会话级工具放行表（nodeAgentTools 的结果；合并 / 发版节点额外拿工具）。 */
  onNodeSession?: (sessionId: string, tools: readonly string[]) => void
  /** 兼容旧名：合并节点子会话第一轮请求前登记，guard 才能放行 alflow_merge_check / alflow_merge。 */
  onMergeNodeSession?: (sessionId: string) => void
  log?: (message: string) => void
  warn?: (message: string) => void
}

export async function handleAgentCreatedForRoleModel(
  deps: Pick<RoleModelHookDeps, 'service' | 'getSessionController' | 'getModelCatalogServices' | 'onNodeSession' | 'onMergeNodeSession' | 'log' | 'warn'>,
  payload: AgentCreatedPayload,
): Promise<{ matched: boolean; ticketId?: string; nodeId?: string; result?: ApplyRoleModelResult }> {
  const agent = payload?.agent
  if (!agent) return { matched: false }
  const sessionId = agent.id || agent.session?.id || agent.session?.header?.id || ''
  const header = agent.session?.header
  const parentSession = header?.parentSession
  const isSubagent = header?.origin === 'subagent' || !!parentSession
  if (!sessionId || !isSubagent) return { matched: false }

  const { state } = await deps.service.snapshot()
  const activeTickets = state.tickets.filter((t) => !t.archived && !isFinalStatus(t.status))

  // 1) 已绑定精确匹配（例如子代理冷恢复 / resume）
  let target: { ticket: (typeof activeTickets)[number]; nodeId: string } | undefined
  let exactBinding = false
  for (const t of activeTickets) {
    for (const [nodeId, ref] of Object.entries(t.nodeSessions ?? {})) {
      if (!ref.finishedAt && !ref.supersededAt && ref.sessionId === sessionId) {
        target = { ticket: t, nodeId }
        exactBinding = true
        break
      }
    }
    if (target) break
  }

  // 2) 新派发尚未 bind 的子代理：按父会话匹配最近一次未绑定派发轮次
  if (!target && parentSession) {
    const candidates: Array<{ ticket: (typeof activeTickets)[number]; nodeId: string; startedAt: number }> = []
    for (const t of activeTickets) {
      if (t.sessionId !== parentSession && t.creatorSessionId !== parentSession) continue
      for (const [nodeId, ref] of Object.entries(t.nodeSessions ?? {})) {
        if (!ref.finishedAt && !ref.supersededAt && (ref.bindPending || !ref.sessionId)) {
          candidates.push({ ticket: t, nodeId, startedAt: ref.startedAt })
        }
      }
    }
    candidates.sort((a, b) => b.startedAt - a.startedAt)
    if (candidates.length > 0) {
      target = { ticket: candidates[0]!.ticket, nodeId: candidates[0]!.nodeId }
    }
  }

  if (!target) return { matched: false }

  // 新派发在首轮请求前就回填真实 sessionId。以前这里只切模型不绑定，
  // 一旦 subagent/end 丢失或 host 重启，这一轮就会永久变成 unbound。
  if (!exactBinding) {
    try {
      await deps.service.bindNodeChild(target.ticket.id, target.nodeId, sessionId)
      // #112 第 4c 项：bindNodeChild 成功后回收已退役会话的放行表 / 副作用发起登记（best-effort）。
      await pruneNodeSessionGrants(deps.service)
    } catch (error) {
      deps.warn?.(`agent/created 自动绑定失败：#${target.ticket.number} ${target.nodeId}：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 第一轮请求前把工具集裁到节点子代理需要的范围；失败不影响执行。
  // #161：发版节点工具按模板 kind==='release' 判定（迁移副本 / 新模板同样生效），传入本机模板表。
  const workflows = (await deps.service.snapshot()).state.workflows
  const nodeTools = nodeAgentTools(target.ticket, target.nodeId, workflows)
  restrictToolsForAgent(agent, deps.log, nodeTools)
  // #106：会话级放行表登记（合并节点三件套 / 发版节点四件套）；旧 onMergeNodeSession 仍兼容。
  deps.onNodeSession?.(sessionId, nodeTools)
  if (isMergeNode(target.ticket, target.nodeId)) deps.onMergeNodeSession?.(sessionId)

  const roleModel = await deps.service.getRoleModelForNode(target.ticket, target.nodeId)
  if (!roleModel) return { matched: true, ticketId: target.ticket.id, nodeId: target.nodeId }

  const result = await applyRoleModelToAgent({
    agent,
    model: roleModel.model,
    services: {
      sessionController: deps.getSessionController?.(),
      ...deps.getModelCatalogServices?.(),
      log: deps.log,
    },
  })
  if (result.via !== 'cached') {
    await deps.service
      .recordModelApplied(target.ticket.id, target.nodeId, {
        roleId: roleModel.role.role,
        roleLabel: roleModel.role.label,
        sessionId,
        ok: result.ok,
        applied: result.applied,
        wanted: roleModel.model,
        via: result.via,
        fallback: result.fallback,
        error: result.error,
      })
      .catch(() => undefined)
  }
  if (result.ok) {
    deps.log?.(`agent/created 切模型成功：#${target.ticket.number} ${target.nodeId}（${roleModel.role.role}）→ ${result.applied?.provider}/${result.applied?.model} (${result.via})`)
  } else {
    deps.warn?.(`agent/created 切模型失败：#${target.ticket.number} ${target.nodeId}（${roleModel.role.role}）→ ${result.error || result.fallback}`)
  }
  return { matched: true, ticketId: target.ticket.id, nodeId: target.nodeId, result }
}

export function createRoleModelHook(deps: RoleModelHookDeps) {
  let unsubscribe: (() => void) | undefined
  const handler = async (payload: AgentCreatedPayload) => {
    try {
      await handleAgentCreatedForRoleModel(deps, payload)
    } catch (error) {
      deps.warn?.(`agent/created 切模型异常：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (deps.on) unsubscribe = deps.on(handler)
  return {
    handler,
    dispose() {
      unsubscribe?.()
    },
  }
}
