// #163：项目自动化会话身份 + 16 工具 allowlist（#142 owner 模型下重落）。
// 覆盖 PRD §7 B-03–B-09 / B-13 / B-14：登记、两层 allowlist、项目范围、owner 不变量、审计、list_projects。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore, sanitizeStore } from '../src/store/json-store'
import {
  automationSessionFor,
  automationSessionIds,
  automationSessionLabel,
  WorkbenchService,
} from '../src/domain/service'
import {
  ALFLOW_TOOLS,
  AUTOMATION_ALLOWED_TOOLS,
  automationAncestorOf,
  automationScopeOf,
  automationSessionRegistrationConflict,
  createLiveMainSessionSet,
  registerAlflowTools,
  syncAutomationSessions,
  type GuardExecution,
  type ToolRuntimeLike,
} from '../src/tools'
import { automationSessionIdProblem, readProjectAutomations, type ScheduleCatalogEntryLike } from '../src/host/automation'
import { WORKBENCH_VARIANT } from '../src/variant'
import type { WorkflowDef } from '../src/domain/types'

type AnyTool = { name: string; description: string; execute(args: any, exec: any): Promise<any> }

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

// 真实形 session-<uuid>：审计标签取 uuid 段前 8 位（shortSessionId）。
const S = 'session-a1b2c3d4-0000-4000-8000-000000000069'
const S2 = 'session-b2c3d4e5-0000-4000-8000-000000000069'
const ACTOR = '项目自动化会话 a1b2c3d4'
const OWNER1 = 'session-99990001-0000-4000-8000-000000000069'
const OWNER2 = 'session-99990002-0000-4000-8000-000000000069'

const flow: WorkflowDef = {
  templateId: 't-auto',
  name: '自动化测试流程',
  version: '1',
  steps: [
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'release-wait', title: '待发版', awaitingRelease: true },
  ],
  edges: [{ from: 'dev', to: 'release-wait' }],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let tools: FakeTools
let automationSessions: Map<string, string>
let mainSessions: ReturnType<typeof createLiveMainSessionSet>
let catalog: ScheduleCatalogEntryLike[]
let initiatorId: string | undefined
let agentParents: Map<string, string>
let agentShapes: Map<string, unknown>
let liveAgents: Set<string>
let host: { get(name: string): unknown }
let p1: string
let p2: string
let ownerTicket1: string
let ownerTicket2: string

const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })
const ptcExec = (sessionId?: string) => ({
  parent: { tool: 'run_code' },
  signal: new AbortController().signal,
  ...(sessionId ? {} : {}),
})
const tool = (name: string) => {
  const t = tools.registered.get(name)
  if (!t) throw new Error(`tool not registered: ${name}`)
  return t
}
const readState = async () => (await service.read()).state
const guardReason = (name: string, sessionId = S) => tools.guardFn!({ name, agent: { sessionId } })
const makeTicket = (projectId: string, title: string, creatorSessionId?: string) =>
  service.createTicket({ projectId, title, ...(creatorSessionId ? { creatorSessionId } : {}) })

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-automation-session-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(flow)
  p1 = (await service.createProject({ name: 'P1', defaultWorkflowId: 't-auto' })).id
  p2 = (await service.createProject({ name: 'P2', defaultWorkflowId: 't-auto' })).id
  // owner 模型：#142 一票绑定一会话——建票即 owner（不再有项目级 main）。
  ownerTicket1 = (await makeTicket(p1, 'P1 owner ticket', OWNER1)).id
  ownerTicket2 = (await makeTicket(p2, 'P2 owner ticket', OWNER2)).id
  catalog = [{ id: 'sch-1', title: '每小时巡检', target: { kind: 'new_once', sessionId: S } }]
  initiatorId = undefined
  agentParents = new Map()
  agentShapes = new Map()
  liveAgents = new Set()
  host = {
    get(name: string) {
      if (name === 'schedule') return { catalog: async () => catalog }
      if (name === 'agents') {
        const agentOf = (id: string) => {
          if (agentShapes.has(id)) return agentShapes.get(id)
          const parent = agentParents.get(id)
          if (!parent) {
            return liveAgents.has(id)
              ? { id, status: 'running', steer() {}, followup() {}, session: { id, header: { id, origin: 'user' } } }
              : undefined
          }
          return {
            id,
            status: 'running',
            steer() {},
            followup() {},
            session: { id, header: { id, origin: 'subagent', parentSession: parent } },
          }
        }
        return {
          get: agentOf,
          currentInitiator: () =>
            initiatorId
              ? (agentOf(initiatorId) ?? { id: initiatorId, status: 'running', steer() {}, followup() {} })
              : undefined,
        }
      }
      return undefined
    },
  }
  automationSessions = new Map()
  mainSessions = createLiveMainSessionSet()
  mainSessions.sync((await service.snapshot()).state)
  tools = new FakeTools()
  registerAlflowTools(tools, service, mainSessions, host, { automationSessions })
  syncAutomationSessions(automationSessions, (await service.snapshot()).state)
  // #163：唯一登记写入路径按 PRD §4.4 走 service（宿主命令 automation.bind 调它）；alflow_bind_automation 已 host-confirm-only。
  await service.setProjectAutomation({ projectId: p1, scheduleId: 'sch-1', sessionId: S, actor: 'user' })
  syncAutomationSessions(automationSessions, (await service.snapshot()).state)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

