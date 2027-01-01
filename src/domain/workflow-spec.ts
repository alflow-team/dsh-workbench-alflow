// 流程模板字段规格（#24 FR-1.1 单一事实来源）：导入（workflow-import.ts）与编辑（workflow-edit.ts）都从这里取。
// 纯函数、不碰 store。
//
// 规则：
// - 已知字段类型不对 → 拒绝，message 列出字段路径；不做静默转换（对象不会变成 "[object Object]"）。
// - 文本超上限 → 拒绝（不静默截断）。
// - 审计字段（模板 id / 名称 / 版本、节点 id / 名称 / 标题、边端点 / 标签、完成方式 id / 名称）不允许控制字符
//   （这些值会原样进活动文本 / 下拉 / 看板列标题，带换行就能伪造一行）。多行自由文本（agentPrompt 等）不受限。
// - __proto__ / constructor / prototype 出现在任意层级都拒绝（安全审查 L-S1）。

import type { CompletionModeDef } from './types'
import { AUDIT_CONTROL_CHARS, foldAuditText, normalizeCompletionModes, validateCompletionModes } from './completion'

export const WORKFLOW_IMPORT_LIMITS = {
  /** 整份模板 JSON 的字节上限。workflows 存在 index 里、每次写入整份重写，必须远低于 store 的 8 MiB。 */
  maxBytes: 1024 * 1024,
  maxSteps: 200,
  maxEdges: 1000,
  /** message 里最多列多少处问题（后面折叠成「等 N 处」）。 */
  maxErrors: 20,
} as const

/** 随包模板 id（#24 FR-3.1）：内置保护的依据之一，与 store 的 builtin 标记取并集。 */
export const BUNDLED_WORKFLOW_IDS = new Set(['software-dev-standard', 'simple-kanban'])

/** 模板库上限（#24 FR-4）：模板数与全部模板紧凑 JSON 的字节和；导入与编辑两条写路径都校验。 */
export const WORKFLOW_LIBRARY_LIMITS = {
  maxCount: 100,
  maxBytes: 2 * 1024 * 1024,
} as const

/** 文本上限与 sanitizeStore（src/store/json-store.ts）保持一致。 */
export const MAX_ID = 120
export const MAX_NAME = 200
export const MAX_VERSION = 40
export const MAX_LONG_TEXT = 20_000
export const MAX_CONSTRAINT = 500
export const MAX_MODE_ID = 120
export const MAX_MODE_NAME = 200
export const MAX_MODES = 20

export type FieldKind = 'string' | 'boolean' | 'number' | 'stringArray'

export interface FieldSpec {
  kind: FieldKind
  max?: number
  /** 审计字段：字符串值不允许控制字符（#24 FR-7.2）。 */
  audit?: boolean
}

/** 导入接受的顶层字段；其它顶层字段一律丢弃（#24 FR-6.2）。 */
export const WORKFLOW_TOP_FIELD_NAMES = [
  'templateId',
  'name',
  'description',
  'version',
  'steps',
  'edges',
  'completionModes',
  'kind',
] as const

export const WORKFLOW_TOP_FIELDS: Record<string, FieldSpec> = {
  templateId: { kind: 'string', max: MAX_ID, audit: true },
  name: { kind: 'string', max: MAX_NAME, audit: true },
  description: { kind: 'string', max: MAX_LONG_TEXT },
  version: { kind: 'string', max: MAX_VERSION, audit: true },
  // L-S6：流程类别（仅 'release' 合法，语义由 workflow-import 的导入边界校验）。
  kind: { kind: 'string', max: MAX_ID },
}

