// open.ts 的本机兜底分支（util.resolvePath）与 resolveFailure()：开源版唯一的本机解析路径。
//
// 完整版里这段兜底不可达（跨设备拉取块会先返回），所以断言按 WORKBENCH_VARIANT 分支：
// 开源版真实执行兜底与失败文案；完整版断言仍然走另一条拉取命令、从不调用 util.resolvePath。
// 本文件不 import 任何闭源模块，两个变体都跑（原 client-open.test.ts 在闭源清单里，开源版曾经零覆盖）。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NO_SESSION_NOTICE } from '../client/file-route'
import { openDocHref, setDocNotice, setDocTarget, setResourceOpener, setUrlOpener } from '../client/open'
import { WORKBENCH_VARIANT } from '../src/variant'

const isOss = WORKBENCH_VARIANT === 'oss'

type Payload = { op: string; input: Record<string, unknown> }
type Reply = { status?: number; body?: unknown; raw?: string } | Error

/** 宿主 /api/alflow/command 的假实现：按 op 路由回复，并记录每次命令。 */
function stubHost(handler: (payload: Payload) => Reply): Payload[] {
  const calls: Payload[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body ?? '{}')) as Payload
    calls.push(payload)
    const reply = handler(payload)
    if (reply instanceof Error) throw reply
    return new Response(reply.raw ?? JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } })
  }))
  return calls
}

const ok = (result: unknown): Reply => ({ body: { ok: true, result } })
const fail = (error: { code?: string; message: string }, status = 200): Reply => ({ status, body: { ok: false, error } })
/** 完整版那条拉取命令的成功形状（命令名不在本文件里出现：开源版没有它）。 */
const fetched = (localPath: string, extra: Record<string, unknown> = {}): Reply => ok({ ok: true, localPath, kind: 'markdown', ...extra })
const opened = (): Reply => ok({ ok: true, path: '/x' })

const SESSION = { sessionId: 's-1', workspacePath: '/w' }
const md = { href: 'docs/09/PRD.md', kind: 'markdown' as const }
const LOCAL = '/w/docs/09/PRD.md'
const OUTSIDE = '/Users/example/.alflow-workbench/worktrees/p1/t-1/docs/09/PRD 宠物.md'

