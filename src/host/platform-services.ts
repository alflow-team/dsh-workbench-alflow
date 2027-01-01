// 从宿主 Context 取平台服务的最小访问器（03 §10 已知坑）。
// Cordis 规则：插件没有 inject 某服务时，属性访问 ctx.xxx 会抛 "cannot get property ... without inject"，
// 只能走 ctx.get(name)；strict=true 只返回已 active 的服务，取不到再用 strict=false 试一次。

export interface HostLike {
  get?(name: string, strict?: boolean): unknown
}

export interface CatalogEvent {
  type: string
  data?: { childId?: string; label?: string; name?: string }
}

export interface SessionQueryLike {
  readSurface(sessionId: string): Promise<unknown>
  readSession?(sessionId: string): Promise<{ events: CatalogEvent[] }>
  /**
   * #157：会话目录（DSH 0.3+）。只读持久化头信息，不物化 agent —— 编排会话可达性探测
   * 用它替代 `resolveAgent` 冷恢复，避免把整段会话日志拉进宿主堆。
   */
  filterSessions?(filters: Array<{ kind: 'id'; values: string[] }>): Promise<Array<{
    header?: { id?: string }
    id?: string
    formatStatus?: string
  }>>
  listSessions?(): Promise<Array<{ header?: { id?: string }; id?: string; formatStatus?: string }>>
}

export interface SubagentsLike {
  /**
   * DSH 的正式子代理启动接口。`delivery: 'parent'` 会把完成结果通知给
   * 原 main；同时平台会在该 main 的 catalog 中占用 `name`，同名二次启动
   * 会被拒绝，因此它也是崩溃重试时的幂等边界。
   */
  startActivation?(spec: {
    provider: string
    parent: AgentLike
    name?: string
    label: string
    cwd?: string
    prompt: Array<{ type: 'text'; text: string }>
    signal: AbortSignal
    delivery: 'parent'
  }): Promise<{
    childId: string
    name: string
    messageId?: string
    result?: Promise<unknown>
    dispose(): Promise<void>
  }>
  listChildren?(parentSessionId: string): Promise<{ id: string; label?: string }[]>
  /** DSH 0.3：不创建 live Agent，只遍历可达的子会话目录。 */
  listDescendants?(
    rootSessionId: string,
    signal?: AbortSignal,
  ): Promise<Array<{ id: string; kind?: 'child' | 'diagnostic'; name?: string; label?: string; parentId?: string }>>
  interruptByParent?(child: string, parent: string, mode: 'continuable'): unknown
  interruptByUser?(childSessionId: string): unknown
  interrupt?(targetSessionId: string, authority: { kind: 'user' }): unknown
  /**
   * 浏览器侧「给子代理发一条消息」的正式通道（0.2.2-rc.5 起）：常驻子代理直接投递，
   * 不常驻的按 catalog 冷恢复后再投递；一次性（one-shot）子代理会抛 subagent/not-resumable。
   */
  prompt?(
    request: { requestId: string; childSessionId: string; delivery: 'steer' | 'queue'; content: Array<{ type: 'text'; text: string }> },
    /** 必传：平台在投递前会 signal.throwIfAborted()。 */
    signal: AbortSignal,
  ): Promise<{ messageId: string }>
}

/** 投给 agent 的一条用户消息（平台 createUserMessage 的同构体：id 用 uuid，运行时只做透传）。 */
export interface UserMessageLike {
  id: string
  role: 'user'
  content: Array<{ type: 'text'; text: string }>
  /** DSH message sources are merge-extensible. The workbench uses alflow-recovery for host controls. */
  source: { kind: string } & Record<string, unknown>
}

