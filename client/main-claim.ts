// #131 用户侧收件箱 → 项目设置「重新设为 main」的登记状态（纯函数，便于单测）。
// 首次点击不 force：有效租约属于其它会话 / 设备时 host 返回 main_lease_held；
// 此时给出明确提示 + 二次确认（再次点击才带 force + 可审计 reason 接管，旧持有者会收到通知）。

export interface MainClaimNotice {
  busy: boolean
  text: string
  tone: 'ok' | 'error' | ''
  /** 首次登记遇 main_lease_held：需要用户再次确认才带 force 接管。 */
  needForce?: boolean
  /** #131 N11：反馈所属项目；切换项目后不把上一个项目的文案显示到另一个项目。 */
  projectId?: string
}

export const MAIN_CLAIM_FORCE_REASON = 'host 面板用户二次确认强制接管 main 租约'

/** 首次（force=false）登记失败时的界面状态：租约被占用 → 明确提示并等用户二次确认；其余错误原样报错。 */
export function mainClaimFailure(error: { code?: string; message?: string } | undefined): MainClaimNotice {
  const message = error?.message ?? '未知错误'
  if (error?.code === 'main_lease_held') {
    return {
      busy: false,
      text: `当前项目 main 租约由其它会话或设备持有：${message}。确认要接管后再点「确认强制接管」，原持有者会收到通知。`,
      tone: 'error',
      needForce: true,
    }
  }
  return { busy: false, text: `重新登记 main 失败：${message}`, tone: 'error' }
}

/** session.claimMain 的宿主内层结果：租约冲突时 host 返回 `{ ok: false, error: { code: 'main_lease_held' } }`。 */
export interface MainClaimHostResult {
  ok?: boolean
  error?: { code?: string; message?: string }
}

/** command() 的原始响应形状：外层失败时错误在 error，宿主拒绝时外层 ok 仍为 true、失败原因在 result。 */
export interface MainClaimCommandResponse {
  ok: boolean
  result?: MainClaimHostResult | null
  error?: { code?: string; message?: string }
}

/**
 * 审查 r3 B6：把 session.claimMain 的完整响应（外层 + 内层）映射为失败提示，两层都成功才返回 null。
 * 只读外层 `r.ok` 会把 host 的 `{ ok: true, result: { ok: false, error: { code: 'main_lease_held' } } }`
 * 误判为成功（面板显示「已重新登记」并 reload，二次确认入口永远不出现）。
 * result 缺失或 ok 不是 true 时同样按失败处理（fail-closed），不写成功文案。
 */
export function mainClaimResponseFailure(response: MainClaimCommandResponse): MainClaimNotice | null {
  if (!response.ok) return mainClaimFailure(response.error)
  const inner = response.result
  if (inner && inner.ok === false) return mainClaimFailure(inner.error)
  if (!inner || inner.ok !== true) {
    return { busy: false, text: '重新登记 main 失败：宿主返回了无法识别的响应', tone: 'error' }
  }
  return null
}

/** session.claimMain 请求体：仅二次确认接管时带 force + reason，避免首次点击 blind force。 */
export function mainClaimRequest(
  projectId: string,
  sessionId: string,
  force: boolean,
): { projectId: string; sessionId: string; force?: boolean; reason?: string } {
  return force
    ? { projectId, sessionId, force: true, reason: MAIN_CLAIM_FORCE_REASON }
    : { projectId, sessionId }
}
