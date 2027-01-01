// alflow_* 工具：main 会话用来操作任务的唯一通道。
// 全部走 WorkbenchService，不直接碰 store。工具定义虽全局注册，但非 AlFlow
// Agent scope 由 host/alflow-visibility 通过 tools.restrict 在模型上下文前裁剪；
// 这里的 guard 是调用期第二道权限防线。

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { version as WORKBENCH_VERSION } from '../../package.json'
import type { WorkbenchService } from '../domain/service'
import {
  INVALID_ROUTE_MESSAGE,
  ORCHESTRATION_PROTOCOL,
  ROUTE_REQUIRED_MESSAGE,
  ServiceError,
  TICKET_NOT_OWNER_MESSAGE,
  automationSessionFor,
  automationSessionIds,
  automationSessionLabel,
  isTicketOwner,
  isWorkflowRegistered,
  registeredWorkflowIds,
  shortSessionId,
} from '../domain/service'
import {
  automationAncestorOf,
  automationScopeOf,
  automationSessionRegistrationConflict,
  type AutomationHostLike,
  type AutomationScope,
} from '../host/automation-scope'
import { openTicketSession } from '../host/open-ticket-session'
import { projectScope, workflowInScope } from '../domain/workspace-scope'
import { inspectWorkflow, autoFixWorkflow } from '../domain/workflow-validator'
import { sessionWorkspaceIdFromRegistry } from '../host/workspace-registry'
import { withUntrustedNote } from '../domain/cross-device'
import { isReleaseTicket, localReleaseLockHolders } from '../domain/release-lock'
import { isReleaseVersionFormat, runReleaseVersionCheck } from '../domain/release-version'
import { DEFAULT_WORKBENCH_UPDATE_FEED } from '../runtime/auto-update'
import { readChildSurface, resolveChildByCatalog } from '../host/child-session'
import { PlatformServices, agentIsRunning, interruptChild, sessionIdentityOf } from '../host/platform-services'
import { readProjectAutomations } from '../host/automation'
import { backfillRounds, knownSessionIds } from '../host/rounds'
import { replyToTicket, setModeAndApply, syncTicketModes } from '../host/ticket-session'
import { applyRoleModelToSession } from '../host/agent-session'
import {
  CONSERVATIVE_RULE_LINES,
  EFFECT_CONFIRMATION_TOOL,
  SYNC_EFFECT_VERIFICATION_ADVICE,
} from '../runtime/effects'
import type { HotUpdateResult } from '../runtime/hot-update'

const execFileAsync = promisify(execFile)

// #163：把自动化身份辅助再导出（宿主 / 测试复用同一份实现，不重复声明）。
export { automationAncestorOf, automationScopeOf, automationSessionRegistrationConflict } from '../host/automation-scope'


async function gitHeadAt(repoPath: string, ref = 'HEAD'): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repoPath, 'rev-parse', '--verify', '--quiet', ref], { timeout: 3_000 })
    const head = stdout.trim()
    return head && /^[0-9a-f]{7,64}$/i.test(head) ? head : undefined
  } catch {
    return undefined
  }
}

/**
 * #53：alflow_merge 的语义 intent（identity 白名单字段）。
 * 一次调用一个 op：repositories 覆盖全部仓库。缺字段（拿不到 head 等）→ undefined，退化无语义键。
 */
async function mergeIntentEvidence(service: WorkbenchService, ticketId: string): Promise<{
  branch: string
  repositories: Array<{ repositoryId: string; branch: string; head: string }>
  targetHeads: Record<string, string>
} | undefined> {
  const { state } = await service.snapshot()
  const ticket = state.tickets.find((item) => item.id === ticketId)
  const project = state.projects.find((item) => item.id === ticket?.projectId)
  if (!ticket || !project) return undefined
  const branch = project.releaseBranch || project.baseBranch || 'main'
  const repositories: Array<{ repositoryId: string; branch: string; head: string }> = []
  const targetHeads: Record<string, string> = {}
  if (ticket.worktree) {
    const head = await gitHeadAt(ticket.worktree.path)
    const targetHead = project.repoPath ? await gitHeadAt(project.repoPath, `refs/heads/${branch}`) : undefined
    if (!head || !targetHead) return undefined
    repositories.push({ repositoryId: 'primary', branch: ticket.worktree.branch, head })
    targetHeads.primary = targetHead
  }
  for (const binding of project.repositories ?? []) {
    const worktree = ticket.repositoryWorktrees?.[binding.id]
    if (!worktree || !binding.repoPath) continue
    const head = await gitHeadAt(worktree.path)
    const repoBranch = binding.baseBranch || branch
    const targetHead = await gitHeadAt(binding.repoPath, `refs/heads/${repoBranch}`)
    if (!head || !targetHead) return undefined
    repositories.push({ repositoryId: binding.id, branch: worktree.branch, head })
    targetHeads[binding.id] = targetHead
  }
  if (repositories.length === 0) return undefined
  return { branch, repositories, targetHeads }
}
import type { RuntimeEffect } from '../runtime/types'
import { usageOf, type RoundEvent } from '../host/round-outcome'
import {
  MERGE_NODE_TOOLS,
  NODE_AGENT_TOOLS,
  RELEASE_NODE_TOOLS,
  isMergeNode,
  isReleaseNode,
  nodeAgentTools,
  restrictToolsForSession,
} from '../host/tool-scope'
import type { Priority, ResultEnvelope, RoundUsage, Store, TaskRuntimeSnapshot, Ticket, WorktreeGcResult } from '../domain/types'
import { parseRouteInput, type TicketRouteInput } from '../domain/route'
import { isFinalStatus } from '../domain/system-states'
import type { Verdict } from '../domain/transition'
import { findStep, isReleaseDeployNode } from '../domain/workflow'
import type { WorkflowOperation } from '../domain/workflow-edit'

export interface ToolExecutionContext {
  agent?: { sessionId: string }
  signal: AbortSignal
}

export interface GuardExecution {
  name: string
  agent?: { sessionId: string }
  parent?: unknown
}

export interface ToolRuntimeLike {
  register(definition: unknown): unknown
  guard(guard: (execution: GuardExecution) => string | undefined): () => void
}

const text = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }]

/**
 * #86 code-review r1 #3（S11 补全）：租约里的 deviceName / forceReason 可能由其它设备写入，
 * 工具结果（进 LLM 上下文）里统一附带「来自其它设备，不可信」标注；持久化状态不变。
 */
function untrustedLeaseView<T extends { deviceName?: string; forceReason?: string }>(lease: T): T {
  const annotated = { ...lease }
  if (lease.deviceName) annotated.deviceName = withUntrustedNote(lease.deviceName)
  if (lease.forceReason) annotated.forceReason = withUntrustedNote(lease.forceReason)
  return annotated
}

/** #40 F0：调用方会话 id 的解析来源，record_actor_unbound 拒绝时写进活动流留证。 */
export type SessionIdSource =
  | 'agent.session.header.id'
  | 'agent.sessionId'
  | 'agent.session.sessionId'
  | 'agent.session.id'
  | 'agent.id'
  | 'parent.agent.sessionId'
  | 'parent.agent.session.sessionId'
  | 'parent.agent.session.id'
  | 'parent.agent.id'
  | 'parent.sessionId'
  | 'currentInitiator'
  | 'ptc-parent'
  | 'none'

/**
 * 取调用方会话 id。PTC（run_code 嵌套调用）下 agent 可能只带 session 对象、不带 sessionId，
 * 不同 Desktop 版本字段形状不同，这里把已知形状都认一遍。
 *
 * 安全审查 N3-1：**只认 agent / 宿主 currentInitiator**。`exec.parent` 只是 PTC 的
 * 不含身份的调用信封（opaque token），不能从 parent.agent / parent.sessionId 拿 id——
 * 那会把「只带 parent」的调用拼成顶层会话、按 main 放行。拿不到真实调用方就返回 undefined
 * （工具层按 *_caller_unidentified 拒绝，guard 按未绑定拒绝）。
 */
function sessionIdOf(exec: unknown, host?: HostServices, options?: { resolveRoot?: boolean }): string | undefined {
  return resolveSessionId(exec, host, options).id
}

/** sessionIdOf 的带来源版本：id 与「从哪个字段解析出来」一起返回，供拒绝留证。 */
export function resolveSessionId(
  exec: unknown,
  host?: HostServices,
  options?: { resolveRoot?: boolean },
): { id?: string; source: SessionIdSource; ids: string[] } {
  const e = exec as {
    agent?: {
      sessionId?: string
      id?: string
      session?: { id?: string; sessionId?: string; header?: { id?: string; origin?: string; parentSession?: string } }
    }
  } | undefined
  // #114：身份以宿主 Session header 为准。DSH 恢复会话时保留同一个 header.id；rewind 子会话
  // 接替源会话时会带 header.parentSession（同一段对话的新 id）。旧宿主 / 包装层可能残留
  // agent.sessionId 等字段，它们只作为同一对话的候选 id，不再优先于 header.id。
  const direct = sessionIdentityOf(e?.agent)
  if (direct.id) {
    const headerId = e?.agent?.session?.header?.id
    const source: SessionIdSource = headerId === direct.id
      ? 'agent.session.header.id'
      : e?.agent?.session?.id === direct.id
        ? 'agent.session.id'
        : e?.agent?.id === direct.id
          ? 'agent.id'
          : e?.agent?.sessionId === direct.id
            ? 'agent.sessionId'
            : 'agent.session.sessionId'
    return { id: direct.id, source, ids: direct.ids }
  }
  if (!host) return { source: 'none', ids: [] }
  try {
    const initiator = PlatformServices.agents(host)?.currentInitiator?.()
    if (!initiator) return { source: 'none', ids: [] }
    if (options?.resolveRoot && initiator.session?.header?.origin === 'subagent' && initiator.session.header.parentSession) {
      return { id: initiator.session.header.parentSession, source: 'ptc-parent', ids: [initiator.session.header.parentSession] }
    }
    const identity = sessionIdentityOf(initiator)
    return identity.id
      ? { id: identity.id, source: 'currentInitiator', ids: identity.ids }
      : { source: 'none', ids: [] }
  } catch {
    return { source: 'none', ids: [] }
  }
}

/** Agent / 会话 header 里与「这是不是子代理」相关的字段（DSH 的稳定事实来源）。 */
function sessionHeaderOf(value: unknown): { origin?: string; parentSession?: string } | undefined {
  const agent = value as { session?: { header?: { origin?: unknown; parentSession?: unknown } } } | undefined
  const header = agent?.session?.header
  if (!header || typeof header !== 'object') return undefined
  return {
    ...(typeof header.origin === 'string' ? { origin: header.origin } : {}),
    ...(typeof header.parentSession === 'string' ? { parentSession: header.parentSession } : {}),
  }
}

/**
 * 子代理 origin 的会话（含尚未写进 nodeSessions 的派发中 / 嵌套子代理）不是编排会话：
 * 不能 claim main。判据是宿主 header（origin / parentSession），不是 store 里有没有记录。
 */
function isSubagentOrigin(host: HostServices | undefined, exec: unknown, sessionId?: string): boolean {
  // #114：DSH 的 header.parentSession 不只子代理有。rewind 子会话（origin:'rewind'）接替源会话、
  // 是同一段对话的新 id，不能当成子代理拒绝；side / 普通 fork / 历史 fork 仍按子会话处理。
  const isChildHeader = (header: { origin?: string; parentSession?: string } | undefined) =>
    header?.origin === 'subagent' || (!!header?.parentSession && header.origin !== 'rewind')
  const direct = sessionHeaderOf((exec as { agent?: unknown } | undefined)?.agent)
  if (isChildHeader(direct)) return true
  const agents = PlatformServices.agents(host)
  try {
    const header = sessionHeaderOf(agents?.currentInitiator?.())
    if (isChildHeader(header)) return true
  } catch {
    // 宿主没有 currentInitiator 时继续按 sessionId 查 live agent
  }
  if (sessionId) {
    try {
      const header = sessionHeaderOf(agents?.get?.(sessionId))
      if (isChildHeader(header)) return true
    } catch {
      // 查不到宿主 agent 不代表放行：其余归属校验仍然生效
    }
  }
  return false
}

/**
 * PTC（run_code 嵌套）子调用在执行信封上只带 parent（opaque token）。N3-1 之后
 * parent 不再提供身份：调用方身份只从 agent / 宿主 currentInitiator 解析，
 * guard 同样带 host 调 sessionIdOf（currentInitiator 是同步的），解析不到就拒绝。
 * 这个判定仅用于「是否 PTC 嵌套」的说明，不再参与授权。
 */
export function isPtcNestedCall(exec: unknown): boolean {
  const e = exec as { parent?: unknown } | undefined
  return e?.parent !== undefined && e?.parent !== null
}

/** #54 R4：节点子会话调用合并工具时的结构化拒绝文案（定稿）。 */
export const MERGE_RESERVED_BY_HOST_MESSAGE =
  '合并由宿主执行：节点子代理只需 alflow_merge_check + 验证 + 回写 verdict=pass，宿主会在回写后合并并推送。' +
  '手工路径（hotfix / 收编 / 预演冲突修复 / 带警告或覆盖策略）请在 main 会话调用。' +
  '若你是 main 却被拒：请直接在 main 会话调用，不要经 run_code（PTC）嵌套；旧宿主解析不出调用方身份时同样会拒绝。'

export interface MergeJournalInput {
  ticketId: string
  mode?: 'no-ff' | 'squash'
  force?: boolean
  mainOverrideReason?: string
  /** #54：宿主自动合并（worker）时带上，写进账本 intent 便于 alflow_confirm_side_effect 核实。 */
  hostAuto?: { nodeId?: string; round?: number }
}

export type MergeWithJournalResult = Awaited<ReturnType<WorkbenchService['merge']>>

/**
 * #54 R2.4 / AC-M11：合并 + 同步账本封装，alflow_merge 工具与宿主 worker 共用同一份。
 * 同步未运行时按纯本地模式直接执行，不产生账本调用；不新增语义（同一 targetKey / type / intent 形状）。
 * service.merge 抛错时按「已回滚的明确失败」记 failed；进程崩溃由同步引擎启动恢复改记 unknown。
 */
export async function runMergeWithJournal(
  deps: {
    service: WorkbenchService
  },
  input: MergeJournalInput,
): Promise<MergeWithJournalResult> {
  const { service } = deps
  try {
    const result = await service.merge(input.ticketId, input.mode ?? 'no-ff', {
      force: input.force === true,
      ...(input.mainOverrideReason ? { mainOverrideReason: input.mainOverrideReason } : {}),
      ...(input.hostAuto ? { hostAuto: input.hostAuto } : {}),
    })
    return result
  } catch (error) {
    // 如果已经拿到 grant，异常可能是 merge 回滚后仍明确失败；service.merge 的契约是冲突/push 失败会回滚，
    // 因此这里记录 failed 证据。进程崩溃时由同步引擎启动恢复逻辑改记 unknown。
    throw error
  }
}

/**
 * 审查 R2-1（PRD §3.4）：record_* 的调用方拒绝——未绑定会话 / 匿名调用 → record_actor_unbound，
 * 绑定在别的票或别的节点上的会话 → record_ticket_mismatch。文案不提 main 专属工具名
 * （节点子代理的工具集里没有 alflow_record_result）。
 */
function recordCallerDenied(binding: { ticketId: string; nodeId: string } | undefined) {
  return {
    ok: false,
    error: binding
      ? {
          code: 'record_ticket_mismatch',
          message: '当前会话绑定在另一张任务或另一个节点上，只能回写自己绑定的轮次，不能回写本任务 / 本节点的结果。',
        }
      : {
          code: 'record_actor_unbound',
          message:
            '当前会话未绑定到本任务的节点，不能回写结果；结果由绑定在该节点上的子会话回写，子代理确实无法回写时由票 owner 会话显式代签。',
        },
  }
}

/** 会话 id 前 8 位：留证用，避免把完整会话 id 写进活动流。 */
const sessionPrefix = (id: string | undefined) => (id ? shortSessionId(id) : '无')

/**
 * #40 F0：拒绝前留证。record_ticket_mismatch 不写（绑定关系本身没错）；record_actor_unbound 才写一条
 * host comment：调用方前缀 + 解析来源 + 目标轮次绑定前缀 / bindPending。写失败不影响拒绝结果。
 */
async function denyRecordCaller(deps: {
  service: Pick<WorkbenchService, 'recordUnboundDenial'>
  binding: { ticketId: string; nodeId: string } | undefined
  actorSessionId: string | undefined
  actorSource: SessionIdSource
  target: Ticket | undefined
  nodeId: string
}) {
  if (deps.binding) return recordCallerDenied(deps.binding)
  const ref = deps.target?.nodeSessions?.[deps.nodeId]
  if (deps.target) {
    try {
      await deps.service.recordUnboundDenial(deps.target.id, deps.nodeId, {
        ...(ref ? { round: ref.round } : {}),
        callerPrefix: sessionPrefix(deps.actorSessionId),
        callerSource: deps.actorSource,
        boundPrefix: sessionPrefix(ref?.sessionId),
        hasBound: !!ref?.sessionId,
        boundPending: !!ref && (!!ref.bindPending || !ref.sessionId),
      })
    } catch {
      // 留证失败不影响拒绝结果。
    }
  }
  return recordCallerDenied(undefined)
}
/** #112 第 3 项：同票绑定节点不能写上线记录（record_deploy_node_forbidden）的留证。失败不影响拒绝结果。 */
async function recordDeployNodeForbiddenDenial(deps: {
  service: Pick<WorkbenchService, 'recordCallerDenial'>
  ticket: Ticket
  binding: { ticketId: string; nodeId: string; round: number }
  actorSessionId: string | undefined
  actorSource: SessionIdSource
  detail: string
}): Promise<void> {
  const ref = deps.ticket.nodeSessions?.[deps.binding.nodeId]
  try {
    await deps.service.recordCallerDenial(deps.ticket.id, deps.binding.nodeId, {
      code: 'record_deploy_node_forbidden',
      round: deps.binding.round,
      callerPrefix: sessionPrefix(deps.actorSessionId),
      callerSource: deps.actorSource,
      boundPrefix: sessionPrefix(ref?.sessionId),
      hasBound: !!ref?.sessionId,
      boundPending: !!ref && (!!ref.bindPending || !ref.sessionId),
      ticketStatus: deps.ticket.status,
      detail: deps.detail,
    })
  } catch {
    // 留证失败不影响拒绝结果。
  }
}

const objectOutput = {
  // 作者侧无约束 JSON：返回值经 JSON 往返去掉 undefined，符合工具输出的 JSON 语义。
  schema: { type: 'json' as const },
  render: (_args: unknown, value: unknown) => text(value),
}

/**
 * #40 F1：回写被拒前的血缘认领。调用方没绑定在任何轮次上、但它在平台子代理目录里是本票编排会话
 * （票绑定的会话或项目 main）的后代、且不是 diagnostic，就把目标节点的当前轮改绑到它。
 * 证据来自平台目录，不来自调用方自述；没有目录服务 / 票没有编排会话 → 不认领，保持拒绝。
 * 返回是否认领成功（已经是本轮绑定会话也算，调用方随后按 node 身份正常回写）。
 */
async function tryAdoptByLineage(deps: {
  service: Pick<WorkbenchService, 'adoptNodeChildSession'>
  host: HostServices | undefined
  ticket: Ticket | undefined
  nodeId: string
  actorSessionId: string
}): Promise<boolean> {
  const { ticket } = deps
  if (!ticket?.sessionId) return false
  const subagents = PlatformServices.subagents(deps.host)
  if (!subagents || typeof subagents.listDescendants !== 'function' && typeof subagents.listChildren !== 'function') return false
  let entries: Array<{ id?: string; kind?: string }> = []
  try {
    entries = typeof subagents.listDescendants === 'function'
      ? await subagents.listDescendants(ticket.sessionId)
      : await subagents.listChildren!(ticket.sessionId)
  } catch {
    return false
  }
  const entry = entries.find((e) => e?.id === deps.actorSessionId)
  if (!entry || entry.kind === 'diagnostic') return false
  const agents = PlatformServices.agents(deps.host)
  // 没有 agents 服务时无法证明旧绑定已不存活：已绑定的轮不改绑，只补空位。
  const isBoundAlive = (sessionId: string) => (agents ? agentIsRunning(agents.get(sessionId)) : true)
  const adopted = await deps.service.adoptNodeChildSession({
    ticketId: ticket.id,
    nodeId: deps.nodeId,
    childSessionId: deps.actorSessionId,
    reason: 'lineage',
    isBoundAlive,
    requireCurrentNode: true,
  })
  return adopted.outcome === 'adopted' || adopted.outcome === 'already'
}

/**
 * #105 H2：结果回写 / 提交入口的跨项目拒绝（保留同项目 / 未绑定会话的既有身份码）。
 * 返回 undefined 表示交给调用方既有身份判定；返回错误体表示调用方属于别的项目 / 绑在目标项目归档票上。
 */
async function crossProjectTicketCallerError(
  service: Pick<WorkbenchService, 'ticketCallerAssociation'>,
  ticketId: string,
  actorSessionId: string | undefined,
): Promise<{ ok: false; error: { code: string; message: string } } | undefined> {
  if (!actorSessionId) return undefined
  if ((await service.ticketCallerAssociation(ticketId, actorSessionId)) !== 'other-project') return undefined
  return {
    ok: false,
    error: {
      code: 'ticket_caller_project_mismatch',
      message: '只有该票的 owner 会话，或绑定了该项目某张任务的编排会话可以执行；当前会话不属于该项目。',
    },
  }
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (value: unknown): any => JSON.parse(JSON.stringify(value))

function syncErrorToToolError(error: unknown): { code: string; message: string; [key: string]: unknown } {
  const record = error as { status?: number; code?: string; message?: string; body?: { error?: Record<string, unknown> } }
  const source = record?.body && typeof record.body === 'object' && record.body.error && typeof record.body.error === 'object'
    ? record.body.error
    : undefined
  if (source && typeof source.code === 'string') return { ...source, code: source.code, message: String(source.message ?? record.message ?? '') }
  return { code: record?.code ?? 'sync_error', message: record?.message ?? '同步服务请求失败。' }
}

/** 回写时顺带汇总子会话 token 用量；读不到就不带，不影响回写。 */
async function sessionUsage(host: HostServices | undefined, sessionId: string | undefined): Promise<RoundUsage | undefined> {
  if (!host || !sessionId) return undefined
  const query = PlatformServices.sessionQuery(host)
  if (!query?.readSession) return undefined
  try {
    const session = await query.readSession(sessionId)
    return usageOf(session?.events as unknown as RoundEvent[] | undefined)
  } catch {
    return undefined
  }
}

/** read_node_session 的 limit：只回最后 N 条，避免整段子会话 surface 进 main 上下文。 */
export function limitSurface(surface: unknown, limit: number): unknown {
  if (Array.isArray(surface)) return surface.slice(-limit)
  if (surface && typeof surface === 'object' && Array.isArray((surface as { events?: unknown }).events)) {
    return { ...(surface as object), events: (surface as { events: unknown[] }).events.slice(-limit) }
  }
  if (surface && typeof surface === 'object' && Array.isArray((surface as { messages?: unknown }).messages)) {
    return { ...(surface as object), messages: (surface as { messages: unknown[] }).messages.slice(-limit) }
  }
  return surface
}

export const TOOL_PREFIX = 'alflow_'

/** list_tickets 默认摘要：只给看板 / 编排需要的字段。 */
export function summaryTicket(t: Ticket) {
  return {
    id: t.id,
    number: t.number,
    title: t.title,
    status: t.status,
    updatedAt: t.updatedAt,
    parentId: t.parentId,
    assigneeRole: t.assigneeRole,
    priority: t.priority,
    // #55 R3-2：无主票标记（owner 缺失 / 不可达）；孤儿 / 无主票的绑定由用户在面板「改绑给当前会话」确认（ticket.rebind）。
    ...(t.orchestratorOrphaned ? { orchestratorOrphaned: t.orchestratorOrphaned } : {}),
  }
}

/** P2-9：full=true 默认剥离的大数组；避免一次查询 2.4MB 耗尽子代理上下文。 */
export const TICKET_HEAVY_FIELDS = ['executionRecords', 'nodeHistory', 'remoteExecutionStatus', 'handoffReadiness'] as const

/**
 * full=true 的瘦身票：默认不含执行记录 / 历史轮次等大数组；include 显式要才带，执行记录可分页。
 */
export function slimTicketForTool(
  t: Ticket,
  options: { include: Set<string>; recordsLimit: number; recordsOffset: number },
): Record<string, unknown> {
  const { executionRecords, nodeHistory, remoteExecutionStatus, ...rest } = t
  const out: Record<string, unknown> = { ...rest }
  if (options.include.has('rounds') && nodeHistory) out.nodeHistory = nodeHistory
  if (options.include.has('executionRecords') && executionRecords?.length) {
    // 记录按时间升序保存；offset 从末尾往前翻，第 0 页永远是最新的一段。
    const end = Math.max(0, executionRecords.length - options.recordsOffset)
    const start = Math.max(0, end - options.recordsLimit)
    out.executionRecords = executionRecords.slice(start, end)
    out.executionRecordsTotal = executionRecords.length
  }
  if (remoteExecutionStatus) out.remoteExecutionStatus = remoteExecutionStatus
  return out
}

/** 校验 evidence 参数形状；合法返回 undefined，否则返回错误对象。 */
export function parseEvidence(raw: unknown): { code: string; message: string } | undefined {
  if (raw === undefined || raw === null) return undefined
  const value = (typeof raw === 'string' ? safeJson(raw) : raw) as { kind?: unknown; reason?: unknown; detail?: unknown } | undefined
  if (!value || typeof value !== 'object') return { code: 'invalid_evidence', message: 'evidence 必须是 { kind, reason?, detail? } 对象。' }
  if (value.kind !== 'preview' && value.kind !== 'alternative') {
    return { code: 'invalid_evidence', message: 'evidence.kind 只能是 preview 或 alternative。' }
  }
  if (typeof value.reason === 'string' && value.reason.length > 1000) return { code: 'invalid_evidence', message: 'evidence.reason 最多 1000 字。' }
  if (typeof value.detail === 'string' && value.detail.length > 2000) return { code: 'invalid_evidence', message: 'evidence.detail 最多 2000 字。' }
  return undefined
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function normalizeRuntimeSnapshot(value: Record<string, unknown>): TaskRuntimeSnapshot {
  const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)
  return {
    capturedAt: typeof value.capturedAt === 'number' ? value.capturedAt : Date.now(),
    deviceId: text(value.deviceId, 120),
    deviceName: text(value.deviceName, 200),
    profileMode:
      value.profileMode === 'generation' || value.profileMode === 'legacy'
        ? value.profileMode
        : 'unknown',
    installedVersion: text(value.installedVersion, 100),
    runningVersion: text(value.runningVersion, 100),
    profilePinOk: typeof value.profilePinOk === 'boolean' ? value.profilePinOk : undefined,
    profilePinError: text(value.profilePinError, 1000),
    lastError: text(value.lastError, 2000),
    reachable: value.reachable === true,
    source: value.source === 'probe' || value.source === 'main' || value.source === 'agent' ? value.source : 'main',
  }
}

export const OPEN_TO_ALL = new Set([
  'alflow_list_projects',
  'alflow_create_project',
  // #142：建票 / 列票 / 读状态 / 准备环境与 worktree 对任意会话开放；写票类在 handler 里按 isTicketOwner 判定。
  'alflow_create_ticket',
  'alflow_create_subtask',
  'alflow_prepare_worktree',
  'alflow_acquire_env',
  'alflow_release_env',
  'alflow_get_project_delivery',
  'alflow_deploy_check',
  'alflow_verify_delivery',
  'alflow_suggest_workflow_migration',
  'alflow_list_automations',
  'alflow_list_pending_results',
  'alflow_orchestration_snapshot',
  'alflow_mark_inbox_read',
  'alflow_ask_user',
  // 节点子代理也要能主动写任务活动（回复用户 / 进展 / 决策 / 风险 / 备注）。
  'alflow_record_activity',
  // 用户在 Agent 会话里回复时，由 agent 判断归属后回写（系统不按 session 猜）。
  'alflow_record_user_reply',
  // M30：节点子代理也要能直接给用户留言（这是本需求的重点之一）。
  'alflow_notify_user',
  // 关键节点由节点子代理自己回写，不能让 main 代签。
  'alflow_record_node_result',
  'alflow_get_workflow',
  'alflow_validate_workflow',
  // 上下文工具：launch prompt 的 TOOL_HINTS 会引导子代理读全文 / 回放上游会话。
  'alflow_list_tickets',
  'alflow_read_node_session',
  'alflow_list_roles',
  'alflow_list_inbox',
  'alflow_list_main_queue',
  'alflow_list_devices',
  // 测试环境状态只读：launch prompt 会在环境排队时让子代理查询。
  'alflow_env_status',
  // 设备 / 安装 / 更新类任务：只读探测当前设备的 DSH 运行时版本与 profile 状态。
  'alflow_probe_runtime',
  // 验收预览：工具内部再校验只有 main 或 requiresPreview 节点的子会话可用。
  'alflow_deploy_preview',
  // P0-3：节点子代理在所属 worktree 提交（宿主代提交，绕过 gitdir 沙箱限制）。
  'alflow_commit_worktree',
  // P1-4：节点子代理可读本票活动（只读，工具内限定本票）。
  'alflow_query_events',
])

/**
 * #69 / #163：项目自动化会话允许调用的 16 个工具（硬边界）。
 * 读 12 个 + 写 4 个（建票 / 追评 / 开会话 / 留言）；guard 与 execute 两层共用同一份 allowlist。
 * 自动化会话不是票 owner、不在项目 main 模型里；只在绑定项目内拿到最小写权限。
 */
export const AUTOMATION_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  'alflow_list_projects',
  'alflow_get_workflow',
  'alflow_list_tickets',
  'alflow_read_node_session',
  'alflow_list_roles',
  'alflow_list_inbox',
  'alflow_list_devices',
  'alflow_env_status',
  'alflow_list_pending_results',
  'alflow_orchestration_snapshot',
  'alflow_query_events',
  'alflow_create_ticket',
  'alflow_comment',
  'alflow_open_ticket_session',
  'alflow_notify_user',
])

/**
 * #69 安全审查 r1 S-1：节点轮次子代理的节点工具集（含合并 / 发版节点）。
 * 自动化会话派生的**未登记**子代理没有这份权限；已登记节点轮次子代理的放行由 execute 层按 store 复核。
 */
const NODE_ROUND_TOOLS: ReadonlySet<string> = new Set<string>([...NODE_AGENT_TOOLS, ...MERGE_NODE_TOOLS, ...RELEASE_NODE_TOOLS])

/**
 * #142：项目级 / 全局配置写工具不再向任何会话开放。
 * 规则 8：项目配置 / 流程模板由用户在 AlFlow 工作台面板确认后执行（宿主命令），不依赖某个会话身份。
 * 工具层统一返回 host_confirmation_required；宿主命令（dsh/server.ts 的 project.* / roles.* / device.* /
 * runtime.installUpdate / 接手协调命令等）直接调 service，不受此表影响。
 */
export const HOST_CONFIRM_ONLY_TOOLS = new Set<string>([
  // #142 安全审查 R-2：会话不能自助认领 / 改绑票（含孤儿票）；改绑只走面板 ticket.rebind 宿主命令。
  'alflow_claim_ticket',
  'alflow_create_role',
  'alflow_update_role',
  'alflow_delete_role',
  'alflow_set_role_model',
  'alflow_register_device',
  'alflow_remove_device',
  'alflow_install_workbench_update',
])

/** 节点子代理不得借 OPEN_TO_ALL 获得的建票 / 建子任务 / 准备 worktree / 建项目能力（#142 收紧）。 */
const SUBAGENT_FORBIDDEN_TOOLS = new Set<string>([
  'alflow_create_ticket',
  'alflow_create_subtask',
  'alflow_prepare_worktree',
  'alflow_create_project',
  'alflow_claim_ticket',
])

/** 宿主用户确认类工具的统一返回（会话调用时）。 */
export function hostConfirmationRequired(name: string): { ok: false; error: { code: string; message: string } } {
  return {
    ok: false,
    error: {
      code: 'host_confirmation_required',
      message: `「${name}」属于项目 / 全局配置写操作，不由会话执行：请在 AlFlow 工作台面板由用户本人确认后操作（宿主命令执行并留痕）。`,
    },
  }
}

/** 所有 alflow_* 工具名。 */
export const ALFLOW_TOOLS = [
  'alflow_list_projects',
  'alflow_create_project',
  'alflow_claim_ticket',
  'alflow_open_ticket_session',
  'alflow_set_project_evidence_policy',
  'alflow_list_tickets',
  'alflow_create_ticket',
  'alflow_create_subtask',
  'alflow_set_ticket_route',
  'alflow_set_ticket_parent',
  'alflow_record_deploy',
  'alflow_deploy_check',
  'alflow_update_ticket',
  'alflow_update_task_context',
  'alflow_probe_runtime',
  'alflow_move_ticket',
  'alflow_comment',
  'alflow_record_activity',
  'alflow_record_user_reply',
  'alflow_ask_user',
  'alflow_notify_user',
  'alflow_dispatch',
  'alflow_bind_node_child',
  'alflow_record_result',
  'alflow_record_node_result',
  'alflow_commit_worktree',
  'alflow_read_node_session',
  'alflow_interrupt_node',
  'alflow_reply_ticket',
  'alflow_set_ticket_mode',
  'alflow_set_project_repo',
  'alflow_get_project_delivery',
  'alflow_set_project_delivery',
  'alflow_verify_delivery',
  'alflow_record_build',
  'alflow_prepare_release',
  'alflow_execute_release',
  'alflow_revert_merge',
  'alflow_rollback_release',
  'alflow_prepare_worktree',
  'alflow_gc_worktrees',
  'alflow_merge_check',
  'alflow_merge',
  'alflow_record_merge',
  'alflow_merge_abort',
  'alflow_get_workflow',
  'alflow_validate_workflow',
  'alflow_delete_workflow',
  'alflow_edit_workflow',
  'alflow_import_workflow',
  'alflow_set_project_workflows',
  'alflow_migrate_ticket_workflow',
  'alflow_suggest_workflow_migration',
  'alflow_clear_needs_mapping',
  'alflow_record_release',
  'alflow_list_automations',
  'alflow_bind_automation',
  'alflow_list_roles',
  'alflow_create_role',
  'alflow_update_role',
  'alflow_delete_role',
  'alflow_set_role_model',
  'alflow_set_project_env',
  'alflow_list_env_secrets',
  'alflow_set_env_secret',
  'alflow_delete_env_secret',
  'alflow_export_secrets',
  'alflow_import_secrets',
  'alflow_list_inbox',
  'alflow_list_main_queue',
  'alflow_list_pending_results',
  'alflow_orchestration_snapshot',
  'alflow_query_events',
  'alflow_mark_inbox_read',
  'alflow_set_env_template',
  'alflow_register_device',
  'alflow_list_devices',
  'alflow_remove_device',
  'alflow_acquire_env',
  'alflow_release_env',
  'alflow_env_status',
  'alflow_deploy_preview',
  // #35：运行账本确认工具不需登录，开源版保留（同步服务 hold 部分在开源版恒返回 hold_not_found）。
  'alflow_confirm_side_effect',
  'alflow_install_workbench_update',
] as const

/**
 * 守卫只保护 AlFlow 自己注册的工具集合（PRD #15 §6.6）：
 * 适配层的 alflow_ui_navigate / alflow_ticket_status 同样带 alflow_ 前缀，
 * 但不是 AlFlow 的 main / 节点工具，不能被前缀匹配误拒。
 */
const ALFLOW_TOOL_SET: ReadonlySet<string> = new Set<string>(ALFLOW_TOOLS)

/**
 * #142：票 owner 会话集合（sessionId + sessionAliases；非归档票）。
 * #163 S2：自动化会话永不进入 owner 跟踪集合（即使历史数据里它挂在 ticket.sessionId 上）。
 */
export function orchestratorSessionIds(
  state: Pick<Store, 'tickets'> & Partial<Pick<Store, 'projects'>>,
  _now = Date.now(),
): Set<string> {
  const out = new Set<string>()
  const automationIds = state.projects ? automationSessionIds(state as Pick<Store, 'projects'>) : new Set<string>()
  for (const ticket of state.tickets) {
    if (ticket.archived) continue
    if (ticket.sessionId && !automationIds.has(ticket.sessionId)) out.add(ticket.sessionId)
    for (const alias of ticket.sessionAliases ?? []) if (!automationIds.has(alias)) out.add(alias)
  }
  return out
}

/**
 * #163：把 project.automations[].sessionId 同步进 guard 的同步快路径 Map（sessionId → projectId）。
 * 唯一事实来源仍是 store：execute 层每次按 state 复核（陈旧 map 不会提权）。
 */
export function syncAutomationSessions(
  target: Map<string, string>,
  state: Pick<Store, 'projects'>,
): void {
  target.clear()
  for (const project of state.projects) {
    for (const automation of project.automations ?? []) {
      if (automation.sessionId) target.set(automation.sessionId, project.id)
    }
  }
}

/**
 * #142：兼容旧调用名的会话集合。项目级 main 已废除，这里只跟踪票 owner 会话。
 */
export interface MainSessionSet {
  has(sessionId: string): boolean
  add(sessionId: string): void
  delete(sessionId: string): void
  clear(): void
  /** #142：该会话是否登记为某票节点轮次的子代理（nodeSessions / nodeHistory）。 */
  isNodeSession?(sessionId: string): boolean
}

export interface LiveMainSessionSet extends MainSessionSet {
  sync(state: Pick<Store, 'tickets'> & Partial<Pick<Store, 'projects'>>): void
}

export function createLiveMainSessionSet(_now: () => number = () => Date.now()): LiveMainSessionSet {
  let sessions = new Set<string>()
  let nodeSessions = new Set<string>()
  return {
    sync(state) {
      sessions = orchestratorSessionIds(state)
      nodeSessions = new Set<string>()
      for (const ticket of state.tickets) {
        for (const ref of [...Object.values(ticket.nodeSessions ?? {}), ...(ticket.nodeHistory ?? [])]) {
          if (ref.sessionId) nodeSessions.add(ref.sessionId)
        }
      }
    },
    has(sessionId) {
      return sessions.has(sessionId)
    },
    add(sessionId) {
      sessions.add(sessionId)
    },
    delete(sessionId) {
      sessions.delete(sessionId)
    },
    clear() {
      sessions.clear()
      nodeSessions.clear()
    },
    isNodeSession(sessionId) {
      return nodeSessions.has(sessionId)
    },
  }
}

/**
 * 节点子会话的会话级工具放行表：sessionId → 该会话绑定节点放行的工具集合。
 * guard 是同步的，只能在绑定时把「当前节点类型 → 工具集」记进内存。
 * 合并节点 = 合并三件套；发版节点 = RELEASE_NODE_TOOLS；普通节点 = NODE_AGENT_TOOLS（都已在 OPEN_TO_ALL）。
 */
const nodeToolSessions = new Map<string, Set<string>>()

export function allowNodeSession(sessionId: string | undefined, tools: readonly string[]): void {
  if (!sessionId) return
  nodeToolSessions.set(sessionId, new Set(tools))
}

