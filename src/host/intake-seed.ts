// #162 新会话统一加载 alflow-role-main：种子文本、资格判断、workspace / 项目解析、去重与投递重试。
//
// 该模块同时被宿主（dsh/server.ts）与客户端（client/platform.ts）引用（客户端只用到种子文本常量），
// 因此保持纯逻辑：不依赖 Node 内置模块，不读取宿主状态。
import type { WorkspaceRegistryLike } from './platform-services'
import { workspacePathsFromRegistry } from './workspace-registry'

/** DSH 原生 skill 名，种子与 intakeSessions 判定共用这一份字面量。 */
export const MAIN_INTAKE_SKILL = 'alflow-role-main'
export const INTAKE_SEED_RETRY_ATTEMPTS = 5
export const INTAKE_SEED_RETRY_DELAY_MS = 200

/** 单项目种子；与工作台原有任务说明逐字一致。 */
export function newTaskSeedText(projectName: string): string {
  return `/${MAIN_INTAKE_SKILL}\n\n开始一个新的 AlFlow 会话：项目「${projectName}」。`
}

/** 一个工作区绑定多个活跃项目时：不写死目标项目，列候选并要求建票前确认（确定性顺序由调用方排好）。 */
export function multiProjectSeedText(projectNames: readonly string[]): string {
  return `/${MAIN_INTAKE_SKILL}\n\n开始一个新的 AlFlow 会话（本工作区绑定了多个 AlFlow 项目：${projectNames.join('、')}；建票前先确认目标项目）。`
}

/** 判断一段文本是不是 alflow-role-main 种子（宿主其它投递路径共用去重集合的登记条件）。 */
export function isMainRoleSeedText(text: string): boolean {
  return typeof text === 'string' && text.includes(`/${MAIN_INTAKE_SKILL}`)
}

export interface IntakeSeedProject {
  id: string
  name: string
  workspaceId?: string
  archived?: boolean
  createdAt?: number
}

