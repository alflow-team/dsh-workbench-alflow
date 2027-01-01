// #16 客户端统一导航：planNavigation 表驱动 / 轮询器假 source / UI 路径 / 归档守卫 / 接力。
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  NAVIGATION_NEXT_WAIT_MS,
  NAVIGATION_NOTICE_MS,
  agentNavigationNotice,
  commitNavigation,
  createCommitNavigationTarget,
  createNavigationRuntime,
  navigationIntentFromResult,
  navigationNavIdFromTabParams,
  navigationProjectIdFromTabParams,
  navigationProjectSwitches,
  navigationTabParams,
  pageNavigationClientId,
  planNavigation,
  showTicketSessionGuarded,
  type NavigationCommitDeps,
  type NavigationRuntime,
  type NavigationSource,
  type ScopedNavigateResult,
} from '../client/navigation'
import { createDsh2WorkbenchService } from '../client/dsh2-service'
import { createAlflowWorkbenchService } from '../src/host/alflow-workbench'
import type { Store } from '../src/domain/types'
import type {
  NavigateAckInput,
  NavigateInput,
  NavigateResult,
  NavigationClientInput,
  NavigationIntent,
  NavigationNextResult,
} from '../src/host/alflow-workbench'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function until(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

const ticketRef = {
  id: 't1',
  number: 15,
  title: '客户端 applyNavigation',
  projectId: 'p1',
  projectName: '项目一',
  archived: false,
}

const intent = (over: Partial<NavigationIntent> = {}): NavigationIntent => ({
  navId: 'nav_1',
  action: 'open_ticket',
  source: 'agent',
  view: { tab: 'board', detail: true },
  ticket: ticketRef,
  ...over,
})

function okResult(over: Partial<ScopedNavigateResult> = {}): ScopedNavigateResult {
  return {
    ok: true,
    navId: 'nav_ui',
    action: 'open_ticket',
    applied: false,
    source: 'ui',
    view: { tab: 'board', detail: true },
    ticket: ticketRef,
    ...over,
  }
}

interface NextCall {
  input: NavigationClientInput
  signal?: AbortSignal
  gate: ReturnType<typeof deferred<NavigationNextResult>>
}

function fakeSource() {
  const nextCalls: NextCall[] = []
  const ackCalls: NavigateAckInput[] = []
  const navigateCalls: NavigateInput[] = []
  let navigateResult: ScopedNavigateResult = okResult()
  let ackResult: ((input: NavigateAckInput) => NavigateResult | undefined) | undefined

  const source: NavigationSource = {
    next(input, signal) {
      const gate = deferred<NavigationNextResult>()
      nextCalls.push({ input, signal, gate })
      signal?.addEventListener('abort', () => {
        gate.reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
      })
      return gate.promise
    },
    async ack(input) {
      ackCalls.push(input)
      const custom = ackResult?.(input)
      if (custom) return custom
      return {
        ...okResult(),
        navId: input.navId,
        applied: input.ok,
        source: 'agent',
        ...(input.ok ? {} : { ok: false, error: { code: 'apply_failed', message: input.error ?? 'apply failed' } }),
      } as NavigateResult
    },
    async navigate(input) {
      navigateCalls.push(input)
      return navigateResult
    },
  }
  return {
    source,
    nextCalls,
    ackCalls,
    navigateCalls,
    setNavigateResult(next: ScopedNavigateResult) {
      navigateResult = next
    },
    setAckResult(fn: (input: NavigateAckInput) => NavigateResult | undefined) {
      ackResult = fn
    },
  }
}

function makeRuntime(source: NavigationSource, over: Record<string, unknown> = {}) {
  return createNavigationRuntime({
    source,
    clientId: 'client-test',
    shell: 'sidebar',
    waitMs: 1_000,
    retryMs: 5,
    watchPageEvents: false,
    ...over,
  })
}

function applyTarget(state: { projectId?: string; workspaceId?: string } = {}) {
  const apply = vi.fn()
  const notice = vi.fn()
  const target = {
    apply,
    state: () => state,
    notice,
  }
  return { target, apply, notice }
}

describe('planNavigation：一个应用器，5 个 action（表驱动）', () => {
  it('open_ticket → 看板 + 详情 + 票；agent 来源带 3s 提示', () => {
    const plan = planNavigation(intent({ projectId: 'p1' }), { projectId: 'p1' })
    expect(plan).toMatchObject({ tab: 'board', detail: true, ticketId: 't1', projectId: 'p1' })
    expect(plan.notice).toContain('#15')
  })

  it('open_board → 看板并关闭详情，可带 boardView / highlightTicket', () => {
    const plan = planNavigation(intent({
      action: 'open_board',
      view: { tab: 'board', boardView: 'list', highlightTicket: 't1' },
      ticket: undefined,
    }))
    expect(plan.tab).toBe('board')
    expect(plan.ticketId).toBe('')
    expect(plan.boardView).toBe('list')
    expect(plan.highlightTicketId).toBe('t1')
  })

  it('open_inbox → 收件箱 + event 高亮', () => {
    const plan = planNavigation(intent({
      action: 'open_inbox',
      view: { tab: 'inbox', event: { id: 'e1' } },
      ticket: undefined,
    }))
    expect(plan.tab).toBe('inbox')
    expect(plan.highlightEventId).toBe('e1')
    expect(plan.ticketId).toBeUndefined()
  })

  it('open_round → 详情 + 展开轮次', () => {
    const plan = planNavigation(intent({
      action: 'open_round',
      view: { tab: 'board', detail: true, round: { node: 'dev', round: 2, state: 'settled', label: '已完成' } },
    }))
    expect(plan.detail).toBe(true)
    expect(plan.roundToExpand).toEqual({ node: 'dev', round: 2 })
  })

  it('open_document → 详情 + 文档 href', () => {
    const plan = planNavigation(intent({
      action: 'open_document',
      view: {
        tab: 'board',
        detail: true,
        document: { href: 'docs/PRD.md', title: 'PRD', source: 'description', openedAs: 'preview' },
      },
    }))
    expect(plan.document).toEqual({ href: 'docs/PRD.md', title: 'PRD', openedAs: 'preview' })
  })

  it('UI 路径没有 agent 来源提示；字段缺失的 projectId 回退当前项目', () => {
    const plan = planNavigation(intent({ source: 'ui' }), { projectId: 'p1' })
    expect(plan.notice).toBeUndefined()
    expect(plan.projectId).toBe('p1')
  })

  it('agent 来源的 5 个 action 都有轻提示', () => {
    for (const action of ['open_ticket', 'open_board', 'open_inbox', 'open_round', 'open_document'] as const) {
      expect(agentNavigationNotice(intent({ action }))).toContain('值班 bot')
    }
  })
})

describe('commitNavigation：唯一的状态提交入口', () => {
  it('按 plan 写 tab / 详情 / 轮次 / 文档 / 高亮 / 项目 / notice', () => {
    const calls: string[] = []
    const deps: NavigationCommitDeps = {
      setTab: (tab) => calls.push('tab:' + tab),
      openTicketDetail: (id) => calls.push('detail:' + id),
      closeTicketDetail: () => calls.push('close'),
      expandRound: (round) => calls.push('round:' + round.node + '#' + round.round),
      openDocument: (doc) => calls.push('doc:' + doc.href),
      highlightTicket: (id) => calls.push('highlight:' + id),
      highlightEvent: (id) => calls.push('event:' + id),
      setBoardView: (view) => calls.push('view:' + view),
      chooseProject: (id) => calls.push('project:' + id),
      notice: (text, ttl) => calls.push('notice:' + ttl + ':' + text),
    }
    const roundIntent = intent({
      projectId: 'p1',
      action: 'open_round',
      view: { tab: 'board', detail: true, round: { node: 'dev', round: 2, state: 'settled', label: '已完成' } },
    })
    commitNavigation(planNavigation(roundIntent), deps)
    expect(calls).toEqual([
      'project:p1',
      'tab:board',
      'detail:t1',
      'round:dev#2',
      'notice:' + NAVIGATION_NOTICE_MS + ':' + agentNavigationNotice(roundIntent),
    ])

    calls.length = 0
    commitNavigation(planNavigation(intent({
      action: 'open_board',
      view: { tab: 'board', boardView: 'list', highlightTicket: 't1' },
    })), deps)
    expect(calls).toContain('close')
    expect(calls).toContain('view:list')
    expect(calls).toContain('highlight:t1')
  })

  it('open_inbox(event) / open_document 分别走 highlightEvent / openDocument', () => {
    const calls: string[] = []
    const deps: NavigationCommitDeps = {
      setTab: () => {},
      openTicketDetail: () => {},
      closeTicketDetail: () => {},
      expandRound: () => {},
      openDocument: (doc) => calls.push('doc:' + doc.href + ':' + doc.ticketId),
      highlightEvent: (id) => calls.push('event:' + id),
    }
    commitNavigation(planNavigation(intent({ action: 'open_inbox', view: { tab: 'inbox', event: { id: 'e1' } } })), deps)
    expect(calls).toContain('event:e1')
    commitNavigation(planNavigation(intent({
      action: 'open_document',
      view: { tab: 'board', detail: true, document: { href: 'docs/PRD.md', title: 'PRD', source: 'description', openedAs: 'preview' } },
    })), deps)
    expect(calls).toContain('doc:docs/PRD.md:t1')
  })
})

describe('轮询器：字段齐全 / 单飞 / 去重 / dispose', () => {
  it('上报 clientId/visible/focused/panelMounted/shell/projectId/workspaceId/waitMs', async () => {
    const f = fakeSource()
    const runtime = makeRuntime(f.source, { isVisible: () => true, isFocused: () => false })
    const { target } = applyTarget({ projectId: 'p1', workspaceId: 'w1' })
    runtime.setTarget(target)
    const stop = runtime.start()
    await until(() => f.nextCalls.length >= 1)
    expect(f.nextCalls[0]!.input).toEqual({
      clientId: 'client-test',
      visible: true,
      focused: false,
      panelMounted: true,
      shell: 'sidebar',
      projectId: 'p1',
      workspaceId: 'w1',
      waitMs: 1000,
    })
    stop()
  })

  it('不传 waitMs 时默认长轮询 = NAVIGATION_NEXT_WAIT_MS（5000，≤5s），不给 DSH 官方更新 10s 排空添堵', async () => {
    // DSH Desktop 安装官方更新前 update-tasks lock 以 10s 为上限排空在途 /api；
    // 客户端入口层无条件常驻这条长轮询，默认值必须远小于 10s。
    expect(NAVIGATION_NEXT_WAIT_MS).toBe(5000)
    expect(NAVIGATION_NEXT_WAIT_MS).toBeLessThanOrEqual(5000)
    const f = fakeSource()
    const runtime = createNavigationRuntime({
      source: f.source,
      clientId: 'client-test',
      shell: 'sidebar',
      retryMs: 5,
      watchPageEvents: false,
    })
    const { target } = applyTarget()
    runtime.setTarget(target)
    const stop = runtime.start()
    await until(() => f.nextCalls.length >= 1)
    expect(f.nextCalls[0]!.input.waitMs).toBe(5000)
    expect(f.nextCalls[0]!.input.waitMs).toBeLessThanOrEqual(5000)
    stop()
  })

  it('agent intent → apply → ack(ok) → 才发起下一次长轮询（同一时刻只有 1 个在途）', async () => {
    const f = fakeSource()
    const ackGate = deferred<NavigateResult>()
    const source: NavigationSource = {
      ...f.source,
      ack: (input) => {
        f.ackCalls.push(input)
        return ackGate.promise
      },
    }
    const runtime = makeRuntime(source)
    const { target, apply } = applyTarget({ projectId: 'p1', workspaceId: 'w1' })
    runtime.setTarget(target)
    const stop = runtime.start()
    await until(() => f.nextCalls.length === 1)
    f.nextCalls[0]!.gate.resolve({ ok: true, intent: intent() })
    await until(() => f.ackCalls.length === 1)
    expect(apply).toHaveBeenCalledTimes(1)
    expect(f.ackCalls[0]).toMatchObject({ navId: 'nav_1', ok: true, clientId: 'client-test' })
    // ack 还没有返回：此时不能发起下一条长轮询。
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(f.nextCalls.length).toBe(1)
    ackGate.resolve({ ...okResult(), navId: 'nav_1', applied: true, source: 'agent' })
    await until(() => f.nextCalls.length === 2)
    stop()
  })

  it('同一 navId 重复投递只 apply 一次（重复 ack 幂等）', async () => {
    const f = fakeSource()
    const runtime = makeRuntime(f.source)
    const { target, apply } = applyTarget({ projectId: 'p1', workspaceId: 'w1' })
    runtime.setTarget(target)
    const stop = runtime.start()
    await until(() => f.nextCalls.length === 1)
    f.nextCalls[0]!.gate.resolve({ ok: true, intent: intent() })
    await until(() => f.nextCalls.length === 2)
    f.nextCalls[1]!.gate.resolve({ ok: true, intent: intent() })
    await until(() => f.ackCalls.length === 2)
    expect(apply).toHaveBeenCalledTimes(1)
    expect(f.ackCalls[1]).toMatchObject({ navId: 'nav_1', ok: true })
    stop()
  })

  it('dispose 后停止并中断在途长轮询（无悬挂请求）', async () => {
    const f = fakeSource()
    const runtime = makeRuntime(f.source)
    const { target } = applyTarget()
    runtime.setTarget(target)
    const stop = runtime.start()
    await until(() => f.nextCalls.length === 1)
    const signal = f.nextCalls[0]!.signal!
    expect(signal.aborted).toBe(false)
    stop()
    expect(signal.aborted).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(f.nextCalls.length).toBe(1)
    expect(runtime.isRunning()).toBe(false)
  })

  it('状态变化时中断当前等待并立即用新 projectId 重新上报', async () => {
    const f = fakeSource()
    const runtime = makeRuntime(f.source)
    const state = { projectId: 'p1', workspaceId: 'w1' }
    const { target } = applyTarget(state)
    runtime.setTarget(target)
    const stop = runtime.start()
    await until(() => f.nextCalls.length === 1)
    expect(f.nextCalls[0]!.input.projectId).toBe('p1')
    state.projectId = 'p2'
    runtime.stateChanged()
    await until(() => f.nextCalls.length === 2)
    expect(f.nextCalls[1]!.input.projectId).toBe('p2')
    stop()
  })

  it('network 错误 → console.warn + 重试后继续投递', async () => {
    let failures = 0
    const f = fakeSource()
    const inner = f.source.next.bind(f.source)
    const source: NavigationSource = {
      ...f.source,
      next(input, signal) {
        failures += 1
        if (failures === 1) return Promise.reject(new Error('boom'))
        return inner(input, signal)
      },
    }
    const warn = vi.fn()
    const runtime = makeRuntime(source, { warn })
    const { target, apply } = applyTarget({ projectId: 'p1', workspaceId: 'w1' })
    runtime.setTarget(target)
    const stop = runtime.start()
    await until(() => f.nextCalls.length === 1)
    expect(warn).toHaveBeenCalled()
    f.nextCalls[0]!.gate.resolve({ ok: true, intent: intent() })
    await until(() => apply.mock.calls.length === 1)
    stop()
  })

  it('面板未挂载 → openTab 带 navId 接力；takePending → applyIntent 后 ack', async () => {
    const f = fakeSource()
    const openTab = vi.fn()
    const runtime = makeRuntime(f.source, { openTab })
    const stop = runtime.start()
    await until(() => f.nextCalls.length === 1)
    expect(f.nextCalls[0]!.input.panelMounted).toBe(false)
    f.nextCalls[0]!.gate.resolve({ ok: true, intent: intent() })
    await until(() => openTab.mock.calls.length === 1)
    expect(openTab.mock.calls[0]![0].navId).toBe('nav_1')
    expect(runtime.takePending('nav_1')?.navId).toBe('nav_1')
    const { target, apply } = applyTarget({ projectId: 'p1', workspaceId: 'w1' })
    runtime.setTarget(target)
    const result = await runtime.applyIntent(intent())
    expect(apply).toHaveBeenCalledTimes(1)
    expect(result?.applied).toBe(true)
    expect(f.ackCalls.at(-1)).toMatchObject({ navId: 'nav_1', ok: true })
    stop()
  })

  it('跨项目 agent 意图 → 走 openTab 接力（不直接 apply）', async () => {
    const f = fakeSource()
    const openTab = vi.fn()
    const runtime = makeRuntime(f.source, { openTab })
    const { target, apply } = applyTarget({ projectId: 'p1', workspaceId: 'w1' })
    runtime.setTarget(target)
    const stop = runtime.start()
    await until(() => f.nextCalls.length === 1)
    f.nextCalls[0]!.gate.resolve({
      ok: true,
      intent: intent({ projectId: 'p2', workspaceId: 'w2' }),
    })
    await until(() => openTab.mock.calls.length === 1)
    expect(apply).not.toHaveBeenCalled()
    expect(openTab.mock.calls[0]![0]).toMatchObject({ projectId: 'p2', workspaceId: 'w2' })
    stop()
  })
})

describe('navigateFromUi：ui.navigate → apply → ack', () => {
  it('成功路径：结果 applied:true 且面板按 same plan 状态变化', async () => {
    const f = fakeSource()
    const runtime = makeRuntime(f.source)
    const { target, apply } = applyTarget({ projectId: 'p1', workspaceId: 'w1' })
    runtime.setTarget(target)
    const result = await runtime.navigateFromUi({ action: 'open_ticket', ticket: 't1' })
    expect(f.navigateCalls[0]).toEqual({ action: 'open_ticket', ticket: 't1' })
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply.mock.calls[0]![0]).toMatchObject({ ticketId: 't1', detail: true, tab: 'board' })
    expect(result?.applied).toBe(true)
    expect(f.ackCalls[0]).toMatchObject({ navId: 'nav_ui', ok: true, clientId: 'client-test' })
  })

  it('失败结果（ticket_not_found）→ notice 显示 message(+hint)，不 apply', async () => {
    const f = fakeSource()
    f.setNavigateResult({
      ...okResult(),
      ok: false,
      applied: false,
      view: undefined,
      ticket: undefined,
      error: { code: 'ticket_not_found', message: '没有找到编号为 #99 的任务。', hint: '先查看当前项目的任务列表。' },
    } as ScopedNavigateResult)
    const runtime = makeRuntime(f.source)
    const { target, apply, notice } = applyTarget({ projectId: 'p1' })
    runtime.setTarget(target)
    const result = await runtime.navigateFromUi({ action: 'open_ticket', ticket: '#99' })
    expect(result?.ok).toBe(false)
    expect(apply).not.toHaveBeenCalled()
    expect(notice.mock.calls[0]![0]).toContain('没有找到编号为 #99 的任务。')
    expect(notice.mock.calls[0]![0]).toContain('先查看当前项目的任务列表。')
  })

  it('ack 回 apply_failed → notice 含 message(+hint)', async () => {
    const f = fakeSource()
    f.setAckResult((input) => ({
      ok: false,
      navId: input.navId,
      action: 'open_ticket',
      applied: false,
      source: 'ui',
      error: { code: 'apply_failed', message: '客户端应用导航失败。', hint: '可重新发起。' },
    }))
    const runtime = makeRuntime(f.source)
    const { target, notice } = applyTarget({ projectId: 'p1' })
    runtime.setTarget(target)
    const result = await runtime.navigateFromUi({ action: 'open_ticket', ticket: 't1' })
    expect(result?.ok).toBe(false)
    expect(notice.mock.calls.at(-1)![0]).toContain('客户端应用导航失败。')
    expect(notice.mock.calls.at(-1)![0]).toContain('可重新发起。')
  })

  it('UI 路径跨项目 → 保留原提示文案，不 apply，并 ack false 结算', async () => {
    const f = fakeSource()
    f.setNavigateResult(okResult({ projectId: 'p2', workspaceId: 'w2' }))
    const runtime = makeRuntime(f.source)
    const { target, apply, notice } = applyTarget({ projectId: 'p1', workspaceId: 'w1' })
    runtime.setTarget(target)
    const result = await runtime.navigateFromUi({ action: 'open_ticket', ticket: 't1' })
    expect(result?.ok).toBe(true)
    expect(apply).not.toHaveBeenCalled()
    expect(notice).toHaveBeenCalledWith('任务 #15 在项目「项目一」里，请切到它所在的工作区')
    expect(f.ackCalls.at(-1)).toMatchObject({ navId: 'nav_ui', ok: false, clientId: 'client-test' })
  })

  it('面板未挂载时 UI 路径也走 openTab 接力', async () => {
    const f = fakeSource()
    f.setNavigateResult(okResult({ action: 'open_inbox', view: { tab: 'inbox' }, ticket: undefined }))
    const openTab = vi.fn()
    const runtime = makeRuntime(f.source, { openTab })
    const result = await runtime.navigateFromUi({ action: 'open_inbox' })
    expect(result?.navId).toBe('nav_ui')
    expect(openTab).toHaveBeenCalledTimes(1)
    expect(runtime.takePending('nav_ui')?.action).toBe('open_inbox')
  })

  it('#164 任务引用入口：跨项目不弹守卫提示，走 tab params 接力（不直接 apply）', async () => {
    const f = fakeSource()
    f.setNavigateResult(okResult({ projectId: 'p2', workspaceId: 'w2' }))
    const openTab = vi.fn()
    const runtime = makeRuntime(f.source, { openTab })
    const { target, apply, notice } = applyTarget({ projectId: 'p1', workspaceId: 'w1' })
    runtime.setTarget(target)
    const result = await runtime.navigateFromReference({ action: 'open_ticket', ticket: 't1' })
    expect(result?.ok).toBe(true)
    expect(apply).not.toHaveBeenCalled()
    expect(notice).not.toHaveBeenCalledWith('任务 #15 在项目「项目一」里，请切到它所在的工作区')
    expect(openTab).toHaveBeenCalledTimes(1)
    expect(runtime.takePending('nav_ui')).toMatchObject({ action: 'open_ticket', projectId: 'p2', workspaceId: 'w2' })
  })

  it('#164 任务引用入口：同项目直接 apply 并 ack', async () => {
    const f = fakeSource()
    const runtime = makeRuntime(f.source)
    const { target, apply } = applyTarget({ projectId: 'p1', workspaceId: 'w1' })
    runtime.setTarget(target)
    const result = await runtime.navigateFromReference({ action: 'open_ticket', ticket: 't1' })
    expect(apply).toHaveBeenCalledTimes(1)
    expect(f.ackCalls.at(-1)).toMatchObject({ navId: 'nav_ui', ok: true })
    expect(result?.applied).toBe(true)
  })

  it('apply 抛错 → ack(false) 结算（Host → apply_failed）并 notice', async () => {
    const f = fakeSource()
    f.setAckResult((input) => ({
      ok: false,
      navId: input.navId,
      action: 'open_ticket',
      applied: false,
      source: 'ui',
      error: { code: 'apply_failed', message: input.error ?? '失败', hint: '重试。' },
    }))
    const runtime = makeRuntime(f.source)
    const target = {
      apply: () => { throw new Error('boom') },
      state: () => ({ projectId: 'p1' }),
      notice: vi.fn(),
    }
    runtime.setTarget(target)
    const result = await runtime.navigateFromUi({ action: 'open_ticket', ticket: 't1' })
    expect(f.ackCalls[0]).toMatchObject({ navId: 'nav_ui', ok: false })
    expect(result?.error?.code).toBe('apply_failed')
    expect(target.notice).toHaveBeenCalled()
  })
})

