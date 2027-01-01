// #158 审查 L2：建发版票版本硬检查的公网更新源约束。
// 纯函数模块（不引 node 内置）：domain/delivery.ts 的配置解析会被 client bundle 打进 lib/client.js，
// 所以协议白名单必须与 release-version.ts（引 node:child_process）分开，避免把 node 内置拖进浏览器包。

/** 公网 update.json 响应体上限（1 MiB），防止异常 / 恶意更新源拖垮宿主。 */
export const RELEASE_FEED_MAX_BYTES = 1024 * 1024

/**
 * updateFeedUrl 协议白名单：只接受 https:（默认公网更新源）；data:application/json
 * 只为离线 / 测试注入（不发网络请求）保留，其他协议（http: / file: / ftp: 等）一律拒绝。
 */
export function isReleaseFeedUrlAllowed(value: string): boolean {
  const raw = String(value ?? '').trim()
  if (!raw) return false
  try {
    const url = new URL(raw)
    if (url.protocol === 'https:') return true
    return url.protocol === 'data:' && raw.startsWith('data:application/json')
  } catch {
    return false
  }
}
