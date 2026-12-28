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
  prompt?: string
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

/** 宿主 remoteEdit 的失败结果码（显式白名单）：只有这些算失败，成功结果即使带 code 字段也不误判。 */
const SCHEDULE_FAILURE_CODES = new Set(['schedule_not_found', 'schedule_conflict'])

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
      return {
        id: entry.id,
        title: entry.title || binding?.title || entry.id,
        ...(entry.prompt ? { prompt: entry.prompt } : {}),
        ...(entry.scheduledAt ? { scheduledAt: entry.scheduledAt } : {}),
        status: entry.status ?? 'unknown',
        bound: !!binding,
        ...(binding?.workflowId ? { workflowId: binding.workflowId } : {}),
        ...(entry.lastDelivery?.deliveredAt ? { lastDeliveredAt: entry.lastDelivery.deliveredAt } : {}),
      }
    }),
  }
}

/** 启停一条宿主定时任务（宿主是唯一事实来源，工作台不存启停状态）。 */
export async function setAutomationActive(
  ctx: HostLike | undefined,
  scheduleId: string,
  active: boolean,
): Promise<{ ok: boolean; code?: string; message?: string; entry?: unknown }> {
  const schedule = PlatformServices.schedule(ctx)
  if (!schedule || typeof schedule.remoteEdit !== 'function') {
    return { ok: false, code: 'schedule_unavailable', message: '宿主没有提供定时任务管理接口。' }
  }
  const result = await schedule.remoteEdit({ id: scheduleId, action: 'update', patch: { active } })
  const code = result && typeof result === 'object' && typeof (result as { code?: unknown }).code === 'string'
    ? (result as { code: string }).code
    : ''
  if (SCHEDULE_FAILURE_CODES.has(code)) {
    return { ok: false, code, message: `宿主拒绝了启停操作：${code}` }
  }
  return { ok: true, entry: result }
}
