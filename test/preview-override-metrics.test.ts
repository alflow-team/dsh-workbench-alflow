// #74 D 段（#42 PRD v1.3 D1–D4）：从 activity.mainOverride.bypassed 派生预览类 override 计数 + 模板配错提示。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { ENV_OVERRIDE_HINT_THRESHOLD, previewOverrideSummary } from '../src/domain/preview-overrides'
import { registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { WorkflowDef } from '../src/domain/types'

type AnyTool = { name: string; execute(args: any, exec: any): Promise<any> }

class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, AnyTool>()
  register(definition: unknown) {
    const tool = definition as AnyTool
    this.registered.set(tool.name, tool)
  }
  guard(_guard: (execution: GuardExecution) => string | undefined) {
    return () => undefined
  }
}

const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })

// 可循环的预览门禁流程：qa → user-acceptance →（打回）req-review → qa。
const flow: WorkflowDef = {
  templateId: 't-preview-override',
  name: '预览 override 指标',
  version: '1',
  steps: [
    { id: 'qa', title: '功能测试', isStart: true, gate: true, evidence: 'qa', requiresPreview: true },
    { id: 'user-acceptance', title: '待用户验收', gate: true, approvalBy: 'user', requiresPreview: true },
    { id: 'req-review', title: '需求评审' },
  ],
  edges: [
    { from: 'qa', to: 'user-acceptance', label: 'QA 通过' },
    { from: 'qa', to: 'req-review', kind: 'reject', label: '打回' },
    { from: 'user-acceptance', to: 'req-review', kind: 'reject', label: '验收不通过' },
    { from: 'req-review', to: 'qa', label: '重新测试' },
  ],
}

const REASON_1 = '用户确认本票先按当前结论推进，模板问题另行修复（第一次覆盖）。'
const REASON_2 = '用户确认先打回需求评审重新对齐范围（第二次覆盖）。'
const REASON_3 = '用户确认再次按当前结论推进，已核实历史覆盖记录（第三次覆盖）。'

let root: string
let service: WorkbenchService
let projectId: string
let ticketId: string

async function twoOverrides(): Promise<void> {
  // 第 1 次：qa → user-acceptance（无预览 → preview_not_current + functional_test_not_current 都被绕过）
  await service.moveTicket({ ticketId, to: 'user-acceptance', actor: 'main', verdict: 'pass', mainOverrideReason: REASON_1 })
  // 第 2 次：user-acceptance → req-review（打回；preview_not_current 再次被绕过）
  await service.moveTicket({ ticketId, to: 'req-review', actor: 'main', verdict: 'fail', mainOverrideReason: REASON_2 })
}

