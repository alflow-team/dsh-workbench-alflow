// workflow 编辑（纯函数）：与 main-workflow-editing方案 §3.1 的 8 种操作一致。
// 整批原子应用：任一操作非法则抛错，调用方不落盘；应用后再跑 validateWorkflow 兜底。

import type { CompletionModeDef, WorkflowDef, WorkflowEdge, WorkflowStepDef } from './types'
import { stepIdOf, validateWorkflow } from './workflow'
import { normalizeCompletionModes } from './completion'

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
  | { op: 'remove_step'; step_id: string }
  | { op: 'add_edge'; from: string; to: string; rules?: string; label?: string; kind?: WorkflowEdge['kind'] }
  | { op: 'update_edge'; from: string; to: string; rules?: string; label?: string; kind?: WorkflowEdge['kind'] }
  | { op: 'remove_edge'; from: string; to: string }
  | { op: 'rename_workflow'; name: string }
  /** 整体替换完成方式声明；传空数组 = 不接受完成方式。 */
  | { op: 'set_completion_modes'; modes: CompletionModeDef[] }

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
  'requiresStagingRegression', 'requiresReleasePlan', 'requiresReleaseApproval', 'requiresReleaseLive',
  'recoveryKind',
  'awaitingRelease',
  'x', 'y',
]

export function stepIds(def: Pick<WorkflowDef, 'steps'>): string[] {
  return def.steps.map(stepIdOf)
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
  for (const op of ops) {
    switch (op.op) {
      case 'add_step': {
        const name = op.name.trim()
        if (!name) throw new WorkflowEditError('add_step 需要节点名。')
        const id = op.id ?? nextStepId(next.steps)
        if (stepIds(next).includes(id)) throw new WorkflowEditError(`节点 id 已存在：${id}`, 'duplicate_step')
        const node: WorkflowStepDef = {
          id,
          name,
          title: name,
          color: op.color ?? '#4f6ef7',
          description: op.description ?? '',
          assigneeRole: op.assigneeRole,
          action: op.action ?? '',
          gate: op.gate === true,
          timeoutMinutes: op.timeoutMinutes,
          ...(op.critical !== undefined ? { critical: op.critical } : {}),
          ...(op.independent !== undefined ? { independent: op.independent } : {}),
          ...(op.evidence !== undefined ? { evidence: op.evidence } : {}),
          ...(op.requiredRoles !== undefined ? { requiredRoles: op.requiredRoles } : {}),
          ...(op.skippable !== undefined ? { skippable: op.skippable } : {}),
          ...(op.isStart !== undefined ? { isStart: op.isStart } : {}),
          ...(op.x !== undefined ? { x: op.x } : {}),
          ...(op.y !== undefined ? { y: op.y } : {}),
        }
        if (op.after) next.steps.splice(findIdx(next.steps, op.after) + 1, 0, node)
        else next.steps.push(node)
        break
      }
      case 'rename_step': {
        const name = op.name.trim()
        if (!name) throw new WorkflowEditError('rename_step 需要新名字。')
        const s = next.steps[findIdx(next.steps, op.step_id)]!
        s.name = name
        s.title = name
        break
      }
      case 'update_step': {
        const s = next.steps[findIdx(next.steps, op.step_id)]!
        for (const [k, v] of Object.entries(op.fields)) {
          if (!STEP_FIELDS.includes(k as keyof WorkflowStepDef)) throw new WorkflowEditError(`不允许更新字段：${k}`)
          ;(s as unknown as Record<string, unknown>)[k] = v
        }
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
        const e = next.edges.find((x) => x.from === op.from && x.to === op.to)
        if (!e) throw new WorkflowEditError(`边不存在：${op.from} → ${op.to}`, 'edge_not_found', 404)
        if (op.rules !== undefined) e.rules = op.rules
        if (op.label !== undefined) e.label = op.label
        if (op.kind !== undefined) e.kind = op.kind
        break
      }
      case 'remove_edge': {
        const before = next.edges.length
        next.edges = next.edges.filter((x) => !(x.from === op.from && x.to === op.to))
        if (next.edges.length === before) throw new WorkflowEditError(`边不存在：${op.from} → ${op.to}`, 'edge_not_found', 404)
        break
      }
      case 'rename_workflow': {
        const name = op.name.trim()
        if (!name) throw new WorkflowEditError('workflow 名字不能为空。')
        next.name = name
        break
      }
      case 'set_completion_modes': {
        if (!Array.isArray(op.modes)) throw new WorkflowEditError('set_completion_modes 需要 modes 数组。')
        const modes = normalizeCompletionModes(op.modes)
        if (modes.length) next.completionModes = modes
        else delete next.completionModes
        break
      }
    }
  }
  renumber(next.steps)
  const check = validateWorkflow(next)
  if (!check.ok) throw new WorkflowEditError(`编辑后的流程不合法：${check.errors.join('；')}`, 'invalid_workflow')
  next.revision = (def.revision ?? 1) + 1
  return { def: next, applied: ops.length }
}

/** 操作里被删除的节点 id（供引用保护）。 */
export function removedStepIds(ops: WorkflowOperation[]): string[] {
  return ops.filter((o): o is Extract<WorkflowOperation, { op: 'remove_step' }> => o.op === 'remove_step').map((o) => o.step_id)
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
