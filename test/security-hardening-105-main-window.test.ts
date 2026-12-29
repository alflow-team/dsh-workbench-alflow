// #105 安全审查 r1 B1：换 main 后旧 main 仍在 guard 内存集合 mainSessions 的窗口内，
// 不能被 record_deploy / record_merge / record_result / record_node_result / commit_worktree 当成 callerIsMain。
// 覆盖：真实 createLiveMainSessionSet + store.onChange 模拟「state 已换 main、内存尚未 resync」窗口；
// resync 完成后旧 main 仍按 ticket_caller_project_mismatch 拒绝（retired main）；并发换 main 的 store.update；
// 5 个工具 × {旧 main 原项目票, 另一个项目票} 零写入；真正未绑定 stranger 仍保留 #106 的 record_actor_unbound。
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { createLiveMainSessionSet, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { Ticket, WorkflowDef } from '../src/domain/types'

type AnyTool = { name: string; execute(args: any, exec: any): Promise<any> }

class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, AnyTool>()
  guardFn?: (execution: GuardExecution) => string | undefined
  register(definition: unknown) {
    const tool = definition as AnyTool
    this.registered.set(tool.name, tool)
  }
  guard(guard: (execution: GuardExecution) => string | undefined) {
    this.guardFn = guard
    return () => undefined
  }
}

const flow: WorkflowDef = {
  templateId: 't-h105-window',
  name: 'H105 窗口流程',
  version: '1',
  steps: [
    { id: 'dev', title: '开发' },
    { id: 'merge', title: '代码合并', opens_pr: true },
    { id: 'ship', title: '完成' },
  ],
  edges: [
    { from: 'dev', to: 'merge' },
    { from: 'merge', to: 'ship' },
  ],
}

const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })
const targetNames = ['record_deploy', 'record_merge', 'record_result', 'record_node_result', 'commit_worktree'] as const
type TargetName = (typeof targetNames)[number]

const argsFor = (name: TargetName, ticketId: string): Record<string, unknown> => {
  switch (name) {
    case 'record_deploy':
      return { ticketId, summary: '上线', rev: 'a'.repeat(40), artifactSha256: 'a'.repeat(64) }
    case 'record_merge':
      return { ticketId, commit: 'b'.repeat(40) }
    case 'record_result':
    case 'record_node_result':
      return { ticketId, nodeId: 'dev', status: 'completed', summary: 'x' }
    case 'commit_worktree':
      return { ticketId, message: 'x' }
  }
}

interface Fixture {
  root: string
  store: ReturnType<typeof createStore>
  service: WorkbenchService
  mainSessions: ReturnType<typeof createLiveMainSessionSet>
  tools: FakeTools
  projectC: string
  ticketA: Ticket
  ticketC: Ticket
  stateJson: () => Promise<string>
  switchMain: () => Promise<void>
  flushResync: () => Promise<void>
  tool: (name: string) => AnyTool
}

async function createFixture(options: { deferResync?: boolean } = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'alflow-hardening-105-window-'))
  const store = createStore(root)
  const service = new WorkbenchService(store)
  await service.importWorkflow(flow)
  const projectA = (await service.createProject({ name: 'A', defaultWorkflowId: flow.templateId })).id
  const projectC = (await service.createProject({ name: 'C', defaultWorkflowId: flow.templateId })).id
  await service.setMainSession(projectA, 'main-a', { hostAuthorized: true })
  await service.setMainSession(projectC, 'old-main-c', { hostAuthorized: true })
  const ticketA = await service.createTicket({ projectId: projectA, title: 'A 目标票' })
  const ticketC = await service.createTicket({ projectId: projectC, title: 'C 目标票' })
  // 旧 main 不是任何票的编排会话（票不再绑定它），换 main 后它与项目无任何状态关联。
  await store.update((state) => {
    for (const ticket of state.tickets) {
      delete (ticket as { sessionId?: string }).sessionId
      delete (ticket as { creatorSessionId?: string }).creatorSessionId
    }
  })
  // 预热：与宿主启动时一样，用状态重建 live 集合。
  const mainSessions = createLiveMainSessionSet()
  const resync = async () => mainSessions.sync((await service.read()).state)
  await resync()
  const pending: Array<() => Promise<void>> = []
  store.onChange(() => {
    if (options.deferResync) pending.push(resync)
    else void resync()
  })
  const tools = new FakeTools()
  registerAlflowTools(tools, service, mainSessions)
  return {
    root,
    store,
    service,
    mainSessions,
    tools,
    projectC,
    ticketA,
    ticketC,
    stateJson: async () => JSON.stringify((await service.read()).state),
    // 状态切到新 main（触发 onChange）；deferResync=true 时模拟「onChange 的异步 resync 尚未完成」的窗口。
    switchMain: async () => {
      await service.setMainSession(projectC, 'new-main-c', { hostAuthorized: true })
    },
    flushResync: async () => {
      while (pending.length) await pending.shift()!()
    },
    tool: (name: string) => {
      const t = tools.registered.get(name)
      if (!t) throw new Error(`tool not registered: ${name}`)
      return t
    },
  }
}

