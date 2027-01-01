// 自动化入口（宿主定时任务）：读取宿主 schedule 目录 + 工作台侧的「绑定哪套流程」。
//
// 事实来源：
// - 名称 / 下次触发时间 / 启停 / 最近一次投递：宿主 schedule 服务（catalog / remoteEdit）。
// - 绑定到哪个项目、触发后建票用哪套流程：工作台项目字段 project.automations（随项目同步）。
// 宿主没有 schedule 服务时 supported=false，界面不展示自动化页。

import type { Project } from '../domain/types'
import type { HostLike } from './platform-services'
import { PlatformServices } from './platform-services'

export interface ScheduleDeliveryLike {
  scheduledAt?: string
  deliveredAt?: string
}

export interface ScheduleCatalogEntryLike {
  id: string
  title?: string
  prompt?: string
  scheduledAt?: string
  status?: 'active' | 'paused' | 'ended'
  kind?: string
  target?: { kind?: string; sessionId?: string }
  lastDelivery?: ScheduleDeliveryLike
  updatedAt?: string
}

export interface ScheduleLike {
  catalog?(): Promise<ScheduleCatalogEntryLike[]>
  remoteEdit?(
    request: { id: string; action: 'update'; patch: { active?: boolean } },
    signal?: AbortSignal,
  ): Promise<unknown>
}

export interface AutomationView {
  id: string
  title: string
  /** #24 FR-13：只有绑定到本项目的条目带 prompt 预览（≤ 200 字，换行折叠为空格）；未绑定条目不带任何 prompt 字段。 */
  promptPreview?: string
  promptTruncated?: boolean
  /** 下次触发时间（宿主给的是 ISO 字符串）。 */
  scheduledAt?: string
  status: 'active' | 'paused' | 'ended' | 'unknown'
  /** 是否已绑定到本项目。 */
  bound: boolean
  /** 触发后建票用哪套流程；缺省用项目默认流程。 */
  workflowId?: string
  /**
   * #69 / #163：这条绑定的项目自动化会话登记（事实来源 = project.automations[].sessionId）。
   * 自动化会话在绑定项目内有最小写权限（allowlist），永不成为票 owner。
   */
  sessionId?: string
  /** 是否已登记自动化会话（sessionId 非空）。 */
  sessionRegistered: boolean
  /** 已绑定流程但尚未登记会话（bound && !registered）——写模式前置未满足。 */
  sessionPending: boolean
  /** 宿主 schedule 目录里的 target.sessionId（供 main 核对 / 重新绑定补登）。 */
  targetSessionId?: string
  lastDeliveredAt?: string
}

export interface AutomationListResult {
  supported: boolean
  automations: AutomationView[]
  /** 读取宿主目录失败时的原因；界面显示错误态，不反复弹同一条错误。 */
  error?: string
}

/** #69 代码审查 r7 R-3：登记项目自动化会话前的 id 校验失败原因。 */
export interface AutomationSessionIdProblem {
  code: 'automation_session_mismatch' | 'automation_session_unverifiable'
  message: string
}

const SESSION_ID_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

/** 会话 id 的「形」：uuid 段归一成 <uuid>（`session-<uuid>` 与裸 uuid 不同形）。 */
export function automationSessionIdShape(sessionId: string): string {
  return sessionId.trim().toLowerCase().replace(SESSION_ID_UUID, '<uuid>')
}

/**
 * #69 代码审查 r7 R-3：项目自动化会话登记必须用平台会话 id 原样。
 *
 * 按顺序，满足任一条即放行（目录不可用 / 无 live agent 时只看形态，fail-closed）：
 *  1) 与同 scheduleId 的目录 target.sessionId 精确一致——不一致直接拒绝（automation_session_mismatch）；
 *  2) agents.get(id) 有 live agent（证明是平台会话 id）；
 *  3) 与目录里其它 target.sessionId 同形（冷态预登记的 new_once 预留会话，当前形如 session-<uuid>）。
 */
