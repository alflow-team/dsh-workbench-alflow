// M31 启动自愈：DSH 重启 / 子代理意外中断后，发现「当前节点已绑定、未回写、会话已不在宿主」的轮次，
// 给该票 main 会话注入一条带上下文的续跑指令，由 main 自己走 alflow_dispatch + 平台 subagent。
// M32 起同一启动扫描还会汇总「轮次结束没回写 / 当前节点没有在跑轮次」的票，注入一条启动恢复清单；
// gate 节点只有这一轮已有 verdict / result 时才不续跑（中断 ≠ 已判定）。
//
// 为什么 host 不直接新建子代理：subagent 工具在 agent 的 scoped tools 里，host 只有 ctx.tools.register；
// ctx.subagents.startActivation 虽存在，但需要 live parent / provider / preset，并绕过 dispatch 的轮次 / 活动 /
// 角色 / worktree / 环境检查。所以 host 只做「发现 + 落盘 + 注入 + 留痕」，派发仍由 main 做。
import { randomUUID } from 'node:crypto'
import type { StartupRecoveryCandidate, WorkbenchService } from '../domain/service'
import type { AutoResumeReason, NodeSessionRef, Ticket, WorkflowStepDef } from '../domain/types'
import { AUTO_RESUME_GRACE_MS, AUTO_RESUME_MAX, AUTO_RESUME_REASON_LABEL, RECOVERY_CATEGORY_LABEL } from '../domain/types'
import { findStep, stepIdOf } from '../domain/workflow'
import { implicitInheritEnabled, orchestratorCandidate } from '../domain/orchestrator'
import { lastAssistantText, sessionFinished } from './settlement'
import { lastGoal } from './round-outcome'

export interface AutoResumeAgents {
  get(id: string): unknown
}

/** ctx.sessionController 的最小面：普通会话（含冷恢复）的正式投递通道。 */
export interface AutoResumeSessionController {
  prompt?(
    request: { sessionId: string; requestId: string; mode: 'steer' | 'queue'; content: Array<{ type: 'text'; text: string }> },
    signal: AbortSignal,
  ): Promise<{ accepted: boolean }>
}

export interface AutoResumeDeps {
  service: WorkbenchService
  /** 宿主 agents：判断会话是否还在宿主里的权威来源（undefined = 不在）。 */
  getAgents?: () => AutoResumeAgents | undefined
  /** 宿主 sessionController：给 main 会话投递续跑指令。 */
  getSessionController?: () => AutoResumeSessionController | undefined
  /** 子会话事件日志（分类 gone / mid_turn / no_result）。 */
  readSession?: (sessionId: string) => Promise<{ events?: { type: string }[] } | undefined>
  /** 子会话输出（取最后一条 assistant 文本）。 */
  readSurface?: (sessionId: string) => Promise<unknown>
  /** worktree `git status --porcelain`；undefined = 读不到（指令里写未知）。 */
  gitStatus?: (path: string) => Promise<{ dirty: number; paths: string[] } | undefined>
  now?: () => number
  log?: (message: string) => void
  warn?: (message: string) => void
  /** 启动后延迟，默认 20s；null = 不自动调度（测试直接 runOnce）。 */
  bootAfterMs?: number | null
  /** agents 没就绪时的重试延迟，默认 90s；null = 不重试。 */
  retryAfterMs?: number | null
  /** 注入后多久没开新轮次告警，默认 10 分钟；null = 关闭。 */
  watchdogMs?: number | null
  /** 候选 grace，默认 60s（只处理启动前已存在的轮次）。 */
  graceMs?: number
  /** 单轮最多「成功注入」几个候选，默认 3；exhausted / 门禁 / live 等不注入的候选不占名额。 */
  maxPerRun?: number
  /** 续跑指令总长上限，默认 3500 字。 */
  maxDirectiveChars?: number
}

/** 单轮最多成功注入几个候选：停机久了不一次灌 N 条 prompt；跳过 / 阻断的不占名额，剩下留到下次启动。 */
export const AUTO_RESUME_PER_RUN_MAX = 3

/**
 * M32 启动恢复清单单次最多列几张票（独立名额，超出留到下次启动）。
 * 审查 P1-1：不能和自动续跑共享 `maxPerRun`，否则「3 张中断轮次 + 1 张停滞票」时清单会被饿死；
 * 两条通道各自计数，清单始终最多 3 张。
 */
export const RECOVERY_LIST_MAX = 3