let fixture: Fixture | undefined

afterEach(async () => {
  if (fixture) {
    await rm(fixture.root, { recursive: true, force: true })
    fixture = undefined
  }
})

describe('#105 B1：换 main 窗口（state 已换、mainSessions 尚未 resync）', () => {
  for (const name of targetNames) {
    for (const target of ['A', 'C'] as const) {
      it(`${name} → ${target} 票：ticket_caller_project_mismatch 且零写入`, async () => {
        fixture = await createFixture({ deferResync: true })
        const fx = fixture
        await fx.switchMain()
        // 窗口真实存在：state 已认新 main，内存集合仍认旧 main。
        expect(fx.mainSessions.has('old-main-c')).toBe(true)
        const ticketId = target === 'A' ? fx.ticketA.id : fx.ticketC.id
        const before = await fx.stateJson()
        const r = await fx.tool(`alflow_${name}`).execute(argsFor(name, ticketId), exec('old-main-c'))
        expect(r).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
        expect(await fx.stateJson()).toBe(before)
      })
    }
  }
})

describe('#105 B1：resync 完成后旧 main（已退出 main 身份）仍被拒', () => {
  for (const name of targetNames) {
    for (const target of ['A', 'C'] as const) {
      it(`${name} → ${target} 票：ticket_caller_project_mismatch 且零写入`, async () => {
        fixture = await createFixture({ deferResync: true })
        const fx = fixture
        await fx.switchMain()
        await fx.flushResync()
        // resync 完成：guard 集合已不认旧 main。
        expect(fx.mainSessions.has('old-main-c')).toBe(false)
        const ticketId = target === 'A' ? fx.ticketA.id : fx.ticketC.id
        const before = await fx.stateJson()
        const r = await fx.tool(`alflow_${name}`).execute(argsFor(name, ticketId), exec('old-main-c'))
        expect(r).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
        expect(await fx.stateJson()).toBe(before)
      })
    }
  }
})

describe('#105 B1：宿主并发换 main 的 store.update 与工具调用交错', () => {
  for (const name of targetNames) {
    it(`${name}：旧 main 对另一个项目 A 的票被拒且不写 A 票`, async () => {
      fixture = await createFixture({ deferResync: false })
      const fx = fixture
      const beforeA = JSON.stringify((await fx.service.read()).state.tickets.find((t) => t.id === fx.ticketA.id))
      // 与安全审查探针同一时序：store.update 换 main 尚未落盘 / onChange resync 尚未完成时立即调用。
      const change = fx.store.update((state) => {
        const project = state.projects.find((p) => p.id === fx.projectC)!
        project.mainSessionId = 'new-main-c'
        if (project.mainLease) project.mainLease.sessionId = 'new-main-c'
      })
      const r = await fx.tool(`alflow_${name}`).execute(argsFor(name, fx.ticketA.id), exec('old-main-c'))
      await change
      expect(r).toMatchObject({ ok: false, error: { code: 'ticket_caller_project_mismatch' } })
      expect(JSON.stringify((await fx.service.read()).state.tickets.find((t) => t.id === fx.ticketA.id))).toBe(beforeA)
    })
  }
})

describe('#105 B1：归属分类边界', () => {
  it('旧 main 在窗口内 / resync 后都算 other-project；合法 main / 绑票会话仍是 target；真正未绑定会话仍 unrelated', async () => {
    fixture = await createFixture({ deferResync: true })
    const fx = fixture
    await fx.switchMain()
    // 窗口内：state 已换 main，但 live 集合仍认旧 main。
    expect(await fx.service.ticketCallerAssociation(fx.ticketA.id, 'old-main-c')).toBe('other-project')
    expect(await fx.service.ticketCallerAssociation(fx.ticketC.id, 'old-main-c')).toBe('other-project')
    // 合法调用方不回归：当前 main 仍然 target。
    expect(await fx.service.ticketCallerAssociation(fx.ticketA.id, 'main-a')).toBe('target')
    // 真正未绑定的 stranger（不在 live 集合、从未是 main）保留既有 unrelated / record_actor_unbound 语义。
    expect(await fx.service.ticketCallerAssociation(fx.ticketA.id, 'stranger')).toBe('unrelated')
    const denial = await fx.tool('alflow_record_result').execute(
      { ticketId: fx.ticketA.id, nodeId: 'dev', status: 'completed', summary: 'x' },
      exec('stranger'),
    )
    expect(denial).toMatchObject({ ok: false, error: { code: 'record_actor_unbound' } })
    await fx.flushResync()
    // resync 后旧 main 已不在 guard 集合，但仍是 retired main → 继续按 other-project 拒绝，不落到 record_actor_unbound。
    expect(fx.mainSessions.has('old-main-c')).toBe(false)
    expect(await fx.service.ticketCallerAssociation(fx.ticketA.id, 'old-main-c')).toBe('other-project')
    expect(await fx.service.ticketCallerAssociation(fx.ticketC.id, 'old-main-c')).toBe('other-project')
  })
})
