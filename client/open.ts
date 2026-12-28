// 详情里的链接 / 文件打开：http(s) 走 Desktop 右侧内置浏览器，mailto 走系统应用；
// 本地文档先经宿主解析落到本机（任务 worktree → 已合并主仓 → 本机缓存 → 裸文件名），
// 再按扩展名 / 大小 / 宿主能力路由到 DSH document preview（session 作用域地址）或系统默认应用。
// 每种失败都返回可读文案，不静默。
import { command } from './api'
import {
  INVALID_HREF_FAILURE,
  previewPathFor,
  routeForDoc,
  sessionFileAddress,
  type DocKind,
  type DocOpenFailure,
} from './file-route'

let urlOpener: ((url: string) => void) | undefined
let resourceOpener: ((address: string) => void) | undefined
let docTarget: DocTarget | undefined
let docNoticeSink: ((notice: DocNotice) => void) | undefined

/** 当前详情页绑定的 DSH 会话 / 工作区：本地文档用它拼 document preview 的资源地址。 */
export interface DocTarget {
  sessionId?: string
  workspacePath?: string
}

/** 给没有卡片载体的入口（RichText 正文链接）用的反馈：详情底部 snackbar。 */
export interface DocNotice {
  text: string
  tone: 'error' | 'info'
  retryable: boolean
  retry: () => void
}

export type OpenDocRoute = 'browser' | 'preview' | 'external' | 'system'

export type OpenDocOutcome =
  | { ok: true; route: OpenDocRoute; notice?: string; retryable?: boolean }
  | { ok: false; failure: DocOpenFailure }

/** 命令适配器：默认是 client/api 的 command，单测注入假实现（R7-6）。 */
export type CommandRunner = (payload: unknown) => Promise<{ ok: boolean; result?: unknown; error?: { code?: string; message: string } }>

/**
 * Electron 新版本里 File.path 已被移除，必须走 Desktop 预加载暴露的
 * `__DSH_HOST_PATHS__.pathFor`（内部是 webUtils.getPathForFile）。
 * 拿不到时返回空串，调用方决定提示还是降级。
 */
export function localPathForFile(file: File, host?: { pathFor?: (file: File) => string }): string {
  const source =
    host ??
    (typeof window === 'undefined'
      ? undefined
      : (window as unknown as { __DSH_HOST_PATHS__?: { pathFor?: (file: File) => string } }).__DSH_HOST_PATHS__)
  try {
    return source?.pathFor?.(file) ?? ''
  } catch {
    return ''
  }
}

/** client 入口注入：用 Desktop 的 sidebar browser 打开 http(s)。 */
export function setUrlOpener(opener: ((url: string) => void) | undefined): void {
  urlOpener = opener
}

/** client 入口注入：用 Desktop 右侧的 document preview 打开本地文档。抛错由 openDocHref 兜底到系统应用。 */
export function setResourceOpener(opener: ((address: string) => void) | undefined): void {
  resourceOpener = opener
}

/** 详情页进入 / 离开时设置当前文档目标（RichText 里的链接共用）。 */
export function setDocTarget(target: DocTarget | undefined): void {
  docTarget = target
}

/** 详情页注入 snackbar：RichText 链接打开失败 / 信息级提示的唯一出口。 */
export function setDocNotice(sink: ((notice: DocNotice) => void) | undefined): void {
  docNoticeSink = sink
}

