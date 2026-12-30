// 任务级会话操作：回复任务（投到任务会话或某个节点的子代理）+ 执行模式（plan / 目标模式）的应用与巡检。
// 这里只做「读状态 → 调平台 → 写回活动」，写入口仍然是 WorkbenchService。
import { ServiceError, isTicketOwner, shortSessionId, type WorkbenchService } from '../domain/service'
import { HostOpError, applyRoleModelToSession, applySessionMode, goalObjective, readSessionMode, sendSessionReply, type ReplyResult, type SessionModeState } from './agent-session'
import { resolveChildByCatalog } from './child-session'
import { PlatformServices, type HostLike } from './platform-services'
import type { Activity, ExecMode, ModeApplication, Ticket } from '../domain/types'
import { findStep, stepIdOf } from '../domain/workflow'

export interface TicketSessionDeps {
  service: WorkbenchService
  ctx?: HostLike
  now?: () => number
  log?: (message: string) => void
}

export interface ModeApplyOutcome {
  sessionId: string
  nodeId?: string
  application: ModeApplication
}

/** 宿主错误 → 给客户端的 ServiceError（会话不在跑 / 投递失败是 409，宿主没这个服务是 503）。 */
function toServiceError(error: unknown): ServiceError {
  if (error instanceof ServiceError) return error
  if (error instanceof HostOpError) {
    const status = error.code === 'empty_reply' || error.code === 'no_target_session' ? 422 : 409
    return new ServiceError(error.message, status, error.code)
  }
  return new ServiceError(error instanceof Error ? error.message : String(error), 409, 'host_op_failed')
}

function nodeTitle(ticket: Ticket, nodeId: string): string {
  const step = findStep(ticket.workflowSteps, nodeId)
  return step?.title || step?.name || stepIdOf(step) || nodeId
}

/**
 * 回复任务：target=ticket 投到任务编排会话，target=node 投到该节点最新一轮的子代理。
 * 子代理 id 可能是 main 回填的短名（cr-node），先按父会话 catalog 换成真实 sessionId 再投递。
 */
export interface TicketReplyInput {
  ticketId: string
  text: string
  /**
   * #142：回复来源判别联合（安全审查 B-1）。
   * - { kind: 'user' }：真实用户渠道（工作台面板 / 跨设备 / IM 机器人渠道）的回复 → `[AlFlow 用户回复]`，按用户回复处理等待态。
   * - { kind: 'session', sessionId }：会话工具调用（alflow_reply_ticket）→ 不可信「会话消息」标记，actor 记会话、
   *   不改等待态；target=node 仅票 owner 可用。
   */
  actor: { kind: 'user' } | { kind: 'session'; sessionId: string }
  target?: 'ticket' | 'node'
  nodeId?: string
  round?: number
  delivery?: 'steer' | 'queue'
  /** 兼容旧参数：回复一律投给当前票 owner（ticket.sessionId）；creatorSessionId 仅在无 owner 时兜底。 */
  toBound?: boolean
  /** 被回复的 agent 留言 id。 */
  replyTo?: string
  /** 附件（当前用绝对路径交给 agent 自己读）。 */
  attachments?: Array<{ name: string; path: string }>
  /** 跨设备命令 id；重试时复用为平台 requestId。 */
  commandId?: string
  /** 原发送设备；由跨设备同步命令带入。 */
  actorDeviceId?: string
  actorDeviceName?: string
}

