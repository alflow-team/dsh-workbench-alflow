// 导入边界（#18 M-2）：类型校验 + 文本上限 + 规模上限。纯函数，不碰 store。
//
// 规则：
// - 已知字段类型不对（字符串 / 布尔 / 数字 / 字符串数组 / 对象 / 数组）→ 拒绝，message 列出字段路径；
//   不做静默转换（对象不会变成 "[object Object]"）。
// - 文本超过 sanitizeStore 同款上限 → 拒绝（不静默截断，导入方自己决定怎么改）。
// - steps > 200 / edges > 1000 / 整份 JSON > 1 MiB → workflow_too_large。
// - 未知字段原样透传（老模板里的废弃字段不因此被拒）。
// - revision / builtin 是 store 管的字段，导入不认（丢掉，避免粘贴的 JSON 伪造内置标记或版本）。
// - __proto__ / constructor / prototype 出现在任意层级都拒绝（安全审查 L-S1）：JSON.parse 出来的这些键是自有
//   数据属性，今天落盘无害，但一旦有人用 Object.assign 合并导入内容就成了真的门禁 / 原型走私。

import type { WorkflowDef } from './types'
import { normalizeCompletionModes, validateCompletionModes } from './completion'

export const WORKFLOW_IMPORT_LIMITS = {
  /** 整份模板 JSON 的字节上限。workflows 存在 index 里、每次写入整份重写，必须远低于 store 的 8 MiB。 */
  maxBytes: 1024 * 1024,
  maxSteps: 200,
  maxEdges: 1000,
  /** message 里最多列多少处问题（后面折叠成「等 N 处」）。 */
  maxErrors: 20,
} as const

/** 文本上限与 sanitizeStore（src/store/json-store.ts）保持一致。 */
const MAX_ID = 120
const MAX_NAME = 200
const MAX_VERSION = 40
const MAX_LONG_TEXT = 20_000
const MAX_CONSTRAINT = 500
const MAX_MODE_ID = 120
const MAX_MODE_NAME = 200

type FieldKind = 'string' | 'boolean' | 'number' | 'stringArray'

interface FieldSpec {
  kind: FieldKind
  max?: number
}

const TOP_FIELDS: Record<string, FieldSpec> = {
  templateId: { kind: 'string', max: MAX_ID },
  name: { kind: 'string', max: MAX_NAME },
  description: { kind: 'string', max: MAX_LONG_TEXT },
  version: { kind: 'string', max: MAX_VERSION },
}

const STEP_FIELDS: Record<string, FieldSpec> = {
  step: { kind: 'number' },
  id: { kind: 'string', max: MAX_ID },
  name: { kind: 'string', max: MAX_NAME },
  title: { kind: 'string', max: MAX_NAME },
  description: { kind: 'string', max: MAX_LONG_TEXT },
  status: { kind: 'string', max: MAX_ID },
  color: { kind: 'string', max: MAX_ID },
  assigneeRole: { kind: 'string', max: MAX_ID },
  action: { kind: 'string', max: MAX_LONG_TEXT },
  agentPrompt: { kind: 'string', max: MAX_LONG_TEXT },
  constraints: { kind: 'stringArray', max: MAX_CONSTRAINT },
  transitionConditions: { kind: 'string', max: MAX_LONG_TEXT },
  gate: { kind: 'boolean' },
  critical: { kind: 'boolean' },
  requiredRoles: { kind: 'stringArray', max: MAX_ID },
  independent: { kind: 'boolean' },
  evidence: { kind: 'string', max: MAX_ID },
  requiresWorktree: { kind: 'boolean' },
  approvalBy: { kind: 'string', max: MAX_ID },
  approvalKind: { kind: 'string', max: MAX_ID },
  requiresPreview: { kind: 'boolean' },
  requiresEnv: { kind: 'boolean' },
  requiresAcceptedCommit: { kind: 'boolean' },
  deploymentScope: { kind: 'string', max: MAX_ID },
  requiresStagingRegression: { kind: 'boolean' },
  requiresReleaseApproval: { kind: 'boolean' },
  requiresReleasePlan: { kind: 'boolean' },
  requiresReleaseLive: { kind: 'boolean' },
  recoveryKind: { kind: 'string', max: MAX_ID },
  skippable: { kind: 'boolean' },
  opens_pr: { kind: 'boolean' },
  timeoutMinutes: { kind: 'number' },
  isStart: { kind: 'boolean' },
  x: { kind: 'number' },
  y: { kind: 'number' },
  awaitingRelease: { kind: 'boolean' },
}

