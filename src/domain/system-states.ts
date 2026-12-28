// 平台预置系统态。纯数据，无依赖。
// 与 AlFlow 企业版的差异：企业版把 blocked 也算终态；个人版里 blocked 可恢复
//（blockedFrom 回原节点），终态只有 done / cancelled。见 docs/01 §11。

export interface SystemStateDef {
  label: string
  status: string
  rules: string
}

export const SYSTEM_STATES: readonly SystemStateDef[] = [
  { label: '保持当前状态', status: '__KEEP_CURRENT__', rules: '需要用户决策，或者工作中断没有完成' },
  { label: '阻塞', status: 'blocked', rules: '工作遇到了阻碍，无法完成' },
  { label: '完成', status: 'done', rules: '任务的所有工作已经全部完成，无需进行任何后续步骤' },
  { label: '取消', status: 'cancelled', rules: '任务需要取消，或目标与需求已经发生改变，不再需要继续推进' },
]

export const KEEP_CURRENT = '__KEEP_CURRENT__'
/** 真正的终态：不可再迁出。 */
export const FINAL_STATUSES = ['done', 'cancelled'] as const

export function isSystemState(status: string | undefined | null): boolean {
  if (!status) return false
  return SYSTEM_STATES.some((s) => s.status === status)
}

export function isFinalStatus(status: string | undefined | null): boolean {
  return (FINAL_STATUSES as readonly string[]).includes(status ?? '')
}

/** 可作为迁移目标的系统态（排除哨兵）。 */
export function targetableSystemStates(): string[] {
  return SYSTEM_STATES.map((s) => s.status).filter((s) => s !== KEEP_CURRENT)
}
