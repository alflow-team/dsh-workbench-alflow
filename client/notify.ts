// D6 系统通知：Desktop 的 Electron 主进程对 harness 主框架放开了 `notifications` 权限
// （真机 `Notification.permission === 'granted'`），所以直接用标准 Web Notification API 发 OS 通知。
// 只发「子代理完成」（result 活动）。M31 起停滞提醒通道已删除，task_stuck / task_timeout 不再有系统通知；
// 收件箱里的 user_action_required / agent_message 也不弹系统通知，避免重复打扰。
// 点击通知 → 入口层 navigateFromUi(open_ticket) 走 ui.navigate（#16）；
// 面板没挂载也能通过导航轮询器 openTab 把 navId 交给面板，旧的 window 事件 / pending 机制已移除。
import { fetchState } from './api'
import type { Activity, InboxEvent, Ticket } from './api'
import { navigateFromUi } from './navigation'

export interface NotifyInput {
  inbox?: InboxEvent[]
  activities?: Activity[]
  tickets?: Ticket[]
}

export interface NotifyItem {
  /** 去重键：`inbox:<eventId>` / `result:<activityId>`。 */
  key: string
  title: string
  body: string
  ticketId: string
}

/** 从状态快照里挑出该发通知的条目（不管是否已通知过）。 */
export function notificationCandidates(state: NotifyInput): NotifyItem[] {
  const items: NotifyItem[] = []
  const tickets = new Map((state.tickets ?? []).map((t) => [t.id, t]))
  for (const a of state.activities ?? []) {
    if (a.type !== 'result' || !a.ticketId) continue
    const t = tickets.get(a.ticketId)
    const head = t ? `#${t.number} ${t.title}` : a.ticketId
    items.push({ key: `result:${a.id}`, title: '子代理完成', body: `${head} · ${a.text}`, ticketId: a.ticketId })
  }
  return items
}

/** 增量：只返回没见过的条目并记入 seen；seed=true 只记录不返回（首次加载不补发历史通知）。 */
export function diffNotifications(seen: Set<string>, state: NotifyInput, seed: boolean): NotifyItem[] {
  const fresh = notificationCandidates(state).filter((c) => !seen.has(c.key))
  for (const c of fresh) seen.add(c.key)
  return seed ? [] : fresh
}

/** 点击系统通知：走统一的 ui.navigate(open_ticket)，与工具调用同一个 Host 方法与客户端应用器。 */
export function requestOpenTicket(ticketId: string): void {
  void navigateFromUi({ action: 'open_ticket', ticket: ticketId })
}

export function showNotification(item: NotifyItem): Notification | undefined {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return undefined
  const n = new Notification(item.title, { body: item.body })
  n.onclick = () => {
    n.close()
    window.focus()
    requestOpenTicket(item.ticketId)
  }
  return n
}

/**
 * 工作台加载即启动（与面板是否挂载无关，用户在别的会话里也能收到）。每 intervalMs 拉一次状态做增量；
 * 第一次只播种（不把历史事件当新通知轰炸），之后新出现的才发。返回停止函数。
 */
export function startNotifyWatcher(intervalMs = 30_000): () => void {
  const seen = new Set<string>()
  let seeded = false
  let stopped = false
  const tick = async () => {
    try {
      const r = await fetchState({ view: 'notify' })
      if (stopped || !r.state) return
      const items = diffNotifications(seen, r.state, !seeded)
      seeded = true
      for (const it of items) showNotification(it)
    } catch {
      // host 还没起来（/api/alflow 不通）时跳过，下一轮再试。
    }
  }
  void tick()
  const timer = setInterval(() => void tick(), intervalMs)
  return () => {
    stopped = true
    clearInterval(timer)
  }
}
