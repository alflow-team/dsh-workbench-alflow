// #161 建模板 skill 的机器校验（纯函数）：结构化、可定位、保守 autoFix、编辑差异宽限。
// 与既有 validateWorkflow / checkImportedWorkflow 同一入口复用；不碰 store。

import type { WorkflowDef, WorkflowEdge, WorkflowStepDef } from './types'
import { findStep, findStartStep, isReleaseDeployNode, outgoingEdges, stepIdOf, validateWorkflow } from './workflow'
import { isSystemState, KEEP_CURRENT } from './system-states'
import { validateCompletionModes } from './completion'

export type WorkflowIssueSeverity = 'error' | 'warning'

export interface WorkflowIssue {
  code: string
  severity: WorkflowIssueSeverity
  stepId?: string
  edge?: { from: string; to: string }
  path?: string
  message: string
  suggestion?: string
  autoFixable?: boolean
}

export interface WorkflowFix {
  code: string
  description: string
  stepId?: string
  edge?: { from: string; to: string }
}

export interface WorkflowValidationReport {
  ok: boolean
  errors: WorkflowIssue[]
  warnings: WorkflowIssue[]
  entryId?: string
  fixes: WorkflowFix[]
}

export interface WorkflowValidationOptions {
  /** 全局角色表（不传时跳过 role_unknown，便于纯结构校验）。 */
  roles?: Iterable<string>
  /** create = 全量严格（导入 / 新建）；edit = 差异宽限（由调用方传 previous）。 */
  mode?: 'create' | 'edit' | 'validate'
  previous?: WorkflowDef
  /** 已自动修正结果（用于报告） */
  fixes?: WorkflowFix[]
}

const SYSTEM_TERMINALS = new Set(['done', 'cancelled'])
const ROLE_FALLBACK = ['main', 'developer', 'tester', 'product_manager', 'ui_designer', 'senior_developer', 'architect', 'code_reviewer', 'ops']

function issue(code: string, message: string, extra: Partial<WorkflowIssue> = {}): WorkflowIssue {
  return { code, severity: 'error', message, ...extra }
}

function stepName(step: WorkflowStepDef): string {
  return step.title || step.name || stepIdOf(step) || '（未命名节点）'
}

