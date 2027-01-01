// 跨设备字段在开源版下「只保留数据，不保留行为与界面」（代码审查 M1 / M2 / M3）。
//
// 存储层字段（handoffReadiness / lastExecutionDeviceId / executionState=handoff_pending）必须继续
// 读得进、写回不丢（见 legacy-data.test.ts）；但开源版没有任何界面或命令能写 / 清这些字段，
// 所以读它们的**行为与界面**必须一起去掉，否则旧票会永久无法派发、会话入口永久只读、
// 界面出现用户没有入口的跨设备文案。
//
// 本文件不 import 任何闭源模块；断言按 WORKBENCH_VARIANT 分支，私有版与开源版都真实执行。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Kanban } from '../client/kanban'
import { apply } from '../dsh/server'
import { sessionBridgePolicy } from '../src/domain/session-bridge'
import { WorkbenchService } from '../src/domain/service'
import { deriveRemoteExecutionStatus } from '../src/host/stop-status'
import { createStore } from '../src/store/json-store'
import { WORKBENCH_VARIANT } from '../src/variant'
import type { Project, Ticket, WorkflowDef } from '../src/domain/types'

const isOss = WORKBENCH_VARIANT === 'oss'

const flow: WorkflowDef = {
  templateId: 't-cross-device-legacy',
  name: '旧票流程',
  version: '1',
  steps: [{ id: 'dev', title: '开发', assigneeRole: 'developer' }],
  edges: [],
}

const readiness: NonNullable<Ticket['handoffReadiness']> = {
  handoffId: 'h1',
  sourceDeviceId: 'device-b',
  appliedAt: 1,
  checkedAt: 2,
  ready: false,
  blockers: [{ code: 'tool_missing', kind: 'tool', required: true, detail: '缺少 node' }],
  tools: [],
  secretKeys: [],
  secretKeysMissing: [],
  buildEnvKeys: [],
  warnings: [],
  repositories: [],
  deliveryConfigured: false,
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
const extraRoots: string[] = []

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-cross-device-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(flow)
})

afterEach(async () => {
  for (const extra of extraRoots.splice(0)) await rm(extra, { recursive: true, force: true })
  await rm(root, { recursive: true, force: true })
})

/** 建一张带完整版跨设备字段的旧票（字段直接写库，模拟从完整版迁过来的数据）。 */
async function legacyTicket(): Promise<{ projectId: string; ticketId: string }> {
  const project = await service.createProject({ name: 'P', defaultWorkflowId: flow.templateId })
  const ticket = await service.createTicket({ projectId: project.id, title: '旧票' })
  await store.update((state) => {
    const item = state.tickets.find((candidate) => candidate.id === ticket.id)
    if (!item) throw new Error('旧票不见了')
    item.executionDeviceId = 'device-a'
    item.lastExecutionDeviceId = 'device-b'
    item.executionState = 'handoff_pending'
    item.handoffReadiness = readiness
  })
  return { projectId: project.id, ticketId: ticket.id }
}

const boardTicket = (over: Partial<Ticket> = {}): Ticket => ({
  id: 't1',
  projectId: 'p1',
  number: 1,
  title: '旧票',
  description: '',
  status: 'dev',
  priority: 'none',
  workflowId: flow.templateId,
  workflowSteps: flow.steps,
  workflowEdges: flow.edges,
  labels: [],
  nodeSessions: {},
  version: 1,
  archived: false,
  createdAt: 1,
  updatedAt: 2,
  ...over,
})

