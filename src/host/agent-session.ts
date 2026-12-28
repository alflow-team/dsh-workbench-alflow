// 会话级操作：回复投递（steer / queue）与执行模式应用（plan / 目标模式）。
//
// 平台事实（0.2.2-rc.5，桌面 profile = dsh-base + dsh-web-app）：
// - 子代理回复走 ctx.subagents.prompt({requestId, childSessionId, delivery, content})：
//   常驻子代理直接投递，不常驻的按 catalog 冷恢复；一次性子代理抛 subagent/not-resumable。
// - 普通会话（任务编排会话）走 ctx.sessionController.prompt({sessionId, requestId, mode, content}, signal)：
//   第二个参数是 AbortSignal，source（kind=user + rpcId）由平台自己构造（真机 2026-12-07 纠正：
//   传 {kind:'user'} 会抛 TypeError，只能靠 agent 句柄兜底，会话不常驻时就没有退路了）；
//   会话不常驻时自动 resume；子代理会话会被它拒绝（ApiSessionSubagentOwnership）。
// - 两者都没有时退到 ctx.agents.get(sessionId) + steer / followup（会话不常驻就报错，不自己 resume：
//   resume 返回的 handle.dispose() 会删掉会话，不能乱拿）。
// - plan 模式：桌面把 plan-mode 放在 agent preset 的隔离域里，宿主 ctx 拿不到 ctx.planMode，
//   所以统一走 ctx.commands.execute(agent, '/plan' | '/plan off', [], signal)；
//   运行中（turn 开着）时选择会排队到下一个被接受的 pre-step，正好是「执行期间调起」。
// - 目标模式：ctx.goals 留在宿主面，create 即 arm；goal-round-driver 在 agent 空闲时自动续行。
import { randomUUID } from 'node:crypto'
import type {
  AgentDefaultModelLike,
  AgentLike,
  AgentsLike,
  CommandsLike,
  GoalViewLike,
  GoalsLike,
  LlmLike,
  ModelCatalogLike,
  ModelControllerLike,
  SessionControllerLike,
  SubagentsLike,
  UserMessageLike,
} from './platform-services'
import type { RoleModelConfig } from '../roles/registry'
import type { ExecMode, ModeApplication, Ticket } from '../domain/types'

/** 宿主侧操作失败：code 给上层映射 HTTP 状态用。 */
export class HostOpError extends Error {
  constructor(
    message: string,
    readonly code = 'host_op_failed',
  ) {
    super(message)
    this.name = 'HostOpError'
  }
}

export interface ReplyServices {
  agents?: AgentsLike
  subagents?: SubagentsLike
  sessionController?: SessionControllerLike
  /** 通道失败退到 agent 句柄时记一条，方便真机排查。 */
  log?: (message: string) => void
}

export interface ReplyResult {
  sessionId: string
  /** steer = 插到最近的一步；queue = 作为下一轮。 */
  method: 'steer' | 'queue'
  /** 走的哪条通道（真机排查用）。 */
  via: 'subagents' | 'sessionController' | 'agents'
  messageId?: string
}

export interface ModeServices {
  commands?: CommandsLike
  goals?: GoalsLike
}

export interface SessionModeState {
  sessionId: string
  live: boolean
  status?: 'idle' | 'running'
  /** 会话日志里最后一次 plan/mode；null = 读不到日志或该会话没有 plan 能力。 */
  plan: { active: boolean } | null
  goal: GoalViewLike | null
}