export function automationSessionIdProblem(
  entries: ScheduleCatalogEntryLike[] | undefined,
  scheduleId: string,
  sessionId: string,
  hasLiveAgent: boolean,
): AutomationSessionIdProblem | undefined {
  const list = (entries ?? []).filter((entry) => entry && typeof entry.id === 'string')
  const target = list.find((entry) => entry.id === scheduleId)?.target?.sessionId?.trim()
  if (target) {
    if (target !== sessionId) {
      return {
        code: 'automation_session_mismatch',
        message:
          `项目自动化会话 id 与宿主 schedule 目录不一致：定时任务「${scheduleId}」的 target.sessionId 是 ${target}，` +
          `不是 ${sessionId}。请用平台会话 id 原样登记；不传 sessionId 时按目录回退。`,
      }
    }
    return undefined
  }
  if (hasLiveAgent) return undefined
  const shape = automationSessionIdShape(sessionId)
  if (
    list.some((entry) => {
      const other = entry.target?.sessionId?.trim()
      return !!other && automationSessionIdShape(other) === shape
    })
  ) {
    return undefined
  }
  return {
    code: 'automation_session_unverifiable',
    message:
      `无法确认 ${sessionId} 是平台会话 id：它不在宿主 schedule 目录里、没有 live 会话，` +
      '也与目录里已有的 target.sessionId 不同形。项目自动化会话必须登记平台会话 id 原样（如 session-<uuid>）。',
  }
}

/** host 侧校验入口：读目录 + agents.get，再调纯函数（目录不可用 → 不抛，按无目录 fail-closed）。 */
export async function checkAutomationSessionId(
  ctx: HostLike | undefined,
  scheduleId: string,
  sessionId: string,
): Promise<AutomationSessionIdProblem | undefined> {
  let entries: ScheduleCatalogEntryLike[] | undefined
  try {
    const raw = await PlatformServices.schedule(ctx)?.catalog?.()
    entries = Array.isArray(raw) ? raw : undefined
  } catch {
    entries = undefined
  }
  const hasLiveAgent = !!PlatformServices.agents(ctx)?.get?.(sessionId)
  return automationSessionIdProblem(entries, scheduleId, sessionId, hasLiveAgent)
}

/** 读宿主定时任务目录，并合并本项目的绑定。宿主没有 schedule 服务时 supported=false。 */
export async function readProjectAutomations(
  ctx: HostLike | undefined,
  project: Pick<Project, 'automations'> | undefined,
): Promise<AutomationListResult> {
  const schedule = PlatformServices.schedule(ctx)
  if (!schedule || typeof schedule.catalog !== 'function') return { supported: false, automations: [] }
  let entries: ScheduleCatalogEntryLike[]
  try {
    entries = await schedule.catalog()
  } catch (error) {
    // 宿主异常 / 断开：返回错误态（supported 仍为 true，宿主确实提供接口），不把异常抛给 30s 轮询。
    return { supported: true, automations: [], error: error instanceof Error ? error.message : String(error) }
  }
  const bindings = new Map((project?.automations ?? []).map((binding) => [binding.scheduleId, binding]))
  return {
    supported: true,
    automations: (Array.isArray(entries) ? entries : []).map((entry) => {
      const binding = bindings.get(entry.id)
      const prompt = binding && typeof entry.prompt === 'string'
        ? entry.prompt.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()
        : ''
      return {
        id: entry.id,
        title: entry.title || binding?.title || entry.id,
        // L-S2 / #24 FR-13.1：未绑定条目不带任何 prompt 字段（宿主全部 schedule 的 prompt 不回给界面与 main）。
        ...(binding
          ? { promptPreview: prompt.slice(0, 200), promptTruncated: prompt.length > 200 }
          : {}),
        ...(entry.scheduledAt ? { scheduledAt: entry.scheduledAt } : {}),
        status: entry.status ?? 'unknown',
        bound: !!binding,
        ...(binding?.workflowId ? { workflowId: binding.workflowId } : {}),
        // #163 §4.4：每条带会话登记状态 + 宿主目录里的 target.sessionId（供 main 核对登记）。
        ...(binding?.sessionId ? { sessionId: binding.sessionId } : {}),
        sessionRegistered: !!binding?.sessionId,
        sessionPending: !!binding && !binding.sessionId,
        ...(entry.target?.sessionId?.trim() ? { targetSessionId: entry.target.sessionId.trim() } : {}),
        ...(entry.lastDelivery?.deliveredAt ? { lastDeliveredAt: entry.lastDelivery.deliveredAt } : {}),
      }
    }),
  }
}