/** 平台 Agent 句柄的最小面（ctx.agents.get 的返回值）。 */
export interface AgentLike {
  readonly id: string
  /** 旧宿主 / 包装层可能只在 Agent 上挂 sessionId；新版 DSH 以 session.header.id 为准。 */
  readonly sessionId?: string
  readonly status: 'idle' | 'running'
  steer(message: UserMessageLike): void
  followup(message: UserMessageLike): void
  inject?(message: UserMessageLike): void
  /** DSH 按会话切模型接口（可选，不同宿主版本可能不存在）。 */
  model?: {
    select?(selection: { provider: string; model: string; reasoningEffort?: string }): void
  }
  /** 平台会话元数据（用于 agent/created 时识别子代理与父会话）。 */
  session?: {
    id?: string
    header?: {
      id?: string
      origin?: string
      parentSession?: string
      /** 会话创建时的工作目录（P1-8 认领时用来匹配本票 worktree）。 */
      cwd?: string
    }
  }
  /** Agent 作用域 Context（当子代理未挂载 agent.model.select 时，可通过 agent/request 钩子切模型）。 */
  ctx?: {
    on?(event: string, listener: (...args: any[]) => any): () => void
    /** Agent 作用域的工具可见性：节点子代理只保留执行所需工具，减少 schema token。 */
    tools?: {
      restrict?(filter: { allow?: readonly string[]; deny?: readonly string[] }): unknown
    }
  }
}

export interface AgentsLike {
  get(id: string): AgentLike | undefined
  /** DSH AgentRegistry exposes all live agents; older hosts may omit it. */
  list?(): AgentLike[]
  /** DSH AsyncLocalStorage 发起方 Agent：PTC（run_code）嵌套工具调用时 exec.agent 为空，靠它拿真实调用方会话 id。 */
  currentInitiator?(): AgentLike | undefined
  /**
   * #162：DSH 0.4 的 turn 边界（与 session-controller 的 isBlank 同口径：openTurnStartSeq === null && lastTurn === 0）。
   * 旧宿主没有这个方法；调用方回退 `session.seq === 0`。
   */
  turnBoundaryOf?(session: unknown): { openTurnStartSeq?: number | null; lastTurn?: number | null } | undefined
}

/**
 * #114：从宿主 Agent / PTC 信封里抠出会话身份。`session.header.id` 是 DSH 的稳定事实源
 * （Session.id / Agent.id 都由它派生，Registry 会校验三者一致）；同时收集可能残留的旧 id：
 * Agent / 包装层上的 `sessionId`、`session.id`、`id`，以及 DSH rewind 子会话的 `header.parentSession`
 * （rewind 子会话接替源会话，是同一段对话的新 id；side / 普通 fork 不是同一对话，不收）。
 * `id` 为规范身份，`ids` 为同一对话的全部候选 id（规范身份在首位）。
 */
export function sessionIdentityOf(value: unknown): { id?: string; ids: string[] } {
  const root = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
  if (!root) return { ids: [] }
  const session = root.session && typeof root.session === 'object' && !Array.isArray(root.session)
    ? root.session as Record<string, unknown>
    : undefined
  const header = session?.header && typeof session.header === 'object' && !Array.isArray(session.header)
    ? session.header as Record<string, unknown>
    : undefined
  const pick = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  const headerId = pick(header?.id)
  const sessionId = pick(session?.id)
  const agentId = pick(root.id)
  const legacySessionId = pick(root.sessionId)
  const sessionSessionId = pick(session?.sessionId)
  const canonical = headerId ?? sessionId ?? agentId ?? legacySessionId ?? sessionSessionId
  const ids: string[] = []
  for (const candidate of [canonical, headerId, sessionId, agentId, legacySessionId, sessionSessionId]) {
    if (candidate && !ids.includes(candidate)) ids.push(candidate)
  }
  // DSH rewind 子会话：header.origin === 'rewind' + parentSession 是正在接替源会话的同一对话。
  if (header?.origin === 'rewind') {
    const parent = pick(header.parentSession)
    if (parent && !ids.includes(parent)) ids.push(parent)
  }
  return { ...(canonical ? { id: canonical } : {}), ids }
}

/** ctx.workingDirectory：DSH 会话当前真实工作目录（不是可能滞后的 Session header cwd）。 */
export interface WorkingDirectoryLike {
  get?(session: unknown): string | undefined
  ensure?(agent: AgentLike, signal?: AbortSignal): Promise<string>
}

/** ctx.workspaceRegistry 的 workspace 行：旧版直接带 path，DSH 0.4 起只带 defaultEnvironmentId。 */
export interface WorkspaceRegistryWorkspace {
  id?: string
  workspaceId?: string
  path?: string
  sessionIds?: string[]
  defaultEnvironmentId?: string
}