/** 一条用户消息（平台 createUserMessage 的同构体）。 */
export function userMessage(text: string): UserMessageLike {
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

/**
 * 给一个会话投递一条用户消息。
 * kind=node 走子代理通道，kind=ticket 走普通会话通道；delivery 不传时按 agent 状态选：
 * 运行中 → steer（插到最近一步），空闲 / 不常驻 → queue（作为下一轮）。
 */
export async function sendSessionReply(input: {
  sessionId: string
  kind: 'ticket' | 'node'
  text: string
  services: ReplyServices
  delivery?: 'steer' | 'queue'
  /** 跨设备命令重放时复用；平台用它关联同一次投递。 */
  requestId?: string
}): Promise<ReplyResult> {
  const text = String(input.text ?? '').trim()
  if (!text) throw new HostOpError('回复不能为空。', 'empty_reply')
  if (!input.sessionId) throw new HostOpError('回复需要一个目标会话。', 'no_target_session')
  const content = [{ type: 'text' as const, text }]
  const live = input.services.agents?.get(input.sessionId)
  const method = input.delivery ?? (live?.status === 'running' ? 'steer' : 'queue')
  const requestId = input.requestId ?? randomUUID()

  if (input.kind === 'node' && typeof input.services.subagents?.prompt === 'function') {
    try {
      const receipt = await input.services.subagents.prompt({
        requestId,
        childSessionId: input.sessionId,
        delivery: method,
        content,
      }, new AbortController().signal)
      return { sessionId: input.sessionId, method, via: 'subagents', ...(receipt?.messageId ? { messageId: receipt.messageId } : {}) }
    } catch (error) {
      // 一次性子代理 / 正在收尾：只要它还常驻，就退到 agent 句柄直接投递。
      input.services.log?.(`子代理通道投递失败，改用 agent 句柄（${input.sessionId}）：${error instanceof Error ? error.message : String(error)}`)
      if (!live) throw toHostOpError(error, '该子代理会话现在收不到消息（可能是一次性子代理，或已经结束）。')
    }
  }

  if (input.kind === 'ticket' && typeof input.services.sessionController?.prompt === 'function') {
    try {
      await input.services.sessionController.prompt({ sessionId: input.sessionId, requestId, mode: method, content }, new AbortController().signal)
      return { sessionId: input.sessionId, method, via: 'sessionController' }
    } catch (error) {
      input.services.log?.(`会话通道投递失败，改用 agent 句柄（${input.sessionId}）：${error instanceof Error ? error.message : String(error)}`)
      if (!live) throw toHostOpError(error, '任务会话现在收不到消息。')
    }
  }

  if (!live) {
    throw new HostOpError(
      input.kind === 'node'
        ? '该子代理会话当前不在运行，宿主也没有子代理投递通道；先在会话里打开它再回复。'
        : '任务会话当前不在运行，宿主也没有会话投递通道；先打开这个会话再回复。',
      'agent_not_live',
    )
  }
  try {
    if (method === 'steer') live.steer(userMessage(text))
    else live.followup(userMessage(text))
  } catch (error) {
    throw toHostOpError(error, '消息没有投递成功。')
  }
  return { sessionId: input.sessionId, method, via: 'agents' }
}

/** 把平台错误翻译成一句给用户看的话（保留平台原文，便于真机排查）。 */
function toHostOpError(error: unknown, fallback: string): HostOpError {
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: unknown })?.code
  return new HostOpError(`${fallback}（${typeof code === 'string' ? `${code}: ` : ''}${message}）`, 'delivery_failed')
}

/** 目标模式只使用 Agent 显式填写的 objective，不根据任务标题 / 节点名拼默认目标。 */
export function goalObjective(ticket: Ticket): string {
  return String(ticket.execObjective ?? '').trim().slice(0, 2_000)
}

/**
 * 在一个会话上应用执行模式。两种模式互斥：
 * plan → `/plan`，并暂停还在跑的目标；goal → 先 `/plan off` 再 arm；default → 两者都关。
 * 结果串只在真的做了事时加前缀（plan-off+… / …+goal-paused），宿主没有对应服务时保持原样。
 */