/**
 * 同一进程内的清单注入签名：多个 watcher 实例 / 插件热重载共用，避免同一份清单重复注入。
 * 新的 DSH 进程 = 新的一次启动，会重新扫描并注入（这也是「第二次启动可追踪」的来源）。
 */
let lastRecoverySignature: string | undefined

export type AutoResumeAction = 'resumed' | 'blocked' | 'failed' | 'skipped' | 'settled'

export interface AutoResumeOutcome {
  ticketId: string
  nodeId: string
  round: number
  action: AutoResumeAction
  /** 自动续跑原因，或跳过 / 阻断的短码。 */
  reason?: AutoResumeReason | string
}

export interface AutoResumeRunResult {
  outcomes: AutoResumeOutcome[]
  /** 本轮没跑起来：busy = single-flight；no_agents = 宿主 agents 还没 active。 */
  skipped?: 'busy' | 'no_agents'
  /** M32：启动恢复清单结果（没有候选 / 清单没跑时不返回）。 */
  recovery?: { injected: boolean; listed: number; total: number }
}

/** 会话已死 / 跑一半 / 结束没结果：分类决定落盘 reason 与指令里的解释。 */
export function classifyInterruptedSession(session: { events?: { type: string }[] } | undefined): AutoResumeReason {
  const events = session?.events
  if (!events?.length) return 'gone'
  return sessionFinished(events) ? 'no_result' : 'mid_turn'
}

/**
 * 门禁轮次是否已经有判定 / 结果。
 * M32：中断 ≠ 已判定。没有 verdict / result 的门禁轮次重跑是幂等的，可以照常续跑；
 * 已有判定 / 结果时才按 AC75 保守处理，避免重复审查或覆盖 verdict。
 */
export function gateRoundHasResult(ref?: NodeSessionRef): boolean {
  if (!ref) return false
  // 只有真实 verdict（或非兜底来源的 result）才算门禁已有判定。
  // 兜底 failed 会写 summary + finishedAt，但那是运行时中断 / 解析失败，不是 gate 的判定，不能拿它挡住续跑。
  return ref.verdict !== undefined || (ref.finishedAt !== undefined && ref.resultSource !== 'fallback')
}

/**
 * 门禁 / 合并 / 部署不自动续跑（AC75）：可能已有 verdict、push / PR、线上副作用。
 * 返回人话原因；undefined = 可以自动续跑。
 * M32：门禁节点只有「这一轮已经有 verdict / result」时才排除；中断（没有判定）的轮次照常续跑。
 */
export function autoResumeBlockedReason(step: WorkflowStepDef, ref?: NodeSessionRef): string | undefined {
  if (step.gate === true) {
    if (gateRoundHasResult(ref)) {
      return '这是门禁节点，且这一轮已经有判定 / 结果（verdict 或 summary），自动续跑可能覆盖判定，已停止自动处理。请在编排会话确认后手动派发，或检查上一轮产出。'
    }
    // 没有判定 / 结果 = 上一轮是中断的，重跑审查是幂等的；继续走后面的合并 / 部署检查。
  }
  if (step.opens_pr === true || step.evidence === 'merge' || step.requiresAcceptedCommit === true) {
    return '这是合并 / 建 PR 节点，可能已经 push 或建过 PR，自动续跑有不可逆副作用。请在编排会话确认后手动处理。'
  }
  if (
    step.recoveryKind
    || step.evidence === 'deploy'
    || step.deploymentScope === 'staging'
    || step.deploymentScope === 'production'
    || step.requiresReleaseApproval === true
    || step.requiresReleaseLive === true
  ) {
    return '这是部署节点，可能已经改动线上环境，自动续跑不安全。请人工确认版本 / 回滚方式后手动处理。'
  }
  return undefined
}

/** 测试环境摘要（不含任何 secret 值）。 */
export function envSummaryOf(ticket: Pick<Ticket, 'env'>): string {
  const lease = ticket.env
  if (lease?.status !== 'active') return '无 active 测试环境（需要时用 alflow_env_status 查询）'
  const parts: string[] = []
  for (const service of lease.services ?? []) parts.push(`${service.name}:${service.port}${service.url ? ` (${service.url})` : ''}`)
  if (lease.db) parts.push(`库 ${lease.db.name}`)
  if (lease.device) parts.push(`设备 ${lease.device.kind}${lease.device.serial ? ` ${lease.device.serial}` : ''}`)
  if (lease.online) parts.push(`线上 ${lease.online.name}${lease.online.baseUrl ? ` ${lease.online.baseUrl}` : ''}`)
  return parts.length ? parts.join('；') : 'active 但无资源'
}