export function openUrl(url: string): void {
  if (urlOpener) {
    try {
      urlOpener(url)
      return
    } catch {
      // 内置浏览器不可用时退回系统浏览器。
    }
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

/** 打开本地文件 / 目录 / mailto：host 用系统默认应用打开。失败抛带 code 的 Error。 */
export async function openPath(path: string, ticketId?: string): Promise<void> {
  const r = await command<{ ok?: boolean; path?: string; target?: string }>({
    op: 'util.open',
    input: { path, ...(ticketId ? { ticketId } : {}) },
  })
  if (!r.ok) {
    const error = new Error(r.error?.message ?? '打开失败') as Error & { code?: string }
    error.code = r.error?.code
    throw error
  }
}


/** util.open 失败 → 文案：宿主 file_not_found 即「未定位」，其余带宿主 message。 */
function pathFailure(error: unknown): DocOpenFailure {
  const code = (error as { code?: string } | null)?.code
  const message = error instanceof Error ? error.message : String(error ?? '')
  if (code === 'file_not_found' || /文件不存在/.test(message)) return { code: 'file_not_found', text: '未定位', retryable: true }
  return { code: code ?? 'open_failed', text: `打开失败：${message.trim() || '未知错误'}`, retryable: true }
}

export interface OpenDocInput {
  ticketId?: string
  href: string
  /** 列表项：提供 kind / bytes / repo / change / availability / reason；RichText 链接没有。 */
  item?: OpenDocItem
  /** 「用默认应用打开」：fetch 成功后不区分 kind，一律系统应用（R8-1）。 */
  forceExternal?: boolean
}

/**
 * 列表项（结构与「相关文档」条目兼容；RichText 链接不带 item）。
 * 只声明本文件用到的字段，避免依赖卡片数据层。
 */
export interface OpenDocItem {
  href: string
  kind?: DocKind
  bytes?: number
  repo?: string
  change?: string
  availability?: string
  /** #73 G：missing 项的说明（列表徽标 hover 同一句）；缺省「任务作用域内不存在」。 */
  reason?: string
}

/**
 * 统一打开入口（FR-4）：http(s) → 内置浏览器；mailto → 系统应用；
 * 其余 → 宿主解析出本机绝对路径 → 按 kind / 扩展名 / 大小 / 宿主能力路由到 document preview 或系统应用。
 * 直接让宿主在本机解析出绝对路径（不经过任何中转）。
 * 不再让宿主按相对路径猜文件位置，也不构造 absolute 作用域地址。
 * forceExternal（「用默认应用打开」，R8-1）：http(s) 也交给系统应用而不是内置浏览器。
 */
export async function openDocHref(input: OpenDocInput, runner: CommandRunner = command): Promise<OpenDocOutcome> {
  const target = input.href.trim()
  if (!target) return { ok: false, failure: INVALID_HREF_FAILURE }
  if (/^mailto:/i.test(target) || (input.forceExternal && /^https?:/i.test(target))) {
    try {
      await openPath(target, input.ticketId)
      return { ok: true, route: 'system' }
    } catch (error) {
      return { ok: false, failure: pathFailure(error) }
    }
  }
  if (/^https?:/i.test(target)) {
    openUrl(target)
    return { ok: true, route: 'browser' }
  }
  let localPath: string | undefined
  let kind: DocKind | undefined
  let bytes: number | undefined
  let stale = false
  let staleNotice: string | undefined


  if (!localPath) {
    // 本机解析：宿主按 任务 worktree → 已合并主仓 → 本机缓存 → 裸文件名 定位。
    const resolved = await runner({
      op: 'util.resolvePath',
      input: { path: target, ...(input.ticketId ? { ticketId: input.ticketId } : {}) },
    })
    if (!resolved.ok) return { ok: false, failure: resolveFailure(resolved) }
    const path = (resolved.result as { path?: string } | undefined)?.path
    if (!path) return { ok: false, failure: { code: 'file_not_found', text: '未定位', retryable: true } }
    localPath = path
    kind = input.item?.kind
    bytes = input.item?.bytes
  }

  if (!input.forceExternal) {
    const decision = routeForDoc({
      kind,
      localPath,
      bytes,
      hasPreview: !!resourceOpener,
      sessionId: docTarget?.sessionId,
    })
    if (decision.route === 'preview' && resourceOpener && docTarget?.sessionId) {
      try {
        resourceOpener(sessionFileAddress(docTarget.sessionId, previewPathFor(localPath, docTarget.workspacePath)))
        return opened('preview', [staleNotice], stale)
      } catch (error) {
        // 会话失效 / 预览器拒绝：兜底系统应用，不静默。
        console.warn('[alflow-workbench] 文档预览打开失败，改用系统应用：', error)
      }
    }
    // 信息级提示合并：无会话改用系统应用（D14）与过期缓存（stale）同时成立时两条都显示，不互相覆盖（审查 L5）。
    try {
      await openPath(localPath, input.ticketId)
      return opened('external', [decision.notice, staleNotice], stale)
    } catch (error) {
      return { ok: false, failure: pathFailure(error) }
    }
  }
  try {
    await openPath(localPath, input.ticketId)
    return opened('external', [staleNotice], stale)
  } catch (error) {
    return { ok: false, failure: pathFailure(error) }
  }
}

/** util.resolvePath 失败 → 文案：宿主 file_not_found 即「未定位」，其余带宿主 message。 */
function resolveFailure(response: { error?: { code?: string; message: string } }): DocOpenFailure {
  const code = response.error?.code
  const message = response.error?.message ?? ''
  if (code === 'file_not_found' || /文件不存在/.test(message)) return { code: 'file_not_found', text: '未定位', retryable: true }
  return { code: code ?? 'open_failed', text: `打开失败：${message.trim() || '未知错误'}`, retryable: true }
}

/** 成功结果 + 信息级提示：多条用「；」拼接；retryable 只在 stale（可重试拉最新）时为 true。 */
function opened(route: OpenDocRoute, notices: Array<string | undefined>, retryable: boolean): OpenDocOutcome {
  const text = notices.filter((notice): notice is string => !!notice).join('；')
  return text ? { ok: true, route, notice: text, ...(retryable ? { retryable: true } : {}) } : { ok: true, route }
}

/**
 * RichText 正文链接入口：签名不变。失败 / 信息级提示经详情底部 snackbar（setDocNotice）反馈。
 */
export async function openHref(href: string, ticketId?: string): Promise<OpenDocOutcome> {
  const outcome = await openDocHref({ ticketId, href })
  if (!docNoticeSink) return outcome
  if (!outcome.ok) {
    docNoticeSink({ text: outcome.failure.text, tone: 'error', retryable: outcome.failure.retryable, retry: () => void openHref(href, ticketId) })
  } else if (outcome.notice) {
    docNoticeSink({ text: outcome.notice, tone: 'info', retryable: outcome.retryable === true, retry: () => void openHref(href, ticketId) })
  }
  return outcome
}