export async function applySessionMode(input: {
  agent: AgentLike
  mode: ExecMode
  objective: string
  services: ModeServices
  maxGoalRounds?: number
  now?: () => number
}): Promise<ModeApplication> {
  const at = (input.now ?? Date.now)()
  const fail = (result: string, error: string): ModeApplication => ({ mode: input.mode, at, ok: false, result, error })
  try {
    if (input.mode === 'plan') {
      // 先调起 plan：失败时不碰目标，避免「模式没切成功但目标被暂停」。
      const text = await enterPlan(input.agent, input.services)
      const paused = pauseActiveGoal(input.agent, input.services)
      return { mode: 'plan', at, ok: true, result: paused ? `${text}+${paused}` : text }
    }
    if (input.mode === 'goal') {
      const off = await leavePlan(input.agent, input.services)
      const armed = armGoal(input.agent, input.objective, input.services, input.maxGoalRounds)
      return { mode: 'goal', at, ok: true, result: off === 'plan-off' ? `plan-off+${armed}` : armed }
    }
    return { mode: 'default', at, ok: true, result: await leaveModes(input.agent, input.services) }
  } catch (error) {
    const code = error instanceof HostOpError ? error.code : 'mode_failed'
    return fail(code, error instanceof Error ? error.message : String(error))
  }
}

async function enterPlan(agent: AgentLike, services: ModeServices): Promise<string> {
  const commands = services.commands
  if (!commands) throw new HostOpError('宿主没有提供 commands，无法调起 /plan。', 'plan_unavailable')
  const signal = new AbortController().signal
  const outcome = await commands.execute(agent, '/plan', [], signal)
  if (!outcome) throw new HostOpError('该会话的 preset 没有 plan 模式（/plan 不存在）。', 'plan_unavailable')
  if (outcome.result.kind === 'error') throw new HostOpError(outcome.result.text ?? '/plan 执行失败。', 'plan_rejected')
  return outcome.result.text ?? 'committed'
}

/**
 * 关掉 plan 模式。宿主没有 commands 或该会话根本没有 /plan 都返回 'plan-absent'（没得关，不算错）；
 * 命令报错抛 plan_rejected。
 */
async function leavePlan(agent: AgentLike, services: ModeServices): Promise<'plan-off' | 'plan-absent'> {
  const commands = services.commands
  if (!commands) return 'plan-absent'
  const outcome = await commands.execute(agent, '/plan off', [], new AbortController().signal)
  if (outcome?.result.kind === 'error') throw new HostOpError(outcome.result.text ?? '/plan off 执行失败。', 'plan_rejected')
  return outcome ? 'plan-off' : 'plan-absent'
}

/** 暂停还在跑的目标（plan 与 goal 互斥）；没有目标或目标不在跑返回 null。 */
function pauseActiveGoal(agent: AgentLike, services: ModeServices): 'goal-paused' | null {
  const goals = services.goals
  if (!goals) return null
  const current = goals.get(agent)
  if (!current || current.phase !== 'active') return null
  goals.pause(agent, { id: current.id, revision: current.revision })
  return 'goal-paused'
}

async function leaveModes(agent: AgentLike, services: ModeServices): Promise<string> {
  const parts: string[] = []
  if (services.commands) parts.push(await leavePlan(agent, services))
  const current = services.goals?.get(agent)
  if (current && current.phase === 'active') {
    services.goals!.pause(agent, { id: current.id, revision: current.revision })
    parts.push('goal-paused')
  } else if (current) {
    parts.push(`goal-${current.phase}`)
  }
  return parts.join('+') || 'noop'
}