/** ctx.workspaceRegistry.environments：路径需要经它从环境 id 解析（DSH 0.4+）。 */
export interface WorkspaceRegistryEnvironmentsLike {
  mainDirectory?(environmentId: string): string | undefined
  get?(environmentId: string): {
    mainDirectory?: string
    resources?: Array<{ kind?: string; path?: string }>
  } | undefined
}

/** ctx.workspaceRegistry：项目 workspaceId → 本机路径。兼容旧 {path} 行与 DSH 0.4 环境形状。 */
export interface WorkspaceRegistryLike {
  get?(id: string): WorkspaceRegistryWorkspace | undefined
  list?(): WorkspaceRegistryWorkspace[]
  environments?: WorkspaceRegistryEnvironmentsLike
}

/** 宿主工具执行面：用于不经模型直接调用平台 `subagent` 工具。 */
export interface ToolsLike {
  execute(input: {
    calls: ReadonlyArray<{
      type: 'tool-call'
      id: string
      name: string
      arguments: string
    }>
    signal: AbortSignal
    agent?: AgentLike
  }): Promise<{
    results?: Array<{
      callId?: string
      result?: {
        isError?: boolean
        value?: unknown
        error?: { message?: string }
        content?: Array<{ type?: string; text?: string }>
      }
    }>
  }>
}

/**
 * 宿主是否真的在执行。
 *
 * 旧版 DSH 的 agents.get 只返回 live 会话，没有 status；新版会保留已冷恢复但
 * 当前空闲的 Agent。后者不能因为“对象还在”就被当成 running。
 */
export function agentIsRunning(agent: unknown): boolean {
  if (!agent || typeof agent !== 'object') return false
  const status = (agent as { status?: unknown }).status
  if (status === 'running') return true
  if (status === 'idle') return false
  // 兼容没有 status 字段的旧宿主：能 get 到即视为常驻执行中。
  return true
}

export interface ModelCatalogGroupLike {
  id: string
  name: string
  models: Array<{
    id: string
    name: string
    description?: string
    reasoning?: {
      efforts?: Array<{ id: string; name: string }>
      defaultEffort?: string
    }
  }>
}

export interface ModelCatalogLike {
  groups?: ModelCatalogGroupLike[]
  default?: { provider: string; model: string; reasoningEffort?: string }
}

/** ctx.modelController：DSH 0.3+ 的全局模型目录服务（`ctx.remote.models.catalog` 的宿主实现）。 */
export interface ModelControllerLike {
  catalog?(): Promise<ModelCatalogLike> | ModelCatalogLike
}

/** ctx.llm：模型目录的底层注册表；modelController 不可用时由宿主兼容层直接读取。 */
export interface LlmLike {
  listProviders?(): Array<{ id: string; name: string }> | Promise<Array<{ id: string; name: string }>>
  listModels?(provider: string): Promise<Array<{ id: string; name: string; description?: string }>>
  resolveModelInfo?(provider: string, model: string): Promise<{
    reasoning?: {
      efforts?: Array<{ id: string; name: string }>
      defaultEffort?: string
    }
  }>
}

/** ctx.agentDefaultModel：目录里没有显式默认项时，从这里读当前选择。 */
export interface AgentDefaultModelLike {
  currentSelection?(): { provider: string; model: string; reasoningEffort?: string } | undefined
}

/** #66：DSH 0.3+ 新建顶层会话的请求（`SessionCreateRequest` 的最小子集）。 */
export interface SessionCreateRequestLike {
  /** 工作区 id；与 cwd 互斥（平台规则）。 */
  workspaceId?: string
  /** 没工作区时用目录；优先 ticket.worktree.path，其次 project.repoPath。 */
  cwd?: string
  /** 平台语义是「复用这个空白会话」——本票永远不传（不能劫持用户空白草稿会话）。 */
  sessionId?: string
  agentPreset?: string
}

export interface SessionCreateValueLike {
  sessionId: string
  agentPreset?: string
}

/** #66：可恢复判定 / 排除子代理用到的会话摘要字段。 */
export interface SessionSummaryLike {
  sessionId: string
  origin?: string
  parentSessionId?: string
}