async function backToQa(): Promise<void> {
  await service.moveTicket({ ticketId, to: 'qa', actor: 'main' })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-override-metrics-'))
  service = new WorkbenchService(createStore(root), () => 1_800_000_000_000)
  service.setPaths({ root })
  await service.importWorkflow(flow)
  const project = await service.createProject({ name: 'override 指标', defaultWorkflowId: flow.templateId })
  projectId = project.id
  const ticket = await service.createTicket({ projectId, title: 'override 指标票' })
  ticketId = ticket.id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('#74 D：override 指标与模板错误提示', () => {
  it('D-AC1 / D-AC2：2 次含 preview_not_current 的 main override 后 env_status.previewOverrideCount=2，snapshot 该票带 hint（未达阈值不带）', async () => {
    expect(ENV_OVERRIDE_HINT_THRESHOLD).toBe(2)
    const before = await service.envStatus({ ticketId })
    expect(before.previewOverrideCount).toBe(0)

    await service.moveTicket({ ticketId, to: 'user-acceptance', actor: 'main', verdict: 'pass', mainOverrideReason: REASON_1 })
    const one = await service.envStatus({ ticketId })
    expect(one.previewOverrideCount).toBe(1)
    expect(one.previewOverride?.count).toBe(1)
    expect(one.previewOverride?.codes).toContain('preview_not_current')
    expect((await service.orchestrationSnapshot({ projectId })).hints).toHaveLength(0)

    await service.moveTicket({ ticketId, to: 'req-review', actor: 'main', verdict: 'fail', mainOverrideReason: REASON_2 })
    const two = await service.envStatus({ ticketId })
    expect(two.previewOverrideCount).toBe(2)
    expect(two.previewOverride).toMatchObject({ count: 2, lastAt: expect.any(Number) })
    expect(two.previewOverride?.codes).toEqual(expect.arrayContaining(['preview_not_current', 'functional_test_not_current']))

    const snap = await service.orchestrationSnapshot({ projectId })
    const hint = snap.hints.find((item) => item.ticketId === ticketId)
    expect(hint).toMatchObject({
      ticketId,
      reason: 'env_template_may_be_misconfigured',
      previewOverrideCount: 2,
    })
    expect(hint?.suggestedAction).toContain('alflow_env_status')
    expect(hint?.suggestedAction).toContain('services')
    // 别的票不会沾上这张票的 hint。
    const other = await service.createTicket({ projectId, title: '没有 override 的票' })
    const fresh = await service.orchestrationSnapshot({ projectId })
    expect(fresh.hints.some((item) => item.ticketId === other.id)).toBe(false)
  })

  it('D-AC3 / D-AC5：达阈值写一条 main.env_template_hint（factKey=ticketId:env_override_hint）；第 3 次 override 不新增且仍可正常流转', async () => {
    await twoOverrides()
    let state = (await service.read()).state
    const key = `${ticketId}:env_override_hint`
    const hintMessages = (current: typeof state) => (current.inbox ?? []).filter((event) => event.ticketId === ticketId && event.messageType === 'main.env_template_hint')
    let hints = hintMessages(state)
    expect(hints).toHaveLength(1)
    expect(hints[0]).toMatchObject({ type: 'agent_message', kind: 'info', actor: 'host', ticketId, recipient: 'main', status: 'pending' })
    expect(hints[0]!.factKey).toBe(key)
    expect(hints[0]!.detail).toContain('2 次绕过预览门禁')
    expect(hints[0]!.detail).toContain('#42')
    // #130：模板提示归 main 队列，不再是用户收件箱提示。
    expect(await service.listInbox()).toEqual([])

    // 第 3 次 override：hint 不阻断流转（D-AC5），且不重复写收件箱。
    await backToQa()
    const third = await service.moveTicket({ ticketId, to: 'user-acceptance', actor: 'main', verdict: 'pass', mainOverrideReason: REASON_3 })
    expect(third.ticket.status).toBe('user-acceptance')
    expect(third.activity.mainOverride?.bypassed).toContain('preview_not_current')
    state = (await service.read()).state
    hints = hintMessages(state)
    expect(hints).toHaveLength(1)
    expect((await service.envStatus({ ticketId })).previewOverrideCount).toBe(3)

    // 重启（重读磁盘）后 dedupeKey 仍在、计数仍从活动流派生。
    const reloaded = new WorkbenchService(createStore(root), () => 1_800_000_000_000)
    const re = await reloaded.read()
    expect(hintMessages(re.state)[0]?.factKey).toBe(key)
    expect(hintMessages(re.state)).toHaveLength(1)
    expect((await reloaded.envStatus({ ticketId })).previewOverrideCount).toBe(3)
    expect((await reloaded.orchestrationSnapshot({ projectId })).hints.find((h) => h.ticketId === ticketId)?.previewOverrideCount).toBe(3)
  })

  it('D-AC1：只统计 transition、只认 preview_not_current / functional_test_not_current / preview_* 口径（其它 override 不计）', async () => {
    // 两次 override：第 1 次 transition 带 preview_not_current + functional_test_not_current；
    // 第 2 次（离开用户验收）还会写一条带同一份 mainOverride 的 acceptance 活动。
    await twoOverrides()
    const state = (await service.read()).state
    const transitions = state.activities.filter((a) => a.ticketId === ticketId && a.type === 'transition' && a.mainOverride)
    expect(transitions).toHaveLength(2)
    expect(transitions[0]?.mainOverride?.bypassed).toContain('preview_not_current')
    expect(transitions[0]?.mainOverride?.bypassed).toContain('functional_test_not_current')
    // 同一次流转的 acceptance 活动带同一份 mainOverride，但不能重复计数。
    const acceptanceActivity = state.activities.find((a) => a.ticketId === ticketId && a.type === 'acceptance' && a.mainOverride)
    expect(acceptanceActivity).toBeTruthy()
    expect(previewOverrideSummary(state.activities, ticketId).count).toBe(2)

    // 仅含 functional_test_not_passed / user_approval_required 的 bypassed 不计入。
    const summary = previewOverrideSummary([
      { ticketId, type: 'transition', at: 1, mainOverride: { reason: 'x', bypassed: ['functional_test_not_passed', 'user_approval_required'] } },
      { ticketId, type: 'transition', at: 2, mainOverride: { reason: 'x', bypassed: ['preview_not_current'] } },
      { ticketId, type: 'transition', at: 3, mainOverride: { reason: 'x', bypassed: ['preview_something'] } },
      { ticketId, type: 'acceptance', at: 4, mainOverride: { reason: 'x', bypassed: ['preview_not_current'] } },
      { ticketId, type: 'transition', at: 5, mainOverride: { reason: 'x', bypassed: ['user_approval_required'] } },
    ], ticketId)
    expect(summary.count).toBe(2)
    expect(summary.codes).toEqual(['preview_not_current', 'preview_something'])
    expect(summary.lastAt).toBe(3)
  })

  it('D-AC4：非 main 调用方读到的 previewOverrideCount 与 main 一致（只读字段，无权限差异）', async () => {
    await twoOverrides()
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set())
    const envStatus = tools.registered.get('alflow_env_status')!
    const asMain = await envStatus.execute({ ticketId }, exec('main-1'))
    const asNode = await envStatus.execute({ ticketId }, exec('some-node-session'))
    expect(asMain.ok).toBe(true)
    expect(asNode.ok).toBe(true)
    expect(asMain.previewOverrideCount).toBe(2)
    expect(asNode.previewOverrideCount).toBe(asMain.previewOverrideCount)
    expect(asNode.previewOverride).toEqual(asMain.previewOverride)
  })
})
