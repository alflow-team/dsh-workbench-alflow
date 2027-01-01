// 导入边界（#18 M-1 / M-2）：覆盖保护、内置保护、字段类型校验、规模上限。
// 导入是「新建 / 导入」的唯一入口，也是唯一能整体替换模板定义的地方，所以撞 id、脏字段、超大模板都必须在这里拦住。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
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

const flowA: WorkflowDef = {
  templateId: 't-a',
  name: 'A 流程',
  version: '1',
  steps: [{ id: 'spec', title: '需求' }, { id: 'ship', title: '交付' }],
  edges: [{ from: 'spec', to: 'ship' }],
}

const builtinFlow: WorkflowDef = {
  templateId: 't-builtin',
  name: '内置流程',
  version: '1',
  steps: [{ id: 'start', title: '开始' }],
  edges: [],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let tools: FakeTools

const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })
const tool = (name: (typeof ALFLOW_TOOLS)[number]) => {
  const t = tools.registered.get(name)
  if (!t) throw new Error(`tool not registered: ${name}`)
  return t
}
const workflowOf = async (templateId: string) =>
  (await service.read()).state.workflows.find((w) => w.templateId === templateId)!

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-wfimport-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(flowA)
  // 工具层调用方归属（M-S2）：main-1 得是某个项目的 main 会话，否则 alflow_import_workflow 按
  // workflow_caller_not_orchestrator 拒绝（工具层测试走的是真实归属校验）。
  const project = await service.createProject({ name: 'P0', defaultWorkflowId: 't-a', creatorSessionId: 'main-1' })
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(['main-1']))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('导入覆盖保护（M-1）', () => {
  it('templateId 已存在且没传 overwrite → workflow_exists，不落盘', async () => {
    await expect(
      service.importWorkflow({ ...flowA, name: '改名', steps: [{ id: 'only', title: '别的' }], edges: [] }),
    ).rejects.toMatchObject({ code: 'workflow_exists' })
    const stored = await workflowOf('t-a')
    expect(stored.name).toBe('A 流程')
    expect(stored.steps.map((s) => s.id)).toEqual(['spec', 'ship'])
    expect(stored.revision).toBeUndefined()
  })

  it('显式 overwrite → revision +1、message 写明 revision 变化、写项目级活动；#56 不改写在途票快照', async () => {
    const projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-a' })).id
    const ticket = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: '旧票' })

    const overwritten = await service.importWorkflow(
      {
        ...flowA,
        name: 'A 流程 v2',
        version: '2',
        steps: [...flowA.steps, { id: 'verify', title: '验收' }],
        edges: [...flowA.edges, { from: 'ship', to: 'verify' }],
      },
      { overwrite: true },
    )
    expect(overwritten).toMatchObject({ ok: true, templateId: 't-a', overwritten: true, revision: 2, refreshed: 0, needsMapping: [] })
    expect(overwritten.message).toContain('覆盖了模板 t-a（revision 1 → 2）')

    const stored = await workflowOf('t-a')
    expect(stored).toMatchObject({ name: 'A 流程 v2', version: '2', revision: 2 })
    expect(stored.steps.map((s) => s.id)).toEqual(['spec', 'ship', 'verify'])
    const { state } = await service.read()
    expect(state.activities.some((a) => (
      a.projectId === projectId && a.type === 'workflow' && a.text.includes('流程模板导入覆盖：t-a（revision 1 → 2）')
    ))).toBe(true)
    // #56：覆盖导入只 bump 模板 revision，不改写在途票快照（要统一请显式编辑 / 迁移）。
    expect(state.tickets.find((t) => t.id === ticket.id)!.workflowSteps.map((s) => s.id)).toEqual(['spec', 'ship'])

    // 再覆盖一次：revision 继续 +1；输入里的 revision / builtin 不认。
    const again = await service.importWorkflow(
      { ...flowA, name: 'A 流程 v3', revision: 99, builtin: true } as unknown as WorkflowDef,
      { overwrite: true },
    )
    expect(again).toMatchObject({ overwritten: true, revision: 3 })
    const latest = await workflowOf('t-a')
    expect(latest.revision).toBe(3)
    expect(latest.builtin).toBeUndefined()
  })

  it('#161 模板不再有内置保护：随包模板可被覆盖（overwrite 放行）；导入 JSON 自带 builtin:true 不算数', async () => {
    await service.seedBuiltinTemplates([builtinFlow])
    expect((await workflowOf('t-builtin')).builtin).toBe(true)

    // 模板由用户 / 会话在运行中创建与调整：内置模板同样可直接覆盖（不再 workflow_builtin_protected）。
    const overwritten = await service.importWorkflow({ ...builtinFlow, name: '改内置' }, { overwrite: true })
    expect(overwritten).toMatchObject({ templateId: 't-builtin', overwritten: true, revision: 2 })
    const updated = await workflowOf('t-builtin')
    expect(updated.name).toBe('改内置')
    expect(updated.builtin).toBeUndefined()

    // 导入的 JSON 自带 builtin: true 不算数（builtin 只能由 seed 打标）。
    await service.importWorkflow({ ...flowA, templateId: 't-fake-builtin', builtin: true } as unknown as WorkflowDef)
    expect((await workflowOf('t-fake-builtin')).builtin).toBeUndefined()
  })

  it('#161 alflow_import_workflow 会话直写本工作区（不再 host_confirmation_required）：撞 id 拒绝、overwrite 放行并留 actorSessionId；跨工作区拒绝', async () => {
    const workflow = {
      templateId: 't-a',
      name: '工具覆盖',
      version: '2',
      steps: [{ id: 'only', title: '唯一', isStart: true, assigneeRole: 'developer' }],
      edges: [{ from: 'only', to: 'done' }],
      completionModes: [{ id: 'done', name: '已完成' }],
    }

    // 撞 id（不传 overwrite）→ workflow_exists，零写入；不再 host_confirmation_required。
    const collide = await tool('alflow_import_workflow').execute({ workflow }, exec('main-1'))
    expect(collide).toMatchObject({ ok: false, error: { code: 'workflow_exists' } })
    expect((await workflowOf('t-a')).name).toBe('A 流程')

    // overwrite 放行，成功写库并留 actorSessionId 审计。
    const overwritten = await tool('alflow_import_workflow').execute({ workflow, overwrite: true }, exec('main-1'))
    expect(overwritten).toMatchObject({ ok: true, templateId: 't-a', overwritten: true, revision: 2 })
    expect(overwritten.message).toContain('覆盖了模板 t-a（revision 1 → 2）')
    const audit = (await service.read()).state.activities.find((a) => (
      a.type === 'workflow' && a.text.includes('流程模板导入覆盖：t-a（revision 1 → 2）')
    ))
    expect(audit?.actorSessionId).toBe('main-1')

    // 跨工作区：ws-b 的模板不能被本工作区会话覆盖（零写入）。
    await service.importWorkflow({ ...workflow, templateId: 't-b', name: 'B 模板' }, { workspaceId: 'ws-b' })
    const denied = await tool('alflow_import_workflow').execute(
      { workflow: { ...workflow, templateId: 't-b', name: '越权覆盖' }, overwrite: true },
      exec('main-1'),
    )
    expect(denied).toMatchObject({ ok: false, error: { code: 'workflow_other_workspace' } })
    expect((await workflowOf('t-b')).name).toBe('B 模板')
    expect((await workflowOf('t-b')).workspaceId).toBe('ws-b')
  })
})

