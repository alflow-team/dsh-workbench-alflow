// #158（#57 有效部分重新实现）：项目级发版锁 / 发版票识别的共享判定：工具层与领域层（service.createTicket）共用一份，
// 避免「面板建票绕过工具层检查」。发版票身份统一用读时派生（按票冻结的 workflowId 查流程模板 kind='release'，
// 子任务永不单独发版）。
import { isReleaseTicket } from './completion'
import type { Store } from './types'

export { isReleaseTicket }

export interface LocalReleaseLockHolder {
  ticketId: string
  number: number
  title: string
  version?: string
  status: string
}

/**
 * 本地发版锁预检：项目里另有顶层、非终态的发版票 → 返回持有票（holders）。
 * #121 D2 / #158 D3：持有者统计不按 archived 过滤——归档不是终态，归档在途发版票仍占本地锁
 * （与 sync 服务端只看终态的口径一致）。done / cancelled 才不占锁。
 */
export function localReleaseLockHolders(
  state: Pick<Store, 'tickets' | 'workflows'>,
  projectId: string,
): LocalReleaseLockHolder[] {
  return state.tickets
    .filter((ticket) => (
      ticket.projectId === projectId
      && !ticket.parentId
      && ticket.status !== 'done'
      && ticket.status !== 'cancelled'
      && isReleaseTicket(ticket, state.workflows)
    ))
    .map((ticket) => ({
      ticketId: ticket.id,
      number: ticket.number,
      title: ticket.title,
      ...(ticket.releaseVersion ? { version: ticket.releaseVersion } : {}),
      status: ticket.status,
    }))
}

