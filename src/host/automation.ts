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
  lastDeliveredAt?: string
}

export interface AutomationListResult {
  supported: boolean
  automations: AutomationView[]
  /** 读取宿主目录失败时的原因；界面显示错误态，不反复弹同一条错误。 */
  error?: string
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
