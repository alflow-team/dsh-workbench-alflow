// workflow 编辑（纯函数）：与 main-workflow-editing方案 §3.1 的 8 种操作一致。
// 整批原子应用：任一操作非法则抛错，调用方不落盘；应用后再跑 validateWorkflow 兜底。

import type { CompletionModeDef, WorkflowDef, WorkflowEdge, WorkflowStepDef } from './types'
import { stepIdOf, validateWorkflow } from './workflow'
import { normalizeCompletionModes } from './completion'
import {
  MAX_ID,
  MAX_NAME,
  ProblemBag,
  WORKFLOW_EDGE_FIELDS,
  WORKFLOW_IMPORT_LIMITS,
  WORKFLOW_STEP_FIELDS,
  checkCompletionModes,
  checkFields,
  checkString,
  isPlainObject,
  jsonBytes,
} from './workflow-spec'

export type WorkflowOperation =
  | {
      op: 'add_step'
      id?: string
      name: string
      after?: string
      color?: string
      assigneeRole?: string
      description?: string
      action?: string
      gate?: boolean
      timeoutMinutes?: number
      critical?: boolean
      independent?: boolean
      evidence?: WorkflowStepDef['evidence']
      requiredRoles?: string[]
      skippable?: boolean
      isStart?: boolean
      x?: number
      y?: number
    }
  | { op: 'rename_step'; step_id: string; name: string }
  | { op: 'update_step'; step_id: string; fields: Partial<Omit<WorkflowStepDef, 'id'>> }
  | { op: 'remove_step'; step_id: string; migrateTo?: string }
  | { op: 'add_edge'; from: string; to: string; rules?: string; label?: string; kind?: WorkflowEdge['kind'] }
  | { op: 'update_edge'; from: string; to: string; rules?: string; label?: string; kind?: WorkflowEdge['kind'] }
  | { op: 'remove_edge'; from: string; to: string }
  | { op: 'rename_workflow'; name: string }
  /** 整体替换完成方式声明；传空数组 = 不接受完成方式。 */
  | { op: 'set_completion_modes'; modes: CompletionModeDef[] }
  /** #158：设置 / 取消流程级类型（仅支持 'release'；null = 普通流程）。改 kind 的在途票守卫在 service.editWorkflow。 */
  | { op: 'set_kind'; kind: 'release' | null }
  /** #24 FR-3.3：一次性解除内置保护（只接受 false；本次运行内允许 import(overwrite) 覆盖）。 */
  | { op: 'set_builtin'; builtin: false }

export class WorkflowEditError extends Error {
  constructor(
    message: string,
    readonly code = 'invalid_operation',
    readonly status = 422,
  ) {
    super(message)
    this.name = 'WorkflowEditError'
  }
}

const STEP_FIELDS: (keyof WorkflowStepDef)[] = [
  'name', 'title', 'description', 'color', 'assigneeRole', 'action', 'agentPrompt', 'constraints',
  'transitionConditions', 'gate', 'timeoutMinutes', 'isStart',
  'critical', 'independent', 'evidence', 'requiredRoles', 'skippable',
  'approvalBy', 'approvalKind', 'requiresPreview', 'requiresAcceptedCommit', 'deploymentScope',
  'acceptAlternativeEvidence',
  'requiresStagingRegression', 'requiresReleasePlan', 'requiresReleaseApproval', 'requiresReleaseLive',
  'recoveryKind',
  'awaitingRelease',
  'x', 'y',
]

export function stepIds(def: Pick<WorkflowDef, 'steps'>): string[] {
  return def.steps.map(stepIdOf)
}

/** 错误里带操作序号与 op 标识（#24 FR-1.5）。 */
function opLabel(op: WorkflowOperation, index: number): string {
  const stepId = (op as { step_id?: unknown }).step_id
  const suffix = typeof stepId === 'string' && stepId ? `(${stepId})` : ''
  return `operations[${index}] ${op.op}${suffix}`
}

function failBag(bag: ProblemBag, where: string): void {
  if (!bag.size) return
  const failed = bag.fail('invalid_workflow')
  if (failed.ok) return
  throw new WorkflowEditError(`${where}：${failed.message.replace(/^模板不合法：/, '')}`, 'invalid_workflow')
}

/** 编辑后的整份模板规模（#24 FR-1.4）：只拒绝「比编辑前更大且越过上限」的情况（老模板不因历史超限锁死）。 */
function checkEditSize(before: WorkflowDef, next: WorkflowDef): void {
  const tooLarge = (what: string, now: number, was: number, limit: number): void => {
    if (now > limit && now > was) {
      throw new WorkflowEditError(
        `编辑后的流程过大：${what} ${now} 超过上限 ${limit}`, 'workflow_too_large', 413,
      )
    }
  }
  tooLarge('steps', next.steps.length, before.steps.length, WORKFLOW_IMPORT_LIMITS.maxSteps)
  tooLarge('edges', next.edges.length, before.edges.length, WORKFLOW_IMPORT_LIMITS.maxEdges)
  tooLarge('整份模板 JSON', jsonBytes(next), jsonBytes(before), WORKFLOW_IMPORT_LIMITS.maxBytes)
}

