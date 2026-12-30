// 任务级上下文 + 子代理混合复用：brief/decision/feedback/openQuestion 写入、
// dispatch envelope 组装、reuseHint、bind 时识别复用、角色页面开关持久化。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { RoleRegistry } from '../src/roles/registry'
import { ALFLOW_TOOLS, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { WorkflowDef } from '../src/domain/types'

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
  templateId: 't-context',
  name: 'context flow',
  version: '1',
  steps: [
    { id: 'spec', title: '需求', gate: true, assigneeRole: 'developer', action: '写' },
    { id: 'review', title: '评审', assigneeRole: 'reviewer', action: '审' },
  ],
  edges: [{ from: 'spec', to: 'review', label: '通过', rules: '通过' }],
}

let root: string
let service: WorkbenchService
let tools: FakeTools
let ticketId: string

const exec = (sessionId = 'main-1') => ({ agent: { sessionId }, signal: new AbortController().signal })
const tool = (name: (typeof ALFLOW_TOOLS)[number]) => {
  const t = tools.registered.get(name)
  if (!t) throw new Error(`tool not registered: ${name}`)
  return t
}

const role = (id: string, newChildDefault: boolean) => ({
  role: id,
  label: id,
  description: '',
  aliases: [],
  isSystem: false,
  projectTypeId: 'software-development',
  systemPrompt: `role ${id}`,
  permissions: [],
  newChildDefault,
})

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-context-'))
  service = new WorkbenchService(createStore(root))
  await service.importWorkflow(flow)
  const project = await service.createProject({ name: 'P', defaultWorkflowId: 't-context' })
  const ticket = await service.createTicket({ projectId: project.id, title: '登录页', creatorSessionId: 'main-1' })
  ticketId = ticket.id
  service.setRoles({
    projectTypes: [],
    list: async () => [role('developer', false), role('reviewer', true)],
    get: async (id?: string) =>
      id === 'developer' ? role('developer', false) : id === 'reviewer' ? role('reviewer', true) : undefined,
  } as any)
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(['main-1']), undefined, {
    runtimeProbe: async () => ({
      capturedAt: 1,
      profileMode: 'legacy',
      installedVersion: '1.36.48',
      runningVersion: '1.36.47',
      profilePinOk: false,
      profilePinError: 'profile 依赖仍固定 1.30.5',
      reachable: true,
      source: 'probe',
    }),
  })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('updateTaskContext', () => {
  it('写入 brief / decision / feedback / openQuestion，brief 变化 revision +1', async () => {
    const t = await service.updateTaskContext(ticketId, {
      brief: { rawRequest: '原话', goal: '目标', constraints: ['不新增依赖'], definitionOfDone: '能跑通' },
      decision: { decision: '用方案 A', rationale: '更稳', rejectedAlternatives: ['方案 B'] },
      feedback: { text: '用户说不要改接口', nodeId: 'spec' },
      openQuestion: { question: '是否需要真机？', nodeId: 'spec', blocking: true },
    })
    expect(t.taskBrief).toMatchObject({
      rawRequest: '原话',
      goal: '目标',
      constraints: ['不新增依赖'],
      definitionOfDone: '能跑通',
      revision: 2,
    })
    expect(t.decisionLog?.[0]).toMatchObject({ decision: '用方案 A', rationale: '更稳', rejectedAlternatives: ['方案 B'] })
    expect(t.feedbackLog?.[0]).toMatchObject({ text: '用户说不要改接口', nodeId: 'spec' })
    expect(t.openQuestions?.[0]).toMatchObject({ question: '是否需要真机？', blocking: true })

    const qid = t.openQuestions![0]!.id
    const resolved = await service.updateTaskContext(ticketId, { resolveQuestion: { id: qid, answer: '需要' } })
    expect(resolved.openQuestions?.[0]).toMatchObject({ resolvedAt: expect.any(Number), answer: '需要' })
  })

  it('alflow_update_task_context 工具可写 brief', async () => {
    const r = await tool('alflow_update_task_context').execute(
      { ticketId, brief: { goal: '工具写入的目标' }, decision: { decision: '工具决策' } },
      exec('main-1'),
    )
    expect(r.ok).toBe(true)
    const { state } = await service.read()
    expect(state.tickets[0]?.taskBrief?.goal).toBe('工具写入的目标')
    expect(state.tickets[0]?.decisionLog?.[0]?.decision).toBe('工具决策')
  })

  it('runtime / evidence 写入 taskBrief，并随 dispatch envelope 下发', async () => {
    const t = await service.updateTaskContext(ticketId, {
      brief: {
        runtime: {
          capturedAt: 123,
          profileMode: 'legacy',
          installedVersion: '1.36.48',
          runningVersion: '1.36.47',
          profilePinOk: false,
          profilePinError: 'profile 依赖仍固定 1.30.5',
          reachable: true,
          source: 'probe',
        },
      },
      evidence: {
        claim: '实际加载版本 = 1.36.47',
        status: 'verified',
        source: 'runtime',
        detail: '日志：工作台 1.36.48 已写入磁盘，但当前仍在运行 1.36.47',
      },
    })
    expect(t.taskBrief?.runtime).toMatchObject({
      profileMode: 'legacy',
      installedVersion: '1.36.48',
      runningVersion: '1.36.47',
    })
    expect(t.taskBrief?.evidence?.[0]).toMatchObject({
      claim: '实际加载版本 = 1.36.47',
      status: 'verified',
    })

    const d = await service.dispatch({ ticketId, nodeId: 'spec' })
    expect(d.task.context.brief?.runtime).toMatchObject({ profileMode: 'legacy' })
    expect(d.task.context.brief?.evidence?.[0]).toMatchObject({ status: 'verified' })
  })

  it('alflow_update_task_context 工具可写 runtime / evidence', async () => {
    const r = await tool('alflow_update_task_context').execute(
      {
        ticketId,
        runtime: {
          capturedAt: 1,
          profileMode: 'generation',
          installedVersion: '1.36.63',
          runningVersion: '1.36.63',
          reachable: true,
        },
        evidence: { claim: '实际加载 1.36.63', status: 'verified', source: 'runtime' },
      },
      exec('main-1'),
    )
    expect(r.ok).toBe(true)
    const { state } = await service.read()
    expect(state.tickets[0]?.taskBrief?.runtime).toMatchObject({
      profileMode: 'generation',
      runningVersion: '1.36.63',
    })
    expect(state.tickets[0]?.taskBrief?.evidence?.[0]).toMatchObject({ status: 'verified' })
  })

  it('alflow_probe_runtime 返回快照并写入 taskBrief.runtime', async () => {
    const r = await tool('alflow_probe_runtime').execute({ ticketId }, exec('main-1'))
    expect(r.ok).toBe(true)
    expect(r.runtime).toMatchObject({
      profileMode: 'legacy',
      installedVersion: '1.36.48',
      runningVersion: '1.36.47',
    })
    const { state } = await service.read()
    expect(state.tickets[0]?.taskBrief?.runtime).toMatchObject({ profileMode: 'legacy' })
  })
})