describe('归档 / 未知会话守卫（§3.3）', () => {
  it('归档会话：不调 showSession，notice 命中', () => {
    const showSession = vi.fn()
    const notice = vi.fn()
    const result = showTicketSessionGuarded(
      { showSession, archivedSessionIds: () => ['s-archived'] },
      15,
      's-archived',
      notice,
    )
    expect(result).toBe('session_archived')
    expect(showSession).not.toHaveBeenCalled()
    expect(notice).toHaveBeenCalledWith('任务 #15 绑定的主会话已归档，未切换会话')
  })

  it('unknown session 抛错：catch 并 notice「不存在，未切换会话」', () => {
    const notice = vi.fn()
    const result = showTicketSessionGuarded(
      { showSession: () => { throw new Error('sessions.retain: unknown session s-gone') }, archivedSessionIds: () => [] },
      15,
      's-gone',
      notice,
    )
    expect(result).toBe('session_not_found')
    expect(notice).toHaveBeenCalledWith('任务 #15 绑定的主会话不存在，未切换会话')
  })

  it('正常会话照常 showSession；其它错误保留原中文提示', () => {
    const showSession = vi.fn()
    const notice = vi.fn()
    expect(showTicketSessionGuarded({ showSession, archivedSessionIds: () => [] }, 15, 's1', notice)).toBe('shown')
    expect(showSession).toHaveBeenCalledWith('s1')
    expect(showTicketSessionGuarded(
      { showSession: () => { throw new Error('什么坏了') }, archivedSessionIds: () => [] },
      15,
      's1',
      notice,
    )).toBe('failed')
    expect(notice.mock.calls.at(-1)![0]).toBe('切换到任务主会话失败：什么坏了')
  })

  it('dsh2-service 透出 archivedSessionIds（workspaces.list 优先，缺失时退回 uiWorkspace 快照）', () => {
    const listSnapshot = { items: [], archivedSessionIds: ['s-archived'] }
    const service = createDsh2WorkbenchService({
      uiSession: { current: { getSnapshot: () => ({ key: 's1' }), subscribe: () => () => {} } },
      uiWorkspace: {
        openSession: () => {},
        connectWorkspace: async () => 'x',
        workspaces: { list: { getSnapshot: () => listSnapshot } },
        sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
      },
      workspaces: { create: async () => ({ workspaceId: 'w' }) },
    })
    expect(service.archivedSessionIds?.()).toEqual(['s-archived'])
  })
})