const EDGE_FIELDS: Record<string, FieldSpec> = {
  id: { kind: 'string', max: MAX_ID },
  from: { kind: 'string', max: MAX_ID },
  to: { kind: 'string', max: MAX_ID },
  label: { kind: 'string', max: MAX_NAME },
  kind: { kind: 'string', max: MAX_ID },
  rules: { kind: 'string', max: MAX_LONG_TEXT },
}

export type WorkflowImportErrorCode = 'invalid_workflow' | 'workflow_too_large'

export type WorkflowImportCheck =
  | { ok: true; def: WorkflowDef }
  | { ok: false; code: WorkflowImportErrorCode; message: string; fields: string[] }

/** 错误收集器：最多记 maxErrors 条明细，总数用于折叠提示。 */
class ProblemBag {
  private readonly items: string[] = []
  private readonly fields: string[] = []
  private total = 0

  add(field: string, problem: string): void {
    this.total++
    if (this.items.length < WORKFLOW_IMPORT_LIMITS.maxErrors) {
      this.items.push(`${field} ${problem}`)
      this.fields.push(field)
    }
  }

  get size(): number {
    return this.total
  }

  fail(code: WorkflowImportErrorCode): WorkflowImportCheck {
    const more = this.total > this.items.length ? `；等 ${this.total} 处` : ''
    return { ok: false, code, message: `模板不合法：${this.items.join('；')}${more}`, fields: this.fields }
  }
}

/** 导入不接受的键（任意层级）。 */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
/** 深度扫描的层数上限：正常模板只有 3~4 层，超深的未知结构直接判不合法。 */
const MAX_SCAN_DEPTH = 64

