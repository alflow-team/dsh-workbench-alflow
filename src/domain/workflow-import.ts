// 导入边界（#18 M-2 / #24 FR-1）：类型校验 + 文本上限 + 规模上限 + 审计字段控制字符。纯函数，不碰 store。
//
// 字段规格与上限统一来自 ./workflow-spec（单一事实来源，workflow-edit.ts 也用它）。
// - 已知字段类型不对（字符串 / 布尔 / 数字 / 字符串数组 / 对象 / 数组）→ 拒绝，message 列出字段路径；
//   不做静默转换（对象不会变成 "[object Object]"）。
// - 文本超过 sanitizeStore 同款上限 → 拒绝（不静默截断，导入方自己决定怎么改）。
// - 审计字段（模板 id / name / version、节点 id / name / title、边端点 / label、完成方式 id / name）
//   不允许控制字符（#24 FR-7.2）。
// - steps > 200 / edges > 1000 / 整份 JSON > 1 MiB → workflow_too_large。
// - 未知顶层字段丢弃并在 ignoredTopLevelFields 里列出（#24 FR-6.2）；步骤 / 边内部的未知字段原样透传。
// - revision / builtin 是 store 管的字段，导入不认（丢掉，避免粘贴的 JSON 伪造内置标记或版本）。
// - __proto__ / constructor / prototype 出现在任意层级都拒绝（安全审查 L-S1）。

import type { WorkflowDef } from './types'
import {
  ProblemBag,
  WORKFLOW_EDGE_FIELDS,
  WORKFLOW_IMPORT_LIMITS,
  WORKFLOW_STEP_FIELDS,
  WORKFLOW_TOP_FIELDS,
  checkCompletionModes,
  checkFields,
  failOne,
  formatBytes,
  isPlainObject,
  pickWorkflowTopFields,
  scanForbiddenKeys,
  typeName,
  type WorkflowImportCheck,
  type WorkflowImportErrorCode,
} from './workflow-spec'

export { WORKFLOW_IMPORT_LIMITS } from './workflow-spec'
export type { WorkflowImportCheck, WorkflowImportErrorCode } from './workflow-spec'
/**
 * 导入前把任意输入收敛成合法模板定义；不合规返回错误码 + 字段列表（不抛异常）。
 * 图校验（节点 / 边 / 入口 / 可达性）仍由 validateWorkflow 负责，这里只管类型和规模。
 */
export function checkImportedWorkflow(raw: unknown): WorkflowImportCheck {
  if (!isPlainObject(raw)) return failOne('invalid_workflow', '（根）', `必须是对象（当前是${typeName(raw)}）`)

  // 先量体积：再大的模板也不该走到字段遍历。
  let bytes: number
  try {
    bytes = new TextEncoder().encode(JSON.stringify(raw)).length
  } catch {
    return failOne('invalid_workflow', '（根）', '无法序列化成 JSON')
  }
  if (bytes > WORKFLOW_IMPORT_LIMITS.maxBytes) {
    return failOne('workflow_too_large', '（根）', `整份模板 JSON 超过 1 MiB（当前 ${formatBytes(bytes)}）`)
  }

  if (!Array.isArray(raw.steps)) return failOne('invalid_workflow', 'steps', `必须是数组（当前是${typeName(raw.steps)}）`)
  if (raw.steps.length > WORKFLOW_IMPORT_LIMITS.maxSteps) {
    return failOne('workflow_too_large', 'steps', `超过 ${WORKFLOW_IMPORT_LIMITS.maxSteps} 个（当前 ${raw.steps.length}）`)
  }
  if (raw.edges !== undefined && !Array.isArray(raw.edges)) {
    return failOne('invalid_workflow', 'edges', `必须是数组（当前是${typeName(raw.edges)}）`)
  }
  if (Array.isArray(raw.edges) && raw.edges.length > WORKFLOW_IMPORT_LIMITS.maxEdges) {
    return failOne('workflow_too_large', 'edges', `超过 ${WORKFLOW_IMPORT_LIMITS.maxEdges} 条（当前 ${raw.edges.length}）`)
  }

  // 未知顶层字段：只接受已知字段（#24 FR-6.2）。revision / builtin 照旧丢弃、不列入 ignored。
  const { def: picked, ignored: ignoredTopLevelFields } = pickWorkflowTopFields(raw)

  const bag = new ProblemBag()
  scanForbiddenKeys(raw, '', bag)
  checkFields('', picked, WORKFLOW_TOP_FIELDS, bag)
  if (picked.name === undefined) bag.add('name', '必须是非空字符串')
  else if (typeof picked.name === 'string' && !picked.name.trim()) bag.add('name', '不能为空')
  if (typeof picked.version === 'string' && !picked.version.trim()) bag.add('version', '不能为空')
  // L-S6：流程类别只接受显式 'release'；其它值拒绝，避免把随便一个字符串当发版流程标记。
  if (picked.kind !== undefined && picked.kind !== 'release') bag.add('kind', `只能是 release（当前是${JSON.stringify(picked.kind)}）`)
  raw.steps.forEach((step, index) => {
    const field = `steps[${index}]`
    if (!isPlainObject(step)) {
      bag.add(field, `必须是对象（当前是${typeName(step)}）`)
      return
    }
    checkFields(`${field}.`, step, WORKFLOW_STEP_FIELDS, bag)
  })
  if (Array.isArray(raw.edges)) {
    raw.edges.forEach((edge, index) => {
      const field = `edges[${index}]`
      if (!isPlainObject(edge)) {
        bag.add(field, `必须是对象（当前是${typeName(edge)}）`)
        return
      }
      checkFields(`${field}.`, edge, WORKFLOW_EDGE_FIELDS, bag)
    })
  }

  let modes: WorkflowDef['completionModes']
  if (raw.completionModes !== undefined) {
    const checked = checkCompletionModes(raw.completionModes, bag, 'completionModes')
    if (Array.isArray(raw.completionModes) && checked.length) modes = checked
  }

  if (bag.size) return bag.fail('invalid_workflow')

  const draft: Record<string, unknown> = {
    ...picked,
    templateId: typeof picked.templateId === 'string' ? picked.templateId.trim() : '',
    name: (picked.name as string).trim(),
    version: typeof picked.version === 'string' ? picked.version.trim() : '1',
    steps: raw.steps,
    edges: Array.isArray(raw.edges) ? raw.edges : [],
  }
  // store 管的字段：导入不认。
  delete draft.revision
  delete draft.builtin
  // 归一化后为空 = 不接受完成方式，与「没声明」等价，不留空数组。
  if (modes?.length) draft.completionModes = modes
  else delete draft.completionModes
  return { ok: true, def: draft as unknown as WorkflowDef, ignoredTopLevelFields }
}