describe('tab params 接力与 clientId', () => {
  it('navigationTabParams 带目标工作区 / 项目 / navId', () => {
    const params = navigationTabParams(
      intent({ projectId: 'p2', workspaceId: 'w2' }),
      [{ workspaceId: 'w2', title: '工作区二', path: 'C:/repo' }],
    )
    expect(params).toEqual({
      workspaceId: 'w2',
      workspaceTitle: '工作区二',
      workspacePath: 'C:/repo',
      projectId: 'p2',
      nav: 'nav_1',
    })
    expect(navigationNavIdFromTabParams(params)).toBe('nav_1')
    expect(navigationProjectIdFromTabParams(params)).toBe('p2')
  })

  it('未绑定工作区的项目：只带 projectId + nav', () => {
    const params = navigationTabParams(intent({ projectId: 'p2', workspaceId: undefined }))
    expect(params).toEqual({ projectId: 'p2', nav: 'nav_1' })
    expect(navigationNavIdFromTabParams({ nav: '  ' })).toBeUndefined()
  })

  it('clientId 每次页面加载稳定（重复调用相等）', () => {
    const first = pageNavigationClientId()
    expect(first).toBeTruthy()
    expect(pageNavigationClientId()).toBe(first)
  })

  it('navigationIntentFromResult 保留可选 projectId / workspaceId（F1 即将补齐）', () => {
    const result = okResult({ projectId: 'p2', workspaceId: 'w2' })
    expect(navigationIntentFromResult(result)).toMatchObject({
      navId: 'nav_ui', action: 'open_ticket', source: 'ui', projectId: 'p2', workspaceId: 'w2',
    })
  })
})

