import type { Ticket } from './types'

export type SessionBridgeReadOnlyReason =
  | 'ticket_transferred'
  | 'remote_executor'
  | 'executor_unknown'

export interface SessionBridgePolicy {
  /** 任务详情只能查看会话内容和发送用户消息，不能经会话执行控制动作。 */
  readOnly: boolean
  transferred: boolean
  remoteExecutor: boolean
  reason?: SessionBridgeReadOnlyReason
}

/** 任务详情中会直接绑定、控制会话或借会话改写任务状态的命令。回复和读取不在其中。 */
export const SESSION_CONTROL_OPERATIONS = new Set<string>([
  'session.bind',
  'ticket.bindChild',
  'ticket.bindCreator',
  'ticket.setMode',
  'ticket.applyMode',
  'ticket.redispatch',
  'ticket.requestDispatch',
  'ticket.interruptNode',
  'ticket.finishNode',
  'ticket.continueNode',
])

type SessionBridgeTicket = Pick<Ticket, 'executionDeviceId' | 'lastExecutionDeviceId'>

/**
 * 会话 ID 只在执行设备上有效。任务一旦移交，本机旧会话不再是任务入口；新执行设备也
 * 不能再通过手工绑定或继续执行改变任务状态。此时任务详情退化为查看轨迹和回复消息。
 */
export function sessionBridgePolicy(
  ticket: SessionBridgeTicket,
  localDeviceId?: string,
): SessionBridgePolicy {
  let transferred = false
  const remoteExecutor = !!ticket.executionDeviceId
    && (!localDeviceId || ticket.executionDeviceId !== localDeviceId)
  const reason: SessionBridgeReadOnlyReason | undefined = transferred
    ? 'ticket_transferred'
    : remoteExecutor
      ? ticket.executionDeviceId && !localDeviceId
        ? 'executor_unknown'
        : 'remote_executor'
      : undefined
  return {
    readOnly: !!reason,
    transferred,
    remoteExecutor,
    ...(reason ? { reason } : {}),
  }
}