describe('A 身份与登记（B-03）', () => {
  it('A1 setProjectAutomation 显式 sessionId：落 store、活动带短 id；readProjectAutomations 返回登记状态', async () => {
    const state = await readState()
    const project = state.projects.find((p) => p.id === p1)!
    expect(project.automations?.find((a) => a.scheduleId === 'sch-1')?.sessionId).toBe(S)
    expect(automationSessionFor(state, S)).toBe(p1)
    expect(automationSessionIds(state).has(S)).toBe(true)
    const view = await readProjectAutomations(host, project)
    const item = view.automations.find((a) => a.id === 'sch-1')!
    expect(item.sessionId).toBe(S)
    expect(item.sessionRegistered).toBe(true)
    expect(item.sessionPending).toBe(false)
    expect(item.targetSessionId).toBe(S)
    expect(project.automations?.find((a) => a.scheduleId === 'sch-1')?.title).toBeUndefined()
  })

  it('A2 落盘 / sanitizeStore 往返后保留 sessionId', async () => {
    const { state } = await service.snapshot()
    const sanitized = sanitizeStore(JSON.parse(JSON.stringify(state)))
    expect(automationSessionFor(sanitized, S)).toBe(p1)
  })

  it('A3 同一 scheduleId 再绑定且不传 sessionId → 旧 sessionId 保留（只改 workflowId 不丢身份）', async () => {
    await service.setProjectAutomation({ projectId: p1, scheduleId: 'sch-1', workflowId: 't-auto' })
    const state = await readState()
    expect(state.projects.find((p) => p.id === p1)!.automations!.find((a) => a.scheduleId === 'sch-1')!.sessionId).toBe(S)
  })

  it('A4 sessionId="" 只清空（绑定保留）；remove=true 连条目一起删除', async () => {
    await service.setProjectAutomation({ projectId: p1, scheduleId: 'sch-1', sessionId: '' })
    let project = (await readState()).projects.find((p) => p.id === p1)!
    expect(project.automations).toHaveLength(1)
    expect(project.automations?.[0]?.sessionId).toBeUndefined()
    expect(automationSessionFor(await readState(), S)).toBeUndefined()
    await service.setProjectAutomation({ projectId: p1, scheduleId: 'sch-1', sessionId: S })
    await service.setProjectAutomation({ projectId: p1, scheduleId: 'sch-1', remove: true })
    project = (await readState()).projects.find((p) => p.id === p1)!
    expect(project.automations).toBeUndefined()
  })

  it('A5 冲突：票 owner（含 sessionAliases）/ 节点子代理 / 别的项目已登记 / 调用方自己 → 422 automation_session_conflict，store 不变', async () => {
    await store.update((state) => {
      const t = state.tickets.find((x) => x.id === ownerTicket1)!
      t.sessionAliases = ['session-aaaa0001-0000-4000-8000-000000000069']
      t.nodeSessions = {
        'dev': { round: 1, agentName: 'developer', sessionId: 'session-bbbb0001-0000-4000-8000-000000000069', startedAt: 1, state: 'running' },
      }
    })
    for (const bad of [OWNER1, 'session-aaaa0001-0000-4000-8000-000000000069', 'session-bbbb0001-0000-4000-8000-000000000069']) {
      await expect(
        service.setProjectAutomation({ projectId: p1, scheduleId: 'sch-2', sessionId: bad }),
      ).rejects.toMatchObject({ code: 'automation_session_conflict' })
    }
    // 别的项目已登记 S2 → 冲突
    await service.setProjectAutomation({ projectId: p2, scheduleId: 'sch-p2', sessionId: S2 })
    await expect(
      service.setProjectAutomation({ projectId: p1, scheduleId: 'sch-2', sessionId: S2 }),
    ).rejects.toMatchObject({ code: 'automation_session_conflict' })
    // 调用方自己
    await expect(
      service.setProjectAutomation({ projectId: p1, scheduleId: 'sch-2', sessionId: OWNER1, actorSessionId: OWNER1 }),
    ).rejects.toMatchObject({ code: 'automation_session_conflict' })
    const state = await readState()
    expect(state.projects.find((p) => p.id === p1)!.automations!.filter((a) => a.scheduleId === 'sch-2')).toHaveLength(0)
  })

  it('A6 非字符串 sessionId → 422 invalid_session_id；调用方自己登记 → conflict', async () => {
    await expect(
      service.setProjectAutomation({ projectId: p1, scheduleId: 'sch-1', sessionId: 12345 as unknown as string }),
    ).rejects.toMatchObject({ code: 'invalid_session_id' })
    await expect(
      service.setProjectAutomation({ projectId: p1, scheduleId: 'sch-9', sessionId: OWNER1, actorSessionId: OWNER1 }),
    ).rejects.toMatchObject({ code: 'automation_session_conflict' })
  })

  it('A7 同一项目另一条绑定持有该会话 → 移到本条（换 schedule 替换，不报冲突）', async () => {
    await service.setProjectAutomation({ projectId: p1, scheduleId: 'sch-2', sessionId: S })
    const project = (await readState()).projects.find((p) => p.id === p1)!
    expect(project.automations!.find((a) => a.scheduleId === 'sch-1')?.sessionId).toBeUndefined()
    expect(project.automations!.find((a) => a.scheduleId === 'sch-2')?.sessionId).toBe(S)
  })

  it('A8 登记 id 形态校验：目录一致 / 不一致 / 冷态同形 / live / 认不出', () => {
    const entries: ScheduleCatalogEntryLike[] = [{ id: 'sch-1', target: { kind: 'new_once', sessionId: S } }]
    expect(automationSessionIdProblem(entries, 'sch-1', S, false)).toBeUndefined()
    expect(automationSessionIdProblem(entries, 'sch-1', S2, false)?.code).toBe('automation_session_mismatch')
    expect(automationSessionIdProblem(entries, 'other', 'session-cccc0001-0000-4000-8000-000000000069', false)).toBeUndefined()
    expect(automationSessionIdProblem(entries, 'other', 'session-cccc0001-0000-4000-8000-000000000069', true)).toBeUndefined()
    expect(automationSessionIdProblem(entries, 'other', 'not-a-session', false)?.code).toBe('automation_session_unverifiable')
    expect(automationSessionIdProblem(undefined, 'other', 'not-a-session', false)?.code).toBe('automation_session_unverifiable')
    expect(automationSessionIdProblem(undefined, 'other', 'not-a-session', true)).toBeUndefined()
  })

  it('A9 alflow_bind_automation 按 #161 直写本工作区项目（不再 host-confirm）；自动化会话仍不能调用', async () => {
    const r = await tool('alflow_bind_automation').execute({ projectId: p1, scheduleId: 'sch-1', sessionId: S }, exec(OWNER1))
    expect(r.ok).toBe(true)
    const project = (await readState()).projects.find((p) => p.id === p1)!
    expect(project.automations?.find((a) => a.scheduleId === 'sch-1')?.sessionId).toBe(S)
    const r2 = await tool('alflow_bind_automation').execute({ projectId: p1, scheduleId: 'sch-1' }, exec(S))
    expect(r2.error.code).toBe('automation_tool_denied')
  })

  it('A10 登记 / 清空后 guard 快路径立即跟随（同步函数）', async () => {
    expect(automationSessions.get(S)).toBe(p1)
    await service.setProjectAutomation({ projectId: p1, scheduleId: 'sch-1', sessionId: '' })
    syncAutomationSessions(automationSessions, (await service.snapshot()).state)
    expect(automationSessions.has(S)).toBe(false)
  })
})

