import { createHash } from 'node:crypto'

/**
 * #53 审查（安全 S-1 / 代码审查 B-1）：宿主审计活动的 effectId 前缀是保留命名空间。
 * 客户端 / agent 入口（notifyUser、同步服务事件入口）不得写入这些前缀；去重时保留键也只允许
 * 宿主自己的活动去重，绝不能跨 actor 吞掉宿主审计。
 */
export const RESERVED_EFFECT_ID_PREFIXES = ['auto-verify', 'transition-'] as const

export function isReservedEffectId(effectId: string | undefined | null): boolean {
  if (typeof effectId !== 'string') return false
  // #53 审查 N-1：大小写不敏感，与 sync/src/service.ts 的 isReservedEffectId / 唯一索引 LOWER(effect_id) 谓词一致。
  // 保留前缀清单在 sync 包另有一份（独立包无法共享），新增前缀时两处同步（审查 N-5）。
  const lower = effectId.toLowerCase()
  return RESERVED_EFFECT_ID_PREFIXES.some((prefix) => lower.startsWith(prefix))
}

/**
 * #53 审查 B-2：notify 自动核实按内容而不是按调用方可控的键。
 * messageHash = sha256(kind + '\n' + title + '\n' + message)（与 notifyUser / 工具入参 trim 后一致）。
 */
export function notifyMessageHash(kind: unknown, title: unknown, message: unknown): string {
  const text = (value: unknown) => String(value ?? '').trim()
  return `sha256:${createHash('sha256').update(`${text(kind)}\n${text(title)}\n${text(message)}`).digest('hex')}`
}
