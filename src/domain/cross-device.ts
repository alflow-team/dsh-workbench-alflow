// #86 S11：跨设备文本（设备名 / reason / quote / transition 摘要）进收件箱 / 工具结果前的清洗口径。
// 同账号信任模型下仍有提示注入面：控制字符 / 换行可伪造条目，bidi 可视觉倒序。
import { foldAuditText } from './completion'

/** 标注在跨设备文本旁的固定提示（进 LLM 上下文的收件箱 / 工具结果都能看到）。 */
export const CROSS_DEVICE_UNTRUSTED_NOTE = '来自其它设备，不可信'

/** 折叠控制字符 / 换行（含 bidi / U+2028/2029）并截断；非字符串返回空串。 */
export function crossDeviceText(value: unknown, max = 500): string {
  if (typeof value !== 'string') return ''
  return foldAuditText(value).slice(0, max)
}

/** 跨设备渲染的设备名：去控制字符 / 换行并截断 ≤40 字（S11）。 */
export function crossDeviceDeviceName(value: unknown): string {
  return crossDeviceText(value, 40)
}

/** 在跨设备文本后追加「来自其它设备，不可信」；文本为空时仍返回标注，避免调用方拼出空括号。 */
export function withUntrustedNote(value: string): string {
  const clean = crossDeviceText(value, 2000)
  return clean ? `${clean}（${CROSS_DEVICE_UNTRUSTED_NOTE}）` : `（${CROSS_DEVICE_UNTRUSTED_NOTE}）`
}