/** 检查图结构并返回结构化问题。 */
export function inspectWorkflow(def: WorkflowDef, options: WorkflowValidationOptions = {}): WorkflowValidationReport {
  const errors: WorkflowIssue[] = []
  const warnings: WorkflowIssue[] = []
  const fixes: WorkflowFix[] = [...(options.fixes ?? [])]
  const strict = options.mode !== 'validate'
  // #161：roles 为空集合 = 没有角色表可校验（不是「所有角色都非法」）；未注入角色表时跳过 role_unknown。
  const roleTable = options.roles ? [...options.roles] : []
  const roleSet = roleTable.length ? new Set(roleTable) : undefined
  const steps = Array.isArray(def.steps) ? def.steps : []
  const edges = Array.isArray(def.edges) ? def.edges : []
  const ids: string[] = []
  const idSet = new Set<string>()
  const nameSet = new Map<string, string>()

  if (steps.length === 0) {
    errors.push(issue('invalid_workflow', '模板没有任何节点。', { suggestion: '至少加入一个入口节点。' }))
    return { ok: false, errors, warnings, fixes }
  }

  // 节点 id / 名称 / 角色。
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]!
    const id = stepIdOf(step)
    if (!id) {
      errors.push(issue('node_missing_id', `第 ${index + 1} 个节点缺少 id。`, {
        path: `steps[${index}]`, suggestion: '为节点补唯一 id（如 spec / develop / test）。', autoFixable: false,
      }))
      continue
    }
    if (idSet.has(id)) {
      errors.push(issue('node_duplicate_id', `节点 id 重复：${id}。`, { stepId: id, suggestion: '改成唯一 id。' }))
    }
    if (isSystemState(id) || id === KEEP_CURRENT) {
      errors.push(issue('node_reserved_id', `节点 id 不能与系统态同名：${id}（blocked / done / cancelled / __KEEP_CURRENT__ 是保留值）。`, {
        stepId: id, suggestion: '改一个业务节点 id（如 published / finished），完成状态由系统 done 表达。',
      }))
    }
    ids.push(id)
    idSet.add(id)
    const labels = [step.id, step.name, step.title, step.status].filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    if (labels.every((label) => !label.trim())) {
      errors.push(issue('node_unnamed', `节点 ${id} 没有名称 / 标题。`, { stepId: id, suggestion: '补一个用户能看懂的标题。' }))
    }
    const display = (step.title || step.name || '').trim()
    if (display) {
      const previous = nameSet.get(display)
      if (previous && previous !== id) {
        errors.push(issue('node_duplicate_name', `节点显示名重复：「${display}」（${previous} / ${id}）。`, {
          stepId: id, suggestion: '改成可区分的名称。',
        }))
      } else nameSet.set(display, id)
    }
    if (step.requiredRoles?.length && step.assigneeRole && !step.requiredRoles.includes(step.assigneeRole)) {
      errors.push(issue('role_missing', `节点 ${id} 的负责角色 ${step.assigneeRole} 不在 requiredRoles 内。`, {
        stepId: id, suggestion: '把 assigneeRole 加入 requiredRoles，或改成之一。',
      }))
    }
    const isUserGate = step.approvalBy === 'user'
    if (strict && !isUserGate && !step.assigneeRole && !step.requiredRoles?.length) {
      errors.push(issue('role_missing', `节点「${stepName(step)}」(${id}) 没有绑定负责角色。`, {
        stepId: id, suggestion: '从全局角色表选一个合法角色（alflow_list_roles）；不能靠未绑定角色的节点自动执行。',
      }))
    }
    if (roleSet) {
      const known = roleSet
      for (const role of [step.assigneeRole, ...(step.requiredRoles ?? [])].filter((v): v is string => !!v)) {
        if (!known.has(role)) {
          errors.push(issue('role_unknown', `节点 ${id} 引用的角色「${role}」不在角色表。`, {
            stepId: id, suggestion: `改用合法角色（如 ${ROLE_FALLBACK.filter((r) => known.has(r)).slice(0, 5).join(' / ') || [...known].join(' / ')}）。`,
          }))
        }
      }
    }
    if (step.critical && step.skippable === true) {
      errors.push(issue('invalid_workflow', `关键节点不能设为可跳过：${id}。`, { stepId: id }))
    }
  }

  // 边。
  const edgeKeys = new Set<string>()
  for (const edge of edges) {
    const key = `${edge.from}\u0000${edge.to}\u0000${edge.kind ?? 'forward'}`
    if (edgeKeys.has(key)) {
      errors.push(issue('edge_duplicate', `边 ${edge.from} → ${edge.to} 重复声明。`, {
        edge: { from: edge.from, to: edge.to }, suggestion: '删除重复边。', autoFixable: true,
      }))
    }
    edgeKeys.add(key)
    if (edge.from === edge.to) {
      errors.push(issue('edge_self_loop', `边 ${edge.from} → ${edge.to} 是自环。`, {
        edge: { from: edge.from, to: edge.to }, suggestion: '删除自环；节点不能直接回到自己。', autoFixable: true,
      }))
    }
    if (!idSet.has(edge.from)) {
      errors.push(issue('edge_dangling', `边 ${edge.from} → ${edge.to} 的起点不存在（node: ${edge.from}）。`, {
        edge: { from: edge.from, to: edge.to }, suggestion: '补节点或删除这条边；autoFix 可删除。', autoFixable: true,
      }))
    }
    if (!idSet.has(edge.to) && !isSystemState(edge.to)) {
      errors.push(issue('edge_dangling', `边 ${edge.from} → ${edge.to} 的终点不存在（node: ${edge.to}）。`, {
        edge: { from: edge.from, to: edge.to }, suggestion: '补节点「${edge.to}」或删除这条边；autoFix 可删除。', autoFixable: true,
      }))
    }
    if (edge.kind !== undefined && edge.kind !== 'forward' && edge.kind !== 'reject') {
      errors.push(issue('edge_bad_kind', `边 ${edge.from} → ${edge.to} 的 kind 只能是 forward / reject（${String(edge.kind)}）。`, {
        edge: { from: edge.from, to: edge.to }, suggestion: '改成 forward 或 reject。',
      }))
    }
  }

  // 入口：必须有唯一 isStart 且是唯一入度 0 节点。
  const isStartNodes = steps.filter((step) => step.isStart === true)
  const sources = steps.filter((step) => {
    const id = stepIdOf(step)
    return id && !edges.some((edge) => edge.to === id && edge.from !== id)
  })
  const entryFromStart = isStartNodes.length === 1 ? isStartNodes[0] : undefined
  const entryId = entryFromStart ? stepIdOf(entryFromStart) : findStartStep(steps, edges) ? stepIdOf(findStartStep(steps, edges)!) : undefined
  if (isStartNodes.length > 1) {
    errors.push(issue('entry_multiple', `模板声明了多个入口节点（isStart=true）：${isStartNodes.map(stepName).join('、')}。`, {
      suggestion: '一个流程只保留一个入口，其余节点通过边可达。',
    }))
  } else if (sources.length > 1) {
    errors.push(issue('entry_multiple', `模板有多个没有入边的节点（${sources.map((step) => stepIdOf(step)).join('、')}），入口不唯一。`, {
      suggestion: '把多余节点连入主流程，或为唯一入口声明 isStart=true。',
    }))
  } else if (isStartNodes.length === 1 && sources.length === 1 && stepIdOf(sources[0]!) !== stepIdOf(entryFromStart!)) {
    errors.push(issue('entry_multiple', `isStart 节点 ${stepIdOf(entryFromStart!)} 不是唯一入度 0 节点（另一个：${stepIdOf(sources[0]!)}）。`, {
      suggestion: '检查入口边或节点关系。',
    }))
  } else if (!entryId) {
    errors.push(issue('entry_missing', '找不到入口节点（没有 isStart，也没有入度 0 节点）。', {
      suggestion: '为入口节点加 isStart=true，或去掉导致环的边。',
    }))
  } else if (strict && isStartNodes.length === 0 && sources.length === 1) {
    errors.push(issue('entry_missing', `唯一入口 ${entryId} 没有声明 isStart=true。`, {
      stepId: entryId, suggestion: '为唯一入口补 isStart=true。', autoFixable: true,
    }))
  }

  // 可达性 + forward 环 + 死胡同。
  if (entryId) {
    const adjacency = new Map<string, string[]>()
    for (const edge of edges) {
      const list = adjacency.get(edge.from) ?? []
      list.push(edge.to)
      adjacency.set(edge.from, list)
    }
    const seen = new Set<string>()
    const queue = [entryId]
    while (queue.length) {
      const current = queue.shift()!
      if (seen.has(current)) continue
      seen.add(current)
      for (const next of adjacency.get(current) ?? []) if (!seen.has(next)) queue.push(next)
    }
    for (const id of idSet) {
      if (!seen.has(id)) {
        errors.push(issue('node_unreachable', `节点 ${id} 从入口 ${entryId} 不可达。`, {
          stepId: id, suggestion: '从已可达节点加边到它，或删除这个节点。',
        }))
      }
    }

    // forward 环（reject 回边合法）。
    const forwardAdj = new Map<string, string[]>()
    for (const edge of edges) {
      if (edge.kind === 'reject') continue
      if (!idSet.has(edge.from) || !idSet.has(edge.to)) continue
      const list = forwardAdj.get(edge.from) ?? []
      list.push(edge.to)
      forwardAdj.set(edge.from, list)
    }
    const color = new Map<string, 0 | 1 | 2>()
    const stack: string[] = []
    let cycle: string[] | undefined
    const visit = (id: string): void => {
      if (cycle) return
      color.set(id, 1)
      stack.push(id)
      for (const next of forwardAdj.get(id) ?? []) {
        const c = color.get(next) ?? 0
        if (c === 0) visit(next)
        else if (c === 1 && !cycle) {
          const at = stack.indexOf(next)
          cycle = [...stack.slice(at >= 0 ? at : 0), next]
        }
        if (cycle) return
      }
      stack.pop()
      color.set(id, 2)
    }
    for (const id of idSet) if ((color.get(id) ?? 0) === 0) visit(id)
    if (cycle) {
      errors.push(issue('forward_cycle', `正向边存在环：${cycle.join(' → ')}。`, {
        suggestion: '只允许 reject 回边成环；把其中一条改成 reject 或拆掉环。',
      }))
    }

    if (strict) {
      for (const step of steps) {
        const id = stepIdOf(step)
        if (!id) continue
        const outs = edges.filter((edge) => edge.from === id)
        if (outs.length === 0 && !step.awaitingRelease && !isSystemState(id)) {
          errors.push(issue('dead_end', `节点 ${stepName(step)}（${id}）没有出口，流程无法继续。`, {
            stepId: id, suggestion: '补 forward 边到下一个节点 / done，或声明 awaitingRelease。',
          }))
        }
      }
      const canReachTerminal = (() => {
        const out = new Map<string, string[]>()
        for (const edge of edges) {
          const list = out.get(edge.from) ?? []
          list.push(edge.to)
          out.set(edge.from, list)
        }
        const seen = new Set<string>()
        const queue = [entryId]
        let found = false
        while (queue.length) {
          const current = queue.shift()!
          if (seen.has(current)) continue
          seen.add(current)
          if (SYSTEM_TERMINALS.has(current) || findStep(steps, current)?.awaitingRelease) {
            found = true
            break
          }
          for (const next of out.get(current) ?? []) if (!seen.has(next)) queue.push(next)
        }
        return found
      })()
      if (!canReachTerminal) {
        errors.push(issue('dead_end', `从入口 ${entryId} 出发没有任何路径到 done / awaitingRelease。`, {
          suggestion: '补一条到 done 的边，或在交付节点声明 awaitingRelease。',
        }))
      }
    }
  }

  // 用户决策节点。
  let acceptanceCount = 0
  let releaseCount = 0
  let userGateTotal = 0
  for (const step of steps) {
    const id = stepIdOf(step)
    if (!id) continue
    if (step.approvalBy !== undefined && step.approvalBy !== 'user') {
      errors.push(issue('user_gate_invalid', `节点 ${id} 的 approvalBy 只能是 user。`, { stepId: id }))
    }
    if (step.approvalBy === 'user') {
      userGateTotal++
      if (step.approvalKind !== undefined && step.approvalKind !== 'acceptance' && step.approvalKind !== 'release') {
        errors.push(issue('user_gate_invalid', `节点 ${id} 的 approvalKind 只能是 acceptance / release。`, {
          stepId: id, suggestion: '验收节点用 acceptance，正式发布审批用 release。',
        }))
      }
      if (!step.approvalKind) {
        errors.push(issue('user_gate_invalid', `用户决策节点 ${id} 缺少 approvalKind（acceptance / release）。`, {
          stepId: id, suggestion: '明确这是验收还是发版审批。', autoFixable: false,
        }))
      }
      if (step.approvalKind === 'release') releaseCount++
      else if (!step.approvalKind || step.approvalKind === 'acceptance') acceptanceCount++
      if (id === entryId) {
        errors.push(issue('user_gate_misplaced', `用户决策节点 ${id} 被放在入口。`, {
          stepId: id, suggestion: '先让角色产出结果，再让用户验收 / 审批。',
        }))
      }
      const incoming = edges.filter((edge) => edge.to === id)
      if (incoming.length && incoming.every((edge) => findStep(steps, edge.from)?.approvalBy === 'user')) {
        errors.push(issue('user_gate_misplaced', `用户决策节点 ${id} 前面连续是另一个用户决策节点。`, {
          stepId: id, suggestion: '两个确认连在一起没有意义，合并成一个。',
        }))
      }
      if (!incoming.length && id !== entryId) {
        errors.push(issue('user_gate_misplaced', `用户决策节点 ${id} 没有任何入边。`, { stepId: id }))
      }
    }
    if (step.gate === true) {
      if (!step.assigneeRole && !step.requiredRoles?.length && step.approvalBy !== 'user') {
        errors.push(issue('gate_without_role', `gate 节点 ${id} 没有绑定角色，也不是用户决策节点。`, {
          stepId: id, suggestion: '给 gate 配负责角色（AI / 质量门禁），或只在验收 / 发版审批处用 approvalBy=user。',
        }))
      }
      if (step.approvalBy !== 'user') {
        const hasReject = edges.some((edge) => edge.from === id && edge.kind === 'reject')
        if (!hasReject) {
          errors.push(issue('gate_without_reject', `gate 节点 ${id} 没有任何 reject 出边（只有正向边的假门禁）。`, {
            stepId: id, suggestion: '补一条 kind=reject 的失败回退边（退回开发 / 审查），否则去掉 gate。',
          }))
        }
      }
    }
  }
  if (strict) {
    if (acceptanceCount > 1) {
      errors.push(issue('user_gate_excessive', `检测到 ${acceptanceCount} 个用户验收节点，超过上限 1。`, {
        suggestion: '只保留真正的最终验收处，让 AI 先做中间确认。',
      }))
    }
    if (releaseCount > 1) {
      errors.push(issue('user_gate_excessive', `检测到 ${releaseCount} 个发版审批节点，超过上限 1。`, {
        suggestion: '发版审批只保留一次。',
      }))
    }
    if (userGateTotal > 2) {
      errors.push(issue('user_gate_excessive', `检测到 ${userGateTotal} 个用户决策节点，超过上限 2（最多 1 个验收 + 1 个发版审批）。`, {
        suggestion: '删除仅做中间确认的节点，只在验收与发版审批处让用户拍板。',
      }))
    }
  }

  // 冗余纯转发节点。
  if (strict) {
    for (const step of steps) {
      const id = stepIdOf(step)
      if (!id || id === entryId) continue
      if (step.gate || step.approvalBy || step.critical || step.evidence || step.action || step.agentPrompt
        || step.constraints?.length || step.requiresEnv || step.requiresWorktree || step.requiresPreview
        || step.deploymentScope || step.recoveryKind || step.awaitingRelease || step.requiresReleasePlan
        || step.requiresReleaseApproval || step.requiresReleaseLive) continue
      const ins = edges.filter((edge) => edge.to === id)
      const outs = edges.filter((edge) => edge.from === id)
      if (ins.length !== 1 || outs.length !== 1) continue
      if ((ins[0]!.kind ?? 'forward') !== 'forward' || (outs[0]!.kind ?? 'forward') !== 'forward') continue
      const pred = findStep(steps, ins[0]!.from)
      const succ = findStep(steps, outs[0]!.to)
      if (!pred || !succ || !idSet.has(stepIdOf(succ))) continue
      const sameRole = (pred.assigneeRole ?? '') === (step.assigneeRole ?? '')
      if (!sameRole) continue
      errors.push(issue('redundant_step', `节点 ${stepName(step)}（${id}）仅单入单出且与前一节点同角色，不执行独立动作（冗余串行）。`, {
        stepId: id, suggestion: '合并进前一节点；autoFix 会旁路这个纯转发节点。', autoFixable: true,
      }))
    }
  }

  // 完成方式。
  if (def.completionModes !== undefined) {
    const modes = validateCompletionModes(def.completionModes)
    for (const error of modes.errors) {
      errors.push(issue('completion_mismatch', error, { suggestion: '补合法完成方式（id / name 非空且唯一）；发版 / 待发版流程至少一个 requiresVersion=true。' }))
    }
  }
  if (strict) {
    if (!def.completionModes?.length) {
      errors.push(issue('completion_missing', '模板没有声明完成方式（completionModes）。', {
        suggestion: '补「已完成」；如果流程会走待发版，请加「已上线 / 未发布」。', autoFixable: true,
      }))
    } else {
      const hasAwaiting = steps.some((step) => step.awaitingRelease || step.title === '待发版' || step.name === '待发版')
      const hasReleaseGate = steps.some((step) => step.approvalBy === 'user' && step.approvalKind === 'release')
      const needsVersion = def.kind === 'release' || hasAwaiting || hasReleaseGate
      const hasVersionMode = def.completionModes.some((mode) => mode.requiresVersion === true)
      if (needsVersion && !hasVersionMode) {
        errors.push(issue('completion_mismatch', '发版类 / 带待发版或发版审批节点的流程没有 requiresVersion=true 的完成方式。', {
          suggestion: '补「已上线」（requiresVersion:true）或「已发布」完成方式。',
        }))
      }
    }
  }

  // 既有 validateWorkflow 的结构规则（critical / independent 角色、blocked 恢复出口等）：去重后并入。
  const legacy = validateWorkflow(def)
  for (const message of legacy.errors) {
    if (errors.some((item) => item.message === message)) continue
    // 这些已在上面结构化输出：只补其它。
    if (/没有任何节点|节点 id 重复|节点 id 不能与系统态|边的起点不存在|边的终点不存在|边的 kind 只能|从入口不可达|找不到入口节点|关键节点|独立执行节点|requiredRoles|没有通往其他节点/.test(message)) continue
    errors.push(issue('invalid_workflow', message, { suggestion: '按提示修正模板定义。' }))
  }

  // 编辑差异宽限：旧错误不阻断，仅保留为 legacy warning。
  let finalErrors = errors
  let legacyWarnings: WorkflowIssue[] = []
  if (options.mode === 'edit' && options.previous) {
    const before = inspectWorkflow(options.previous, {
      roles: options.roles,
      mode: 'create',
    })
    const keyOf = (item: WorkflowIssue): string => `${item.code}|${item.stepId ?? ''}|${item.edge ? `${item.edge.from}>${item.edge.to}` : ''}`
    const oldKeys = new Set([...before.errors, ...before.warnings].map(keyOf))
    finalErrors = []
    for (const item of errors) {
      if (oldKeys.has(keyOf(item))) {
        legacyWarnings.push({ ...item, severity: 'warning' })
        continue
      }
      finalErrors.push(item)
    }
  }

  for (const item of finalErrors) {
    if (!item.suggestion) item.suggestion = '按提示修正模板定义；可先调用 alflow_validate_workflow 预览。'
  }
  return {
    ok: finalErrors.length === 0,
    errors: finalErrors,
    warnings: [...warnings, ...legacyWarnings],
    ...(entryId ? { entryId } : {}),
    fixes,
  }
}

