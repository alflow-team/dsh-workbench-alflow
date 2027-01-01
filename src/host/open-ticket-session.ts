// #66 → #163：为票新开一个顶层会话并绑定为 owner（owner 模型下重落）。
//
// 路径：同票并发串行化 → 取快照 → 权限 → 幂等判定（可恢复 owner）→ sessionController.create
//      → service.bindSession(hostAuthorized, source='open_ticket_session') → rename（best-effort）→ prompt(mode: queue)。
// 全路径不调用 claim / 接管 / 子代理 / interrupt；不掉进旧 main 模型（无 mainSessions / creator 交接）。

import { randomUUID } from 'node:crypto'
import { isTicketOwner, shortSessionId, type WorkbenchService } from '../domain/service'
import { isFinalStatus, SYSTEM_STATES } from '../domain/system-states'
import { findStep, stepIdOf } from '../domain/workflow'
import type { Project, Store, Ticket } from '../domain/types'
import { automationScopeOf } from './automation-scope'
import {
  PlatformServices,
  type HostLike,
  type SessionControllerLike,
  type SessionCreateRequestLike,
  type SessionSummaryLike,
} from './platform-services'

export const OPEN_TICKET_SESSION_MAX_TEXT = 8000
const PROMPT_ATTEMPTS = 5
const PROMPT_RETRY_MS = 200
const PROMPT_HINT = '绑定已完成；可用 alflow_reply_ticket(ticketId, text=…) 重新投递初始说明（或由用户 / 编排会话处理）。'
export const MAIN_SKILL_MARKER = '/alflow-role-main'

export interface OpenTicketSessionDeps {
  service: WorkbenchService
  /** 宿主 ctx（用 PlatformServices.sessionController(ctx) 取控制器）。 */
  ctx?: HostLike
  /** 直接注入 sessionController（测试用）；不传时用 ctx 取。 */
  controller?: SessionControllerLike
  /** 可选：已知归档会话 id（客户端 / 宿主能提供时）→ 视为不可恢复。 */
  archivedSessionIds?: Iterable<string> | (() => Iterable<string>)
  /** 测试可注入的等待器（默认 setTimeout，200ms）。 */
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
}

export interface OpenTicketSessionInput {
  ticketId: string
  text?: string
  rebind?: boolean
  /** 调用方会话（工具层 sessionIdOf(exec, host, { resolveRoot: true }) 解析）。匿名 / 无身份 PTC → no_session。 */
  callerSessionId?: string
  signal?: AbortSignal
}

export interface RunningNodeRef {
  nodeId: string
  round: number
}

export interface OpenTicketSessionSuccess {
  ok: true
  sessionId: string
  ticket: Ticket
  reused: boolean
  rebind: boolean
  previousSessionId?: string
  title?: { ok: boolean; title?: string; error?: string }
  prompt?: { accepted: true; requestId: string }
  runningNodes: RunningNodeRef[]
  note: string
}

export interface OpenTicketSessionFailure {
  ok: false
  error: { code: string; message: string }
  sessionId?: string
  ticket?: Ticket
  hint?: string
  title?: { ok: boolean; title?: string; error?: string }
  previousSessionId?: string
  runningNodes?: RunningNodeRef[]
}

export type OpenTicketSessionResult = OpenTicketSessionSuccess | OpenTicketSessionFailure

/** 票上仍在运行的节点轮次（nodeSessions 中未结束 / 未取代 / 未中断的）。 */
export function runningNodesOf(ticket: Pick<Ticket, 'nodeSessions'>): RunningNodeRef[] {
  return Object.entries(ticket.nodeSessions ?? {})
    .filter(([, ref]) => !ref.finishedAt && !ref.supersededAt && !ref.interruptedAt)
    .map(([nodeId, ref]) => ({ nodeId, round: ref.round }))
}

/** 当前节点展示名：workflow 节点用标题，系统态用中文标签。 */
export function statusLabelOf(ticket: Pick<Ticket, 'status' | 'workflowSteps'>): string {
  const step = findStep(ticket.workflowSteps, ticket.status)
  if (step) return step.title || step.name || stepIdOf(step) || ticket.status
  return SYSTEM_STATES.find((state) => state.status === ticket.status)?.label ?? ticket.status
}

export interface TicketSessionSeedContext {
  projectName?: string
  statusName?: string
  runningNodes?: RunningNodeRef[]
}