describe('B 两层 allowlist（B-04 / B-05）', () => {
  it('B1 allowlist 恰好 16 个（开源版 15 个），全部在 ALFLOW_TOOLS；open_ticket_session 恰一次', () => {
    // 开源版摘除同步状态工具（@oss-exclude）→ 正确值为 15；完整版仍精确断言 16。
    expect(AUTOMATION_ALLOWED_TOOLS.size).toBe(WORKBENCH_VARIANT === 'oss' ? 15 : 16)
    for (const name of AUTOMATION_ALLOWED_TOOLS) expect(ALFLOW_TOOLS).toContain(name)
    expect(ALFLOW_TOOLS.filter((n) => n === 'alflow_open_ticket_session')).toHaveLength(1)
  })

  it('B2 guard 拒绝 allowlist 之外的代表工具（在 OPEN_TO_ALL 旁路之前），含工具名与 automation_tool_denied', () => {
    const denied = [
      'alflow_claim_ticket', 'alflow_create_subtask', 'alflow_move_ticket', 'alflow_dispatch',
      'alflow_record_result', 'alflow_record_activity', 'alflow_merge', 'alflow_commit_worktree',
      'alflow_deploy_preview', 'alflow_create_project', 'alflow_ask_user', 'alflow_update_ticket',
      'alflow_list_automations', 'alflow_set_project_workflows', 'alflow_acquire_env',
    ]
    for (const name of denied) {
      const reason = guardReason(name)
      expect(reason, name).toContain('automation_tool_denied')
      expect(reason, name).toContain(name)
    }
  })

  it('B3 guard 对 16 个 allowlist 工具全部放行（含 OPEN_TO_ALL 与非 OPEN_TO_ALL）', () => {
    for (const name of AUTOMATION_ALLOWED_TOOLS) expect(guardReason(name), name).toBeUndefined()
  })

  it('B4 execute 层权威：绕过 guard 直接 execute 非 allowlist 工具 → automation_tool_denied，零副作用', async () => {
    for (const name of ['alflow_claim_ticket', 'alflow_create_subtask', 'alflow_update_ticket', 'alflow_record_activity', 'alflow_bind_automation']) {
      const r = await tool(name).execute({ ticketId: ownerTicket1, title: 'x', text: 'y', kind: 'note', body: 'z', projectId: p1, name: 'n' }, exec(S))
      expect(r.ok, name).toBe(false)
      expect(r.error.code, name).toBe('automation_tool_denied')
    }
    const state = await readState()
    expect(state.tickets.find((t) => t.id === ownerTicket1)!.title).toBe('P1 owner ticket')
  })

  it('B5 PTC 形状（exec 只带 parent）：按 currentInitiator 解析出 S，越权仍被拒', async () => {
    initiatorId = S
    const denied = await tool('alflow_create_subtask').execute({ parentTicketId: ownerTicket1, title: 'x' }, ptcExec())
    expect(denied.error.code).toBe('automation_tool_denied')
    // 本项目的 create_ticket 仍放行到 execute（PTC 不绕过范围）
    const ok = await tool('alflow_create_ticket').execute(
      { projectId: p1, title: 'PTC 建票', route: { uiDesign: false, devKind: 'backend' }, autoDispatch: true },
      ptcExec(),
    )
    expect(ok.ok).toBe(true)
    expect(ok.ticket.sessionId).toBeUndefined()
    expect(ok.ticket.creatorSessionId).toBe(S)
  })

  it('B6 派生的未登记子代理继承同一 allowlist + 绑定项目范围', async () => {
    const child = 'session-dddd0001-0000-4000-8000-000000000069'
    agentParents.set(child, S)
    initiatorId = child
    expect(guardReason('alflow_move_ticket', child)).toContain('automation_tool_denied')
    const denied = await tool('alflow_create_ticket').execute(
      { projectId: p2, title: '跨项目', route: { uiDesign: false, devKind: 'backend' } },
      ptcExec(),
    )
    expect(denied.error.code).toBe('automation_project_mismatch')
    const ok = await tool('alflow_create_ticket').execute(
      { projectId: p1, title: '派生建票', route: { uiDesign: false, devKind: 'backend' } },
      ptcExec(),
    )
    expect(ok.ok).toBe(true)
    expect(ok.ticket.creatorSessionId).toBe(S)
    const direct = await tool('alflow_update_ticket').execute({ ticketId: ownerTicket1, title: 'x' }, ptcExec())
    expect(direct.error.code).toBe('automation_tool_denied')
  })

  it('B7 解除登记后不再命中自动化规则；陈旧 map 下 execute 仍按 store 拒绝（fail-closed）', async () => {
    const prevMap = new Map(automationSessions)
    await service.setProjectAutomation({ projectId: p1, scheduleId: 'sch-1', sessionId: '' })
    // 未刷新快路径（陈旧 map）：非 allowlist 工具→ guard / execute 仍拒绝
    expect(guardReason('alflow_update_ticket')).toContain('automation_tool_denied')
    const stale = await tool('alflow_update_ticket').execute({ ticketId: ownerTicket1, title: 'x' }, exec(S))
    expect(stale.error.code).toBe('automation_tool_denied')
    // 刷新后按普通会话 #142 权限：guard 放行，非 owner 由 handler 拒绝（ticket_not_owner）
    syncAutomationSessions(automationSessions, (await service.snapshot()).state)
    expect(guardReason('alflow_update_ticket')).toBeUndefined()
    const asNormal = await tool('alflow_update_ticket').execute({ ticketId: ownerTicket1, title: 'x' }, exec(S))
    expect(asNormal.error.code).toBe('ticket_not_owner')
    expect(prevMap.get(S)).toBe(p1)
  })
})

