// 面板和左侧栏入口共用的东西：平台 workbench service 的类型 +「新会话 = 新任务」流程。
import { command, type Project } from './api'
import type { ModelPick } from './model-picker'

// 种子文本 / skill 名的唯一定义在宿主共用模块；这里保留 re-export 供旧调用方兼容。
export { MAIN_INTAKE_SKILL, newTaskSeedText } from '../src/host/intake-seed'

export interface WorkspaceInfo {
  workspaceId: string
  title: string
  path?: string
}

/**
 * 平台 workbench service 里本插件用到的部分。workspaceFor / newSession / defaultWorkspace / newWorkspaceSession
 * 是本机 Desktop 0.14.1 实测的接口（见 README 已知限制）。
 */
export interface WorkbenchService {
  currentSession(): string | undefined
  showSession(sessionId: string): void
  /** DSH 的归档会话 id（ClientWorkspaceModel.archivedSessionIds）；旧壳没有 → 不做归档预检。 */
  archivedSessionIds?(): string[]
  /** 判断某个会话是否绑定在当前工作台上（DSH 宿主 dsh-desktop-workbenches 提供）。 */
  ownsSession?(sessionId: string): boolean
  workspaceFor?(sessionId: string): WorkspaceInfo | undefined
  defaultWorkspace?(): WorkspaceInfo | undefined
  /** 在工作区里新建一个会话（绑定当前工作台），切过去并收起本面板；返回 sessionId。 */
  newSession?(workspaceId?: string): Promise<string>
  /** 选一个文件夹注册成新工作区，并在里面新建一个绑定当前工作台的会话、切过去；用户取消选目录时返回 undefined。 */
  newWorkspaceSession?(): Promise<string | undefined>
  /** 平台用它记 pending / 展示错误；返回值是 undefined，结果要从传入的 promise 自己 await。 */
  run?(promise: Promise<unknown>): void
  /** 下面三个只给左侧栏入口判断「当前激活的是不是本工作台」用。 */
  catalog?: unknown
  subscribe?(listener: () => void): () => void
  getSnapshot?(): unknown
}

/** #161 建模板 skill（只对 AlFlow 会话可见；首会话 / 零可用流程的会话由宿主自动加载）。 */
export const WORKFLOW_BUILDER_SKILL = 'alflow-workflow-builder'

/** #114：面板显示的会话短 id（去掉 DSH 的 `session-` 前缀再取 8 位）。 */
export function shortSessionIdForUi(sessionId: string | undefined): string {
  return sessionId ? sessionId.replace(/^session-/, '').slice(0, 8) : '无'
}

/** #161 面板 AI 入口（新建任务 / 流程空态 / 项目待选 / 运行中调整）的初始说明。 */
export type WorkflowAiMode = 'design' | 'choose' | 'adjust' | 'create'

export interface WorkflowAiPromptContext {
  mode: WorkflowAiMode
  /** 项目缺省时按当前工作区发起（例如工作区还没有 AlFlow 项目）。 */
  project?: Pick<Project, 'id' | 'name'> & { workspaceId?: string }
  workspaceTitle?: string
  /** 项目待选：本工作区已有几套模板。 */
  candidateCount?: number
  /** 运行中调整：当前显示的模板与 revision。 */
  templateName?: string
  templateId?: string
  revision?: number
  /** 建票：用户这次输入的任务文本与角色。 */
  taskTitle?: string
  assigneeRole?: string
  /** 宿主 nextAction.instruction（有就用，保证会话 / 面板同一口径）。 */
  instruction?: string
}

/**
 * #161：把入口意图翻译成给 AI 会话的初始说明。设计 36 §4.4 / PRD F6：
 * 直接让会话设计或调整本工作区模板、配环境、诊断，不把「建流程 / 确认」推回给用户。
 */
export function workflowAiSeedText(ctx: WorkflowAiPromptContext): string {
  const name = ctx.project?.name ?? ctx.workspaceTitle ?? '当前工作区'
  const projectLine = ctx.project ? `项目「${name}」（projectId: ${ctx.project.id}）` : `工作区「${name}」`
  const noConfirm = '不要让我去手动建流程或做二次确认；本工作区的模板与环境写入请直接执行并留痕。'
  if (ctx.mode === 'adjust') {
    const template = ctx.templateName || ctx.templateId || '当前流程'
    const rev = ctx.revision !== undefined ? `，rev ${ctx.revision}` : ''
    return [
      `使用 ${WORKFLOW_BUILDER_SKILL}：${projectLine}的流程「${template}」${ctx.templateId ? `（${ctx.templateId}）` : ''}${rev}需要在运行中调整。`,
      '请先读取当前模板，再按我接下来的描述直接编辑本工作区模板并保存；改动会即时同步给进行中的任务。',
      '若涉及用户验收、发版审批等受保护节点，请说明原因并只调整其他部分；历史记录仍需可查。',
      noConfirm,
    ].join('\n')
  }
  if (ctx.mode === 'choose') {
    const count = ctx.candidateCount !== undefined ? `本工作区已有 ${ctx.candidateCount} 套模板可用。` : '本工作区已有可用模板。'
    return [
      `使用 ${WORKFLOW_BUILDER_SKILL}：${projectLine}还没选好流程，${count}`,
      '请先查看本工作区的模板，从中选一套最适合我接下来任务的登记为默认；都不合适时再按我的任务设计一套并登记为默认。同时把环境配好、做一次诊断。',
      noConfirm,
    ].join('\n')
  }
  if (ctx.mode === 'create') {
    const task = ctx.taskTitle?.trim() || '（按我接下来描述的任务）'
    const role = ctx.assigneeRole?.trim()
    const lead = ctx.instruction?.trim()
      ? ctx.instruction.trim()
      : [
          `使用 ${WORKFLOW_BUILDER_SKILL}：${projectLine}还没有可用的流程模板。`,
          '请先查看本工作区已有模板：有合适的就登记为默认；没有就按下面这个任务设计一套合规流程（节点、角色、gate、完成方式齐全），先校验再导入并设为默认。',
          '然后用相同的入参调用 alflow_create_ticket 创建任务，成功后正常派发。',
        ].join('\n')
    return [
      lead,
      '',
      projectLine,
      `任务标题：${task}`,
      ...(role ? [`角色：${role}`] : []),
      noConfirm,
    ].join('\n')
  }
  // design：流程页空态 / 工作区还没有可用模板
  const missingProject = ctx.project
    ? ''
    : '如果这个工作区里还没有 AlFlow 项目，请按我的任务用 alflow_create_project 创建项目并绑定当前工作区，再继续。'
  return [
    `使用 ${WORKFLOW_BUILDER_SKILL}：${projectLine}还没有可用的流程模板。`,
    '请先看本工作区已有模板：有合适的就登记为默认；没有就按我的任务设计一套合规流程（节点、角色、gate、完成方式齐全），先校验再导入并设为默认；同时把环境配好、做一次诊断。',
    ...(missingProject ? [missingProject] : []),
    noConfirm,
  ].join('\n')
}