/**
 * #24 FR-13.2 / AC-50：按需读一条绑定 schedule 的 prompt 全文。
 * scheduleId 必须已绑定本项目，否则 schedule_not_bound（422）——未绑定条目连全文都拿不到。
 */
export async function readAutomationPrompt(
  ctx: HostLike | undefined,
  project: Pick<Project, 'automations'> | undefined,
  scheduleId: string,
): Promise<{ ok: true; prompt: string } | { ok: false; code: string; message: string }> {
  if (!project || !(project.automations ?? []).some((binding) => binding.scheduleId === scheduleId)) {
    return { ok: false, code: 'schedule_not_bound', message: '这条定时任务没有绑定到本项目。' }
  }
  const schedule = PlatformServices.schedule(ctx)
  if (!schedule || typeof schedule.catalog !== 'function') {
    return { ok: false, code: 'schedule_unavailable', message: '宿主没有提供定时任务管理接口。' }
  }
  try {
    const entries = await schedule.catalog()
    const entry = (Array.isArray(entries) ? entries : []).find((item) => item.id === scheduleId)
    if (!entry) return { ok: false, code: 'schedule_not_found', message: '宿主里找不到这条定时任务。' }
    return { ok: true, prompt: typeof entry.prompt === 'string' ? entry.prompt : '' }
  } catch (error) {
    return { ok: false, code: 'schedule_unavailable', message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 启停一条宿主定时任务（宿主是唯一事实来源，工作台不存启停状态）。
 *
 * L-S3：
 * - 只允许启停**本项目绑定过**的 scheduleId（project.automations）；不在绑定里 → schedule_not_bound。
 *   宿主命令必须传 projectId 对应的 project，不能拿别的项目的 scheduleId 来启停。
 * - 宿主 remoteEdit 的失败判定改为 fail-closed：结果里带任何 code 都算失败（契约里
 *   ScheduleEditResult 的失败分支是 schedule_not_found / schedule_conflict，成功是
 *   ScheduleCatalogEntry 且没有 code）。以前用固定失败码白名单，未知错误码（如
 *   host_unknown_error）会被误当成功。
 */
export async function setAutomationActive(
  ctx: HostLike | undefined,
  scheduleId: string,
  active: boolean,
  project: Pick<Project, 'automations'>,
): Promise<{ ok: boolean; code?: string; message?: string; entry?: unknown }> {
  if (!project || !(project.automations ?? []).some((binding) => binding.scheduleId === scheduleId)) {
    return { ok: false, code: 'schedule_not_bound', message: '这个定时任务没有绑定到当前项目，不能启停。' }
  }
  const schedule = PlatformServices.schedule(ctx)
  if (!schedule || typeof schedule.remoteEdit !== 'function') {
    return { ok: false, code: 'schedule_unavailable', message: '宿主没有提供定时任务管理接口。' }
  }
  const result = await schedule.remoteEdit({ id: scheduleId, action: 'update', patch: { active } })
  const code = result && typeof result === 'object' && typeof (result as { code?: unknown }).code === 'string'
    ? (result as { code: string }).code
    : ''
  if (code) {
    return { ok: false, code, message: `宿主拒绝了启停操作：${code}` }
  }
  if (result && typeof result === 'object' && ((result as { ok?: unknown }).ok === false || (result as { isError?: unknown }).isError === true)) {
    return { ok: false, code: 'schedule_host_error', message: '宿主拒绝了启停操作（未给出错误码）。' }
  }
  if (!result || typeof result !== 'object') {
    return { ok: false, code: 'schedule_host_error', message: '宿主返回了无法识别的启停结果。' }
  }
  return { ok: true, entry: result }
}