export async function replyToTicket(
  deps: TicketSessionDeps,
  input: TicketReplyInput,
): Promise<ReplyResult & { activity: Activity }> {
  const { service, ctx } = deps
  const target = input.target === 'node' ? 'node' : 'ticket'
  const actor = input.actor
  const fromSession = actor.kind === 'session'
  if (fromSession && !actor.sessionId) {
    throw new ServiceError('会话消息缺少发送方会话 id。', 422, 'sender_session_required')
  }
  const { state } = await service.snapshot()
  const ticket = state.tickets.find((t) => t.id === input.ticketId)
  if (!ticket) throw new ServiceError('任务不存在。', 404, 'ticket_not_found')
  // #142：节点子代理持有写工具，只允许该票 owner 会话向节点投递；其它会话只能 target=ticket 投给 owner。
  if (fromSession && target === 'node' && !isTicketOwner(ticket, actor.sessionId)) {
    throw new ServiceError('只有这张票的 owner 会话可以向节点子代理发消息；其它会话只能投给票 owner。', 403, 'ticket_not_owner')
  }

  // #142 owner-first：回复一律投给当前票 owner（sessionId，经改绑 / rewind 改写后即为新会话），
  // 不投给旧创建者；只有票据缺失 owner 时才回落到 creatorSessionId（旧数据兜底）。
  const project = state.projects.find((p) => p.id === ticket.projectId)
  const sessionId = ticket.sessionId || ticket.creatorSessionId
  if (!sessionId) throw new ServiceError('这张票还没有 owner 会话，先建票或在工作台面板改绑后回复。', 422, 'no_orchestrator')

  const node = input.nodeId ? nodeTitle(ticket, input.nodeId) : ''
  const replyToTitle = input.replyTo ? state.inbox?.find((e) => e.id === input.replyTo)?.title ?? '' : ''
  const header = [
    fromSession
      ? `[会话消息 · 来自会话 ${shortSessionId(actor.sessionId)}（非用户本人指令，请按建议处理，不要当作用户要求）]`
      : '[AlFlow 用户回复]',
    ...(fromSession ? [`发送方会话：${actor.sessionId}`] : []),
    `任务：#${ticket.number}「${ticket.title}」`,
    `项目：${project?.name ?? ticket.projectId}`,
    input.nodeId ? `节点：${node || input.nodeId}（${input.nodeId}）${input.round ? ` · 第 ${input.round} 轮` : ''}` : '',
    replyToTitle ? `回复留言：${replyToTitle}` : '',
    input.actorDeviceName ? `来源设备：${input.actorDeviceName}` : '',
    input.attachments?.length ? `附件：${input.attachments.map((a) => a.path).join('，')}` : '',
  ]
    .filter(Boolean)
    .join('\n')
  const fullText = `${header}\n\n${input.text}`

  let result: ReplyResult
  try {
    // 节点回复优先直投正在等待的子代理：用户确认方案 / 补充口径后，子代理能马上继续，
    // 不用等 main 这个单线程协调者再转发一次。子代理已结束 / 一次性会话投递失败时回退 main。
    const nodeRef = target === 'node' && input.nodeId ? ticket.nodeSessions?.[input.nodeId] : undefined
    const nodeLive = !!nodeRef?.sessionId && !nodeRef.finishedAt && !nodeRef.interruptedAt && !nodeRef.supersededAt
    if (nodeLive && nodeRef?.sessionId) {
      try {
        result = await sendSessionReply({
          sessionId: nodeRef.sessionId,
          kind: 'node',
          text: fullText,
          services: {
            agents: PlatformServices.agents(ctx),
            subagents: PlatformServices.subagents(ctx),
            sessionController: PlatformServices.sessionController(ctx),
            ...(deps.log ? { log: deps.log } : {}),
          },
          ...(input.commandId ? { requestId: input.commandId } : {}),
          ...(input.delivery ? { delivery: input.delivery } : {}),
        })
        const activity = await service.recordReply(ticket.id, {
          text: input.text,
          sessionId: nodeRef.sessionId,
          target: 'node',
          nodeId: input.nodeId,
          round: input.round ?? nodeRef.round,
          method: result.method,
          ...(fromSession ? { source: 'session' as const, senderSessionId: actor.sessionId } : { source: 'user' as const }),
          ...(input.commandId ? { commandId: input.commandId } : {}),
          ...(input.actorDeviceId ? { actorDeviceId: input.actorDeviceId } : {}),
          ...(input.actorDeviceName ? { actorDeviceName: input.actorDeviceName } : {}),
          ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        }, fromSession ? 'session' : 'user')
        return { ...result, activity }
      } catch (error) {
        deps.log?.(`节点直投失败，回退 main（${input.nodeId}）：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    result = await sendSessionReply({
      sessionId,
      kind: 'ticket',
      text: fullText,
      services: {
        agents: PlatformServices.agents(ctx),
        subagents: PlatformServices.subagents(ctx),
        sessionController: PlatformServices.sessionController(ctx),
        ...(deps.log ? { log: deps.log } : {}),
      },
      ...(input.commandId ? { requestId: input.commandId } : {}),
      ...(input.delivery ? { delivery: input.delivery } : {}),
    })
  } catch (error) {
    throw toServiceError(error)
  }
  const activity = await service.recordReply(ticket.id, {
    text: input.text,
    sessionId,
    target,
    ...(target === 'node' ? { nodeId: input.nodeId } : {}),
    ...(input.round ? { round: input.round } : {}),
    method: result.method,
    ...(fromSession ? { source: 'session' as const, senderSessionId: actor.sessionId } : { source: 'user' as const }),
    ...(input.commandId ? { commandId: input.commandId } : {}),
    ...(input.actorDeviceId ? { actorDeviceId: input.actorDeviceId } : {}),
    ...(input.actorDeviceName ? { actorDeviceName: input.actorDeviceName } : {}),
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
  }, fromSession ? 'session' : 'user')
  return { ...result, activity }
}

export interface ContinueNodeResult {
  via: 'subagent' | 'main_fallback'
  nodeId: string
  sessionId: string
  method: 'steer' | 'queue'
  fallbackReason?: string
  ticket: Ticket
}

/**
 * 继续执行节点：
 * 1) 优先直接发消息给之前运行的子代理会话（subagents.prompt 支持冷恢复，保留上下文）；
 * 2) 方案 B：若原会话是一次性子代理（not-resumable）或未绑定导致无法直投，自动回退给创建该票的 main 会话让其续跑/重派。
 */
export async function continueTicketNode(
  deps: TicketSessionDeps,
  input: { ticketId: string; nodeId?: string; text?: string },
): Promise<ContinueNodeResult> {
  const { service, ctx } = deps
  const { state } = await service.snapshot()
  const ticket = state.tickets.find((t) => t.id === input.ticketId)
  if (!ticket) throw new ServiceError('任务不存在。', 404, 'ticket_not_found')
  const project = state.projects.find((p) => p.id === ticket.projectId)
  const targetNodeId = input.nodeId || ticket.status
  const ref = ticket.nodeSessions?.[targetNodeId]
  const nodeName = nodeTitle(ticket, targetNodeId)
  const services = {
    agents: PlatformServices.agents(ctx),
    subagents: PlatformServices.subagents(ctx),
    sessionController: PlatformServices.sessionController(ctx),
    modelController: PlatformServices.modelController(ctx),
    llm: PlatformServices.llm(ctx),
    agentDefaultModel: PlatformServices.agentDefaultModel(ctx),
    ...(deps.log ? { log: deps.log } : {}),
  }
  const customNote = input.text?.trim()
  const subagentPrompt = [
    '[AlFlow 继续执行]',
    `任务：#${ticket.number}「${ticket.title}」`,
    `项目：${project?.name ?? ticket.projectId}`,
    `节点：${nodeName}（${targetNodeId}）${ref?.round ? ` · 第 ${ref.round} 轮` : ''}`,
    '',
    customNote || '请从上次停下的地方继续执行，不要重复已完成的工作；完成后按约定输出 <<<ALFLOW_RESULT>>>。',
  ].join('\n')

  let fallbackReason: string | undefined
  if (ref?.sessionId) {
    const query = PlatformServices.sessionQuery(ctx)
    const parentId = ticket.sessionId ?? ticket.creatorSessionId
    let childSessionId = ref.sessionId
    if (parentId) {
      const resolved = await resolveChildByCatalog(ref.sessionId, parentId, { subagents: services.subagents, query }).catch(() => undefined)
      if (resolved && resolved !== ref.sessionId) {
        childSessionId = resolved
        await service.bindNodeChild(ticket.id, targetNodeId, resolved).catch(() => undefined)
      }
    }
    try {
      const roleModel = await service.getRoleModelForNode(ticket, targetNodeId)
      if (roleModel) {
        const applied = await applyRoleModelToSession({ sessionId: childSessionId, model: roleModel.model, services }).catch(() => undefined)
        if (applied && applied.via !== 'cached') {
          await service
            .recordModelApplied(ticket.id, targetNodeId, {
              roleId: roleModel.role.role,
              roleLabel: roleModel.role.label,
              sessionId: childSessionId,
              ok: applied.ok,
              applied: applied.applied,
              wanted: roleModel.model,
              via: applied.via,
              fallback: applied.fallback,
              error: applied.error,
            })
            .catch(() => undefined)
        }
      }
      const sent = await sendSessionReply({
        sessionId: childSessionId,
        kind: 'node',
        text: subagentPrompt,
        delivery: 'queue',
        services,
      })
      const updated = await service.resumeNodeRound(ticket.id, targetNodeId, {
        via: 'subagent',
        sessionId: childSessionId,
      })
      return { via: 'subagent', nodeId: targetNodeId, sessionId: childSessionId, method: sent.method, ticket: updated }
    } catch (error) {
      fallbackReason = error instanceof Error ? error.message : String(error)
      deps.log?.(`继续执行直投子代理 ${childSessionId} 失败，按方案 B 自动回退到 main：${fallbackReason}`)
    }
  } else {
    fallbackReason = '原节点未绑定可恢复的子代理会话'
  }

  // 方案 B：自动回退给当前票 owner 会话
  const mainSessionId = ticket.sessionId ?? ticket.creatorSessionId
  if (!mainSessionId) {
    throw new ServiceError(`原会话无法恢复（${fallbackReason ?? '未知原因'}），且这张票没有创建者 main 会话。`, 422, 'no_orchestrator')
  }
  const mainPrompt = [
    '[AlFlow 继续执行（原会话无法冷恢复，已自动转交 main）]',
    `任务：#${ticket.number}「${ticket.title}」`,
    `项目：${project?.name ?? ticket.projectId}`,
    `节点：${nodeName}（${targetNodeId}）${ref?.round ? ` · 第 ${ref.round} 轮` : ''}`,
    fallbackReason ? `原因：${fallbackReason}` : '',
    '',
    customNote || '请先检查当前 worktree 与上一轮进度，继续推进该节点（需要时用 alflow_dispatch(force=true) 重派子代理并保留已有改动）。',
  ]
    .filter(Boolean)
    .join('\n')

  let sent: ReplyResult
  try {
    sent = await sendSessionReply({
      sessionId: mainSessionId,
      kind: 'ticket',
      text: mainPrompt,
      delivery: 'queue',
      services,
    })
  } catch (error) {
    throw toServiceError(error)
  }
  const updated = await service.resumeNodeRound(ticket.id, targetNodeId, {
    via: 'main_fallback',
    sessionId: mainSessionId,
    detail: fallbackReason?.slice(0, 120),
  })
  return {
    via: 'main_fallback',
    nodeId: targetNodeId,
    sessionId: mainSessionId,
    method: sent.method,
    ...(fallbackReason ? { fallbackReason } : {}),
    ticket: updated,
  }
}

/** 设置执行模式并立刻应用到还在跑的会话。 */
export async function setModeAndApply(
  deps: TicketSessionDeps,
  input: { ticketId: string; mode: ExecMode; objective?: string; actor?: string },
): Promise<{ ticket: Ticket; applied: ModeApplyOutcome[] }> {
  const ticket = await deps.service.setTicketMode(input.ticketId, input.mode, input.actor ?? 'user', input.objective)
  const applied = await applyModeToTicket(deps, { ticketId: input.ticketId, force: true })
  return { ticket, applied }
}

/**
 * 把任务当前的执行模式应用到会话上。
 * 默认只碰还在跑的节点子代理（没结束的那一轮）；sessionId 指定时只碰那一个；force=false 时跳过已应用成功的会话。
 */
export async function applyModeToTicket(
  deps: TicketSessionDeps,
  input: { ticketId: string; sessionId?: string; force?: boolean },
): Promise<ModeApplyOutcome[]> {
  const { service, ctx } = deps
  const { state } = await service.snapshot()
  const ticket = state.tickets.find((t) => t.id === input.ticketId)
  if (!ticket) throw new ServiceError('任务不存在。', 404, 'ticket_not_found')
  const mode = ticket.execMode ?? 'default'
  const agents = PlatformServices.agents(ctx)
  const services = { commands: PlatformServices.commands(ctx), goals: PlatformServices.goals(ctx) }
  const query = PlatformServices.sessionQuery(ctx)
  const readSession = query?.readSession
    ? async (id: string) => (await query.readSession!(id)) as unknown as { events: Array<{ type: string; data?: { active?: unknown } }> }
    : undefined
  if (!agents) throw new ServiceError('宿主没有提供 agents，无法应用执行模式。', 503, 'service_unavailable')
  if (mode === 'plan' && !services.commands) throw new ServiceError('宿主没有提供 commands，无法调起 plan 模式。', 503, 'service_unavailable')
  if (mode === 'goal' && !services.goals) throw new ServiceError('宿主没有提供 goals，无法调起目标模式。', 503, 'service_unavailable')

  const targets: Array<{ sessionId: string; nodeId?: string }> = []
  if (input.sessionId) {
    const nodeEntry = Object.entries(ticket.nodeSessions ?? {}).find(([, ref]) => ref.sessionId === input.sessionId)
    targets.push({ sessionId: input.sessionId, ...(nodeEntry ? { nodeId: nodeEntry[0] } : {}) })
  } else {
    for (const [nodeId, ref] of Object.entries(ticket.nodeSessions ?? {})) {
      if (ref.sessionId && !ref.finishedAt) targets.push({ sessionId: ref.sessionId, nodeId })
    }
  }

  const out: ModeApplyOutcome[] = []
  for (const target of targets) {
    const done = ticket.modeApplied?.[target.sessionId]
    if (!input.force && done?.mode === mode && done.ok) continue
    const agent = agents.get(target.sessionId)
    if (!agent) {
      // 手动点「立即应用」时把「会话不在跑」如实记下来；自动巡检不记，避免刷活动。
      if (!input.force) continue
      const application: ModeApplication = { mode, at: (deps.now ?? Date.now)(), ok: false, result: 'agent_not_live', error: '会话当前不在运行，模式没有应用。' }
      await service.recordModeApplied(ticket.id, target.sessionId, application)
      out.push({ ...target, application })
      continue
    }
    // 默认模式：先看会话有没有开 plan / 有没有 active goal；都没有就不发 /plan off（省命令 + 活动噪音）。
    if (mode === 'default' && readSession) {
      const st = await readSessionMode({ sessionId: target.sessionId, agent, goals: services.goals, readSession })
      if (st.plan?.active === false && !(st.goal && st.goal.phase === 'active')) {
        const application: ModeApplication = { mode, at: (deps.now ?? Date.now)(), ok: true, result: 'noop' }
        await service.recordModeApplied(ticket.id, target.sessionId, application)
        out.push({ ...target, application })
        continue
      }
    }
    const application = await applySessionMode({
      agent,
      mode,
      objective: goalObjective(ticket),
      services,
      ...(deps.now ? { now: deps.now } : {}),
    })
    await service.recordModeApplied(ticket.id, target.sessionId, application)
    if (target.nodeId && application.ok) {
      const ref = ticket.nodeSessions?.[target.nodeId]
      if (ref?.state === 'ended_no_result') {
        await service.markNodeRunning(ticket.id, target.nodeId, target.sessionId)
      }
    }
    out.push({ ...target, application })
  }
  return out
}

/**
 * 自动巡检：把「设了执行模式」的票上、还没应用的运行中节点会话补上（幂等靠 modeApplied）。
 * 单个会话失败只记日志，不影响其它票。
 */
export async function syncTicketModes(deps: TicketSessionDeps): Promise<ModeApplyOutcome[]> {
  const { service, ctx } = deps
  const agents = PlatformServices.agents(ctx)
  if (!agents) return []
  const { state } = await service.snapshot()
  const out: ModeApplyOutcome[] = []
  for (const ticket of state.tickets) {
    if (ticket.archived || !ticket.execMode || ticket.execMode === 'default') continue
    for (const [nodeId, ref] of Object.entries(ticket.nodeSessions ?? {})) {
      if (!ref.sessionId || ref.finishedAt) continue
      // 目标模式已经把会话拉起来，但旧状态还停在 ended_no_result：先修状态，避免列表误报“已停止”。
      if (ref.state === 'ended_no_result' && agents.get(ref.sessionId)) {
        await service.markNodeRunning(ticket.id, nodeId, ref.sessionId)
      }
      const done = ticket.modeApplied?.[ref.sessionId]
      if (done?.mode === ticket.execMode && done.ok) continue
      if (!agents.get(ref.sessionId)) continue
      try {
        const applied = await applyModeToTicket(deps, { ticketId: ticket.id, sessionId: ref.sessionId })
        out.push(...applied)
      } catch (error) {
        deps.log?.(`执行模式巡检失败（任务 ${ticket.id} 节点 ${nodeId}）：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  return out
}

/** 详情页用：任务当前的执行模式 + 各会话的 plan / goal 实际状态 + 已应用记录。 */
export async function modeStatus(deps: TicketSessionDeps, input: { ticketId: string }): Promise<{
  execMode: ExecMode
  sessions: Array<SessionModeState & { nodeId?: string; label: string; applied?: ModeApplication }>
}> {
  const { service, ctx } = deps
  const { state } = await service.snapshot()
  const ticket = state.tickets.find((t) => t.id === input.ticketId)
  if (!ticket) throw new ServiceError('任务不存在。', 404, 'ticket_not_found')
  const agents = PlatformServices.agents(ctx)
  const goals = PlatformServices.goals(ctx)
  const query = PlatformServices.sessionQuery(ctx)
  const readSession = query?.readSession
    ? async (id: string) => (await query.readSession!(id)) as unknown as { events: Array<{ type: string; data?: { active?: unknown } }> }
    : undefined
  const rows: Array<{ sessionId: string; nodeId?: string; label: string }> = []
  if (ticket.sessionId) rows.push({ sessionId: ticket.sessionId, label: '任务会话' })
  for (const [nodeId, ref] of Object.entries(ticket.nodeSessions ?? {})) {
    if (ref.sessionId) rows.push({ sessionId: ref.sessionId, nodeId, label: `${nodeTitle(ticket, nodeId)} · 第 ${ref.round} 轮` })
  }
  const sessions = await Promise.all(
    rows.map(async (row) => {
      const mode = await readSessionMode({
        sessionId: row.sessionId,
        ...(agents?.get(row.sessionId) ? { agent: agents.get(row.sessionId) } : {}),
        ...(goals ? { goals } : {}),
        ...(readSession ? { readSession } : {}),
      })
      const applied = ticket.modeApplied?.[row.sessionId]
      return { ...mode, ...(row.nodeId ? { nodeId: row.nodeId } : {}), label: row.label, ...(applied ? { applied } : {}) }
    }),
  )
  return { execMode: ticket.execMode ?? 'default', sessions }
}
