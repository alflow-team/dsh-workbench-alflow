// #164 引用点击后的导航动作：全部复用既有 host 解析与统一应用器（只读导航，不写票）。
import { navigateFromReference } from './navigation'
import type { TicketRoundRef } from './ticket-ref-context'

/**
 * #164 复审 B1：DSH 侧 inbox 守卫。
 * 已知事件集合（目录快照）里没有该事件 → 退化成打开收件箱列表 + 轻提示，不把 event_not_found 抛给界面。
 * 集合未知（目录未就绪 / 加载失败）时保持原参数交给 host 解析。
 */
export function resolveInboxReference(
  eventId: string | undefined,
  knownEventIds: ReadonlySet<string> | undefined,
): { eventId?: string; notice?: string } {
  if (!eventId) return {}
  if (!knownEventIds) return { eventId }
  if (knownEventIds.has(eventId)) return { eventId }
  return { notice: '未找到该收件箱事件，已打开收件箱' }
}

/**
 * #164 复审 B1：项目切换守卫。
 * 目录快照可用时，项目不存在 / 已归档 → 不导航 + 轻提示；快照不可用时交给 host 解析。
 */
export function resolveProjectReference(
  projectId: string,
  projects: ReadonlyMap<string, { archived?: boolean }> | undefined,
): { ok: boolean; notice?: string } {
  if (!projects) return { ok: true }
  const project = projects.get(projectId)
  if (!project || project.archived === true) return { ok: false, notice: '项目不存在或已归档，未切换' }
  return { ok: true }
}

/** 归档会话预检（与工作台 `service.archivedSessionIds` 同语义）。 */
export function isArchivedSessionReference(
  sessionId: string,
  archivedSessionIds: readonly string[] | undefined,
): boolean {
  return archivedSessionIds?.includes(sessionId) === true
}

export function openTicketReference(
  ticketId: string,
  round?: TicketRoundRef,
  notify?: (text: string) => void,
): ReturnType<typeof navigateFromReference> {
  if (!round) return navigateFromReference({ action: 'open_ticket', ticket: ticketId })
  return navigateFromReference({ action: 'open_round', ticket: ticketId, node: round.node, round: round.round }).then((result) => {
    if (result && result.ok === false) {
      notify?.('未找到这一轮，已打开任务详情')
      return navigateFromReference({ action: 'open_ticket', ticket: ticketId })
    }
    return result
  })
}

export function openInboxReference(eventId?: string): ReturnType<typeof navigateFromReference> {
  return navigateFromReference({ action: 'open_inbox', ...(eventId ? { event: eventId } : {}) })
}

export function openProjectReference(projectId: string): ReturnType<typeof navigateFromReference> {
  return navigateFromReference({ action: 'open_board', project: projectId })
}

export function openDocumentReference(ticketId: string, href: string): ReturnType<typeof navigateFromReference> {
  return navigateFromReference({ action: 'open_document', ticket: ticketId, document: href })
}

export function openSessionReference(
  openSession: ((sessionId: string) => unknown) | undefined,
  sessionId: string,
  notify: (text: string) => void,
  archivedSessionIds?: () => readonly string[] | undefined,
): void {
  if (!openSession) {
    notify('无法打开该会话：当前宿主未提供会话切换能力')
    return
  }
  // #164 复审 B1：先查归档列表，归档 / 不存在 → 不切换 + 轻提示（DSH 原生 openSession 不看归档）。
  let archived = false
  try {
    archived = isArchivedSessionReference(sessionId, archivedSessionIds?.())
  } catch {
    archived = false
  }
  if (archived) {
    notify('无法打开该会话：已归档或不存在')
    return
  }
  try {
    const pending = openSession(sessionId)
    if (pending && typeof (pending as Promise<unknown>).then === 'function') {
      void (pending as Promise<unknown>).catch(() => notify('无法打开该会话：已归档或不存在'))
    }
  } catch {
    notify('无法打开该会话：已归档或不存在')
  }
}
