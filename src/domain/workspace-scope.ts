// #161 流程模板按工作区隔离：作用域口径（纯函数，不碰 store）。
//
// 作用域 = 真实工作区 workspaceId；项目没有 workspaceId 时使用「仅本项目」兜底作用域
// `project:<projectId>`（main 对 PRD D2 的裁决：不共用 alflow-legacy 共享池）。
// 模板的 templateId 仍全局唯一（兼容同步实体键 workflow:templateId），归属由 workspaceId 表达。

import { createHash } from 'node:crypto'
import type { Project, Store, WorkflowDef } from './types'

/** 兜底作用域前缀（project:<projectId>）。保留 alflow-legacy 仅用于读取旧数据 / 兼容历史。 */
export const PROJECT_SCOPE_PREFIX = 'project:'
export const WORKSPACE_LEGACY = 'alflow-legacy'
export const MAX_SCOPED_TEMPLATE_ID = 120

export type ProjectScopeSource = Pick<Project, 'id' | 'workspaceId'>

/** 项目归属的唯一模板作用域。无 workspaceId 的项目按项目独立兜底。 */
export function projectScope(project: ProjectScopeSource | undefined | null): string {
  if (!project) return WORKSPACE_LEGACY
  const workspaceId = typeof project.workspaceId === 'string' ? project.workspaceId.trim() : ''
  return workspaceId || `${PROJECT_SCOPE_PREFIX}${project.id}`
}

/**
 * 这个模板是否属于（或可用于）该作用域。
 *
 * #161 隔离口径：有归属的模板只对 owner === scope 可见可写；**真实工作区（ws-*）永远看不到无归属模板**。
 * 无归属（workspaceId 缺失）只保留「迁移期读兼容」：仅旧项目兜底作用域 `project:<id>`（项目本身没有 workspaceId）
 * 可读，直到启动迁移把它们复制进各项目作用域；新写入路径（工具 / 面板 / 同步入站）一律不产生无归属模板，
 * 跨工作区（ws-*）读写拒绝且零写入。迁移完成后运行库里无归属模板数应为 0。
 */
export function workflowInScope(workflow: Pick<WorkflowDef, 'workspaceId'>, scope: string | undefined): boolean {
  const owner = typeof workflow.workspaceId === 'string' ? workflow.workspaceId.trim() : ''
  if (!scope) return false
  if (!owner) return scope.startsWith(PROJECT_SCOPE_PREFIX)
  return owner === scope
}

/** 只按真实归属过滤（没有 workspaceId 的旧模板不返回），用于新语义的列表 / 面板。 */
export function workflowOwnedByScope(workflow: Pick<WorkflowDef, 'workspaceId'>, scope: string | undefined): boolean {
  if (!scope) return false
  return workflow.workspaceId === scope
}

/** 稳定新 ID：同一 (原 ID, 作用域) 重复运行得到同一结果；长度 ≤ 120，无控制字符。 */
export function scopedTemplateId(originalId: string, scope: string, salt = 0): string {
  const digest = createHash('sha256').update(`${originalId}\u0000${scope}\u0000${salt}`).digest('hex')
  const suffix = `-${digest.slice(0, 8)}`
  const keep = Math.max(1, MAX_SCOPED_TEMPLATE_ID - suffix.length)
  return `${originalId.slice(0, keep)}${suffix}`
}

export interface WorkflowMigrationCopy {
  fromTemplateId: string
  toTemplateId: string
  scope: string
  name: string
}

export interface WorkflowWorkspaceMigrationReport {
  version: number
  migratedAt: number
  changed: boolean
  copies: WorkflowMigrationCopy[]
  droppedUnreferenced: string[]
  rewrittenProjects: Array<{ projectId: string; scope: string; defaultWorkflowId?: string; workflowIds?: string[] }>
  rewrittenTickets: Array<{ ticketId: string; scope: string; from: string; to: string }>
  missingReferences: Array<{ scope: string; templateId: string; projectIds?: string[]; ticketIds?: string[] }>
}

/** 写进 settings 的版本化幂等标记。 */
export const WORKFLOW_WORKSPACE_MIGRATION_VERSION = 1

/**
 * 存量模板按作用域复制：只处理没有归属的全局模板；已归属模板保持不动。
 * 每个被引用的作用域拿到一份（builtin 清除、revision / kind / completionModes / 图原样保留），
 * 原 ID 留给确定性选出的一个作用域，其它作用域使用稳定新 ID。
 * 所有项目 / 票引用按作用域改写；未引用模板只留在备份与报告。
 */