describe('C 项目范围与写语义（B-06 / B-08 / B-09）', () => {
  it('C1 自动化在绑定项目建票：owner 为空、creator=自动化、不自动派发、无工作项、返回 ownerPending；actor 标签', async () => {
    const r = await tool('alflow_create_ticket').execute(
      { projectId: p1, title: '自动巡检票', route: { uiDesign: false, devKind: 'backend' }, autoDispatch: true },
      exec(S),
    )
    expect(r.ok).toBe(true)
    expect(r.ownerPending).toBe(true)
    expect(r.note).toContain('alflow_open_ticket_session')
    const t = r.ticket
    expect(t.sessionId).toBeUndefined()
    expect(t.sessionAliases).toBeUndefined()
    expect(t.creatorSessionId).toBe(S)
    expect(t.autoDispatch).toBe(false)
    const state = await readState()
    const obligations = (state.obligations ?? []).filter((o) => o.ticketId === t.id)
    expect(obligations).toHaveLength(0)
    const created = state.activities.find((a) => a.ticketId === t.id && a.type === 'created')!
    expect(created.actor).toBe(ACTOR)
  })

  it('C2 自动化建票跨项目 → automation_project_mismatch，不建票', async () => {
    const before = (await readState()).tickets.length
    const r = await tool('alflow_create_ticket').execute(
      { projectId: p2, title: '跨项目', route: { uiDesign: false, devKind: 'backend' } },
      exec(S),
    )
    expect(r.error.code).toBe('automation_project_mismatch')
    expect((await readState()).tickets.length).toBe(before)
  })

  it('C3 自动化建票缺 route → 422 route_required，不建票', async () => {
    const before = (await readState()).tickets.length
    const r = await tool('alflow_create_ticket').execute({ projectId: p1, title: '缺路线' }, exec(S))
    expect(r.error.code).toBe('route_required')
    expect((await readState()).tickets.length).toBe(before)
  })

  it('C4 普通会话建票仍即 owner 且生成 dispatch 工作项（回归）', async () => {
    const r = await tool('alflow_create_ticket').execute(
      { projectId: p1, title: '普通票', route: { uiDesign: false, devKind: 'backend' } },
      exec(OWNER1),
    )
    expect(r.ok).toBe(true)
    expect(r.ticket.sessionId).toBe(OWNER1)
    expect(r.ticket.creatorSessionId).toBe(OWNER1)
    expect(r.ownerPending).toBeUndefined()
    const state = await readState()
    const obligations = (state.obligations ?? []).filter((o) => o.ticketId === r.ticket.id)
    expect(obligations.some((o) => o.kind === 'dispatch' || o.kind === 'held')).toBe(true)
    expect(state.activities.find((a) => a.ticketId === r.ticket.id && a.type === 'created')!.actor).toBe('main')
  })

  it('C5 追评：绑定项目成功（含 done / cancelled）；别的项目拒绝；actor / actorSessionId 为自动化', async () => {
    await store.update((state) => {
      state.tickets.find((t) => t.id === ownerTicket1)!.status = 'done'
    })
    const ok = await tool('alflow_comment').execute({ ticketId: ownerTicket1, text: '巡检追评' }, exec(S))
    expect(ok.ok).toBe(true)
    expect(ok.activity.actor).toBe(ACTOR)
    expect(ok.activity.actorSessionId).toBe(S)
    const denied = await tool('alflow_comment').execute({ ticketId: ownerTicket2, text: '跨项目' }, exec(S))
    expect(denied.error.code).toBe('automation_project_mismatch')
    const missing = await tool('alflow_comment').execute({ ticketId: 'missing', text: 'x' }, exec(S))
    expect(missing.error.code).toBe('ticket_not_found')
  })

  it('C6 留言：绑定项目成功且 inbox actor 为自动化标签；别的项目拒绝', async () => {
    const ok = await tool('alflow_notify_user').execute(
      { ticketId: ownerTicket1, title: '巡检发现', message: '请查看', kind: 'info' },
      exec(S),
    )
    expect(ok.ok).toBe(true)
    expect(ok.inbox.actor).toBe(ACTOR)
    expect(ok.inbox.actorSessionId).toBe(S)
    const denied = await tool('alflow_notify_user').execute(
      { ticketId: ownerTicket2, title: '巡检发现', message: '请查看', kind: 'info' },
      exec(S),
    )
    expect(denied.error.code).toBe('automation_project_mismatch')
  })

  it('C7 list_pending_results / orchestration_snapshot：缺省限定绑定项目；显式别的项目拒绝', async () => {
    const pendingDefault = await tool('alflow_list_pending_results').execute({}, exec(S))
    expect(pendingDefault.ok).toBe(true)
    const pendingOther = await tool('alflow_list_pending_results').execute({ projectId: p2 }, exec(S))
    expect(pendingOther.error.code).toBe('automation_project_mismatch')
    const snapDefault = await tool('alflow_orchestration_snapshot').execute({}, exec(S))
    expect(snapDefault.ok).toBe(true)
    const snapOther = await tool('alflow_orchestration_snapshot').execute({ projectId: p2 }, exec(S))
    expect(snapOther.error.code).toBe('automation_project_mismatch')
  })

  it('C8 query_events：必须带绑定项目的 ticketId；不带 / 别的项目 → automation_project_mismatch', async () => {
    const none = await tool('alflow_query_events').execute({}, exec(S))
    expect(none.error.code).toBe('automation_project_mismatch')
    const other = await tool('alflow_query_events').execute({ ticketId: ownerTicket2 }, exec(S))
    expect(other.error.code).toBe('automation_project_mismatch')
    const ok = await tool('alflow_query_events').execute({ ticketId: ownerTicket1 }, exec(S))
    expect(ok.ok).toBe(true)
  })
})