describe('M1：接手环境未就绪不再拦派发', () => {
  it('queueDispatch：完整版 409；开源版照常排队', async () => {
    const { ticketId } = await legacyTicket()
    if (isOss) {
      const queued = await service.queueDispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' })
      expect(queued.queued).toBe(true)
      const state = (await service.read()).state
      expect(state.obligations?.some((item) => item.ticketId === ticketId && item.nodeId === 'dev')).toBe(true)
      // 字段本身仍然保留（只去行为）：写回后旧数据不丢。
      expect(state.tickets.find((item) => item.id === ticketId)?.handoffReadiness).toMatchObject({ ready: false })
    } else {
      await expect(service.queueDispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' }))
        .rejects.toMatchObject({ code: 'handoff_environment_not_ready' })
    }
  })

  it('dispatch：完整版 409；开源版不再被这条守卫拦住', async () => {
    const { ticketId } = await legacyTicket()
    const outcome = await service.dispatch({ ticketId, nodeId: 'dev', orchestratorSessionId: 'main-1' })
      .then(() => 'dispatched' as const, (error: unknown) => (error as { code?: string }).code ?? 'unknown')
    if (isOss) {
      expect(outcome).not.toBe('handoff_environment_not_ready')
    } else {
      expect(outcome).toBe('handoff_environment_not_ready')
    }
  })
})

describe('M2：移交标记不再把会话入口锁成只读', () => {
  it('sessionBridgePolicy：完整版 transferred 只读；开源版视作未移交', () => {
    const policy = sessionBridgePolicy({ executionDeviceId: 'device-b', lastExecutionDeviceId: 'device-b' }, 'device-b')
    if (isOss) {
      expect(policy).toEqual({ readOnly: false, transferred: false, remoteExecutor: false })
    } else {
      expect(policy).toMatchObject({ readOnly: true, transferred: true, reason: 'ticket_transferred' })
    }
  })

  it('宿主命令入口：旧移交票的会话控制命令在开源版不再 409 session_bridge_read_only', async () => {
    const hostRoot = await mkdtemp(join(tmpdir(), 'alflow-cross-device-host-'))
    extraRoots.push(hostRoot)
    type Route = { path: string; fetch(request: Request): Promise<Response> | Response }
    const routes = new Map<string, Route>()
    const ctx = {
      connection: {
        fetch: {
          register(route: Route) {
            routes.set(route.path, route)
          },
        },
      },
    }
    apply(ctx as never, { root: hostRoot })
    // 等内置模板异步灌入完成。
    await new Promise((resolve) => setTimeout(resolve, 50))

    const call = async (path: string, init?: RequestInit) => {
      const route = routes.get(path)
      if (!route) throw new Error(`路由未注册：${path}`)
      const response = await route.fetch(new Request(`http://localhost${path}`, init))
      return {
        status: response.status,
        body: (await response.json()) as { ok?: boolean; result?: unknown; error?: { code?: string }; revision?: number; state?: unknown },
      }
    }
    const post = (path: string, payload: unknown) => call(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })

    const project = await post('/api/alflow/command', { op: 'project.create', input: { name: '旧移交票' } })
    const projectId = (project.body.result as { id: string }).id
    // #161：新工作区零模板、面板导入必须带作用域；先在本项目作用域建一套流程再建票。
    const importedTemplate = await post('/api/alflow/command', {
      op: 'workflow.import',
      input: {
        templateId: 't-legacy-handoff',
        name: '旧移交票流程',
        version: '1',
        steps: [
          { id: 'spec', title: '需求', isStart: true, assigneeRole: 'developer' },
          { id: 'impl', title: '实现', assigneeRole: 'developer' },
        ],
        edges: [{ from: 'spec', to: 'impl' }, { from: 'impl', to: 'done' }],
        completionModes: [{ id: 'done', name: '已完成' }],
        projectId,
      },
    })
    expect(importedTemplate.body.ok).toBe(true)
    // 面板导入只建模板；登记为项目默认后才能用它建票（与工具层 alflow_import_workflow + setDefault 同口径）。
    const registered = await post('/api/alflow/command', {
      op: 'project.workflows',
      input: { projectId, workflowIds: ['t-legacy-handoff'], defaultWorkflowId: 't-legacy-handoff' },
    })
    expect(registered.body.ok).toBe(true)
    const created = await post('/api/alflow/command', { op: 'ticket.create', input: { projectId, title: '旧移交票', actor: 'user' } })
    const ticketId = (created.body.result as { id: string }).id

    // 写入完整版留下的移交字段（与 host.test.ts 同一手法：导出 → 改字段 → store.import）。
    const exported = await call('/api/alflow/export')
    const state = exported.body.state as { tickets: Array<Record<string, unknown>> }
    const item = state.tickets.find((candidate) => candidate.id === ticketId)
    if (!item) throw new Error('票不见了')
    item.executionDeviceId = 'device-b'
    item.lastExecutionDeviceId = 'device-b'
    const imported = await post('/api/alflow/command', { op: 'store.import', input: { revision: exported.body.revision, state } })
    expect(imported.body.ok).toBe(true)

    const denied = await post('/api/alflow/command', { op: 'ticket.setMode', input: { ticketId, mode: 'default' } })
    const code = denied.body.error?.code
    if (isOss) {
      expect(code).not.toBe('session_bridge_read_only')
    } else {
      expect(denied.status).toBe(409)
      expect(code).toBe('session_bridge_read_only')
    }
  })
})

describe('M3：界面不再出现跨设备概念', () => {
  it('执行状态：完整版给「等待接手」；开源版不再出现这个徽标', () => {
    const ticket = boardTicket({ executionDeviceId: 'device-a', executionState: 'handoff_pending' })
    const status = deriveRemoteExecutionStatus({ ticket, deviceName: 'Mac A' })
    if (isOss) {
      expect(status).toBeUndefined()
    } else {
      expect(status).toMatchObject({ label: '等待接手' })
      expect(status?.detail).toContain('预留')
    }
  })

  it('看板卡片：完整版渲染「执行设备：…」；开源版不再渲染', () => {
    const project = {
      id: 'p1',
      name: 'P',
      defaultWorkflowId: flow.templateId,
      workflowIds: [flow.templateId],
      createdAt: 1,
      archived: false,
    } as Project
    const html = renderToStaticMarkup(React.createElement(Kanban, {
      tickets: [boardTicket({ executionDeviceId: 'device-a' })],
      workflows: [flow],
      project,
      selectedId: '',
      onSelect: () => undefined,
      onMove: () => undefined,
      deviceNames: { 'device-a': 'Mac A' },
    }))
    if (isOss) {
      expect(html).not.toContain('执行设备')
    } else {
      expect(html).toContain('执行设备：Mac A')
    }
  })
})