describe('dispatch 上下文与复用建议', () => {
  it('envelope 带 brief / previousRounds / feedback / openQuestions / roundBrief，并给出 reuseHint', async () => {
    await service.updateTaskContext(ticketId, {
      brief: { goal: '目标' },
      feedback: { text: '反馈' },
      openQuestion: { question: '问题' },
    })
    const first = await service.dispatch({ ticketId, nodeId: 'spec' })
    expect(first.task.context.brief?.goal).toBe('目标')
    expect(first.task.context.recentFeedback).toHaveLength(1)
    expect(first.task.context.openQuestions).toHaveLength(1)
    expect(first.reuseHint?.action).toBe('fresh')

    await service.bindNodeChild(ticketId, 'spec', 'child-1')
    await service.recordResult({
      ticketId,
      nodeId: 'spec',
      status: 'completed',
      verdict: 'pass',
      summary: '第一轮完成',
      questions: ['问题 A'],
    })
    const second = await service.dispatch({ ticketId, nodeId: 'spec' })
    expect(second.task.context.previousRounds).toHaveLength(1)
    expect(second.task.context.previousRounds?.[0]).toMatchObject({
      round: 1,
      verdict: 'pass',
      summary: '第一轮完成',
    })
    expect(second.task.context.roundBrief).toContain('第一轮完成')
    expect(second.reuseHint).toMatchObject({
      action: 'reuse',
      previousSessionId: 'child-1',
      previousRound: 1,
      briefChanged: false,
    })
    expect(second.reuseHint?.roundBrief).toContain('第一轮完成')
  })

  it('bind 同一个 child session 时标记 reused', async () => {
    await service.dispatch({ ticketId, nodeId: 'spec' })
    await service.bindNodeChild(ticketId, 'spec', 'child-1')
    await service.recordResult({ ticketId, nodeId: 'spec', status: 'completed', verdict: 'pass', summary: '完成' })
    await service.dispatch({ ticketId, nodeId: 'spec' })
    const ticket = await service.bindNodeChild(ticketId, 'spec', 'child-1')
    expect(ticket.nodeSessions?.spec).toMatchObject({
      reused: true,
      reusedFromSessionId: 'child-1',
      reusedFromRound: 1,
    })
  })
})

describe('角色执行策略配置', () => {
  it('newChildDefault 可配置并持久化', async () => {
    const registry = RoleRegistry.loadBuiltinSync('roles', join(root, 'roles.json'))
    expect((await registry.get('developer'))?.newChildDefault).toBe(false)
    expect((await registry.get('tester'))?.newChildDefault).toBe(true)
    await registry.setExecution('developer', true)
    expect((await registry.get('developer'))?.newChildDefault).toBe(true)
    const reloaded = RoleRegistry.loadBuiltinSync('roles', join(root, 'roles.json'))
    expect((await reloaded.get('developer'))?.newChildDefault).toBe(true)
  })
})
