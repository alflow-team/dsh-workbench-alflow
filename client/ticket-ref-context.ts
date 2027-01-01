// #164 任务引用渲染上下文：只有存在这个 Provider 的 RichText 才做自动链接化，
// 没有 Provider（独立文档渲染 / 旧测试）时 RichText 保持原行为。
import { createContext } from 'react'

export interface TicketRoundRef {
  node: string
  round: number
}

export interface TicketRefHandlers {
  /** 打开任务详情；带 round 时打开并展开该轮（轮次缺失回退详情 + 轻提示）。 */
  openTicket(ticketId: string, round?: TicketRoundRef): void
  /** 打开 DSH 会话（复用归档 / 不存在守卫）。 */
  openSession(sessionId: string): void
  /** 打开收件箱；eventId 缺省或不存在时打开收件箱列表。 */
  openInbox(eventId?: string): void
  /** 打开文档 / 产出文件（复用 openDocHref）。 */
  openDocument(ticketNumber: number, projectId: string | undefined, href: string): void
  /** 切换到项目看板。 */
  openProject(projectId: string): void
  /** 轻提示（非阻塞，不打断阅读）。 */
  notify(text: string, tone?: 'info' | 'error'): void
}

export const TicketRefHandlersContext = createContext<TicketRefHandlers | null>(null)