/**
 * #66 → #163 票 owner 种子文案（不是需求澄清种子）：
 * 新会话第一轮就知道自己是票的 owner、这张票已建好、应直接推进而不是问用户。
 * 不引用已删除的 claim 工具，也不含 /alflow-role-main（intake 陷阱）。
 */
export function ticketSessionSeedText(
  ticket: Ticket,
  callerText?: string,
  context: TicketSessionSeedContext = {},
): string {
  const projectName = context.projectName?.trim() || ticket.projectId
  const statusName = context.statusName?.trim() || statusLabelOf(ticket)
  const running = context.runningNodes ?? runningNodesOf(ticket)
  const lines = [
    `你是 AlFlow 任务 #${ticket.number}「${ticket.title}」的 owner 会话（已绑定；alflow_list_projects 会返回 currentTicket）。项目：${projectName}。当前节点：${statusName}（${ticket.status}）。`,
    '这张票已经建好、描述完整，不要做需求澄清，不要向用户提问等确认；不要调用 alflow_claim_ticket 或任何 claim / 接管 / 改绑类工具，也不要尝试把 owner 改成其它会话。',
    '先 alflow_list_tickets(full=true) 读完票与 brief，再 alflow_orchestration_snapshot 看待处理项与建议，然后按当前节点推进（需要时 alflow_dispatch，执行模式由你判断；自动化建票不会自动派发）；用户在工作台回复时按 owner 角色规则处理。',
  ]
  if (running.length) {
    lines.push(
      `${running
        .map((node) => `节点 ${node.nodeId} 第 ${node.round} 轮子代理仍在运行，不要重复派发`)
        .join('；')}。`,
    )
  }
  const extra = String(callerText ?? '').trim()
  if (extra) lines.push(`调用方补充说明：${extra}`)
  return lines.join('\n\n')
}