describe('导入边界校验（M-2）', () => {
  it('类型不对的字段直接拒绝，message 列出具体字段；不落盘、不进票快照', async () => {
    const dirty = {
      templateId: 't-dirty',
      name: '脏模板',
      version: '1',
      steps: [
        {
          id: 'a',
          title: 42,
          assigneeRole: { r: 1 },
          gate: 'yes',
          requiresPreview: 'x',
          awaitingRelease: 'yes',
          timeoutMinutes: '30',
          constraints: '不是数组',
          requiredRoles: [1],
        },
      ],
      edges: [],
      completionModes: [{ id: 'released', name: '已上线', requiresVersion: 'yes' }],
    } as unknown as WorkflowDef

    const error = await service.importWorkflow(dirty).catch((e: unknown) => e as { code: string; message: string })
    expect(error).toMatchObject({ code: 'invalid_workflow' })
    for (const field of [
      'steps[0].title',
      'steps[0].assigneeRole',
      'steps[0].gate',
      'steps[0].requiresPreview',
      'steps[0].awaitingRelease',
      'steps[0].timeoutMinutes',
      'steps[0].constraints',
      'steps[0].requiredRoles[0]',
      'completionModes[0].requiresVersion',
    ]) {
      expect(error.message).toContain(field)
    }
    // 不能出现 "[object Object]" 这种静默转换的结果。
    expect(error.message).not.toContain('[object Object]')
    expect((await service.read()).state.workflows.some((w) => w.templateId === 't-dirty')).toBe(false)

    // 顶层与数组形状。
    await expect(service.importWorkflow({ name: { evil: true }, steps: [{ id: 'a' }] } as unknown as WorkflowDef))
      .rejects.toMatchObject({ code: 'invalid_workflow' })
    await expect(service.importWorkflow({ name: 'x', steps: { a: 1 } } as unknown as WorkflowDef))
      .rejects.toMatchObject({ code: 'invalid_workflow' })
    await expect(service.importWorkflow({ name: 'x', steps: [{ id: 'a' }], edges: '不是数组' } as unknown as WorkflowDef))
      .rejects.toMatchObject({ code: 'invalid_workflow' })
    await expect(service.importWorkflow({ name: 'x', steps: ['不是对象'] } as unknown as WorkflowDef))
      .rejects.toMatchObject({ code: 'invalid_workflow' })
    await expect(service.importWorkflow({ name: 'x', steps: [{ id: 'a' }], edges: [{ from: 'a', to: { o: 1 } }] } as unknown as WorkflowDef))
      .rejects.toMatchObject({ code: 'invalid_workflow' })
    // 会话工具层只返回 host_confirmation_required；宿主命令（service.importWorkflow）走同一导入边界（不再 String() 强转）。
    const viaTool = await tool('alflow_import_workflow').execute(
      { workflow: { name: '脏', steps: [{ id: 'a', title: 42 }] } },
      exec('main-1'),
    )
    // #161：会话工具层同样走导入边界，直接返回可定位的 invalid_workflow（不再 host_confirmation_required）。
    expect(viaTool).toMatchObject({ ok: false, error: { code: 'invalid_workflow' } })
    expect(String(viaTool.error.message)).toContain('steps[0].title')
    const dirtyDirect = await service.importWorkflow({ name: '脏', steps: [{ id: 'a', title: 42 }] } as unknown as WorkflowDef)
      .catch((e: unknown) => e as { code: string; message: string })
    expect(dirtyDirect).toMatchObject({ code: 'invalid_workflow' })
    expect(dirtyDirect.message).toContain('steps[0].title')
  })

  it('规模上限：steps ≤ 200、edges ≤ 1000、整份 JSON ≤ 1 MiB，超限 workflow_too_large', async () => {
    const chain = (count: number) => ({
      name: `${count} 节点`,
      version: '1',
      steps: Array.from({ length: count }, (_, i) => ({ id: `s${i}`, title: `节点 ${i}` })),
      edges: Array.from({ length: count - 1 }, (_, i) => ({ from: `s${i}`, to: `s${i + 1}` })),
    })

    const tooManySteps = await service.importWorkflow({ ...chain(201), templateId: 't-big-steps' } as WorkflowDef)
      .catch((e: unknown) => e as { code: string; message: string })
    expect(tooManySteps).toMatchObject({ code: 'workflow_too_large' })
    expect(tooManySteps.message).toContain('steps')

    const tooManyEdges = await service.importWorkflow({
      templateId: 't-big-edges',
      name: '太多边',
      version: '1',
      steps: [{ id: 'a' }, { id: 'b' }],
      edges: Array.from({ length: 1001 }, () => ({ from: 'a', to: 'b' })),
    }).catch((e: unknown) => e as { code: string; message: string })
    expect(tooManyEdges).toMatchObject({ code: 'workflow_too_large' })
    expect(tooManyEdges.message).toContain('edges')

    const tooManyBytes = await service.importWorkflow({
      templateId: 't-big-json',
      name: '太大',
      version: '1',
      steps: [{ id: 'a', legacyBlob: 'x'.repeat(1024 * 1024 + 16) }],
      edges: [],
    } as unknown as WorkflowDef).catch((e: unknown) => e as { code: string; message: string })
    expect(tooManyBytes).toMatchObject({ code: 'workflow_too_large' })
    expect(tooManyBytes.message).toContain('1 MiB')

    expect((await service.read()).state.workflows.map((w) => w.templateId).sort()).toEqual(['t-a'])

    // 边界：正好 200 个节点、1000 条边可以导入。
    const ok = await service.importWorkflow({ ...chain(200), templateId: 't-200' } as WorkflowDef)
    expect(ok).toMatchObject({ ok: true, templateId: 't-200', overwritten: false })
  })

  it('文本超上限直接拒绝（不做静默截断）；未知字段透传', async () => {
    const longName = await service.importWorkflow({ ...flowA, templateId: 't-long-name', name: 'n'.repeat(201) })
      .catch((e: unknown) => e as { code: string; message: string })
    expect(longName).toMatchObject({ code: 'invalid_workflow' })
    expect(longName.message).toContain('name 超过 200 字符')

    const longPrompt = await service.importWorkflow({
      ...flowA,
      templateId: 't-long-prompt',
      steps: [{ id: 'a', agentPrompt: 'p'.repeat(20_001) }],
    })
      .catch((e: unknown) => e as { code: string; message: string })
    expect(longPrompt).toMatchObject({ code: 'invalid_workflow' })
    expect(longPrompt.message).toContain('steps[0].agentPrompt 超过 20000 字符')

    // 老模板里的废弃 / 未知字段原样透传，不因此被拒。
    await service.importWorkflow({
      templateId: 't-legacy',
      name: '老模板',
      version: '1',
      steps: [{ id: 'a', title: 'A', legacyField: { x: 1 } }, { id: 'b', title: 'B' }],
      edges: [{ from: 'a', to: 'b', reverseRules: '旧的反向规则' }],
    } as unknown as WorkflowDef)
    const stored = await workflowOf('t-legacy')
    expect((stored.steps[0] as unknown as Record<string, unknown>).legacyField).toEqual({ x: 1 })
    expect((stored.edges[0] as unknown as Record<string, unknown>).reverseRules).toBe('旧的反向规则')
  })

  it('completionModes 落盘前归一化；空数组 = 不接受完成方式', async () => {
    await service.importWorkflow({
      ...flowA,
      templateId: 't-modes',
      completionModes: [{ id: ' released ', name: ' 已上线 ', requiresVersion: true }, { id: 'unreleased', name: '未发布' }],
    })
    expect((await workflowOf('t-modes')).completionModes).toEqual([
      { id: 'released', name: '已上线', requiresVersion: true },
      { id: 'unreleased', name: '未发布' },
    ])

    await service.importWorkflow({ ...flowA, templateId: 't-no-modes', completionModes: [] })
    expect((await workflowOf('t-no-modes')).completionModes).toBeUndefined()

    // 语义错误（缺名称 / id 重复 / 非数组）仍然拒绝。
    await expect(service.importWorkflow({ ...flowA, templateId: 't-bad-1', completionModes: [{ id: 'x' } as never] }))
      .rejects.toMatchObject({ code: 'invalid_workflow' })
    await expect(service.importWorkflow({
      ...flowA,
      templateId: 't-bad-2',
      completionModes: [{ id: 'x', name: 'X' }, { id: 'x', name: '重复' }],
    })).rejects.toMatchObject({ code: 'invalid_workflow' })
    await expect(service.importWorkflow({ ...flowA, templateId: 't-bad-3', completionModes: 'x' as never }))
      .rejects.toMatchObject({ code: 'invalid_workflow' })
  })

  it('图校验仍然生效：节点 id 重复 / 边悬空 / 入口不可达照常拒绝', async () => {
    await expect(service.importWorkflow({ templateId: 't-dup', name: '重复', version: '1', steps: [{ id: 'a' }, { id: 'a' }], edges: [] }))
      .rejects.toMatchObject({ code: 'invalid_workflow' })
    await expect(service.importWorkflow({ templateId: 't-dangling', name: '悬空', version: '1', steps: [{ id: 'a' }], edges: [{ from: 'a', to: 'nope' }] }))
      .rejects.toMatchObject({ code: 'invalid_workflow' })
  })
})