function typeName(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return '数组'
  switch (typeof value) {
    case 'string':
      return '字符串'
    case 'number':
      return '数字'
    case 'boolean':
      return '布尔值'
    case 'object':
      return '对象'
    default:
      return String(value)
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 深度扫描禁止键；调用前整份 JSON 已能序列化（无环），这里只防超深嵌套。path 是不带尾部分隔符的字段路径。 */
function scanForbiddenKeys(value: unknown, path: string, bag: ProblemBag, depth = 0): void {
  if (depth > MAX_SCAN_DEPTH) {
    bag.add(path || '（根）', `嵌套超过 ${MAX_SCAN_DEPTH} 层`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanForbiddenKeys(item, `${path}[${index}]`, bag, depth + 1))
    return
  }
  if (!isPlainObject(value)) return
  for (const key of Object.keys(value)) {
    const field = path ? `${path}.${key}` : key
    if (FORBIDDEN_KEYS.has(key)) {
      bag.add(field, '是不允许的键')
      continue
    }
    scanForbiddenKeys(value[key], field, bag, depth + 1)
  }
}

function checkString(field: string, value: unknown, max: number, bag: ProblemBag): void {
  if (typeof value !== 'string') bag.add(field, `必须是字符串（当前是${typeName(value)}）`)
  else if (value.length > max) bag.add(field, `超过 ${max} 字符（当前 ${value.length}）`)
}

/** 已知字段逐个核对类型与长度；未知字段跳过（透传）。 */
function checkFields(path: string, raw: Record<string, unknown>, specs: Record<string, FieldSpec>, bag: ProblemBag): void {
  for (const key of Object.keys(raw)) {
    const value = raw[key]
    // 只认自有字段：specs[key] 会命中 Object.prototype 的继承成员（constructor / toString / __proto__），
    // 那些「规格」的 kind 是 undefined，switch 什么都不做，等于把禁止键当未知字段静默放行。
    const spec = Object.hasOwn(specs, key) ? specs[key] : undefined
    if (!spec || value === undefined) continue
    const field = `${path}${key}`
    switch (spec.kind) {
      case 'string':
        checkString(field, value, spec.max ?? MAX_LONG_TEXT, bag)
        break
      case 'boolean':
        if (typeof value !== 'boolean') bag.add(field, `必须是布尔值（当前是${typeName(value)}）`)
        break
      case 'number':
        if (typeof value !== 'number' || !Number.isFinite(value)) bag.add(field, `必须是数字（当前是${typeName(value)}）`)
        break
      case 'stringArray':
        if (!Array.isArray(value)) {
          bag.add(field, `必须是字符串数组（当前是${typeName(value)}）`)
          break
        }
        value.forEach((item, index) => checkString(`${field}[${index}]`, item, spec.max ?? MAX_CONSTRAINT, bag))
        break
    }
  }
}

function failOne(code: WorkflowImportErrorCode, field: string, problem: string): WorkflowImportCheck {
  return { ok: false, code, message: `模板不合法：${field} ${problem}`, fields: [field] }
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MiB` : `${Math.round(bytes / 1024)} KiB`
}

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

  const bag = new ProblemBag()
  scanForbiddenKeys(raw, '', bag)
  checkFields('', raw, TOP_FIELDS, bag)
  if (raw.name === undefined) bag.add('name', '必须是非空字符串')
  else if (typeof raw.name === 'string' && !raw.name.trim()) bag.add('name', '不能为空')
  if (typeof raw.version === 'string' && !raw.version.trim()) bag.add('version', '不能为空')

  raw.steps.forEach((step, index) => {
    const field = `steps[${index}]`
    if (!isPlainObject(step)) {
      bag.add(field, `必须是对象（当前是${typeName(step)}）`)
      return
    }
    checkFields(`${field}.`, step, STEP_FIELDS, bag)
  })
  if (Array.isArray(raw.edges)) {
    raw.edges.forEach((edge, index) => {
      const field = `edges[${index}]`
      if (!isPlainObject(edge)) {
        bag.add(field, `必须是对象（当前是${typeName(edge)}）`)
        return
      }
      checkFields(`${field}.`, edge, EDGE_FIELDS, bag)
    })
  }

  let modes: WorkflowDef['completionModes']
  if (raw.completionModes !== undefined) {
    if (!Array.isArray(raw.completionModes)) {
      bag.add('completionModes', `必须是数组（当前是${typeName(raw.completionModes)}）`)
    } else {
      raw.completionModes.forEach((item, index) => {
        const field = `completionModes[${index}]`
        if (!isPlainObject(item)) {
          bag.add(field, `必须是对象（当前是${typeName(item)}）`)
          return
        }
        checkString(`${field}.id`, item.id, MAX_MODE_ID, bag)
        checkString(`${field}.name`, item.name, MAX_MODE_NAME, bag)
        if (item.requiresVersion !== undefined && typeof item.requiresVersion !== 'boolean') {
          bag.add(`${field}.requiresVersion`, `必须是布尔值（当前是${typeName(item.requiresVersion)}）`)
        }
      })
      // 语义校验（缺 id / 缺名称 / id 重复 / 超过 20 个）；落盘值统一走 normalizeCompletionModes。
      for (const error of validateCompletionModes(raw.completionModes).errors) bag.add('completionModes', error)
      modes = normalizeCompletionModes(raw.completionModes)
    }
  }

  if (bag.size) return bag.fail('invalid_workflow')

  const draft: Record<string, unknown> = {
    ...raw,
    templateId: typeof raw.templateId === 'string' ? raw.templateId.trim() : '',
    name: (raw.name as string).trim(),
    version: typeof raw.version === 'string' ? raw.version.trim() : '1',
    steps: raw.steps,
    edges: Array.isArray(raw.edges) ? raw.edges : [],
  }
  // store 管的字段：导入不认。
  delete draft.revision
  delete draft.builtin
  // 归一化后为空 = 不接受完成方式，与「没声明」等价，不留空数组。
  if (modes?.length) draft.completionModes = modes
  else delete draft.completionModes
  return { ok: true, def: draft as unknown as WorkflowDef }
}