/** 候选排序：createdAt 升序、id 升序（确定性，固定为产品决策 D4）。 */
export function sortIntakeProjects<T extends IntakeSeedProject>(projects: readonly T[]): T[] {
  return [...projects].sort((a, b) => (
    (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  ))
}

/** 活跃项目（未归档）且绑定到该 workspace；多个项目共用工作区时全部返回、保持确定性排序。 */
export function activeProjectsForWorkspace<T extends IntakeSeedProject>(
  projects: readonly T[],
  workspaceId: string | undefined,
): T[] {
  if (!workspaceId) return []
  return sortIntakeProjects(projects.filter((project) => project.workspaceId === workspaceId && !project.archived))
}

/**
 * 0 个活跃项目 → undefined（不投）；恰好 1 个 → 点名项目；多个 → 不指定目标、列候选并提示建票前确认。
 * 传入的候选会按确定性规则重新排序，调用方不必先排序。
 */
export function buildIntakeSeedForProjects(projects: readonly IntakeSeedProject[]): string | undefined {
  const active = sortIntakeProjects(projects.filter((project) => !project.archived))
  if (active.length === 0) return undefined
  if (active.length === 1) return newTaskSeedText(active[0]!.name)
  return multiProjectSeedText(active.map((project) => project.name))
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export interface IntakeSeedSessionHeader {
  id?: string
  origin?: string
  parentSession?: string
  delegationDepth?: number
  isSeeded?: boolean
  cwd?: string
  workspaceId?: string
}

/** DSH `agents.turnBoundaryOf(session)` 的空白判据形状（与 DSH session-controller 的 isBlank 同口径）。 */
export interface IntakeSeedTurnBoundary {
  openTurnStartSeq?: number | null
  lastTurn?: number | null
}

export function intakeSessionIdOf(session: unknown): string | undefined {
  const root = asRecord(session)
  if (!root) return undefined
  const header = asRecord(root.header)
  return nonEmptyString(header?.id) ?? nonEmptyString(root.id)
}

export function intakeSessionHeaderOf(session: unknown): IntakeSeedSessionHeader | undefined {
  return asRecord(asRecord(session)?.header) as IntakeSeedSessionHeader | undefined
}

/**
 * 空白 = 没开始过 turn。
 * - 有 turnBoundary：openTurnStartSeq === null && lastTurn === 0（同 DSH isBlank）；
 * - 旧宿主没有 turnBoundaryOf 时回退 `seq === 0`。
 * 注意 restore 会追加 session/end-seed，恢复过的空白会话 seq 可能是 1，不能只看 seq。
 */
export function isBlankIntakeSession(
  session: unknown,
  boundary?: IntakeSeedTurnBoundary | null,
): boolean {
  const root = asRecord(session)
  if (!root) return false
  if (boundary && typeof boundary.lastTurn === 'number') {
    return boundary.openTurnStartSeq == null && boundary.lastTurn === 0
  }
  return root.seq === 0
}

export interface IntakeSeedEligibilityOptions {
  boundary?: IntakeSeedTurnBoundary | null
  /** 票面已登记的节点 / 子代理会话（兜底过滤，不依赖平台拒绝）。 */
  knownNodeSessions?: ReadonlySet<string>
}

/**
 * 资格（全部满足才投）：普通顶层 + 空白（未开始过 turn）+ 未登记为节点会话。
 * 工作区 / 项目归属由调用方继续判断。
 */
export function isIntakeSeedEligible(session: unknown, options: IntakeSeedEligibilityOptions = {}): boolean {
  const root = asRecord(session)
  if (!root) return false
  const sessionId = intakeSessionIdOf(session)
  if (!sessionId) return false
  const header = asRecord(root.header)
  if (header) {
    // 普通顶层会话 origin 缺省；subagent / side / rewind / fork 都带 origin 或 parentSession。
    if (nonEmptyString(header.origin)) return false
    if (nonEmptyString(header.parentSession)) return false
    if (header.delegationDepth != null && header.delegationDepth !== 0) return false
    if (header.isSeeded) return false
  }
  if (options.knownNodeSessions?.has(sessionId)) return false
  return isBlankIntakeSession(session, options.boundary)
}

function normalizeWorkspaceDir(value: string, caseInsensitive: boolean): string {
  let out = value.trim().replace(/\\/g, '/')
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1)
  if (!out) return ''
  return caseInsensitive ? out.toLowerCase() : out
}

export interface IntakeWorkspaceResolutionInput {
  sessionId?: string
  headerWorkspaceId?: string
  cwd?: string
  registry?: WorkspaceRegistryLike
  /** Windows 路径大小写不敏感；宿主传入 process.platform === 'win32'。 */
  caseInsensitive?: boolean
}

/**
 * 解析会话所属 workspaceId（PRD §3.5 的顺序）：
 * 1) session.header.workspaceId（某些宿主形状）；2) registry 行的 sessionIds 包含当前会话；
 * 3) cwd 与 workspace 路径精确相等。都解析不到 → undefined（宁可不投，不在非 AlFlow 工作区误触发）。
 */
export function resolveIntakeWorkspaceId(input: IntakeWorkspaceResolutionInput): string | undefined {
  const headerWorkspaceId = nonEmptyString(input.headerWorkspaceId)
  if (headerWorkspaceId) return headerWorkspaceId

  const registry = input.registry
  if (registry) {
    let rows: ReturnType<NonNullable<WorkspaceRegistryLike['list']>> = []
    try {
      rows = registry.list?.() ?? []
    } catch {
      rows = []
    }
    if (Array.isArray(rows) && input.sessionId) {
      for (const row of rows) {
        const id = nonEmptyString(row?.workspaceId) ?? nonEmptyString(row?.id)
        if (id && row?.sessionIds?.includes(input.sessionId)) return id
      }
    }
    const cwd = nonEmptyString(input.cwd)
    if (cwd) {
      const paths = workspacePathsFromRegistry(registry)
      if (paths) {
        const wanted = normalizeWorkspaceDir(cwd, input.caseInsensitive === true)
        for (const [id, path] of paths) {
          if (normalizeWorkspaceDir(path, input.caseInsensitive === true) === wanted) return id
        }
      }
    }
  }
  return undefined
}

/** 同一 sessionId 最多成功投递一次；投递前占位，未 accepted 才释放。 */
export interface IntakeSeedLedger {
  /** 已占位或已确认（host 去重入口：重复事件直接跳过）。 */
  has(sessionId: string): boolean
  /** 已确认 accepted（其它投递路径据此幂等跳过）。 */
  isSent(sessionId: string): boolean
  isPending(sessionId: string): boolean
  /** 占位：已存在（pending / sent）时返回 false。 */
  claim(sessionId: string): boolean
  /** accepted 后确认，保留去重记录。 */
  confirm(sessionId: string): void
  /** 确定没有投出去时释放，允许同一空白会话下次复用再试。 */
  release(sessionId: string): void
}

export function createIntakeSeedLedger(): IntakeSeedLedger {
  const sent = new Set<string>()
  const pending = new Set<string>()
  return {
    has: (sessionId) => sent.has(sessionId) || pending.has(sessionId),
    isSent: (sessionId) => sent.has(sessionId),
    isPending: (sessionId) => pending.has(sessionId),
    claim: (sessionId) => {
      if (sent.has(sessionId) || pending.has(sessionId)) return false
      pending.add(sessionId)
      return true
    },
    confirm: (sessionId) => {
      pending.delete(sessionId)
      sent.add(sessionId)
    },
    release: (sessionId) => {
      pending.delete(sessionId)
    },
  }
}

export interface IntakeSeedPromptRequest {
  sessionId: string
  requestId: string
  mode: 'queue'
  content: Array<{ type: 'text'; text: string }>
}

export type IntakeSeedPrompt = (
  request: IntakeSeedPromptRequest,
  signal: AbortSignal,
) => Promise<{ accepted?: boolean } | undefined>

export interface IntakeSeedPromptResult {
  accepted: boolean
  attempts: number
  requestId?: string
  error?: string
  /** 确定性失败（会话不存在等），不再重试。 */
  definitive?: boolean
}

/**
 * 确定性错误（sessionId 不存在 / 子代理会话被拒）不做无意义重试；其余抛错 / accepted=false 按 5×200ms 重试。
 */
export function isDefinitiveIntakePromptError(error: unknown): boolean {
  const record = asRecord(error)
  const code = nonEmptyString(record?.code) ?? ''
  if (['session/not-found', 'session_not_found', 'session_not_found_or_archived', 'invalid_session', 'invalid_session_id', 'subagent_session']
    .includes(code)) return true
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /session[^.]*\b(not found|does not exist)\b|会话[^。]*(不存在|未找到)|invalid session/i.test(message)
}

/** 投递种子：与既有 platform.promptSession 相同语义（最多 5 次、间隔 200ms、requestId 复用）。 */
export async function promptIntakeSeed(options: {
  sessionId: string
  text: string
  prompt?: IntakeSeedPrompt
  makeRequestId: () => string
  attempts?: number
  retryDelayMs?: number
  wait?: (ms: number) => Promise<void>
}): Promise<IntakeSeedPromptResult> {
  if (!options.prompt) {
    return { accepted: false, attempts: 0, error: '当前宿主不支持向会话投递消息（sessionController.prompt 不存在）' }
  }
  const attempts = Math.max(1, Math.floor(options.attempts ?? INTAKE_SEED_RETRY_ATTEMPTS))
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? INTAKE_SEED_RETRY_DELAY_MS)
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) }))
  const requestId = options.makeRequestId()
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const result = await options.prompt(
        {
          sessionId: options.sessionId,
          requestId,
          mode: 'queue',
          content: [{ type: 'text', text: options.text }],
        },
        new AbortController().signal,
      )
      if (result?.accepted) return { accepted: true, attempts: attempt, requestId }
      lastError = new Error('平台没有接受初始任务说明（accepted=false）')
    } catch (error) {
      lastError = error
      if (isDefinitiveIntakePromptError(error)) {
        return {
          accepted: false,
          attempts: attempt,
          requestId,
          error: error instanceof Error ? error.message : String(error),
          definitive: true,
        }
      }
    }
    if (attempt < attempts) await wait(retryDelayMs)
  }
  return {
    accepted: false,
    attempts,
    requestId,
    error: lastError instanceof Error ? lastError.message : String(lastError),
  }
}