afterEach(() => {
  setResourceOpener(undefined)
  setUrlOpener(undefined)
  setDocTarget(undefined)
  setDocNotice(undefined)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('openDocHref：scheme 直开（两个变体一致）', () => {
  it('http(s) → 内置浏览器，不发命令', async () => {
    const calls = stubHost(() => fail({ code: 'unexpected_op', message: '不应被调用' }))
    const openedUrls: string[] = []
    setUrlOpener((url) => openedUrls.push(url))
    expect(await openDocHref({ ticketId: 't1', href: 'https://example.test/spec' })).toEqual({ ok: true, route: 'browser' })
    expect(openedUrls).toEqual(['https://example.test/spec'])
    expect(calls).toHaveLength(0)
  })

  it('mailto → 系统应用（util.open）', async () => {
    const calls = stubHost(() => opened())
    expect(await openDocHref({ ticketId: 't1', href: 'mailto:a@b.c' })).toEqual({ ok: true, route: 'system' })
    expect(calls).toEqual([{ op: 'util.open', input: { path: 'mailto:a@b.c', ticketId: 't1' } }])
  })

  it('空 href → 无效路径，不发命令', async () => {
    const calls = stubHost(() => fail({ code: 'unexpected_op', message: '不应被调用' }))
    const outcome = await openDocHref({ ticketId: 't1', href: '   ' })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.failure).toMatchObject({ code: 'invalid_href', text: '无效路径', retryable: false })
    expect(calls).toHaveLength(0)
  })
})

describe('openDocHref：本机解析（开源版 util.resolvePath）', () => {
  it('可预览 + 工作区内 → session 作用域相对地址，不调 util.open', async () => {
    const calls = stubHost((payload) => (payload.op === 'util.resolvePath' ? ok({ path: LOCAL }) : fetched(LOCAL)))
    const addresses: string[] = []
    setResourceOpener((address) => addresses.push(address))
    setDocTarget(SESSION)
    expect(await openDocHref({ ticketId: 't1', href: ' docs/09/PRD.md ', item: md })).toEqual({ ok: true, route: 'preview' })
    expect(addresses).toEqual(['dsh-resource://file/session/s-1/docs/09/PRD.md'])
    expect(calls).toHaveLength(1)
    if (isOss) {
      expect(calls[0]!.op).toBe('util.resolvePath')
      expect(calls[0]!.input).toEqual({ path: 'docs/09/PRD.md', ticketId: 't1' })
    } else {
      // 完整版仍然先走另一条拉取命令；本机兜底分支不可达。
      expect(calls[0]!.op).not.toBe('util.resolvePath')
      expect(calls[0]!.input).toMatchObject({ ticketId: 't1', href: 'docs/09/PRD.md' })
    }
  })

  it('工作区外路径 → session 作用域 + 绝对路径（保留前导 /，逐段编码）', async () => {
    stubHost((payload) => (payload.op === 'util.resolvePath' ? ok({ path: OUTSIDE }) : fetched(OUTSIDE)))
    const addresses: string[] = []
    setResourceOpener((address) => addresses.push(address))
    setDocTarget(SESSION)
    expect(await openDocHref({ ticketId: 't1', href: 'docs/09/PRD 宠物.md', item: md })).toEqual({ ok: true, route: 'preview' })
    expect(addresses).toEqual([
      'dsh-resource://file/session/s-1//Users/example/.alflow-workbench/worktrees/p1/t-1/docs/09/PRD%20%E5%AE%A0%E7%89%A9.md',
    ])
    expect(addresses[0]!.includes('file/absolute')).toBe(false)
  })

  it.runIf(isOss)('开源版：没有 ticketId 时 util.resolvePath 只带 path', async () => {
    const calls = stubHost(() => ok({ path: LOCAL }))
    setResourceOpener(() => undefined)
    setDocTarget(SESSION)
    expect(await openDocHref({ href: 'docs/09/PRD.md' })).toEqual({ ok: true, route: 'preview' })
    expect(calls).toEqual([{ op: 'util.resolvePath', input: { path: 'docs/09/PRD.md' } }])
  })

  it.runIf(isOss)('开源版：resolvePath 成功但没有 path → 未定位（file_not_found）', async () => {
    const calls = stubHost(() => ok({}))
    const outcome = await openDocHref({ ticketId: 't1', href: 'docs/missing.md' })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.failure).toEqual({ code: 'file_not_found', text: '未定位', retryable: true })
    expect(calls.map((call) => call.op)).toEqual(['util.resolvePath'])
  })

  it.runIf(isOss)('开源版：resolveFailure —— file_not_found / 「文件不存在」→ 未定位；其它 → 打开失败：<message>', async () => {
    stubHost(() => fail({ code: 'file_not_found', message: '宿主原文' }))
    const first = await openDocHref({ ticketId: 't1', href: 'docs/a.md' })
    expect(first.ok).toBe(false)
    if (!first.ok) expect(first.failure).toEqual({ code: 'file_not_found', text: '未定位', retryable: true })

    stubHost(() => fail({ message: '文件不存在。' }))
    const second = await openDocHref({ ticketId: 't1', href: 'docs/a.md' })
    expect(second.ok).toBe(false)
    if (!second.ok) expect(second.failure).toEqual({ code: 'file_not_found', text: '未定位', retryable: true })

    stubHost(() => fail({ code: 'permission_denied', message: '没有权限' }))
    const third = await openDocHref({ ticketId: 't1', href: 'docs/a.md' })
    expect(third.ok).toBe(false)
    if (!third.ok) expect(third.failure).toEqual({ code: 'permission_denied', text: '打开失败：没有权限', retryable: true })

    stubHost(() => fail({ message: '   ' }))
    const fourth = await openDocHref({ ticketId: 't1', href: 'docs/a.md' })
    expect(fourth.ok).toBe(false)
    if (!fourth.ok) expect(fourth.failure).toEqual({ code: 'open_failed', text: '打开失败：未知错误', retryable: true })
  })

  it.runIf(isOss)('开源版：兜底 + 无会话 → util.open + 信息级提示；预览器抛错 → console.warn + 兜底系统应用', async () => {
    const calls = stubHost((payload) => (payload.op === 'util.resolvePath' ? ok({ path: LOCAL }) : opened()))
    const addresses: string[] = []
    setResourceOpener((address) => addresses.push(address))
    setDocTarget(undefined)
    expect(await openDocHref({ ticketId: 't1', href: 'docs/09/PRD.md', item: md }))
      .toEqual({ ok: true, route: 'external', notice: NO_SESSION_NOTICE })
    expect(addresses).toHaveLength(0)
    expect(calls.map((call) => call.op)).toEqual(['util.resolvePath', 'util.open'])
    expect(calls[1]!.input).toEqual({ path: LOCAL, ticketId: 't1' })

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const second = stubHost((payload) => (payload.op === 'util.resolvePath' ? ok({ path: LOCAL }) : opened()))
    setResourceOpener(() => {
      throw new Error('no type will open this address')
    })
    setDocTarget(SESSION)
    expect(await openDocHref({ ticketId: 't1', href: 'docs/09/PRD.md', item: md })).toEqual({ ok: true, route: 'external' })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(second.map((call) => call.op)).toEqual(['util.resolvePath', 'util.open'])
  })

  it.runIf(isOss)('开源版：「用默认应用打开」→ 兜底解析后直接 util.open，不区分 kind', async () => {
    const calls = stubHost((payload) => (payload.op === 'util.resolvePath' ? ok({ path: LOCAL }) : opened()))
    const addresses: string[] = []
    setResourceOpener((address) => addresses.push(address))
    setDocTarget(SESSION)
    expect(await openDocHref({ ticketId: 't1', href: 'docs/09/PRD.md', item: md, forceExternal: true }))
      .toEqual({ ok: true, route: 'external' })
    expect(addresses).toHaveLength(0)
    expect(calls.map((call) => call.op)).toEqual(['util.resolvePath', 'util.open'])
  })

  it.runIf(isOss)('开源版：util.open 失败 → 未定位 / 打开失败：<message>（本机打开失败不静默）', async () => {
    stubHost((payload) => (payload.op === 'util.resolvePath'
      ? ok({ path: '/w/release.zip' })
      : fail({ code: 'file_not_found', message: '文件不存在。' })))
    setDocTarget(SESSION)
    const outcome = await openDocHref({ ticketId: 't1', href: 'release.zip', item: { href: 'release.zip', kind: 'archive' } })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.failure).toEqual({ code: 'file_not_found', text: '未定位', retryable: true })
  })

  it.runIf(!isOss)('完整版：拉取失败直接返回失败文案，不会退回 util.resolvePath（兜底分支不可达）', async () => {
    const calls = stubHost(() => ok({ ok: false, error: { code: 'not_found', message: '未定位' } }))
    const outcome = await openDocHref({ ticketId: 't1', href: 'docs/missing.md' })
    expect(outcome.ok).toBe(false)
    expect(calls.map((call) => call.op)).not.toContain('util.resolvePath')
  })
})