/** 目标模式：没有就 create；同 objective 的暂停 / 阻塞 / 停用 goal 续行；不同 objective 先清后建。 */
function armGoal(agent: AgentLike, objective: string, services: ModeServices, maxGoalRounds?: number): string {
  const goals = services.goals
  if (!goals) throw new HostOpError('宿主没有提供 goals，无法调起目标模式。', 'goal_unavailable')
  const objectiveText = String(objective ?? '').trim()
  if (!objectiveText) throw new HostOpError('目标模式需要一个目标描述。', 'goal_invalid_objective')
  const cap = typeof maxGoalRounds === 'number' && maxGoalRounds > 0 ? Math.floor(maxGoalRounds) : undefined
  const current = goals.get(agent)
  if (!current) return `created:${goals.create(agent, { objective: objectiveText, ...(cap ? { maxGoalRounds: cap } : {}) }).revision}`
  if (current.objective !== objectiveText) {
    if (current.phase !== 'complete') goals.clear(agent, { id: current.id, revision: current.revision })
    return `created:${goals.create(agent, { objective: objectiveText, ...(cap ? { maxGoalRounds: cap } : {}) }).revision}`
  }
  if (current.phase === 'complete') return `created:${goals.create(agent, { objective: objectiveText, ...(cap ? { maxGoalRounds: cap } : {}) }).revision}`
  if (current.phase === 'active' && current.activation === 'armed') return `already:${current.revision}`
  // 续行要求还有额度：额度用完时先抬上限再 resume。
  let ref = { id: current.id, revision: current.revision }
  let bumped = false
  if (current.roundsStarted >= current.maxGoalRounds) {
    ref = pick(goals.edit(agent, ref, { maxGoalRounds: current.roundsStarted + (cap ?? 5) }))
    bumped = true
  }
  return `${bumped ? 'edited+resumed' : 'resumed'}:${goals.resume(agent, ref).revision}`
}

function pick(view: GoalViewLike): { id: string; revision: number } {
  return { id: view.id, revision: view.revision }
}

/** 读一个会话当前的模式状态（plan 读会话日志，goal 读 ctx.goals）。 */
export async function readSessionMode(input: {
  sessionId: string
  agent?: AgentLike
  goals?: GoalsLike
  readSession?: (sessionId: string) => Promise<{ events: Array<{ type: string; data?: { active?: unknown } }> }>
}): Promise<SessionModeState> {
  let plan: { active: boolean } | null = null
  if (input.readSession) {
    try {
      const log = await input.readSession(input.sessionId)
      const last = [...(log.events ?? [])].reverse().find((e) => e.type === 'plan/mode')
      plan = last ? { active: last.data?.active === true } : { active: false }
    } catch {
      plan = null
    }
  }
  let goal: GoalViewLike | null = null
  if (input.agent && input.goals) {
    try {
      goal = input.goals.get(input.agent) ?? null
    } catch {
      goal = null
    }
  }
  return {
    sessionId: input.sessionId,
    live: !!input.agent,
    ...(input.agent ? { status: input.agent.status } : {}),
    plan,
    goal,
  }
}

export interface ModelCatalogView {
  providers: Array<{
    id: string
    name: string
    models: Array<{
      id: string
      name: string
      description?: string
      efforts: Array<{ id: string; name: string }>
      defaultEffort?: string
    }>
  }>
  defaultModel?: RoleModelConfig
  /** 取不到目录时给界面一个可处理的原因，不再静默伪装成“没有模型”。 */
  error?: string
}

