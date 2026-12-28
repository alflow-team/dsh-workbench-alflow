/** main 绕过 alflow_dispatch 直接启动 AlFlow 节点子代理时必须拒绝，避免和 worker 双派。 */
export function shouldBlockDirectSubagentCall(input: {
  toolName: string
  args: unknown
  hasPendingHostDispatch: boolean
}): boolean {
  if (input.toolName !== 'subagent') return false
  const args = input.args && typeof input.args === 'object'
    ? input.args as { name?: unknown }
    : undefined
  return (typeof args?.name === 'string' && /^t-\d+-/u.test(args.name))
    || input.hasPendingHostDispatch
}