/** 面板 AI 入口需要的会话初始说明：基于 project 推导（没有项目也能按工作区发起）。 */
export function workflowAiSeedTextForProject(
  mode: WorkflowAiMode,
  project: Project | undefined,
  extra: Omit<WorkflowAiPromptContext, 'mode' | 'project'> = {},
): string {
  return workflowAiSeedText({ ...extra, mode, project: project ?? undefined })
}

/**
 * 新会话 = 新任务：在 workspaceId 里建一个绑定本工作台的会话（平台会切过去并收起面板），
 * 一个会话可以拥有多张票（建票即绑定，#142 不再登记项目 main）。
 * #162：/alflow-role-main 种子由宿主在 session/created 时统一投递（原生侧栏与工作台两条入口各恰好一次），
 * 客户端不再投递种子、不再为种子查询项目。
 */
export interface StartTaskSessionResult {
  sessionId: string
  modelResult?: { ok: boolean; error?: string }
  titleResult?: { ok: boolean; title?: string; error?: string }
  /** #161：仅在显式传入自定义 seedText（AI 设计 / 调整流程入口）时返回投递结果。 */
  seedResult?: { ok: boolean; error?: string }
}

export interface StartTaskSessionOptions {
  /** 自定义初始说明（#161 AI 设计 / 调整流程）；不传时由宿主在 session/created 投递默认的 main intake 种子。 */
  seedText?: string
}

export async function startTaskSession(
  service: WorkbenchService,
  workspaceId: string,
  model?: ModelPick | null,
  title?: string,
  options: StartTaskSessionOptions = {},
): Promise<StartTaskSessionResult> {
  if (!service.newSession) throw new Error('当前 Desktop 不支持从工作台新建会话。')
  const pending = service.newSession(workspaceId)
  service.run?.(pending)
  const sessionId = await pending
  if (!sessionId) throw new Error('平台没有返回新会话，请重试。')
  const cleanTitle = String(title ?? '').trim().slice(0, 120)
  let titleResult: StartTaskSessionResult['titleResult']
  if (cleanTitle) {
    const r = await command<{ ok: boolean; title?: string }>({
      op: 'platform.renameSession',
      input: { sessionId, title: cleanTitle },
    }).catch((error) => ({ ok: false as const, error: { message: error instanceof Error ? error.message : String(error) } }))
    titleResult = r.ok
      ? { ok: true, title: r.result?.title ?? cleanTitle }
      : { ok: false, title: cleanTitle, error: r.error?.message ?? '标题设置失败' }
  }
  let modelResult: StartTaskSessionResult['modelResult']
  if (model) {
    const r = await command<{ ok: boolean; fallback?: string; error?: string }>({
      op: 'platform.applyModel',
      input: { sessionId, model },
    }).catch(() => undefined)
    if (!r?.ok) modelResult = { ok: false, error: r?.error?.message ?? '模型应用失败' }
    else if (r.result && !r.result.ok) modelResult = { ok: false, error: r.result.error ?? r.result.fallback ?? '模型应用失败' }
  }
  // #162：默认 /alflow-role-main 种子由宿主在 session/created 时统一投递（每会话恰好一次），客户端不再投递。
  // #161：面板 AI 入口（设计 / 选择 / 调整 / 现场建流程）仍需把自定义 builder 说明发给这个新会话——只在显式 seedText 时发送。
  const seedText = options.seedText?.trim()
  if (seedText) {
    const seeded = await command<{ ok: boolean }>({
      op: 'platform.promptSession',
      input: { sessionId, text: seedText },
    }).catch((error) => ({
      ok: false as const,
      error: { message: error instanceof Error ? error.message : String(error) },
    }))
    if (!seeded.ok || !seeded.result?.ok) {
      return {
        sessionId,
        ...(titleResult ? { titleResult } : {}),
        ...(modelResult ? { modelResult } : {}),
        seedResult: {
          ok: false,
          error: seeded.error?.message ?? '会话已创建，但没有成功发送初始任务说明',
        },
      }
    }
    return {
      sessionId,
      ...(titleResult ? { titleResult } : {}),
      ...(modelResult ? { modelResult } : {}),
      seedResult: { ok: true },
    }
  }
  return { sessionId, ...(titleResult ? { titleResult } : {}), ...(modelResult ? { modelResult } : {}) }
}