export const WORKFLOW_STEP_FIELDS: Record<string, FieldSpec> = {
  step: { kind: 'number' },
  id: { kind: 'string', max: MAX_ID, audit: true },
  name: { kind: 'string', max: MAX_NAME, audit: true },
  title: { kind: 'string', max: MAX_NAME, audit: true },
  description: { kind: 'string', max: MAX_LONG_TEXT },
  // S-3：assigneeRole / status 也会进活动文本（自动分配角色 / 节点 id 回退），与其它审计字段同一口径。
  status: { kind: 'string', max: MAX_ID, audit: true },
  color: { kind: 'string', max: MAX_ID },
  assigneeRole: { kind: 'string', max: MAX_ID, audit: true },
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

export const WORKFLOW_EDGE_FIELDS: Record<string, FieldSpec> = {
  id: { kind: 'string', max: MAX_ID },
  from: { kind: 'string', max: MAX_ID, audit: true },
  to: { kind: 'string', max: MAX_ID, audit: true },
  label: { kind: 'string', max: MAX_NAME, audit: true },
  kind: { kind: 'string', max: MAX_ID },
  rules: { kind: 'string', max: MAX_LONG_TEXT },
}

export type WorkflowImportErrorCode = 'invalid_workflow' | 'workflow_too_large'

export type WorkflowImportCheck =
  | { ok: true; def: WorkflowDef; ignoredTopLevelFields?: string[] }
  | { ok: false; code: WorkflowImportErrorCode; message: string; fields: string[] }

type WorkflowDef = import('./types').WorkflowDef

/** 错误收集器：最多记 maxErrors 条明细，总数用于折叠提示。 */
export class ProblemBag {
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

  get first(): string | undefined {
    return this.items[0]
  }

  fail(code: WorkflowImportErrorCode): WorkflowImportCheck {
    const more = this.total > this.items.length ? `；等 ${this.total} 处` : ''
    return { ok: false, code, message: `模板不合法：${this.items.join('；')}${more}`, fields: this.fields }
  }
}

/** 导入不接受的键（任意层级）。 */
export const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
/** 深度扫描的层数上限：正常模板只有 3~4 层，超深的未知结构直接判不合法。 */
const MAX_SCAN_DEPTH = 64

export function typeName(value: unknown): string {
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

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 深度扫描禁止键；调用前整份 JSON 已能序列化（无环），这里只防超深嵌套。path 是不带尾部分隔符的字段路径。 */
export function scanForbiddenKeys(value: unknown, path: string, bag: ProblemBag, depth = 0): void {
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

/**
 * 落盘 / 同步入站剔除禁止键（#24 R3-L1）：导入边界会拒绝，落盘 / 同步不拒绝但也不能把
 * __proto__ / constructor / prototype 留在 store 里（后续若出现按键赋值就会变成原型污染面）。
 * 顶层、steps / edges、未知字段以及任意嵌套的对象 / 数组都递归处理；不修改入参。
 */
export function stripForbiddenKeys(value: unknown, depth = 0): unknown {
  if (depth > MAX_SCAN_DEPTH) return undefined
  if (Array.isArray(value)) return value.map((item) => stripForbiddenKeys(item, depth + 1))
  if (!isPlainObject(value)) return value
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) continue
    const stripped = stripForbiddenKeys(value[key], depth + 1)
    if (stripped !== undefined) out[key] = stripped
  }
  return out
}

export function checkString(field: string, value: unknown, max: number, bag: ProblemBag, audit = false): void {
  if (typeof value !== 'string') {
    bag.add(field, `必须是字符串（当前是${typeName(value)}）`)
    return
  }
  if (value.length > max) {
    bag.add(field, `超过 ${max} 字符（当前 ${value.length}）`)
    return
  }
  if (audit && AUDIT_CONTROL_CHARS.test(value)) bag.add(field, '不能包含换行或控制字符')
}

/** 已知字段逐个核对类型与长度；未知字段跳过（透传）。 */
export function checkFields(
  path: string,
  raw: Record<string, unknown>,
  specs: Record<string, FieldSpec>,
  bag: ProblemBag,
  /** 只校验这些键（编辑入口：只校验本次写入的字段）。 */
  only?: readonly string[],
): void {
  for (const key of only ?? Object.keys(raw)) {
    if (!Object.hasOwn(raw, key)) continue
    const value = raw[key]
    // 只认自有字段：specs[key] 会命中 Object.prototype 的继承成员（constructor / toString / __proto__），
    // 那些「规格」的 kind 是 undefined，switch 什么都不做，等于把禁止键当未知字段静默放行。
    const spec = Object.hasOwn(specs, key) ? specs[key] : undefined
    if (!spec || value === undefined) continue
    const field = `${path}${key}`
    switch (spec.kind) {
      case 'string':
        checkString(field, value, spec.max ?? MAX_LONG_TEXT, bag, spec.audit === true)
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

export function failOne(code: WorkflowImportErrorCode, field: string, problem: string): WorkflowImportCheck {
  return { ok: false, code, message: `模板不合法：${field} ${problem}`, fields: [field] }
}

export function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MiB` : `${Math.round(bytes / 1024)} KiB`
}

/** 紧凑序列化的 UTF-8 字节数（单份 1 MiB 与模板库 2 MiB 同一量法）。序列化失败按 Infinity。 */
export function jsonBytes(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/**
 * 校验 + 归一化完成方式声明（导入与 set_completion_modes 同一口径，#24 FR-1.3 / D11）：
 * 类型不对、缺 id / 缺名称、id 重复、超过 20 个 → 错误进 bag（拒绝，不再静默归一化）。
 * 返回归一化后的声明（没有声明时为空数组）。
 */
export function checkCompletionModes(raw: unknown, bag: ProblemBag, path = 'completionModes'): CompletionModeDef[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    bag.add(path, `必须是数组（当前是${typeName(raw)}）`)
    return []
  }
  raw.forEach((item, index) => {
    const field = `${path}[${index}]`
    if (!isPlainObject(item)) {
      bag.add(field, `必须是对象（当前是${typeName(item)}）`)
      return
    }
    checkString(`${field}.id`, item.id, MAX_MODE_ID, bag, true)
    checkString(`${field}.name`, item.name, MAX_MODE_NAME, bag, true)
    if (item.requiresVersion !== undefined && typeof item.requiresVersion !== 'boolean') {
      bag.add(`${field}.requiresVersion`, `必须是布尔值（当前是${typeName(item.requiresVersion)}）`)
    }
  })
  for (const error of validateCompletionModes(raw).errors) bag.add(path, error)
  return normalizeCompletionModes(raw)
}

/**
 * 只接受已知顶层字段（#24 FR-6.2）：revision / builtin 是 store 管的字段、导入不认；
 * 其它未知顶层字段丢弃并在 ignored 里列出。步骤 / 边内部的未知字段不在这一层处理（透传）。
 */
export function pickWorkflowTopFields(raw: Record<string, unknown>): { def: Record<string, unknown>; ignored: string[] } {
  const def: Record<string, unknown> = {}
  for (const key of WORKFLOW_TOP_FIELD_NAMES) {
    if (raw[key] !== undefined) def[key] = raw[key]
  }
  const ignored = Object.keys(raw).filter((key) => !(WORKFLOW_TOP_FIELD_NAMES as readonly string[]).includes(key) && key !== 'revision' && key !== 'builtin')
  return { def, ignored }
}

/**
 * 落盘 / 同步入站的 workflow 字段清洗（#24 安全整改 S-2）：与导入边界同一份字段规格，但这里只清洗、不拒绝
 * （落盘路径拒绝等于丢数据）。已知字段类型不对 → 删掉；审计字段（含 #24 S-3 追加的 assigneeRole / status）
 * 折叠控制字符；文本按同一上限截断。未知字段仍原样透传（自定义模板 / 历史数据依赖它），规模不在这里处理。
 * R3-L1：导入边界禁止的键（__proto__ / constructor / prototype）在任意层级都被剔除，不随未知字段透传。
 */
function sanitizeStoredFields(raw: Record<string, unknown>, specs: Record<string, FieldSpec>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key)) continue
    const value = stripForbiddenKeys(raw[key])
    if (value !== undefined) out[key] = value
  }
  for (const [key, spec] of Object.entries(specs)) {
    if (!Object.hasOwn(out, key)) continue
    const value = out[key]
    switch (spec.kind) {
      case 'string': {
        if (typeof value !== 'string') {
          delete out[key]
          break
        }
        const next = (spec.audit ? foldAuditText(value) : value).slice(0, spec.max ?? MAX_LONG_TEXT)
        if (next) out[key] = next
        else delete out[key]
        break
      }
      case 'boolean':
        if (typeof value !== 'boolean') delete out[key]
        break
      case 'number':
        if (typeof value !== 'number' || !Number.isFinite(value)) delete out[key]
        break
      case 'stringArray': {
        if (!Array.isArray(value)) {
          delete out[key]
          break
        }
        const items = value
          .filter((item): item is string => typeof item === 'string')
          .map((item) => (spec.audit ? foldAuditText(item) : item).slice(0, spec.max ?? MAX_CONSTRAINT))
          .filter(Boolean)
        if (items.length) out[key] = items
        else delete out[key]
        break
      }
    }
  }
  return out
}

/** 落盘 / 同步入站把任意 workflow 收敛成可用的 WorkflowDef；缺 templateId 的整条丢掉。 */
export function sanitizeStoredWorkflow(raw: unknown): WorkflowDef | null {
  if (!isPlainObject(raw)) return null
  const templateId = typeof raw.templateId === 'string' ? foldAuditText(raw.templateId).slice(0, MAX_ID).trim() : ''
  if (!templateId) return null
  const out = sanitizeStoredFields(raw, WORKFLOW_TOP_FIELDS)
  out.templateId = templateId
  if (typeof out.name !== 'string' || !out.name) out.name = templateId
  if (typeof out.version !== 'string' || !out.version) out.version = '1'
  if (out.kind !== 'release') delete out.kind

  const steps = Array.isArray(raw.steps) ? raw.steps : []
  out.steps = steps
    .filter(isPlainObject)
    .slice(0, WORKFLOW_IMPORT_LIMITS.maxSteps)
    .map((step) => sanitizeStoredFields(step, WORKFLOW_STEP_FIELDS))
  const edges = Array.isArray(raw.edges) ? raw.edges : []
  out.edges = edges
    .filter(isPlainObject)
    .slice(0, WORKFLOW_IMPORT_LIMITS.maxEdges)
    .map((edge) => sanitizeStoredFields(edge, WORKFLOW_EDGE_FIELDS))

  const modes = normalizeCompletionModes(raw.completionModes)
  if (modes.length) out.completionModes = modes
  else delete out.completionModes

  if (typeof raw.revision !== 'number' || !Number.isFinite(raw.revision)) delete out.revision
  if (raw.builtin === true) out.builtin = true
  else delete out.builtin
  // #161：模板作用域（旧档可能缺省，由启动迁移补齐）。只接受非空字符串，控制字符折叠。
  const workspaceId = typeof raw.workspaceId === 'string' ? foldAuditText(raw.workspaceId).slice(0, MAX_ID).trim() : ''
  if (workspaceId) out.workspaceId = workspaceId
  else delete out.workspaceId
  return out as unknown as WorkflowDef
}