describe('D owner 不变量与审计（B-07 / B-14）', () => {
  it('D1 bindSession / rebindTicket 对自动化会话 422 automation_session', async () => {
    await expect(service.bindSession(ownerTicket1, S, { hostAuthorized: true })).rejects.toMatchObject({ code: 'automation_session' })
    await expect(service.rebindTicket(ownerTicket1, S)).rejects.toMatchObject({ code: 'automation_session' })
    const t = (await readState()).tickets.find((x) => x.id === ownerTicket1)!
    expect(t.sessionId).toBe(OWNER1)
  })

  it('D2 orchestratorSessionIds 永不收录自动化会话（即使历史数据把它挂在 ticket.sessionId）', async () => {
    await store.update((state) => {
      state.tickets.find((t) => t.id === ownerTicket1)!.sessionId = S
    })
    const { orchestratorSessionIds } = await import('../src/tools')
    const ids = orchestratorSessionIds(await readState())
    expect(ids.has(S)).toBe(false)
  })

  it('D3 callerOriginInState 对自动化会话 403 automation_scope_denied（assertProjectCaller）', async () => {
    await expect(service.assertProjectCaller(p1, S, 'workflow')).rejects.toMatchObject({ code: 'automation_scope_denied' })
    await expect(service.assertProjectCaller(p1, S, 'automation')).rejects.toMatchObject({ code: 'automation_scope_denied' })
  })

  it('D4 actor 标签：真实形 session-<uuid> 取 uuid 段前 8 位；普通 owner 仍是 main', async () => {
    expect(automationSessionLabel(S)).toBe(ACTOR)
    const normal = await service.comment(ownerTicket1, 'owner of ticket', 'main', OWNER1)
    expect(normal.actor).toBe('main')
  })

  it('D5 自动化会话 + 历史 ticket owner 数据：open_ticket_session / rebind 不会让自动化成为 owner（registration 冲突已挡）', async () => {
    await store.update((state) => {
      state.tickets.find((t) => t.id === ownerTicket2)!.sessionId = S
    })
    // 登记 helper 同口径：任何票 owner 都算冲突
    expect(automationSessionRegistrationConflict(await readState(), p2, S)).toBe(true)
    // bindSession 拒绝自动化；即使目标票被手动改成 S，其它票绑定检查仍拒绝
    await expect(service.bindSession(ownerTicket2, S)).rejects.toMatchObject({ code: 'automation_session' })
  })
})

