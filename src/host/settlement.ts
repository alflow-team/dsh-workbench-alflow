// D3 兜底结算（01 §19 D3）：监听平台 `subagent/end`；宽限期内 main 没有回写时，用子代理最后一条 assistant 消息
// 解析 <<<ALFLOW_RESULT>>> 自动 record_result（source=fallback，幂等），解析不到就记一条「需用户决策」收件箱提醒。
// 启动后补扫一次「已绑定子会话、未回写、已运行超过宽限期」的节点，覆盖 Harness 重启丢事件的情况。
import type { WorkbenchService } from '../domain/service'
import type { NodeSessionRef, Ticket } from '../domain/types'
import { agentIsRunning, type AgentsLike, type SubagentsLike } from './platform-services'
import { parseAlflowResult, textOfContent } from '../domain/result-parse'
import { stepIdOf } from '../domain/workflow'
import {
  deriveRoundOutcome,
  lastAssistantText as lastAssistantTextFromEvents,
  stuckReasonOf,
  usageOf,
  type RoundEvent,
} from './round-outcome'

/** 平台 `subagent/end` 的 info（只声明用到的字段；id 是子会话 sessionId，name 是 subagent 的短名）。 */
export interface SubagentEndInfo {
  id?: unknown
  name?: unknown
  parentSessionId?: unknown
  stopReason?: unknown
  /** 子代理最后一条非空 assistant 消息的 content blocks。 */
  lastAssistantMessage?: unknown
}

export interface SettlementDeps {
  service: WorkbenchService
  /** 平台 ctx.on；headless 环境没有就不监听。返回取消函数。 */
  on?: (handler: (info: SubagentEndInfo) => void) => () => void
  /**
   * #40 F2：平台 agents / subagents 目录。有了才能判断「已绑定的会话是否还存活」并按平台短名纠正确绑；
   * 不传时已绑定的轮次一律不改绑（拿不到证据不放宽），只沿用原来的短名回填补空位。
   */
  agents?: AgentsLike
  subagents?: SubagentsLike
  /** 读子代理 surface（补扫用；事件自带 lastAssistantMessage 时不走这里）。 */
  readSurface?: (sessionId: string) => Promise<unknown>
  /** 读子代理原始事件（补扫用）：最后一个 turn/* 事件是 turn/end 才算结束，避免对还在跑的子代理误判。 */
  readSession?: (sessionId: string) => Promise<{ events?: RoundEvent[] } | undefined>
  /** 需要main决策时注入父会话；headless/测试可以不传。 */
  notifyParent?: (ticketId: string, text: string) => Promise<void>
  /** 卡住判定阈值，默认 15 分钟；传 null 关闭。 */
  stuckMs?: number | null
  now?: () => number
  /** main 回写的宽限期，默认 60s。 */
  graceMs?: number
  /** 启动补扫延迟，默认 15s；传 null 关闭。 */
  sweepAfterMs?: number | null
  /** 周期补扫间隔，默认 60s（事件丢失 / 处理失败时自愈）；传 null 关闭。 */
  sweepEveryMs?: number | null
  /** 诊断日志（就绪 / 补扫候选 / 结算结果），默认不输出。 */
  log?: (message: string) => void
  warn?: (message: string) => void
  /**
   * 运行时中断（Harness 重启 / 会话被释放 / workspace context 失活）时触发一次自动续跑。
    * 不传则只把轮次标成 interrupted，由用户在详情页点「继续执行」。
   */
  resume?: (target: { ticketId: string; nodeId: string }) => Promise<unknown>
}

/** 一条消息的文本：兼容 content blocks 数组、{content}、{text} 和纯字符串（平台不同版本形状不同）。 */
export function messageText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return textOfContent(value)
  if (value && typeof value === 'object') {
    const m = value as { content?: unknown; text?: unknown }
    if (typeof m.text === 'string') return m.text
    if (m.content !== undefined) return textOfContent(m.content)
  }
  return ''
}