/** ctx.sessionController：普通会话（含冷恢复）的正式投递通道；子代理会话会被它拒绝。 */
export interface SessionControllerLike {
  /**
   * 宿主面 SessionController.prompt(request, signal)：第二个参数是 AbortSignal，
   * source（kind=user + rpcId=requestId + principal）由平台自己构造，不能从外面传。
   */
  prompt?(
    request: { sessionId: string; requestId: string; mode: 'steer' | 'queue'; content: Array<{ type: 'text'; text: string }> },
    signal: AbortSignal,
  ): Promise<{ accepted: boolean }>
  /** DSH 模型目录（供按角色选模型与切换前校验）。 */
  modelCatalog?(): Promise<ModelCatalogLike>
  /**
   * DSH 0.3+ 的会话级选模型入口。空闲 / 冷会话不保证有 live agent，
   * 这个方法仍能按 sessionId 持久化模型选择，是新会话选模型的可靠兜底。
   */
  selectModel?(request: {
    sessionId: string
    provider: string
    model: string
    reasoningEffort?: string
  }): Promise<{ selected?: { provider: string; model: string; reasoningEffort?: string } } | unknown>
  /** 解析并拿到任意会话的 Agent 句柄（冷会话会被物化成 live agent，整段日志进堆）。 */
  resolveAgent?(sessionId: string): Promise<{ agent?: AgentLike; error?: unknown }>
  /**
   * #157：放掉本控制器自己冷恢复出来的 agent（宿主 `disposeOwned`），把会话日志换出堆。
   * 只处理控制器持有的 handle；不是它持有的返回 false，不会碰别人的 agent。
   * 实测 DSH Desktop 0.16.0 把它放在内部 agent 控制器上（`sessionController.agents`），
   * 由 `pickDisposeOwned` 统一探测两种形状。
   */
  disposeOwned?(sessionId: string): Promise<boolean>
  /** #157：sessionController 内部的 agent 控制器（部分宿主版本把 disposeOwned 放在这里）。 */
  agents?: { disposeOwned?(sessionId: string): Promise<boolean> }
  /** 会话创建 / 创建后设置侧栏显示标题。 */
  rename?(request: { sessionId: string; title: string }): Promise<unknown>
  /**
   * #66：DSH 0.3+ 新建一个普通（顶层）会话；旧宿主没有这个方法 → session_create_unavailable。
   * 永远不要传 sessionId（平台会复用该空白会话）。
   */
  create?(request: SessionCreateRequestLike): Promise<SessionCreateValueLike>
  /**
   * #66：可选会话摘要列表（DSH `SessionController.list` 返回 `{ items: SessionSummary[] }`）。
   * 用于排除 origin=subagent / 带 parentSessionId 的子代理会话；拿不到就只靠票面 nodeSessions 排除。
   */
  list?(
    request?: unknown,
    signal?: AbortSignal,
  ): Promise<readonly SessionSummaryLike[] | { items?: readonly SessionSummaryLike[] }>
}

export interface CommandResultLike {
  commandId?: string
  result: { kind: 'success' | 'error'; text?: string }
}

/**
 * ctx.commands：按 agent 解析命令（preset 里的 /plan 就靠它）。
 * 桌面 profile 把 plan-mode 放在 agent preset 的隔离域里，宿主 ctx 拿不到 ctx.planMode，
 * 所以进出 plan 模式统一走 `/plan`、`/plan off`。
 */
export interface CommandsLike {
  execute(agent: AgentLike, line: string, attachments: unknown[], signal: AbortSignal): Promise<CommandResultLike | undefined>
}

export interface GoalViewLike {
  id: string
  revision: number
  objective: string
  phase: 'active' | 'paused' | 'blocked' | 'complete'
  roundsStarted: number
  maxGoalRounds: number
  activation: 'armed' | 'disarmed'
}