const REASON_EXPLAIN: Record<AutoResumeReason, string> = {
  gone: '会话已不在宿主（DSH 重启 / 进程退出），常见于重启后的孤儿轮次。',
  mid_turn: '会话有事件但停在 turn 开始后，典型是子代理跑到一半进程消失。',
  no_result: '会话已结束，但没有解析到 <<<ALFLOW_RESULT>>>，结果没有回写。',
}

export interface AutoResumeDirectiveInput {
  ticket: Ticket
  nodeId: string
  nodeTitle: string
  ref: NodeSessionRef
  reason: AutoResumeReason
  count: number
  now: number
  /** 最后一条事件类型（没有事件时 undefined）。 */
  lastEventType?: string
  /** worktree git status 摘要；undefined = 读不到。 */
  git?: { dirty: number; paths: string[] }
  /** 上一轮最后一条 assistant 文本。 */
  lastOutput?: string
  maxChars?: number
}

function truncateText(text: string, limit: number): string {
  if (limit <= 0) return ''
  const chars = [...text]
  return chars.length > limit ? `${chars.slice(0, limit).join('')}…（已截断）` : text
}

function worktreeSection(ticket: Ticket, git: AutoResumeDirectiveInput['git']): string {
  const wt = ticket.worktree
  if (!wt?.path) return '- 未准备 worktree（ticket.worktree 为空）；需要时先 alflow_prepare_worktree，不要从零重做。'
  const lines = [`- 路径：${wt.path}`, `- 分支：${wt.branch}`, `- setupFailed：${wt.setupFailed ? '是（先修环境，不要写业务代码）' : '否'}`]
  if (!git) {
    lines.push('- 未提交改动：未知（读不到 git status）')
  } else if (!git.dirty) {
    lines.push('- 未提交改动：无（工作区干净）')
  } else {
    lines.push(`- 未提交改动：${git.dirty} 个文件`)
    for (const path of git.paths.slice(0, 5)) lines.push(`  - ${path}`)
    if (git.dirty > git.paths.length) lines.push(`  - …还有 ${git.dirty - git.paths.length} 个`)
  }
  return lines.join('\n')
}

/**
 * 续跑指令（给 main 会话）。顺序按规格 §3.5：身份 → 中断原因 → worktree → 上一轮产出 → 测试环境 → 动作约束。
 * 总长 ≤ maxChars（默认 3500）：先压缩「上一轮产出」，还超再硬截断。
 */