/**
 * 子会话最后一条非空 assistant 文本。真机 `sessionQuery.readSurface` 返回的是事件日志
 * `{ events: [{ type, data: { message: { role, content } } }] }`，不是 `{ messages }`；两种形状都认。
 */
export function lastAssistantText(surface: unknown): string | undefined {
  const s = surface as { messages?: unknown; events?: unknown } | undefined
  const messages: unknown[] = Array.isArray(s?.messages) ? (s!.messages as unknown[]) : []
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string } | undefined
    if (m?.role !== 'assistant') continue
    const text = messageText(m)
    if (text.trim()) return text
  }
  const events: unknown[] = Array.isArray(s?.events) ? (s!.events as unknown[]) : []
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as { type?: string; data?: { message?: { role?: string; content?: unknown }; content?: unknown } } | undefined
    const m = e?.data?.message
    if (m?.role !== 'assistant') continue
    const text = messageText(m.content) || messageText(e?.data?.content)
    if (text.trim()) return text
  }
  return undefined
}

function canListDescendants(subagents: SubagentsLike, ticket: Ticket | undefined): boolean {
  if (!ticket?.sessionId) return false
  return typeof subagents.listDescendants === 'function' || typeof subagents.listChildren === 'function'
}

async function listCatalog(subagents: SubagentsLike, ticket: Ticket): Promise<Array<{ id?: string; name?: string; label?: string }>> {
  if (typeof subagents.listDescendants === 'function') return subagents.listDescendants(ticket.sessionId!)
  return subagents.listChildren!(ticket.sessionId!)
}

/** 只看 turn/start、turn/end：最后一个是 turn/end → 这一轮已经跑完。 */
export function sessionFinished(events: { type?: string }[] | undefined): boolean {
  if (!events) return false
  let last: string | undefined
  let sawTurn = false
  for (const e of events)
    if (e.type === 'turn/start' || e.type === 'turn/end') {
      sawTurn = true
      last = e.type
    }
  if (sawTurn) return last === 'turn/end'
  // 平台原始日志里没有 turn/* 事件时：最后一条是 assistant 消息（已给出最终答复）视为本轮结束；
  // 还在跑的会话最后一条通常是 tool/result 或别的中间事件。
  return events.length > 0 && events[events.length - 1]?.type === 'assistant/message'
}