describe('导入边界：禁止键（安全审查 L-S1）', () => {
  // JSON.parse 出来的 __proto__ 是自有数据属性（对象字面量里的 __proto__ 会被当成原型设置，测不出来）。
  const fromJson = (json: string) => JSON.parse(json) as WorkflowDef

  it('任意层级出现 __proto__ / constructor / prototype 都拒绝，且不落盘', async () => {
    const cases: Array<[string, string]> = [
      ['顶层', '{"templateId":"t-proto-top","name":"x","version":"1","steps":[{"id":"a"}],"edges":[],"__proto__":{"gate":true}}'],
      ['节点', '{"templateId":"t-proto-step","name":"x","version":"1","steps":[{"id":"a","__proto__":{"gate":true}}],"edges":[]}'],
      ['边', '{"templateId":"t-proto-edge","name":"x","version":"1","steps":[{"id":"a"},{"id":"b"}],"edges":[{"from":"a","to":"b","constructor":"x"}]}'],
      ['完成方式', '{"templateId":"t-proto-mode","name":"x","version":"1","steps":[{"id":"a"}],"edges":[],"completionModes":[{"id":"released","name":"已上线","prototype":{"x":1}}]}'],
      ['未知字段里的嵌套对象', '{"templateId":"t-proto-nested","name":"x","version":"1","steps":[{"id":"a","legacy":{"deep":{"__proto__":{"gate":true}}}}],"edges":[]}'],
    ]
    for (const [label, json] of cases) {
      const error = await service.importWorkflow(fromJson(json)).catch((e: unknown) => e as { code: string; message: string })
      expect(error, label).toMatchObject({ code: 'invalid_workflow' })
      expect(error.message, label).toContain('不允许的键')
    }
    const stored = (await service.read()).state.workflows.map((w) => w.templateId)
    for (const id of ['t-proto-top', 't-proto-step', 't-proto-edge', 't-proto-mode', 't-proto-nested']) {
      expect(stored).not.toContain(id)
    }
    // 全局原型没有被污染。
    expect(({} as Record<string, unknown>).gate).toBeUndefined()
    expect(Object.getPrototypeOf({})).toBe(Object.prototype)
  })

  it('查表只认自有字段：继承来的键不再被当成已知字段静默放行', async () => {
    // 以前 specs['constructor'] / specs['__proto__'] 命中 Object.prototype 的继承成员（真值、kind 为 undefined），
    // switch 什么都不做 → 禁止键被当未知字段透传；现在 Object.hasOwn 查表 + 禁止键直接拒。
    const rejected = await service.importWorkflow(
      fromJson('{"templateId":"t-inherited","name":"x","version":"1","steps":[{"id":"a","toString":"x"}],"edges":[],"constructor":1}'),
    ).catch((e: unknown) => e as { code: string; message: string })
    expect(rejected).toMatchObject({ code: 'invalid_workflow' })
    expect(rejected.message).toContain('constructor')

    // 普通未知字段照旧透传，不受 hasOwn 影响。
    await service.importWorkflow({
      templateId: 't-unknown-ok',
      name: 'x',
      version: '1',
      steps: [{ id: 'a', title: 'A', legacyField: 1 }],
      edges: [],
    } as unknown as WorkflowDef)
    expect((await workflowOf('t-unknown-ok')).steps[0]).toMatchObject({ legacyField: 1 })
  })

  it('#161 会话工具层与宿主命令同样拒绝禁止键（__proto__）', async () => {
    const viaTool = await tool('alflow_import_workflow').execute(
      { workflow: fromJson('{"templateId":"t-proto-tool","name":"x","version":"1","steps":[{"id":"a","__proto__":{"gate":true}}],"edges":[]}') },
      exec('main-1'),
    )
    expect(viaTool).toMatchObject({ ok: false, error: { code: 'invalid_workflow' } })
    expect(String(viaTool.error.message)).toContain('steps[0].__proto__')
    expect((await service.read()).state.workflows.some((w) => w.templateId === 't-proto-tool')).toBe(false)
    const direct = await service.importWorkflow(
      fromJson('{"templateId":"t-proto-tool","name":"x","version":"1","steps":[{"id":"a","__proto__":{"gate":true}}],"edges":[]}') as unknown as WorkflowDef,
    ).catch((e: unknown) => e as { code: string; message: string })
    expect(direct).toMatchObject({ code: 'invalid_workflow' })
    expect(direct.message).toContain('steps[0].__proto__')
    expect((await service.read()).state.workflows.some((w) => w.templateId === 't-proto-tool')).toBe(false)
  })
})