function nextStepId(steps: WorkflowStepDef[]): string {
  const used = new Set(stepIds({ steps }))
  let i = 1
  while (used.has(`n${i}`)) i++
  return `n${i}`
}

function findIdx(steps: WorkflowStepDef[], id: string): number {
  const idx = steps.findIndex((s) => stepIdOf(s) === id)
  if (idx < 0) throw new WorkflowEditError(`节点不存在：${id}`, 'step_not_found', 404)
  return idx
}

function renumber(steps: WorkflowStepDef[]): void {
  steps.forEach((s, i) => {
    s.step = i + 1
  })
}

/**
 * 在副本上按顺序应用操作，返回新定义（revision+1）。入参不会被修改。
 */
export function applyWorkflowOperations(def: WorkflowDef, ops: WorkflowOperation[]): { def: WorkflowDef; applied: number } {
  const next: WorkflowDef = structuredClone({ ...def, revision: (def.revision ?? 1) })
  for (let index = 0; index < ops.length; index++) {
    const op = ops[index] as WorkflowOperation | undefined
    if (!op || typeof op !== 'object' || typeof (op as { op?: unknown }).op !== 'string') {
      throw new WorkflowEditError(`operations[${index}] 必须是带 op 的操作对象。`, 'invalid_workflow')
    }
    const where = opLabel(op, index)
    switch (op.op) {
      case 'add_step': {
        // #24 FR-1.3：add_step 的全部入参按 STEP_FIELDS 校验类型与长度（拒绝，不截断）。
        const bag = new ProblemBag()
        const raw = { ...(op as unknown as Record<string, unknown>) }
        delete raw.op
        delete raw.after
        checkFields('', raw, WORKFLOW_STEP_FIELDS, bag)
        if (op.after !== undefined) checkString('after', op.after, MAX_ID, bag, true)
        if (typeof op.name === 'string' && !op.name.trim()) bag.add('name', '不能为空')
        if (op.id !== undefined && (typeof op.id !== 'string' || !op.id.trim())) bag.add('id', '必须是非空字符串')
        failBag(bag, where)
        const name = (op.name as string).trim()
        const id = op.id ?? nextStepId(next.steps)
        if (stepIds(next).includes(id)) throw new WorkflowEditError(`节点 id 已存在：${id}`, 'duplicate_step')
        const given: Record<string, unknown> = {}
        for (const key of Object.keys(WORKFLOW_STEP_FIELDS)) {
          if (key === 'id') continue
          const value = raw[key]
          if (value !== undefined) given[key] = value
        }
        const node: WorkflowStepDef = {
          ...(given as Partial<WorkflowStepDef>),
          id,
          name,
          title: (given.title as string | undefined) ?? name,
          color: (given.color as string | undefined) ?? '#4f6ef7',
          description: (given.description as string | undefined) ?? '',
          action: (given.action as string | undefined) ?? '',
          gate: given.gate === true,
        }
        if (op.after) next.steps.splice(findIdx(next.steps, op.after) + 1, 0, node)
        else next.steps.push(node)
        break
      }
      case 'rename_step': {
        const bag = new ProblemBag()
        checkString('name', op.name, MAX_NAME, bag, true)
        if (typeof op.name === 'string' && !op.name.trim()) bag.add('name', '不能为空')
        failBag(bag, where)
        const name = (op.name as string).trim()
        const s = next.steps[findIdx(next.steps, op.step_id)]!
        s.name = name
        s.title = name
        break
      }
      case 'update_step': {
        if (!isPlainObject(op.fields)) throw new WorkflowEditError(`${where}：fields 必须是对象。`, 'invalid_workflow')
        const bag = new ProblemBag()
        const patch: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(op.fields)) {
          if (!STEP_FIELDS.includes(k as keyof WorkflowStepDef)) {
            throw new WorkflowEditError(`${where}：不允许更新字段：${k}`, 'invalid_workflow')
          }
          // null / undefined = 删除该键（UI 草稿清字段）；不落盘 null / undefined。
          if (v === null || v === undefined) continue
          patch[k] = v
        }
        // 只校验本次写入的字段（#24 FR-1.4）：历史脏字段不重校验。
        checkFields('', patch, WORKFLOW_STEP_FIELDS, bag, Object.keys(patch))
        if (typeof patch.name === 'string' && !patch.name.trim()) bag.add('name', '不能为空')
        if (typeof patch.title === 'string' && !patch.title.trim()) bag.add('title', '不能为空')
        failBag(bag, where)
        const s = next.steps[findIdx(next.steps, op.step_id)]!
        for (const [k, v] of Object.entries(op.fields)) {
          if (v === null || v === undefined) delete (s as unknown as Record<string, unknown>)[k]
        }
        for (const [k, v] of Object.entries(patch)) (s as unknown as Record<string, unknown>)[k] = v
        if (s.name && s.title === undefined) s.title = s.name
        break
      }
      case 'remove_step': {
        if (next.steps.length <= 1) throw new WorkflowEditError('不能删除最后一个节点。', 'last_step')
        const idx = findIdx(next.steps, op.step_id)
        const id = stepIdOf(next.steps[idx]!)
        next.steps.splice(idx, 1)
        next.edges = next.edges.filter((e) => e.from !== id && e.to !== id)
        break
      }
      case 'add_edge': {
        const bag = new ProblemBag()
        checkFields('', op as unknown as Record<string, unknown>, WORKFLOW_EDGE_FIELDS, bag)
        failBag(bag, where)
        const ids = stepIds(next)
        if (!ids.includes(op.from) || !ids.includes(op.to)) throw new WorkflowEditError(`边的端点不存在：${op.from} → ${op.to}`)
        if (op.from === op.to) throw new WorkflowEditError('不能连向自己。', 'self_edge')
        if (next.edges.some((e) => e.from === op.from && e.to === op.to)) throw new WorkflowEditError(`边已存在：${op.from} → ${op.to}`, 'duplicate_edge')
        next.edges.push({
          id: `${op.from}-${op.to}`,
          from: op.from,
          to: op.to,
          label: op.label,
          rules: op.rules,
          ...(op.kind !== undefined ? { kind: op.kind } : {}),
        })
        break
      }
      case 'update_edge': {
        const bag = new ProblemBag()
        const checkRaw: Record<string, unknown> = { from: op.from, to: op.to }
        for (const k of ['rules', 'label', 'kind']) {
          const value = (op as unknown as Record<string, unknown>)[k]
          if (Object.hasOwn(op, k) && value !== null && value !== undefined) checkRaw[k] = value
        }
        checkFields('', checkRaw, WORKFLOW_EDGE_FIELDS, bag)
        failBag(bag, where)
        const e = next.edges.find((x) => x.from === op.from && x.to === op.to)
        if (!e) throw new WorkflowEditError(`边不存在：${op.from} → ${op.to}`, 'edge_not_found', 404)
        for (const k of ['rules', 'label', 'kind'] as const) {
          if (!Object.hasOwn(op, k)) continue
          const value = (op as unknown as Record<string, unknown>)[k]
          if (value === null || value === undefined) delete e[k]
          else (e as unknown as Record<string, unknown>)[k] = value
        }
        break
      }
      case 'remove_edge': {
        const before = next.edges.length
        next.edges = next.edges.filter((x) => !(x.from === op.from && x.to === op.to))
        if (next.edges.length === before) throw new WorkflowEditError(`边不存在：${op.from} → ${op.to}`, 'edge_not_found', 404)
        break
      }
      case 'rename_workflow': {
        const bag = new ProblemBag()
        checkString('name', op.name, MAX_NAME, bag, true)
        if (typeof op.name === 'string' && !op.name.trim()) bag.add('name', '不能为空')
        failBag(bag, where)
        next.name = (op.name as string).trim()
        break
      }
      case 'set_completion_modes': {
        const bag = new ProblemBag()
        if (op.modes === undefined) bag.add('completionModes', '必须是数组（当前是undefined）')
        const modes = checkCompletionModes(op.modes, bag)
        failBag(bag, where)
        if (modes.length) next.completionModes = modes
        else delete next.completionModes
        break
      }
      case 'set_kind': {
        if (op.kind === null) delete next.kind
        else if (op.kind === 'release') next.kind = 'release'
        else throw new WorkflowEditError("set_kind 只接受 'release' 或 null。")
        break
      }
      case 'set_builtin': {
        // #24 FR-3.3：只清不设；真正的 builtin 清除与活动在 service.editWorkflow 里做。
        if ((op as { builtin?: unknown }).builtin !== false) {
          throw new WorkflowEditError('builtin 只能传 false（内置标记只能由 seed 打上，这里只允许解除）。', 'builtin_not_settable')
        }
        break
      }
      default: {
        throw new WorkflowEditError(`${where}：不支持的操作。`, 'invalid_operation')
      }
    }
  }
  renumber(next.steps)
  checkEditSize(def, next)
  const check = validateWorkflow(next)
  if (!check.ok) throw new WorkflowEditError(`编辑后的流程不合法：${check.errors.join('；')}`, 'invalid_workflow')
  next.revision = (def.revision ?? 1) + 1
  return { def: next, applied: ops.length }
}