const MERGE_NODE_ONLY_TOOLS = new Set<string>(['alflow_merge_check', 'alflow_merge', 'alflow_record_merge'])

/** 兼容旧调用：只放行合并三件套。 */
export function allowMergeNodeSession(sessionId: string | undefined): void {
  if (sessionId) allowNodeSession(sessionId, [...MERGE_NODE_ONLY_TOOLS])
}

/**
 * #112 第 4c 项：回收会话级工具放行表与副作用发起登记——只删确定已退役（被取代 / 被新一轮替换 / 票归档）的会话。
 * 用 service.sessionRoundBindingInState(state, sid) 判定：undefined（无绑定 / 票归档 / 已被新一轮替换出
 * nodeSessions）或 superseded=true（已归档进 nodeHistory）→ 删除；当前轮次（含已结算）→ 保留。
 * 只删内存 Map 条目，不写 store、不发活动、不改票；失败吞掉（best-effort）。
 */
export async function pruneNodeSessionGrants(
  service: Pick<WorkbenchService, 'snapshot' | 'sessionRoundBindingInState'>,
): Promise<void> {
  try {
    const { state } = await service.snapshot()
    for (const sessionId of [...nodeToolSessions.keys()]) {
      const binding = service.sessionRoundBindingInState(state, sessionId)
      if (!binding || binding.superseded) nodeToolSessions.delete(sessionId)
    }
    for (const [operationId, registration] of [...nodeSideEffectTickets]) {
      const binding = service.sessionRoundBindingInState(state, registration.sessionId)
      if (!binding || binding.superseded) nodeSideEffectTickets.delete(operationId)
    }
  } catch {
    // 回收是 best-effort：读快照失败不影响主流程。
  }
}

/**
 * #106：本进程内节点子会话 begin_side_effect 的 operationId → 绑定票 + 发起会话（finish 时防跨票核验）。
 * #112：发起方登记用于「只能结清自己在本进程发起的 operation」的 fail-closed 校验。
 */
const nodeSideEffectTickets = new Map<string, { ticketId: string; sessionId: string }>()

interface SideEffectCallerBinding {
  ticketId: string
  nodeId: string
  round: number
  superseded: boolean
  agentName: string
}

/**
 * #106：节点子会话工具（begin / finish_side_effect、record_merge）的调用方门槛。
 * - main / 编排会话：放行（旧行为不变）；
 * - 节点子会话：必须绑定在未取代的轮次上（无绑定 → record_actor_unbound，已取代 → round_superseded），
 *   再由调用方核对 ticketId / operationId 是否属于绑定票（side_effect_ticket_mismatch）。
 * 放行节点子会话时返回 binding，供 handler 做票据归属核验。
 */
async function gateNodeCaller(
  service: Pick<WorkbenchService, 'sessionRoundBinding'>,
  actorSessionId: string | undefined,
  isRegularSession: (sessionId: string | undefined) => Promise<boolean>,
  action: { verb: string; tools: string } = { verb: '登记 / 结清副作用', tools: '副作用登记 / 结清工具' },
): Promise<{ blocked: true; error: { code: string; message: string } } | { blocked: false; binding?: SideEffectCallerBinding; regular?: true }> {
  // #142：普通会话不再是「main」：返回 regular 标记，调用方随后必须按 isTicketOwner 校验目标票归属。
  if (await isRegularSession(actorSessionId)) return { blocked: false, regular: true }
  const binding = actorSessionId ? await service.sessionRoundBinding(actorSessionId) : undefined
  if (!binding) {
    return {
      blocked: true,
      error: {
        code: 'record_actor_unbound',
        message: `当前会话未绑定到任务的节点轮次，不能${action.verb}；只有票 owner 会话或绑定在节点上的子会话可以调用 ${action.tools}。`,
      },
    }
  }
  if (binding.superseded) {
    return {
      blocked: true,
      error: { code: 'round_superseded', message: `本轮已被取代，请立即结束，不要再写文件、留言或回写；${action.verb}同样拒绝。` },
    }
  }
  return { blocked: false, binding }
}

/** #106：节点子会话的副作用操作不属于自己绑定的票。 */
const sideEffectTicketMismatch = {
  ok: false as const,
  error: {
    code: 'side_effect_ticket_mismatch',
    message: '节点子会话只能对自己绑定的任务登记 / 结清副作用，不能跨票调用副作用登记 / 结清工具。',
  },
}

/**
 * 新会话第一轮必须先把需求问清楚，不能直接建票、派发或推进流程。
 * #18 的 5 个新工具也在名单里（安全审查 L-S4）：发版回写会直接迁 done，流程登记 / 模板导入 / 自动化绑定
 * 改的是项目配置，都属于「澄清阶段不该做的动作」；alflow_list_automations 按同一口径一起挡。
 * #33 的换流程迁移同样挡在澄清阶段：它直接改票的流程快照和当前节点。
 * 只读的 alflow_suggest_workflow_migration 不挡（不改任何东西）。
 */
const INTAKE_BLOCKED_TOOLS = new Set<string>([
  'alflow_create_ticket',
  'alflow_create_subtask',
  'alflow_set_ticket_parent',
  'alflow_set_ticket_route',
  'alflow_update_ticket',
  'alflow_update_task_context',
  'alflow_move_ticket',
  'alflow_dispatch',
  'alflow_import_workflow',
  // SR-M2（#23）：编辑全局流程模板会改在途票快照 / QA 门禁，按配置类工具同一口径挡在澄清阶段。
  'alflow_edit_workflow',
  'alflow_set_project_workflows',
  'alflow_set_project_evidence_policy',
  'alflow_migrate_ticket_workflow',
  'alflow_clear_needs_mapping',
  'alflow_record_release',
  'alflow_list_automations',
  'alflow_bind_automation',
  'alflow_confirm_side_effect',
  'alflow_gc_worktrees',
  // #66：为新票开独立 owner 会话属于建票后的推进动作，需求澄清阶段不建会话。
  'alflow_open_ticket_session',
])

export function isIntakeBlockedTool(name: string): boolean {
  return INTAKE_BLOCKED_TOOLS.has(name)
}

/** 宿主服务的惰性读取器（projectHub 同款 ctx.get 模式）。 */
export interface HostServices {
  get(name: string): unknown
}

export interface WorkbenchToolOptions {
  worktreesRoot?: string
  runtimeUpdate?: (input: { tgzPath: string; expectedSha256?: string }) => Promise<HotUpdateResult>
  /** 只读运行时探测：返回当前设备的 profile 模式 / 安装版本 / 运行版本 / pin 状态。 */
  runtimeProbe?: () => Promise<TaskRuntimeSnapshot>
  /** 真实 DSH host 启用：dispatch 只持久化工作项，由宿主 worker 启动并绑定子代理。 */
  hostRunsWorkQueue?: boolean
  /** 刚收到新任务 skill、尚未结束首轮澄清的会话。turn/end 后由 host 移除。 */
  intakeSessions?: ReadonlySet<string>
  /**
   * #163：项目自动化会话的同步快路径 Map（sessionId → projectId），与 mainSessions 同生命周期：
   * host 在启动预热 / store.import / store.restore / 绑定写入后调用 syncAutomationSessions 刷新。
   * 不传时本次注册内部建一个空 Map。execute 层仍按 store 权威复核。
   */
  automationSessions?: Map<string, string>
  /** #66：可选的已知归档会话 id（宿主 / 客户端能提供时）；命中视为旧 owner 会话不可恢复。 */
  archivedSessionIds?: Iterable<string>
  /** 角色定义变化后刷新 DSH runtime skill。 */
  onRolesChanged?: () => Promise<void> | void
  /** #161：零可用流程 / 项目首会话时把 alflow-workflow-builder 注入当前 Agent（首轮请求前上下文）。 */
  injectBuilder?: (exec: unknown, projectId?: string) => Promise<void> | void
  /** #142：仓库级合并锁等待上限（毫秒；默认 10 分钟）；也可用环境变量 ALFLOW_MERGE_LOCK_WAIT_MS 配置。 */
  mergeLockWaitMs?: number
  /** #35：运行账本确认通道（宿主 runtimeRecovery.confirmSideEffect）；写活动流并触发恢复波次。 */
  runtimeConfirm?: (input: {
    effectId: string
    ticketId: string
    outcome: 'executed' | 'not_executed'
    evidence: string
    decidedBy: 'main'
    actorSessionId?: string
  }) => Promise<{
    effect?: RuntimeEffect
    alreadySettled: boolean
    /** effect 不属于这张票：不结清，直接返回错误。 */
    error?: { code: string; message: string }
  }>
  /** #59：宿主注入的 worktree GC 执行器（单飞 + 删完 dropDocsCache）；缺省直接调 service。 */
  gcWorktrees?: (input: {
    ticketIds?: string[]
    projectId?: string
    dryRun?: boolean
    force?: boolean
  }) => Promise<WorktreeGcResult>
}

const serviceUnavailable = (name: string) => json({ ok: false, error: { code: 'service_unavailable', message: `宿主没有提供 ${name}。` } })

/**
 * 注册工具与守卫（#142：项目级 main 已废除）。
 * @param mainSessions 票 owner 会话集合（兼容旧调用名）；guard 不再用它做放行白名单。
 */