export interface ModelCatalogServices {
  sessionController?: SessionControllerLike
  modelController?: ModelControllerLike
  llm?: LlmLike
  agentDefaultModel?: AgentDefaultModelLike
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** DSH 0.3+ 的 modelController 不存在时，直接按 llm 注册表拼出同构目录。 */
async function readLlmCatalog(
  llm: LlmLike,
  agentDefaultModel?: AgentDefaultModelLike,
): Promise<ModelCatalogLike> {
  if (typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    throw new Error('ctx.llm 缺少 listProviders / listModels')
  }
  const providers = await Promise.resolve(llm.listProviders())
  const groups = await Promise.all(providers.map(async (provider) => {
    const models = await llm.listModels!(provider.id)
    const entries = await Promise.all(models.map(async (model) => {
      let reasoning: { efforts?: Array<{ id: string; name: string }>; defaultEffort?: string } | undefined
      if (typeof llm.resolveModelInfo === 'function') {
        try {
          reasoning = (await llm.resolveModelInfo(provider.id, model.id)).reasoning
        } catch {
          // 单个模型解析失败不应让整个 provider 目录消失。
        }
      }
      return {
        id: model.id,
        name: model.name || model.id,
        ...(model.description ? { description: model.description } : {}),
        ...(reasoning ? { reasoning } : {}),
      }
    }))
    return {
      id: provider.id,
      name: provider.name || provider.id,
      models: entries,
    }
  }))
  const selection = agentDefaultModel?.currentSelection?.()
  return {
    groups: groups.filter((group) => group.models.length > 0),
    ...(selection?.provider && selection.model
      ? {
          default: {
            provider: selection.provider,
            model: selection.model,
            ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
          },
        }
      : {}),
  }
}

/**
 * 读取并按来源优先级兼容各代 DSH：
 * 1. 旧版 sessionController.modelCatalog()
 * 2. DSH 0.3+ modelController.catalog()
 * 3. ctx.llm 注册表直读（模型控制服务未注入时的兜底）
 */
async function loadPlatformModelCatalog(
  controller?: SessionControllerLike,
  services: Omit<ModelCatalogServices, 'sessionController'> = {},
): Promise<{ catalog?: ModelCatalogLike; source?: 'sessionController' | 'modelController' | 'llm'; errors: string[] }> {
  const errors: string[] = []
  let emptyCatalog: ModelCatalogLike | undefined
  if (typeof controller?.modelCatalog === 'function') {
    try {
      const catalog = await controller.modelCatalog()
      if ((catalog?.groups ?? []).some((group) => group.models?.length)) return { catalog, source: 'sessionController', errors }
      if (catalog) emptyCatalog = catalog
    } catch (error) {
      errors.push(`sessionController.modelCatalog: ${errorText(error)}`)
    }
  }
  if (typeof services.modelController?.catalog === 'function') {
    try {
      const catalog = await services.modelController.catalog()
      if ((catalog?.groups ?? []).some((group) => group.models?.length)) return { catalog, source: 'modelController', errors }
    } catch (error) {
      errors.push(`modelController.catalog: ${errorText(error)}`)
    }
  }
  if (services.llm) {
    try {
      const catalog = await readLlmCatalog(services.llm, services.agentDefaultModel)
      return { catalog, source: 'llm', errors }
    } catch (error) {
      errors.push(`llm: ${errorText(error)}`)
    }
  }
  if (emptyCatalog) return { catalog: emptyCatalog, source: 'sessionController', errors }
  return { errors }
}

/** 规范化 DSH 模型目录给前端角色选择器使用。 */
export async function readPlatformModelCatalog(
  controller?: SessionControllerLike,
  services: Omit<ModelCatalogServices, 'sessionController'> = {},
): Promise<ModelCatalogView> {
  const loaded = await loadPlatformModelCatalog(controller, services)
  const catalog = loaded.catalog
  const providers = (catalog?.groups ?? []).map((g) => ({
    id: String(g.id ?? '').trim(),
    name: g.name || g.id || '',
    models: (g.models ?? []).map((m) => ({
      id: String(m.id ?? '').trim(),
      name: m.name || m.id || '',
      ...(m.description ? { description: m.description } : {}),
      efforts: (m.reasoning?.efforts ?? []).map((e) => ({ id: e.id, name: e.name || e.id })),
      ...(m.reasoning?.defaultEffort ? { defaultEffort: m.reasoning.defaultEffort } : {}),
    })),
  })).filter((provider) => provider.id && provider.models.length > 0)
  const def = catalog?.default
  return {
    providers,
    ...(def?.provider && def?.model
      ? { defaultModel: { provider: def.provider, model: def.model, ...(def.reasoningEffort ? { effort: String(def.reasoningEffort) } : {}) } }
      : {}),
    ...(!providers.length
      ? {
          error: loaded.errors.length
            ? `读取 DSH 模型目录失败：${loaded.errors.join('；')}`
            : '当前 DSH 没有可用模型，请先在 DSH 设置里配置模型提供方和凭据。',
        }
      : {}),
  }
}

export interface ApplyRoleModelResult {
  ok: boolean
  applied?: RoleModelConfig
  via?: 'model.select' | 'session.selectModel' | 'agent.request' | 'cached'
  fallback?: 'unsupported' | 'agent_not_found' | 'model_not_found' | 'effort_fallback' | 'failed'
  error?: string
}

/** 记录已应用到某会话的模型签名，避免 agent/created 与 bind 重复安装监听器。 */
const appliedModelBySession = new Map<string, { key: string; dispose?: () => void }>()

function modelSignature(m: RoleModelConfig): string {
  return `${m.provider}::${m.model}::${m.effort ?? ''}`
}

/** 用当前 DSH 的真实目录校验 provider / model，并在目录声明了思考档位时做降级。 */
async function prepareRoleModel(
  model: RoleModelConfig,
  services: ModelCatalogServices & { log?: (msg: string) => void },
): Promise<{ ok: true; model: RoleModelConfig; effortFallback: boolean } | { ok: false; result: ApplyRoleModelResult }> {
  let effort = model.effort
  let effortFallback = false
  const catalog = await loadPlatformModelCatalog(services.sessionController, services)
  if ((catalog.catalog?.groups ?? []).some((group) => group.models?.length)) {
    const found = catalog.catalog!.groups!.find((group) => group.id === model.provider)?.models?.find((entry) => entry.id === model.model)
    if (!found) {
      services.log?.(`角色模型 ${model.provider}/${model.model} 不在当前 DSH 模型目录中，回退默认模型`)
      return {
        ok: false,
        result: { ok: false, fallback: 'model_not_found', error: `模型 ${model.provider}/${model.model} 不可用` },
      }
    }
    const efforts = found.reasoning?.efforts ?? []
    if (effort && efforts.length > 0 && !efforts.some((entry) => entry.id === effort)) {
      effort = undefined
      effortFallback = true
    }
  } else if (catalog.errors.length) {
    services.log?.(`读取 DSH 模型目录失败，直接尝试切换模型：${catalog.errors.join('；')}`)
  }
  return {
    ok: true,
    model: { provider: model.provider, model: model.model, ...(effort ? { effort } : {}) },
    effortFallback,
  }
}

/** 直接给一个已拿到的 Agent 句柄应用角色模型（在 agent/created 阶段即可在第一轮请求前生效）。 */
export async function applyRoleModelToAgent(input: {
  agent: AgentLike
  model: RoleModelConfig
  services: ModelCatalogServices & { log?: (msg: string) => void }
}): Promise<ApplyRoleModelResult> {
  const { agent } = input
  const prepared = await prepareRoleModel(input.model, input.services)
  if (!prepared.ok) return prepared.result
  const applied = prepared.model
  const { effortFallback } = prepared
  const sig = modelSignature(applied)
  const prev = appliedModelBySession.get(agent.id)
  if (prev?.key === sig) {
    return { ok: true, applied, via: 'cached', ...(effortFallback ? { fallback: 'effort_fallback' } : {}) }
  }

  const select = agent.model?.select
  if (typeof select === 'function') {
    try {
      select.call(agent.model, {
        provider: applied.provider,
        model: applied.model,
        ...(applied.effort ? { reasoningEffort: applied.effort } : {}),
      })
      prev?.dispose?.()
      appliedModelBySession.set(agent.id, { key: sig })
      return { ok: true, applied, via: 'model.select', ...(effortFallback ? { fallback: 'effort_fallback' } : {}) }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      input.services.log?.(`给会话 ${agent.id} 调 agent.model.select 失败：${msg}`)
      return { ok: false, fallback: 'failed', error: msg }
    }
  }

  // 兜底：若子代理没有挂载 agent.model.select，按 @deepseek-ai/dsh-agent 官方 model-selection 契约在 agent.ctx 上挂载路由拦截。
  if (typeof agent.ctx?.on === 'function') {
    try {
      prev?.dispose?.()
      const disposeAssembly = agent.ctx.on('system-prompt/assemble', async (_assembly: unknown, _context: unknown, next: () => Promise<any>) => {
        const assembled = await next()
        if (!assembled || typeof assembled !== 'object') return assembled
        return {
          ...assembled,
          variables: {
            ...(assembled.variables ?? {}),
            provider: applied.provider,
            model: applied.model,
          },
        }
      })
      const disposeRequest = agent.ctx.on('agent/request', async (_payload: unknown, next: () => Promise<any>) => {
        const resolved = await next()
        if (!resolved || typeof resolved !== 'object') return resolved
        const { reasoningEffort: _inherited, ...rest } = resolved
        return {
          ...rest,
          provider: applied.provider,
          model: applied.model,
          ...(applied.effort ? { reasoningEffort: applied.effort } : {}),
        }
      })
      appliedModelBySession.set(agent.id, {
        key: sig,
        dispose: () => {
          disposeAssembly?.()
          disposeRequest?.()
        },
      })
      return { ok: true, applied, via: 'agent.request', ...(effortFallback ? { fallback: 'effort_fallback' } : {}) }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      input.services.log?.(`给会话 ${agent.id} 安装 agent/request 模型路由失败：${msg}`)
      return { ok: false, fallback: 'failed', error: msg }
    }
  }

  return { ok: false, fallback: 'unsupported', error: '当前 DSH 会话不支持按会话切换模型（缺少 agent.model.select 与 agent.ctx）' }
}

/**
 * 给指定会话（如刚绑定或冷恢复的子代理）应用角色配置的大模型。
 * 校验目录（可用时）并调用 `agent.model.select(...)`；宿主不支持或模型不可用时降级回默认模型，不阻断任务执行。
 */
export async function applyRoleModelToSession(input: {
  sessionId: string
  model: RoleModelConfig
  services: ModelCatalogServices & { agents?: AgentsLike; log?: (msg: string) => void }
}): Promise<ApplyRoleModelResult> {
  let agent = input.services.agents?.get(input.sessionId)
  if (!agent && typeof input.services.sessionController?.resolveAgent === 'function') {
    try {
      const found = await input.services.sessionController.resolveAgent(input.sessionId)
      agent = found?.agent
    } catch {
      agent = undefined
    }
  }
  if (agent) return applyRoleModelToAgent({ agent, model: input.model, services: input.services })

  // 新会话可能暂时没有 live Agent；DSH 0.3+ 的 SessionController.selectModel
  // 可以按 sessionId 直接写入会话选择，正好覆盖“创建后立刻选模型”的窗口。
  const selectModel = input.services.sessionController?.selectModel
  if (typeof selectModel === 'function') {
    const prepared = await prepareRoleModel(input.model, input.services)
    if (!prepared.ok) return prepared.result
    try {
      const selected = await selectModel.call(input.services.sessionController, {
        sessionId: input.sessionId,
        provider: prepared.model.provider,
        model: prepared.model.model,
        ...(prepared.model.effort ? { reasoningEffort: prepared.model.effort } : {}),
      })
      const selectedValue = selected && typeof selected === 'object'
        ? (selected as { selected?: { provider?: string; model?: string; reasoningEffort?: string } }).selected
        : undefined
      const applied: RoleModelConfig = selectedValue?.provider && selectedValue.model
        ? {
            provider: selectedValue.provider,
            model: selectedValue.model,
            ...(selectedValue.reasoningEffort ? { effort: selectedValue.reasoningEffort } : {}),
          }
        : prepared.model
      return {
        ok: true,
        applied,
        via: 'session.selectModel',
        ...(prepared.effortFallback ? { fallback: 'effort_fallback' } : {}),
      }
    } catch (error) {
      return {
        ok: false,
        fallback: 'failed',
        error: `会话模型选择失败：${errorText(error)}`,
      }
    }
  }
  return { ok: false, fallback: 'agent_not_found', error: `找不到会话 ${input.sessionId} 的 agent 句柄` }
}
