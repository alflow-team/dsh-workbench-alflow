// #159：open_document 白名单与「相关文档」清单同源的可打开判定（宿主纯函数，无 I/O）。
// 清单侧与导航侧共用这一份：只收可尝试打开的条目，拒绝 .git 元数据、`..` 路径穿越与密钥规则命中；
// 真正读取文件仍由宿主拉取命令的 realpath / 作用域门禁兜底（本函数只是导航白名单的过滤，不是读取授权）。
import { isGitInternalHref } from '../domain/doc-links'
import { secretRuleFor } from './local-docs'

export interface OpenableDocEntry {
  href: string
  availability: string
  change?: string
}

/** 可尝试打开的可用性：本机已定位 / 可向归属设备拉取 / 离线（可能命中缓存）。denied / missing 不在其中。 */
const OPENABLE_AVAILABILITIES: ReadonlySet<string> = new Set(['local', 'remote', 'offline'])

/** 白名单 href 的安全边界：非空、无 `.git` 元数据段、无 `..` 穿越段、非密钥规则命中（URL 不套密钥文件名规则）。 */
export function isOpenableDocHref(href: string): boolean {
  const clean = typeof href === 'string' ? href.trim() : ''
  if (!clean) return false
  if (isGitInternalHref(clean)) return false
  if (clean.split(/[\\/]+/).some((segment) => segment === '..')) return false
  if (!/^(https?:|mailto:)/i.test(clean) && secretRuleFor(clean)) return false
  return true
}

/** 清单条目是否可进入 open_document 白名单：可尝试打开且未删除。 */
export function isOpenableDocEntry(entry: OpenableDocEntry): boolean {
  return OPENABLE_AVAILABILITIES.has(entry.availability) && entry.change !== 'deleted' && isOpenableDocHref(entry.href)
}