/** 新会话放哪：项目 workspaceId 优先；没有就 cwd（worktree → repoPath）；都没有 {}。永不传 sessionId。 */
function createRequestFor(project: Project | undefined, ticket: Ticket): SessionCreateRequestLike {
  const workspaceId = project?.workspaceId?.trim()
  if (workspaceId) return { workspaceId }
  const cwd = ticket.worktree?.path?.trim() || project?.repoPath?.trim()
  if (cwd) return { cwd }
  return {}
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecoverableErrorCode(code: unknown): boolean {
  return code === 'session/agent-busy' || code === 'session/writer-held' || code === 'gateway/internal'
}

/** 旧 owner sessionId 是否还指向一个可恢复的顶层会话。 */
async function isRecoverableSession(
  deps: OpenTicketSessionDeps,
  controller: SessionControllerLike | undefined,
  state: Store,
  sessionId: string,
  signal: AbortSignal,
): Promise<boolean> {
  // 任何票的 nodeSessions / nodeHistory 里出现过的会话都是节点子代理会话，不能算 owner 会话。
  for (const item of state.tickets) {
    for (const ref of Object.values(item.nodeSessions ?? {})) {
      if (ref.sessionId === sessionId) return false
    }
    for (const round of item.nodeHistory ?? []) {
      if (round.sessionId === sessionId) return false
    }
  }
  try {
    const archived =
      typeof deps.archivedSessionIds === 'function' ? deps.archivedSessionIds() : deps.archivedSessionIds
    if (archived) {
      for (const id of archived) if (id === sessionId) return false
    }
  } catch {
    // 归档列表拿不到就不当归档（下面还会问平台）。
  }
  if (typeof controller?.list === 'function') {
    try {
      const listed = await controller.list({}, signal)
      const items: readonly SessionSummaryLike[] = Array.isArray(listed)
        ? (listed as readonly SessionSummaryLike[])
        : ((listed as { items?: readonly SessionSummaryLike[] } | undefined)?.items ?? [])
      const summary = items.find((item) => item.sessionId === sessionId)
      if (summary && (summary.origin === 'subagent' || summary.parentSessionId)) return false
    } catch {
      // list 只是辅助判定；失败时继续用 resolveAgent 判。
    }
  }
  if (typeof controller?.resolveAgent !== 'function') return false
  try {
    const resolved = await controller.resolveAgent(sessionId)
    if (!resolved) return false
    if ('agent' in resolved && resolved.agent) return true
    return isRecoverableErrorCode((resolved as { error?: { code?: unknown } }).error?.code)
  } catch {
    return false
  }
}

function failure(
  code: string,
  message: string,
  extra: Partial<Omit<OpenTicketSessionFailure, 'ok' | 'error'>> = {},
): OpenTicketSessionFailure {
  return { ok: false, error: { code, message }, ...extra }
}

const inFlight = new Map<string, Promise<OpenTicketSessionResult>>()

/**
 * #163 宿主 routine：为指定票新开（或复用）一个顶层 owner 会话并绑定。
 * 同票并发按 ticketId 串行；后到者等前一个完成后重新取快照走幂等判定。
 */
export function openTicketSession(
  deps: OpenTicketSessionDeps,
  input: OpenTicketSessionInput,
): Promise<OpenTicketSessionResult> {
  const ticketId = String(input.ticketId ?? '').trim()
  const previous = inFlight.get(ticketId)
  let tracked!: Promise<OpenTicketSessionResult>
  const run = (async () => {
    if (previous) await previous.catch(() => undefined)
    return runOpenTicketSession(deps, { ...input, ticketId })
  })()
  tracked = run.finally(() => {
    if (inFlight.get(ticketId) === tracked) inFlight.delete(ticketId)
  })
  inFlight.set(ticketId, tracked)
  return tracked
}

async function runOpenTicketSession(
  deps: OpenTicketSessionDeps,
  input: OpenTicketSessionInput,
): Promise<OpenTicketSessionResult> {
  const { service } = deps
  const { state } = await service.snapshot()
  const ticket = state.tickets.find((item) => item.id === input.ticketId)
  if (!ticket || ticket.archived) return failure('ticket_not_found', '任务不存在或已归档。')
  if (isFinalStatus(ticket.status)) {
    return failure('ticket_finished', '任务已完成或已取消，不能再为它开 owner 会话。')
  }

  const rawText = input.text === undefined || input.text === null ? '' : String(input.text)
  if (rawText.length > OPEN_TICKET_SESSION_MAX_TEXT) {
    return failure(
      'invalid_session_prompt',
      `text 过长（${rawText.length} 字，最多 ${OPEN_TICKET_SESSION_MAX_TEXT} 字）；请精简后重试，不会截断。`,
    )
  }
  if (rawText.includes(MAIN_SKILL_MARKER)) {
    return failure(
      'invalid_session_prompt',
      'text 不能包含 /alflow-role-main：新会话已绑定到票，不能进入需求澄清模式。',
    )
  }

  const caller = input.callerSessionId?.trim() || undefined
  if (!caller) return failure('no_session', '当前调用没有会话上下文，无法为票新开会话。')

  const project = state.projects.find((item) => item.id === ticket.projectId)
  // #163 §4.6：自动化身份按根会话传播；派生未登记子代理继承绑定项目；已登记节点轮次子代理豁免。
  const roundBinding = await service.sessionRoundBinding(caller)
  const rawScope = automationScopeOf(state, deps.ctx, caller, false)
  const automation = rawScope
    && rawScope.projectId === ticket.projectId
    && !(rawScope.inherited && roundBinding)
    ? rawScope
    : undefined
  const ownerCaller = isTicketOwner(ticket, caller)

  if (automation) {
    // 自动化会话：仅无 owner 的票可新建绑定；已有 owner 只复用、不改绑（rebind 不生效）；owner 不可恢复 → forbidden。
  } else if (!ownerCaller) {
    return failure(
      'open_ticket_session_forbidden',
      '只有这张票的 owner 会话，或绑定项目的自动化会话（仅无 owner 票）可以为它新开 owner 会话；其它会话只读。',
    )
  }

  const controller = deps.controller ?? PlatformServices.sessionController(deps.ctx)
  const signal = input.signal ?? new AbortController().signal
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const rebind = input.rebind === true
  const previousSessionId = ticket.sessionId || undefined
  const recoverable = previousSessionId
    ? await isRecoverableSession(deps, controller, state, previousSessionId, signal)
    : false

  if (automation) {
    if (previousSessionId && recoverable) {
      return {
        ok: true,
        sessionId: previousSessionId,
        ticket,
        reused: true,
        rebind: false,
        previousSessionId,
        runningNodes: runningNodesOf(ticket),
        note: `已复用该票的 owner 会话 ${shortSessionId(previousSessionId)}；自动化会话不改绑已有 owner（rebind 不生效），未重复投递初始说明。`,
      }
    }
    if (previousSessionId && !recoverable) {
      return failure(
        'open_ticket_session_forbidden',
        '该票已有 owner 会话（当前不可恢复）；自动化会话不能改绑已有 owner，请用户在 AlFlow 工作台面板改绑。',
        { previousSessionId, runningNodes: runningNodesOf(ticket) },
      )
    }
  } else if (ownerCaller) {
    if (previousSessionId && recoverable && !rebind) {
      const reusedSelf = caller === previousSessionId
      return {
        ok: true,
        sessionId: previousSessionId,
        ticket,
        reused: true,
        rebind: false,
        previousSessionId,
        runningNodes: runningNodesOf(ticket),
        note: reusedSelf
          ? '你自己就是该票的 owner 会话；要开独立会话请带 rebind=true。'
          : `已复用该票的 owner 会话 ${shortSessionId(previousSessionId)}；未重复投递初始说明，需要补充请用 alflow_reply_ticket(ticketId, text=…)。`,
      }
    }
  }

  if (typeof controller?.create !== 'function') {
    return failure(
      'session_create_unavailable',
      '当前 Desktop 不支持从插件侧新建顶层会话；请升级 DSH，或由宿主在票创建时开会话（不会降级为子代理）。',
    )
  }
  let created: { sessionId?: string } | undefined
  try {
    created = await controller.create(createRequestFor(project, ticket))
  } catch (error) {
    return failure('session_create_failed', `新建顶层会话失败：${errorMessage(error)}`)
  }
  const sessionId = typeof created?.sessionId === 'string' ? created.sessionId.trim() : ''
  if (!sessionId) return failure('session_create_failed', '新建顶层会话失败：平台没有返回 sessionId。')

  const originLabel = automation
    ? `项目自动化会话 ${shortSessionId(automation.sessionId)}`
    : `票 #${ticket.number} 的 owner 会话 ${shortSessionId(caller)}`
  let updated: Ticket
  try {
    updated = await service.bindOwnerSession({
      ticketId: ticket.id,
      sessionId,
      originLabel,
      ...(previousSessionId && !recoverable ? { previousUnavailable: true } : {}),
    }).then((r) => r.ticket)
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String((error as { code?: unknown }).code) : 'internal'
    return failure(code, errorMessage(error), { sessionId })
  }

  let title: { ok: boolean; title?: string; error?: string } | undefined
  const cleanTitle = `#${updated.number} ${updated.title}`.trim().slice(0, 120)
  if (typeof controller.rename === 'function') {
    try {
      await controller.rename({ sessionId, title: cleanTitle })
      title = { ok: true, title: cleanTitle }
    } catch (error) {
      title = { ok: false, title: cleanTitle, error: errorMessage(error) }
    }
  }

  const runningNodes = runningNodesOf(updated)
  const note = `已绑定新 owner 会话 ${shortSessionId(sessionId)}；它会在首轮读票并按当前节点推进。用户在详情页的回复会投给新 owner 会话；旧会话不中断、不回收。`
  const base = {
    ok: false as const,
    sessionId,
    ticket: updated,
    hint: PROMPT_HINT,
    ...(title ? { title } : {}),
    previousSessionId: previousSessionId,
    runningNodes,
  }
  if (typeof controller.prompt !== 'function') {
    return {
      ...base,
      error: {
        code: 'session_prompt_unavailable',
        message: '当前 Desktop 不支持向新会话投递初始任务说明；会话已创建并绑定。',
      },
    }
  }

  const seed = ticketSessionSeedText(updated, rawText, {
    ...(project ? { projectName: project.name } : {}),
    statusName: statusLabelOf(updated),
    runningNodes,
  })
  const requestId = randomUUID()
  let lastError: unknown
  let accepted = false
  for (let attempt = 0; attempt < PROMPT_ATTEMPTS; attempt += 1) {
    try {
      const result = await controller.prompt(
        { sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: seed }] },
        signal,
      )
      if (result?.accepted) {
        accepted = true
        break
      }
      lastError = new Error('平台没有接受初始任务说明（accepted=false）')
    } catch (error) {
      lastError = error
    }
    if (attempt < PROMPT_ATTEMPTS - 1) await sleep(PROMPT_RETRY_MS)
  }
  if (!accepted) {
    return {
      ...base,
      error: {
        code: 'session_prompt_failed',
        message: `初始任务说明投递失败：${errorMessage(lastError)}`,
      },
    }
  }

  return {
    ok: true,
    sessionId,
    ticket: updated,
    reused: false,
    rebind: rebind && !automation,
    ...(previousSessionId ? { previousSessionId } : {}),
    ...(title ? { title } : {}),
    prompt: { accepted: true, requestId },
    runningNodes,
    note,
  }
}