/** 保守自动修正：删除悬空 / 自环 / 重复边、补唯一入口 isStart、补默认完成方式、旁路纯转发节点。 */
export function autoFixWorkflow(def: WorkflowDef, options: Pick<WorkflowValidationOptions, 'roles'> = {}): {
  workflow: WorkflowDef
  fixes: WorkflowFix[]
  report: WorkflowValidationReport
} {
  const next = structuredClone(def)
  const fixes: WorkflowFix[] = []
  const ids = new Set((next.steps ?? []).map(stepIdOf).filter(Boolean))
  // 边清理。
  const seen = new Set<string>()
  next.edges = (next.edges ?? []).filter((edge) => {
    if (edge.from === edge.to) {
      fixes.push({ code: 'edge_self_loop', description: `删除自环边 ${edge.from} → ${edge.to}`, edge: { from: edge.from, to: edge.to } })
      return false
    }
    if (!ids.has(edge.from) || (!ids.has(edge.to) && !isSystemState(edge.to))) {
      fixes.push({ code: 'edge_dangling', description: `删除悬空边 ${edge.from} → ${edge.to}`, edge: { from: edge.from, to: edge.to } })
      return false
    }
    const key = `${edge.from}\u0000${edge.to}\u0000${edge.kind ?? 'forward'}`
    if (seen.has(key)) {
      fixes.push({ code: 'edge_duplicate', description: `删除重复边 ${edge.from} → ${edge.to}`, edge: { from: edge.from, to: edge.to } })
      return false
    }
    seen.add(key)
    return true
  })
  // 入口补 isStart。
  const sources = next.steps.filter((step) => {
    const id = stepIdOf(step)
    return id && !next.edges.some((edge) => edge.to === id && edge.from !== id)
  })
  if (sources.length === 1 && next.steps.filter((step) => step.isStart === true).length === 0) {
    const step = sources[0]!
    step.isStart = true
    fixes.push({ code: 'entry_missing', description: `为唯一入口 ${stepIdOf(step)} 补 isStart=true`, stepId: stepIdOf(step) })
  }
  // 完成方式。
  if (!next.completionModes?.length) {
    const hasAwaiting = next.steps.some((step) => step.awaitingRelease)
    if (next.kind === 'release') {
      next.completionModes = [{ id: 'published', name: '已发布', requiresVersion: true }]
    } else if (hasAwaiting) {
      next.completionModes = [
        { id: 'released', name: '已上线', requiresVersion: true },
        { id: 'unreleased', name: '未发布' },
      ]
    } else {
      next.completionModes = [{ id: 'done', name: '已完成' }]
    }
    fixes.push({ code: 'completion_missing', description: `补默认完成方式：${next.completionModes.map((mode) => mode.name).join(' / ')}` })
  }
  // 旁路纯转发节点（只处理一开始就能确定的安全情况，重复到稳定）。
  for (let round = 0; round < 10; round++) {
    let changed = false
    for (const step of next.steps) {
      const id = stepIdOf(step)
      if (!id) continue
      if (step.isStart || step.gate || step.approvalBy || step.critical || step.evidence || step.action
        || step.agentPrompt || step.constraints?.length || step.requiresEnv || step.requiresWorktree
        || step.requiresPreview || step.deploymentScope || step.recoveryKind || step.awaitingRelease
        || step.requiresReleasePlan || step.requiresReleaseApproval || step.requiresReleaseLive) continue
      const ins = next.edges.filter((edge) => edge.to === id)
      const outs = next.edges.filter((edge) => edge.from === id)
      if (ins.length !== 1 || outs.length !== 1) continue
      if ((ins[0]!.kind ?? 'forward') !== 'forward' || (outs[0]!.kind ?? 'forward') !== 'forward') continue
      const pred = findStep(next.steps, ins[0]!.from)
      const succ = findStep(next.steps, outs[0]!.to)
      if (!pred || !succ || !ids.has(stepIdOf(succ))) continue
      if ((pred.assigneeRole ?? '') !== (step.assigneeRole ?? '')) continue
      next.steps = next.steps.filter((item) => stepIdOf(item) !== id)
      next.edges = next.edges.filter((edge) => edge.from !== id && edge.to !== id)
      next.edges.push({ from: pred ? stepIdOf(pred) : ins[0]!.from, to: stepIdOf(succ), ...(outs[0]!.rules ? { rules: outs[0]!.rules } : {}) })
      fixes.push({ code: 'redundant_step', description: `旁路纯转发节点 ${id}（${ins[0]!.from} → ${stepIdOf(succ)}）`, stepId: id })
      changed = true
      break
    }
    if (!changed) break
  }
  const report = inspectWorkflow(next, { ...options, mode: 'create', fixes })
  return { workflow: next, fixes, report }
}

/** 建模板 skill 预览用：返回可直接阅读的结果（不改库）。 */
export function validateWorkflowForBuilder(def: WorkflowDef, options: Pick<WorkflowValidationOptions, 'roles'> = {}): WorkflowValidationReport {
  return inspectWorkflow(def, { ...options, mode: 'create' })
}

export { isReleaseDeployNode, outgoingEdges }