export function migrateWorkflowWorkspaces(state: Store, now: number): WorkflowWorkspaceMigrationReport {
  const report: WorkflowWorkspaceMigrationReport = {
    version: WORKFLOW_WORKSPACE_MIGRATION_VERSION,
    migratedAt: now,
    changed: false,
    copies: [],
    droppedUnreferenced: [],
    rewrittenProjects: [],
    rewrittenTickets: [],
    missingReferences: [],
  }
  if ((state.settings?.workflowWorkspaceMigrationVersion ?? 0) >= WORKFLOW_WORKSPACE_MIGRATION_VERSION) return report

  const projectsById = new Map(state.projects.map((p) => [p.id, p]))
  const scopeOfProject = (projectId: string): string => projectScope(projectsById.get(projectId))

  // 每个模板被哪些作用域引用（项目 default / workflowIds / automations + 所有票 workflowId）。
  const refs = new Map<string, Map<string, { projects: Set<string>; tickets: Set<string> }>>()
  const addRef = (templateId: string, scope: string, kind: 'project' | 'ticket', id: string): void => {
    if (!templateId) return
    let byScope = refs.get(templateId)
    if (!byScope) {
      byScope = new Map()
      refs.set(templateId, byScope)
    }
    let item = byScope.get(scope)
    if (!item) {
      item = { projects: new Set(), tickets: new Set() }
      byScope.set(scope, item)
    }
    if (kind === 'project') item.projects.add(id)
    else item.tickets.add(id)
  }
  for (const project of state.projects) {
    const scope = projectScope(project)
    if (project.defaultWorkflowId) addRef(project.defaultWorkflowId, scope, 'project', project.id)
    for (const id of project.workflowIds ?? []) addRef(id, scope, 'project', project.id)
    for (const automation of project.automations ?? []) {
      if (automation.workflowId) addRef(automation.workflowId, scope, 'project', project.id)
    }
  }
  for (const ticket of state.tickets) {
    if (ticket.workflowId) addRef(ticket.workflowId, scopeOfProject(ticket.projectId), 'ticket', ticket.id)
  }

  const existingIds = new Set(state.workflows.map((w) => w.templateId))
  const nextWorkflows: WorkflowDef[] = []
  /** old templateId -> scope -> new templateId */
  const mapping = new Map<string, Map<string, string>>()

  for (const workflow of state.workflows) {
    const oldId = workflow.templateId
    const explicitScope = typeof workflow.workspaceId === 'string' && workflow.workspaceId.trim()
      ? workflow.workspaceId.trim()
      : undefined
    const byScope = refs.get(oldId) ?? new Map()
    const referencedScopes = [...byScope.keys()].sort()
    const dropBuiltin = <T extends WorkflowDef>(def: T): T => {
      const { builtin: _builtin, ...rest } = def
      return rest as T
    }
    if (explicitScope) {
      // 已归属：保留原件；若被其它作用域引用，为那些作用域复制。
      nextWorkflows.push({ ...workflow, workspaceId: explicitScope } as WorkflowDef)
      mapping.set(oldId, new Map([[explicitScope, oldId]]))
      for (const scope of referencedScopes) {
        if (scope === explicitScope) continue
        const id = allocateScopedId(oldId, scope, existingIds)
        existingIds.add(id)
        nextWorkflows.push({ ...dropBuiltin(workflow), templateId: id, workspaceId: scope } as WorkflowDef)
        mapping.get(oldId)!.set(scope, id)
        report.copies.push({ fromTemplateId: oldId, toTemplateId: id, scope, name: workflow.name })
      }
      continue
    }
    if (referencedScopes.length === 0) {
      // 未被任何项目 / 票引用的全局模板：只留备份与报告。
      report.droppedUnreferenced.push(oldId)
      continue
    }
    // 确定性选择保留原 ID 的作用域：引用数最多者，平局按作用域键排序。
    const primary = [...referencedScopes].sort((a, b) => {
      const ra = byScope.get(a)!
      const rb = byScope.get(b)!
      const ca = ra.projects.size + ra.tickets.size
      const cb = rb.projects.size + rb.tickets.size
      if (cb !== ca) return cb - ca
      return a < b ? -1 : a > b ? 1 : 0
    })[0]!
    const map = new Map<string, string>()
    map.set(primary, oldId)
    mapping.set(oldId, map)
    nextWorkflows.push({ ...dropBuiltin(workflow), workspaceId: primary } as WorkflowDef)
    report.copies.push({ fromTemplateId: oldId, toTemplateId: oldId, scope: primary, name: workflow.name })
    for (const scope of referencedScopes) {
      if (scope === primary) continue
      const id = allocateScopedId(oldId, scope, existingIds)
      existingIds.add(id)
      nextWorkflows.push({ ...dropBuiltin(workflow), templateId: id, workspaceId: scope } as WorkflowDef)
      map.set(scope, id)
      report.copies.push({ fromTemplateId: oldId, toTemplateId: id, scope, name: workflow.name })
    }
  }

  // 改写项目引用。
  for (const project of state.projects) {
    const scope = projectScope(project)
    const rewrite = (id: string | undefined): string | undefined => {
      if (!id) return id
      return mapping.get(id)?.get(scope) ?? id
    }
    const nextDefault = rewrite(project.defaultWorkflowId)
    const nextIds = (project.workflowIds ?? []).map((id) => rewrite(id)!).filter(Boolean)
    const nextAutomations = (project.automations ?? []).map((a) => (
      a.workflowId ? { ...a, workflowId: rewrite(a.workflowId)! } : a
    ))
    let changed = nextDefault !== project.defaultWorkflowId
      || nextIds.join('\u0000') !== (project.workflowIds ?? []).join('\u0000')
      || JSON.stringify(nextAutomations) !== JSON.stringify(project.automations ?? [])
    if (changed) {
      if (nextDefault) project.defaultWorkflowId = nextDefault
      if (nextIds.length) project.workflowIds = nextIds
      else delete project.workflowIds
      if (nextAutomations.length) project.automations = nextAutomations
      else delete project.automations
      report.rewrittenProjects.push({
        projectId: project.id,
        scope,
        ...(project.defaultWorkflowId ? { defaultWorkflowId: project.defaultWorkflowId } : {}),
        ...(project.workflowIds ? { workflowIds: project.workflowIds } : {}),
      })
      report.changed = true
    }
  }

  // 改写票引用（快照 / 历史 / 轮次 / 发版字段一律不动）。
  for (const ticket of state.tickets) {
    if (!ticket.workflowId) continue
    const scope = scopeOfProject(ticket.projectId)
    const next = mapping.get(ticket.workflowId)?.get(scope)
    if (next && next !== ticket.workflowId) {
      report.rewrittenTickets.push({ ticketId: ticket.id, scope, from: ticket.workflowId, to: next })
      ticket.workflowId = next
      report.changed = true
    }
  }

  // 报告缺失引用：项目 / 票引用了运行库里不存在的模板（迁移前就有的坏数据 / 全局库没有）。
  const knownIds = new Set(nextWorkflows.map((w) => w.templateId))
  for (const project of state.projects) {
    const scope = projectScope(project)
    const all = [project.defaultWorkflowId, ...(project.workflowIds ?? []), ...(project.automations ?? []).map((a) => a.workflowId)]
      .filter((id): id is string => !!id)
    for (const id of all) {
      if (knownIds.has(id)) continue
      let entry = report.missingReferences.find((item) => item.templateId === id && item.scope === scope)
      if (!entry) {
        entry = { scope, templateId: id, projectIds: [], ticketIds: [] }
        report.missingReferences.push(entry)
      }
      entry.projectIds!.push(project.id)
    }
  }
  for (const ticket of state.tickets) {
    if (!ticket.workflowId || knownIds.has(ticket.workflowId)) continue
    const scope = scopeOfProject(ticket.projectId)
    let entry = report.missingReferences.find((item) => item.templateId === ticket.workflowId && item.scope === scope)
    if (!entry) {
      entry = { scope, templateId: ticket.workflowId, projectIds: [], ticketIds: [] }
      report.missingReferences.push(entry)
    }
    entry.ticketIds!.push(ticket.id)
  }

  state.workflows = nextWorkflows
  state.settings = {
    ...state.settings,
    workflowWorkspaceMigrationVersion: WORKFLOW_WORKSPACE_MIGRATION_VERSION,
    workflowWorkspaceMigrationReport: report,
  }
  report.changed = true
  return report
}

function allocateScopedId(originalId: string, scope: string, existingIds: Set<string>): string {
  for (let salt = 0; salt < 1000; salt++) {
    const id = scopedTemplateId(originalId, scope, salt)
    if (!existingIds.has(id)) return id
  }
  // 极端兜底：追加时间无关的更长摘要，仍保证 ≤ 120。
  return scopedTemplateId(originalId, scope, 9999).slice(0, MAX_SCOPED_TEMPLATE_ID)
}

/** 项目是否至少有一份「已登记且本作用域存在」的可用流程。 */
export function projectHasAvailableWorkflow(
  project: Pick<Project, 'defaultWorkflowId' | 'workflowIds' | 'automations'>,
  workflows: readonly WorkflowDef[],
  scope?: string,
): boolean {
  const known = (id: string | undefined): boolean => !!id && workflows.some(
    (w) => w.templateId === id && (scope === undefined || workflowInScope(w, scope)),
  )
  if (known(project.defaultWorkflowId)) return true
  if ((project.workflowIds ?? []).some((id) => known(id))) return true
  return (project.automations ?? []).some((a) => known(a.workflowId))
}