/** ctx.goals：目标服务留在宿主面（web-app 只把 command-goal / tool-goal 挪进 preset）。 */
export interface GoalsLike {
  get(agent: AgentLike): GoalViewLike | undefined
  create(agent: AgentLike, request: { objective: string; maxGoalRounds?: number }): GoalViewLike
  edit(agent: AgentLike, ref: { id: string; revision: number }, request: { objective?: string; maxGoalRounds?: number }): GoalViewLike
  pause(agent: AgentLike, ref: { id: string; revision: number }): GoalViewLike
  resume(agent: AgentLike, ref: { id: string; revision: number }): GoalViewLike
  clear(agent: AgentLike, ref: { id: string; revision: number }): unknown
}

function lookup(ctx: HostLike | undefined, name: string): unknown {
  if (typeof ctx?.get !== 'function') return undefined
  try {
    const value = ctx.get(name)
    if (value !== undefined && value !== null) return value
  } catch {}
  try {
    const value = ctx.get(name, false)
    if (value !== undefined && value !== null) return value
  } catch {}
  return undefined
}

export const PlatformServices = {
  sessionQuery: (ctx?: HostLike): SessionQueryLike | undefined => lookup(ctx, 'sessionQuery') as SessionQueryLike | undefined,
  subagents: (ctx?: HostLike): SubagentsLike | undefined => lookup(ctx, 'subagents') as SubagentsLike | undefined,
  agents: (ctx?: HostLike): AgentsLike | undefined => lookup(ctx, 'agents') as AgentsLike | undefined,
  workingDirectory: (ctx?: HostLike): WorkingDirectoryLike | undefined => lookup(ctx, 'workingDirectory') as WorkingDirectoryLike | undefined,
  workspaceRegistry: (ctx?: HostLike): WorkspaceRegistryLike | undefined => lookup(ctx, 'workspaceRegistry') as WorkspaceRegistryLike | undefined,
  sessionController: (ctx?: HostLike): SessionControllerLike | undefined => lookup(ctx, 'sessionController') as SessionControllerLike | undefined,
  modelController: (ctx?: HostLike): ModelControllerLike | undefined => lookup(ctx, 'modelController') as ModelControllerLike | undefined,
  llm: (ctx?: HostLike): LlmLike | undefined => lookup(ctx, 'llm') as LlmLike | undefined,
  agentDefaultModel: (ctx?: HostLike): AgentDefaultModelLike | undefined => lookup(ctx, 'agentDefaultModel') as AgentDefaultModelLike | undefined,
  commands: (ctx?: HostLike): CommandsLike | undefined => lookup(ctx, 'commands') as CommandsLike | undefined,
  goals: (ctx?: HostLike): GoalsLike | undefined => lookup(ctx, 'goals') as GoalsLike | undefined,
  tools: (ctx?: HostLike): ToolsLike | undefined => lookup(ctx, 'tools') as ToolsLike | undefined,
  /** 宿主定时任务（schedule）；自动化入口用。类型在 host/automation.ts。 */
  schedule: (ctx?: HostLike): import('./automation').ScheduleLike | undefined =>
    lookup(ctx, 'schedule') as import('./automation').ScheduleLike | undefined,
}

/**
 * 中断一个子代理。平台版本差异（真机 2026-12-02）：
 * - npx 缓存的 @deepseek-ai/dsh-subagent 0.2.0-rc.2：interruptByParent(child, parent, 'continuable')；
 * - 本机 Desktop 内置版本：没有 interruptByParent / listChildren，只有 interruptByUser(childSessionId)
 *   （Remote 面，Gateway 授权，缺席目标为 no-op）和核心原语 interrupt(id, {kind:'user'})。
 * 按新到旧依次尝试；UI 的「中断」是用户操作，语义上就是 {kind:'user'}。
 */
export function interruptChild(subagents: SubagentsLike, childSessionId: string, parentSessionId?: string): unknown {
  if (typeof subagents.interruptByParent === 'function') {
    return subagents.interruptByParent(childSessionId, parentSessionId ?? '', 'continuable')
  }
  if (typeof subagents.interruptByUser === 'function') return subagents.interruptByUser(childSessionId)
  if (typeof subagents.interrupt === 'function') {
    subagents.interrupt(childSessionId, { kind: 'user' })
    return { accepted: true }
  }
  throw new Error('宿主没有提供子代理中断接口（interruptByParent / interruptByUser / interrupt）。')
}
