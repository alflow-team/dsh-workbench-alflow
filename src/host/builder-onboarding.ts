// #161 建模板 skill（alflow-workflow-builder）首会话 / 零可用流程自动加载判定（纯函数，不碰 store / 宿主）。
//
// 语义（PRD §4.3 / AC-161-22）：
// - 首会话（建项目会话；面板创建项目时的第一个关联会话）一次性拿到完整 builder 引导，
//   并把 deliveredAt 持久化到项目，重启 / 再开会话不重复；
// - 首会话之外：只要项目 workflowReady=false，任何关联会话（含 dutybot）都自动加载 builder，
//   但不改动首会话标记；项目流程就绪后不再自动注入；
// - 自动加载覆盖「建项目会话 / 项目关联会话 / registry 同工作区会话」三条入口，全部不靠 slash。
// 判定抽成纯函数以便在有真实宿主链路测试之外，直接锁定边界语义。

import type { Project, Ticket, WorkflowDef } from '../domain/types'
import { projectHasAvailableWorkflow, projectScope, workflowInScope } from '../domain/workspace-scope'

export type BuilderInjectionVia = 'forced' | 'associated' | 'workspace'

export interface BuilderInjectionInput {
  sessionId: string
  /** state.projects */
  projects: readonly Project[]
  /** state.tickets（用于判定会话与项目的归属关联） */
  tickets: readonly Pick<Ticket, 'projectId' | 'archived' | 'sessionId' | 'creatorSessionId' | 'sessionAliases'>[]
  /** state.workflows */
  workflows: readonly WorkflowDef[]
  /** 会话在 DSH workspace registry 里的工作区 id（缺失则只看项目关联） */
  workspaceId?: string
  /** 工具层显式传入的项目 id（建项目 / 建票返回引导后调用 injectBuilder） */
  forcedProjectId?: string
}

export interface BuilderInjectionPlan {
  /** 是否需要给当前会话注入 builder 引导（首会话一次性引导，或零可用流程期间的自动加载）。 */
  inject: boolean
  /** 本次应写入「首会话完整引导已送达」持久化标记的项目 id（仅首会话首次；只记当前会话）。 */
  markProjectIds: string[]
}

export function resolveBuilderInjectionPlan(input: BuilderInjectionInput): BuilderInjectionPlan {
  const sessionId = input.sessionId
  const projects = input.projects.filter((p) => !p.archived)
  const workflows = [...input.workflows]
  const ready = (project: Project): boolean => (
    projectHasAvailableWorkflow(
      project,
      workflows.filter((w) => workflowInScope(w, projectScope(project))),
      projectScope(project),
    )
  )

  // 与项目关联的会话：建项目会话 / 名下未归档票的 owner（含 sessionAliases）。
  const associated = new Set<string>()
  for (const project of projects) {
    if (project.creatorSessionId?.trim() === sessionId) associated.add(project.id)
  }
  for (const ticket of input.tickets) {
    if (ticket.archived) continue
    if (
      ticket.sessionId === sessionId
      || ticket.creatorSessionId === sessionId
      || (ticket.sessionAliases ?? []).includes(sessionId)
    ) {
      associated.add(ticket.projectId)
    }
  }

  const workspaceId = input.workspaceId?.trim() || undefined
  const wsProjects = workspaceId ? projects.filter((p) => projectScope(p) === workspaceId) : []
  let inject = false
  const mark = new Set<string>()

  const consider = (project: Project, via: BuilderInjectionVia): void => {
    const delivered = !!project.builderOnboarding?.deliveredAt
    const creator = project.creatorSessionId?.trim()
    if (creator) {
      if (creator === sessionId) {
        // 建项目会话 = 首会话：完整引导只送达一次；已送达后重启 / 再开会话不再重复（即使项目仍无可用流程）。
        if (!delivered) {
          inject = true
          mark.add(project.id)
        }
        return
      }
      // 首会话之外：只在项目无可用流程期间自动加载，不改首会话标记。
      if (!ready(project)) inject = true
      return
    }
    // 面板创建的项目（无 creatorSessionId）：第一个关联会话作为首会话，一次性完整引导并记录。
    if (delivered && project.builderOnboarding?.sessionId === sessionId) return
    if (!delivered) {
      // 仅 registry 同工作区的弱关联，不为「已就绪」项目做一次性引导（避免把无关会话误记为首会话）。
      if (via === 'workspace' && ready(project)) return
      inject = true
      mark.add(project.id)
      return
    }
    // 其它会话：首会话之外，零可用流程期间自动加载。
    if (!ready(project)) inject = true
  }

  const forcedId = input.forcedProjectId?.trim() || undefined
  const forced = forcedId ? projects.find((p) => p.id === forcedId) : undefined
  if (forced) consider(forced, 'forced')
  for (const project of projects) {
    if (project.id === forcedId) continue
    if (associated.has(project.id)) consider(project, 'associated')
  }
  for (const project of wsProjects) {
    if (project.id === forcedId || associated.has(project.id)) continue
    consider(project, 'workspace')
  }

  // 工作区里还没有任何项目、也没有任何模板：按零可用流程自动加载（没有可持久化的项目级标记）。
  if (workspaceId && wsProjects.length === 0 && !workflows.some((w) => workflowInScope(w, workspaceId))) inject = true

  return { inject, markProjectIds: [...mark] }
}