describe('ack.warnings（G3，部分应用说明）', () => {
  it('apply 返回 warnings → ack 带 warnings；结果原样回传', async () => {
    const f = fakeSource()
    f.setAckResult((input) => ({
      ok: true,
      navId: input.navId,
      action: 'open_ticket',
      applied: true,
      source: 'ui',
      ...(input.warnings ? { warnings: input.warnings } : {}),
    }))
    const runtime = makeRuntime(f.source)
    const target = {
      apply: () => ['session_archived: 任务 #15 绑定的主会话已归档，未切换会话'],
      state: () => ({ projectId: 'p1' }),
      notice: vi.fn(),
    }
    runtime.setTarget(target)
    const result = await runtime.navigateFromUi({ action: 'open_ticket', ticket: 't1' })
    expect(f.ackCalls[0]!.warnings).toEqual(['session_archived: 任务 #15 绑定的主会话已归档，未切换会话'])
    expect(result?.warnings?.[0]).toContain('session_archived')
  })

  it('没有 warnings 时 ack 不带该字段（向后兼容）', async () => {
    const f = fakeSource()
    const runtime = makeRuntime(f.source)
    const { target } = applyTarget({ projectId: 'p1' })
    runtime.setTarget(target)
    await runtime.navigateFromUi({ action: 'open_ticket', ticket: 't1' })
    expect('warnings' in f.ackCalls[0]!).toBe(false)
  })
})