/** 操作里被删除的节点 id（供引用保护）。 */
export function removedStepIds(ops: WorkflowOperation[]): string[] {
  // L-1：operations 可能混进 null / 非对象（脏输入）——这里先跳过，交给 applyWorkflowOperations 统一报 invalid_workflow。
  return ops
    .filter((o): o is Extract<WorkflowOperation, { op: 'remove_step' }> => (
      !!o && typeof o === 'object' && (o as { op?: unknown }).op === 'remove_step'
    ))
    .map((o) => o.step_id)
}

/**
 * UI 保存：把草稿与原定义的差拆成操作序列，复用同一条原子编辑管线。
 * 新增/删除按 id；改名走 rename_step；其他字段变更走 update_step；边按 from+to 定位。
 */
export function diffToOperations(original: WorkflowDef, draft: WorkflowDef): WorkflowOperation[] {
  const ops: WorkflowOperation[] = []
  if (draft.name.trim() && draft.name !== original.name) ops.push({ op: 'rename_workflow', name: draft.name })
  if (JSON.stringify(normalizeCompletionModes(draft.completionModes)) !== JSON.stringify(normalizeCompletionModes(original.completionModes))) {
    ops.push({ op: 'set_completion_modes', modes: normalizeCompletionModes(draft.completionModes) })
  }
  if ((draft.kind === 'release') !== (original.kind === 'release')) {
    ops.push({ op: 'set_kind', kind: draft.kind === 'release' ? 'release' : null })
  }

  const origById = new Map(original.steps.map((s) => [stepIdOf(s), s]))
  const draftIds = new Set(draft.steps.map(stepIdOf))
  const removedIds = new Set<string>()
  for (const id of origById.keys()) {
    if (!draftIds.has(id)) {
      ops.push({ op: 'remove_step', step_id: id })
      removedIds.add(id)
    }
  }

  let prev: string | undefined
  for (const s of draft.steps) {
    const id = stepIdOf(s)
    const o = origById.get(id)
    if (!o) {
      ops.push({
        op: 'add_step', id, name: s.name ?? s.title ?? id, after: prev, color: s.color, assigneeRole: s.assigneeRole,
        description: s.description, action: s.action, gate: s.gate, timeoutMinutes: s.timeoutMinutes,
        critical: s.critical, independent: s.independent, evidence: s.evidence, requiredRoles: s.requiredRoles,
        skippable: s.skippable, isStart: s.isStart, x: s.x, y: s.y,
      })
    } else {
      let renamed = false
      if ((s.name ?? s.title) && (s.name ?? s.title) !== (o.name ?? o.title ?? id)) {
        ops.push({ op: 'rename_step', step_id: id, name: s.name ?? s.title ?? id })
        renamed = true
      }
      const fields: Partial<Omit<WorkflowStepDef, 'id'>> = {}
      for (const k of [
        'title', 'description', 'color', 'assigneeRole', 'action', 'agentPrompt', 'constraints', 'transitionConditions',
        'gate', 'timeoutMinutes', 'isStart', 'critical', 'independent', 'evidence', 'requiredRoles', 'skippable', 'x', 'y',
      ] as const) {
        // rename_step 已经同时写 name/title，改名时不再重复发 title 的 update_step
        if (k === 'title' && renamed) continue
        if (JSON.stringify(s[k]) !== JSON.stringify(o[k])) (fields as Record<string, unknown>)[k] = s[k]
      }
      if (Object.keys(fields).length) ops.push({ op: 'update_step', step_id: id, fields })
    }
    prev = id
  }

  const key = (e: WorkflowEdge) => `${e.from}→${e.to}`
  const origEdges = new Map(original.edges.map((e) => [key(e), e]))
  const draftEdges = new Map(draft.edges.map((e) => [key(e), e]))
  for (const k of origEdges.keys()) if (!draftEdges.has(k)) {
    const e = origEdges.get(k)!
    // 端点已被 remove_step 连带删除的边，不再单独生成 remove_edge
    if (removedIds.has(e.from) || removedIds.has(e.to)) continue
    ops.push({ op: 'remove_edge', from: e.from, to: e.to })
  }
  for (const [k, e] of draftEdges) {
    const o = origEdges.get(k)
    if (!o) ops.push({ op: 'add_edge', from: e.from, to: e.to, rules: e.rules, label: e.label, kind: e.kind })
    else if (e.rules !== o.rules || e.label !== o.label || e.kind !== o.kind) {
      ops.push({ op: 'update_edge', from: e.from, to: e.to, rules: e.rules, label: e.label, kind: e.kind })
    }
  }
  return ops
}