export function buildAutoResumeDirective(input: AutoResumeDirectiveInput): string {
  const { ticket, nodeId, nodeTitle, ref, reason, count, now } = input
  const maxChars = input.maxChars ?? 3500
  const shortSession = ref.sessionId ? ref.sessionId.slice(0, 8) : '未绑定'
  const reasonLabel = AUTO_RESUME_REASON_LABEL[reason]
  const at = new Date(now).toISOString().replace('T', ' ').slice(0, 19)
  const outputCap = 1500
  const outputText = input.lastOutput?.trim()
    ? truncateText(input.lastOutput.trim(), outputCap)
    : '无可读输出（会话已消失或没有 assistant 文本）。'
  const earlier = ticket.agentOutput?.trim() && ticket.agentOutput.trim() !== input.lastOutput?.trim()
    ? `\n\n任务 agentOutput（可能来自更早轮次）：\n${truncateText(ticket.agentOutput.trim(), 600)}`
    : ''

  const build = (output: string) => `[AlFlow host · 自动续跑 ${count}/${AUTO_RESUME_MAX}] 任务 #${ticket.number}「${ticket.title}」· 节点 ${nodeId}「${nodeTitle}」· 第 ${ref.round} 轮 · 子代理 ${ref.agentName || '未知'}（会话 ${shortSession}）

这不是用户的新指令：上一轮子代理在 DSH 重启 / 意外中断后没有回写结果，host 判定这一轮已中断，请按下面的上下文自动续跑一次。

## 1. 中断原因
- 分类：${reasonLabel}（${reason}）
- 时间：${at}
- 最后事件：${input.lastEventType ?? '无（会话已不在宿主）'}
- 解释：${REASON_EXPLAIN[reason]}

## 2. worktree 现状
${worktreeSection(ticket, input.git)}

## 3. 上一轮产出
${output}${earlier}

## 4. 测试环境
- ${envSummaryOf(ticket)}

## 5. 现在要做（host 已把上一轮标成 interruptedAt）
1. 先 alflow_list_tickets 确认任务 #${ticket.number} 仍在节点「${nodeId}」，且没有已回写结果 / 新轮次；已经变化就停止，不要重复派发。
2. 调 alflow_dispatch(ticketId="${ticket.id}", nodeId="${nodeId}")，**不要传 force**（interruptedAt 已让上一轮不再阻塞）。执行模式由你根据上下文决定；系统不会按节点名自动猜，需要 goal 时同时写 goalObjective。
3. extraBrief 用第 1–5 节作为「上一轮中断上下文」，要求新子代理：先 git status 检查 worktree、接着上一轮做、不重做已完成部分、不回滚未提交改动；有冲突就 status=blocked 并说明。
4. 用平台 subagent 工具启动（prompt=launch.prompt 原样传，不要改写），拿到 childSessionId 后 alflow_bind_node_child 回填。
5. 不要 alflow_move_ticket、不处理其它节点、不重复写收件箱留言（host 已写）。dispatch 返回 node_already_running 或节点已变化就停止，不要 force。`

  let text = build(outputText)
  if ([...text].length > maxChars) {
    const over = [...text].length - maxChars
    const shorter = truncateText(input.lastOutput?.trim() ?? '', Math.max(0, outputCap - over))
    text = build(shorter || '（略：指令超长，上一轮产出已省略）')
  }
  const chars = [...text]
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}\n…（指令超长，已截断）` : text
}

export interface RecoveryListDirectiveInput {
  /** 本次列进清单的票（已按优先级排好）。 */
  candidates: StartupRecoveryCandidate[]
  /** 启动扫描到的候选总数（含这次没列出的）。 */
  total: number
  now: number
  maxChars?: number
}

/**
 * 启动恢复清单（给 main 会话）。只汇总、不替 main 决定：
 * 每条含 ticketId / 编号 / 标题 / 当前节点 / 分类 / 建议动作；明确写「host 不改状态、不自动回写、不自动合并」。
 * 总长 ≤ maxChars（默认 3500），超出硬截断但保留清单头与动作约束。
 */
export function buildRecoveryListDirective(input: RecoveryListDirectiveInput): string {
  const maxChars = input.maxChars ?? 3500
  const at = new Date(input.now).toISOString().replace('T', ' ').slice(0, 19)
  const total = Math.max(input.candidates.length, input.total)
  const hidden = Math.max(0, total - input.candidates.length)
  const lines: string[] = []
  lines.push(
    `[AlFlow host · 启动恢复清单] DSH 刚刚启动（${at}），扫描到 ${total} 张需要你决定的任务；本次列出 ${input.candidates.length} 张${hidden > 0 ? `，另有 ${hidden} 张留到下次启动` : ''}。`,
  )
  lines.push('')
  lines.push('这不是用户的新指令，也不是批量重跑：host 只汇总，不自动改状态、不自动回写、不自动合并。由你来决定每张票怎么处理；逐张确认后再动手。')
  lines.push('')
  lines.push('## 清单')
  input.candidates.forEach((candidate, index) => {
    const title = truncateText(candidate.title, 60)
    const session = candidate.sessionId ? '' : ' · 编排会话：无（需要时先 alflow_claim_ticket）'
    lines.push(
      `${index + 1}. #${candidate.ticketNumber}「${title}」· ticketId=${candidate.ticketId} · 当前节点 ${candidate.nodeId}「${candidate.nodeTitle}」· 分类：${RECOVERY_CATEGORY_LABEL[candidate.category]}${session}`,
    )
    lines.push(`   建议：${candidate.suggestion}`)
  })
  lines.push('')
  lines.push('## 你要做的')
  lines.push('1. 逐张 alflow_list_tickets 确认任务仍在当前节点、没有新轮次；已经变化 / 不需要处理的直接跳过，不要 force。')
  lines.push('2. 「待回写」：读上一轮产出 → alflow_record_result 回写 → alflow_move_ticket 流转（gate 节点带 verdict）。')
  lines.push('3. 「待推进」：结果已回写的按流程流转或收口；没跑过的用 alflow_dispatch 派发下一轮。')
  lines.push('4. 「待绑定」：确认子代理是否已经启动；已启动就 alflow_bind_node_child 绑定会话，没有就重新派发或标记结束。')
  lines.push('5. 节点是否等待用户、合并、部署或需要恢复，只看 workflow 上的 approvalBy / evidence / deploymentScope / recoveryKind 等结构化字段，不要按标题或角色猜；先看活动和证据，再由你决定如何处理。')
  lines.push('6. 本清单只是启动恢复提示，不代表用户已经授权合并、上线或批量改状态；需要覆盖策略时写清依据和影响的 overrideReason。本清单只注入一次，未列出的票留到下次启动。')
  const text = lines.join('\n')
  const chars = [...text]
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}\n…（清单超长，已截断；以 ticketId 为准逐张确认）` : text
}

/**
 * 启动自愈 watcher。host ready 后 T+20s 跑一次；agents 没就绪时 T+90s 再试一次，仍不行只记日志。
 * 定时器全部 unref，dispose 清理；runOnce 有 single-flight，同一进程不会重复注入。
 */
export function createAutoResumeWatcher(deps: AutoResumeDeps) {
  const service = deps.service
  const now = deps.now ?? (() => Date.now())
  const graceMs = deps.graceMs ?? AUTO_RESUME_GRACE_MS
  const maxPerRun = deps.maxPerRun ?? AUTO_RESUME_PER_RUN_MAX
  const maxDirectiveChars = deps.maxDirectiveChars ?? 3500
  const watchdogMs = deps.watchdogMs === undefined ? 10 * 60_000 : deps.watchdogMs
  const retryAfterMs = deps.retryAfterMs === undefined ? 90_000 : deps.retryAfterMs
  const log = deps.log ?? (() => undefined)
  const warn = deps.warn ?? ((message: string) => console.warn(`[alflow-workbench] ${message}`))
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const watchdogs = new Map<string, ReturnType<typeof setTimeout>>()
  let running = false
  let disposed = false

  const later = (ms: number, fn: () => Promise<void>) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      void fn().catch((error) => warn(`自动续跑失败：${(error as Error).message}`))
    }, ms)
    timer.unref?.()
    timers.add(timer)
    return timer
  }

  const nodeTitleOf = (ticket: Ticket, nodeId: string): string => {
    const step = findStep(ticket.workflowSteps, nodeId)
    return step?.title || step?.name || stepIdOf(step) || nodeId
  }

  const scheduleWatchdog = (ticketId: string, nodeId: string, round: number): void => {
    if (watchdogMs === null) return
    const key = `${ticketId}:${nodeId}:${round}`
    if (watchdogs.has(key)) return
    const timer = later(watchdogMs, async () => {
      watchdogs.delete(key)
      const { state } = await service.snapshot()
      const ticket = state.tickets.find((t) => t.id === ticketId)
      const ref = ticket?.nodeSessions?.[nodeId]
      if (!ticket || !ref) return
      // 已手动标记结束 / 已开新轮次 / 已回写 / 已被人工派发：无需告警。
      if (ref.finishedAt) return
      if (ref.round > round || !ref.interruptedAt) return
      await service.notifyResumeBlocked(ticketId, nodeId, '自动续跑没有生效：注入后 10 分钟内没有看到新轮次。请检查编排会话是否收到指令，或手动派发。')
      log(`节点 ${nodeId} 自动续跑 watchdog 超时：没有新轮次`)
    })
    watchdogs.set(key, timer)
  }

  /**
   * M32：启动恢复清单。自动续跑结束后，把「轮次结束没回写」「当前节点没有在跑轮次」「已派发未绑定」的票
   * 汇总成一条指令注入 main；只注入一次，不逐票各发一条。
   * P1-1：清单使用独立名额（最多 RECOVERY_LIST_MAX 张），不与自动续跑共享 maxPerRun。
   * P2-3：进程级签名去重，多个 watcher 实例 / 热重载不会重复注入。
   */
  const injectRecoveryList = async (): Promise<{ injected: boolean; listed: number; total: number }> => {
    const all = await service.listStartupRecoveryCandidates()
    if (!all.length) return { injected: false, listed: 0, total: 0 }
    const limit = RECOVERY_LIST_MAX
    let listed = all.slice(0, limit)
    let anchor = listed.find((candidate) => candidate.sessionId)
    if (!anchor) {
      // 前几张都没有编排会话（老票 / 未认领）：补一张有会话的票进清单，至少能投递出去。
      const fallback = all.find((candidate) => candidate.sessionId)
      if (fallback) {
        listed = [...listed.slice(0, Math.max(0, limit - 1)), fallback]
        anchor = fallback
      }
    }
    const sessionId = anchor?.sessionId
    if (!sessionId) {
      log('启动恢复清单跳过：候选票都没有编排会话，无法投递')
      return { injected: false, listed: 0, total: all.length }
    }
    const controller = deps.getSessionController?.()
    if (!controller?.prompt) {
      log('启动恢复清单跳过：宿主没有提供 sessionController')
      return { injected: false, listed: 0, total: all.length }
    }
    const signature = `${listed.map((candidate) => `${candidate.ticketId}:${candidate.nodeId}:${candidate.category}`).sort().join('|')}|total=${all.length}`
    if (lastRecoverySignature === signature) {
      log('启动恢复清单跳过：同一进程已经注入过相同清单')
      return { injected: false, listed: 0, total: all.length }
    }
    // 先占位再 await：两个 watcher 同时启动时，后到的会看到签名并跳过。
    lastRecoverySignature = signature
    const directive = buildRecoveryListDirective({
      candidates: listed,
      total: all.length,
      now: now(),
      maxChars: maxDirectiveChars,
    })
    try {
      const accepted = await controller.prompt(
        {
          sessionId,
          requestId: randomUUID(),
          mode: 'queue',
          content: [{ type: 'text', text: directive }],
        },
        new AbortController().signal,
      )
      if (!accepted?.accepted) throw new Error('平台没有接受启动恢复清单（accepted=false）')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (lastRecoverySignature === signature) lastRecoverySignature = undefined
      warn(`启动恢复清单投递失败：${message.slice(0, 300)}`)
      return { injected: false, listed: 0, total: all.length }
    }
    const numbers = listed.map((candidate) => `#${candidate.ticketNumber}`).join('、')
    const hidden = Math.max(0, all.length - listed.length)
    try {
      await service.notifyStartupRecovery({
        ticketId: listed[0]!.ticketId,
        title: `启动恢复清单 · ${listed.length} 张待处理`,
        detail: `DSH 启动扫描到 ${all.length} 张需要 main 决定的任务，本次列出 ${listed.length} 张：${numbers}${hidden > 0 ? `；另有 ${hidden} 张留到下次启动` : ''}。已向编排会话注入清单，host 不自动改状态。`,
        listed: listed.length,
      })
    } catch (error) {
      warn(`启动恢复清单留痕失败：${error instanceof Error ? error.message : String(error)}`)
    }
    log(`启动恢复清单：列出 ${listed.length}/${all.length} 张（${numbers}），已注入 main 会话 ${sessionId.slice(0, 8)}`)
    return { injected: true, listed: listed.length, total: all.length }
  }

  const runOnce = async (target?: { ticketId: string; nodeId: string }): Promise<AutoResumeRunResult> => {
    if (running) return { outcomes: [], skipped: 'busy' }
    const agents = deps.getAgents?.()
    // 平台版本漂移时 getAgents 可能返回形状不对的对象；没有 get 函数就无法判断 liveness，整轮跳过。
    if (!agents || typeof agents.get !== 'function') {
      log('自动续跑跳过：宿主 agents 还没 active')
      return { outcomes: [], skipped: 'no_agents' }
    }
    running = true
    const outcomes: AutoResumeOutcome[] = []
    let recovery: AutoResumeRunResult['recovery']
    try {
      const candidates = (await service.listAutoResumeCandidates({ now: now(), graceMs, includeExhausted: true })).filter(
        (candidate) => !target || (candidate.ticketId === target.ticketId && candidate.nodeId === target.nodeId),
      )
      // #55 R3-1：编排会话候选与 dispatch() 同口径（票 sessionId ?? 项目 main），不再只看 ticket.sessionId。
      const { state: resumeState } = await service.snapshot()
      const implicitInherit = implicitInheritEnabled(resumeState.settings)
      // maxPerRun 只限制「成功注入」的次数：exhausted / 门禁 / 部署 / live / 无 main 等候选会继续往后看，
      // 不能被前面的旧候选占满名额（否则旧票 starving 新票）。达到注入上限后停止，剩余候选等下次启动扫描。
      const injectedLimit = Math.max(0, maxPerRun)
      let injected = 0
      for (let index = 0; index < candidates.length; index += 1) {
        if (disposed) break
        if (injected >= injectedLimit) {
          const remaining = candidates.length - index
          if (remaining > 0) log(`自动续跑：本轮已成功注入 ${injected} 个（上限 ${injectedLimit}），剩余 ${remaining} 个候选留待下次启动`)
          break
        }
        const candidate = candidates[index]!
        const { ticketId, nodeId, ref, ticket, step } = candidate
        const base = { ticketId, nodeId, round: ref.round }
        try {
          // liveness 权威：agents.get 有值说明会话还活着，交给 settlement / 用户，不自动重派。
          // 放在最前面：自动续跑刚开的新轮次还在跑时，不要因为 count=1 被误判成「已续跑仍未完成」。
          if (agents.get(ref.sessionId)) {
            outcomes.push({ ...base, action: 'skipped', reason: 'live' })
            continue
          }
          if (candidate.exhausted) {
            await service.notifyResumeBlocked(ticketId, nodeId, `已自动续跑 ${AUTO_RESUME_MAX} 次仍未完成，请人工处理（检查上一轮产出 / worktree 后手动派发）。`)
            outcomes.push({ ...base, action: 'blocked', reason: 'exhausted' })
            continue
          }
          const blocked = autoResumeBlockedReason(step, ref)
          if (blocked) {
            await service.notifyResumeBlocked(ticketId, nodeId, blocked)
            outcomes.push({ ...base, action: 'blocked', reason: 'gate_or_side_effect' })
            continue
          }
          const orchestratorSession = orchestratorCandidate(
            ticket,
            resumeState.projects.find((project) => project.id === ticket.projectId),
            { implicitInherit },
          )
          if (!orchestratorSession) {
            await service.notifyResumeBlocked(ticketId, nodeId, '任务没有编排会话（ticket.sessionId 为空且项目没有 main 会话），无法注入续跑指令。请先在编排会话里认领任务 / 手动派发。')
            outcomes.push({ ...base, action: 'blocked', reason: 'no_main_session' })
            continue
          }
          if (step.requiresWorktree === true && !ticket.worktree?.path) {
            await service.notifyResumeBlocked(ticketId, nodeId, '节点声明 requiresWorktree=true，但任务没有 worktree，无法接着上一轮做。请先 alflow_prepare_worktree，或手动派发。')
            outcomes.push({ ...base, action: 'blocked', reason: 'no_worktree' })
            continue
          }
          if (ticket.worktree?.setupFailed) {
            await service.notifyResumeBlocked(ticketId, nodeId, 'worktree 环境初始化失败（setupFailed），续跑会写坏环境。修好 setupCommands 后手动处理。')
            outcomes.push({ ...base, action: 'blocked', reason: 'setup_failed' })
            continue
          }

          // 分类：读子会话事件。读不到 = gone（重启后最常见）；有事件但没结束 = mid_turn；结束没结果 = no_result。
          let session: { events?: { type: string }[] } | undefined
          try {
            session = await deps.readSession?.(ref.sessionId)
          } catch {
            session = undefined
          }
          const reason = classifyInterruptedSession(session)
          const lastEventType = session?.events?.at(-1)?.type
          const goal = lastGoal(session?.events as Parameters<typeof lastGoal>[0])
          // 上一轮产出：即使会话已不在宿主，会话日志通常还在盘上，尽量读到（读不到写「无可读输出」）。
          let lastOutput: string | undefined
          try {
            lastOutput = deps.readSurface ? lastAssistantText(await deps.readSurface(ref.sessionId)) : undefined
          } catch {
            lastOutput = undefined
          }
          // goal 已经完成：直接结算，不重派。gate 节点缺 verdict 时只提示，不自动 pass。
          if (goal?.phase === 'complete') {
            if (step.gate === true) {
              await service.notifyResumeBlocked(
                ticketId,
                nodeId,
                '子代理目标已完成，但这是 gate 节点且没有 verdict；请 alflow_record_result 补 verdict 后再流转。',
              )
              outcomes.push({ ...base, action: 'blocked', reason: 'gate_missing_verdict' })
              continue
            }
            await service.recordResult(
              {
                ticketId,
                nodeId,
                status: 'completed',
                summary: lastOutput || '子代理目标已完成（重启恢复自动结算）',
              },
              { source: 'fallback' },
            )
            outcomes.push({ ...base, action: 'settled', reason: 'goal_complete' })
            continue
          }
          if (goal?.phase === 'blocked' || goal?.phase === 'failed') {
            await service.notifyResumeBlocked(
              ticketId,
              nodeId,
              `子代理目标 ${goal.phase}；请检查上一轮产出后决定重派或收口。`,
            )
            outcomes.push({ ...base, action: 'blocked', reason: 'goal_stopped' })
            continue
          }
          let git: { dirty: number; paths: string[] } | undefined
          if (ticket.worktree?.path && deps.gitStatus) {
            try {
              git = await deps.gitStatus(ticket.worktree.path)
            } catch {
              git = undefined
            }
          }

          // 先落盘抢占：已结束 / 已计数 / 已离开节点 → 不消耗次数。single-flight 之外再加一道读后写校验。
          const marked = await service.markNodeInterrupted(ticketId, nodeId, { reason, now: now() })
          if (!marked.marked) {
            outcomes.push({ ...base, action: 'skipped', reason: 'race_or_finished' })
            continue
          }
          const round = marked.round ?? ref.round
          const count = (ref.autoResume?.count ?? 0) + 1
          const directive = buildAutoResumeDirective({
            ticket,
            nodeId,
            nodeTitle: nodeTitleOf(ticket, nodeId),
            ref: { ...ref, round },
            reason,
            count,
            now: now(),
            ...(lastEventType ? { lastEventType } : {}),
            ...(git ? { git } : {}),
            ...(lastOutput ? { lastOutput } : {}),
            maxChars: maxDirectiveChars,
          })

          const controller = deps.getSessionController?.()
          if (!controller?.prompt) {
            await service.markAutoResumeFailed(ticketId, nodeId, '宿主没有提供 sessionController')
            await service.notifyResumeBlocked(ticketId, nodeId, '宿主没有会话投递通道（sessionController），无法自动续跑。请在编排会话手动派发。')
            outcomes.push({ ...base, action: 'failed', reason: 'no_session_controller' })
            continue
          }
          try {
            const accepted = await controller.prompt(
              {
                sessionId: orchestratorSession,
                requestId: randomUUID(),
                mode: 'queue',
                content: [{ type: 'text', text: directive }],
              },
              new AbortController().signal,
            )
            if (!accepted?.accepted) throw new Error('平台没有接受续跑指令（accepted=false）')
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            await service.markAutoResumeFailed(ticketId, nodeId, message)
            await service.notifyResumeBlocked(ticketId, nodeId, `自动续跑指令投递失败：${message.slice(0, 300)}`)
            outcomes.push({ ...base, action: 'failed', reason: 'prompt_failed' })
            continue
          }

          const wtLine = ticket.worktree?.path ? `${ticket.worktree.path}（${ticket.worktree.branch}）` : '未准备'
          await service.notifyAutoResume({
            ticketId,
            nodeId,
            round,
            count,
            reason,
            detail: `任务 #${ticket.number}「${ticket.title}」· 节点 ${nodeId}「${nodeTitleOf(ticket, nodeId)}」第 ${round} 轮\n中断原因：${AUTO_RESUME_REASON_LABEL[reason]}（${reason}）\nworktree：${wtLine}\n已请求编排会话续跑第 ${count} 次；若 10 分钟内没有新轮次，会再提醒你手动处理。`,
          })
          scheduleWatchdog(ticketId, nodeId, round)
          outcomes.push({ ...base, action: 'resumed', reason })
          injected += 1
          log(`自动续跑：任务 #${ticket.number} 节点 ${nodeId} 第 ${round} 轮（${reason}），已向 main 会话 ${orchestratorSession.slice(0, 8)} 注入指令`)
        } catch (error) {
          // 单票异常不能拖垮其它票：记失败结果 + 日志，下次启动再看。
          outcomes.push({ ...base, action: 'failed', reason: 'error' })
          warn(`自动续跑处理任务 ${ticketId} 节点 ${nodeId} 失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }

      // M32：自动续跑之后再汇总「停住但没在跑」的票，一条清单交给 main；不替 main 改状态。
      // 进程级签名在 injectRecoveryList 里去重（多个 watcher 实例不会各注入一次）。
      if (!disposed) {
        try {
          const outcome = await injectRecoveryList()
          if (outcome.injected) {
            recovery = { injected: true, listed: outcome.listed, total: outcome.total }
          } else if (outcome.total > 0) {
            recovery = { injected: false, listed: 0, total: outcome.total }
          }
        } catch (error) {
          warn(`启动恢复清单失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } finally {
      running = false
    }
    return { outcomes, ...(recovery ? { recovery } : {}) }
  }

  const boot = async (attempt: number): Promise<void> => {
    if (disposed) return
    const result = await runOnce()
    if (result.skipped === 'no_agents' && attempt === 0 && retryAfterMs !== null) {
      later(retryAfterMs ?? 90_000, async () => {
        const retry = await runOnce()
        if (retry.skipped === 'no_agents') warn('自动续跑：宿主 agents 仍不可用，本次启动跳过（不阻塞 UI）')
      })
    }
  }

  if (deps.bootAfterMs !== null) {
    later(deps.bootAfterMs ?? 20_000, () => boot(0))
  }

  return {
    runOnce,
    dispose() {
      disposed = true
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      for (const timer of watchdogs.values()) clearTimeout(timer)
      watchdogs.clear()
    },
  }
}