describe('F1 复审：apply 同步返回 warnings，不等跨项目补切会话', () => {
  it('补切会话挂起时 createCommitNavigationTarget.apply 仍同步返回数组（不是 Promise）', () => {
    const warnings: string[] = []
    let pendingSessionSwitch = ''
    const target = createCommitNavigationTarget({
      deps: () => ({
        setTab: () => {},
        // 模拟 panel：跨项目刚切换、state 还没到 → 只挂 pending，不阻塞 apply。
        openTicketDetail: (id) => { pendingSessionSwitch = id },
        closeTicketDetail: () => {},
        expandRound: () => {},
        openDocument: () => {},
        chooseProject: () => {},
      }),
      state: () => ({ projectId: 'p2' }),
      warnings: { current: warnings },
    })
    const startedAt = Date.now()
    const result = target.apply(planNavigation(intent({ projectId: 'p2' }), {}))
    expect(Array.isArray(result)).toBe(true)
    expect(result).toEqual([])
    expect(pendingSessionSwitch).toBe('t1')
    expect(Date.now() - startedAt).toBeLessThan(100)
  })

  it('commit 中同步推入的 warnings 照旧立即快照（ack.warnings 部分应用路径不变）', () => {
    const warningsRef = { current: [] as string[] }
    const target = createCommitNavigationTarget({
      deps: () => ({
        setTab: () => {},
        openTicketDetail: () => { warningsRef.current.push('session_archived: 任务 #15 绑定的主会话已归档，未切换会话') },
        closeTicketDetail: () => {},
        expandRound: () => {},
        openDocument: () => {},
      }),
      state: () => ({ projectId: 'p1' }),
      warnings: warningsRef,
    })
    expect(target.apply(planNavigation(intent({ projectId: 'p1' }), {}))).toEqual([
      'session_archived: 任务 #15 绑定的主会话已归档，未切换会话',
    ])
  })

  it('真实 Host + 真实 runtime：两条并发 agent open_ticket 均 applied，总耗时 <1s', async () => {
    const ticket = (id: string, number: number) => ({
      id,
      projectId: 'p1',
      number,
      title: '任务 ' + number,
      description: '',
      status: 'req-review' as const,
      priority: 'medium' as const,
      workflowId: 'wf-1',
      workflowSteps: [{ id: 'req-review', title: '需求评审' }],
      workflowEdges: [],
      labels: [],
      version: 1,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    })
    const state: Store = {
      schemaVersion: 1,
      projects: [{ id: 'p1', name: '项目一', workspaceId: 'w1', createdAt: 1, archived: false }],
      tickets: [ticket('11111111-1111-4111-8111-111111111111', 1), ticket('22222222-2222-4222-8222-222222222222', 2)],
      activities: [],
      workflows: [],
      roles: [],
    }
    const service = createAlflowWorkbenchService({
      snapshot: async () => ({ state, revision: 1 }),
      offerTimeoutMs: 1500,
    })
    const source: NavigationSource = {
      next(input, signal) {
        if (!signal) return service.nextNavigation(input)
        return new Promise<NavigationNextResult>((resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
          service.nextNavigation(input).then(
            (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
            (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
          )
        })
      },
      ack: (input) => service.ackNavigation(input),
      navigate: (input) => service.navigate(input, { source: 'ui', clientId: 'client-test' }),
    }
    const warnings: string[] = []
    let pendingSessionSwitch = ''
    const target = createCommitNavigationTarget({
      deps: () => ({
        setTab: () => {},
        // Panel 语义：ticket 还没进 state → 挂 pendingSessionSwitchRef，后台 effect 再补切会话。
        openTicketDetail: (id) => { pendingSessionSwitch = id },
        closeTicketDetail: () => {},
        expandRound: () => {},
        openDocument: () => {},
      }),
      state: () => ({ projectId: 'p1', workspaceId: 'w1' }),
      warnings: { current: warnings },
    })
    const runtime = createNavigationRuntime({
      source,
      clientId: 'client-test',
      shell: 'workbench',
      waitMs: 10_000,
      retryMs: 5,
      watchPageEvents: false,
    })
    runtime.setTarget(target)
    const stop = runtime.start()
    try {
      const startedAt = Date.now()
      const first = service.navigate({ action: 'open_ticket', ticket: '11111111-1111-4111-8111-111111111111' }, { source: 'agent', waitMs: 4000 })
      const second = service.navigate({ action: 'open_ticket', ticket: '22222222-2222-4222-8222-222222222222' }, { source: 'agent', waitMs: 4000 })
      const [r1, r2] = await Promise.all([first, second])
      expect(r1.applied).toBe(true)
      expect(r2.applied).toBe(true)
      expect(Date.now() - startedAt).toBeLessThan(1000)
      expect(pendingSessionSwitch).toBe('22222222-2222-4222-8222-222222222222')
    } finally {
      stop()
      service.dispose()
    }
  })
})

describe('F4-F8 复审：UI 路径与去重表', () => {
  it('F4：UI 路径同项目但 workspaceId 不同 → 直接 apply（不改切标签）', async () => {
    const f = fakeSource()
    f.setNavigateResult(okResult({ projectId: 'p1', workspaceId: 'w2' }))
    const openTab = vi.fn()
    const runtime = makeRuntime(f.source, { openTab })
    const { target, apply } = applyTarget({ projectId: 'p1', workspaceId: 'w1' })
    runtime.setTarget(target)
    const result = await runtime.navigateFromUi({ action: 'open_ticket', ticket: 't1' })
    expect(apply).toHaveBeenCalledTimes(1)
    expect(openTab).not.toHaveBeenCalled()
    expect(result?.applied).toBe(true)
  })

  it('F5：同项目不切换 chooseProject（仅目标项目不同才 true）', () => {
    expect(navigationProjectSwitches('p1', 'p1')).toBe(false)
    expect(navigationProjectSwitches('p1', undefined)).toBe(true)
    expect(navigationProjectSwitches('p2', 'p1')).toBe(true)
    expect(navigationProjectSwitches(undefined, 'p1')).toBe(false)
  })

  it('F7：去重表按 dedupeMs 清理（过期后同一 navId 可再 apply）', async () => {
    const f = fakeSource()
    const runtime = makeRuntime(f.source, { dedupeMs: 30 })
    const { target, apply } = applyTarget({ projectId: 'p1' })
    runtime.setTarget(target)
    const stop = runtime.start()
    try {
      f.nextCalls[0]!.gate.resolve({ ok: true, intent: intent({ navId: 'nav_ttl' }) })
      await until(() => f.ackCalls.length === 1 && f.nextCalls.length >= 2)
      f.nextCalls[1]!.gate.resolve({ ok: true, intent: intent({ navId: 'nav_ttl' }) })
      await until(() => f.ackCalls.length === 2 && f.nextCalls.length >= 3)
      expect(apply).toHaveBeenCalledTimes(1)
      await new Promise((resolve) => setTimeout(resolve, 60))
      f.nextCalls[2]!.gate.resolve({ ok: true, intent: intent({ navId: 'nav_ttl' }) })
      await until(() => f.ackCalls.length === 3)
      expect(apply).toHaveBeenCalledTimes(2)
    } finally {
      stop()
    }
  })
})

describe('UI 入口复审修复的源码接线（F2 / F3 / F5 / F6 / F9）', () => {
  const read = (name: string) => readFileSync(new URL('../client/' + name, import.meta.url), 'utf8')

  it('F2：轮次卡片头展开态本地收起，折叠态才走 ui.navigate(open_round)', () => {
    const detail = read('detail.tsx')
    expect(detail).toContain('title="点击收起 / 展开这一轮"')
    expect(detail).toContain('setFolded((m) => ({ ...m, [key]: true }))')
    expect(detail).toContain("action: 'open_round'")
  })

  it('F3：navNotice 不再吞掉来源提示；#49 起顶部不再渲染 navNotice / notice（只保留更新提示）', () => {
    const panel = read('panel.tsx')
    expect(panel).not.toContain('notice || navNotice')
    // #49：来源提示与操作提示都不再占顶部一行；导航目标接线保留。
    expect(panel).not.toContain('{navNotice && (')
    expect(panel).not.toContain('{notice && (')
    expect(panel).toContain('createCommitNavigationTarget')
    expect(panel).toContain('notice: showNavigationNotice')
    expect(panel).not.toContain('pendingSessionWaitersRef')
  })

  it('F5：同项目导航不再重复 chooseWorkspaceProject', () => {
    expect(read('panel.tsx')).toContain('if (!navigationProjectSwitches(projectId, projectIdRef.current)) return')
  })

  it('F6：open_board(view) 只 setView，不写 kanbanView 偏好', () => {
    const kanban = read('kanban.tsx')
    expect(kanban).toContain("setView(viewRequest.view === 'kanban' ? 'board' : 'list')")
  })

  it('F9：收件箱高亮会自动关闭 unreadOnly 过滤，并在 inbox 变化后重试滚动', () => {
    const inbox = read('inbox.tsx')
    expect(inbox).toContain('if (unreadOnly && highlightRow.read) setUnreadOnly(false)')
    expect(inbox).toContain('scrolledHighlightSeqRef')
  })
})
