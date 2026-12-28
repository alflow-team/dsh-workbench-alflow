/**
 * 设备命名只保存用户输入原文。
 *
 * 首次命名允许留空采用系统建议名；任何非空输入都原样返回，绝不与 hostname
 * 或其他系统标签拼接。后续重命名则必须由用户填写完整的新名称。
 */
export function deviceNameToSave(
  input: string,
  suggested: string,
  allowSuggestion: boolean,
): string {
  const typed = input.trim()
  if (typed) return typed
  return allowSuggestion ? suggested.trim() : ''
}
