// 面板和左侧栏入口共用的东西：平台 workbench service 的类型 +「新会话 = 新任务」流程。
import { command, fetchState, type Project } from './api'
import type { ModelPick } from './model-picker'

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

/** 由 host 注册的 DSH runtime skill；客户端只投递原生的 skill 调用动作。 */
export const MAIN_INTAKE_SKILL = 'alflow-role-main'

/** #114：面板显示的会话短 id（去掉 DSH 的 `session-` 前缀再取 8 位）。 */
export function shortSessionIdForUi(sessionId: string | undefined): string {
  return sessionId ? sessionId.replace(/^session-/, '').slice(0, 8) : '无'
}

/**
 * #114：用户显式把「当前会话」设为项目 main。只由菜单 / 弹层里的显式动作调用，
 * 面板切换会话不再自动调用（main 只能由「新会话」流程或用户显式操作登记）。
 */
export async function claimMainForSession(
  project: Pick<Project, 'id'>,
  sessionId: string,
  options: { force?: boolean } = {},
): Promise<{ ok: boolean; error?: { code?: string; message?: string } }> {
  if (!sessionId) return { ok: false, error: { code: 'no_session', message: '当前没有打开的会话。' } }
  const r = await command<{ ok: boolean; lease?: unknown }>({
    op: 'session.claimMain',
    input: { projectId: project.id, sessionId, ...(options.force ? { force: true } : {}) },
  }).catch((error) => ({
    ok: false as const,
    error: { message: error instanceof Error ? error.message : String(error) },
  }))
  if (!r.ok) return { ok: false, ...(r.error ? { error: r.error } : {}) }
  if (r.result && r.result.ok === false) {
    return { ok: false, error: { code: 'claim_failed', message: '登记 main 失败：会话已结束或 main 租约被占用。' } }
  }
  return { ok: true }
}

/**
 * #114：面板打开 / 切换会话时的「同一对话 id 对齐」。宿主只在当前会话与现有 main 是同一段对话
 * （恢复 / rewind 后的新旧 id）时更新 main；切到别的会话是 no-op，绝不改 main。
 */
export async function reconcileMainIdentity(projectId: string, sessionId: string): Promise<boolean> {
  const r = await command<{ ok: boolean; changed?: boolean }>({
    op: 'session.reconcileMain',
    input: { projectId, sessionId },
  }).catch(() => undefined)
  return !!r?.ok && r.result?.changed === true
}

export function newTaskSeedText(projectName: string): string {
  return `/${MAIN_INTAKE_SKILL}\n\n开始一个新的 AlFlow 会话：项目「${projectName}」。`
}

/**
 * 新会话 = 新任务：在 workspaceId 里建一个绑定本工作台的会话（平台会切过去并收起面板），
 * 把它登记成这个工作区对应项目的 main，再直接向会话投递一句任务说明。一个会话只处理一个任务。
 * project 传面板已经查到的项目；不传就建完会话再查一次（左侧栏入口用）。
 */
export interface StartTaskSessionResult {
  sessionId: string
  claimResult?: { ok: boolean; error?: string }
  modelResult?: { ok: boolean; error?: string }
  titleResult?: { ok: boolean; title?: string; error?: string }
  seedResult?: { ok: boolean; error?: string }
}

export async function startTaskSession(
  service: WorkbenchService,
  workspaceId: string,
  project?: Project,
  model?: ModelPick | null,
  title?: string,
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
  const target =
    project ?? (await fetchState()).state?.projects.find((p) => !p.archived && p.workspaceId === workspaceId)
  if (target) {
    // 「新会话 = 新任务」是用户显式动作：由它登记新会话为 main。已有 main 租约时这是显式接管，
    // 需要 force 才能越过现有 main 租约（与旧版没有任何租约闸门时的行为一致）；失败要如实告知。
    const claimed = await claimMainForSession(target, sessionId, { force: true })
    const claimResult = claimed.ok ? { ok: true } : { ok: false, error: claimed.error?.message ?? '登记 main 失败' }
    const seeded = await command<{ ok: boolean }>({
      op: 'platform.promptSession',
      input: { sessionId, text: newTaskSeedText(target.name) },
    }).catch((error) => ({
      ok: false as const,
      error: { message: error instanceof Error ? error.message : String(error) },
    }))
    if (!seeded.ok || !seeded.result?.ok) {
      return {
        sessionId,
        claimResult,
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
      claimResult,
      ...(titleResult ? { titleResult } : {}),
      ...(modelResult ? { modelResult } : {}),
      seedResult: { ok: true },
    }
  }
  return { sessionId, ...(titleResult ? { titleResult } : {}), ...(modelResult ? { modelResult } : {}) }
}