export function registerAlflowTools(
  runtime: ToolRuntimeLike,
  service: WorkbenchService,
  mainSessions: MainSessionSet,
  host?: HostServices,
  options: WorkbenchToolOptions = {},
) {
  const deny = (reason: string) => reason
  const automationSessions = options.automationSessions ?? new Map<string, string>()

  /**
   * #69 QA B-1：父链解析不出时不能静默降级——存在自动化登记、调用方既不是 owner / 节点轮次子代理时
   * 打一条 warn（每个会话 id 只打一次）。纯函数 automationAncestorOf 只返回 undefined，观测在 execute 层做。
   */
  const warnedUnresolvedSessions = new Set<string>()
  const warnUnresolvedAutomation = (sessionId: string): void => {
    if (warnedUnresolvedSessions.has(sessionId)) return
    warnedUnresolvedSessions.add(sessionId)
    console.warn(
      `[alflow] 项目已登记自动化会话，但无法从平台 agents registry 解析调用方 ${shortSessionId(sessionId)} 的父链；` +
        '如果它是自动化会话派生的子代理，或登记的 sessionId 与该会话实际 id 不一致，自动化边界将无法生效。' +
        '请检查宿主返回的 parentSession 形状。',
    )
  }
  const warnUnresolvedAutomationChain = async (
    state: Pick<Store, 'projects' | 'tickets'>,
    sessionId: string,
  ): Promise<void> => {
    if (warnedUnresolvedSessions.has(sessionId)) return
    // 以 store 的登记为事实来源（快路径 Map 可能陈旧，不算「有自动化登记」）。
    if (automationSessionIds(state).size === 0) return
    if (orchestratorSessionIds(state).has(sessionId)) return
    if (await service.sessionRoundBinding(sessionId)) return
    warnUnresolvedAutomation(sessionId)
  }

  /**
   * #163 execute 层的权威判定——每次按当前 store 状态解析自动化身份（返回绑定项目）。
   * 相比 guard 的同步 Map 快路径，这里看到的是 store 的事实来源（解绑 / 清空后立即失效）。
   * 自动化会话派生的**未登记**子代理（根会话沿 parentSession 链命中自动化会话）继承同一 allowlist 与绑定范围；
   * 已登记的节点轮次子代理豁免，保留原节点权限不变。
   */
  const automationCallerOf = async (
    sessionId: string | undefined,
  ): Promise<
    | { sessionId: string; viaSessionId: string; projectId: string; projectName: string; inherited: boolean }
    | undefined
  > => {
    if (!sessionId) return undefined
    const { state } = await service.snapshot()
    const scope = automationScopeOf(state, host, sessionId, false)
    if (!scope) {
      await warnUnresolvedAutomationChain(state, sessionId)
      return undefined
    }
    if (scope.inherited && (await service.sessionRoundBinding(sessionId))) return undefined
    return {
      ...scope,
      projectName: state.projects.find((p) => p.id === scope.projectId)?.name ?? scope.projectId,
    }
  }

  const automationProjectMismatch = (projectName: string) =>
    json({
      ok: false,
      error: { code: 'automation_project_mismatch', message: `项目自动化会话只能操作项目「${projectName}」内的任务。` },
    })

  const automationToolDenied = (name: string) =>
    json({
      ok: false,
      error: {
        code: 'automation_tool_denied',
        message: `${name} 不在项目自动化会话的权限内（automation_tool_denied）：只能在绑定项目内建票、追评、开会话、留言和使用只读工具。`,
      },
    })

  /** #161：会话在 DSH workspace registry 里的工作区 id（没有则 undefined）。 */
  const registryWorkspaceOf = (sessionId: string | undefined): string | undefined => (
    sessionId ? sessionWorkspaceIdFromRegistry(PlatformServices.workspaceRegistry(host), sessionId) : undefined
  )

  /**
   * #161：会话 → 模板作用域（由宿主解析，不接受调用方任意传 workspaceId 作为授权）。
   * 授权只看调用会话的真实关联：DSH workspace registry 的 sessionIds（dutybot / 工作区会话优先）、
   * 会话创建的项目、会话名下未归档票所在项目。入参 projectId **只作消歧**：会话必须与该 project / 其作用域
   * 有关联（创建者 / 票 owner / registry 同工作区），否则抛 workflow_caller_project_mismatch（零写入）。
   * 返回：明确作用域时 workspaceId 有值；会话关联多个作用域且无 registry 时 workspaceId 为空、scopes 列出全部
   * （读用并集，写必须传 projectId 消歧）。
   */
  const callerWorkspaceContext = async (
    exec: unknown,
    projectId?: string,
  ): Promise<{ actorSessionId?: string; workspaceId?: string; scopes: string[]; projectId?: string }> => {
    const actorSessionId = sessionIdOf(exec, host)
    if (!actorSessionId) return { scopes: [] }
    const { state } = await service.snapshot()
    const registryWorkspace = sessionWorkspaceIdFromRegistry(PlatformServices.workspaceRegistry(host), actorSessionId)
    if (projectId) {
      const project = state.projects.find((p) => p.id === projectId)
      if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      const scope = projectScope(project)
      // #161 安全审查 SB-1：项目有真实 workspaceId 时 registry 是硬边界——会话明确属于别的工作区就一律拒绝，
      // 即使它「拥有该项目票 / 创建过该项目」（跨区关联不能覆盖 registry 结论）。兜底作用域 project:<id> 无
      // 可比较的工作区归属，按项目关联授权。
      if (project.workspaceId && registryWorkspace && registryWorkspace !== scope) {
        throw new ServiceError(
          '调用会话属于其它工作区：projectId 只用于消歧，不能借它读写其它工作区的模板 / 配置；本次未做任何修改。',
          403,
          'workflow_caller_project_mismatch',
        )
      }
      const associated = service.callerAssociatedWithProject(state, actorSessionId, project.id)
        || (!!registryWorkspace && registryWorkspace === scope)
      if (!associated) {
        throw new ServiceError(
          '调用会话与该项目无关：projectId 只用于消歧，不能借它读写其它工作区的模板 / 配置。',
          403,
          'workflow_caller_project_mismatch',
        )
      }
      return { actorSessionId, workspaceId: scope, scopes: [scope], projectId }
    }
    // 真实工作区会话（dutybot / 面板会话）优先按 registry 归属；否则按项目 / 票关联推导。
    if (registryWorkspace) return { actorSessionId, workspaceId: registryWorkspace, scopes: [registryWorkspace] }
    const scopes = service.callerAssociatedScopes(state, actorSessionId)
    if (scopes.length === 1) return { actorSessionId, workspaceId: scopes[0]!, scopes }
    return { actorSessionId, scopes }
  }

  /**
   * #142：工具层兜底的身份对齐——候选 id（header.id + 包装层残留 / rewind 父 id）命中票当前 owner 时，
   * 把该票的 sessionId 改写成新的 header.id（旧 id 进 sessionAliases，写 owner_rebound 活动）。
   * 子代理 / side / 普通 fork 不参与；对齐是幂等的。
   */
  const alignCallerIdentity = async (exec: unknown): Promise<void> => {
    const identity = resolveSessionId(exec, host)
    if (!identity.id || identity.ids.length < 2) return
    if (isSubagentOrigin(host, exec, identity.id)) return
    await service.alignOwnerIdentity(identity.id, identity.ids)
  }

  /** #148 F5：record_* 拒绝留证纳入的错误码（record_ticket_mismatch 明确不写：绑定关系本身没错）。 */
  const RECORD_TOOL_DENIAL_CODES = new Set([
    'record_actor_unbound',
    'record_round_mismatch',
    'round_superseded',
    'self_review_not_allowed',
    'main_override_forbidden',
    'node_actor_unbound',
    'ticket_caller_project_mismatch',
  ])

  /** 统一入口：任何 record_* 工具返回 ok:false 的错误码 → 活动流留一条 host 评论（同轮同码同调用方只记一次）。 */
  const reportRecordToolDenial = async (toolName: string, args: unknown, exec: unknown, result: unknown): Promise<void> => {
    const out = result as { ok?: boolean; error?: { code?: unknown } } | undefined
    if (!out || out.ok !== false || typeof out.error?.code !== 'string') return
    const code = out.error.code
    if (code === 'record_ticket_mismatch' || !RECORD_TOOL_DENIAL_CODES.has(code)) return
    const a = (args ?? {}) as { ticketId?: unknown; nodeId?: unknown; round?: unknown; onBehalfOf?: { round?: unknown } }
    if (typeof a.ticketId !== 'string' || typeof a.nodeId !== 'string') return
    const actor = resolveSessionId(exec, host)
    const { state } = await service.snapshot()
    const ticket = state.tickets.find((t) => t.id === a.ticketId)
    if (!ticket) return
    const binding = actor.id ? await service.sessionRoundBinding(actor.id).catch(() => undefined) : undefined
    const ref = ticket.nodeSessions?.[a.nodeId]
    const round = binding?.round ?? ref?.round
    const roundRef = (ref && ref.round === round ? ref : undefined)
      ?? ticket.nodeHistory?.find((h) => h.nodeId === a.nodeId && h.round === round)
    const boundSessionId = roundRef?.sessionId ?? (binding?.ticketId === ticket.id ? actor.id : undefined) ?? ref?.sessionId
    const targetRound = typeof a.round === 'number'
      ? a.round
      : typeof a.onBehalfOf?.round === 'number' ? a.onBehalfOf.round : undefined
    await service.recordToolDenial(ticket.id, a.nodeId, {
      code,
      callerPrefix: sessionPrefix(actor.id),
      callerSource: actor.source,
      ...(round !== undefined ? { round } : {}),
      ...(targetRound !== undefined ? { targetRound } : {}),
      boundPrefix: sessionPrefix(boundSessionId),
      hasBound: !!boundSessionId,
      boundPending: !!roundRef?.bindPending || (!boundSessionId && !!ref && !ref.sessionId),
      tool: toolName,
    })
  }

  // #114 P1-1：所有注册的 alflow 工具都在执行前做一次身份对齐（不改变 guard 的同步判定，
  // 也不改变各工具自身的参数 / 输出）。SDK 的 defineTool 返回普通对象，这里包一层 execute 即可。
  const rawRegister = runtime.register.bind(runtime)
  const tools: ToolRuntimeLike = {
    guard: (guard) => runtime.guard(guard),
    register: (definition) => {
      const def = definition as { name?: string; description?: unknown; execute?: unknown } | undefined
      if (!def || typeof def.execute !== 'function') return rawRegister(definition)
      const execute = def.execute as (args: unknown, exec: unknown) => unknown
      const hostOnly = !!def.name && HOST_CONFIRM_ONLY_TOOLS.has(def.name)
      return rawRegister({
        ...def,
        // #142：把「会话调用一律 host_confirmation_required」写进工具描述，模型不必靠试错知道。
        ...(hostOnly && typeof def.description === 'string'
          ? { description: `${def.description}【#142 权限】项目 / 全局配置写操作：会话调用一律返回 host_confirmation_required，只能由用户在 AlFlow 工作台面板确认后经宿主命令执行。` }
          : {}),
        async execute(args: unknown, exec: unknown) {
          try {
            await alignCallerIdentity(exec)
          } catch {
            // 对齐是自愈动作：失败不打断工具本身，后续服务层仍会按真实归属校验（拒绝口径不变）。
          }
          // #163 §4.4 Layer 2（权威）：自动化会话调用 allowlist 之外的工具一律拒绝（先于 host-confirm 短路）。
          // 要包住所有工具（包括 OPEN_TO_ALL 成员）——PTC 形状的调用在 guard 里解析不出会话，
          // 只有 execute 内用 sessionIdOf(exec, host) 才能按 store 状态兜住。
          if (def.name) {
            const caller = sessionIdOf(exec, host)
            try {
              const automation = await automationCallerOf(caller)
              if (automation && !AUTOMATION_ALLOWED_TOOLS.has(def.name)) return automationToolDenied(def.name)
              if (!automation && caller) {
                // 快路径（Map）仍记着自动化：要么是已解绑 / 清空的陈旧 map，要么调用方是已豁免的节点轮次子代理。
                const mappedRoot = automationAncestorOf(host, caller, (id) => automationSessions.has(id))
                if (mappedRoot) {
                  const roundBound = await service.sessionRoundBinding(caller)
                  if (!roundBound) {
                    return json({
                      ok: false,
                      error: {
                        code: 'automation_tool_denied',
                        message: '该项目自动化会话的登记已撤销（解绑或清空 sessionId），不能再调用工具。',
                      },
                    })
                  }
                }
              }
            } catch {
              // 快照异常时对快路径已知的自动化会话（自身或派生物）fail-closed；既有非自动化路径不受影响。
              if (caller && automationAncestorOf(host, caller, (id) => automationSessions.has(id))) {
                return json({
                  ok: false,
                  error: {
                    code: 'automation_tool_denied',
                    message: '工作台状态读取失败，项目自动化会话的调用已拒绝（fail-closed）。',
                  },
                })
              }
            }
          }
          // #142：项目 / 全局配置写工具一律要求宿主用户确认（面板操作），会话调用直接拒绝。
          if (def.name && HOST_CONFIRM_ONLY_TOOLS.has(def.name)) return json(hostConfirmationRequired(def.name))
          const result = await execute(args, exec)
          if (def.name && def.name.startsWith('alflow_record_')) {
            try {
              await reportRecordToolDenial(def.name, args, exec, result)
            } catch {
              // 留证失败不影响拒绝结果。
            }
          }
          return result
        },
      })
    },
  }

  /** #70：本机设备 id / 设备名（同步引擎 identity / deviceName）。未接同步时返回 undefined。 */
  // 开源版没有同步引擎：块外默认恒 undefined（块内由闭源同步引擎赋值）。
  let localDeviceId: () => Promise<string | undefined> = async () => undefined
  let deviceNameOf: (deviceId: string | undefined) => Promise<string | undefined> = async () => undefined

  /**
   * #55 审查 r1 P1：claim 继承的跨设备守门——本机设备 id。
   * 同步引擎未配置（纯本地模式）时没有别的设备，返回 undefined 即可；配置了就必须拿到本机 id，
   * 否则一张 executionDeviceId 属于别的设备的票会被本机 claim 静默抢走。
   * 读取失败时返回一个不可能匹配的哨兵：宁可这次不继承（等执行设备的 worker / 下次 claim），也不误抢。
   */
  const claimLocalDeviceId = async (): Promise<string | undefined> => {
    return undefined
  }

  /**
   * #142：判断调用方是不是「普通会话」（人用的会话，不是绑定在节点轮次上的子代理、也不是 subagent origin）。
   * 注意：它不是授权——普通会话能否写某张票由 assertTicketOwnerCaller / assertTicketProjectCaller 判定；
   * 项目 / 全局配置写工具在 HOST_CONFIRM_ONLY_TOOLS 里统一要求宿主用户确认，不对会话开放。
   */
  const isRegularSession = async (sessionId: string | undefined): Promise<boolean> => {
    if (!sessionId) return false
    if (isSubagentOrigin(host, undefined, sessionId)) return false
    // 已登记节点放行表的会话（合并 / 发版节点子代理）按节点子代理处理，不当作普通会话。
    if (nodeToolSessions.get(sessionId)?.size) return false
    const binding = await service.sessionRoundBinding(sessionId)
    return !binding
  }

  /** #142：共享的票 owner 校验（sessionId / sessionAliases 认别名）；非 owner → ticket_not_owner。 */
  const assertTicketOwnerCaller = async (
    ticketId: string,
    sessionId: string | undefined,
    options: { allowMergeNodeOfTicket?: boolean } = {},
  ): Promise<{ ticket: Ticket; origin: string }> => service.assertTicketProjectCaller(ticketId, sessionId, options)

  /** #142：票级参与者——该票 owner，或绑定在该票未取代节点轮次上的子会话。 */
  const assertTicketParticipant = async (ticketId: string, sessionId: string | undefined): Promise<void> => {
    if (!sessionId) {
      await assertTicketOwnerCaller(ticketId, sessionId)
      return
    }
    const binding = await service.sessionRoundBinding(sessionId)
    if (binding && binding.ticketId === ticketId && !binding.superseded) return
    await assertTicketOwnerCaller(ticketId, sessionId)
  }

  /**
   * #54 R4：调用方绑定在任一节点轮次上（子代理）且不是 main → 合并由宿主执行。
   * 安全审查 SR-1：解析不出身份、或身份不能证明是 main（含非 main 的 PTC 发起方）时一律拒绝（fail-closed），
   * 不再按 main 放行——合并是不可逆操作，不能靠 guard 的 PTC 分支兜底。
   * 命中时工具返回结构化错误，不进账本、不碰 git、不写活动。
   */
  const isMergeReservedForHost = async (sessionId: string | undefined, toolName?: string): Promise<boolean> => {
    if (!sessionId) return true
    // #142 之后没有项目级 main：普通会话（人开的会话、票 owner 候选）才可手工合并；
    // 绑定在节点轮次上的子代理 / 合并节点子代理 / 解析不出身份 → 宿主执行（fail-closed）。
    if (await isRegularSession(sessionId)) return false
    // #106：发版流程（release-flow）的发版节点子代理可用 alflow_record_merge 记本版 main commit；
    // 合并节点 / 普通节点的子代理仍由宿主执行合并（返回 merge_reserved_by_host）。
    if (toolName === 'alflow_record_merge') {
      const binding = await service.sessionRoundBinding(sessionId)
      if (binding && !binding.superseded) {
        const { state } = await service.snapshot()
        const ticket = state.tickets.find((item) => item.id === binding.ticketId)
        if (isReleaseNode(ticket, binding.nodeId, state.workflows)) return false
      }
    }
    return true
  }

  tools.guard((execution) => {
    // 按集合（不是前缀）判定：ALFLOW_TOOLS 之外的 alflow_* 是 bot adapter 的工具，
    // 不在 AlFlow 守卫的权限边界内（它们由适配层只注入 bot agent）。
    if (!ALFLOW_TOOL_SET.has(execution.name)) return undefined
    const identity = resolveSessionId(execution, host)
    const sessionId = identity.id
    // #163 §4.4 Layer 1：自动化会话必须在任何 OPEN_TO_ALL 旁路之前判定（含根会话派生的未登记子代理）。
    // 只约束 alflow_* 工具——读文件 / 终端等普通工具不在本 guard 的权限边界内。
    if (sessionId) {
      const directAutomation = automationSessions.has(sessionId)
      const inheritedAutomation =
        !directAutomation && !!automationAncestorOf(host, sessionId, (id) => automationSessions.has(id))
      if (directAutomation || inheritedAutomation) {
        if (!AUTOMATION_ALLOWED_TOOLS.has(execution.name)) {
          // 继承边界的已登记节点轮次子代理：节点工具留给 execute 层按 store 复核（豁免自动化边界）；
          // 未登记子代理调这些名字时 execute 层会拒绝（automation_tool_denied）。
          if (!(inheritedAutomation && NODE_ROUND_TOOLS.has(execution.name))) {
            return deny(
              `项目自动化会话无权调用 ${execution.name}（automation_tool_denied）：只能在绑定项目内建票、追评、开会话、留言和使用只读工具。`,
            )
          }
          return undefined
        }
        return undefined
      }
    }
    // 新会话澄清阶段：即使工具对任意会话开放（建票类在 OPEN_TO_ALL），也先挡住写入口。
    if (sessionId && options.intakeSessions?.has(sessionId) && INTAKE_BLOCKED_TOOLS.has(execution.name)) {
      return deny('这是新会话的需求澄清阶段：先把目标、范围、约束和验收标准问清楚并等用户确认，再创建任务、派发或推进流程。')
    }
    // 节点子会话优先于 OPEN_TO_ALL：只放行该会话绑定节点集合内的工具（合并节点三件套 / 发版节点四件套 / 普通节点集），
    // 节点子代理不得借 OPEN_TO_ALL 获得建票 / 建子任务 / 准备 worktree / 建项目能力。
    if (sessionId && nodeToolSessions.has(sessionId)) {
      if (nodeToolSessions.get(sessionId)?.has(execution.name)) return undefined
      return deny(`${execution.name} 不能由节点子代理调用：节点子代理只能使用绑定节点放行的工具。`)
    }
    if (sessionId && identity.ids.some((id) => mainSessions.isNodeSession?.(id))) {
      return deny(`${execution.name} 不能由节点子代理调用：节点子代理只能使用绑定节点放行的工具。`)
    }
    if (!sessionId) {
      // 匿名调用只放行真正的读 / 建票类（OPEN_TO_ALL）；写工具一律要求会话身份。
      if (OPEN_TO_ALL.has(execution.name)) return undefined
      return deny(`${execution.name} 需要会话身份：只能由票 owner 会话或绑定在该任务节点上的子代理调用。`)
    }
    if (isSubagentOrigin(host, execution, sessionId)) {
      // 未登记节点放行表的子代理：只允许读 / 本票活动类 OPEN_TO_ALL 工具，且不得建票 / 建子任务 / 建项目。
      if (SUBAGENT_FORBIDDEN_TOOLS.has(execution.name)) {
        return deny(`${execution.name} 不能由节点子代理调用：建票 / 建子任务 / 准备 worktree 由普通会话（建票即 owner）发起。`)
      }
      if (OPEN_TO_ALL.has(execution.name)) return undefined
      return deny(`${execution.name} 不能由节点子代理调用：节点子代理只能使用绑定节点放行的工具。`)
    }
    // 普通会话：读类（OPEN_TO_ALL）直接放行；其余工具由 handler 逐个校验票 owner 或返回 host_confirmation_required。
    return undefined
  })

  tools.register(
    defineTool({
      name: 'alflow_list_projects',
      description:
        '列出所有项目。current=true 的是本会话是 owner 的项目（本会话拥有该项目某张未归档票，认 sessionAliases）；' +
        '用户说「当前项目」「这个项目」时直接用它，不必再问。任何 AlFlow 操作前先调用它拿 projectId；' +
        '返回里有 currentTicket 时，说明本会话拥有这张任务（一票绑定一会话，一个会话可拥有多张票），后续操作都针对它，不要再重复建票。' +
        '每个项目带 workflowIds（已登记流程，默认流程在前）与 defaultWorkflowId。' +
        '`automation` 非空表示本会话是项目自动化会话：只在 automation.projectId 内建票 / 追评 / 开会话 / 通知，没有 currentTicket 是正常的；不要尝试 claim / 改绑。',
      parameters: {},
      output: objectOutput,
      async execute(_args, exec) {
        const { state } = await service.snapshot()
        const identity = resolveSessionId(exec, host)
        const sessionId = identity.id
        // #163 §4.7：自动化会话按「绑定」判 current（不随建票漂移），且永不返回 currentTicket。
        const automation = await automationCallerOf(sessionId)
        const automationProjectId = automation?.projectId
        const automationProject = automationProjectId ? state.projects.find((p) => p.id === automationProjectId) : undefined
        const currentTicket = sessionId && !automationProjectId
          ? state.tickets
              .filter((t) => !t.archived && t.sessionId === sessionId)
              // 一个会话可能同时挂着父任务和它的子任务：currentTicket 优先给顶层任务。
              .sort((a, b) => Number(!!a.parentId) - Number(!!b.parentId) || b.updatedAt - a.updatedAt)[0]
          : undefined
        return json({
          ok: true,
          meta: {
            version: WORKBENCH_VERSION,
            upgradeNote: '兼容更新可调用 alflow_install_workbench_update 在当前 DSH 进程内加载；稳定内核协议不兼容时仍需重启 DSH。',
          },
          projects: state.projects.map((p) => {
            return {
              id: p.id,
              name: p.name,
              workspaceId: p.workspaceId ?? null,
              // #69 D2：与 registeredWorkflowIds 同源（默认流程恒在首位、去重、≤50）。
              workflowIds: registeredWorkflowIds(p).slice(0, 50),
              defaultWorkflowId: p.defaultWorkflowId ?? null,
              // #142：current = 调用方拥有该项目某张未归档票（owner，认 sessionAliases）；自动化会话按其绑定项目判定。
              current: automationProjectId
                ? p.id === automationProjectId
                : !!sessionId &&
                  state.tickets.some((t) =>
                    !t.archived
                    && t.projectId === p.id
                    && (t.sessionId === sessionId || (t.sessionAliases ?? []).includes(sessionId))),
              archived: p.archived,
            }
          }),
          ...(automationProjectId
            ? {
                automation: {
                  projectId: automationProjectId,
                  scheduleIds: (automationProject?.automations ?? [])
                    .filter((a) => a.sessionId === automation?.sessionId)
                    .map((a) => a.scheduleId),
                },
              }
            : {}),
          ...(currentTicket
            ? { currentTicket: { id: currentTicket.id, number: currentTicket.number, title: currentTicket.title, status: currentTicket.status } }
            : {}),
        })
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_create_project',
      description: '新建项目。新工作区默认零模板：defaultWorkflowId 不传时项目不带流程，由会话按用户任务用 alflow-workflow-builder 现场设计并登记默认（不报错、不阻断）。项目建好后任意会话都可以建票，建票即成为该票 owner。',
      parameters: {
        name: { type: 'string', required: true, description: '项目名' },
        description: { type: 'string', description: '项目说明' },
        defaultWorkflowId: { type: 'string', description: '可选：项目默认流程 id（必须在本工作区存在）；不传则项目待初始化，不自动回退全局模板' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const ctx = await callerWorkspaceContext(exec)
          const workspaceId = ctx.workspaceId && !ctx.workspaceId.startsWith('project:') ? ctx.workspaceId : undefined
          const project = await service.createProject({
            name: args.name,
            description: args.description,
            defaultWorkflowId: args.defaultWorkflowId,
            ...(workspaceId ? { workspaceId } : {}),
            ...(ctx.actorSessionId ? { creatorSessionId: ctx.actorSessionId } : {}),
          })
          // #161：新项目默认零模板 → 建项目会话立刻带上建模板 skill（下一轮请求前上下文）。
          try { await options.injectBuilder?.(exec, project.id) } catch { /* 注入失败不阻断建项目 */ }
          return json({ ok: true, project })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_claim_ticket',
      description:
        '（#142 安全审查 R-2）一票绑定一会话：票 owner 由建票自动绑定；无主 / 孤儿票（owner 缺失或失联）的绑定 / 改绑由用户在 AlFlow 工作台面板「改绑给当前会话」显式确认后经宿主命令 ticket.rebind 执行，' +
        '原 owner 会收到通知。会话不能自助认领或改绑（本工具调用一律返回 host_confirmation_required）。' +
        '一个会话可拥有多张票，一张票只有一个 owner。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
      },
      output: objectOutput,
      async execute() {
        // #142 安全审查 R-2：即使调用方绕过 wrapper 的 host-confirmation 短路，也不允许会话自助认领。
        return json(hostConfirmationRequired('alflow_claim_ticket'))
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_open_ticket_session',
      description:
        '为指定票新开一个顶层会话，并把票 owner 绑到新会话（不是 claim，不改绑任何已有用户 / 编排会话、不抢任何会话），同时投递票 owner 种子文案并返回 sessionId。' +
        '【权限】票的 owner（含别名）可调用：默认票已有可恢复 owner 时直接返回它（reused=true），owner 主动 rebind=true 才新开并改绑。' +
        '绑定项目的自动化会话可调用：仅无 owner 的票可新建绑定（自动化建票后绑独立 owner 的主路径）；已有可用 owner 时只复用、绝不改绑（rebind 对自动化不生效）；owner 不可恢复 → open_ticket_session_forbidden。' +
        '非 owner、非自动化的普通会话 → open_ticket_session_forbidden；解析不出会话 → no_session；节点子代理无此工具。' +
        '旧 owner 会话不中断、不回收、不改名；不调用 claim / 接管 / 子代理；新会话 create 永不传 sessionId；种子不含 /alflow-role-main。' +
        '幂等：同票串行化，rebind=false 并发调用最多 create 1 次，其余 reused=true。平台不支持创建顶层会话时返回 session_create_unavailable，不降级为子代理。' +
        '配套：打算建票后立刻开独立会话时，先用 alflow_create_ticket(autoDispatch=false)，再调本工具。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        text: { type: 'string', description: '可选：调用方补充说明（≤8000 字），追加在默认种子文案之后，不替换它' },
        rebind: {
          type: 'boolean',
          description: '缺省 false：票已有可恢复 owner 时直接复用；true = 当前 owner 主动换新会话（自动化调用传了也不改绑已有 owner）',
        },
      },
      output: objectOutput,
      async execute(args, exec) {
        const callerSessionId = sessionIdOf(exec, host, { resolveRoot: true })
        if (!callerSessionId) {
          return json({ ok: false, error: { code: 'no_session', message: '当前调用没有会话上下文，无法为票新开会话。' } })
        }
        const signal = (exec as { signal?: AbortSignal } | undefined)?.signal
        const result = await openTicketSession(
          {
            service,
            ...(host ? { ctx: host } : {}),
            ...(options.archivedSessionIds ? { archivedSessionIds: options.archivedSessionIds } : {}),
          },
          {
            ticketId: args.ticketId,
            ...(args.text !== undefined ? { text: args.text } : {}),
            ...(args.rebind !== undefined ? { rebind: args.rebind } : {}),
            callerSessionId,
            ...(signal ? { signal } : {}),
          },
        )
        return json(result)
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_set_project_evidence_policy',
      description:
        '设置项目的替代证据策略（#55）。accept：QA 以替代证据 pass（functionalTest.commit = 分支 HEAD）时，宿主推进离开 QA 节点 / 进入用户验收 / 用户本人验收都把它视同当前功能测试，并留痕 host:alternative_evidence_accepted；' +
        'ask（默认）：不自动放行，生成一条「等待编排会话处理」的决策（纳入 claim 继承摘要）。节点级 acceptAlternativeEvidence（alflow_edit_workflow update_step）优先于项目级。' +
        '策略改为 accept 后，卡在替代证据上的票会在下个 worker 周期自动放行。' +
        '作用面：该项目所有 requiresPreview 节点，以及「进入用户验收 / 用户本人验收」两处门禁；只认 commit = 分支 HEAD 的替代证据。' +
        '【权限 #161】本工作区任意 AlFlow 会话 / 项目关联会话可直接设置（不再需要面板确认）；跨工作区 / 项目归属不符拒绝（workflow_caller_project_mismatch / workflow_caller_unidentified）；项目活动记 actorSessionId。',
      parameters: {
        projectId: { type: 'string', required: true, description: '项目 id' },
        alternativeEvidence: { type: 'string', required: true, description: 'ask | accept' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const actorSessionId = sessionIdOf(exec, host)
        const policy = args.alternativeEvidence === 'accept' || args.alternativeEvidence === 'ask' ? args.alternativeEvidence : undefined
        if (!policy) return json({ ok: false, error: { code: 'invalid_evidence_policy', message: 'alternativeEvidence 只能是 ask / accept。' } })
        try {
          await service.assertProjectCaller(args.projectId, actorSessionId, 'workflow', registryWorkspaceOf(actorSessionId))
          const result = await service.setProjectEvidencePolicy(args.projectId, policy, { actor: 'main', actorSessionId })
          return json({
            ok: true,
            project: { id: result.project.id, name: result.project.name, evidencePolicy: result.project.evidencePolicy },
            released: result.released,
          })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )


  tools.register(
    defineTool({
      name: 'alflow_list_tickets',
      description:
        '列出任务。可按 projectId、status、parentId、rootOnly 过滤。' +
        '默认返回摘要（id / number / title / status / updatedAt / parentId / assigneeRole / priority），需要描述、节点轮次等完整字段时传 full=true。' +
        '【P2-9 瘦身】full=true 不含 executionRecords / nodeHistory 等大数组；需要时传 include=[\'executionRecords\'|\'rounds\']，' +
        '执行记录默认最多 50 条，可用 recordsLimit / recordsOffset 翻页。' +
        '默认最多 50 条，limit 最大 200，offset 翻页。',
      parameters: {
        projectId: { type: 'string', description: '只看这个项目' },
        status: { type: 'string', description: '只看这个状态（节点 id 或 blocked/done/cancelled）' },
        parentId: { type: 'string', description: '只看这个父任务下面的子任务' },
        rootOnly: { type: 'boolean', description: 'true = 只看没有父任务的顶层任务' },
        full: { type: 'boolean', description: 'true = 返回完整任务（默认 false，只返回摘要）；不含 executionRecords / nodeHistory' },
        include: {
          type: 'array',
          items: { type: 'string' },
          description: "full=true 时额外带上的大数组：'executionRecords'（分页）| 'rounds'（nodeHistory）",
        },
        recordsLimit: { type: 'integer', description: "include 含 executionRecords 时每票最多返回多少条（默认 50，最大 200）" },
        recordsOffset: { type: 'integer', description: '执行记录从末尾第几条开始往前取（默认 0 = 最新）' },
        limit: { type: 'integer', description: '最多返回多少条，默认 50，最大 200' },
        offset: { type: 'integer', description: '跳过前多少条，默认 0' },
      },
      output: objectOutput,
      async execute(args) {
        const { state } = await service.snapshot()
        let tickets = state.tickets.filter((t) => !t.archived)
        if (args.projectId) tickets = tickets.filter((t) => t.projectId === args.projectId)
        if (args.status) tickets = tickets.filter((t) => t.status === args.status)
        if (args.parentId) tickets = tickets.filter((t) => t.parentId === args.parentId)
        if (args.rootOnly) tickets = tickets.filter((t) => !t.parentId)
        tickets = tickets.sort((a, b) => b.updatedAt - a.updatedAt)
        const offset = Math.max(0, Math.floor(args.offset ?? 0))
        const limit = Math.min(200, Math.max(1, Math.floor(args.limit ?? 50)))
        const page = tickets.slice(offset, offset + limit)
        const include = new Set((args.include ?? []).map((value) => String(value)))
        const recordsLimit = Math.min(200, Math.max(1, Math.floor(args.recordsLimit ?? 50)))
        const recordsOffset = Math.max(0, Math.floor(args.recordsOffset ?? 0))
        const items = (args.full ? page.map((t) => slimTicketForTool(t, { include, recordsLimit, recordsOffset })) : page.map(summaryTicket))
          .map((item) => {
            const ticket = page.find((t) => t.id === (item as { id?: string }).id)
            return {
              ...item,
              // #70 E2：票详情 / 列表带「最后由 <设备> 在 <时间> 推进到 <节点>」。
              lastTransition: ticket ? service.describeLastTransition(state, ticket) ?? null : null,
            }
          })
        return json({ ok: true, count: tickets.length, offset, limit, tickets: items })
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_create_ticket',
      description:
        '在项目里创建一个任务，落入口节点。workflowId 不传则用项目默认流程；' +
        '项目多流程：可以传项目登记过的流程（alflow_set_project_workflows 登记），' +
        '模板不存在返回 workflow_not_found，模板存在但项目没登记返回 workflow_not_registered。' +
        '【#161 零模板】项目还没有可用流程时返回 {ok:true, created:false, status:"needs_workflow_design", availableWorkflows, draft, nextAction}（不是错误、不建票）：' +
        '按 nextAction 加载 alflow-workflow-builder，用 alflow_validate_workflow / alflow_import_workflow 现场设计或登记本工作区已有模板并设为默认，' +
        '然后用完全相同的入参重试本工具；成功后正常派发。不要要求用户先去建流程，不要把 needs_workflow_design 当失败。' +
        '【新开任务还是改原任务】用户的反馈如果是「新增一个交付物 / 换一个方向 / 独立的一块工作」，新开任务；' +
        '如果只是对当前交付物的修正、补充、调整（同一个目标），用 alflow_update_ticket 改当前任务的描述，不要新开。' +
        '新建前先用 alflow_list_tickets 按标题 / 关键词搜索；已有任务覆盖同一目标时，优先在原任务上继续（更新描述 / 派发新一轮），不要重复建。' +
        '【拆子任务】一个大任务可以拆成可独立交付 / 可并行 / 需要不同角色的工作块时，用 alflow_create_subtask，不要建一堆平级任务。' +
        '【#112 建票即定路线】必须传 route：uiDesign=是否做界面；devKind=backend（只后端）/ frontend（只前端）/ fullstack（前端 + 后端都做，顺序执行）。路线决定票之后唯一的自动流转路线；缺路线返回 422 route_required，不建票。要改路线用 alflow_set_ticket_route。' +
        '不要因为改动小就自己直接改代码、跳过建任务或跳过子代理，除非用户明确说「不用建任务，你自己改」。' +
        '一个会话对应一个顶层任务：alflow_list_projects 返回了 currentTicket 时不要再建顶层任务，直接推进它；要拆子任务用 alflow_create_subtask。' +
        '【项目自动化会话】也可调用，但仅限绑定项目（别的项目 → automation_project_mismatch）；自动化建票不成为 owner、强制不自动派发，返回 ownerPending:true，' +
        '之后用 alflow_open_ticket_session(ticketId, text=…) 绑定独立 owner 会话。' +
        '用户还没描述需求（只是打招呼、还在等需求）时不要建票：先问清楚要做什么，不要替用户编需求。' +
        '【#158 发版流程】workflow.kind=release 的发版票：version 必填（x.y.z），建票前硬检查目标版本必须严格高于公网 update.json 与 origin/main 的版本' +
        '（数值比较，fail-closed：读不到 / 格式不对 / 不更高都拒绝、不可覆盖），并立即取项目级发版锁；同项目已有在途发版票返回 release_lock_held（holders）。' +
        '锁随票迁 done / cancelled 释放。同步已启用但尚未就绪时拒建（release_lock_unavailable；纯本地未启用同步的用户不受影响）。' +
        '发版票不能通过 alflow_migrate_ticket_workflow 迁入（release_workflow_migration_unsupported）；有在途票时模板不能改 kind。',
      parameters: {
        projectId: { type: 'string', required: true, description: '项目 id' },
        title: { type: 'string', required: true, description: '标题' },
        description: { type: 'string', description: '详细描述' },
        priority: { type: 'string', description: 'urgent | high | medium | low | none' },
        assigneeRole: { type: 'string', description: '负责角色（如 developer）' },
        workflowId: { type: 'string', description: '流程模板 id；必须是项目登记过的流程，不传用项目默认流程' },
        labels: { type: 'array', items: { type: 'string' }, description: '标签' },
        route: {
          type: 'object',
          additionalProperties: false,
          description: '【必填】建票路线 { uiDesign: boolean, devKind: backend | frontend | fullstack }；缺路线返回 422 route_required',
          properties: {
            uiDesign: { type: 'boolean', description: '是否经过 ui-design（要做界面就 true）' },
            devKind: { type: 'string', description: 'backend | frontend | fullstack（fullstack 顺序执行：前端 → 后端）' },
          },
        },
        autoDispatch: { type: 'boolean', description: 'P1-8：false = 建票后不自动派发（main 明确将立即流转时用）；显式 alflow_dispatch 后恢复。缺省 true；#112：仍会登记 held，10 分钟内未显式派发则宿主自动放行' },
        version: { type: 'string', description: '#158 发版流程必填：目标版本 x.y.z（可选 v 前缀，3 段数字，不接受预发布后缀）。非发版流程传了会报 release_version_unexpected' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const priority = (['urgent', 'high', 'medium', 'low', 'none'] as const).includes(args.priority as Priority)
          ? (args.priority as Priority)
          : undefined
        const versionArg = typeof args.version === 'string' ? args.version.trim() : undefined
        let plannedTicketId: string | undefined
        let serverLockHeld = false
        let lockProjectId: string | undefined
        try {
          const rawCaller = sessionIdOf(exec, host)
          // #163 §4.5：自动化会话只能在绑定项目建票；owner 留空、强制不自动派发、actor = 自动化标签。
          const automation = await automationCallerOf(rawCaller)
          const creatorSessionId = automation ? automation.sessionId : sessionIdOf(exec, host, { resolveRoot: true })
          if (automation) {
            if (automation.projectId !== args.projectId) return automationProjectMismatch(automation.projectName)
          } else {
            // #142：建票类对任意已识别会话开放（可跨项目 / 可持有多张票）；建票即绑定调用方为 owner。
            // 保留 resolveRoot：PTC 嵌套子调用仍归属父会话（既有语义）。
            service.assertCallerIdentified(creatorSessionId, 'ticket')
          }
          // #158 审查 M2：路线 / 流程存在与登记是与 createTicket 同码同文案的入门校验，必须先于发版的外部
          // 版本硬检查（公网 10s + git fetch 最长 60s）与项目级取锁执行：否则缺 route / 流程未登记的调用会先取到
          // 服务端锁再靠 catch 补偿 DELETE，且错误优先级从 route_required / workflow_not_found / workflow_not_registered
          // 被改成 release_version_* / release_check_unavailable。
          if (args.route === undefined) {
            return json({ ok: false, error: { code: 'route_required', message: ROUTE_REQUIRED_MESSAGE } })
          }
          if (!parseRouteInput(args.route)) {
            return json({ ok: false, error: { code: 'invalid_route', message: INVALID_ROUTE_MESSAGE } })
          }
          const { state } = await service.snapshot()
          const project = state.projects.find((p) => p.id === args.projectId)
          if (!project) {
            return json({ ok: false, error: { code: 'project_not_found', message: '项目不存在。' } })
          }
          const requestedWorkflowId = args.workflowId?.trim() || undefined
          if (requestedWorkflowId && !state.workflows.some((w) => w.templateId === requestedWorkflowId)) {
            return json({ ok: false, error: { code: 'workflow_not_found', message: `流程模板不存在：${requestedWorkflowId}` } })
          }
          if (requestedWorkflowId && !isWorkflowRegistered(project, requestedWorkflowId)) {
            return json({
              ok: false,
              error: {
                code: 'workflow_not_registered',
                message: `项目没有登记流程「${requestedWorkflowId}」（已登记：${registeredWorkflowIds(project).join('、') || '无'}）；先登记再建票。`,
              },
            })
          }
          // #161：项目在本工作区内没有可用流程 → 非错误结构化引导（不建半成品票）；会话按 nextAction 用 builder
          // 现场设计 / 复用模板并登记默认后，以完全相同的入参重试。自动化会话走绑定项目授权，不参与工作区归属校验。
          const guidance = await service.createTicketGuidance({
            projectId: args.projectId,
            title: args.title,
            description: args.description,
            priority,
            assigneeRole: args.assigneeRole,
            workflowId: args.workflowId,
            labels: args.labels,
            ...(args.route !== undefined ? { route: args.route as TicketRouteInput } : {}),
            ...(args.autoDispatch === false ? { autoDispatch: false } : {}),
            ...(!automation && creatorSessionId ? { actorSessionId: creatorSessionId } : {}),
          })
          if (guidance) {
            try { await options.injectBuilder?.(exec, args.projectId) } catch { /* 注入失败不阻断返回指引 */ }
            return json(guidance)
          }
          let releaseVersion: string | undefined
          // #161：只在项目作用域内解析已登记流程；不再回退到全局数组第一个模板（跨工作区模板不可用）。
          const scope = projectScope(project)
          const scopedTemplates = state.workflows.filter((w) => workflowInScope(w, scope))
          const registered = registeredWorkflowIds(project).filter((id) => scopedTemplates.some((w) => w.templateId === id))
          const wanted = requestedWorkflowId
            ?? (project.defaultWorkflowId && registered.includes(project.defaultWorkflowId) ? project.defaultWorkflowId : undefined)
            ?? registered[0]
          let workflow = wanted ? scopedTemplates.find((w) => w.templateId === wanted) : undefined
          // 兼容历史未迁移的无归属旧模板（仅旧档兼容；迁移后运行时不存在）在项目无默认时仍取第一套。
          if (!workflow && !requestedWorkflowId && !project.defaultWorkflowId) {
            workflow = scopedTemplates.find((w) => !w.workspaceId)
          }
          if (!workflow) {
            return json({ ok: false, error: { code: 'no_workflow', message: '还没有可用的流程模板，请先导入。' } })
          }
          const isRelease = workflow.kind === 'release'
          if (!isRelease && versionArg !== undefined) {
            return json({
              ok: false,
              error: { code: 'release_version_unexpected', message: '只有 kind=release 的发版流程才能传 version；普通流程建票不要带这个参数。' },
            })
          }
          if (isRelease) {
            if (!versionArg) {
              return json({ ok: false, error: { code: 'release_version_required', message: '发版流程建票必须传 version（目标版本，x.y.z）。' } })
            }
            if (!isReleaseVersionFormat(versionArg)) {
              return json({
                ok: false,
                error: { code: 'release_version_invalid', message: `目标版本「${versionArg}」格式不合法，应为 x.y.z（可选 v 前缀，3 段数字，不接受预发布后缀）。` },
              })
            }
            const holders = localReleaseLockHolders(state, project.id)
            if (holders.length) {
              return json({
                ok: false,
                error: {
                  code: 'release_lock_held',
                  message: `先收口 #${holders[0]!.number}（done / cancelled）再建新发版票。`,
                  holders,
                },
              })
            }
            const releaseCheck = project.delivery?.releaseCheck
            const updateFeedUrl = releaseCheck?.updateFeedUrl?.trim() || DEFAULT_WORKBENCH_UPDATE_FEED
            const versionPath = releaseCheck?.versionPath?.trim() || 'package.json'
            const repositories = project.repositories ?? []
            const requestedRepoId = releaseCheck?.repositoryId?.trim()
            let repoPath: string | undefined
            if (requestedRepoId) {
              // #158 审查 M1：显式配置了 repositoryId 只认这个仓库；解析不到（或本地路径未就绪）直接 fail-closed，
              // 不得静默回落到主仓（主仓恰好有同名版本文件会拿错仓库做硬检查）。
              repoPath = repositories.find((repo) => repo.id === requestedRepoId)?.repoPath
              if (!repoPath) {
                return json({
                  ok: false,
                  error: {
                    code: 'release_check_unavailable',
                    source: 'origin',
                    message: `releaseCheck.repositoryId 指定的仓库「${requestedRepoId}」不存在或本地路径未就绪，无法确认 origin/main 版本，不能建发版票。`,
                  },
                })
              }
            } else if (repositories.length) {
              repoPath = repositories[0]?.repoPath
            }
            repoPath = repoPath ?? project.repoPath
            if (!repoPath) {
              return json({
                ok: false,
                error: { code: 'release_check_unavailable', source: 'origin', message: '找不到版本检查所用的仓库路径（project.repoPath / repositories[].repoPath 均缺失）。' },
              })
            }
            const check = await runReleaseVersionCheck({ target: versionArg, updateFeedUrl, repoPath, versionPath })
            if (!check.ok) {
              return json({
                ok: false,
                error: {
                  code: check.code ?? 'release_check_unavailable',
                  message: check.message ?? '发版版本硬检查未通过。',
                  ...(check.source ? { source: check.source } : {}),
                  ...(check.target ? { target: check.target } : {}),
                  ...(check.public ? { public: check.public } : {}),
                  ...(check.originMain ? { originMain: check.originMain } : {}),
                },
              })
            }
            plannedTicketId = randomUUID()
            lockProjectId = project.id
            releaseVersion = versionArg
          }
          const ticket = await service.createTicket({
            ...(plannedTicketId ? { id: plannedTicketId } : {}),
            projectId: args.projectId,
            title: args.title,
            description: args.description,
            priority,
            assigneeRole: args.assigneeRole,
            workflowId: args.workflowId,
            labels: args.labels,
            actor: automation ? automationSessionLabel(automation.sessionId) : 'main',
            ...(creatorSessionId ? { creatorSessionId } : {}),
            ...(args.route !== undefined ? { route: args.route as TicketRouteInput } : {}),
            requireRoute: true,
            ...(automation || args.autoDispatch === false ? { autoDispatch: false } : {}),
            ...(releaseVersion ? { releaseVersion } : {}),
          })
          return json({
            ok: true,
            ticket,
            ...(automation
              ? {
                  ownerPending: true,
                  note: '自动化会话不是票的 owner：请调用 alflow_open_ticket_session(ticketId, text=…) 为它绑定独立 owner 会话，由新会话首轮推进。',
                }
              : {}),
          })
        } catch (error) {
          // 建票失败（或此前任何异常）且已取得服务端锁 → 补偿释放；补偿失败不掩盖原始错误（宽限期 / 终态兜底仍在）。
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_create_subtask',
      description:
        '在父任务下面建一个子任务（同项目、同流程、同一个 main 会话）。' +
        '【什么时候用】一个大任务可以拆成可并行 / 需要不同角色的工作块时用，例如「主任务：宠物养成系统」下面拆' +
        '「答题模块」「宝箱模块」「数值配置」；每个子任务有自己的编号、状态、节点轮次、worktree 和测试环境，各自回写结果。' +
        '【子任务 = 工作拆分，父任务 = 交付单元】子任务到质量验收通过即完成（宿主自动 done，不再单独用户验收 / 合并 / 待发版）；' +
        '全部子任务完成后父任务由宿主自动集成子分支并迁到质量验收（没有则待用户验收）；验收 / 合并 / 发版只在父任务上做——' +
        '不要对子任务调用 alflow_merge / alflow_record_release（会被拒绝 subtask_merge_via_parent / subtask_release_via_parent）。' +
        '【和主任务的关系】共享：项目、流程模板、main 会话（同一个对话）、项目 secrets、测试环境模板、仓库与基线分支、父任务的上下文；' +
        '隔离：任务状态 / 活动、节点轮次与子代理会话、worktree / 分支、测试环境租约。' +
        '【限制】父任务已进入交付阶段（待用户验收 / 合并 / 待发版）后不能再加子任务（parent_in_delivery）；要补先打回。最多两层。' +
        '【拆错了】用 alflow_set_ticket_parent 换父任务或传空解除关系（变回顶层任务），不用删了重建。' +
        '不要用子任务做「同一件事的多次尝试」——那是同一任务的新一轮派发（alflow_dispatch）。' +
        '【#112 路线】子任务不传 route 时继承父任务路线（source 同父票）；显式传 route 则按新路线。',
      parameters: {
        parentTicketId: { type: 'string', required: true, description: '父任务 id' },
        title: { type: 'string', required: true, description: '子任务标题（写成可独立验收的交付物）' },
        description: { type: 'string', description: '详细描述：做什么、验收标准、和父任务其它子任务的边界' },
        assigneeRole: { type: 'string', description: '负责角色（如 developer）' },
        priority: { type: 'string', description: 'urgent | high | medium | low | none' },
        route: {
          type: 'object',
          additionalProperties: false,
          description: '可选：子任务路线 { uiDesign, devKind }；不传继承父任务路线',
          properties: {
            uiDesign: { type: 'boolean', description: '是否经过 ui-design' },
            devKind: { type: 'string', description: 'backend | frontend | fullstack' },
          },
        },
        autoDispatch: { type: 'boolean', description: 'P1-8：false = 建票后不自动派发（main 明确将立即流转时用）；显式 alflow_dispatch 后恢复。缺省 true；#112：仍会登记 held，10 分钟到期自动放行' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const priority = (['urgent', 'high', 'medium', 'low', 'none'] as const).includes(args.priority as Priority)
          ? (args.priority as Priority)
          : undefined
        try {
          const actorSessionId = sessionIdOf(exec, host, { resolveRoot: true })
          // #142：建子任务会改变父票的子任务集合与进度，必须是父票 owner（子任务建完绑定调用方为 owner）。
          service.assertCallerIdentified(actorSessionId, 'ticket')
          const parent = await service.assertTicketProjectCaller(String(args.parentTicketId ?? ''), actorSessionId)
            .then((r) => r.ticket)
            .catch((error: unknown) => {
              if ((error as { code?: string })?.code === 'ticket_not_found') return undefined
              throw error
            })
          if (!parent) return json({ ok: false, error: { code: 'parent_not_found', message: '父任务不存在。' } })
          const ticket = await service.createTicket({
            projectId: parent.projectId,
            parentId: parent.id,
            // #142：建票即绑定——子任务 owner 是创建它的会话（宿主 / 面板无会话时继承父票 owner）。
            ...(actorSessionId ? { creatorSessionId: actorSessionId } : {}),
            title: args.title,
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(priority ? { priority } : {}),
            ...(args.assigneeRole ? { assigneeRole: args.assigneeRole } : {}),
            actor: 'main',
            ...(args.route !== undefined ? { route: args.route as TicketRouteInput } : {}),
            ...(args.autoDispatch === false ? { autoDispatch: false } : {}),
          })
          return json({ ok: true, ticket, parent: { id: parent.id, number: parent.number, title: parent.title } })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_set_ticket_route',
      description:
        '【#112 R0】显式修改任务路线（route）。路线决定之后自动流转的唯一去向；不是自动推荐——由 main 按需求判断后显式调用。' +
        'route={uiDesign, devKind}：uiDesign=是否经过 ui-design；devKind=backend（只后端）/ frontend（只前端）/ fullstack（前端 + 后端都做，顺序执行）。' +
        '改完重新收敛票快照上的路线边（可逆），写活动（前 / 后 / 理由）；当前节点不在新路线序列里 → 生成 decision 交 main 决定去向，不自动流转。' +
        '只对未归档、未终态的任务生效。' +
        '【权限】只有目标票所属项目的 main 会话，或绑定了该项目某张任务的编排会话可以调用；' +
        '解析不出调用会话 → ticket_caller_unidentified，跨项目 → ticket_caller_project_mismatch，归档项目 / 归档票 / 终态票拒绝且零副作用。' +
        '节点子代理没有该工具；活动记调用方来源。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        route: {
          type: 'object',
          additionalProperties: false,
          description: '新路线 { uiDesign: boolean, devKind: backend | frontend | fullstack }（必填）',
          properties: {
            uiDesign: { type: 'boolean', description: '是否经过 ui-design' },
            devKind: { type: 'string', description: 'backend | frontend | fullstack' },
          },
        },
        reason: { type: 'string', description: '改路线的理由（写进活动，可审计）' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          // 安全审查 r1 B-1：先确认有调用方身份，再按目标票所属项目校验归属；
          // service.setTicketRoute 在 store.update 内任何写入前还会用 callerOriginInState 二次判定。
          const actorSessionId = sessionIdOf(exec, host)
          service.assertCallerIdentified(actorSessionId, 'ticket')
          const { state } = await service.snapshot()
          const target = state.tickets.find((t) => t.id === args.ticketId)
          if (!target) {
            return json({ ok: false, error: { code: 'ticket_not_found', message: '任务不存在。' } })
          }
          await service.assertTicketProjectCaller(args.ticketId, actorSessionId)
          const ticket = await service.setTicketRoute(args.ticketId, args.route as TicketRouteInput, args.reason, actorSessionId)
          return json({ ok: true, ticket })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_set_ticket_parent',
      description:
        '改 / 解除父子关系（main 专属）。parentId 传空字符串 = 解除，任务变回顶层任务；传新父任务 id = 换父任务。' +
        '用于拆错了、归属调整、子任务后来独立成一个任务；不换 main 会话，只改归属。' +
        '设新父任务时校验同建子任务：父任务存在、未归档、同项目、父链无环（不能形成 A → B → A）、父任务未进入交付阶段（parent_in_delivery）；不满足直接报错。' +
        '解除父子关系时，如果这张子任务继承的是发版流程（解除后会成为没有 releaseVersion 的在途发版票），会返回 release_workflow_detach_blocked；' +
        '先用 alflow_migrate_ticket_workflow 把它迁到普通流程，再解除。' +
        '发版票本身必须保持顶层，不能挂到其它任务下（release_ticket_reparent_blocked）。' +
        '#70 M3-B：发版票（带 release.plan / release-flow / 带发布审批门禁的 release 模板）不能挂成子任务（422 release_ticket_parent_forbidden），' +
        '挂到普通票下不会解除审批与产物指纹约束；解除父子关系不受限。' +
        '换父 / 解除会立即重新计算新旧父任务的进度摘要与自动推进（例如把旧父任务最后一个未完成子任务换走 → 旧父任务自动进入质量验收）。' +
        '父子关系变更会写一条活动，方便追溯。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '要改归属的任务 id' },
        parentId: { type: 'string', description: '新父任务 id；传空字符串 = 解除父子关系' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const actorSessionId = sessionIdOf(exec, host)
          await assertTicketOwnerCaller(args.ticketId, actorSessionId)
          // #142：换父任务同样要求新父票 owner 同意（其它会话对票只读）。
          if (args.parentId) await assertTicketOwnerCaller(String(args.parentId), actorSessionId)
          const ticket = await service.setTicketParent(args.ticketId, args.parentId || null, 'main')
          return json({ ok: true, ticket })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_record_deploy',
      description:
        '记录一次上线。main 直接上线（hotfix / 收编 / 本地包交付）或 release-flow 的 production-deploy / release-rollback 节点子代理可以调用（stocking / release-plan 不能写上线记录）；按调用方记账：main 记 main 直接执行，节点子代理记该轮子会话。' +
        '写一条 deploy 活动和 ticket.deployedAt，详情「执行记录」显示「上线记录（…）」。' +
        '【上线纪律】只有确认部署成功并完成健康检查后才调用；rev 必填，必须是实际部署的 commit（不是当前 HEAD），' +
        '格式为 7–40 位十六进制 SHA（非法 → 422 rev_invalid，校验先于任何写：不写票 / 活动 / 发版记录），会校验它在发布分支祖先链上且包含任务分支。' +
        'main 如已根据用户要求和真实部署结果作判断，可填写 overrideReason 覆盖关键部署节点或版本祖先策略；不会伪造部署事实；节点子代理不能使用 overrideReason。' +
        'summary 必须写清版本 / commit / 环境 / 验证结果。' +
        '#70 C（v3.2）：发版票（release.plan / 发版身份）必须先有与当前 release.plan 匹配的 approved release.approval，' +
        '否则 403 release_approval_required（普通 overrideReason 不能绕过此闸门）；失败时不写 deployed* / 不写 deploy 活动 / 不追加发版记录 / 不自动推进。' +
        '#70 v3.7（M9）：曾处在带 release 审批门禁快照里的票（releaseGateSeen），即使之后迁到无门禁流程 / 模板改版把门禁从快照拆掉，' +
        '部署事实写入仍要求匹配当前 release.plan 的 approved release.approval，否则同样 403 release_approval_required' +
        '（当前快照仍含门禁的默认模板发版前节点 hotfix 口径不受影响）。' +
        '#70 D：发版票的 rev 必须等于发布准备登记的 release.plan.commit，否则 422 deploy_commit_mismatch' +
        '（可填 overrideReason 显式登记差异）；发版票必须带 artifactSha256（64 hex），落 ticket.deployedArtifactSha256 并写入 deploy 活动，' +
        'docs/releases/<version>.md 存在时自动追加「实际部署」行（不创建文件）。' +
        '部署失败不要调用，改用 alflow_record_result(status: failed|blocked) 并说明影响范围。' +
        '【#72 自动推进】成功后若票在 release-flow 的 production-deploy 节点，会沿用已通过的发布授权自动 move 到 production-smoke，' +
        '并生成 production-smoke 的 tester 派发工作项（autoDispatch=false 也会）——不需要 main 再手动 alflow_move_ticket。' +
        '节点子代理调用时先把当前 production-deploy 轮次结算为 completed（resultSource=node）再自动推进，不会把它留成 superseded。' +
        '#112：main 在 production-deploy 轮次未结算时也会先以 main-attested 代签结算该轮次再自动推进（结算失败只告警，deploy 已落账不回滚）；' +
        '轮次已结算 / 已取代 / 已中断时不结算、无 roundSettled，但照常 #72 自动推进（与基线一致）；' +
        '返回 roundSettled={round, by: node | main-attested} 标明本次结算的轮次与结算方式。' +
        '返回 autoAdvance.dispatch 是派发项回执；若跨设备不拾取（#41 B2），autoAdvance.hint 给出 main 代签路径' +
        '（alflow_record_node_result + onBehalfOf.round + attestation）。非 production-deploy 节点行为不变。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        summary: { type: 'string', required: true, description: '上线说明：部署了什么、到哪个环境、怎么验证的' },
        rev: { type: 'string', required: true, description: '实际部署的 git commit SHA（必填，7–40 位 hex；非法 → 422 rev_invalid，不能默认取当前 HEAD）' },
        artifactMd5: { type: 'string', description: '构建产物 md5（可选，写入上线记录）' },
        artifactSha256: { type: 'string', description: '实际部署产物 SHA-256（#70 D2，落 ticket.deployedArtifactSha256 并写进 deploy 活动 / 发版记录）' },
        environment: { type: 'string', description: '环境，如 production / staging（可选）' },
        overrideReason: { type: 'string', description: '仅 main：代表用户覆盖部署节点 / 版本祖先策略 / deploy_commit_mismatch 时填写，写清用户要求、实际部署证据与影响。' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const actor = resolveSessionId(exec, host)
          const actorSessionId = actor.id
          // #105 H2 × #106：解析不出 → ticket_caller_unidentified；跨项目 → ticket_caller_project_mismatch；
          // 同项目未绑定会话保留 #106 既有 record_actor_unbound（gate 判定），同项目节点子会话交给 #106 发版节点细判。
          if (!actorSessionId || await service.ticketCallerAssociation(args.ticketId, actorSessionId) === 'other-project') {
            await service.assertTicketProjectCaller(args.ticketId, actorSessionId, { allowProjectNode: true })
          }
          const callerIsRegular = await isRegularSession(actorSessionId)
          let asNode = false
          // #142：普通会话写上线记录必须是这张票的 owner。
          if (callerIsRegular) await service.assertTicketProjectCaller(args.ticketId, actorSessionId)
          if (!callerIsRegular) {
            // #112 第 6 项：sessionRoundBinding 只在非普通会话分支查询（普通会话路径不额外查询）。
            const binding = actorSessionId ? await service.sessionRoundBinding(actorSessionId) : undefined
            if (binding?.superseded) await service.assertSessionNotSuperseded(actorSessionId)
            const { state } = await service.snapshot()
            const target = state.tickets.find((item) => item.id === args.ticketId)
            // #106：绑定在发版节点的子会话按 node 记账；未绑定会话仍 record_actor_unbound，跨票仍是 record_ticket_mismatch。
            // QA r1 P2-1：只有 release-flow 的 production-deploy / release-rollback 节点子会话能写上线记录，
            // 备货 / 发布准备节点不能写 deployedAt / deployedRev（防止审批前进入 #102 发版事实对账候选）。
            // #112 第 3 项：同票但节点不能写（非发版节点 / 票已离开该节点）统一 record_deploy_node_forbidden + host comment 留证；
            // 原「同票非发版节点 → record_ticket_mismatch」的误码一并归位（跨票仍 record_ticket_mismatch，不留证）。
            const sameTicketBound = !!binding && binding.ticketId === args.ticketId
            const onReleaseNode = sameTicketBound && !!target && isReleaseNode(target, binding!.nodeId, state.workflows)
            asNode = onReleaseNode && isReleaseDeployNode(target, binding!.nodeId, state.workflows) && target?.status === binding!.nodeId
            if (!asNode) {
              if (sameTicketBound && target && binding) {
                const deployNode = isReleaseDeployNode(target, binding.nodeId, state.workflows)
                let message: string
                let detail: string
                if (onReleaseNode && deployNode) {
                  message = `节点子代理只能在 release-flow 的 production-deploy / release-rollback 节点写上线记录；当前绑定节点「${binding.nodeId}」已不是票的当前节点（票当前在「${target.status}」），不能写 deployedAt / deployedRev。`
                  detail = `绑定节点「${binding.nodeId}」第 ${binding.round} 轮已不是当前节点，不能写上线记录；票当前在「${target.status}」。`
                } else if (onReleaseNode) {
                  message = `节点子代理只能在 release-flow 的 production-deploy / release-rollback 节点写上线记录；绑定节点「${binding.nodeId}」不是部署节点（票当前在「${target.status}」），不能写 deployedAt / deployedRev。备货 / 发布准备请用 alflow_record_merge / alflow_record_node_result。`
                  detail = `绑定节点「${binding.nodeId}」第 ${binding.round} 轮不是部署节点，不能写上线记录；票当前在「${target.status}」。`
                } else {
                  message = `当前会话绑定在本任务节点「${binding.nodeId}」，该节点不能写上线记录；只有 release-flow 的 production-deploy / release-rollback 节点子代理可以写 deployedAt / deployedRev`
                  detail = `当前会话绑定在本任务节点「${binding.nodeId}」第 ${binding.round} 轮，该节点不能写上线记录；只有 release-flow 的 production-deploy / release-rollback 节点子代理可以写 deployedAt / deployedRev。`
                }
                await recordDeployNodeForbiddenDenial({
                  service,
                  ticket: target,
                  binding,
                  actorSessionId,
                  actorSource: actor.source,
                  detail,
                })
                return json({ ok: false, error: { code: 'record_deploy_node_forbidden', message } })
              }
              return json(await denyRecordCaller({
                service,
                binding,
                actorSessionId,
                actorSource: actor.source,
                target,
                nodeId: binding?.nodeId ?? target?.status ?? 'production-deploy',
              }))
            }
          }
          const outcome = await service.recordDeployWithOutcome(args.ticketId, args.summary, asNode ? 'node' : 'main', {
            rev: args.rev,
            ...(args.artifactMd5 ? { artifactMd5: args.artifactMd5 } : {}),
            ...(args.artifactSha256 ? { artifactSha256: args.artifactSha256 } : {}),
            ...(args.environment ? { environment: args.environment } : {}),
            ...(args.overrideReason ? { mainOverrideReason: args.overrideReason } : {}),
            ...(actorSessionId ? { actorSessionId } : {}),
          })
          const advance = outcome.autoAdvance
          let warning = advance?.warning
          if (advance?.moved) {
          }
          return json({
            ok: true,
            ...outcome,
            ...(advance?.moved
              ? { autoAdvanced: true, note: '已自动推进 production-deploy → production-smoke 并排队派发 tester（宿主 worker 下个周期拾取）；不需要再手动 alflow_move_ticket。' }
              : {}),
            ...(warning ? { warning } : {}),
          })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_deploy_check',
      description:
        '部署前置检查（只读）：rev 是否等于当前 HEAD、工作区是否干净、rev 是否在发布分支祖先链上。' +
        'recordDeploy 会强制走同一检查；先调用它可以把问题看清楚，不要直接 record。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        rev: { type: 'string', description: '要检查的 git commit SHA；不传则取当前 HEAD' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          await service.assertTicketProjectCaller(args.ticketId, sessionIdOf(exec, host))
          const r = await service.deployCheck(args.ticketId, args.rev ? { rev: args.rev } : {})
          return json({ ...r })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_update_ticket',
      description:
        '修改任务的标题 / 描述 / 优先级 / 标签。新会话里把用户提出的需求写成任务标题和描述时用它（建票时标题可以先用一句占位）。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        title: { type: 'string', description: '新标题' },
        description: { type: 'string', description: '新描述' },
        priority: { type: 'string', description: 'urgent | high | medium | low | none' },
        labels: { type: 'array', items: { type: 'string' }, description: '标签（整体替换）' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const priority = (['urgent', 'high', 'medium', 'low', 'none'] as const).includes(args.priority as Priority)
          ? (args.priority as Priority)
          : undefined
        try {
          await service.assertTicketProjectCaller(args.ticketId, sessionIdOf(exec, host))
          const ticket = await service.updateTicket(args.ticketId, {
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(priority ? { priority } : {}),
            ...(args.labels !== undefined ? { labels: args.labels } : {}),
          })
          return json({ ok: true, ticket })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_update_task_context',
      description:
        '维护任务级上下文（内部数据，不向用户展示）。用户在 main 对话里给出反馈、纠正、决策或新目标时，' +
        '用它写入 brief / decision / feedback / openQuestion；工作台里的回复不需要重复写。' +
        'brief 的 goal / definitionOfDone / rawRequest / constraints 变化会让 revision +1；' +
        '派发时会用 revision 提示子代理“目标可能变了”，但复用还是新开由 main 决定。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        brief: {
          type: 'object',
          additionalProperties: false,
          description: '任务级 brief；只传要改的字段',
          properties: {
            rawRequest: { type: 'string', description: '用户原话（尽量不转写）' },
            goal: { type: 'string', description: '用户真正要的交付物' },
            constraints: { type: 'array', items: { type: 'string' }, description: '约束 / 不能做的事' },
            definitionOfDone: { type: 'string', description: '什么算完成' },
          },
        },
        runtime: {
          type: 'object',
          additionalProperties: false,
          description:
            '设备 / 安装 / 更新类任务的运行时快照；优先用 alflow_probe_runtime 采集，替换旧快照，不 bump brief revision。',
          properties: {
            capturedAt: { type: 'number', description: '采集时间（ms）' },
            deviceId: { type: 'string', description: '设备 id' },
            deviceName: { type: 'string', description: '设备名' },
            profileMode: { type: 'string', description: 'generation | legacy | unknown' },
            installedVersion: { type: 'string', description: '磁盘上已安装版本' },
            runningVersion: { type: 'string', description: '当前进程实际加载版本' },
            profilePinOk: { type: 'boolean', description: 'profile 依赖钉是否与安装版本一致' },
            profilePinError: { type: 'string', description: 'profile 依赖钉错误' },
            lastError: { type: 'string', description: '最近一次更新 / 安装错误' },
            reachable: { type: 'boolean', description: '目标设备是否可达' },
            source: { type: 'string', description: 'probe | main | agent' },
          },
        },
        decision: {
          type: 'object',
          additionalProperties: false,
          description: '记录一个决策及理由，含已否决方案',
          properties: {
            decision: { type: 'string' },
            rationale: { type: 'string' },
            rejectedAlternatives: { type: 'array', items: { type: 'string' } },
          },
        },
        feedback: {
          type: 'object',
          additionalProperties: false,
          description: '用户反馈（main 聊天里的回复由 main 判断后写入）',
          properties: {
            text: { type: 'string' },
            nodeId: { type: 'string' },
          },
        },
        openQuestion: {
          type: 'object',
          additionalProperties: false,
          description: '需要用户回答的问题',
          properties: {
            question: { type: 'string' },
            nodeId: { type: 'string' },
            blocking: { type: 'boolean' },
            keyDecision: { type: 'boolean', description: '#155：是否属于四类关键决策（按内容判断）。key_only 档非关键 openQuestion 由 AI 自决，不追加 blocking openQuestion。' },
            keyCategory: { type: 'string', description: '#155：关键决策类别 K1–K4。' },
            decision: { type: 'string', description: '#155：被档位拦下时 AI 自己选了什么（写进 AI 自主决策审计）。' },
            rationale: { type: 'string', description: '#155：被档位拦下时自决的理由 / 证据。' },
          },
        },
        resolveQuestion: {
          type: 'object',
          additionalProperties: false,
          description: '用户回答后关闭问题',
          properties: {
            id: { type: 'string' },
            answer: { type: 'string' },
          },
        },
        evidence: {
          type: 'object',
          additionalProperties: false,
          description:
            '追加一条任务级证据（claim → 来源 → verified/refuted/unverified）；设备 / 发版类任务关票前至少要有 verified 证据。',
          properties: {
            claim: { type: 'string', description: '要证明的结论，例如「实际加载版本 = 1.36.63」' },
            status: { type: 'string', description: 'verified | refuted | unverified' },
            source: { type: 'string', description: '来源：log / command / file / runtime / user' },
            detail: { type: 'string', description: '证据摘要 / 命令输出 / 文件路径' },
          },
        },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const sessionId = sessionIdOf(exec, host, { resolveRoot: true })
          // #142：只有票 owner 可以维护任务级上下文（节点子代理由 guard 限制，不可调用本工具）。
          await service.assertTicketProjectCaller(args.ticketId, sessionId)
          const runtime = args.runtime
            ? normalizeRuntimeSnapshot(args.runtime as Record<string, unknown>)
            : undefined
          const brief = args.brief || runtime
            ? { ...(args.brief ?? {}), ...(runtime ? { runtime } : {}) }
            : undefined
          const ticket = await service.updateTaskContext(
            args.ticketId,
            {
              ...(brief ? { brief } : {}),
              ...(args.evidence?.claim
                ? {
                    evidence: {
                      claim: args.evidence.claim,
                      status:
                        args.evidence.status === 'verified' || args.evidence.status === 'refuted'
                          ? args.evidence.status
                          : 'unverified',
                      source: args.evidence.source ?? 'unknown',
                      detail: args.evidence.detail,
                    },
                  }
                : {}),
              ...(args.decision?.decision
                ? {
                    decision: {
                      decision: args.decision.decision,
                      rationale: args.decision.rationale,
                      rejectedAlternatives: args.decision.rejectedAlternatives,
                    },
                  }
                : {}),
              ...(args.feedback?.text ? { feedback: { text: args.feedback.text, nodeId: args.feedback.nodeId } } : {}),
              ...(args.openQuestion?.question
                ? {
                    openQuestion: {
                      question: args.openQuestion.question, nodeId: args.openQuestion.nodeId, blocking: args.openQuestion.blocking,
                      ...(typeof args.openQuestion.keyDecision === 'boolean' ? { keyDecision: args.openQuestion.keyDecision } : {}),
                      ...(typeof args.openQuestion.keyCategory === 'string' && args.openQuestion.keyCategory ? { keyCategory: args.openQuestion.keyCategory } : {}),
                      ...(typeof args.openQuestion.decision === 'string' ? { decision: args.openQuestion.decision } : {}),
                      ...(typeof args.openQuestion.rationale === 'string' ? { rationale: args.openQuestion.rationale } : {}),
                    },
                  }
                : {}),
              ...(args.resolveQuestion?.id
                ? { resolveQuestion: { id: args.resolveQuestion.id, answer: args.resolveQuestion.answer ?? '' } }
                : {}),
            },
            typeof sessionId === 'string' && sessionId ? 'main' : 'user',
          )
          return json({ ok: true, ticket })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_move_ticket',
      description:
        '把任务迁到任意存在的节点或系统态（blocked/done/cancelled）。默认走流程出边；' +
        'main 是用户在工作台中的唯一代理人：当用户验收 / 发布审批、流程边、gate、关键节点、未结算轮次、验收预览等策略会挡住时，' +
        '只要根据用户诉求与证据能作出判断，就传 overrideReason 直接执行，不要让用户回界面手工点击。' +
        '【M21】合并、预发布、上线也是流程节点，必须先派发对应节点子代理；确实不需要走完（本地交付 / 收编 / hotfix）时，' +
        '迁 done 要传 skipRemaining=true + skipReason，否则返回 remaining_steps。' +
        '从 gate 节点（如 code-review）迁出必须带 verdict，host 会校验方向：fail 只能走打回边（kind=reject，如「前端驳回 / 后端驳回 / 测试不通过打回」），' +
        'pass 只能走正向边；走反了会返回 fail_requires_reject / pass_on_reject。' +
        '当前节点还有未结算轮次时返回 node_round_open；先 alflow_record_result 回写，确实要中止传 allowOpenRound=true 或 overrideReason。' +
        '【完成方式】迁 done 可以带 completion（modeId + 可选 version / releaseTicketId）：必须是本票流程声明的完成方式，' +
        '没声明完成方式的流程返回 completion_mode_not_declared，方式不在声明里返回 invalid_completion_mode，' +
        '声明 requiresVersion 却没给版本号返回 completion_version_required；非 done 目标带 completion 返回 completion_only_on_done。' +
        '【发布记录】迁 done 还可以带 releaseRecord（version 必填 + 可选 releaseTicketId）：这是票上的通用字段，' +
        '与完成方式解耦，流程没声明完成方式也能写；非 done 目标带 releaseRecord 返回 release_record_only_on_done。' +
        '完成方式声明 requiresVersion 时，版本号可以只写在 releaseRecord 里；版本号含换行 / 控制字符（含 U+0085 / U+2028 / U+2029 / bidi 控制符）→ invalid_version。' +
        '【子任务】子任务只到质量验收通过：通过后由宿主自动收口为 done（skippedSteps 记录跳过的交付节点），不要手工把它迁到用户验收 / 合并 / 待发版' +
        '（返回 subtask_delivery_via_parent；main 带 overrideReason 可应急越过并留痕）。' +
        '父任务在子任务全部完成后由宿主自动迁到质量验收（没有则待用户验收），通常不需要手工推进；父任务迁 done 仍受 children_not_finished 约束。' +
        '#70 C（v3.2）：发版票审批是部署 / 完成的前置事实，不只挂在审批节点出口——' +
        '离开 release-approval 节点，或跨过审批边界向前迁移（no_edge / overrideReason / skipRemaining 直跳 done / 已在审批后节点 / 进入上线部署与正式验证节点）时，' +
        '必须已有与当前 release.plan 匹配的 approved release.approval；没有时 main 须带 overrideReason + 逐字 userQuote（≤500 字，C2），' +
        '由发版票 owner 落票并写 release.approval（缺原话 → user_quote_required，非 owner → ticket_owner_required，缺 plan → release_plan_missing）；' +
        '同一 plan 已批准的重放（C3）不再要求租约 / 原话、不写第二条活动；' +
        '拒绝 / 回退只有目标仍在审批前 / 回滚侧才豁免（M3-A：把边改成 reject 不能从审批前顺向推进到审批后 / 部署 / done，仍按目标语义要审批）；' +
        '部署语义节点含 evidence:\'deploy\'；发版票挂成子任务不解除审批（parentId 不再豁免，set_ticket_parent 也禁止发版票挂子）；' +
        'blocked / cancelled、进入审批节点本身、hostAutoFlow 与无 plan 的普通票不受影响。' +
        '【#158 发版锁】发版票迁到 done / cancelled 时顺带释放项目级发版锁（幂等，失败不影响迁票结果；服务端按票终态自动释放兜底）；普通票终态不触碰发版锁。' +
        'status 冲突返回 version_conflict。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        to: { type: 'string', required: true, description: '目标状态' },
        reason: { type: 'string', description: '迁移原因，写进活动流' },
        verdict: { type: 'string', description: 'gate 判定：pass | fail' },
        expectedVersion: { type: 'integer', description: '调用方看到的任务 version，用于乐观锁' },
        skipRemaining: { type: 'boolean', description: 'M21：确实不需要走完剩余节点（合并 / 预发布 / 上线）时传 true，必须同时写 skipReason' },
        skipReason: { type: 'string', description: '跳过剩余节点的原因（写进活动流和票的 skippedSteps）' },
        completion: {
          type: 'json',
          description: '迁 done 时的完成方式：{ modeId, version?, releaseTicketId? }；必须是本票流程声明的方式',
        },
        releaseRecord: {
          type: 'json',
          description: '迁 done 时的发布记录：{ version, releaseTicketId? }；任何票都能写，与完成方式无关',
        },
        allowOpenRound: {
          type: 'boolean',
          description: '当前节点还有未结算轮次时，显式允许带走并标为已取代（中止 / 跳过 / 人工确认）；正常流转不要传。',
        },
        blockedReport: {
          type: 'json',
          description: '#155：迁到 blocked 时必须带的结构化四要素报告：{ where, tried: [{ attempt, outcome, evidence? }], why, whatYouMustDo, nodeId?, round?, at? }；四块非空、tried 至少一条有结果/证据，缺字段 422 blocked_report_required / blocked_report_incomplete。旧 blocked 数据兼容，但新写 blocked 必填。',
        },
        overrideReason: {
          type: 'string',
          description: '仅 main：代表用户覆盖验收 / 审批 / 流程门禁 / 轮次等策略时必须填写。写清用户诉求、判断依据和影响；后端会拒绝空值、过短理由和非 main 调用，并把理由及绕过的门禁写入审计。',
        },
        userQuote: {
          type: 'string',
          description:
            '#70 C：离开 approvalBy=user 的 release-approval 节点时，票 owner 带 overrideReason 代用户批准必须同时逐字引用用户原话（≤500 字）。' +
            '缺了 → user_quote_required；不是发版票 owner → ticket_owner_required。',
        },
      },
      output: objectOutput,
      async execute(args, exec) {
        const sessionId = sessionIdOf(exec, host)
        const localDevice = await localDeviceId()
        const verdict = args.verdict === 'pass' || args.verdict === 'fail' ? (args.verdict as Verdict) : undefined
        if (args.verdict !== undefined && verdict === undefined) {
          return { ok: false, error: { code: 'invalid_verdict', message: 'verdict 只能是 pass 或 fail。' } }
        }
        const completion = args.completion && typeof args.completion === 'object' && !Array.isArray(args.completion)
          ? (args.completion as { modeId?: unknown; version?: unknown; releaseTicketId?: unknown })
          : undefined
        if (args.completion !== undefined && !completion) {
          return { ok: false, error: { code: 'invalid_completion', message: 'completion 必须是对象：{ modeId, version?, releaseTicketId? }。' } }
        }
        const releaseRecord = args.releaseRecord && typeof args.releaseRecord === 'object' && !Array.isArray(args.releaseRecord)
          ? (args.releaseRecord as { version?: unknown; releaseTicketId?: unknown })
          : undefined
        if (args.releaseRecord !== undefined && !releaseRecord) {
          return { ok: false, error: { code: 'invalid_release_record', message: 'releaseRecord 必须是对象：{ version, releaseTicketId? }。' } }
        }
        try {
          // #105 H2：归属校验先于 overrideReason / userQuote / skipRemaining / completion 等覆盖分支；拒绝不写。
          await service.assertTicketProjectCaller(args.ticketId, sessionId)
          const { ticket, activity, persistCheck } = await service.moveTicket({
            ticketId: args.ticketId,
            to: args.to,
            actor: 'main',
            reason: args.reason,
            verdict,
            expectedVersion: args.expectedVersion,
            ...(sessionId ? { actorSessionId: sessionId } : {}),
            ...(localDevice ? { localDeviceId: localDevice } : {}),
            ...(args.userQuote ? { userQuote: args.userQuote } : {}),
            ...(args.skipRemaining ? { skipRemaining: true, skipReason: args.skipReason } : {}),
            ...(args.allowOpenRound ? { allowOpenRound: true } : {}),
            ...(args.blockedReport !== undefined ? { blockedReport: args.blockedReport } : {}),
            ...(args.overrideReason ? { mainOverrideReason: args.overrideReason } : {}),
            ...(completion
              ? {
                  completion: {
                    modeId: String(completion.modeId ?? ''),
                    ...(completion.version !== undefined ? { version: String(completion.version) } : {}),
                    ...(completion.releaseTicketId !== undefined ? { releaseTicketId: String(completion.releaseTicketId) } : {}),
                  },
                }
              : {}),
            ...(releaseRecord
              ? {
                  releaseRecord: {
                    version: String(releaseRecord.version ?? ''),
                    ...(releaseRecord.releaseTicketId !== undefined ? { releaseTicketId: String(releaseRecord.releaseTicketId) } : {}),
                  },
                }
              : {}),
          })
          return json({ ok: true, ticket, activity, ...(persistCheck ? { persistCheck } : {}) })
        } catch (error) {
          return { ok: false, error: toError(error) }
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_comment',
      description:
        '给任务追加一条评论（写进活动流）。项目自动化会话也可调用，仅限绑定项目内的票（含 done / cancelled）；' +
        '跨项目 → automation_project_mismatch；活动 actor 记为「项目自动化会话 <短 id>」。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        text: { type: 'string', required: true, description: '评论内容' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          // #163 §4.5：自动化会话追评——票必须属绑定项目（含 done / cancelled）；票不存在交给 service 报 ticket_not_found。
          const actorSessionId = sessionIdOf(exec, host)
          const automation = await automationCallerOf(actorSessionId)
          if (automation) {
            const ticket = (await service.snapshot()).state.tickets.find((t) => t.id === args.ticketId)
            if (ticket && ticket.projectId !== automation.projectId) {
              return automationProjectMismatch(automation.projectName)
            }
            const activity = await service.comment(
              args.ticketId,
              args.text,
              automationSessionLabel(automation.sessionId),
              automation.sessionId,
              { actorSessionId: automation.sessionId },
            )
            return json({ ok: true, activity })
          }
          // #142：只有票 owner 可以评论改任务（节点子代理另由 guard 决定）。
          await service.assertTicketProjectCaller(args.ticketId, actorSessionId)
          const activity = await service.comment(args.ticketId, args.text, 'main', actorSessionId)
          return json({ ok: true, activity })
        } catch (error) {
          return { ok: false, error: toError(error) }
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_record_activity',
      description:
        '把一条可读的活动写进任务详情（回复用户 / 进展 / 决策 / 风险 / 备注）。' +
        'Agent 应主动用它记录关键进展，尤其是回答用户问题的时候；如果不写，host 只会从对话里兜底抓取 main 的最后一段回复，格式不可控。' +
        '【写作规范】title ≤40 字，先给结论；body ≤2000 字，Markdown 可用。' +
        'reply：第一行直接回答用户问题，再用 2-4 条要点补充；需要用户做什么单独写一行「需要你：…」。' +
        'progress：写清「已完成 / 正在做 / 下一步」。decision：写清「决定了什么 / 为什么 / 影响」。' +
        'risk：写清「风险 / 影响 / 建议」。note：写背景或补充说明。' +
        '不要贴原始工具输出、内部会话 id、长日志；不要重复活动流里已有的内容。' +
        'main 和节点子代理都可调用；actor 按会话自动记录。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id（用任务信封里的 ticketId，不要猜）' },
        kind: {
          type: 'string',
          required: true,
          description: 'reply = 回答用户 / progress = 进展 / decision = 决策 / risk = 风险 / note = 备注',
        },
        title: { type: 'string', required: true, description: '一句话标题，≤40 字，先给结论' },
        body: { type: 'string', required: true, description: '正文，≤2000 字，Markdown 可用；按 kind 的写作规范写' },
        nodeId: { type: 'string', description: '可选：关联的节点 id；节点子代理调用时自动识别，main 可指定' },
        round: { type: 'integer', description: '可选：关联的轮次' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const actorSessionId = sessionIdOf(exec, host)
          await service.assertSessionNotSuperseded(actorSessionId)
          // #142：节点子代理只能写自己绑定票的活动；普通会话必须是这张票的 owner。
          const binding = await service.sessionRoundBinding(actorSessionId)
          if (!binding || binding.ticketId !== args.ticketId) {
            await service.assertTicketProjectCaller(args.ticketId, actorSessionId)
          }
          const activity = await service.recordAgentActivity(
            args.ticketId,
            { kind: args.kind, title: args.title, body: args.body, nodeId: args.nodeId, round: args.round },
            actorSessionId,
          )
          return json({ ok: true, activity, note: '已写入任务活动。' })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_record_user_reply',
      description:
        '用户在 Agent 会话里回复时，由 agent 判断这条回复针对哪张票，然后调用本工具回写。' +
        '只用于用户在聊天里回复、且这张票正在等回复的情况；不要用于详情页回复（详情页会自己记录）。' +
        '同一会话可能绑多张票，必须根据当前讨论、工单编号/标题、正在等待的问题判断 ticketId；不确定就先问用户，不要猜。' +
        '【权限】只有票 owner 会话或绑定在本票节点上的子会话可以替用户回写：未绑定 / 匿名会话 reply_actor_unbound，' +
        '绑定在别的任务上 reply_ticket_mismatch，被取代（含归档）轮次 round_superseded。' +
        '调用后会清掉「待用户回复」、把当前节点的 openQuestions 标为已回复、相关未读留言标已读。' +
        '如果用户其实是在提新需求，不要用本工具，走 rework 或新票。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id（必须判断准确；不确定先问用户）' },
        text: { type: 'string', required: true, description: '用户回复原文（≤4000 字）' },
        nodeId: { type: 'string', description: '可选：回复针对的节点；不传用当前节点' },
        round: { type: 'integer', description: '可选：回复针对的轮次' },
        questionId: { type: 'string', description: '可选：回复针对的 openQuestion id；不传则把当前节点的未决问题都标为已回复' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const actorSessionId = sessionIdOf(exec, host)
          // 审查 F2：归档 / 已取代轮次的会话不能再替用户写回复。
          await service.assertSessionNotSuperseded(actorSessionId)
          // #9 SEC-2：只有票 owner 会话或绑定在本票节点上的子会话可以替用户回写。
          // 旧实现只要求「票在等用户」，任何拿到本工具的节点子代理都能对任意一张等用户的票伪造一条
          // 「用户回复」——解除人工闸门、把伪造文本写进 openQuestions.answer（main 会读它做决定）。
          // 拒绝路径只读（assertSessionNotSuperseded / sessionRoundBinding / isRegularSession），零副作用。
          const binding = await service.sessionRoundBinding(actorSessionId)
          const callerIsRegular = await isRegularSession(actorSessionId)
          if (!callerIsRegular && binding?.ticketId !== args.ticketId) {
            return json({
              ok: false,
              error: binding
                ? { code: 'reply_ticket_mismatch', message: '当前会话绑定在另一张任务的节点上，只能替用户回写那张任务。' }
                : {
                    code: 'reply_actor_unbound',
                    message: '当前会话既不是这张票的 owner，也没有绑定到本任务的节点，不能替用户回写；请由 owner 会话或本票节点的子会话回写。',
                  },
            })
          }
          if (callerIsRegular) await service.assertTicketProjectCaller(args.ticketId, actorSessionId)
          const ticket = await service.recordUserReply(args.ticketId, {
            text: args.text,
            ...(args.nodeId ? { nodeId: args.nodeId } : {}),
            ...(args.round !== undefined ? { round: args.round } : {}),
            ...(args.questionId ? { questionId: args.questionId } : {}),
            // 活动流 actor 记真实调用方，保留「这条回复是哪个会话替用户写的」可分辨性。
            actor: callerIsRegular ? 'user-via:main' : `user-via:${binding?.agentName ?? 'node'}`,
          })
          return json({ ok: true, ticket, note: '已回写用户回复并清掉等待状态。' })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_ask_user',
      description:
        '确实需要用户决策且无法自行推进时调用：把问题记进任务活动流、标记任务为「等待人类决策」并写收件箱提醒，然后在回复里直接向用户提问并等待。' +
        '只用于缺少账号 / 权限 / 外部授权、不可逆或影响外部的操作、必须用户拍板的业务取舍；不要用来确认自己能决定的事，也不要问「要不要继续」。' +
        '用户回答后继续推进（派发 / 回写 / 迁移），任务会自动清掉等待状态。' +
        '如果只是通知 / 请评价、不需要等回答，用 alflow_notify_user（不阻塞）。' +
        '【#155 AI 介入频率】非人工确认 gate 的提问按全局档位判定：全自动、或「关键决策才问」下的非关键请求会被宿主拦截（返回 suppressed:true），' +
        '此时不得重复提问，按返回指引自决并继续；用 keyDecision / keyCategory 标明是否关键决策（按 PRD §4.2 内容判断，不按节点），' +
        '被拦截时在 decision / rationale 写清自决结论与依据（写入「AI 自主决策」审计）。人工确认 gate 不受档位影响，永远照停。' +
        '【权限】只有票 owner 会话 / 绑定了任务的会话，或绑定在本票**当前节点**上的子会话可以提问：未绑定 / 匿名会话 ask_actor_unbound，' +
        '绑定在别的票或本票别的节点 ask_ticket_mismatch，被取代（含归档）轮次 round_superseded。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        question: { type: 'string', required: true, description: '要问用户的问题；一次问清，给出推荐选项和默认选择' },
        keyDecision: { type: 'boolean', description: '#155：是否属于 PRD §4.2 的四类关键决策（按内容判断，不按节点）。key_only 档只对关键决策问用户；缺省=拿不准→保守按关键决策问用户。' },
        keyCategory: { type: 'string', description: '#155：关键决策类别 K1 改需求/范围/验收标准；K2 不可逆或对外；K3 需要用户提供的权限/账号/凭据或业务取舍；K4 多个合理方案代价差很大。' },
        decision: { type: 'string', description: '#155：被档位拦下（不等待用户）时，AI 自己选了什么——写进「AI 自主决策」审计。' },
        rationale: { type: 'string', description: '#155：被档位拦下时，自决的理由 / 证据（结论式，不写思维链、不写凭据）。' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const actorSessionId = sessionIdOf(exec, host)
          // #9 D2：本工具在 OPEN_TO_ALL、execute 又不解析会话、actor 硬编码 main，
          // 任何会话（被取代 / 别票 / 未绑定 / 匿名）都能把票打成 waiting_human 并卡住派发。
          // 先按被取代（含归档）轮次拒绝，再做归属校验，actor 用真实身份。
          await service.assertSessionNotSuperseded(actorSessionId)
          const binding = await service.sessionRoundBinding(actorSessionId)
          const callerIsRegular = await isRegularSession(actorSessionId)
          if (!callerIsRegular) {
            if (!binding) {
              return json({
                ok: false,
                error: {
                  code: 'ask_actor_unbound',
                  message: '当前会话未绑定到本任务的节点，不能把任务标记为等待人类决策；请由票 owner 会话或绑定在本票当前节点上的子会话提问。',
                },
              })
            }
            if (binding.ticketId !== args.ticketId) {
              return json({
                ok: false,
                error: {
                  code: 'ask_ticket_mismatch',
                  message: '当前会话绑定在另一张任务的节点上，只能对那张任务提问。',
                },
              })
            }
            // 问题会记到任务的当前节点名下（openQuestions.nodeId = ticket.status）：
            // 本票别的节点的会话不能替当前节点把派发卡住。
            const { state } = await service.snapshot()
            const target = state.tickets.find((t) => t.id === args.ticketId)
            if (target && binding.nodeId !== target.status) {
              return json({
                ok: false,
                error: {
                  code: 'ask_ticket_mismatch',
                  message: `当前会话绑定在节点 ${binding.nodeId}，而任务当前在节点 ${target.status}；问题会记到当前节点名下，请由该节点的会话或 main 提问。`,
                },
              })
            }
          }
          if (callerIsRegular) await service.assertTicketProjectCaller(args.ticketId, actorSessionId)
          const actor = callerIsRegular ? 'main' : (binding?.agentName ?? 'main')
          const r = await service.askUser(args.ticketId, args.question, actor, actorSessionId, {
            ...(typeof args.keyDecision === 'boolean' ? { keyDecision: args.keyDecision } : {}),
            ...(typeof args.keyCategory === 'string' && args.keyCategory ? { keyCategory: args.keyCategory } : {}),
            ...(typeof args.decision === 'string' ? { decision: args.decision } : {}),
            ...(typeof args.rationale === 'string' ? { rationale: args.rationale } : {}),
          })
          if (r.suppressed) {
            return json({
              ok: true, suppressed: true, tier: r.tier, aiDecision: r.aiDecisionActivity,
              note: `已按「${r.tier}」档位拦截本次提问：没有标记 waiting_human，也没有写 openQuestion / user.question。` +
                '该请求由 AI 自决并继续；本次已写「AI 自主决策」审计（任务轨迹可查）。请直接按档位继续推进，不要重复调用 alflow_ask_user。' +
                (args.decision && args.rationale ? '' : ' 下次被拦截时请带上 decision / rationale，让审计记录更完整。'),
            })
          }
          return json({ ok: true, activity: r.activity, inbox: r.inbox, note: '问题已记录并标记等待用户决策；请在回复中原样向用户提问，然后结束本轮等待回答。' })
        } catch (error) {
          return { ok: false, error: toError(error) }
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_notify_user',
      description:
        '给用户写一条统一消息（非阻塞，不改任务状态）。review / feedback 必须提供 whatUserMustDo（一句话说明用户要做什么）和 action（主操作），' +
        '缺失会被拒绝。main 调用的 review / feedback 生成 user.review / user.confirm；节点子代理调用只进 main 队列（main.child_question），不直接打扰用户；' +
        'kind=info 仅留痕（log.progress）、不进用户收件箱、不占未读额度。不要用于必须等用户回答的硬阻塞（用 alflow_ask_user）。title ≤40 字，message ≤1000 字。' +
        '【#155 AI 介入频率】review / feedback 的「等用户确认」按全局档位判定：全自动或「关键决策才问」下的非关键请求会被宿主降级为进展记录（downgraded:true），' +
        '不产生 user.review / user.confirm 待办，并写一条「AI 自主决策」审计；用 keyDecision / keyCategory 说明分类，被降级时在 decision / rationale 写清自决结论与依据。' +
        '项目自动化会话也可调用，仅限绑定项目内的票；actor / 收件箱 actor 记为「项目自动化会话 <短 id>」，既有去重 / 上限不变。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id（用任务信封里的 ticketId，不要猜）' },
        title: { type: 'string', required: true, description: '收件箱速览，≤40 字；例「需求评审完成，请验收 PRD」' },
        message: { type: 'string', required: true, description: '正文：说明要用户看什么 / 做什么，≤1000 字；建议动作写在这里' },
        kind: { type: 'string', required: true, description: 'review = 请评价 / 验收；feedback = 请确认方向；info = 进展通知' },
        whatUserMustDo: { type: 'string', description: 'review / feedback 必填：一句话说明需要用户做什么动作（≤200 字）' },
        action: {
          type: 'object',
          additionalProperties: false,
          description: 'review / feedback 必填：恰好一个主操作。review 可用 {label:"回复"|"查看交付物", target:{focus:"reply"|"deliverable"}}；feedback 用 {label:"去确认", target:{focus:"confirm"}}',
          properties: {
            label: { type: 'string', description: '界面主操作标签（白名单）：回复 / 查看交付物 / 去确认' },
            target: {
              type: 'object',
              additionalProperties: false,
              properties: { focus: { type: 'string', description: 'reply | deliverable | confirm' } },
            },
          },
        },
        keyDecision: { type: 'boolean', description: '#155：是否关键决策（按 PRD §4.2 内容判断）。key_only 档非关键 review/feedback 会降级为进展记录。' },
        keyCategory: { type: 'string', description: '#155：关键决策类别 K1–K4。' },
        decision: { type: 'string', description: '#155：被档位降级时 AI 自己选了什么（写进 AI 自主决策审计）。' },
        rationale: { type: 'string', description: '#155：被档位降级时自决的理由 / 证据。' },
        effectId: { type: 'string', description: '#53：可选语义去重键（同票同 effectId 的留言 / 活动只留一条）。notify 自动核实按留言内容 messageHash 判定，不依赖该参数；auto-verify* / transition-* 是宿主审计保留前缀，传入会被 422 拒绝。' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const actorSessionId = sessionIdOf(exec, host)
          // #163 §4.5：自动化会话只能给绑定项目的票留言；actor 由 resolveInboxActor 标成「项目自动化会话 <短 id>」。
          const automation = await automationCallerOf(actorSessionId)
          if (automation) {
            const ticket = (await service.snapshot()).state.tickets.find((t) => t.id === args.ticketId)
            if (ticket && ticket.projectId !== automation.projectId) {
              return automationProjectMismatch(automation.projectName)
            }
          }
          // P1-5：被取代轮次的会话不能再给用户留言。
          await service.assertSessionNotSuperseded(actorSessionId)
          // #142：只有票 owner 或绑定在本票未取代节点上的子会话可以写本票留言；其它会话只读 + reply_ticket。
          if (!automation) await assertTicketParticipant(args.ticketId, actorSessionId)
          const r = await service.notifyUser(
            args.ticketId,
            {
              title: args.title, message: args.message, kind: args.kind,
              ...(args.whatUserMustDo !== undefined ? { whatUserMustDo: args.whatUserMustDo } : {}),
              ...(args.action !== undefined ? { action: args.action } : {}),
              ...(args.keyDecision !== undefined ? { keyDecision: args.keyDecision } : {}),
              ...(args.keyCategory !== undefined ? { keyCategory: args.keyCategory } : {}),
              ...(args.decision !== undefined ? { decision: args.decision } : {}),
              ...(args.rationale !== undefined ? { rationale: args.rationale } : {}),
              ...(args.effectId ? { effectId: args.effectId } : {}),
            },
            automation ? automation.sessionId : actorSessionId,
          )
          return json({
            ok: true,
            inbox: r.inbox,
            activity: r.activity ?? null,
            deduped: r.deduped,
            merged: r.merged,
            unreadCount: r.unreadCount,
            ...(r.downgraded ? { downgraded: true, aiDecision: r.aiDecision ?? null } : {}),
            note: r.note ?? (args.kind === 'info'
              ? 'kind=info 仅留痕（log.progress）：未进入用户收件箱、不占未读额度、任务状态未变。'
              : r.inbox.recipient === 'main'
                ? '节点子代理留言已进入 main 队列（main.child_question），未直接通知用户。'
                : r.deduped
              ? '同样的留言已在收件箱里未读，没有重复写入；任务状态未变。'
              : r.merged
                ? '已合并进同票同类型的未读留言（30 分钟内），没有新增一条；任务状态未变。'
                : '已写入收件箱；非阻塞，任务状态未变。'),
          })
        } catch (error) {
          return { ok: false, error: toError(error) }
        }
      },
    }),
  )

  // ── M4：编排 ──
  tools.register(
    defineTool({
      name: 'alflow_dispatch',
      description: options.hostRunsWorkQueue
        ? '把当前节点派发写入宿主持久工作项。真实 DSH host 会直接调用平台 subagent、等待真实 sessionId 并自动绑定；调用方不要再次调用 subagent 或 alflow_bind_node_child。同一节点重复请求会幂等去重。'
        : '为任务的某个节点开新一轮执行，返回 launch（已拼好的 persona / prompt：角色说明开头 + 任务）和任务摘要。' +
        '需求进入开发 / 审查等执行节点后，必须用本工具派发节点子代理去做，main 只协调、不直接改仓库代码。' +
        '拿到后必须用平台 subagent 工具启动子代理：有 ticket.worktree 时，subagent 的 cwd 必须传 ticket.worktree 的绝对路径，' +
        '否则 DSH 的 workspace-write 沙箱只允许 main 会话目录，子代理无法写工单 worktree；prompt=launch.prompt，原样传，不要改写；' +
        '当前 Desktop 的 subagent 工具没有 persona / toolFilter 参数，角色说明已经放在 prompt 开头，launch.persona 只作标签。' +
        '子代理 id 用 alflow_bind_node_child 回填。返回的 reuseHint 只是建议：同任务同角色同节点、上一轮子代理可续时，' +
        '开发类角色默认建议复用；review/QA 由 main 决定。main 可以用 reuseChild=true/false 覆盖建议。' +
        '复用时用 subagents.prompt 把 roundBrief 发给 previousSessionId，再 alflow_bind_node_child 绑定同一个 sessionId。' +
        '有补充要求时直接传 extraBrief（会拼进启动 prompt），不要先启动再 send_message，避免子代理按默认要求先做。' +
        '同一节点已有子代理在跑时会返回 node_already_running；补充要求用 alflow_send_message，确认要重开一轮才传 force=true。' +
        '若上一轮已被 host 标成 interruptedAt（启动自动续跑），正常派发不需要 force；新轮次开起来后再次派发仍会命中 ' +
        'node_already_running，不要用 force 绕过。' +
        '【节点声明优先】节点显式声明 requiresWorktree=true 时，派发前必须确认 alflow_prepare_worktree 已完成且 baseSource / setup 正常；' +
        '节点声明 deploymentScope、requiresReleaseApproval、requiresReleaseLive 或 evidence=merge/deploy/release 时，' +
        '按该节点的 assigneeRole、action 和约束派发，并让执行者完成相应的前后检查；系统不按节点标题或固定角色名猜这些要求。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        nodeId: {
          type: 'string',
          required: true,
          description: '节点 id，必须是任务当前所在节点；对别的节点派发返回 422 node_not_current（要重做旧节点先用 alflow_move_ticket 打回再派发，force 也不行）',
        },
        extraBrief: { type: 'string', description: '本次派发的补充要求（拼进启动 prompt，最多 8000 字）' },
        execMode: {
          type: 'string',
          description: '本次由 main 显式选择的执行模式：default=普通执行 | plan=平台计划模式 | goal=目标模式。系统不会按节点名称自动猜；不传则沿用任务当前模式。',
        },
        goalObjective: {
          type: 'string',
          description: 'execMode=goal 时由 main 写的完整目标（使用 goal 时必填）；必须来自任务上下文，不要套固定模板。',
        },
        force: { type: 'boolean', description: '节点已有子代理在跑时仍重开一轮（默认 false）' },
        reuseChild: { type: 'boolean', description: 'true=复用上一轮子代理；false=新开；不传=按角色配置建议' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          // #105 H2：按真实调用方（不传 resolveRoot）校验票所属项目归属，拒绝时不派发 / 不改绑定。
          await service.assertTicketProjectCaller(args.ticketId, sessionIdOf(exec, host))
          const sessionId = sessionIdOf(exec, host, { resolveRoot: true })
          if (options.hostRunsWorkQueue) {
            const queued = await service.queueDispatch({
              ticketId: args.ticketId,
              nodeId: args.nodeId,
              orchestratorSessionId: sessionId,
              actor: 'main',
              extraBrief: args.extraBrief,
              ...(args.execMode ? { execMode: args.execMode as 'default' | 'plan' | 'goal' } : {}),
              ...(args.goalObjective ? { execObjective: args.goalObjective } : {}),
              force: args.force === true,
            })
            // P0-1：queued=false 时带阻塞项（itemId / state / lastError / availableAt / suggestedAction），
            // 禁止在无活跃项时笼统回复「宿主会继续处理」。
            const blocked = queued.blocked
            return json({
              ok: true,
              queued: queued.queued,
              dedupeKey: queued.dedupeKey,
              ...(queued.itemId ? { itemId: queued.itemId, state: queued.state, kind: queued.kind, availableAt: queued.availableAt } : {}),
              closedItems: queued.closedItems,
              ...(blocked ? { blocked } : {}),
              note: queued.queued
                ? (args.force === true
                    ? `已排入重派工作项${queued.closedItems.length ? `，${queued.closedItems.length} 个旧派发项已作废（superseded）` : ''}；宿主会在后台启动子代理并绑定真实会话，不要再次调用 subagent 或 alflow_bind_node_child。`
                    : '宿主已接管派发，会在后台启动子代理并绑定真实会话；不要再次调用 subagent 或 alflow_bind_node_child。')
                : blocked
                  ? `未排入新工作项：同节点已有活跃项（${blocked.state}${blocked.lastError ? `，上次错误：${blocked.lastError.slice(0, 200)}` : ''}）。${blocked.suggestedAction}`
                  : '未排入新工作项：同节点已有相同的活跃工作项，宿主正在处理。',
            })
          }
          const { ticket, agentName, launch, reuseHint } = await service.dispatch({
            ticketId: args.ticketId,
            nodeId: args.nodeId,
            orchestratorSessionId: sessionId,
            extraBrief: args.extraBrief,
            ...(args.execMode ? { execMode: args.execMode as 'default' | 'plan' | 'goal' } : {}),
            ...(args.goalObjective ? { execObjective: args.goalObjective } : {}),
            force: args.force === true,
            ...(args.reuseChild !== undefined ? { reuseChild: args.reuseChild } : {}),
          })
          const round = ticket.nodeSessions?.[args.nodeId]?.round
          return json({
            ok: true,
            // 只回 main 需要的摘要；完整 ticket / TaskEnvelope 已在 launch.prompt 里，
            // 再回一遍会让 main 的长会话每轮多 20KB+ 重复上下文。
            ticket: {
              id: ticket.id,
              number: ticket.number,
              title: ticket.title,
              status: ticket.status,
              sessionId: ticket.sessionId,
              creatorSessionId: ticket.creatorSessionId,
              worktree: ticket.worktree?.path,
              ...(round ? { round } : {}),
            },
            agentName,
            launch,
            ...(reuseHint ? { reuseHint } : {}),
            note: reuseHint?.action === 'reuse'
              ? '建议复用上一轮子代理：用 subagents.prompt 把 reuseHint.roundBrief 发给 reuseHint.previousSessionId，再 alflow_bind_node_child 绑定同一个 sessionId；失败就新开。'
              : `建议新开子代理：用 subagent 工具启动${ticket.worktree?.path ? `，cwd 必须传 "${ticket.worktree.path}"` : ''}（prompt=launch.prompt 原样传，不要传 persona）。返回子代理名称 / sessionId 后用 alflow_bind_node_child 回填。`,
          })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_bind_node_child',
      description: '把子代理 id 绑到任务节点上，之后可回放（alflow_read_node_session）、追问（send_message）或中断（alflow_interrupt_node）。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        nodeId: { type: 'string', required: true, description: '节点 id' },
        childSessionId: { type: 'string', required: true, description: 'subagent 工具返回的子代理会话 id' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          await service.assertTicketProjectCaller(args.ticketId, sessionIdOf(exec, host))
          // main 回填的多半是 catalog label（如 cr-node），先换成真实 sessionId；解析不到就原样存。
          const { state } = await service.snapshot()
          const before = state.tickets.find((t) => t.id === args.ticketId)
          const subagents = PlatformServices.subagents(host)
          const query = PlatformServices.sessionQuery(host)
          const real =
            (await resolveChildByCatalog(args.childSessionId, before?.sessionId, { subagents, query })) ?? args.childSessionId
          if (/^t-\d+-/.test(real)) {
            return json({
              ok: false,
              error: {
                code: 'unresolved_child_session',
                message:
                  '拿到的是子代理短名，不是真实 sessionId；请在父会话 catalog 里解析后再绑定，或先 alflow_list_pending_results 查看绑定状态。',
              },
            })
          }
          const ticket = await service.bindNodeChild(args.ticketId, args.nodeId, real)
          // 会话绑定到哪个节点，就只放行该节点类型的工具集（普通节点重绑会覆盖旧集合，避免残留合并 / 发版放行）。
          allowNodeSession(real, nodeAgentTools(ticket, args.nodeId, state.workflows))
          // #112 第 4c 项：绑定成功后回收已退役（被取代 / 被替换 / 票归档）会话的放行表 / 副作用发起登记（best-effort）。
          await pruneNodeSessionGrants(service)
          // agent/created 钩子通常已经裁过；这里兜底覆盖「先启动、后绑定」的子代理。
          await restrictToolsForSession(real, {
            agents: PlatformServices.agents(host),
            sessionController: PlatformServices.sessionController(host),
          }, undefined, nodeAgentTools(ticket, args.nodeId, state.workflows)).catch(() => false)
          // 子代理会话刚绑上：这张票设了执行模式（plan / 目标）就立刻给它应用上。
          void syncTicketModes({ service, ctx: host }).catch(() => undefined)
          // 若负责该节点的角色配置了专属大模型，立即切到对应模型（不可用时自动回退默认模型）。
          let modelApplied: Awaited<ReturnType<typeof applyRoleModelToSession>> | undefined
          const roleModel = await service.getRoleModelForNode(ticket, args.nodeId)
          if (roleModel) {
            modelApplied = await applyRoleModelToSession({
              sessionId: real,
              model: roleModel.model,
              services: {
                agents: PlatformServices.agents(host),
                sessionController: PlatformServices.sessionController(host),
                modelController: PlatformServices.modelController(host),
                llm: PlatformServices.llm(host),
                agentDefaultModel: PlatformServices.agentDefaultModel(host),
              },
            }).catch(() => undefined)
            if (modelApplied && modelApplied.via !== 'cached') {
              await service
                .recordModelApplied(ticket.id, args.nodeId, {
                  roleId: roleModel.role.role,
                  roleLabel: roleModel.role.label,
                  sessionId: real,
                  ok: modelApplied.ok,
                  applied: modelApplied.applied,
                  wanted: roleModel.model,
                  via: modelApplied.via,
                  fallback: modelApplied.fallback,
                  error: modelApplied.error,
                })
                .catch(() => undefined)
            }
          }
          return json({ ok: true, ticket, sessionId: real, ...(modelApplied ? { modelApplied } : {}) })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_record_result',
      description:
        '节点子代理完成后回写 ResultEnvelope。verdict 只在 gate 节点需要（pass/fail）。' +
        '【P1-4】调用方若是绑定在本票某节点上的子会话，等价于 alflow_record_node_result（source=node）。' +
        '【权限】只有票 owner 会话或绑定在本票本节点上的子会话可以回写：未绑定会话 record_actor_unbound，绑定在别的任务 / 节点上 record_ticket_mismatch；' +
        '非 main 调用方不能靠 onBehalfOf 冒充代签。' +
        '【轮次】绑定会话只能回写自己绑定的那一轮：带 round 指到别的轮次 → record_round_mismatch（已归档轮次不允许改写；main 不受此限）。' +
        '带 sessionId 指向别的会话同样拒绝（sessionId 只能填自己的会话 id 或不填）。' +
        'main 对独立节点回写必须传 onBehalfOf.round + attestation（≥20 字依据）显式代签，结果标记 main-attested；否则 self_review_not_allowed。' +
        'QA 节点没有当前 HEAD 的预览时，可传 evidence={kind:"alternative", reason, detail} 以替代证据自结算（仅绑定 QA 会话）。' +
        '【#102】main 对已被取代（superseded）的最新轮次调用：只补记 finishedAt / settledAt（返回 settledAs="superseded"），不写 summary / verdict / resultStatus，也不需要 onBehalfOf + attestation；绑定该轮的会话仍 round_superseded。' +
        'host 已自动结算 goal-complete 的轮次时不要重复调用；只在 gate 缺 verdict、结果有歧义或需要人工修正时用。' +
        '#70 D3：production-smoke 节点 verdict=pass 必须带 artifactSha256（64 hex）' +
        '且等于票上 deployedArtifactSha256，否则 422 fingerprint_evidence_required / fingerprint_mismatch（只写 fingerprint:ok 不算）；' +
        'main 可用 overrideReason 显式覆盖并写 mainOverride.bypassed。' +
        '#70 M3-C：在部署语义节点（evidence:\'deploy\' / deploymentScope）完成回写时会写 deployed* 部署事实，必须与 alflow_record_deploy 同一把尺子：' +
        '发版票要求已有与当前 release.plan 匹配的 approved release.approval（否则 403 release_approval_required，普通 override 不可绕过）；' +
        'v3.7（M9）：曾处在带 release 审批门禁快照里（releaseGateSeen）而当前快照已不含门禁的票同样要求 approval（两步链兜底）；' +
        'rev 必须等于 release.plan.commit（否则 422 deploy_commit_mismatch）；必须带 artifactSha256（否则 422 artifact_sha256_required，仅 main 可用 overrideReason 显式覆盖并留痕）；' +
        '缺 rev 为 deploy_rev_required，rev 非 7–40 位 hex 为 rev_invalid，artifactSha256 非 64 hex 为 artifact_sha256_invalid；失败不写 deployed* / 不追加发版记录。' +
        '返回 suggestedNext：pass 走 forward，fail 走 backward（打回边）；真正迁移仍用 alflow_move_ticket。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        nodeId: { type: 'string', required: true, description: '节点 id' },
        round: { type: 'integer', description: '第几轮；不传 = 最新一轮。迟到结果建议带上，避免覆盖新一轮' },
        sessionId: { type: 'string', description: '子会话 id；和 round 二选一，优先 round' },
        status: { type: 'string', required: true, description: 'completed | failed | blocked' },
        summary: { type: 'string', required: true, description: '结果摘要，写进活动流和 agentOutput' },
        verdict: { type: 'string', description: 'gate 判定：pass | fail' },
        outputs: { type: 'array', items: { type: 'string' }, description: '产出文件路径' },
        questions: { type: 'array', items: { type: 'string' }, description: '需要用户回答的问题' },
        rev: { type: 'string', description: 'deploy 节点：部署的 git commit SHA（7–40 位 hex；非法 → 422 rev_invalid）' },
        branch: { type: 'string', description: 'deploy 节点：部署分支' },
        artifactSha256: { type: 'string', description: 'production-smoke 通过时实际线上产物 SHA-256（64 hex），必须等于 deployedArtifactSha256' },
        overrideReason: { type: 'string', description: '仅 main：覆盖 production-smoke 指纹证据门禁时填写，写入 result 活动 mainOverride.bypassed' },
        blockedReport: {
          type: 'json',
          description: '#155：status=blocked 时必须带的结构化四要素报告：{ where, tried: [{ attempt, outcome, evidence? }], why, whatYouMustDo, nodeId?, round?, at? }；缺字段 422，不写结果。是 blocked 时同时把票置 blocked（blockedFrom=当前节点）并写用户收件箱 user.blocking_failure。',
        },
        questionIntervention: {
          type: 'json',
          description: '#155：节点 questions 的档位判定：{ keyDecision?: boolean, keyCategory?: "K1"|"K2"|"K3"|"K4", decision?: string, rationale?: string }。按内容判断是否关键决策；缺省（拿不准）按关键决策保守处理。被档位判为自决时不生成等用户的 decision，改走 orchestration 并写 ai_decision 审计。',
        },
        evidence: {
          type: 'object',
          additionalProperties: false,
          description: 'QA 证据：{ kind: preview | alternative, reason?: string, detail?: string }；缺省 preview',
          properties: {
            kind: { type: 'string', required: true, description: 'preview | alternative' },
            reason: { type: 'string', description: '预览为何不可用' },
            detail: { type: 'string', description: '替代验证细节：本机服务地址 / 预览 run id / 测试命令与结果' },
          },
        },
        onBehalfOf: {
          type: 'object',
          additionalProperties: false,
          description: 'main 代签：{ round: number } 指明替哪一轮回写',
          properties: { round: { type: 'integer', required: true, description: '轮次' } },
        },
        attestation: { type: 'string', description: 'main 代签依据（≥20 字），例如「子代理未绑定，依据其最终回复 / 报告文件 X」' },
      },
      output: objectOutput,
      async execute(args, exec) {
        if (!['completed', 'failed', 'blocked'].includes(args.status)) {
          return json({ ok: false, error: { code: 'invalid_status', message: 'status 只能是 completed / failed / blocked。' } })
        }
        const verdict = args.verdict === 'pass' || args.verdict === 'fail' ? args.verdict : undefined
        if (args.verdict !== undefined && verdict === undefined) {
          return json({ ok: false, error: { code: 'invalid_verdict', message: 'verdict 只能是 pass 或 fail。' } })
        }
        try {
          const actor = resolveSessionId(exec, host)
          const actorSessionId = actor.id
          const { state } = await service.snapshot()
          const target = state.tickets.find((t) => t.id === args.ticketId)
          const historical =
            args.round !== undefined
              ? target?.nodeHistory?.find((h) => h.nodeId === args.nodeId && h.round === args.round)
              : undefined
          const targetSessionId = args.sessionId ?? historical?.sessionId ?? target?.nodeSessions?.[args.nodeId]?.sessionId
          let usage = await sessionUsage(host, targetSessionId)
          // P1-4：调用方是绑定在本票节点上的子会话 → 与 alflow_record_node_result 等价（source=node）。
          let binding = await service.sessionRoundBinding(actorSessionId)
          let asNode = !!binding && binding.ticketId === args.ticketId && binding.nodeId === args.nodeId
          // 审查 R2-1（PRD §3.4）：source=main 只给 main。未绑定 / 匿名、绑定在别的票或别的节点上的会话一律拒绝——
          // 否则任何拿到本工具的子代理都能结算 gate 轮次并排入 advance 让宿主自动推进，或靠 onBehalfOf 冒充 main 代签。
          // 被取代（含归档）轮次的会话先按 round_superseded 拒绝（不区分目标节点）。
          await service.assertSessionNotSuperseded(actorSessionId)
          const callerIsRegular = await isRegularSession(actorSessionId)
          // #40 F1：未绑定但能证明是本票编排会话派出的后代 → 先认领当前轮（改绑 + 旧 id 记入 sessionAliases），再按 node 回写。
          if (!asNode && actorSessionId && !binding
            && await tryAdoptByLineage({ service, host, ticket: target, nodeId: args.nodeId, actorSessionId })) {
            binding = await service.sessionRoundBinding(actorSessionId)
            asNode = !!binding && binding.ticketId === args.ticketId && binding.nodeId === args.nodeId
            usage = asNode ? await sessionUsage(host, actorSessionId) : usage
          }
          // #105 H2：跨项目调用方 → ticket_caller_project_mismatch。
          // 同项目未绑定 / 绑在别票 / 同票别节点仍走既有 record_* 身份码（record_actor_unbound / record_ticket_mismatch）。
          if (!asNode) {
            const crossProject = await crossProjectTicketCallerError(service, args.ticketId, actorSessionId)
            if (crossProject) return json(crossProject)
          }
          if (!asNode && !callerIsRegular) {
            return json(await denyRecordCaller({ service, binding, actorSessionId, actorSource: actor.source, target, nodeId: args.nodeId }))
          }
          // #142：普通会话回写（source=main）必须是这张票的 owner；非 owner 写工具返回 ticket_not_owner。
          if (!asNode && callerIsRegular) await service.assertTicketProjectCaller(args.ticketId, actorSessionId)
          // #70 D3：production-smoke 指纹证据的 overrideReason 只给 main（节点子会话不可 override）。
          if (args.overrideReason && !callerIsRegular) {
            return json({ ok: false, error: { code: 'main_override_forbidden', message: '只有 main 可以使用 overrideReason 覆盖指纹证据门禁。' } })
          }
          // #9 R3-1 / S-1 / SEC-1：绑定会话只能回写自己绑定的那一轮。后续轮次的会话带 round 指回已归档轮次，
          // 或带 sessionId 指向已归档轮次的会话时，旧实现会改写归档轮次的 verdict / summary / finishedAt
          // （仅审计面被污染，但审计就不可信了）。两条向量都要拦；服务层 recordResult 另有二道防线。
          if (asNode && binding && (
            (args.round !== undefined && args.round !== binding.round) ||
            (args.sessionId !== undefined && args.sessionId !== actorSessionId)
          )) {
            return json({
              ok: false,
              error: {
                code: 'record_round_mismatch',
                message: `当前会话绑定在第 ${binding.round} 轮，只能回写自己绑定的那一轮（已归档的轮次不允许改写）：` +
                  (args.round !== undefined && args.round !== binding.round ? `带 round=${args.round} 指到别的轮次；` : '') +
                  (args.sessionId !== undefined && args.sessionId !== actorSessionId ? '带 sessionId 指向别的会话；' : '') +
                  '去掉 round / sessionId 即回写自己这一轮。',
              },
            })
          }
          const evidence = parseEvidence(args.evidence)
          if (evidence) return json({ ok: false, error: evidence })
          const r = await service.recordResult(
            {
              ticketId: args.ticketId,
              nodeId: args.nodeId,
              ...(args.round !== undefined ? { round: args.round } : {}),
              ...(args.sessionId ? { sessionId: args.sessionId } : {}),
              status: args.status as 'completed' | 'failed' | 'blocked',
              summary: args.summary,
              verdict,
              outputs: args.outputs,
              questions: args.questions,
              rev: args.rev,
              branch: args.branch,
              ...(args.artifactSha256 ? { artifactSha256: args.artifactSha256 } : {}),
              ...(args.blockedReport !== undefined ? { blockedReport: args.blockedReport as unknown as ResultEnvelope['blockedReport'] } : {}),
              ...(args.questionIntervention !== undefined ? { questionIntervention: args.questionIntervention as ResultEnvelope['questionIntervention'] } : {}),
              ...(usage ? { usage } : {}),
              ...(args.evidence?.kind ? { evidence: args.evidence as { kind: 'preview' | 'alternative'; reason?: string; detail?: string } } : {}),
              ...(args.onBehalfOf ? { onBehalfOf: { round: args.onBehalfOf.round } } : {}),
              ...(args.attestation ? { attestation: args.attestation } : {}),
            },
            {
              source: asNode ? 'node' : 'main',
              actorSessionId,
              ...(args.overrideReason ? { mainOverrideReason: args.overrideReason } : {}),
            },
          )
          // #112 第 4c 项：成功结算后回收已退役会话的放行表 / 副作用发起登记（best-effort）。
          await pruneNodeSessionGrants(service)
          return json(options.hostRunsWorkQueue
            ? {
                ok: true,
                ...r,
                hostQueued: true,
                note: '宿主已将下一步推进或人工决策写入持久工作项；不要再重复调用 alflow_move_ticket。',
              }
            : { ok: true, ...r })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_record_node_result',
      description:
        '节点完成后回写本轮结果（与 alflow_record_result 完全等价）：绑定在本票节点上的子会话按节点签名回写（resultSource=node）。' +
        '【权限】只有票 owner 会话或绑定在本票本节点上的子会话可以回写：未绑定会话 record_actor_unbound，绑定在别的任务 / 节点上 record_ticket_mismatch。' +
        '【轮次】绑定会话只能回写自己绑定的那一轮：带 round 指到别的轮次 → record_round_mismatch（已归档轮次不允许改写；main 不受此限）。' +
        '带 sessionId 指向别的会话同样拒绝（sessionId 只能填自己的会话 id 或不填）。' +
        '关键 / 独立节点必须由该节点自己的子会话回写；main 不能冒充子代理签名——子代理确实无法回写时，' +
        'main 可传 onBehalfOf.round + attestation（≥20 字依据）显式代签，结果标记 main-attested 并在活动流前缀 [代签]；不带则 self_review_not_allowed。' +
        '被取代（superseded）轮次的会话回写会被拒绝（round_superseded）。' +
        '#70：production-smoke 节点 verdict=pass 必须带 artifactSha256（64 hex）' +
        '且等于票上 deployedArtifactSha256，否则 422 fingerprint_evidence_required / fingerprint_mismatch（只写 fingerprint:ok 不算）；' +
        'main 可用 overrideReason 显式覆盖并写 mainOverride.bypassed。' +
        '#70 M3-C：部署语义节点（evidence:\'deploy\' / deploymentScope）完成回写同样写 deployed*，与 alflow_record_deploy 同尺子：' +
        '发版票要求匹配 release.plan 的 approved approval（403 release_approval_required，override 不可绕过）、rev == release.plan.commit（422 deploy_commit_mismatch）、' +
        'v3.7（M9）：releaseGateSeen 为 true 且当前快照已不含 release 门禁的票同样要求 approval；' +
        '必须带 artifactSha256（422 artifact_sha256_required，节点子会话不可 override）；' +
        'rev / 解析 commit 必须是 7–40 位 hex（否则 422 rev_invalid，校验先于任何写）；失败不写 deployed*。' +
        '【#102】main 对已被取代的最新轮次调用只补记结算时间（返回 settledAs="superseded"），不写入结果内容。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        nodeId: { type: 'string', required: true, description: '节点 id' },
        round: { type: 'integer', description: '第几轮；不传 = 最新一轮' },
        sessionId: { type: 'string', description: '子会话 id；和 round 二选一' },
        status: { type: 'string', required: true, description: 'completed | failed | blocked' },
        summary: { type: 'string', required: true, description: '结果摘要' },
        verdict: { type: 'string', description: 'gate / review / qa 判定：pass | fail' },
        outputs: { type: 'array', items: { type: 'string' }, description: '产出文件路径' },
        questions: { type: 'array', items: { type: 'string' }, description: '需要用户回答的问题' },
        rev: { type: 'string', description: 'deploy 节点：部署的 git commit SHA（7–40 位 hex；非法 → 422 rev_invalid）' },
        branch: { type: 'string', description: 'deploy 节点：部署分支' },
        artifactSha256: { type: 'string', description: 'production-smoke 通过时实际线上产物 SHA-256（64 hex），必须等于 deployedArtifactSha256' },
        overrideReason: { type: 'string', description: '仅 main：覆盖 production-smoke 指纹证据门禁时填写，写入 result 活动 mainOverride.bypassed' },
        blockedReport: {
          type: 'json',
          description: '#155：status=blocked 时必须带的结构化四要素报告：{ where, tried: [{ attempt, outcome, evidence? }], why, whatYouMustDo, nodeId?, round?, at? }；缺字段 422，不写结果。是 blocked 时同时把票置 blocked（blockedFrom=当前节点）并写用户收件箱 user.blocking_failure。',
        },
        questionIntervention: {
          type: 'json',
          description: '#155：节点 questions 的档位判定：{ keyDecision?: boolean, keyCategory?: "K1"|"K2"|"K3"|"K4", decision?: string, rationale?: string }。按内容判断是否关键决策；缺省（拿不准）按关键决策保守处理。被档位判为自决时不生成等用户的 decision，改走 orchestration 并写 ai_decision 审计。',
        },
        evidence: {
          type: 'object',
          additionalProperties: false,
          description: 'QA 证据（P0-2）：{ kind: preview | alternative, reason?: string, detail?: string }，缺省 preview；预览不可用但已真实跑过替代验证时传 alternative 并写明 reason / detail',
          properties: {
            kind: { type: 'string', required: true, description: 'preview | alternative' },
            reason: { type: 'string', description: '预览为何不可用' },
            detail: { type: 'string', description: '替代验证细节：本机服务地址 / 预览 run id / 测试命令与结果' },
          },
        },
        onBehalfOf: {
          type: 'object',
          additionalProperties: false,
          description: 'main 代签（P1-4）：{ round: number } 指明替哪一轮回写',
          properties: { round: { type: 'integer', required: true, description: '轮次' } },
        },
        attestation: { type: 'string', description: 'main 代签依据（≥20 字），例如「子代理未绑定，依据其最终回复 / 报告文件 X」' },
      },
      output: objectOutput,
      async execute(args, exec) {
        if (!['completed', 'failed', 'blocked'].includes(args.status)) {
          return json({ ok: false, error: { code: 'invalid_status', message: 'status 只能是 completed / failed / blocked。' } })
        }
        const verdict = args.verdict === 'pass' || args.verdict === 'fail' ? args.verdict : undefined
        if (args.verdict !== undefined && verdict === undefined) {
          return json({ ok: false, error: { code: 'invalid_verdict', message: 'verdict 只能是 pass 或 fail。' } })
        }
        const evidenceError = parseEvidence(args.evidence)
        if (evidenceError) return json({ ok: false, error: evidenceError })
        try {
          const actor = resolveSessionId(exec, host)
          const actorSessionId = actor.id
          const { state } = await service.snapshot()
          const target = state.tickets.find((t) => t.id === args.ticketId)
          const usage = await sessionUsage(host, actorSessionId)
          // P1-4：与 alflow_record_result 完全对称——绑定在本票节点上的子会话按 source=node；
          // main 调用按 source=main（独立节点需 onBehalfOf + attestation 显式代签）。
          let binding = await service.sessionRoundBinding(actorSessionId)
          let asNode = !!binding && binding.ticketId === args.ticketId && binding.nodeId === args.nodeId
          // 审查 R2-1（PRD §3.4）：与 alflow_record_result 同一判定——source=main 只给 main，
          // 未绑定 / 匿名、绑定在别的票或别的节点上的会话一律拒绝；被取代轮次先按 round_superseded 拒绝。
          await service.assertSessionNotSuperseded(actorSessionId)
          const callerIsRegular = await isRegularSession(actorSessionId)
          // #40 F1：未绑定但能证明是本票编排会话派出的后代 → 先认领当前轮（改绑 + 旧 id 记入 sessionAliases），再按 node 回写。
          if (!asNode && actorSessionId && !binding
            && await tryAdoptByLineage({ service, host, ticket: target, nodeId: args.nodeId, actorSessionId })) {
            binding = await service.sessionRoundBinding(actorSessionId)
            asNode = !!binding && binding.ticketId === args.ticketId && binding.nodeId === args.nodeId
          }
          // #105 H2：与 alflow_record_result 同一口径——跨项目 → mismatch；
          // 同项目未绑定 / 别票 / 别节点保持既有 record_* 身份码。
          if (!asNode) {
            const crossProject = await crossProjectTicketCallerError(service, args.ticketId, actorSessionId)
            if (crossProject) return json(crossProject)
          }
          if (!asNode && !callerIsRegular) {
            return json(await denyRecordCaller({ service, binding, actorSessionId, actorSource: actor.source, target, nodeId: args.nodeId }))
          }
          // #142：普通会话回写（source=main）必须是这张票的 owner；非 owner 写工具返回 ticket_not_owner。
          if (!asNode && callerIsRegular) await service.assertTicketProjectCaller(args.ticketId, actorSessionId)
          // #70 D3：production-smoke 指纹证据的 overrideReason 只给 main（节点子会话不可 override）。
          if (args.overrideReason && !callerIsRegular) {
            return json({ ok: false, error: { code: 'main_override_forbidden', message: '只有 main 可以使用 overrideReason 覆盖指纹证据门禁。' } })
          }
          // #9 R3-1 / S-1 / SEC-1：与 alflow_record_result 同一判定——绑定会话不能改写别的（已归档）轮次，
          // round 与 sessionId 两条向量都拦。
          if (asNode && binding && (
            (args.round !== undefined && args.round !== binding.round) ||
            (args.sessionId !== undefined && args.sessionId !== actorSessionId)
          )) {
            return json({
              ok: false,
              error: {
                code: 'record_round_mismatch',
                message: `当前会话绑定在第 ${binding.round} 轮，只能回写自己绑定的那一轮（已归档的轮次不允许改写）：` +
                  (args.round !== undefined && args.round !== binding.round ? `带 round=${args.round} 指到别的轮次；` : '') +
                  (args.sessionId !== undefined && args.sessionId !== actorSessionId ? '带 sessionId 指向别的会话；' : '') +
                  '去掉 round / sessionId 即回写自己这一轮。',
              },
            })
          }
          const r = await service.recordResult(
            {
              ticketId: args.ticketId,
              nodeId: args.nodeId,
              ...(args.round !== undefined ? { round: args.round } : {}),
              ...(args.sessionId ? { sessionId: args.sessionId } : {}),
              status: args.status as 'completed' | 'failed' | 'blocked',
              summary: args.summary,
              verdict,
              outputs: args.outputs,
              questions: args.questions,
              rev: args.rev,
              branch: args.branch,
              ...(args.artifactSha256 ? { artifactSha256: args.artifactSha256 } : {}),
              ...(args.blockedReport !== undefined ? { blockedReport: args.blockedReport as unknown as ResultEnvelope['blockedReport'] } : {}),
              ...(args.questionIntervention !== undefined ? { questionIntervention: args.questionIntervention as ResultEnvelope['questionIntervention'] } : {}),
              ...(usage ? { usage } : {}),
              ...(args.evidence?.kind ? { evidence: args.evidence as { kind: 'preview' | 'alternative'; reason?: string; detail?: string } } : {}),
              ...(args.onBehalfOf ? { onBehalfOf: { round: args.onBehalfOf.round } } : {}),
              ...(args.attestation ? { attestation: args.attestation } : {}),
            },
            { source: asNode ? 'node' : 'main', actorSessionId, ...(args.overrideReason ? { mainOverrideReason: args.overrideReason } : {}) },
          )
          // #112 第 4c 项：成功结算后回收已退役会话的放行表 / 副作用发起登记（best-effort）。
          await pruneNodeSessionGrants(service)
          return json(options.hostRunsWorkQueue
            ? {
                ok: true,
                ...r,
                hostQueued: true,
                note: '宿主已接管后续推进；本节点无需再调用 alflow_move_ticket。',
              }
            : { ok: true, ...r })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_commit_worktree',
      description:
        'P0-3 宿主代提交：把本票 worktree 里的改动提交到任务分支并返回完整 commit SHA。' +
        '节点子代理的沙箱以 worktree 为根、gitdir 在主仓，直接 git commit 会 index.lock EPERM；改完代码一律用本工具提交。' +
        'paths 缺省 = 全部已跟踪改动 + 未忽略的新文件；疑似密钥文件（.env* / *.pem / *.key / id_rsa* 等）必须显式列入 paths 才会提交（密钥文件的纯删除不受限）。' +
        '默认模式不会把嵌套 Git 仓库按 gitlink（160000）提交：遇到会拒绝并把它移出暂存区（nested_repo_gitlink），请写进主仓库 info/exclude 或在 paths 里显式列出。' +
        '不 push、不 amend；进行中的 merge / rebase / cherry-pick 会被拒绝——唯一例外：父任务集成冲突（子任务分支并入父分支时冲突，宿主留置了冲突 merge）' +
        '由你在父任务冲突所在仓库的 worktree 改好文件后，用本工具 concludeMerge=true 收尾（按 integration.conflict.repositoryId 定位仓库，多仓库冲突按 integration 提示补 repositoryId；' +
        '校验 MERGE_HEAD 指向登记的子分支、冲突文件没有残留冲突标记、没有密钥 / 嵌套仓库被卷入），宿主继续集成剩余子分支并重算自动推进。' +
        '多仓库任务用 repositoryId 指定仓库（缺省 primary）。父任务普通提交成功后宿主会顺带重算一次子任务集成 / 自动推进。' +
        '只有票 owner 会话或绑定在本票节点上的子会话可以提交。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id（用任务信封里的 ticketId）' },
        message: { type: 'string', required: true, description: '提交说明（遵循仓库约定，如 feat/fix(scope): message）' },
        paths: { type: 'array', items: { type: 'string' }, description: '只提交这些路径（相对 worktree）；缺省提交全部改动' },
        repositoryId: { type: 'string', description: '多仓库任务的仓库 id；缺省 primary（主仓库）。concludeMerge 时可省略（按 integration.conflict 登记的仓库收尾），显式传入则必须与登记一致' },
        concludeMerge: { type: 'boolean', description: '父任务集成冲突收尾：本票 integration.status=conflict 且已在冲突所在仓库的父任务 worktree 解决冲突时传 true；其它场景不要传' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const actorSessionId = sessionIdOf(exec, host)
          // P1-5 / 审查 F2：被取代（含归档）轮次的会话不能再写。
          await service.assertSessionNotSuperseded(actorSessionId)
          // 审查 F4（PRD §3.4）：只有 main 或绑定在本票节点上的子会话可以提交；
          // 未绑定会话、绑定在别的票上的会话一律拒绝，不能对任意票提交。
          const binding = await service.sessionRoundBinding(actorSessionId)
          const callerIsRegular = await isRegularSession(actorSessionId)
          // #105 H2：跨项目 / 绑在目标项目归档票上的调用方 → ticket_caller_project_mismatch。
          // 同项目未绑定 / 绑定别票仍保留 commit_actor_unbound / commit_ticket_mismatch 既有码。
          const crossProject = await crossProjectTicketCallerError(service, args.ticketId, actorSessionId)
          if (crossProject) return json(crossProject)
          if (!callerIsRegular && binding?.ticketId !== args.ticketId) {
            return json({
              ok: false,
              error: binding
                ? { code: 'commit_ticket_mismatch', message: '当前会话绑定在另一张票的节点上，只能提交那张票的 worktree。' }
                : {
                    code: 'commit_actor_unbound',
                    message: '只有这张票的 owner 会话或绑定在本票节点上的子会话才能提交本票 worktree；当前会话未绑定到本票节点，不能提交。',
                  },
            })
          }
          if (callerIsRegular) await service.assertTicketProjectCaller(args.ticketId, actorSessionId)
          const r = await service.commitWorktree(args.ticketId, {
            message: args.message,
            ...(args.paths?.length ? { paths: args.paths } : {}),
            ...(args.repositoryId ? { repositoryId: args.repositoryId } : {}),
            ...(args.concludeMerge === true ? { concludeMerge: true } : {}),
            actor: callerIsRegular ? 'main' : (binding?.agentName ?? 'main'),
            actorSessionId,
          })
          return json({
            ok: true,
            repositoryId: r.repositoryId,
            branch: r.branch,
            commit: r.commit,
            files: r.files,
            pushed: false as const,
            activity: r.activity,
            note: args.concludeMerge === true
              ? `集成冲突已收尾：${r.repositoryId === 'primary' ? '主仓库' : `仓库 ${r.repositoryId}`} ${r.branch} ${r.commit.slice(0, 12)}（${r.files} 个文件）；宿主继续集成剩余子分支并重算父任务自动推进。`
              : `已提交到 ${r.branch}（${r.files} 个文件）；未 push，合并由流程的代码合并节点完成。`,
          })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_read_node_session',
      description: '回放某个节点子代理的会话历史（最近的模型表层），用于查看它做了什么、产出是什么。同一节点被再次派发（重试 / 打回重做）后，之前每一轮都保留，传 round 可以回看。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        nodeId: { type: 'string', required: true, description: '节点 id' },
        round: { type: 'integer', description: '第几轮（从 1 起）；不传读最新一轮' },
        limit: { type: 'integer', description: '最多返回多少条消息，默认 20' },
      },
      output: objectOutput,
      async execute(args) {
        try {
          const query = PlatformServices.sessionQuery(host)
          if (!query) return serviceUnavailable('sessionQuery')
          const subagents = PlatformServices.subagents(host)
          const wantRound = typeof args.round === 'number' ? args.round : undefined
          let { state } = await service.snapshot()
          let ticket = state.tickets.find((t) => t.id === args.ticketId)
          const pick = () => {
            const latest = ticket?.nodeSessions?.[args.nodeId]
            if (wantRound === undefined || wantRound === latest?.round) return latest
            return ticket?.nodeHistory?.find((h) => h.nodeId === args.nodeId && h.round === wantRound)
          }
          let ref = pick()
          if (!ref?.sessionId && wantRound !== undefined && ticket) {
            const target = ticket
            await backfillRounds({
              ticket: target,
              activities: state.activities.filter((a) => a.ticketId === target.id),
              sources: { query, subagents },
              taken: knownSessionIds(state.tickets),
              remember: (round) => service.rememberNodeRound(target.id, round),
            })
            state = (await service.snapshot()).state
            ticket = state.tickets.find((t) => t.id === args.ticketId)
            ref = pick()
          }
          if (!ref?.sessionId) {
            return json({
              ok: false,
              error: {
                code: 'no_child_session',
                message: wantRound === undefined ? '该节点还没有绑定子代理会话。' : `第 ${wantRound} 轮的会话记录找不到了。`,
              },
            })
          }
          const r = await readChildSurface({ child: ref.sessionId, parentSessionId: ticket?.sessionId, query, subagents })
          if (r.resolvedFromLabel && ref === ticket?.nodeSessions?.[args.nodeId]) await service.bindNodeChild(args.ticketId, args.nodeId, r.sessionId)
          const limit = Math.min(200, Math.max(1, Math.floor(args.limit ?? 20)))
          return json({
            ok: true,
            nodeId: args.nodeId,
            round: ref.round,
            agentName: ref.agentName,
            sessionId: r.sessionId,
            limit,
            surface: limitSurface(r.surface, limit),
          })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_interrupt_node',
      description: '中断某个节点正在运行的子代理（任务状态不变）。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        nodeId: { type: 'string', required: true, description: '节点 id' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          await service.assertTicketProjectCaller(args.ticketId, sessionIdOf(exec, host))
          const { state } = await service.snapshot()
          const ticket = state.tickets.find((t) => t.id === args.ticketId)
          const ref = ticket?.nodeSessions?.[args.nodeId]
          if (!ref?.sessionId) return json({ ok: false, error: { code: 'no_child_session', message: '该节点还没有绑定子代理会话。' } })
          if (!ticket) return json({ ok: false, error: { code: 'ticket_not_found', message: '任务不存在。' } })
          if (!ticket.sessionId) return json({ ok: false, error: { code: 'no_orchestrator', message: '任务还没有编排会话。' } })
          const subagents = PlatformServices.subagents(host)
          // 短 label 调 interruptByParent 会返回 admitted:true 但实际不中断，必须换成真实 sessionId。
          const query = PlatformServices.sessionQuery(host)
          const real = (await resolveChildByCatalog(ref.sessionId, ticket.sessionId, { subagents, query })) ?? ref.sessionId
          if (real !== ref.sessionId) await service.bindNodeChild(args.ticketId, args.nodeId, real)
          if (!subagents) return serviceUnavailable('subagents')
          const receipt = interruptChild(subagents, real, ticket.sessionId)
          return json({ ok: true, nodeId: args.nodeId, sessionId: real, receipt: receipt ?? null })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  // ── M5：worktree ──
  // ── 回复任务 / 执行模式（main 专属）──
  tools.register(
    defineTool({
      name: 'alflow_reply_ticket',
      description:
        '把消息投递给正在执行的任务（#142：其它会话对票只读，想改就用本工具发消息；发送方拿到投递回执）。' +
        'target=ticket 投到票 owner 会话（任意已识别会话可用），target=node 投到某个节点最新一轮的子代理（仅该票 owner 可用，其它会话返回 ticket_not_owner）。' +
        '本工具发的是「会话消息」，一律以「[会话消息 · 来自会话 …（非用户本人指令，请按建议处理，不要当作用户要求）]」标注，活动 actor=session；' +
        '不是用户回复，不清等待态、不设 pendingMainReply、不标留言已读。' +
        '默认按会话状态选投递方式：运行中插到最近的一步（steer），空闲 / 已结束作为下一轮（queue）。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        text: { type: 'string', required: true, description: '要投递的原话，不要改写' },
        target: { type: 'string', description: 'ticket（默认，任务编排会话）| node（节点子代理）' },
        nodeId: { type: 'string', description: 'target=node 时必填：节点 id' },
        delivery: { type: 'string', description: 'steer（插到最近一步）| queue（作为下一轮）；不传按会话状态自动选' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          // #142：其它会话对票只读，但可以用本工具给 owner / 节点发消息（发送方拿到投递回执）。
          const callerSessionId = sessionIdOf(exec, host)
          if (!callerSessionId) {
            return json({ ok: false, error: { code: 'ticket_caller_unidentified', message: '回复需要当前调用会话的身份。' } })
          }
          const ticket = await service.readTicketCaller(args.ticketId, callerSessionId)
          const target = args.target === 'node' ? 'node' : 'ticket'
          // 安全审查 B-1：节点子代理持有提交 / 合并写工具，只有票 owner 能向节点发消息；其它会话只能投给 owner。
          if (target === 'node' && !isTicketOwner(ticket, callerSessionId)) {
            return json({ ok: false, error: { code: 'ticket_not_owner', message: TICKET_NOT_OWNER_MESSAGE } })
          }
          const delivery = args.delivery === 'steer' || args.delivery === 'queue' ? args.delivery : undefined
          const result = await replyToTicket(
            { service, ctx: host },
            {
              ticketId: args.ticketId,
              text: args.text,
              // 工具调用永远是会话消息，不接受调用方传入「用户」来源。
              actor: { kind: 'session', sessionId: callerSessionId },
              target,
              ...(args.nodeId ? { nodeId: args.nodeId } : {}),
              ...(delivery ? { delivery } : {}),
            },
          )
          return json({ ok: true, sessionId: result.sessionId, method: result.method, via: result.via, ...(result.messageId ? { messageId: result.messageId } : {}) })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_set_ticket_mode',
      description:
        '由 main 根据任务上下文显式选择执行模式；系统不会按节点标题、名称、action 或角色自动猜。' +
        'default = 不强制平台模式；plan = 平台 /plan；goal = 平台目标模式，空闲时自动续行。' +
        'plan 需要交互式退出能力，自治子代理可能无法完成 exit_plan_mode；选择前请结合会话能力判断。' +
        'goal 模式应由 main 明确提供 objective，系统不再拼固定目标。' +
        '设置后对仍在运行的节点会话立即应用，之后的派发沿用，直到 main 再次显式修改。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        mode: { type: 'string', required: true, description: 'default | plan | goal' },
        objective: { type: 'string', description: 'mode=goal 时由 main 写的目标（goal 必填）；其它模式不要传' },
      },
      output: objectOutput,
      async execute(args, exec) {
        if (!['default', 'plan', 'goal'].includes(args.mode)) {
          return json({ ok: false, error: { code: 'invalid_mode', message: 'mode 只能是 default / plan / goal。' } })
        }
        try {
          await service.assertTicketProjectCaller(args.ticketId, sessionIdOf(exec, host))
          const r = await setModeAndApply({ service, ctx: host }, {
            ticketId: args.ticketId,
            mode: args.mode as 'default' | 'plan' | 'goal',
            actor: 'main',
            ...(args.objective ? { objective: args.objective } : {}),
          })
          return json({
            ok: true,
            execMode: r.ticket.execMode ?? 'default',
            applied: r.applied.map((a) => ({ sessionId: a.sessionId, nodeId: a.nodeId ?? null, ok: a.application.ok, result: a.application.result, ...(a.application.error ? { error: a.application.error } : {}) })),
          })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_set_project_repo',
      description:
        '给项目绑定本地仓库路径、唯一主干分支（默认 main）和可选的 worktree 存储根目录。' +
        'worktreesRoot 必须是绝对路径；留空恢复 Workbench 默认目录。绑定后任务才能准备 worktree 与合并推送。' +
        '也可单独设置项目级 worktree 保留期（worktreeRetentionDays，1–365 天，null 继承全局）与磁盘阈值' +
        '（diskThresholdGiB，≥0.1 且最多 1 位小数，null 继承全局）；不传 repoPath 即只改配置。',
      parameters: {
        projectId: { type: 'string', required: true, description: '项目 id' },
        repoPath: { type: 'string', description: '仓库绝对路径；只改保留期 / 阈值时可省略' },
        worktreesRoot: { type: 'string', description: '该项目 linked worktree 的绝对存储根目录；空字符串恢复默认' },
        baseBranch: { type: 'string', description: '项目唯一主干分支（默认 main）' },
        releaseBranch: { type: 'string', description: '兼容字段，与 baseBranch 保持一致（默认 main）' },
        worktreeRetentionDays: {
          oneOf: [{ type: 'number' }, { type: 'null' }],
          description: '项目级 worktree 保留天数（1–365 的整数）；null 恢复继承全局',
        },
        diskThresholdGiB: {
          oneOf: [{ type: 'number' }, { type: 'null' }],
          description: '项目级磁盘告警阈值（GiB，≥0.1，最多 1 位小数）；null 恢复继承全局',
        },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const actorSessionId = sessionIdOf(exec, host)
          await service.assertProjectCaller(String(args.projectId), actorSessionId, 'workflow', registryWorkspaceOf(actorSessionId))
          let diskThresholdBytes: number | null | undefined
          if (args.diskThresholdGiB === null) diskThresholdBytes = null
          else if (args.diskThresholdGiB !== undefined) {
            const gib = args.diskThresholdGiB as number
            if (typeof gib !== 'number' || !Number.isFinite(gib) || gib < 0.1
              || Math.abs(Math.round(gib * 10) - gib * 10) > 1e-8) {
              return json({ ok: false, error: { code: 'invalid_threshold', message: 'diskThresholdGiB 必须 ≥ 0.1 且最多 1 位小数。' } })
            }
            diskThresholdBytes = Math.round(gib * 1024 ** 3)
          }
          const project = await service.updateProject({
            id: args.projectId,
            ...(actorSessionId ? { actorSessionId } : {}),
            ...(args.repoPath !== undefined ? { repoPath: args.repoPath } : {}),
            ...(args.worktreesRoot !== undefined ? { worktreesRoot: args.worktreesRoot } : {}),
            baseBranch: args.baseBranch,
            releaseBranch: args.releaseBranch,
            ...(args.worktreeRetentionDays !== undefined
              ? { worktreeRetentionDays: args.worktreeRetentionDays as number | null }
              : {}),
            ...(diskThresholdBytes !== undefined ? { diskThresholdBytes } : {}),
          })
          return json({ ok: true, project })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_gc_worktrees',
      description:
        '清理已终态（done / cancelled）或归档票的 worktree 目录（只删 worktree，不删分支、不删 refs/alflow/pre-merge/* 备份 ref，不碰主仓主检出）。' +
        '不传 ticketIds = 按保留期策略自动清理（终态 / 归档 + 超保留期 + 无运行 / 环境 / 锁 / 父任务保护 + 工作区干净，每轮最多 20 张）；' +
        '传 ticketIds = 定向清理（不要求保留期，超阈值泄压入口），同样拒绝在途 / 父任务在途 / 运行中 / 有环境租约 / 锁被占用 / 与其它票共用路径的票。' +
        '含未提交 / 未跟踪改动（dirty）或只有被 git 忽略的文件（ignored_files：.env / node_modules / 构建产物等）都默认跳过；' +
        'force 只在定向模式生效，会丢弃这些改动且不可恢复（不可越过保护态）；先 dryRun 看清单并向用户确认。' +
        'projectId 对 dryRun 与真实执行同口径：策略模式限定项目；定向模式过滤 ticketIds，不匹配的记 skipped project_mismatch。' +
        '删除前用最新快照复核（state_changed）；detached HEAD（detached_head）与其它票也记录的共享 / 嵌套路径（shared_with_ticket）一律不删。' +
        'dryRun=true 只返回 candidates / skipped，不删任何东西；返回 cleaned / skipped / freedBytes / remaining。' +
        '只删 worktree 目录，分支与备份 ref 保留。',
      parameters: {
        ticketIds: { type: 'array', items: { type: 'string' }, description: '定向清理的票 id 列表；缺省 = 策略模式' },
        projectId: { type: 'string', description: '策略模式只清这个项目；定向模式只处理属于该项目的 ticketIds（不匹配 → skipped project_mismatch）；dryRun 与真实执行同口径' },
        dryRun: { type: 'boolean', description: 'true = 只返回计划 / 清单，不删任何东西' },
        force: { type: 'boolean', description: '只在定向模式生效：连未提交改动 / 被忽略文件一起删（不可恢复）；保护态不可越过。先 dryRun 并向用户确认' },
      },
      output: objectOutput,
      async execute(args) {
        try {
          const ticketIds = Array.isArray(args.ticketIds) ? args.ticketIds.map((id) => String(id)) : undefined
          const input = {
            ...(ticketIds !== undefined ? { ticketIds } : {}),
            ...(args.projectId !== undefined ? { projectId: String(args.projectId) } : {}),
            dryRun: args.dryRun === true,
            force: args.force === true,
          }
          const r = options.gcWorktrees ? await options.gcWorktrees(input) : await service.gcWorktrees(input)
          return json({ ok: true, ...r })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_prepare_worktree',
      description:
        '为任务准备 worktree（分支 alflow/t-<编号>，幂等复用）。返回 ticket.worktree.path，节点子代理的 cwd 应设为它；' +
        'TaskEnvelope.outputContract.dir 会自动带上。项目配置的环境初始化命令属于本工作区环境操作：' +
        '会话直接执行并留痕（#161 已移除 confirmSetup 用户确认，不再返回 setup_confirmation_required）。' +
        '【开发前准备】默认 syncBase=true：系统会 fetch origin 的基线分支（只读远程，不改用户本地分支），任务 worktree 从远程最新 commit 创建；' +
        '没有 origin / fetch 失败 / 远程没有该分支时自动回退本地基线，并在返回里给 baseSource 与 syncWarning。' +
        '用户明确说「用本地」「离线」「不要动远程」时才传 syncBase=false。准备完成后必须看 baseSource / syncWarning / setup 结果，' +
        '基线或环境没准备好不要开始写代码；setup 失败时先修环境，不要绕过。' +
        '【P1-7 多仓库】项目登记了关联仓库时，会为每个仓库建同票分支的 worktree（默认嵌套在主 worktree 的 <mountPath> 下，已写入 info/exclude），' +
        '返回 repositories[] 逐仓库给出 path / branch / base / baseSource / syncWarning；子代理改子仓库代码后用 alflow_commit_worktree(repositoryId) 提交。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        syncBase: { type: 'boolean', description: '是否先从 origin 拉基线（默认 true）；用户要求本地 / 离线时传 false' },
        allowStaleBase: { type: 'boolean', description: 'origin 基线落后本地时仍创建 worktree；默认 false（会 base_branch_stale 拒绝）' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          // #142：prepare_worktree 会写票的 worktree / 分支并可能执行 setup 命令，必须是这张票的 owner。
          await assertTicketOwnerCaller(args.ticketId, sessionIdOf(exec, host))
          const r = await service.prepareWorktree(args.ticketId, options.worktreesRoot, {
            syncBase: args.syncBase !== false,
            allowStaleBase: args.allowStaleBase === true,
          })
          return json({ ok: true, ...r })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  // ── M6：合并（精简版） ──
  tools.register(
    defineTool({
      name: 'alflow_merge_check',
      description:
        '合并前置检查（只读）：任务是否在代码合并节点或 done、主干与 worktree 是否干净、是否落后 origin/main、预演是否冲突。' +
        '返回 ok / reasons / commits / diffStat / conflictFiles；P1-7 多仓库任务另返回 repositories[] 逐仓库结果（主仓库 id=primary）。' +
        '【父任务】返回 children[]：每个子任务的状态 / 分支 / 是否已并入父分支（contained）/ 是否已在主干（onMain）/ QA 结论 / worktree 是否有改动 /' +
        '与父分支的 merge-tree 预演冲突文件（conflictFiles，同时汇入 warnings）；已登记的集成冲突标在对应子任务的 conflictRepositoryId（收尾时传该 repositoryId）。' +
        '子任务未全部完成 / 集成冲突 / 待集成时只在 reasons 里给出对应文案（不抛错；integration_conflict / integration_not_ready 由 alflow_merge 阶段一抛出）。不要求父任务已在合并节点即可看子任务预演。' +
        '【子任务】对子任务调用一律拒绝 subtask_merge_via_parent：子任务分支先并入父任务分支，再随父任务一起合入主干，请在父任务上调用。' +
        '合并前必须先调用并把结果给用户确认。' +
        '【合并节点】这是节点子代理唯一可用的合并工具：宿主只在严格 ok（reasons 与 warnings 都为空）时自动合并，' +
        '子代理必须 ok=true 才能回写 verdict=pass（有 warnings 如「分支落后」也不能 pass）。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          await service.assertTicketProjectCaller(args.ticketId, sessionIdOf(exec, host), { allowMergeNodeOfTicket: true })
          const r = await service.mergeCheck(args.ticketId)
          return json({ ok: r.ok, result: r })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_merge',
      description:
        '把任务分支合入项目主干（默认 --no-ff）并在有 origin 时自动 push 到 origin/<main>。会先打备份 ref refs/alflow/pre-merge/t-<n>-<ts>；' +
        '【必须确认】会合入主干并在有 origin 时 push：调用前须向用户确认并传 confirm: true，否则直接拒绝。' +
        '冲突或 push 失败立即回滚。支持在代码合并节点或 done 调用，调用前优先用 alflow_merge_check 看清条件；' +
        'main 已根据用户诉求决定合并时，可用 overrideReason 覆盖验收 / 预览 / 测试 / 流程位置等策略理由，但真实 git 合并失败仍会回滚。' +
        '【父任务两阶段】先把尚未包含的子任务分支并入父任务分支（正常为空操作；冲突 → 整体失败 integration_conflict，主干不变），' +
        '再把父分支合入主干：一个合并提交、一个回滚点，mergedRev 只记在父任务；返回 integration: { merged, skipped }。' +
        '【合并节点】合并与 push 由宿主在子代理回写 verdict=pass 后执行；节点子代理调用本工具返回 merge_reserved_by_host（无副作用），' +
        '只需 alflow_merge_check + 验证 + 回写 verdict。父任务合并前在父分支重跑构建 / 测试；HEAD 变化会使验收失效，需重新验收。' +
        '【子任务】对子任务调用一律拒绝 subtask_merge_via_parent（附父任务 id）：请在父任务上合并。' +
        '【P1-7 多仓库】按仓库顺序逐个合并（主仓库优先），每个仓库各自记 mergedRev / backupRef；第 k 个仓库冲突即停止，前面已合并的不回滚，返回 repositories[] 逐仓库状态。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        mode: { type: 'string', description: 'no-ff（默认）| squash' },
        force: { type: 'boolean', description: '带警告合并（behind/预演冲突）；硬阻塞仍会拒绝。默认 false' },
        overrideReason: { type: 'string', description: '仅 main：代表用户覆盖合并前置策略时填写，说明用户要求、判断依据和影响；真实 git 冲突 / push 失败仍不可绕过。' },
        confirm: { type: 'boolean', description: '必须传 true：调用前已得到用户对「合入主干并在有 origin 时 push」的明确同意。' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const caller = sessionIdOf(exec, host)
        // #54 R4：节点子会话调用合并工具 → 结构化拒绝，不进账本、不碰 git、不写活动。
        if (await isMergeReservedForHost(caller, 'alflow_merge')) {
          return json({ ok: false, error: { code: 'merge_reserved_by_host', message: MERGE_RESERVED_BY_HOST_MESSAGE } })
        }
        if (args.mode !== undefined && args.mode !== 'no-ff' && args.mode !== 'squash') {
          return json({ ok: false, error: { code: 'invalid_mode', message: 'mode 只能是 no-ff 或 squash。' } })
        }
        // #105 H2：归属校验先于外部副作用登记与 force；合并节点子会话仅限本票合并节点，拒绝时不登记副作用。
        // B3：必须带 host 解析（PTC 嵌套信封下 currentInitiator 才是真实调用方）；
        // fail-closed：解析不出调用方也拒绝 overrideReason，绝不能因 caller 为空短路放过。
        if (args.overrideReason) {
          // #142：overrideReason 资格 = 该票 owner（节点子代理 / 解析不出调用方一律拒绝）。
          if (!caller || !(await isRegularSession(caller))) {
            return { ok: false, error: { code: 'main_override_forbidden', message: '只有这张票的 owner 会话可以使用 overrideReason 覆盖合并策略；节点子代理与解析不出调用方一律拒绝。' } }
          }
          try {
            await assertTicketOwnerCaller(args.ticketId, caller)
          } catch {
            return { ok: false, error: { code: 'main_override_forbidden', message: '只有这张票的 owner 会话可以使用 overrideReason 覆盖合并策略；节点子代理与解析不出调用方一律拒绝。' } }
          }
        }
        // #105 H2：跨项目 / 解析不出调用方一律拒绝；overrideReason 只是通过 B3 检查，不能绕过项目归属。
        try {
          await service.assertTicketProjectCaller(args.ticketId, caller, { allowMergeNodeOfTicket: true })
        } catch (error) {
          return { ok: false, error: toError(error) }
        }
        if (args.confirm !== true) {
          return json({ ok: false, error: { code: 'confirmation_required', message: '合并会合入主干并在有 origin 时 push：调用前必须征得用户明确同意，并传 confirm: true。' } })
        }
        const ticketId = args.ticketId as string
        try {
          const r = await service.merge(args.ticketId, (args.mode as 'no-ff' | 'squash' | undefined) ?? 'no-ff', {
            force: args.force === true,
            ...(args.overrideReason ? { mainOverrideReason: args.overrideReason } : {}),
          })
          let finishPending = false
          const unfinished = r.repositories.filter((repo) => !repo.merged)
          const notes: string[] = []
          if (r.partial) {
            notes.push(`只合并了部分仓库（${r.repositories.filter((repo) => repo.merged).map((repo) => repo.name).join('、')}）；未完成：${unfinished.map((repo) => `${repo.name}（${repo.summary}）`).join('；')}。前面已合并的不回滚，处理后重试剩余仓库。`)
          }
          if (finishPending) notes.push('合并已完成，但副作用结果回写失败；宿主将自动核实，不要重复执行同一合并。')
          return json({
            ok: r.merged,
            ...r,
            ...(notes.length ? { note: notes.join(' ') } : {}),
            ...(finishPending ? { sideEffectPending: true } : {}),
          })
        } catch (error) {
          // 如果已经拿到 grant，异常可能是 merge 回滚后仍明确失败；service.merge 的契约是冲突/push 失败会回滚，
          // 因此这里记录 failed 证据。进程崩溃时由同步引擎启动恢复逻辑改记 unknown。
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_merge_abort',
      description:
        '把主仓回滚到该任务最近一次合并的备份 ref（git reset --hard）。不可逆：调用前必须经用户明确确认并传 confirm: true，否则直接拒绝。' +
        '父任务的回滚点包含全部子任务分支（一次回滚整个交付单元）；对子任务调用拒绝 subtask_merge_via_parent。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        confirm: { type: 'boolean', description: '必须传 true：调用前已得到用户对「git reset --hard 回滚主干」的明确同意。' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const ticketId = args.ticketId as string
        try {
          await service.assertTicketProjectCaller(args.ticketId, sessionIdOf(exec, host))
        if (args.confirm !== true) {
          return json({ ok: false, error: { code: 'confirmation_required', message: 'merge_abort 会 git reset --hard 回滚主干（不可逆）：调用前必须征得用户明确同意，并传 confirm: true。' } })
        }
          const r = await service.mergeAbort(args.ticketId)
          return json({ ok: true, ...r })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_record_merge',
      description:
        '补录一次手工合并：把实际合入主干的 commit 记录到票上（写 mergedAt / mergedRev）。' +
        '用于 agent 没走 alflow_merge、直接 git merge 的情况；会校验 commit 在主干上且包含任务分支 tip（父任务还必须包含全部子任务分支，缺一条拒绝 merge_missing_child_commit），不包含则拒绝。' +
        '对子任务调用拒绝 subtask_merge_via_parent：子任务不写 mergedRev，请在父任务上补录。' +
        '合并节点子代理也可以调用；正常合并仍优先用 alflow_merge_check → alflow_merge。' +
        '【合并节点】节点子代理调用本工具返回 merge_reserved_by_host（无副作用）：合并节点由宿主执行，' +
        '子代理只需 alflow_merge_check + 验证 + 回写 verdict=pass。' +
        '#106：非 main 的节点子会话只能补录自己绑定票的合并（跨票 record_ticket_mismatch，未绑定 record_actor_unbound，已取代 round_superseded）。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        commit: { type: 'string', required: true, description: '实际合入主干的 commit SHA（merge commit 或包含任务分支的提交）' },
        summary: { type: 'string', description: '合并说明（可选）' },
        repositoryId: { type: 'string', description: 'P1-7：补录哪个仓库的合并（缺省 primary 主仓库；关联仓库填 ProjectRepositoryBinding.id）' },
      },
      output: objectOutput,
      async execute(args, exec) {
        // #54 R4：节点子会话补录合并同样由宿主 / main 执行；结构化拒绝，无副作用。
        if (await isMergeReservedForHost(sessionIdOf(exec, host), 'alflow_record_merge')) {
          return json({ ok: false, error: { code: 'merge_reserved_by_host', message: MERGE_RESERVED_BY_HOST_MESSAGE } })
        }
        try {
          const actorSessionId = sessionIdOf(exec, host)
          // #142：解析不出调用会话 → ticket_caller_unidentified。
          if (!actorSessionId) await assertTicketOwnerCaller(args.ticketId, actorSessionId)
          // 普通会话必须是这张票的 owner（ticket_not_owner）；节点子会话只能补录自己绑定票的合并（跨票 record_ticket_mismatch）。
          const gate = await gateNodeCaller(service, actorSessionId, isRegularSession, {
            verb: '补录合并',
            tools: 'alflow_record_merge',
          })
          if (gate.blocked) return json({ ok: false, error: gate.error })
          if (gate.regular) await assertTicketOwnerCaller(args.ticketId, actorSessionId)
          if (gate.binding && gate.binding.ticketId !== args.ticketId) {
            return json({
              ok: false,
              error: {
                code: 'record_ticket_mismatch',
                message: '当前会话绑定在另一张任务上，只能补录自己绑定任务的合并，不能跨票调用 alflow_record_merge。',
              },
            })
          }
          const ticket = await service.recordMerge(args.ticketId, args.commit, args.summary, args.repositoryId, {
            ...(gate.binding
              ? { actor: gate.binding.agentName, nodeId: gate.binding.nodeId, round: gate.binding.round }
              : {}),
            ...(actorSessionId ? { actorSessionId } : {}),
          })
          return json({ ok: true, ticket })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  // ── M9：workflow 编辑 ──
  tools.register(
    defineTool({
      name: 'alflow_list_roles',
      description: '列出角色（内置 + 自定义），可按 projectTypeId 筛选。建票 / 编辑流程节点时 assigneeRole 必须从这里取，不要手写。',
      parameters: {
        projectTypeId: { type: 'string', description: '项目类型 id，如 software-development' },
      },
      output: objectOutput,
      async execute(args) {
        const roles = await service.listRoles(args.projectTypeId)
        return json({
          ok: true,
          roles: roles.map((r) => ({
            role: r.role,
            label: r.label,
            description: r.description,
            projectTypeId: r.projectTypeId,
            isSystem: r.isSystem,
            aliases: r.aliases,
            permissions: r.permissions,
            ...(r.model ? { model: r.model } : {}),
          })),
        })
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_create_role',
      description: '创建一个新的自定义角色（持久化到 roles/user.json），可用于 workflow 节点的 assigneeRole。',
      parameters: {
        role: { type: 'string', description: '角色 id（小写字母/数字/下划线/短横线，如 ui_designer；留空按 label 生成）' },
        label: { type: 'string', required: true, description: '角色显示名，如「UI 设计师」' },
        projectTypeId: { type: 'string', description: '所属项目类型 id，默认 software-development' },
        description: { type: 'string', description: '职责简述' },
        aliases: { type: 'array', items: { type: 'string' }, description: '别名列表，如 ["ui", "ux"]' },
        systemPrompt: { type: 'string', required: true, description: '该角色的职责说明、工作标准与产出要求' },
        permissions: { type: 'array', items: { type: 'string' }, description: '权限标签列表（可选）' },
        provider: { type: 'string', description: '可选：专属大模型 provider id（需同时提供 model）' },
        model: { type: 'string', description: '可选：专属大模型 model id（需同时提供 provider）' },
        effort: { type: 'string', description: '可选：专属大模型思考档位（如 low / high / max）' },
      },
      output: objectOutput,
      async execute(args) {
        try {
          const model =
            args.provider && args.model
              ? { provider: String(args.provider), model: String(args.model), ...(args.effort ? { effort: String(args.effort) } : {}) }
              : undefined
          const created = await service.createRole({
            ...(args.role ? { role: String(args.role) } : {}),
            label: String(args.label ?? ''),
            projectTypeId: String(args.projectTypeId || 'software-development'),
            ...(args.description !== undefined ? { description: String(args.description) } : {}),
            ...(Array.isArray(args.aliases) ? { aliases: args.aliases.map(String) } : {}),
            systemPrompt: String(args.systemPrompt ?? ''),
            ...(Array.isArray(args.permissions) ? { permissions: args.permissions.map(String) } : {}),
            ...(model ? { model } : {}),
          })
          await options.onRolesChanged?.()
          return json({ ok: true, role: created })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_update_role',
      description: '更新一个自定义角色的属性（内置角色不可改属性，但可用 alflow_set_role_model 配模型）。',
      parameters: {
        id: { type: 'string', required: true, description: '角色 id' },
        label: { type: 'string', description: '新的显示名' },
        description: { type: 'string', description: '新的职责简述' },
        aliases: { type: 'array', items: { type: 'string' }, description: '新的别名列表' },
        systemPrompt: { type: 'string', description: '新的角色提示词' },
        permissions: { type: 'array', items: { type: 'string' }, description: '新的权限列表' },
        projectTypeId: { type: 'string', description: '新的项目类型 id' },
      },
      output: objectOutput,
      async execute(args) {
        try {
          const updated = await service.updateRole(String(args.id ?? ''), {
            ...(args.label !== undefined ? { label: String(args.label) } : {}),
            ...(args.description !== undefined ? { description: String(args.description) } : {}),
            ...(Array.isArray(args.aliases) ? { aliases: args.aliases.map(String) } : {}),
            ...(args.systemPrompt !== undefined ? { systemPrompt: String(args.systemPrompt) } : {}),
            ...(Array.isArray(args.permissions) ? { permissions: args.permissions.map(String) } : {}),
            ...(args.projectTypeId !== undefined ? { projectTypeId: String(args.projectTypeId) } : {}),
          })
          await options.onRolesChanged?.()
          return json({ ok: true, role: updated })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_delete_role',
      description: '删除一个自定义角色（内置角色不可删除）。',
      parameters: {
        id: { type: 'string', required: true, description: '角色 id' },
      },
      output: objectOutput,
      async execute(args) {
        try {
          await service.deleteRole(String(args.id ?? ''))
          await options.onRolesChanged?.()
          return json({ ok: true, deleted: String(args.id ?? '') })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_set_role_model',
      description: '给任意角色（含内置与自定义角色）配置或清空专属大模型；clear=true 时恢复跟随 DSH 默认模型。',
      parameters: {
        id: { type: 'string', required: true, description: '角色 id，如 ui_designer / developer' },
        provider: { type: 'string', description: '模型提供方 id（如 deepseek-official / glm）' },
        model: { type: 'string', description: '模型 id（如 deepseek-flash / deepseek-v4-pro）' },
        effort: { type: 'string', description: '可选：思考档位（如 low / high / max）' },
        clear: { type: 'boolean', description: 'true 时清空该角色的模型配置，恢复跟随默认' },
      },
      output: objectOutput,
      async execute(args) {
        try {
          const updated = await service.setRoleModel(
            String(args.id ?? ''),
            args.clear === true
              ? null
              : {
                  provider: String(args.provider ?? ''),
                  model: String(args.model ?? ''),
                  ...(args.effort ? { effort: String(args.effort) } : {}),
                },
          )
          return json({ ok: true, role: updated })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_validate_workflow',
      description:
        '只读校验流程模板（不写库、不需要写归属）：返回 { ok, errors, warnings, entryId, fixes }。' +
        '每条错误带 code / severity / stepId 或 edge / message / suggestion，可定位、可操作。' +
        '检查：入口唯一、可达性、正向环、自环、悬空 / 重复边、节点 id / 名称重复、保留系统态 id、角色缺失 / 非法、' +
        '用户决策节点（验收 ≤1、发版审批 ≤1、合计 ≤2，不能放入口 / 连续）、gate 必须有角色且有 reject 出边、' +
        '冗余串行纯转发节点、死胡同、完成方式缺失 / 与发版 / 待发版不匹配。' +
        'autoFix=true 时先保守自动修正（删悬空 / 自环 / 重复边、补入口 isStart、补默认完成方式、旁路纯转发节点）并返回 workflow 与 fixes。' +
        '建模板 skill 要求先调用本工具直到 ok=true，再 alflow_import_workflow / alflow_set_project_workflows。',
      parameters: {
        workflow: { type: 'json', required: true, description: '完整模板定义（同 alflow_import_workflow 的 workflow）' },
        autoFix: { type: 'boolean', description: '可选：先保守自动修正再校验并返回修正后的 workflow' },
      },
      output: objectOutput,
      async execute(args) {
        const raw = args.workflow
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return json({ ok: false, error: { code: 'invalid_workflow', message: 'workflow 必须是模板定义对象。' } })
        }
        try {
          // #161 修复：state.roles 是 SharedRoleState[]（元素是 { roles: RoleDef[] }），不是 RoleDef[]；
          // 角色表必须走角色注册表（listRoles），拿不到时传 undefined（跳过 role_unknown），绝不传空数组。
          // RoleDef 的角色 id 字段是 `role`（不是 `id`）；兼容两种形状，映射不到就不传（跳过 role_unknown）。
          const roleIds = (await service.listRoles())
            .map((role) => {
              const record = (role && typeof role === 'object' ? role : {}) as { role?: unknown; id?: unknown }
              if (typeof record.role === 'string' && record.role.trim()) return record.role.trim()
              if (typeof record.id === 'string' && record.id.trim()) return record.id.trim()
              return ''
            })
            .filter(Boolean)
          const roles = roleIds.length ? roleIds : undefined
          const def = raw as unknown as Parameters<typeof inspectWorkflow>[0]
          if (args.autoFix === true) {
            const fixed = autoFixWorkflow(def, { roles })
            const report = inspectWorkflow(fixed.workflow, { mode: 'create', roles, fixes: fixed.fixes })
            return json({ ...report, workflow: fixed.workflow })
          }
          const report = inspectWorkflow(def, { mode: 'create', roles })
          return json(report)
        } catch (error) {
          return json({ ok: false, error: { code: 'invalid_workflow', message: error instanceof Error ? error.message : String(error) } })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_delete_workflow',
      description:
        '删除本工作区的一个流程模板（#161；配额满时腾名额 / 清理不再使用的模板）。' +
        '只允许调用会话所属工作区：跨工作区拒绝且零写入；删除写项目活动并留 actorSessionId。' +
        '模板被任意项目的默认 / 登记 / 自动化引用，或仍被在途票引用时安全拒绝（409 workflow_in_use，' +
        '列出项目 / 票号与可执行动作：先改登记 / 迁票再删除）；无引用则删除并释放配额。' +
        '不需要用户确认。宿主的 alflow_edit_workflow / alflow_import_workflow 仍可随时调整模板，' +
        '删除只是配额回收；删除后终态 / 归档票的流程快照与历史保留。',
      parameters: {
        workflowId: { type: 'string', required: true, description: '要删除的模板 id（必须属于当前会话工作区）' },
        projectId: { type: 'string', description: '可选：按该项目的作用域消歧（无 workspaceId 项目用「仅本项目」作用域）' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const ctx = await callerWorkspaceContext(exec, args.projectId ? String(args.projectId) : undefined)
          service.assertCallerIdentified(ctx.actorSessionId, 'workflow')
          const scope = ctx.workspaceId
          if (!scope) {
            return json({
              ok: false,
              error: {
                code: 'workflow_scope_required',
                message: ctx.scopes.length > 1
                  ? `调用会话关联了多个工作区（${ctx.scopes.join('、')}），请传 projectId 消歧后再删除。`
                  : '无法从调用会话解析出所属工作区，不能删除模板。',
              },
            })
          }
          const { state } = await service.snapshot()
          const wf = state.workflows.find((w) => w.templateId === args.workflowId)
          if (!wf) return json({ ok: false, error: { code: 'workflow_not_found', message: `模板不存在：${args.workflowId}` } })
          if (!wf.workspaceId) {
            return json({
              ok: false,
              error: { code: 'workflow_unowned', message: `模板「${args.workflowId}」还没有工作区归属（旧全局库遗留），请先迁移 / 重新导入到本工作区后再删除；本次未做任何修改。` },
            })
          }
          if (!workflowInScope(wf, scope)) {
            return json({ ok: false, error: { code: 'workflow_other_workspace', message: `模板「${args.workflowId}」属于其它工作区，不能删除。` } })
          }
          const r = await service.deleteWorkflow(String(args.workflowId), {
            ...(ctx.actorSessionId ? { actorSessionId: ctx.actorSessionId } : {}),
            workspaceId: scope,
            actor: 'main',
          })
          return json(r)
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_get_workflow',
      description: '查看本工作区流程模板（节点、边、规则、revision）。不传 workflowId 时只列本工作区模板；编辑前先调用它拿到最新定义。模板按工作区隔离，看不到也改不了其它工作区的模板。',
      parameters: {
        workflowId: { type: 'string', description: '模板 id' },
        projectId: { type: 'string', description: '可选：按该项目的作用域查看（无 workspaceId 项目是「仅本项目」兜底作用域）' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const ctx = await callerWorkspaceContext(exec, args.projectId)
          const { state } = await service.snapshot()
          const inScope = (w: (typeof state.workflows)[number]): boolean => ctx.scopes.some((scope) => workflowInScope(w, scope))
          if (!args.workflowId) {
            return json({
              ok: true,
              ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
              workflows: state.workflows.filter(inScope).map((w) => ({
                templateId: w.templateId,
                name: w.name,
                revision: w.revision ?? 1,
                steps: w.steps.length,
                edges: w.edges.length,
                workspaceId: w.workspaceId,
              })),
            })
          }
          const w = state.workflows.find((x) => x.templateId === args.workflowId)
          if (!w) return json({ ok: false, error: { code: 'workflow_not_found', message: `模板不存在：${args.workflowId}` } })
          if (!inScope(w)) {
            return json({ ok: false, error: { code: 'workflow_other_workspace', message: `模板「${args.workflowId}」属于其它工作区，不能查看或编辑；请在本工作区导入 / 设计自己的模板。` } })
          }
          return json({ ok: true, workflow: w })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_edit_workflow',
      description:
        '编辑流程模板。operations 按顺序原子应用，任一非法整批拒绝；成功 revision+1。' +
        '操作：add_step(name, after, color, assigneeRole, gate) / rename_step(step_id, name) / update_step(step_id, fields) / ' +
        'remove_step(step_id, migrateTo?) / add_edge(from, to, rules, label, kind) / update_edge(from, to, rules, label, kind) / remove_edge(from, to) / rename_workflow(name)。' +
        'set_completion_modes(modes) 整体替换完成方式声明（[{ id, name, requiresVersion? }]；传空数组 = 不接受完成方式；不合法的声明直接拒绝）。' +
        'set_kind(kind: \'release\' | null) 设置 / 取消流程级类型（只有 release 才是发版流程；改 kind 受在途票守卫约束）。' +
        'set_builtin 仅为兼容保留（#161 起模板不再有内置保护，模板由用户与会话在初始化 / 运行中创建与调整）。' +
        '边界与导入同一口径：写入字段类型不对 / 超长 / 审计字段含控制字符 → invalid_workflow（message 带操作序号与字段）；' +
        '编辑后 steps > 200 / edges > 1000 / 整份 JSON > 1 MiB / 模板库 > 100 个或 2 MiB → workflow_too_large（配额按工作区）。只校验本次写入的字段，不重校验历史字段。' +
        'remove_step(step_id, migrateTo?)：普通节点上有在途票时自动映射到 migrateTo / 最早 forward 后继 / 最早前驱 / 新入口并刷新快照（不再卡待映射、不再需要 force）；' +
        '用户验收 / 发版审批 / 待发版 / 部署语义节点上有在途票时返回 409 protected_node_in_use（提示受影响票与处理方式）。' +
        '【#158 kind 守卫】set_kind 改变 kind（release ↔ 普通）时，模板上还有非终态票（含已归档）→ 409 workflow_kind_in_use（票不动、模板不变）；先收口这些票。' +
        '【发版审批门禁】模板上还有未获批的在途发版票（带 release.plan / 发版身份）时，不能删除 / 改写 release 审批节点、去掉 kind=release，' +
        '也不能新增绕过审批的直连边（409 release_approval_pending；force 也不放行）；' +
        '也不能给部署语义节点（evidence:\'deploy\' / deploymentScope）新增 requiresReleasePlan:true（同样 409，会掩盖部署语义）；' +
        'M3-A / M3-C：reject 边不整体豁免（只有目标在审批前 / 回滚侧才允许改 / 加），把审批前→审批后 / 部署 / 终态的边改成 reject 同样拒绝，' +
        '新增 evidence:\'deploy\' 等部署语义节点并从前置节点连入同样拒绝；待这些票获批或终态后按既定规则编辑。' +
        '【权限】本工作区内任意 AlFlow 会话都可直接编辑本工作区模板（宿主按会话解析作用域；跨工作区拒绝 workflow_other_workspace、零写入），' +
        '不再要求用户到面板确认，也不再要求模板登记在某个项目。编辑会刷新在途票快照并留 actorSessionId 痕迹。' +
        '并发：可选 expectedRevision（面板 / 会话传当前 revision）；不匹配返回 409 workflow_revision_conflict 并附当前 revision，零写入。',
      parameters: {
        workflowId: { type: 'string', required: true, description: '模板 id' },
        operations: { type: 'array', items: { type: 'json' }, required: true, description: '操作数组' },
        force: { type: 'boolean', description: '保留兼容；普通节点删除不再需要 force，受保护节点有票时 force 也不能绕过' },
        expectedRevision: { type: 'number', description: '可选：乐观锁，草稿所基于的模板 revision' },
        projectId: { type: 'string', description: '可选：按该项目的作用域消歧（无 workspaceId 项目用它定位「仅本项目」作用域）' },
      },
      output: objectOutput,
      async execute(args, exec) {
        if (!Array.isArray(args.operations) || args.operations.length === 0) {
          return json({ ok: false, error: { code: 'empty_operations', message: 'operations 不能为空。' } })
        }
        try {
          const ctx = await callerWorkspaceContext(exec, args.projectId)
          service.assertCallerIdentified(ctx.actorSessionId, 'workflow')
          const actorSessionId = ctx.actorSessionId
          const scope = ctx.workspaceId
          if (!scope) {
            return json({
              ok: false,
              error: {
                code: 'workflow_scope_required',
                message: ctx.scopes.length > 1
                  ? `调用会话关联了多个工作区（${ctx.scopes.join('、')}），请传 projectId 消歧后再编辑。`
                  : '无法从调用会话解析出所属工作区，未做任何修改；请在项目会话里打开本工作区后再编辑。',
              },
            })
          }
          const { state } = await service.snapshot()
          const existing = state.workflows.find((w) => w.templateId === args.workflowId)
          if (existing && !existing.workspaceId) {
            return json({
              ok: false,
              error: {
                code: 'workflow_unowned',
                message: `模板 ${args.workflowId} 还没有工作区归属（旧全局库遗留）。请先运行工作区迁移 / 重新导入到本工作区后再编辑；本次未做任何修改。`,
              },
            })
          }
          if (existing && !workflowInScope(existing, scope)) {
            return json({ ok: false, error: { code: 'workflow_other_workspace', message: `模板 ${args.workflowId} 属于其它工作区，不能编辑。` } })
          }
          const r = await service.editWorkflow(args.workflowId, args.operations as WorkflowOperation[], {
            force: args.force === true,
            ...(actorSessionId ? { actorSessionId } : {}),
            workspaceId: scope,
            ...(args.expectedRevision !== undefined ? { expectedRevision: Number(args.expectedRevision) } : {}),
            strict: true,
          })
          return json({ ok: true, ...r })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_import_workflow',
      description:
        '新建 / 导入流程模板（唯一入口）。传完整定义：templateId（可省，省了自动生成）、name、version、steps、edges，' +
        '可选 completionModes 声明完成方式（[{ id, name, requiresVersion? }]，如 [{ id: "released", name: "已上线", requiresVersion: true }]）。' +
        '【#161】本工作区模板库直接可写（不再需要面板确认）；新建 / 覆盖都跑机器校验（结构 + 角色绑定 + gate reject / 用户决策时机与数量 + 冗余串行 + 死胡同 + 完成方式）：' +
        '默认严格；传 autoFix=true 会先保守自动修正（删悬空 / 自环 / 重复边、补入口 isStart、补默认完成方式、旁路纯转发节点）再校验。' +
        '校验失败返回可定位的 code / message / suggestion（422，零写入）。可用 alflow_validate_workflow 先只读预览。' +
        'templateId 已存在时默认拒绝（workflow_exists）；确认整体覆盖传 overwrite: true（revision +1，返回值 message 写明 revision 变化）。' +
        'templateId 全局唯一：已属于其它工作区的 id 返回 workflow_other_workspace（403），请换一个 templateId（省略由宿主生成）；' +
        '覆盖时归属不可改，可用 expectedRevision 做乐观锁（409 workflow_revision_conflict）。' +
        '覆盖会整体替换模板，并刷新未归档在途票的流程快照；当前节点在新模板里已不存在的票会标为待映射，并在返回值 needsMapping 里列出票 id（refreshed 为刷新张数）。' +
        '覆盖导入改变 kind（release ↔ 普通）时，模板上还有非终态票（含已归档）→ 409 workflow_kind_in_use（模板不变、不写任何东西）；先收口这些票。' +
        '模板上有未获批在途发版票（带 release.plan / 发版身份）时，覆盖导入同样不得删除 / 改写 release 审批节点、去掉 kind=release 或新增绕过审批的直连边（409 release_approval_pending）；' +
        'reject 边按目标语义判断（指向审批后 / 部署 / 终态同样算绕过），新增部署语义节点（evidence:\'deploy\'）并绕过审批同样拒绝。' +
        '给部署语义节点（evidence:\'deploy\' / deploymentScope）新增 requiresReleasePlan:true 同样拒绝（409 release_approval_pending，会掩盖部署语义）。' +
        '导入边界：字段类型不对 / 审计字段（模板 id、name、version、节点 id / name / title / assigneeRole / status、边 from / to / label、完成方式 id / name）含控制字符 → invalid_workflow（message 列出具体字段）；' +
        'steps ≤ 200、edges ≤ 1000、整份 JSON ≤ 1 MiB，模板库 ≤ 100 个 且 ≤ 2 MiB（按工作区计），超限 → workflow_too_large。' +
        '任意层级出现 __proto__ / constructor / prototype 键一律拒绝（invalid_workflow）。' +
        '可选 kind:"release" 表示这是发版流程（发版票身份只认它，不认固定 templateId）。' +
        '只接受已知顶层字段（templateId / name / description / version / kind / steps / edges / completionModes），未知顶层字段丢弃并在 ignoredTopLevelFields 里列出。' +
        '传 projectId 时先校验项目存在与调用方归属，再导入并登记（setDefault=true 同时设为项目默认流程）；不传只建模板（归属当前会话所在工作区）。' +
        '【#161 权限】本工作区任意 AlFlow 会话都可直接导入 / 覆盖本工作区模板（不再需要面板确认，不再要求是某个项目的 main）；' +
        '跨工作区拒绝且零写入；新建 / 覆盖写活动并记 actorSessionId。',
      parameters: {
        workflow: {
          type: 'json',
          required: true,
          description: '模板定义：{ templateId?, name, description?, version?, kind?（"release" 才是发版流程）, steps: [...], edges: [...], completionModes? }',
        },
        projectId: { type: 'string', description: '可选：把导入的模板登记到该项目（同时用于解析所属工作区）' },
        setDefault: { type: 'boolean', description: '配合 projectId：同时设为项目默认流程' },
        overwrite: { type: 'boolean', description: 'templateId 已存在时整体覆盖（revision +1）；不传 = 撞 id 直接拒绝' },
        autoFix: { type: 'boolean', description: '保守自动修正（删悬空 / 自环 / 重复边、补入口 isStart、补默认完成方式、旁路纯转发节点）后再校验写入' },
        expectedRevision: { type: 'number', description: '可选：覆盖时的乐观锁（草稿所基于的 revision）' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const raw = args.workflow
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return json({ ok: false, error: { code: 'invalid_workflow', message: 'workflow 必须是模板定义对象。' } })
        }
        try {
          // #161：作用域解析（含 projectId 归属校验）也在 try 内——跨工作区传他人 projectId 返回结构化拒绝而非抛错。
          const ctx = await callerWorkspaceContext(exec, args.projectId)
          const actorSessionId = ctx.actorSessionId
          service.assertCallerIdentified(actorSessionId, 'import')
          const scope = ctx.workspaceId
          if (!scope) {
            return json({
              ok: false,
              error: {
                code: 'workflow_scope_required',
                message: ctx.scopes.length > 1
                  ? `调用会话关联了多个工作区（${ctx.scopes.join('、')}），请传 projectId 消歧后再导入；本次未写入。`
                  : '无法从调用会话解析出所属工作区，未写入任何模板；请在项目会话里导入，或先创建 / 打开一个项目。',
              },
            })
          }
          // #24 FR-5：先校验项目存在与调用方归属，再导入、再登记——被拒时模板不落盘。
          if (args.projectId) await service.assertProjectCaller(args.projectId, actorSessionId, 'workflow', registryWorkspaceOf(actorSessionId))
          // #161：模板归属由宿主解析的作用域写入（不接受调用方自带 workspaceId）。
          const result = await service.importWorkflow(
            raw as unknown as Parameters<WorkbenchService['importWorkflow']>[0],
            {
              overwrite: args.overwrite === true,
              ...(actorSessionId ? { actorSessionId } : {}),
              workspaceId: scope,
              ...(args.projectId ? { projectId: String(args.projectId) } : {}),
              strict: true,
              ...(args.autoFix === true ? { autoFix: true } : {}),
              ...(args.expectedRevision !== undefined ? { expectedRevision: Number(args.expectedRevision) } : {}),
            },
          )
          if (!args.projectId) return json({ ...result, ok: true })
          const { state } = await service.snapshot()
          const project = state.projects.find((p) => p.id === args.projectId)
          if (!project) return json({ ok: false, error: { code: 'project_not_found', message: `项目不存在：${args.projectId}` } })
          const workflowIds = [...new Set([...(project.workflowIds ?? []), result.templateId])]
          const updated = await service.setProjectWorkflows({
            projectId: project.id,
            workflowIds,
            ...(args.setDefault === true ? { defaultWorkflowId: result.templateId } : {}),
            actor: 'main',
            actorSessionId,
          })
          return json({ ...result, ok: true, project: { id: updated.id, defaultWorkflowId: updated.defaultWorkflowId, workflowIds: updated.workflowIds } })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_set_project_workflows',
      description:
        '登记 / 调整项目允许的流程（项目多流程）。workflowIds 是完整替换；项目默认流程始终隐含在允许集合里。' +
        '传 defaultWorkflowId 就把项目默认流程换成它（不在列表里会自动加进去）。' +
        '列表里的模板必须已经存在（先 alflow_import_workflow）。' +
        '建票只能传登记过的流程：未登记 → workflow_not_registered，模板不存在 → workflow_not_found。' +
        '【#56 不重写票】登记变更 / 切换默认流程不会改写任何在途票的流程快照；' +
        '返回 inflightOnOtherWorkflows（未归档、非终态、未合并、workflowId ≠ 新默认流程的票，按 number 升序最多 50 条，超出附 truncated:true）' +
        '与 hint。需要统一时先 alflow_suggest_workflow_migration 批量只读，再逐票 alflow_migrate_ticket_workflow。' +
        '【权限 #161】本工作区任意 AlFlow 会话 / 项目关联会话可以直接登记（不再需要面板确认）；跨工作区 / 无关项目会被拒（workflow_caller_project_mismatch / workflow_caller_unidentified）；项目活动记 actorSessionId 来源。',
      parameters: {
        projectId: { type: 'string', required: true, description: '项目 id' },
        workflowIds: { type: 'array', items: { type: 'string' }, required: true, description: '完整替换项目登记的流程 id 列表' },
        defaultWorkflowId: { type: 'string', description: '可选：把项目默认流程换成它' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const actorSessionId = sessionIdOf(exec, host)
        const workflowIds = Array.isArray(args.workflowIds) ? args.workflowIds.map((id) => String(id)) : undefined
        if (!workflowIds) {
          return json({ ok: false, error: { code: 'invalid_workflow_ids', message: 'workflowIds 必须是字符串数组。' } })
        }
        try {
          await service.assertProjectCaller(args.projectId, actorSessionId, 'workflow', registryWorkspaceOf(actorSessionId))
          const { state } = await service.snapshot()
          const projectForScope = state.projects.find((p) => p.id === args.projectId)
          if (!projectForScope) return json({ ok: false, error: { code: 'project_not_found', message: `项目不存在：${args.projectId}` } })
          const scope = projectScope(projectForScope)
          const missing = workflowIds.filter((id) => !state.workflows.some((w) => w.templateId === id))
          if (missing.length) {
            return json({ ok: false, error: { code: 'workflow_not_found', message: `流程模板不存在：${missing.join('、')}` } })
          }
          const otherScope = workflowIds.filter((id) => {
            const w = state.workflows.find((item) => item.templateId === id)
            return !!w && !workflowInScope(w, scope)
          })
          if (otherScope.length) {
            return json({ ok: false, error: { code: 'workflow_other_workspace', message: `流程模板属于其它工作区，不能登记到本项目：${otherScope.join('、')}` } })
          }
          if (args.defaultWorkflowId && !workflowIds.includes(String(args.defaultWorkflowId))) {
            return json({ ok: false, error: { code: 'workflow_not_registered', message: 'defaultWorkflowId 必须包含在 workflowIds 里。' } })
          }
          const project = await service.setProjectWorkflows({
            projectId: args.projectId,
            workflowIds,
            ...(args.defaultWorkflowId ? { defaultWorkflowId: String(args.defaultWorkflowId) } : {}),
            actor: 'main',
            actorSessionId,
          })
          const nextState = (await service.snapshot()).state
          const other = nextState.tickets
            .filter((ticket) => (
              ticket.projectId === project.id
              && !ticket.archived
              && !ticket.mergedAt
              && !isFinalStatus(ticket.status)
              && ticket.workflowId !== project.defaultWorkflowId
            ))
            .sort((left, right) => left.number - right.number)
          const inflightOnOtherWorkflows = other.slice(0, 50).map((ticket) => ({
            ticketId: ticket.id,
            number: ticket.number,
            title: ticket.title,
            workflowId: ticket.workflowId,
            status: ticket.status,
          }))
          return json({
            ok: true,
            project,
            inflightOnOtherWorkflows,
            ...(other.length > 50 ? { truncated: true } : {}),
            hint: '这些票未被改动：登记 / 切换默认流程不会重写任何票的流程快照。需要统一时先用 alflow_suggest_workflow_migration（projectId + targetWorkflowId，批量只读）看建议，再逐票调用 alflow_migrate_ticket_workflow（或 alflow_clear_needs_mapping）。',
          })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_migrate_ticket_workflow',
      description:
        '把一张在途任务迁移到项目登记的另一套流程（换流程，#33）。入参 ticketId / targetWorkflowId / targetNodeId / reason。' +
        '成功：票的流程快照（workflowId / workflowVersion / workflowSteps / workflowEdges / 完成方式声明）换成目标模板快照，' +
        '当前节点变成 targetNodeId，needsMapping 清掉，version +1；节点轮次历史、worktree、合并 / 验收 / 发布记录、' +
        '完成方式记录和旧节点名全部保留。' +
        '拒绝条件（都在写任何东西之前，票完全不变）：任务已归档（ticket_archived）/ 已是终态 done·cancelled（final_status）/ ' +
        '当前节点有未结算轮次（node_round_open，先 alflow_record_node_result 回写或 alflow_interrupt_node 中断）/ ' +
        '目标流程就是当前流程（same_workflow；重复迁移到同一流程同一节点不会产生第二条活动，同一流程内换节点用 alflow_move_ticket）/ ' +
        '目标模板不存在（workflow_not_found）/ 目标流程不是该票所在项目登记的流程（workflow_not_registered，先 alflow_set_project_workflows 登记）/ ' +
        '目标节点不在目标模板里（unknown_target）/ 目标流程 kind=release（release_workflow_migration_unsupported：发版票要用 alflow_create_ticket(version) 新建，' +
        '经过版本硬检查并取项目级发版锁，换流程迁移不经过这两步）。发版票迁出时顺带释放项目级发版锁（幂等；失败不影响迁移结果，但会在返回的 warnings 与活动流留痕，服务端终态自动释放兜底）。' +
        '#70 C（v3.2）：带 release.plan / 发版身份的票迁出、普通票迁入发版身份流程、或任何票落到审批后 / 可部署节点时，' +
        '必须先有与当前 release.plan 匹配的 approved release.approval，否则 403 release_approval_required；审批门禁节点本身与审批前节点可迁（fail-closed）。' +
        'M3-B：子任务不因 parentId 获得迁入 / 迁出豁免；部署语义节点含 evidence:\'deploy\'。' +
        'v3.6（M8）：票的当前流程快照仍带 release 审批门禁（approvalBy=user + approvalKind=release）、但尚未进入发版段 / 尚未受审批约束时，' +
        '不能迁到不含等效门禁且可走正式发布 / 部署的流程（模板含 production-deploy / production-smoke / evidence:deploy / evidence:release 等部署语义节点，或 kind=release / release-flow）的审批后 / 部署节点' +
        '（403 release_approval_required，票完全不变）；迁到该流程的审批前节点允许，但会固化 releaseApprovalRequired 意图（之后 move / record_deploy 仍受 C/D 约束）。' +
        '源快照无门禁、或目标无发布 / 部署语义时照常迁移且不置意图。' +
        '终态票默认拒绝（final_status）；确需把已完成 / 已取消的票也换到新流程时显式传 allowFinal=true：' +
        '只换流程快照（workflowId / 版本 / 节点 / 连线 / 完成方式声明），状态保持 done / cancelled，' +
        '负责角色、等待态、待办一律不动，此时 targetNodeId 可省略（传了就必须在目标模板里）。' +
        '【#56 阻塞票】blocked 票迁移后保持 blocked，按 blockedFrom 映射目标节点：省略 targetNodeId 时在目标模板找与 blockedFrom 同名的节点；' +
        '显式传 targetNodeId 时它成为新的 blockedFrom；waitReason / autoAdvance / 阻塞相关待办不动；找不到 → unknown_target；' +
        '快照写入 workflowRevision = 目标模板.revision（只前进，回退抛 snapshot_revision_regression）。' +
        '其它在途票不自动映射节点：targetNodeId 必须显式指定；先调 alflow_suggest_workflow_migration 看同名节点建议。' +
        '【权限】只有该票所在项目的 main 会话或绑定了该项目某张任务的编排会话可以迁移（workflow_caller_project_mismatch）；' +
        '工具层必传调用会话 id，解析不出即拒（workflow_caller_unidentified）；被取代轮次的会话拒绝（round_superseded）。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        targetWorkflowId: { type: 'string', required: true, description: '目标流程模板 id（必须是该票所在项目登记过的流程）' },
        targetNodeId: { type: 'string', description: '目标节点 id（必须在目标模板里）；在途票必须显式指定；blocked 票省略时按 blockedFrom 同名映射；终态票配合 allowFinal=true 时可省略' },
        allowFinal: {
          type: 'boolean',
          description: '终态票（done / cancelled）也迁移：只换流程快照，状态保持终态，此时 targetNodeId 可省略。缺省 false（终态票被拒）',
        },
        reason: { type: 'string', description: '迁移理由（写进活动流）' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const actorSessionId = sessionIdOf(exec, host)
        try {
          // 工具层必传调用会话 id：解析不出就拒，不写任何东西（#18 口径）。
          service.assertCallerIdentified(actorSessionId, 'workflow')
          // #142：迁移改写这张票的流程快照与当前节点——必须是这张票的 owner（不是同项目其它票的 owner）。
          await assertTicketOwnerCaller(String(args.ticketId ?? ''), actorSessionId)
          // #158：迁出方向——发版票换到普通流程后不再是发版票，项目级发版锁要随迁出释放
          // （否则本机不再显示持有者，但服务端锁仍挡着别的设备建发版票）。
          const before = (await service.snapshot()).state
          const previous = before.tickets.find((ticket) => ticket.id === String(args.ticketId ?? ''))
          const wasRelease = previous ? isReleaseTicket(previous, before.workflows) : false
          const { ticket, activity } = await service.migrateTicketWorkflow(
            String(args.ticketId ?? ''),
            {
              targetWorkflowId: String(args.targetWorkflowId ?? ''),
              targetNodeId: String(args.targetNodeId ?? ''),
              ...(args.allowFinal === true ? { allowFinal: true } : {}),
              ...(args.reason ? { reason: String(args.reason) } : {}),
              actor: 'main',
            },
            actorSessionId,
          )
          return json({ ok: true, ticket, activity })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_suggest_workflow_migration',
      description:
        '只读：给出把任务迁移到目标流程的节点建议（按节点 id 同名匹配，#33），不执行任何迁移、不写任何东西。' +
        '单票模式：传 ticketId + targetWorkflowId；批量模式：省略 ticketId，传 projectId + targetWorkflowId ' +
        '→ 返回 { tickets: [...], canMigrate, requiresManualTarget }（只读）。' +
        'blocked 票按 blockedFrom 匹配同名节点（迁移后保持阻塞、来源节点映射到该节点）。' +
        '目标模板里有同名节点时返回 suggestedNodeId；没有同名节点或其它系统态时 ' +
        'requiresManualTarget=true 并明确返回「需要人工指定目标节点」。' +
        'candidates 列出目标模板的全部节点，blockers 列出当前会挡住迁移的拒绝条件（归档 / 终态 / 未结算轮次 / 同流程 / 模板不存在 / 未登记 / 目标是发版流程 release_workflow_migration_unsupported）。' +
        '真正迁移用 alflow_migrate_ticket_workflow，targetNodeId 必须显式指定（blocked 票可省略，按 blockedFrom 同名映射）。' +
        '【权限】只有该票所在项目的 main 会话或绑定了该项目某张任务的编排会话可以查看（workflow_caller_project_mismatch / workflow_caller_unidentified）。',
      parameters: {
        ticketId: { type: 'string', description: '任务 id（单票模式必填；批量模式省略）' },
        projectId: { type: 'string', description: '批量模式必填：项目 id（与 targetWorkflowId 一起，省略 ticketId）' },
        targetWorkflowId: { type: 'string', required: true, description: '目标流程模板 id' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const actorSessionId = sessionIdOf(exec, host)
        try {
          service.assertCallerIdentified(actorSessionId, 'workflow')
          const targetWorkflowId = String(args.targetWorkflowId ?? '')
          const ticketId = args.ticketId ? String(args.ticketId) : ''
          if (ticketId) {
            const suggestion = await service.suggestTicketWorkflowMigration(ticketId, targetWorkflowId, actorSessionId)
            return json({ ok: true, ...suggestion })
          }
          const projectId = args.projectId ? String(args.projectId) : ''
          if (!projectId) {
            return json({
              ok: false,
              error: { code: 'invalid_arguments', message: '传 ticketId（单票模式）或 projectId（批量模式），并带 targetWorkflowId。' },
            })
          }
          const batch = await service.suggestProjectWorkflowMigration(projectId, targetWorkflowId, actorSessionId)
          return json({ ok: true, ...batch })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_clear_needs_mapping',
      description:
        '清除任务的待映射标记（#56）。入参 ticketId / to（可选目标节点 id）/ reason（必填，去空格后 5–500 字）。' +
        '传 to：仅对 needsMapping=true 的票生效（否则 422 not_needs_mapping，同一流程内换节点请用 alflow_move_ticket）；' +
        '状态边界：归档票 → 422 ticket_archived；终态票（done / cancelled）传 to → 422 final_status（不提供 allowFinal）；' +
        '传 to 还要求当前节点（blocked 票按 blockedFrom）确实不在现行模板里——节点仍在模板里（陈旧标记）→ 422 not_needs_mapping，请省略 to 只清标记或走 alflow_move_ticket；' +
        'to 必须在票所属现行模板里；采用现行模板快照（同模板 workflowRevision 只前进，回退 409 snapshot_revision_regression）、' +
        'status=to、负责角色按目标节点、needsMapping=false、version+1，并收口旧节点待办 / 重算 executionState；' +
        '活动 transition「清除待映射：X → Y；理由」。blocked 票传 to：保持 blocked，只把 blockedFrom 映射到 to（不解除阻塞）。' +
        '省略 to：若当前 status（blocked 票按 blockedFrom）在现行模板里存在 → 只清标记并写 comment 活动；不存在 → unknown_target + candidates（票不变）。' +
        '两种情况都会把同票 needs_mapping:<ticketId> 的未读 user_action_required 标已读。' +
        '票本就不待映射且省略 to → 幂等 no-op（ok:true, changed:false，不写活动）。' +
        '理由缺失或 <5 字 → 422 reason_required；目标节点不在模板里 → unknown_target + candidates。' +
        '【权限】只给该票所在项目 main 会话或绑定了该项目某张票的编排会话；节点子代理不可用。' +
        '（workflow_caller_project_mismatch / workflow_caller_unidentified / round_superseded）',
      parameters: {
        ticketId: { type: 'string', required: true, description: '待映射的任务 id' },
        to: { type: 'string', description: '可选：目标节点 id（必须在票的现行模板里）' },
        reason: { type: 'string', description: '必填：清除理由（去空格后 5–500 字）' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const actorSessionId = sessionIdOf(exec, host)
        try {
          service.assertCallerIdentified(actorSessionId, 'workflow')
          const reason = String(args.reason ?? '').trim()
          if (reason.length < 5 || reason.length > 500) {
            return json({ ok: false, error: { code: 'reason_required', message: 'reason 必填，去空格后 5–500 字。' } })
          }
          const result = await service.clearNeedsMapping({
            ticketId: String(args.ticketId ?? ''),
            ...(args.to !== undefined && String(args.to).trim() ? { to: String(args.to) } : {}),
            reason,
            actorSessionId,
            actor: 'main',
          })
          return json({ ...result })
        } catch (error) {
          const details = error instanceof ServiceError ? error.details : undefined
          return json({ ok: false, error: toError(error), ...(details ?? {}) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_record_release',
      description:
        '发版回写：给每张成员票写发布记录（版本号 + 发版票 id + 时间）——发布记录是票上的通用字段，对任何票都写；' +
        '成员票流程声明了「已上线」完成方式（completionModes 里 id=released 或 name=已上线）时再写完成方式，' +
        '没声明就只写发布记录（updated[].completionWritten=false，不算失败）。' +
        '仍在「待发版」节点的成员票迁到 done（带理由），并在发版票上写活动流；' +
        '不在「待发版」节点、也不是 done 的票返回 not_awaiting_release；' +
        '成员票必须属于发版票所在项目，跨项目的票逐条失败（member_project_mismatch），不写任何东西。' +
        '【成员只传父任务】成员传子任务 id 逐条失败 subtask_release_via_parent（附父任务 id，不自动映射）；' +
        '父任务写发布记录成功后级联给全部未归档、done 的子任务写同版本发布记录（覆盖旧记录）+ comment 活动，' +
        '子任务流程声明了 released 的同时写完成方式；返回 cascaded[]。子任务不会停在「待发版」，备货列表不含子任务。' +
        '逐票处理：单张失败不影响其它票，失败原因在 failed 里；modeId 可显式指定别的完成方式（必须是该票流程声明过的）。' +
        '同版本重跑幂等：已写过的票返回 unchanged:true、不新增活动；票上保留发布记录历史 releaseRecords（最新在前，最多 20 条），releaseRecord 是最新一条；' +
        '并发冲突的成员票返回 version_conflict，可重试（失败信息「成员票已被其它操作修改，请重试」）。' +
        '版本号不允许换行 / 控制字符（invalid_version）。' +
        '【#72 警告】发版票自身尚未 done 时仍允许回写成员票，但返回 warnings[] 并在活动流留痕：该警告不会阻止回写，请优先把发版票走完（production-smoke → done）再回写。' +
        '【权限】只有发版票所在项目的 main 会话，或绑定了发版票 / 同项目某张票的编排会话可以发起；' +
        '别的项目的 main、绑在别的项目票上的会话一律拒绝（release_caller_project_mismatch），解析不出调用会话同样拒绝（release_caller_unidentified），两种情况都不写任何东西。' +
        '发版票汇总与成员票的活动都会记来源（会话短 id / 「由绑定在 #N 的会话发起」）。',
      parameters: {
        releaseTicketId: { type: 'string', required: true, description: '发版票 id' },
        version: { type: 'string', required: true, description: '版本号，如 1.36.31' },
        ticketIds: { type: 'array', items: { type: 'string' }, required: true, description: '成员票 id 列表（必须是发版票所在项目的票）' },
        modeId: { type: 'string', description: '可选：显式指定完成方式 id；缺省取 released / 「已上线」' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const actorSessionId = sessionIdOf(exec, host)
        const ticketIds = Array.isArray(args.ticketIds) ? args.ticketIds.map((id) => String(id)) : []
        try {
          service.assertCallerIdentified(actorSessionId, 'release')
          // 被取代轮次先于归属校验拒绝（#23 / #18 既有口径）。
          await service.assertSessionNotSuperseded(actorSessionId)
          // #142：发版回写是票级写操作——只有发版票 owner 可以发起。
          await assertTicketOwnerCaller(args.releaseTicketId, actorSessionId)
          const result = await service.recordReleaseCompletion({
            releaseTicketId: args.releaseTicketId,
            version: String(args.version ?? ''),
            ticketIds,
            ...(args.modeId ? { modeId: String(args.modeId) } : {}),
            actor: 'main',
            actorSessionId,
          })
          return json({ ok: true, ...result })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_list_automations',
      description:
        '列出宿主定时任务（schedule）和本项目的绑定：名称、下次触发时间、启停状态、绑定哪套流程、最近一次投递。' +
        '宿主没有 schedule 服务时返回 supported=false。' +
        '【权限 #161】本工作区任意 AlFlow 会话 / 项目关联会话可以查看（automation_caller_project_mismatch / automation_caller_unidentified）。',
      parameters: {
        projectId: { type: 'string', required: true, description: '项目 id' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const actorSessionId = sessionIdOf(exec, host)
        try {
          await service.assertProjectCaller(args.projectId, actorSessionId, 'automation', registryWorkspaceOf(actorSessionId))
          const { state } = await service.snapshot()
          const project = state.projects.find((p) => p.id === args.projectId)
          if (!project) return json({ ok: false, error: { code: 'project_not_found', message: `项目不存在：${args.projectId}` } })
          const result = await readProjectAutomations(host, project)
          return json({ ok: true, ...result })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_bind_automation',
      description:
        '把宿主定时任务绑到项目，并声明触发后建的票用哪套流程（不传用项目默认流程）；remove=true 解绑。' +
        '启停和下次触发时间由宿主管，这里只存绑定关系（alflow_list_automations 看当前状态）。' +
        'sessionId = 项目自动化会话 id：不传则保留已有登记，否则由宿主命令从 schedule 目录 target.sessionId 回退；' +
        '目录也没给出时 sessionPending=true（绑定照存、身份不生效，首次投递后重绑即可）。传空串 sessionId="" 只清空该绑定的会话登记（绑定保留）。' +
        '【权限 #161】本工作区任意 AlFlow 会话 / 项目关联会话可以直接绑定（不再需要面板确认）；跨工作区 / 无归属项目会被拒（automation_caller_project_mismatch / automation_caller_unidentified）；项目活动记 actorSessionId 来源。',
      parameters: {
        projectId: { type: 'string', required: true, description: '项目 id' },
        scheduleId: { type: 'string', required: true, description: '宿主定时任务 id（schedule catalog 的 id）' },
        workflowId: { type: 'string', description: '触发后建票用的流程；必须是项目登记过的流程，缺省用默认流程' },
        title: { type: 'string', description: '展示名快照（可选）' },
        remove: { type: 'boolean', description: 'true = 解绑' },
        sessionId: { type: 'string', description: '项目自动化会话 id（宿主命令从 schedule 目录回退）；不传 = 保留已有 / 目录回退；空串 = 只清空会话登记' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const actorSessionId = sessionIdOf(exec, host)
        try {
          await service.assertProjectCaller(args.projectId, actorSessionId, 'automation', registryWorkspaceOf(actorSessionId))
          const project = await service.setProjectAutomation({
            projectId: args.projectId,
            scheduleId: String(args.scheduleId ?? ''),
            ...(args.workflowId ? { workflowId: String(args.workflowId) } : {}),
            ...(args.title ? { title: String(args.title) } : {}),
            ...(args.remove === true ? { remove: true } : {}),
            ...(args.sessionId !== undefined ? { sessionId: String(args.sessionId) } : {}),
            actor: 'main',
            actorSessionId,
          })
          return json({ ok: true, project: { id: project.id, automations: project.automations ?? [] } })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  // ── M10-B：项目环境 ──
  tools.register(
    defineTool({
      name: 'alflow_list_inbox',
      description:
        '查看统一消息队列。默认（不传 recipient）= 用户收件箱语义：recipient=user && status=pending && 未读，兼容旧默认；' +
        '条目带 messageType / factKey / status / resolveCondition / whatUserMustDo / action 等 canonical 字段。' +
        'recipient=main 可查 main 待处理队列（不按 read 隐藏）；recipient=log / all 仅用于排查；scope=all 才返回已关闭/历史。' +
        '默认调用绝不返回 main/log。用户待办只由条件关闭，读状态只影响未读计数。',
      parameters: {
        recipient: { type: 'string', description: 'user（默认）| main | log | all；显式 main 返回 pending main 队列' },
        scope: { type: 'string', description: 'pending（默认）| all；all 才返回已关闭/历史（排查用）' },
        unreadOnly: { type: 'boolean', description: '仅对 user 生效：默认 true 只看未读；false 返回全部 user pending' },
        projectId: { type: 'string', description: '只看某个项目的消息' },
        ticketId: { type: 'string', description: '只看某张票的消息' },
        messageType: { type: 'string', description: '按 canonical messageType 过滤' },
      },
      output: objectOutput,
      async execute(args) {
        const items = await service.listInbox({
          recipient: (args.recipient as 'user' | 'main' | 'log' | 'all' | undefined) ?? 'user',
          scope: (args.scope as 'pending' | 'all' | undefined) ?? 'pending',
          unreadOnly: args.unreadOnly !== false,
          ...(args.projectId ? { projectId: args.projectId } : {}),
          ...(args.ticketId ? { ticketId: args.ticketId } : {}),
          ...(args.messageType ? { messageType: args.messageType } : {}),
        })
        return json({ ok: true, count: items.length, inbox: items })
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_list_main_queue',
      description:
        '查看 main 待处理队列：recipient=main && status=pending，按创建时间倒序；不按 read 隐藏。' +
        '用于 result_missing / resume_blocked / child_question / effect_confirm / env_failed / env_contention / disk_usage / status_conflict / env_template_hint 等 main 承接事项；' +
        '处理完成后按 resolveCondition 关闭（或由领域事实 reconcile 自动关闭）。不新增任何审批/发送权限，未处理事项不转给用户。',
      parameters: {
        projectId: { type: 'string', description: '只看某个项目' },
        ticketId: { type: 'string', description: '只看某张票' },
        messageType: { type: 'string', description: '按 messageType 过滤' },
      },
      output: objectOutput,
      async execute(args) {
        const items = await service.listMainQueue({
          ...(args.projectId ? { projectId: args.projectId } : {}),
          ...(args.ticketId ? { ticketId: args.ticketId } : {}),
          ...(args.messageType ? { messageType: args.messageType } : {}),
        })
        return json({ ok: true, count: items.length, queue: items })
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_list_pending_results',
      description:
        '列出「子代理已经跑完 / 绑定了会话，但还没回写结果」的节点（待回写清单）。' +
        'main 收到子代理结束事件后先看这里；需要决策时优先用 alflow_orchestration_snapshot，它带 reason 和 suggestedAction。' +
        '不传 projectId 时只看当前会话所属项目；不要重复派发。',
      parameters: {
        projectId: { type: 'string', description: '只看某个项目；不传 = 当前会话所属项目' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const { state } = await service.snapshot()
        const sessionId = sessionIdOf(exec, host)
        // #163 §4.4：自动化会话缺省限定绑定项目；显式传别的项目 → 拒绝（含根会话继承的派生子代理）。
        const automation = await automationCallerOf(sessionId)
        let projectId = args.projectId
        if (automation) {
          if (projectId && projectId !== automation.projectId) {
            return automationProjectMismatch(automation.projectName)
          }
          projectId = automation.projectId
        } else if (!projectId) {
          if (sessionId) {
            // #142：按票 owner（sessionId / sessionAliases）找项目。
            const ticket = state.tickets.find((t) => !t.archived
              && (t.sessionId === sessionId || (t.sessionAliases ?? []).includes(sessionId)))
            projectId = ticket?.projectId
          }
        }
        const ticketProject = new Map(state.tickets.map((t) => [t.id, t.projectId]))
        const inProject = (x: { ticketId: string }) => !projectId || ticketProject.get(x.ticketId) === projectId
        const [allItems, allUnbound] = await Promise.all([service.listUnsettledNodeSessions(), service.listUnboundNodeSessions()])
        const items = allItems.filter(inProject)
        const unbound = allUnbound.filter(inProject)
        return json({
          ok: true,
          count: items.length + unbound.length,
          protocol: [...ORCHESTRATION_PROTOCOL],
          pending: [
            ...items.map(({ ticketId, nodeId, ref }) => ({
            ticketId,
            nodeId,
            agentName: ref.agentName,
            sessionId: ref.sessionId,
            round: ref.round,
            state: ref.state,
            bindPending: ref.bindPending,
            supersededAt: ref.supersededAt,
            startedAt: ref.startedAt,
            reason: 'unsettled' as const,
          })),
            ...unbound.map(({ ticketId, nodeId, ref }) => ({
              ticketId,
              nodeId,
              agentName: ref.agentName,
              sessionId: ref.sessionId,
              round: ref.round,
              state: ref.state ?? ('unbound' as const),
              bindPending: true,
              supersededAt: ref.supersededAt,
              startedAt: ref.startedAt,
              reason: 'unbound' as const,
            })),
          ],
        })
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_orchestration_snapshot',
      description:
        '给 main 的紧凑决策视图：列出当前卡住 / 未绑定 / 待处理的轮次，每条带 reason 和 suggestedAction。' +
        '不传 projectId 时只看当前会话所属项目；filter=all 才包含 running / orphan。' +
        '【#55】新增 queued[]：排队 / 等待中的宿主工作项（pending / leased / waiting_user），带 reason（not_current_node / waiting_env / waiting_human / concurrency_limit / rate_limited / backoff / orchestrator_unreachable / pending / executing）与 counts.queued。' +
        '【#80】concurrency_limit=本机并发达上限（gateSkip，周期自动重试；持续 >10min 写 queue-stuck）；rate_limited=账号 429 退避中（带重试时间与连续次数，3 次将熔断 blocked(waiting_host)）。' +
        '【#112】stalled[]=R1 判定应有工作项但当前没有、且不是人工门禁的票（reason 如 completed_without_advance / no_round_without_dispatch）；waiting_user[]=人工门禁票（acceptance / release / question / blocked / irreversible / env_failed），不算 stalled。' +
        '不要用它代替 alflow_read_node_session 看完整输出。',
      parameters: {
        projectId: { type: 'string', description: '只看某个项目；不传 = 当前会话所属项目' },
        filter: { type: 'string', description: 'needs_decision（默认）| all' },
        limit: { type: 'integer', description: '最多返回多少条，默认 50' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const sessionId = sessionIdOf(exec, host)
          // #163 §4.4：自动化会话缺省限定绑定项目；显式传别的项目 → 拒绝（含根会话继承的派生子代理）。
          const automation = await automationCallerOf(sessionId)
          let projectId = args.projectId
          if (automation) {
            if (projectId && projectId !== automation.projectId) {
              return automationProjectMismatch(automation.projectName)
            }
            projectId = automation.projectId
          } else if (!projectId) {
            // 默认只看当前会话对应的项目，避免 main 把别的项目的 open loops 当成自己的待办。
            if (sessionId) {
              const { state } = await service.snapshot()
              const ticket = state.tickets.find((t) => !t.archived
                && (t.sessionId === sessionId || (t.sessionAliases ?? []).includes(sessionId)))
              projectId = ticket?.projectId
            }
          }
          const r = await service.orchestrationSnapshot({
            ...(projectId ? { projectId } : {}),
            filter: args.filter === 'all' ? 'all' : 'needs_decision',
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          })
          return json({ ok: true, ...r })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_query_events',
      description:
        '按票 / 节点 / 类型 / 时间查询活动事件（activity + inbox），给 main 做审计和下钻。' +
        '绑定在任务节点上的子会话也可调用（只读），但只能看本票；其它未绑定会话不可用。' +
        '返回紧凑事件，不读原始会话日志；需要完整输出时再用 alflow_read_node_session。',
      parameters: {
        ticketId: { type: 'string', description: '任务 id' },
        nodeId: { type: 'string', description: '节点 id' },
        type: { type: 'string', description: '活动类型，如 dispatch / result / transition / comment / user_action_required' },
        since: { type: 'integer', description: '只看这个时间之后的事件（毫秒时间戳）' },
        limit: { type: 'integer', description: '最多返回多少条，默认 50' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const actorSessionId = sessionIdOf(exec, host)
          // #163 §4.4：自动化会话必须带 ticketId，且票属绑定项目（不允许全库扫）；其余一律拒绝。
          const automation = await automationCallerOf(actorSessionId)
          if (automation) {
            const { state } = await service.snapshot()
            const ticket = args.ticketId ? state.tickets.find((t) => t.id === args.ticketId) : undefined
            if (!args.ticketId || !ticket || ticket.projectId !== automation.projectId) {
              return automationProjectMismatch(automation.projectName)
            }
            const r = await service.queryEvents({
              ticketId: args.ticketId,
              ...(args.nodeId ? { nodeId: args.nodeId } : {}),
              ...(args.type ? { type: args.type } : {}),
              ...(args.since !== undefined ? { since: args.since } : {}),
              ...(args.limit !== undefined ? { limit: args.limit } : {}),
            })
            return json({ ok: true, ...r })
          }
          // #142：活动查询是只读工具——普通会话（含非 owner）可以读任意票事件；绑定在节点上的子会话仅限本票。
          const binding = await service.sessionRoundBinding(actorSessionId)
          let ticketId = args.ticketId
          if (binding) {
            if (ticketId && ticketId !== binding.ticketId) {
              return json({ ok: false, error: { code: 'events_ticket_mismatch', message: '节点子代理只能查询本票的活动事件。' } })
            }
            ticketId = binding.ticketId
          }
          const r = await service.queryEvents({
            ...(ticketId ? { ticketId } : {}),
            ...(args.nodeId ? { nodeId: args.nodeId } : {}),
            ...(args.type ? { type: args.type } : {}),
            ...(args.since !== undefined ? { since: args.since } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          })
          return json({ ok: true, ...r })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_mark_inbox_read',
      description:
        '只标记 recipient=main 消息的本地内部 read 记账（传 ids，或 all=true 标全部 main 消息）；' +
        '不能修改 user 消息（用户已读只来自用户渠道；传 user id 会返回 rejected 且不生效），也不改 log 或任何 status。' +
        'main 队列不按 read 隐藏，未处理项请按条件关闭。',
      parameters: {
        ids: { type: 'array', items: { type: 'string' }, description: '要标已读的事件 id 列表' },
        all: { type: 'boolean', description: 'true = 全部标已读' },
      },
      output: objectOutput,
      async execute(args) {
        try {
          const r = await service.markInboxRead(args.all === true ? 'all' : (args.ids ?? []))
          return json({
            ok: true,
            ...r,
            note: r.rejected > 0 ? '部分 id 不是 main 消息（user/log），已拒绝修改；用户已读只能由用户渠道触发。' : '仅 main 本地 read 记账；未处理事项仍保留在 main 队列。',
          })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_set_project_env',
      description:
        '设置项目的环境初始化命令（每条一个 shell 行，在 worktree 里顺序执行，单条超时 10 分钟）。' +
        '命令在下次「准备环境」时运行，per-worktree 完成标记，命令或 lockfile 变化会重跑。' +
        '【#161】本工作区环境配置由会话直接写入并留 actorSessionId 痕迹，不再要求用户到面板二次确认；跨工作区拒绝。',
      parameters: {
        projectId: { type: 'string', required: true, description: '项目 id' },
        setupCommands: { type: 'array', items: { type: 'string' }, required: true, description: '命令列表；空数组表示清除' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const actorSessionId = sessionIdOf(exec, host)
          await service.assertProjectCaller(String(args.projectId), actorSessionId, 'workflow', registryWorkspaceOf(actorSessionId))
          const project = await service.updateProject({
            id: args.projectId,
            setupCommands: args.setupCommands,
            ...(actorSessionId ? { actorSessionId } : {}),
          })
          return json({ ok: true, project: { id: project.id, name: project.name, setupCommands: project.setupCommands } })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_list_env_secrets',
      description:
        '列出项目 secrets 的 key（不含值）。值不会出现在任何工具返回或日志里。' +
        '【权限 #161】本工作区任意 AlFlow 会话 / 项目关联会话可以查看（只返回 key，不含值）；按工作区隔离，跨工作区 / 解析不出 / 归档项目会被拒（secret_caller_project_mismatch / secret_caller_unidentified / project_archived）。同一工作区成员资格即 secrets 信任边界（dutybot 等工作区会话也可用）。',
      parameters: {
        projectId: { type: 'string', required: true, description: '项目 id' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const actorSessionId = sessionIdOf(exec, host)
        try {
          // #78：工具层先解析调用方（解析不出即拒，不落回宿主无会话路径），再交给 service 按目标项目校验归属。
          service.assertCallerIdentified(actorSessionId, 'secret')
          const keys = await service.listSecretKeys(args.projectId, actorSessionId)
          return json({ ok: true, keys })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_set_env_secret',
      description:
        '设置项目的一个 secret（写入 worktree/.env 与 setup 子进程环境）。值会经过本会话上下文，敏感值建议让用户在工作台 UI 里填。' +
        '返回只含 key 列表，值不出现在返回、活动流、日志里。同步启用后 secret 默认只给 host；只有 ALFLOW_AGENT_SAFE_ 开头才进入 Agent 环境，ALFLOW_HOST_ONLY_ 永远只给 host 发布 runner。' +
        '【权限 #161】本工作区任意 AlFlow 会话 / 项目关联会话可以写入（值不回显）；按工作区隔离，跨工作区 / 解析不出 / 归档项目会被拒（secret_caller_project_mismatch / secret_caller_unidentified / project_archived）。同一工作区成员资格即 secrets 信任边界（dutybot 等工作区会话也可用）。',
      parameters: {
        projectId: { type: 'string', required: true, description: '项目 id' },
        key: { type: 'string', required: true, description: 'secret key（字母数字下划线）' },
        value: { type: 'string', required: true, description: 'secret 值' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const actorSessionId = sessionIdOf(exec, host)
        try {
          service.assertCallerIdentified(actorSessionId, 'secret')
          const r = await service.setEnvSecrets(args.projectId, { [args.key]: args.value }, 'main', actorSessionId)
          return json({ ok: true, keys: r.keys, activity: r.activity })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_delete_env_secret',
      description:
        '删除项目的一个 secret（下次准备环境时 .env 不再包含它）。返回只含 key 列表。' +
        '【权限 #161】本工作区任意 AlFlow 会话 / 项目关联会话可以删除；按工作区隔离，跨工作区 / 解析不出 / 归档项目会被拒（secret_caller_project_mismatch / secret_caller_unidentified / project_archived）。同一工作区成员资格即 secrets 信任边界（dutybot 等工作区会话也可用）。',
      parameters: {
        projectId: { type: 'string', required: true, description: '项目 id' },
        key: { type: 'string', required: true, description: '要删除的 secret key' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const actorSessionId = sessionIdOf(exec, host)
        try {
          service.assertCallerIdentified(actorSessionId, 'secret')
          const r = await service.setEnvSecrets(args.projectId, { [args.key]: null }, 'main', actorSessionId)
          return json({ ok: true, keys: r.keys, activity: r.activity })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_export_secrets',
      description:
        '用用户提供的 passphrase 把项目 secrets 加密导出为本机文件（AES-256-GCM + scrypt）。明文值不进同步服务、活动或返回值。' +
        '【权限 #161】本工作区任意 AlFlow 会话 / 项目关联会话可以导出（加密落盘，密文不含明文、值不回显）；按工作区隔离，跨工作区 / 解析不出 / 归档项目会被拒（secret_caller_project_mismatch / secret_caller_unidentified / project_archived），拒绝时不生成文件。同一工作区成员资格即 secrets 信任边界（dutybot 等工作区会话也可用）。导出路径由服务生成，不接受调用方指定。',
      parameters: {
        projectId: { type: 'string', required: true },
        passphrase: { type: 'string', required: true, description: '用户私密 passphrase；不要写入项目或日志' },
      },
      output: objectOutput,
      async execute(args, exec) {
        const actorSessionId = sessionIdOf(exec, host)
        try {
          service.assertCallerIdentified(actorSessionId, 'secret')
          return json({ ok: true, ...(await service.exportSecrets(args.projectId as string, args.passphrase as string, actorSessionId)) })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_import_secrets',
      description:
        '解密 AlFlow secrets 导出文件并写入本机项目 secrets。只接受本机绝对路径与正确 passphrase；不返回任何密钥值。' +
        '【权限 #161】解密后按文件内 projectId 校验：本工作区任意 AlFlow 会话 / 项目关联会话可以导入；按工作区隔离，跨工作区 / 解析不出 / 归档项目会被拒（secret_caller_project_mismatch / secret_caller_unidentified / project_archived），拒绝时不写入、不产生活动。同一工作区成员资格即 secrets 信任边界（dutybot 等工作区会话也可用）。',
      parameters: {
        file: { type: 'string', required: true, description: '本机加密文件绝对路径' },
        passphrase: { type: 'string', required: true },
      },
      output: objectOutput,
      async execute(args, exec) {
        const actorSessionId = sessionIdOf(exec, host)
        try {
          service.assertCallerIdentified(actorSessionId, 'secret')
          return json({ ok: true, ...(await service.importSecrets(args.file as string, args.passphrase as string, 'main', actorSessionId)) })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  // ── M13：测试环境租约 ──
  tools.register(
    defineTool({
      name: 'alflow_set_env_template',
      description:
        '设置项目的测试环境模板：portPool（端口池）/ services（要端口的服务：start + health）/ db（每票独立库：command 或 sqlite）/ ' +
        'device（kind: mumu / real / avd / ios-simulator / none；可以直接写连接参数，也可以只写 deviceId 引用 alflow_register_device 登记的设备；' +
        'mumu / avd / ios 的 shared=false 表示每票 clone / 只读实例，true/缺省表示复用）/ online（线上环境，排队独占）。' +
        '传 ticketId 时只覆盖该任务当前设备上的验收环境，未填字段继续继承项目模板；同项目不同任务可分别运行官网、移动端或服务端预览。' +
        '声明「本票无验收预览」只能在任务级覆盖写：传 ticketId 时用 { services: [], device: { kind: "none" } }（显式空 services 盖掉项目模板，requiresPreview 节点不再部署预览，改做替代验证）；任务级单独 { services: [] } 仍被拒绝（empty_env_override）。' +
        '项目级模板不接受显式 services: []（免得整个项目被判成无验收预览）——要清空项目模板请显式传 {}。' +
        '传 ticketId 时任务必须属于 projectId 且未归档；解析后没有任何有效字段的模板会被拒绝——要继承请省略该字段，要清空覆盖请显式传 {}。' +
        '【#161】本工作区项目级环境模板由会话直接写入并留 actorSessionId 痕迹，不再要求用户到面板确认；跨工作区拒绝。',
      parameters: {
        projectId: { type: 'string', required: true, description: '项目 id' },
        ticketId: { type: 'string', description: '可选：只覆盖这张任务在本机使用的环境模板' },
        template: { type: 'json', required: true, description: 'EnvTemplate 对象；传 {} 表示清空' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const actorSessionId = sessionIdOf(exec, host)
          if (!args.ticketId) {
            await service.assertProjectCaller(String(args.projectId), actorSessionId, 'workflow', registryWorkspaceOf(actorSessionId))
          }
          if (args.ticketId) {
            // #142：任务级 envOverride 会改变该票的验收环境——必须是这张票的 owner。
            await assertTicketOwnerCaller(String(args.ticketId), sessionIdOf(exec, host))
            // #9 P3-2：带上 projectId 让服务层校验归属（别项目的票 / 归档票直接拒写）。
            const ticket = await service.setTicketEnvTemplate(String(args.ticketId), args.template, 'main', {
              ...(args.projectId ? { projectId: String(args.projectId) } : {}),
            })
            return json({
              ok: true,
              ticket: {
                id: ticket.id,
                number: ticket.number,
                title: ticket.title,
                envOverride: ticket.envOverride ?? null,
              },
            })
          }
          // #161：项目级环境模板属于本工作区配置，会话直接写入并留痕（不再返回 host_confirmation_required）。
          const project = await service.setProjectEnvTemplate(String(args.projectId), args.template, 'main', {
            ...(actorSessionId ? { actorSessionId } : {}),
          })
          return json({
            ok: true,
            project: {
              id: project.id,
              name: project.name,
              envTemplate: project.envTemplate ?? null,
            },
          })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  // ── 交付配置与验证 ──
  tools.register(
    defineTool({
      name: 'alflow_get_project_delivery',
      description: '读取项目的交付配置：项目类型（web/app/backend/library/other）、部署目标、构建信息。只返回配置，不返回 secret 值。',
      parameters: {
        projectId: { type: 'string', required: true, description: '项目 id' },
      },
      output: objectOutput,
      async execute(args) {
        try {
          const { state } = await service.snapshot()
          const project = state.projects.find((p) => p.id === args.projectId)
          if (!project) return json({ ok: false, error: { code: 'project_not_found', message: '项目不存在。' } })
          const delivery = project.delivery
          const safe = delivery
            ? {
                ...delivery,
                targets: delivery.targets.map((target) =>
                  target.environment === 'production'
                    ? {
                        ...target,
                        deployCommand: target.deployCommand ? '[host-only]' : undefined,
                        publishCommand: target.publishCommand ? '[host-only]' : undefined,
                        rollbackCommand: target.rollbackCommand ? '[host-only]' : undefined,
                      }
                    : target,
                ),
              }
            : null
          return json({ ok: true, delivery: safe })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_set_project_delivery',
      description:
        '设置项目的交付配置：targets（预上线 / 生产 / 真机 / 模拟器等目标）、build（构建命令 / 产物 / manifest）。' +
        'deliverables 和 projectType 由 targets 自动推导，不需要单独传。' +
        '目标里的 authSecret 只填 secret 的引用名（值在 Secrets 里），绝不要把密码 / 私钥写进配置。' +
        'web/backend 目标用 url + healthPath + versionPath；Android 目标用 deviceSerial（adb serial）+ installCommand + versionCommand + packageName；' +
        'iOS 目标把 UDID 填到 deviceSerial，installCommand / versionCommand 用 xcrun simctl 命令。' +
        '【#158 releaseCheck】建发版票版本硬检查的来源：releaseCheck:{repositoryId?,versionPath?,updateFeedUrl?}（都可选；' +
        'repositoryId 必须是项目已关联且本地路径就绪的仓库 id；versionPath 缺省 package.json；updateFeedUrl 缺省公网更新源，只接受 https://）。' +
        '更新 targets / build 时省略 releaseCheck 会保留已有配置；要清除请显式传 releaseCheck:null（传 {} 也清除）。' +
        '设置后任务详情会显示交付状态条；再用 alflow_verify_delivery 做机器验证。',
      parameters: {
        projectId: { type: 'string', required: true, description: '项目 id' },
        config: { type: 'json', required: true, description: 'ProjectDeliveryConfig（targets / build / buildProfiles / releaseCheck）；传 null 清空' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const actorSessionId = sessionIdOf(exec, host)
          await service.assertProjectCaller(String(args.projectId), actorSessionId, 'workflow', registryWorkspaceOf(actorSessionId))
          const project = await service.setProjectDelivery(args.projectId, args.config, 'main', { ...(actorSessionId ? { actorSessionId } : {}) })
          return json({ ok: true, delivery: project.delivery ?? null })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_prepare_release',
      description:
        '在“发布准备”节点构建 production buildProfile、生成 ReleasePlan 并记录服务器 commit / App version / hash / 渠道。' +
        '只准备计划，不执行真实服务器部署，不发布 App；默认需要通过的测试服务器回归，main 可填写 overrideReason 在掌握用户授权和证据后代为覆盖。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        overrideReason: { type: 'string', description: '仅 main：测试服务器回归尚未通过但已决定准备正式计划时填写，写清用户要求、已知风险和依据。' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          // #105 H2：归属校验先于 overrideReason；拒绝时不生成 ReleasePlan。
          await service.assertTicketProjectCaller(args.ticketId, sessionIdOf(exec, host))
          const ticket = await service.prepareReleasePlan(args.ticketId, 'main', {
            ...(args.overrideReason ? { mainOverrideReason: args.overrideReason } : {}),
          })
          return json({ ok: true, ticket, release: ticket.release ?? null })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_execute_release',
      description:
        '执行已经由用户本人批准的 ReleasePlan。host 发布器逐个目标更新真实服务器 / App 渠道；Agent 不能伪造审批，' +
        '也不能把商店 submitted 或外部 waiting 状态当成 live。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          const ticketId = args.ticketId as string
          // #105 H2：拒绝发生在发布器 / 副作用登记之前。
          await service.assertTicketProjectCaller(ticketId, sessionIdOf(exec, host))
          const effects = new Map<string, string>()
          const ticket = await service.executeProductionRelease(ticketId, 'agent-requested-host-broker', {
            beforeTarget: async ({ projectId, planHash, commit, target }) => {
            },
            afterTarget: async ({ targetId, status }) => {
            },
          })
          return json({ ok: true, ticket, release: ticket.release ?? null })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_revert_merge',
      description:
        '在“撤销合并”恢复节点，用 git revert 撤销已进入共享 main 的 merge commit 并推送；' +
        '禁止 reset 公共 main。成功后仍应转入 blocked 并关联 hotfix。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        reason: { type: 'string', required: true, description: '撤销合并原因' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          await service.assertTicketProjectCaller(args.ticketId, sessionIdOf(exec, host))
          const r = await service.revertMergedCommit(args.ticketId, args.reason, 'main')
          return json({ ok: true, ...r })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_rollback_release',
      description:
        '在“回滚正式发布”恢复节点，由 host 逐目标执行 rollbackCommand。服务器必须回滚并复验；' +
        'App 无可靠安装回滚时标 unsupported，只能暂停分发 / 功能开关 / 新版本修复。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        reason: { type: 'string', required: true, description: '正式发布回滚原因' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          await service.assertTicketProjectCaller(args.ticketId, sessionIdOf(exec, host))
          const ticket = await service.rollbackProductionRelease(args.ticketId, args.reason, 'main')
          return json({ ok: true, ticket, rollback: ticket.release?.rollback ?? null })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_record_build',
      description:
        '构建完成后记录 commit / 版本 / APK hash 到 build/alflow-build-manifest.json。部署前调用；' +
        'verifyDelivery 会用安装包 hash 反查这个清单，判断设备上的包是否包含本任务。' +
        'artifactPath 不填用项目 build.artifact；versionName / versionCode 可选，填了还能用于版本号反查。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        artifactPath: { type: 'string', description: '构建产物（相对 worktree）；不填用 build.artifact' },
        versionName: { type: 'string', description: '可选，APK versionName' },
        versionCode: { type: 'string', description: '可选，APK versionCode' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          await service.assertTicketProjectCaller(args.ticketId, sessionIdOf(exec, host))
          const r = await service.recordBuild(
            args.ticketId,
            {
              ...(typeof args.artifactPath === 'string' && args.artifactPath ? { artifactPath: args.artifactPath } : {}),
              ...(typeof args.versionName === 'string' && args.versionName ? { versionName: args.versionName } : {}),
              ...(typeof args.versionCode === 'string' && args.versionCode ? { versionCode: args.versionCode } : {}),
            },
            'main',
          )
          return json({ ok: true, ...r })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_verify_delivery',
      description:
        '机器验证任务的交付状态并写回 ticket.delivery：代码是否合入主干、预上线 / 生产的健康检查与版本、' +
        '真机 / 模拟器安装包 hash（反查 build/alflow-build-manifest.json 的 commit）。' +
        '只读取证，不改工作区；没有证据的目标保持 unverified，不会伪装成已验证。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          await service.assertTicketProjectCaller(args.ticketId, sessionIdOf(exec, host))
          const ticket = await service.verifyTicketDelivery(args.ticketId, { actor: 'main' })
          return json({ ok: true, delivery: ticket.delivery ?? null })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_deploy_preview',
      description:
        '从工单 worktree 的当前 HEAD 部署分支验收预览：执行项目构建配置、启动独立端口 / 数据库 / 可选设备，' +
        '并记录实际 commit。进入显式声明 requiresPreview=true 的节点后工作台会自动部署；主会话和需要验收预览的节点子会话也可手动重试。该工具本身只准备预览；main 需要代表用户验收时应走 alflow_move_ticket + overrideReason，且不会因此自动合并代码。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        device: { type: 'string', description: '可选：mumu | real | avd | ios-simulator | none；不填使用项目测试环境模板' },
      },
      output: objectOutput,
      async execute(args, exec) {
        // B3 同类：带 host 解析真实调用方；解析不出即拒（fail-closed），不能因为票当前节点
        // 声明了 requiresPreview 就放任何身份不明的调用去触发预览部署。
        const sessionId = sessionIdOf(exec, host)
        if (!sessionId) {
          return json({ ok: false, error: { code: 'preview_caller_unidentified', message: '无法确认调用会话，不能触发验收预览；请在票 owner 会话或绑定在本票当前节点的子会话里调用。' } })
        }
        // #105 H2：main 分支不再用全局 mainSessions / isRegularSession，改为按票所属项目归属判定；
        // 当前节点子会话分支保留（仅本票当前节点、requiresPreview、未取代）。跨项目调用方 → mismatch。
        const { state } = await service.snapshot()
        const ticket = state.tickets.find((t) => t.id === args.ticketId)
        if (!ticket) {
          return json({ ok: false, error: { code: 'ticket_not_found', message: '任务不存在。' } })
        }
        const step = findStep(ticket.workflowSteps, ticket.status)
        // 低-2（代码审查 r4）：与 ticket / step 用同一次快照判定，避免两次快照之间状态变化导致不同源。
        const binding = service.sessionRoundBindingInState(state, sessionId)
        const isCurrentNodeChild =
          !!binding && binding.ticketId === ticket.id && binding.nodeId === ticket.status && !binding.superseded
        let isMain = false
        if (isCurrentNodeChild) {
          if (step?.requiresPreview !== true) {
            return json({ ok: false, error: { code: 'preview_node_only', message: '节点子代理只能在需要验收预览的节点（如功能测试）调用该工具。' } })
          }
        } else {
          try {
            await service.assertTicketProjectCaller(args.ticketId, sessionId)
            isMain = true
          } catch (error) {
            // 跨项目 main / 绑票会话 / 节点子会话 → ticket_caller_project_mismatch；
            // 未绑定 / 同项目非当前节点会话保留既有 preview_node_only 语义。
            if ((await service.ticketCallerAssociation(args.ticketId, sessionId)) === 'other-project') {
              return json({ ok: false, error: { code: 'ticket_caller_project_mismatch', message: '只有该票的 owner 会话，或绑定了该项目某张任务的编排会话可以执行；当前会话不属于该项目。' } })
            }
            return json({ ok: false, error: { code: 'preview_node_only', message: '节点子代理只能在需要验收预览的节点（如功能测试）调用该工具。' } })
          }
        }
        const device = args.device as string | undefined
        if (
          device !== undefined &&
          device !== 'mumu' &&
          device !== 'real' &&
          device !== 'avd' &&
          device !== 'ios-simulator' &&
          device !== 'none'
        ) {
          return json({ ok: false, error: { code: 'invalid_device', message: 'device 只能是 mumu / real / avd / ios-simulator / none。' } })
        }
        try {
          const r = await service.deployPreview(args.ticketId, {
            actor: isMain ? 'main' : 'preview-node',
            ...(device ? { device: device as 'mumu' | 'real' | 'avd' | 'ios-simulator' | 'none' } : {}),
          })
          return json({ ok: true, reused: r.reused, waiting: r.waiting, queue: r.queue ?? [], run: r.run ?? null, env: r.ticket.env ?? null })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_acquire_env',
      description:
        '为任务申请测试环境（端口号隔离 + 每票独立库 + 设备：MuMu / AVD 默认复用已注册实例、iOS 模拟器按 UDID 启动；真机 / 线上排队独占）。' +
        '返回 lease：服务端口、独立库名、设备 serial / udid、线上环境；waiting=true 表示在排队（真机被别的票占着，或真机当前离线），' +
        '排队期间不占端口也不建库，资源空出来 / 真机连上后 host 会自动放行并记一条 env_ready 收件箱事件。幂等：已有环境时直接返回。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        device: { type: 'string', description: 'mumu | real | avd | ios-simulator | none；不填按项目模板的 device.kind。模板配了设备时可以按票切换' },
        online: { type: 'boolean', description: '是否要连线上环境（排队独占）；默认 false' },
      },
      output: objectOutput,
      async execute(args, exec) {
        // #105 H2：归属校验先于设备校验 / 端口占用 / 排队 / 建库；拒绝不申请环境。
        try {
          await service.assertTicketProjectCaller(args.ticketId, sessionIdOf(exec, host))
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
        const device = args.device as string | undefined
        if (device !== undefined && device !== 'mumu' && device !== 'real' && device !== 'avd' && device !== 'ios-simulator' && device !== 'none') {
          return json({ ok: false, error: { code: 'invalid_device', message: 'device 只能是 mumu / real / avd / ios-simulator / none。' } })
        }
        try {
          const r = await service.acquireEnv(args.ticketId, {
            ...(device ? { device: device as 'mumu' | 'real' | 'avd' | 'ios-simulator' | 'none' } : {}),
            online: args.online === true,
            actor: 'main',
          })
          return json({ ok: true, waiting: r.waiting, lease: r.lease, queue: r.queue ?? [], ticketId: r.ticket.id, number: r.ticket.number })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_release_env',
      description:
        '释放任务的测试环境：停服务 → 清 adb reverse → 关闭/删除非共享的 MuMu / AVD / iOS 实例 → 删独立库。' +
        '共享实例保留；只删这张票自己建的资源，不动项目基线实例、真机上的 App 和线上环境。幂等。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
      },
      output: objectOutput,
      async execute(args, exec) {
        try {
          await service.assertTicketProjectCaller(args.ticketId, sessionIdOf(exec, host))
          const r = await service.releaseEnv(args.ticketId, { actor: 'main' })
          return json({ ok: r.ok, released: r.released, steps: r.steps, ...(r.error ? { error: r.error } : {}) })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_env_status',
      description:
        '查看测试环境：端口池占用、设备 / 线上的持有者与排队队列、各任务租约（端口 / 库 / 设备 / 线上 / 排队 / 错误）。' +
        '传 ticketId 时附带该任务的完整租约（含步骤日志）、previewOverrideCount（本票预览类 main override 次数；≥2 提示环境模板可能配错）' +
        '与 preview.staleRepositories（逐仓库滞后的 repositoryId 列表）。' +
        '声明无验收预览的票（有效模板无服务 / 库 / 设备 / 线上）没有 preview，也不需要部署预览。',
      parameters: {
        projectId: { type: 'string', description: '项目 id；不填看全部' },
        ticketId: { type: 'string', description: '任务 id；要看某张票的完整租约时传' },
      },
      output: objectOutput,
      async execute(args) {
        try {
          const status = await service.envStatus({ ...(args.projectId ? { projectId: args.projectId } : {}), ...(args.ticketId ? { ticketId: args.ticketId } : {}) })
          return json({ ok: true, ...status })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_register_device',
      description:
        '登记一台设备到设备表（真机 / MuMu / AVD / iOS 模拟器）。登记一次即可，之后模板用 device.deviceId 引用。' +
        'kind=real：serial 可省略（申请时自动发现第一台 USB/Wi-Fi ADB）；kind=mumu：instanceIndex；' +
        'kind=avd：avdName（emulator -list-avds 里的名字）；kind=ios-simulator：udid（xcrun simctl list devices 里的 UDID）。' +
        'shared=true/缺省=复用已注册实例；false=每票 clone/只读实例。iOS 用 appPath + bundleId；Android 用 apk + packageName。',
      parameters: {
        kind: { type: 'string', required: true, description: 'real | mumu | avd | ios-simulator' },
        id: { type: 'string', description: '可选，自定义设备 id；不填自动生成' },
        label: { type: 'string', description: '显示名' },
        serial: { type: 'string', description: 'adb serial（real / mumu / avd）' },
        instanceIndex: { type: 'number', description: 'MuMu 实例 index' },
        avdName: { type: 'string', description: 'AVD 名称' },
        udid: { type: 'string', description: 'iOS 模拟器 UDID' },
        adbPort: { type: 'number', description: 'adb 端口（可选）' },
        shared: { type: 'boolean', description: 'true/缺省=复用；false=每票 clone/只读' },
        packageName: { type: 'string', description: 'Android 包名' },
        apk: { type: 'string', description: 'Android APK（相对 worktree）' },
        appPath: { type: 'string', description: 'iOS .app（相对 worktree）' },
        bundleId: { type: 'string', description: 'iOS bundle id' },
      },
      output: objectOutput,
      async execute(args) {
        try {
          const device = await service.registerDevice({
            kind: args.kind as 'real' | 'mumu' | 'avd' | 'ios-simulator',
            ...(typeof args.id === 'string' && args.id ? { id: args.id } : {}),
            ...(typeof args.label === 'string' && args.label ? { label: args.label } : {}),
            ...(typeof args.serial === 'string' && args.serial ? { serial: args.serial } : {}),
            ...(typeof args.instanceIndex === 'number' ? { instanceIndex: args.instanceIndex } : {}),
            ...(typeof args.avdName === 'string' && args.avdName ? { avdName: args.avdName } : {}),
            ...(typeof args.udid === 'string' && args.udid ? { udid: args.udid } : {}),
            ...(typeof args.adbPort === 'number' ? { adbPort: args.adbPort } : {}),
            ...(typeof args.shared === 'boolean' ? { shared: args.shared } : {}),
            ...(typeof args.packageName === 'string' && args.packageName ? { packageName: args.packageName } : {}),
            ...(typeof args.apk === 'string' && args.apk ? { apk: args.apk } : {}),
            ...(typeof args.appPath === 'string' && args.appPath ? { appPath: args.appPath } : {}),
            ...(typeof args.bundleId === 'string' && args.bundleId ? { bundleId: args.bundleId } : {}),
          })
          return json({ ok: true, device })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_probe_runtime',
      description:
        '只读探测当前设备的 DSH 工作台运行时：profile 模式（generation / legacy）、磁盘安装版本、当前进程运行版本、profile 依赖钉、最近更新错误。' +
        '设备 / 安装 / 自动更新 / 重启类节点开工前先调用；传 ticketId 时把快照写入该票的 taskBrief.runtime（需要票 owner 权限）。' +
        '跨设备任务必须在目标设备上调用，不能用本机结果冒充目标设备。',
      parameters: {
        ticketId: { type: 'string', description: '可选，任务 id；传入时把快照写入该票的 taskBrief.runtime' },
      },
      output: objectOutput,
      async execute(args, exec) {
        if (!options.runtimeProbe) {
          return json({ ok: false, error: { code: 'runtime_probe_unavailable', message: '当前宿主没有接入运行时探测。' } })
        }
        try {
          const runtime = await options.runtimeProbe()
          if (args.ticketId) {
            await service.assertTicketProjectCaller(args.ticketId, sessionIdOf(exec, host, { resolveRoot: true }))
            await service.updateTaskContext(args.ticketId, { brief: { runtime } }, 'main')
          }
          return json({ ok: true, runtime })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_list_devices',
      description: '查看设备表里已登记的设备（真机 / MuMu / AVD / iOS 模拟器），含在线状态与最后在线时间。',
      parameters: {},
      output: objectOutput,
      async execute() {
        try {
          return json({ ok: true, devices: await service.listDevices() })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_remove_device',
      description: '从设备表移除一台设备。不会关停正在运行的实例，也不会卸载 App。',
      parameters: {
        id: { type: 'string', required: true, description: '设备 id' },
      },
      output: objectOutput,
      async execute(args) {
        try {
          return json({ ok: true, ...(await service.removeDevice(args.id)) })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )

  /**
   * 确认工具只用到同步引擎里「副作用 hold 读写」这一小部分；开源版没有同步引擎，恒为 undefined。
   */
  interface SideEffectHoldEngine {
    listActiveSideEffects(ticketId?: string): Array<{ targetKey: string; state: string }>
    reconcile(ticketId: string, keys: string[], statement: string): Promise<Record<string, unknown>>
  }
  let holdEngine: SideEffectHoldEngine | undefined


  /**
   * #35：运行账本 unknown effect 与副作用 hold 共用的确认工具。
   * 结论只能由票 owner 会话或绑定本票的编排会话给出；审计如实写 actor=main + 证据全文，
   * 不伪装成用户点击。工具不重试任何外部操作，只解除阻塞。
   */
  tools.register(
    defineTool({
      name: 'alflow_confirm_side_effect',
      description:
        '核实并确认一项结果未知的副作用（DSH 在工具结果回写前退出、工具报错、副作用 hold），解除它对 Run 恢复和同目标后续操作的阻塞。' +
        '只有这张票的 owner 会话（ticket.sessionId / sessionAliases）可以调用；节点子会话、非 owner 会话会被拒绝。' +
        '系统不会自动重试任何外部操作，也不会把这件事交给用户：拿不到证据时按保守规则直接给结论——' +
        'merge / push / pr / deploy / notify 无法证实按已执行（evidence 写「证据不足，按已执行处理：…」）；' +
        'commit / other / acceptance 按未执行（evidence 写「证据不足，按未执行处理：…」）。确认后是否回滚、是否重做由你按流程另行决定。' +
        '按 kind 的核实手段：merge → alflow_merge_check、git ls-remote、主干祖先关系、refs/alflow/pre-merge/* 备份 ref、票面 mergedRev；' +
        'push → git ls-remote 与本地 HEAD 比对；commit → git log / git status；pr → 远端分支、gh pr list --head；' +
        'deploy → 健康检查、版本接口、目标机器实际版本、alflow_verify_delivery；notify → alflow_list_inbox、活动流；acceptance → 重新只读验收。',
      parameters: {
        ticketId: { type: 'string', required: true, description: '任务 id' },
        effectId: { type: 'string', description: '运行账本里的 effect id（工具返回或宿主确认指令里给出）；与 targetKeys 至少一个' },
        targetKeys: { type: 'string', description: '副作用 hold 的 targetKey，多个用英文逗号分隔；与 effectId 至少一个（没有同步服务时总是 hold_not_found）' },
        outcome: { type: 'string', required: true, description: 'executed | not_executed' },
        evidence: {
          type: 'string',
          required: true,
          description: '必填：核实手段与结果（命令、输出摘要、commit / 版本号），最多 2000 字；不要粘贴令牌 / 密码等凭据。证据不足时按保守规则写固定前缀。',
        },
      },
      output: objectOutput,
      async execute(args, exec) {
        const ticketId = String(args.ticketId ?? '').trim()
        const effectId = String(args.effectId ?? '').trim()
        const targetKeys = String(args.targetKeys ?? '').split(',').map((item) => item.trim()).filter(Boolean)
        // 与活动流截断长度一致，运行账本 / holdRelease statement 不再无上限落盘。
        const evidence = String(args.evidence ?? '').trim().slice(0, 2000)
        const outcome = args.outcome === 'executed' || args.outcome === 'not_executed' ? args.outcome : undefined
        if (!effectId && targetKeys.length === 0) {
          return json({ ok: false, error: { code: 'confirm_target_required', message: '需要 effectId（运行账本）或 targetKeys（副作用 hold），至少一个。' } })
        }
        if (!outcome) {
          return json({ ok: false, error: { code: 'invalid_outcome', message: 'outcome 只能是 executed 或 not_executed。' } })
        }
        if (!evidence) {
          return json({ ok: false, error: { code: 'evidence_required', message: 'evidence 必填：写明核实手段与结果；拿不到证据时按保守规则写「证据不足，按已执行 / 未执行处理：…」。' } })
        }
        const sessionId = sessionIdOf(exec, host)
        if (!ticketId) return json({ ok: false, error: { code: 'ticket_not_found', message: '任务不存在。' } })
        const { state } = await service.snapshot()
        const ticket = state.tickets.find((item) => item.id === ticketId)
        if (!ticket) return json({ ok: false, error: { code: 'ticket_not_found', message: '任务不存在。' } })
        // #142：只有这张票的 owner（sessionId / sessionAliases）可以确认副作用结果。
        const ownsTicket = !!sessionId && (
          ticket.sessionId === sessionId
          || (ticket.sessionAliases ?? []).includes(sessionId)
        )
        if (!ownsTicket) {
          const nodeChild = !!sessionId && Object.values(ticket.nodeSessions ?? {}).some((ref) => ref.sessionId === sessionId)
          if (nodeChild) {
            return json({
              ok: false,
              error: {
                code: 'confirm_actor_forbidden',
                message: '节点子会话不能替票 owner 下结论：把实际核实结果（命令、输出、commit / 版本号）报告给 owner，由 owner 调用本工具确认。',
              },
            })
          }
          // #142：非 owner 普通会话统一 ticket_not_owner（与其它票级写工具同一口径）。
          return json({
            ok: false,
            error: { code: 'ticket_not_owner', message: '只有这张票的 owner 会话可以确认副作用结果；其它会话只读，可用 alflow_reply_ticket 发消息。' },
          })
        }
        const confirm = options.runtimeConfirm
        // 先校验两本账的目标都真实存在，再落账：确认一个不存在的目标不能被当成成功（整次不生效）。
        if (targetKeys.length > 0) {
          if (!holdEngine) {
            return json({ ok: false, error: { code: 'hold_not_found', message: '同步服务未启用，不存在需要释放的副作用 hold。', missing: targetKeys } })
          }
        }
        if (effectId && !confirm) {
          return json({ ok: false, error: { code: 'service_unavailable', message: '宿主没有提供运行账本确认通道。' } })
        }
        let effect: RuntimeEffect | undefined
        let alreadySettled = false
        if (effectId) {
          const settled = await confirm!({
            effectId,
            ticketId,
            outcome,
            evidence,
            decidedBy: 'main',
            ...(sessionId ? { actorSessionId: sessionId } : {}),
          })
          if (settled.error) return json({ ok: false, error: settled.error })
          effect = settled.effect
          alreadySettled = settled.alreadySettled
          if (!effect) {
            return json({ ok: false, error: { code: 'effect_not_unknown', message: `effect ${effectId} 不存在，或不是等待确认的状态，或与已有结论不一致。` } })
          }
        }
        let holdRelease: { ok: boolean; released?: string[]; error?: { code: string; message: string } } | undefined
        if (targetKeys.length > 0) {
          try {
            await holdEngine!.reconcile(ticketId, targetKeys, `main 确认结果：${outcome === 'executed' ? '已执行' : '未执行'}；依据：${evidence}`)
            holdRelease = { ok: true, released: targetKeys }
          } catch (error) {
            // 两本账独立：运行账本已结清的部分不回滚，只在返回里标明 holdRelease 部分失败。
            holdRelease = { ok: false, error: toError(error) }
          }
          // 释放失败时不写成「已释放」：结论照记，但标明同步服务尚未释放，重试同一组 targetKeys 会再写一条（带新标注）。
          await service.comment(
            ticketId,
            `main 确认副作用 hold 结果：${outcome === 'executed' ? '已执行' : '未执行'}（${targetKeys.join('、')}）${holdRelease.ok ? '' : '（同步服务释放失败，hold 仍在，待重试）'}；依据：${evidence}`,
            'main',
            sessionId,
            // comment() 只从 attribution 记 actorSessionId；审计要能追到是哪个会话给的结论。
            { actorSessionId: sessionId },
          ).catch(() => undefined)
        }
        return json({
          ok: true,
          ...(alreadySettled ? { alreadySettled: true } : {}),
          settled: {
            ...(effect ? { effects: [effect] } : {}),
            ...(targetKeys.length > 0 ? { targetKeys } : {}),
          },
          runResumed: !!effect && !alreadySettled,
          ...(holdRelease ? { sync: holdRelease } : {}),
          message: holdRelease && !holdRelease.ok
            ? `运行账本已结清；同步服务 hold 释放失败（${holdRelease.error?.code ?? 'unknown'}），hold 仍在，稍后对同一组 targetKeys 重试本工具。重试会再写一条带「释放失败」标注的活动，不会重复结清运行账本。`
            : '阻塞已解除。系统没有重试任何外部操作；是否回滚 / 重做由你按流程决定。',
        })
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'alflow_install_workbench_update',
      description:
        '热更新工作台插件：校验本地 tgz 后原地替换 allowlist 产物；兼容更新交给 DSH HMR 卸载旧插件、加载新插件（application=applied）。' +
        '含宿主侧改动的包会把文件写入磁盘并返回 application=restart-required、nextStep=restart，需完整退出并重新打开 DSH 后生效（只重启一次）。' +
        '运行时依赖变更的包会被拒绝（ok=false、error.code=update_dependency_change）并给出人工步骤，不覆盖文件。' +
        '不移动 generation link、不自动重启 Harness，也不重派正在运行的主/子 Agent。只接受比当前版本更新的 dsh-workbench-alflow 包。',
      parameters: {
        tgzPath: { type: 'string', required: true, description: 'npm pack 生成的 tgz 绝对路径' },
        expectedSha256: { type: 'string', description: '可选；候选 tgz 的 SHA-256，不匹配会拒绝安装' },
      },
      output: objectOutput,
      async execute(args) {
        if (!options.runtimeUpdate) {
          return json({
            ok: false,
            error: { code: 'runtime_update_unavailable', message: '当前宿主没有接入工作台热更新器。' },
          })
        }
        try {
          const update = await options.runtimeUpdate({
            tgzPath: args.tgzPath,
            ...(typeof args.expectedSha256 === 'string' && args.expectedSha256
              ? { expectedSha256: args.expectedSha256 }
              : {}),
          })
          if (!update.ok) {
            // #41：需要重启不是错误（ok=true + nextStep=restart）；真正的失败带结构化错误码。
            return json({
              ok: false,
              error: { code: update.errorCode ?? 'update_failed', message: update.error ?? '工作台更新未完成。' },
              update,
            })
          }
          return json({ ok: true, update })
        } catch (error) {
          return json({ ok: false, error: toError(error) })
        }
      },
    }),
  )
}

/** 错误 → 工具返回的 error 对象。#43 QA-1：ServiceError.details 的顶层字段透传（如 subtask_merge_via_parent 附 parentTicketId / parentTicketNumber / number），其余不变。 */
function toError(error: unknown): { code: string; message: string } & Record<string, unknown> {
  if (error && typeof error === 'object' && 'code' in error && 'message' in error) {
    const details = 'details' in error && error.details && typeof error.details === 'object' && !Array.isArray(error.details)
      ? (error.details as Record<string, unknown>)
      : undefined
    const extra: Record<string, unknown> = {}
    if (details) {
      for (const [key, value] of Object.entries(details)) {
        if (key === 'code' || key === 'message') continue
        if (['string', 'number', 'boolean'].includes(typeof value)) extra[key] = value
        // #158：发版锁被占时 holders 是结构化数组（票号 / 状态 / 持有设备），必须随错误透传给调用方。
        else if (key === 'holders' && Array.isArray(value)) extra[key] = value
      }
    }
    return { code: String((error as { code: unknown }).code), message: String((error as { message: unknown }).message), ...extra }
  }
  return { code: 'internal', message: error instanceof Error ? error.message : String(error) }
}

export type { Ticket }
