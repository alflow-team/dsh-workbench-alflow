const memory = new Map<string, string>()

function storageKey(workspaceId?: string): string {
  return `alflow.openTicket.${workspaceId || 'current'}`
}

/**
 * 打开任务会同时切到绑定的 DSH 会话，右侧标签会随会话重新挂载。
 * 因此“当前打开的任务”必须放在 React state 之外，否则切换后立刻回到列表。
 */
export function loadOpenTicket(workspaceId?: string): string {
  const key = storageKey(workspaceId)
  const remembered = memory.get(key)
  if (remembered) return remembered
  try {
    const stored = globalThis.sessionStorage?.getItem(key) || ''
    if (stored) memory.set(key, stored)
    return stored
  } catch {
    return ''
  }
}

export function saveOpenTicket(workspaceId: string | undefined, ticketId: string): void {
  const key = storageKey(workspaceId)
  if (ticketId) memory.set(key, ticketId)
  else memory.delete(key)
  try {
    if (ticketId) globalThis.sessionStorage?.setItem(key, ticketId)
    else globalThis.sessionStorage?.removeItem(key)
  } catch {
    // React 重挂载仍由模块级 memory 兜底；隐私模式下 sessionStorage 失败不影响导航。
  }
}
