/**
 * 变体标识：开源版恒为 oss（由导出 overlay 提供，替换私有版的同名文件）。
 *
 * 约束（不要违反）：
 * - 本模块不得 import 任何东西；
 * - 消费者只能用 `WORKBENCH_VARIANT === 'oss'` 判断「只接受开源版产物」；
 * - 开源版里不得存在任何让 full 分支成真的运行时路径。
 */
export type WorkbenchVariant = 'full' | 'oss'

export const WORKBENCH_VARIANT: WorkbenchVariant = 'oss'