export function createSettlementWatcher(deps: SettlementDeps) {
  const graceMs = deps.graceMs ?? 60_000
  const sweepEveryMs = deps.sweepEveryMs === undefined ? 60_000 : deps.sweepEveryMs
  const stuckMs = deps.stuckMs === undefined ? 15 * 60_000 : deps.stuckMs
  const now = deps.now ?? (() => Date.now())
  const warn = deps.warn ?? ((message: string) => console.warn(`[alflow-workbench] ${message}`))
  const log = deps.log ?? (() => undefined)
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const pending = new Map<string, ReturnType<typeof setTimeout>>()
  // M27：同一轮「没有可解析结果」只记一次日志；收件箱提醒本身已有未读去重。
  const missingLogged = new Set<string>()
  const notifiedPending = new Set<string>()
  // 同一轮同一原因在一个进程内只向 main 注入一次；收件箱有 dedupeKey，但 main 通知不能靠 60s sweep 重复刷屏。
  const notifiedMissing = new Set<string>()
  const unboundLogged = new Set<string>()
  const later = (ms: number, fn: () => Promise<void>) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      void fn().catch((error) => warn(`兜底结算失败：${(error as Error).message}`))
    }, ms)
    timer.unref?.()
    timers.add(timer)
    return timer
  }

  const notifyParent = async (ticketId: string, text: string): Promise<void> => {
    if (!deps.notifyParent) return
    let checkpoint = ''
    try {
      const { state } = await deps.service.snapshot()
      const projectId = state.tickets.find((t) => t.id === ticketId)?.projectId
      const snap = await deps.service.orchestrationSnapshot({ projectId, filter: 'needs_decision', limit: 8 })
      const summary = snap.items.map((i) => '#' + String(i.ticketNumber ?? '?') + ' ' + i.nodeId + '/' + i.reason).join('、')
      checkpoint = snap.items.length ? '[AlFlow 检查点] 待处理 ' + snap.items.length + ' 项：' + summary + '\n' : '[AlFlow 检查点] 无其它待处理项\n'
    } catch {
      checkpoint = ''
    }
    try {
      await deps.notifyParent(ticketId, checkpoint + text)
    } catch (error) {
      warn(`父会话通知失败：${(error as Error).message}`)
    }
  }

  const roundDiagnostic = (
    ticketNumber: number | undefined,
    nodeId: string,
    ref: { round?: number; agentName?: string; sessionId?: string },
    outcome: ReturnType<typeof deriveRoundOutcome>,
    gateMissingVerdict: boolean,
  ): string => {
    const status = [
      `${outcome.status}/${outcome.source}`,
      outcome.goalPhase ? `goal=${outcome.goalPhase}` : '',
      outcome.turnEndReason ? `turnEnd=${outcome.turnEndReason}` : '',
      outcome.error ? `error=${outcome.error}` : '',
      outcome.rateLimit ? '结构化429（已计入连续限流计数）' : '',
      outcome.conflict ? 'sentinel与goal冲突' : '',
    ]
      .filter(Boolean)
      .join('，')
    const suggestion = gateMissingVerdict
      ? 'alflow_record_node_result(status=completed, verdict=pass|fail, summary=...)'
      : 'alflow_read_node_session 查看后决定 alflow_record_node_result / alflow_interrupt_node / 重派'
    return [
      `[AlFlow 轮次异常] #${ticketNumber ?? '?'} 节点 ${nodeId} 第 ${ref.round ?? '?'} 轮`,
      `状态：${status}`,
      `子代理：${ref.agentName ?? nodeId}${ref.sessionId ? ` / ${ref.sessionId}` : ''}`,
      `原因：${outcome.summary.slice(0, 500)}`,
      `建议：${suggestion}`,
    ].join('\n')
  }

  /** 对一个子会话做兜底：找到引用它的未回写节点 → 推导 → 自动回写或通知 main/用户。 */
  const settle = async (
    sessionId: string,
    text?: string,
    options?: {
      orphan?: boolean
      targets?: Array<{ ticketId: string; nodeId: string; ref: NodeSessionRef }>
      events?: RoundEvent[]
    },
  ): Promise<void> => {
    const targets =
      options?.targets ??
      (await deps.service.listUnsettledNodeSessions()).filter((x) => x.ref.sessionId === sessionId)
    if (!targets.length) return
    const { state } = await deps.service.snapshot()
    const ticketById = new Map(state.tickets.map((t) => [t.id, t]))
    let events = options?.events
    // subagent/end already carries the closing assistant text. Reading the
    // complete raw session for usage alone can allocate far more memory than
    // the whole plugin needs, especially for long-running sessions.
    // #40 F3：closing message 里没有结果块时仍读事件——子代理可能把结果放在 send_message 入参里（assistant 正文没有）。
    if (!events && (text === undefined || !parseAlflowResult(text))) {
      try {
        events = (await deps.readSession?.(sessionId))?.events
      } catch {
        events = undefined
      }
    }
    for (const { ticketId, nodeId, ref } of targets) {
      let body = text
      if (body === undefined) {
        const fromEvents = lastAssistantTextFromEvents(events)
        if (fromEvents) body = fromEvents
        if (body === undefined) {
          try {
            body = lastAssistantText(await deps.readSurface?.(sessionId))
          } catch {
            body = undefined
          }
        }
      }
      const outcome = deriveRoundOutcome(events, body)
      const usage = usageOf(events)
      const ticket = ticketById.get(ticketId)
      const step = ticket?.workflowSteps.find((s) => stepIdOf(s) === nodeId)
      const gateMissingVerdict = step?.gate === true && outcome.status === 'completed' && !outcome.verdict
      // 运行时中断不是 agent 的 failed 结果：标 interrupted，保留轮次给续跑接管，不写 finishedAt / summary 当 gate 判定。
      // #80 审查 r2 M1：若本轮带结构化 429 信号（会话释放 / inactive context 也可能是限流打死的），
      // 不能先标 interrupted 就立即 auto-resume 重派——走下面的 autoSettle → recordResult(rateLimit)，
      // 按同票同节点连续计数 + 1/2/4/8 分钟独立退避，第 3 次熔断。
      if (outcome.runtimeInterrupted && !outcome.rateLimit && !ref.interruptedAt) {
        const reason = sessionFinished(events) ? 'no_result' : 'mid_turn'
        const marked = await deps.service.markNodeInterrupted(ticketId, nodeId, {
          reason,
          now: now(),
          autoResume: false,
          note: `节点「${nodeId}」第 ${ref.round} 轮运行时中断（${outcome.turnEndReason ?? outcome.error ?? 'unknown'}），已标记为可继续执行。`,
        })
        if (marked.marked) {
          log(
            `结算 ${nodeId}(${ref.agentName})：运行时中断（${outcome.turnEndReason ?? outcome.error ?? 'unknown'}），已标记 interrupted 并触发续跑`,
          )
          if (deps.resume) {
            try {
              await deps.resume({ ticketId, nodeId })
            } catch (error) {
              warn(`运行时中断触发自动续跑失败：${(error as Error).message}`)
            }
          }
          continue
        }
      }
      // #80 审查 r4/r5 B1：结构化 429 打死的轮次（goal blocked / goal active + turn completed / unknown 等）
      // 由 round-outcome 归一为 failed+rateLimit。下面统一按「限流失败」自动结算（不写缺结果提醒 / user_action_required）。
      // hasSentinel 的 blocked / conflict 保留 sentinel 结果走人工确认（不吞掉 agent 自己写的结论），
      // 但会先记一次限流 strike（同轮幂等）→ 后续 recover 带退避，不立即重派。
      const rateLimitAutoFailed = outcome.rateLimit === true && !outcome.hasSentinel && !gateMissingVerdict
      const autoStatus = rateLimitAutoFailed
        ? 'failed'
        : outcome.status === 'completed' || outcome.status === 'failed'
          ? outcome.status
          : undefined
      const autoSettle = !!autoStatus && !gateMissingVerdict && (rateLimitAutoFailed || !outcome.conflict)
      if (!autoSettle && outcome.rateLimit === true && !gateMissingVerdict) {
        const struck = await deps.service.recordRateLimitStrike(ticketId, nodeId, {
          now: now(),
          detail: outcome.summary,
          round: ref.round,
        })
        log(
          `结算 ${nodeId}(${ref.agentName})：${outcome.status}${outcome.conflict ? '/conflict' : ''} + 结构化 429；` +
            `保留 sentinel 人工确认，但先记第 ${struck.strikes} 次限流 strike（后续 recover 按独立退避）`,
        )
        if (struck.blocked) {
          // 第 3 次已熔断：票转 blocked(waiting_host)，不再写 user_action_required / 缺结果提醒。
          await deps.service.markNodeEndedNoResult(ticketId, nodeId, {
            round: ref.round,
            reason: outcome.status,
          })
          continue
        }
      }
      if (autoSettle) {
        log(
          `结算 ${nodeId}(${ref.agentName})：${outcome.source} 兜底回写 status=${autoStatus}${outcome.verdict ? ` verdict=${outcome.verdict}` : ''}`,
        )
        await deps.service.recordResult(
          {
            ticketId,
            nodeId,
            round: ref.round,
            status: autoStatus,
            summary: outcome.summary,
            ...(outcome.verdict ? { verdict: outcome.verdict } : {}),
            ...(outcome.outputs ? { outputs: outcome.outputs } : {}),
            ...(outcome.questions ? { questions: outcome.questions } : {}),
            ...(usage ? { usage } : {}),
          },
          // #80：结构化 429 信号交给 service → 同票同节点连续计数、1/2/4/8 分钟独立退避、≥3 次熔断。
          { source: 'fallback', ...(outcome.rateLimit ? { rateLimit: true } : {}) },
        )
        if (outcome.rateLimit) {
          log(`结算 ${nodeId}(${ref.agentName})：429 限流，按独立退避表重排（不写缺结果提醒）`)
        } else if (outcome.status === 'failed') {
          // 自动回写只解决状态，不解决「下一步怎么办」：transport / 429 / context overflow 必须让 main 知道。
          const key = `${ticketId}:${nodeId}:${ref.round}:auto:${outcome.status}:${outcome.source}`
          if (!notifiedMissing.has(key)) {
            notifiedMissing.add(key)
            await notifyParent(
              ticketId,
              [
                `[AlFlow 轮次异常] #${ticket?.number ?? '?'} 节点 ${nodeId} 第 ${ref.round ?? '?'} 轮`,
                `状态：failed/${outcome.source}${outcome.error ? `，error=${outcome.error}` : ''}`,
                `子代理：${ref.agentName ?? nodeId}${ref.sessionId ? ` / ${ref.sessionId}` : ''}`,
                '已按 failed 自动回写；请决定 alflow_dispatch(force=true) 重试，或 alflow_record_node_result / alflow_move_ticket 收口。',
              ].join('\n'),
            )
          }
        }
        continue
      }
      if (outcome.hasSentinel && outcome.status === 'unknown') {
        // sentinel 存在但 JSON 坏了：按「没有可解析结果」处理，不猜。
        const key = `${ticketId}:${nodeId}:${ref.round}:${outcome.status}:${outcome.source}`
        if (!missingLogged.has(key)) {
          missingLogged.add(key)
          log(`结算 ${nodeId}(${ref.agentName})：发现 ALFLOW_RESULT 标记但解析失败`)
        }
      }
      if (ref.interruptedAt) {
        // M31：host 已判定这一轮中断并接管续跑，不要再写「请手动回写」，避免两条重复提醒。
        log(`结算 ${nodeId}(${ref.agentName})：已由自动续跑接管，跳过缺结果提醒`)
        continue
      }
      if (options?.orphan) {
        // 孤儿轮次：票已终态 / 节点已不是当前节点。不再打扰用户，直接收口，避免 open round 永久挂着。
        await deps.service.finishNodeRound(ticketId, nodeId, `轮次已被取代，未解析到结果（${outcome.status}/${outcome.source}）`)
        log(`结算 ${nodeId}(${ref.agentName})：孤儿轮次，已标记结束（${outcome.status}/${outcome.source}）`)
        continue
      }
      // 显式落「已结束待回写」：UI / snapshot 不再把它当 running，compaction 后 main 也能从快照恢复。
      await deps.service.markNodeEndedNoResult(ticketId, nodeId, {
        round: ref.round,
        reason: gateMissingVerdict ? 'gate_missing_verdict' : outcome.status,
      })
      const inboxReason = gateMissingVerdict
        ? 'gate_missing_verdict'
        : outcome.conflict
          ? 'result_conflict'
          : outcome.status === 'blocked'
            ? 'agent_yielded'
            : 'missing_result'
      const detail = gateMissingVerdict
        ? `子代理「${ref.agentName ?? nodeId}」目标已完成，但这是 gate 节点且没有 verdict；请 alflow_record_node_result 补 verdict 后再流转。`
        : outcome.conflict
          ? `子代理「${ref.agentName ?? nodeId}」的 ALFLOW_RESULT 与 goal 终态冲突（${outcome.status}/${outcome.source}）` +
            `${outcome.rateLimit ? '；本轮带结构化 429 信号（已计入连续限流计数）' : ''}，请人工确认后回写。`
          : outcome.status === 'blocked'
            ? `子代理「${ref.agentName ?? nodeId}」已结束，但目标还没有完成` +
              `${outcome.rateLimit ? '；本轮带结构化 429 信号（已计入连续限流计数）' : ''}；请决定续跑、回写或中断。`
            : undefined
      const created = await deps.service.notifyResultMissing(ticketId, nodeId, ref.agentName, {
        round: ref.round,
        reason: inboxReason,
        ...(detail ? { detail } : {}),
      })
      const key = `${ticketId}:${nodeId}:${ref.round}:${outcome.status}:${outcome.source}`
      if (!notifiedMissing.has(key)) {
        notifiedMissing.add(key)
        await notifyParent(ticketId, roundDiagnostic(ticket?.number, nodeId, ref, outcome, gateMissingVerdict))
      }
      if (created && !missingLogged.has(key)) {
        missingLogged.add(key)
        const label = outcome.status === 'unknown' && !outcome.hasSentinel ? '没有可解析的 ALFLOW_RESULT' : `${outcome.status}/${outcome.source}`
        log(`结算 ${nodeId}(${ref.agentName})：${label}，已通知 main + 收件箱`)
      }
    }
  }

  /** subagent/end 立即通知：closing message 没有 sentinel 时，先告诉 main「结果待回写」，不等 60s。 */
  const notifyEndedPending = async (sessionId: string, text: string): Promise<void> => {
    if (!deps.notifyParent || parseAlflowResult(text)) return
    const targets = (await deps.service.listUnsettledNodeSessions()).filter((x) => x.ref.sessionId === sessionId)
    for (const { ticketId, nodeId, ref } of targets) {
      const key = `${ticketId}:${nodeId}:${ref.round}:pending`
      if (notifiedPending.has(key)) continue
      notifiedPending.add(key)
      await notifyParent(
        ticketId,
        [
          `[AlFlow 轮次结束] 节点 ${nodeId} 第 ${ref.round ?? '?'} 轮：子代理已结束，结果待回写。`,
          `子代理：${ref.agentName ?? nodeId}`,
          `最后输出：${text.slice(0, 300)}`,
          `建议：alflow_record_node_result(...)；host 会在 60s 后尝试自动结算，已结算请忽略。`,
        ].join('\n'),
      )
    }
  }

  /** 已派发但没绑定真实 session id：main 必须知道，否则这一轮会从所有查询里消失。 */
  const notifyUnbound = async (): Promise<void> => {
    const targets = await deps.service.listUnboundNodeSessions({ olderThanMs: graceMs })
    for (const { ticketId, nodeId, ref } of targets) {
      const key = `${ticketId}:${nodeId}:${ref.round}:unbound`
      if (unboundLogged.has(key)) continue
      unboundLogged.add(key)
      await deps.service.notifyResultMissing(ticketId, nodeId, ref.agentName, {
        round: ref.round,
        reason: 'unbound',
        detail: `子代理「${ref.agentName ?? nodeId}」已派发但还没绑定真实会话；请 alflow_bind_node_child 绑定，或重新派发 / 标记结束。`,
      })
      await notifyParent(
        ticketId,
        [
          `[AlFlow 轮次异常] 节点 ${nodeId} 第 ${ref.round ?? '?'} 轮`,
          '状态：unbound（已派发但未绑定真实 sessionId）',
          `子代理：${ref.agentName ?? nodeId}`,
          '建议：alflow_bind_node_child 绑定真实 sessionId；绑定不到就 alflow_dispatch(force=true) 重派，或 alflow_interrupt_node / 标记结束。',
        ].join('\n'),
      )
      log(`结算 ${nodeId}(${ref.agentName})：unbound，已通知 main + 收件箱`)
    }
  }

  const isBoundAlive = (sessionId: string) => (deps.agents ? agentIsRunning(deps.agents.get(sessionId)) : true)

  /**
   * #40 F2：结束事件到达时先把错绑纠正过来。宿主派发拿到的 childSessionId 可能不是真实子会话（#30 第 3 轮），
   * 只按 `ref.sessionId === 事件 id` 找轮次会永远匹配不到、兜底从不触发。这里按「平台短名 = 当前轮 agentName +
   * 父会话属于本票 + 原绑定会话不存活」改绑（旧 id 记入 sessionAliases），再沿用原有的短名回填补空位。
   */
  const correctBindingOnEnd = async (info: SubagentEndInfo): Promise<void> => {
    const id = typeof info?.id === 'string' ? info.id : ''
    const name = typeof info.name === 'string' ? info.name : ''
    if (!id || !name) return
    const parent = typeof info.parentSessionId === 'string' ? info.parentSessionId : undefined
    try {
      const adopted = await deps.service.adoptNodeChildSessionByAgentName({
        agentName: name,
        childSessionId: id,
        ...(parent ? { parentSessionId: parent } : {}),
        isBoundAlive,
      })
      if (adopted.outcome === 'adopted') {
        log(`结算 ${adopted.nodeId ?? '?'}：结束事件纠正绑定 ${String(adopted.previousSessionId).slice(0, 8)} → ${id.slice(0, 8)}（第 ${adopted.round} 轮）`)
      }
      // #40 R1：无父会话且短名命中多张票 → 不纠绑；也不再去填空位（bindNodeChildByAgentName 同口径会拒绝），直接结束。
      if (adopted.outcome === 'ambiguous') {
        warn(`结束事件 ${name}(${id.slice(0, 8)}) 无父会话且命中多张票，不纠正绑定、不结算`)
        return
      }
    } catch (error) {
      warn(`结束事件纠正绑定失败：${(error as Error).message}`)
    }
    await deps.service.bindNodeChildByAgentName(name, id, parent).catch(() => false)
  }

  /**
   * #40 F2 补扫：事件丢失（Harness 重启）时，对「已绑定但绑定会话不存活、仍未结算」的当前轮，
   * 用平台目录里同名（agentName）的后代把绑定纠正过来，否则补扫读不到会话、这一轮永远结不了。
   */
  const repairMisbound = async (targets: Array<{ ticketId: string; nodeId: string; ref: NodeSessionRef }>): Promise<void> => {
    if (!deps.agents || !deps.subagents) return
    const { state } = await deps.service.snapshot()
    for (const { ticketId, nodeId, ref } of targets) {
      if (!ref.sessionId || isBoundAlive(ref.sessionId)) continue
      const ticket = state.tickets.find((t) => t.id === ticketId)
      if (!canListDescendants(deps.subagents, ticket)) continue
      let entries: Array<{ id?: string; name?: string; label?: string }> = []
      try {
        entries = await listCatalog(deps.subagents!, ticket!)
      } catch {
        continue
      }
      const matches = entries.filter((e) => (e.name ?? e.label ?? '') === ref.agentName && e.id !== ref.sessionId)
      // 同名多条（历史轮次的子代理）不猜：只认目录里还找得到、且唯一的那一个。
      if (matches.length !== 1) continue
      const adopted = await deps.service
        .adoptNodeChildSession({ ticketId, nodeId, childSessionId: matches[0]!.id!, reason: 'end-event', isBoundAlive })
        .catch(() => undefined)
      if (adopted?.outcome === 'adopted') {
        log(`结算 ${nodeId}(${ref.agentName})：补扫纠正绑定 ${String(adopted.previousSessionId).slice(0, 8)} → ${matches[0]!.id!.slice(0, 8)}`)
        ref.sessionId = matches[0]!.id!
      }
    }
  }

  let handler: ((info: SubagentEndInfo) => void) | undefined
  let unsubscribe: (() => void) | undefined
  if (deps.on) {
    handler = (info) => {
      const id = typeof info?.id === 'string' ? info.id : ''
      if (!id) return
      // #40 F2：先纠正确绑；main 还没 bind 时再按平台短名回填 sessionId，兜底才能找到引用。
      const bindPromise = correctBindingOnEnd(info).catch(() => undefined)
      const text = messageText(info.lastAssistantMessage) || undefined
      const previous = pending.get(id)
      if (previous) clearTimeout(previous)
      if (text) {
        void (async () => {
          await bindPromise
          await notifyEndedPending(id, text)
        })().catch((error) => warn(`结束通知失败：${(error as Error).message}`))
      }
      pending.set(
        id,
        later(graceMs, async () => {
          pending.delete(id)
          await settle(id, text)
        }),
      )
    }
    unsubscribe = deps.on(handler)
  }

  // 补扫：只处理「已结束」的子会话（最后一个 turn/* 事件是 turn/end），还在跑的留给他们自己的 subagent/end。
  // 启动扫一次（覆盖 Harness 重启丢事件）；之后周期扫（覆盖事件丢失 / 处理失败），让兜底能自愈。
  const sweep = async () => {
    if (!deps.readSession) return
    const targets = await deps.service.listUnsettledNodeSessions({ olderThanMs: graceMs })
    await repairMisbound(targets).catch(() => undefined)
    for (const { ref } of targets) {
      if (!ref.sessionId || pending.has(ref.sessionId)) continue
      const session = await deps.readSession!(ref.sessionId).catch(() => undefined)
      if (!sessionFinished(session?.events)) continue
      await settle(ref.sessionId, undefined, { events: session?.events })
    }
    const orphan = await deps.service.listOrphanNodeSessions({ olderThanMs: graceMs })
    for (const { ref } of orphan) {
      if (!ref.sessionId || pending.has(ref.sessionId)) continue
      const session = await deps.readSession!(ref.sessionId).catch(() => undefined)
      if (!sessionFinished(session?.events)) continue
      await settle(ref.sessionId, undefined, {
        orphan: true,
        targets: orphan.filter((x) => x.ref.sessionId === ref.sessionId),
        events: session?.events,
      })
    }
    await notifyUnbound()
    if (stuckMs === null) return
    const running = await deps.service.listUnsettledNodeSessions({ olderThanMs: stuckMs })
    for (const { ticketId, nodeId, ref } of running) {
      if (!ref.sessionId || pending.has(ref.sessionId)) continue
      const session = await deps.readSession!(ref.sessionId).catch(() => undefined)
      if (sessionFinished(session?.events)) continue
      const reason = stuckReasonOf(session?.events, now(), stuckMs)
      if (!reason) continue
      const marked = await deps.service.markNodeStuck(ticketId, nodeId, { reason, now: now() })
      if (!marked.marked) continue
      await deps.service.notifyResultMissing(ticketId, nodeId, ref.agentName, {
        round: ref.round,
        reason: 'stuck',
        detail: `子代理「${ref.agentName ?? nodeId}」第 ${ref.round} 轮判定为卡住：${reason}。请 alflow_interrupt_node 中断，或 alflow_read_node_session 查看后决定。`,
      })
      await notifyParent(
        ticketId,
        [
          `[AlFlow 轮次异常] 节点 ${nodeId} 第 ${ref.round ?? '?'} 轮`,
          `状态：stuck（${reason}）`,
          `子代理：${ref.agentName ?? nodeId}${ref.sessionId ? ` / ${ref.sessionId}` : ''}`,
          '建议：alflow_interrupt_node 中断，或 alflow_read_node_session 查看后决定重派 / 收口。',
        ].join('\n'),
      )
      log(`结算 ${nodeId}(${ref.agentName})：stuck（${reason}），已通知 main + 收件箱`)
    }
  }
  const sweepTimer = deps.readSession && deps.sweepAfterMs !== null ? later(deps.sweepAfterMs ?? 15_000, sweep) : undefined
  const sweepInterval =
    deps.readSession && sweepEveryMs ? setInterval(() => void sweep().catch((error) => warn(`周期补扫失败：${(error as Error).message}`)), sweepEveryMs) : undefined
  sweepInterval?.unref?.()

  return {
    settle,
    dispose() {
      unsubscribe?.()
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      pending.clear()
      notifiedPending.clear()
      notifiedMissing.clear()
      unboundLogged.clear()
      if (sweepTimer) clearTimeout(sweepTimer)
      if (sweepInterval) clearInterval(sweepInterval)
    },
  }
}