describe('E list_projects 与派生身份 helper（B-13 / §4.8 导出）', () => {
  it('E1 每个项目带 workflowIds（默认流程在前、去重）与 defaultWorkflowId；普通 owner 行为不变', async () => {
    const r = await tool('alflow_list_projects').execute({}, exec(OWNER1))
    expect(r.ok).toBe(true)
    for (const p of r.projects) {
      expect(Array.isArray(p.workflowIds)).toBe(true)
      expect(p.workflowIds[0]).toBe(p.defaultWorkflowId)
      expect(p.defaultWorkflowId).toBe('t-auto')
    }
    expect(r.currentTicket?.id).toBe(ownerTicket1)
    expect(r.automation).toBeUndefined()
    expect(r.projects.find((p: any) => p.id === p1).current).toBe(true)
  })

  it('E2 自动化会话：绑定项目 current=true、顶层 automation 自检、无 currentTicket（建票后也是）', async () => {
    const created = await tool('alflow_create_ticket').execute(
      { projectId: p1, title: '自检票', route: { uiDesign: false, devKind: 'backend' } },
      exec(S),
    )
    expect(created.ok).toBe(true)
    const r = await tool('alflow_list_projects').execute({}, exec(S))
    expect(r.automation).toEqual({ projectId: p1, scheduleIds: ['sch-1'] })
    expect(r.currentTicket).toBeUndefined()
    expect(r.projects.find((p: any) => p.id === p1).current).toBe(true)
    expect(r.projects.find((p: any) => p.id === p2).current).toBe(false)
  })

  it('E3 导出 helper：根会话传播（四形状父链 / nodeRound 豁免）与冲突 helper', async () => {
    const state = await readState()
    expect(automationScopeOf(state, host, S)?.projectId).toBe(p1)
    const child = 'session-eeee0001-0000-4000-8000-000000000069'
    // 形状：agent.header.parentSession（alflowVisibilityFacts 兜底）
    agentShapes.set(child, { id: child, session: { id: child, header: { id: child } }, header: { parentSession: S } })
    expect(automationAncestorOf(host, child, (id) => !!automationSessionFor(state, id))).toBe(S)
    expect(automationScopeOf(state, host, child)?.inherited).toBe(true)
    expect(automationScopeOf(state, host, child, true)).toBeUndefined()
    expect(automationScopeOf(state, host, OWNER1)).toBeUndefined()
  })
})
