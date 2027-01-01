// M4 编排：dispatch → bind child → record result → 建议 next；历史回放与中断走 adapter。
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

const flow: WorkflowDef = {
  templateId: 't-m4',
  name: 'm4 flow',
  version: '1',
  steps: [
    { id: 'spec', title: '需求', assigneeRole: 'product_manager', action: '写 PRD', agentPrompt: '【节点标记】必须给出可验证的验收标准', constraints: ['必须有验收标准'] },
    { id: 'impl', title: '实现', assigneeRole: 'developer', action: '写代码' },
    { id: 'review', title: '评审', gate: true, assigneeRole: 'code_reviewer', action: '审查' },
    { id: 'ship', title: '发布' },
  ],
  edges: [
    { from: 'spec', to: 'impl', label: 'PRD 完成', rules: 'PRD 完整且验收标准明确' },
    { from: 'impl', to: 'review', label: '提审', rules: '自测通过' },
    { from: 'review', to: 'ship', label: '通过', rules: '无阻塞问题' },
    { from: 'review', to: 'impl', label: '打回', rules: '有阻塞问题' },
    { from: 'impl', to: 'review', label: '再次提审', rules: '修复完成' },
  ],
}

let root: string
let service: WorkbenchService
let tools: FakeTools
let mainSessions: Set<string>
let ticketId: string
const hostCalls: string[] = []

const exec = (sessionId = 'main-1') => ({ agent: { sessionId }, signal: new AbortController().signal })
const tool = (name: (typeof ALFLOW_TOOLS)[number]) => {
  const t = tools.registered.get(name)
  if (!t) throw new Error(`tool not registered: ${name}`)
  return t
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-m4-'))
  service = new WorkbenchService(createStore(root))
  await service.importWorkflow(flow)
  const project = await service.createProject({ name: 'P', defaultWorkflowId: 't-m4' })
  // #23 r6：dispatch 写 ticket.sessionId 前要求调用方属于本票项目——测试里的 main-1 是项目 main。
  const ticket = await service.createTicket({ creatorSessionId: 'main-1', projectId: project.id, title: '登录页' })
  ticketId = ticket.id
  tools = new FakeTools()
  mainSessions = new Set(['main-1'])
  registerAlflowTools(tools, service, mainSessions, {
    get: (name: string) => {
      hostCalls.push(name)
      if (name === 'sessionQuery') {
        return {
          // 平台真实行为：传短名（cr-node）读不到会话，传 sessionId 才行；短名只在原始日志的 catalog 事件里。
          readSession: async () => ({
            events: [{ type: 'subagent/catalog', data: { version: 3, childId: 'real-child-1', label: '代码审查节点子代理', name: 'cr-node' } }],
          }),
          readSurface: async (id: string) => {
            if (id === 'cr-node') throw new Error('session not found')
            return { id, messages: [{ role: 'user', text: 'task' }, { role: 'assistant', text: 'done' }] }
          },
        }
      }
      if (name === 'subagents') {
        return {
          listChildren: async (parent: string) => (parent === 'main-1' ? [{ id: 'real-child-1', label: '代码审查节点子代理', mode: 'continuable' }] : []),
          // 本机 Desktop 版本：没有 interruptByParent，走 interruptByUser(childSessionId)
          interruptByUser: (child: string) => ({ accepted: true, child }),
          interruptByParent: (child: string, parent: string) => ({ admitted: true, child, parent }),
        }
      }
      return undefined
    },
  })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('dispatch', () => {
  it('返回 TaskEnvelope：角色、目标、约束、验收边、上游摘要', async () => {
    const r = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec' }, exec())
    expect(r.ok).toBe(true)
    expect(r.agentName).toBe('t-1-spec-1')
    const env = envelopeOf(r.launch.prompt)
    expect(env.role).toBe('product_manager')
    expect(env.objective).toContain('写 PRD')
    expect(env.constraints).toEqual(['必须有验收标准'])
    expect(env.acceptance[0]).toMatch(/PRD 完成/)
    expect(env.context.ticket.title).toBe('登录页')
    expect(env.context.upstream).toEqual([])
    // dispatch 只回摘要，不再回完整 ticket / TaskEnvelope（那两份已经在 launch.prompt 里）。
    expect(r.ticket).toMatchObject({ id: ticketId, status: 'spec' })
    expect(r.ticket).not.toHaveProperty('nodeSessions')
    expect(r).not.toHaveProperty('task')
    expect(r.note).toMatch(/subagent/)
    const { state } = await service.read()
    expect(state.tickets[0]?.nodeSessions?.spec).toMatchObject({ agentName: 't-1-spec-1', round: 1, sessionId: '' })
    expect(state.tickets[0]?.sessionId).toBe('main-1')
    expect(state.activities.at(-1)?.type).toBe('dispatch')
  })

  it('同节点再次派发轮次 +1，上游摘要带上已完成节点', async () => {
    await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec' }, exec())
    await service.bindNodeChild(ticketId, 'spec', 'child-spec')
    await service.recordResult({ ticketId, nodeId: 'spec', status: 'completed', summary: 'PRD v1' })
    const r = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'impl' }, exec())
    expect(r.agentName).toBe('t-1-impl-1')
    expect(envelopeOf(r.launch.prompt).context.upstream).toEqual([{ nodeId: 'spec', summary: 'PRD v1' }])
    const again = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'impl', force: true }, exec())
    expect(again.agentName).toBe('t-1-impl-2')
  })

  it('M28 同节点已有子代理在跑：默认拒绝 node_already_running；extraBrief 拼进 prompt', async () => {
    const first = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec', extraBrief: '【补充】只改登录页' }, exec())
    expect(first.launch.prompt).toContain('# 补充说明（main）')
    expect(first.launch.prompt).toContain('【补充】只改登录页')
    const blocked = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec' }, exec())
    expect(blocked.ok).toBe(false)
    expect(blocked.error.code).toBe('node_already_running')
  })

  it('失败重试：record_result(fail) 后同节点再次 dispatch 开新一轮，不继承上一轮的完成态与摘要', async () => {
    const first = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'impl' }, exec())
    expect(first.agentName).toBe('t-1-impl-1')
    await service.bindNodeChild(ticketId, 'impl', 'child-impl')
    const failed = await tool('alflow_record_result').execute(
      { ticketId, nodeId: 'impl', status: 'failed', summary: '单测挂了：2 个用例红', verdict: 'fail' },
      exec(),
    )
    expect(failed.ok).toBe(true)
    const afterFail = (await service.read()).state.tickets[0]!.nodeSessions!.impl!
    expect(afterFail.finishedAt).toBeDefined()
    expect(afterFail.summary).toContain('单测挂了')

    const retry = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'impl' }, exec())
    expect(retry.ok).toBe(true)
    expect(retry.agentName).toBe('t-1-impl-2')
    const afterRetry = (await service.read()).state.tickets[0]!
    const ref = afterRetry.nodeSessions!.impl!
    expect(ref).toMatchObject({ agentName: 't-1-impl-2', round: 2, sessionId: '' })
    expect(ref.finishedAt).toBeUndefined()
    expect(ref.summary).toBeUndefined()
    // 第 1 轮挪进 nodeHistory：会话 id / 完成时间 / 摘要都还在，详情里每一轮的输出都能看。
    expect(afterRetry.nodeHistory).toHaveLength(1)
    expect(afterRetry.nodeHistory![0]).toMatchObject({ nodeId: 'impl', agentName: 't-1-impl-1', sessionId: 'child-impl', round: 1 })
    expect(afterRetry.nodeHistory![0]!.summary).toContain('单测挂了')
    expect(afterRetry.nodeHistory![0]!.finishedAt).toBeDefined()
    // 新一轮的上游里不含自己上一轮的失败摘要。
    expect(envelopeOf(retry.launch.prompt).context.upstream).toEqual([])
    const { state } = await service.read()
    const dispatches = state.activities.filter((a) => a.type === 'dispatch' && a.to === 'impl')
    expect(dispatches.map((a) => a.text)).toEqual(['派发节点 impl 第 1 轮（t-1-impl-1）', '派发节点 impl 第 2 轮（t-1-impl-2）'])
  })

  it('rememberNodeRound：给老票补历史轮次幂等，当前最新一轮不进历史', async () => {
    await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec' }, exec())
    await service.recordNodeSession(ticketId, 'spec', { agentName: 't-1-spec-2', sessionId: 'c2', round: 2 })
    // 历史里已经有了（新一轮派发时挪进去的）：再补一次不重复
    await service.rememberNodeRound(ticketId, { nodeId: 'spec', agentName: 't-1-spec-1', sessionId: 'c1', startedAt: 1, round: 1 })
    // 最新一轮（round 2）不进历史
    await service.rememberNodeRound(ticketId, { nodeId: 'spec', agentName: 't-1-spec-2', sessionId: 'c2', startedAt: 2, round: 2 })
    const t = (await service.read()).state.tickets[0]!
    expect(t.nodeHistory?.map((h) => [h.nodeId, h.round, h.sessionId])).toEqual([['spec', 1, 'c1']])
    expect(t.nodeSessions!.spec).toMatchObject({ agentName: 't-1-spec-2', sessionId: 'c2', round: 2 })
  })

  it('终态 / 归档 / 未知节点拒绝', async () => {
    await expect(tool('alflow_dispatch').execute({ ticketId, nodeId: 'nope' }, exec())).resolves.toMatchObject({ ok: false })
    await service.moveTicket({ ticketId, to: 'done', actor: 'u', skipRemaining: true, skipReason: '测试' })
    const r = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec' }, exec())
    expect(r.ok).toBe(false)
    expect(r.error.code).toBe('final_status')
  })
})

describe('launch（D10：角色说明开头 + 任务）', () => {
  it('有角色时 persona 用显示名，prompt 以角色说明开头，再接 TaskEnvelope', async () => {
    service.setRoles({
      projectTypes: [],
      list: async () => [],
      get: async (id) =>
        id === 'product_manager'
          ? { role: 'product_manager', label: '产品经理', description: '', aliases: [], isSystem: true, projectTypeId: 'x', systemPrompt: '【角色标记】你是产品经理，只写 PRD。', permissions: [] }
          : undefined,
    })
    const r = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec' }, exec())
    expect(r.ok).toBe(true)
    expect(r.launch.persona).toBe('产品经理')
    expect(r.launch.withRole).toBe(true)
    expect(r.launch.prompt.startsWith('# 角色说明：产品经理\n\n【角色标记】你是产品经理，只写 PRD。')).toBe(true)
    expect(r.launch.prompt).toContain('# 任务（TaskEnvelope）')
    // M25：节点补充要求拼在角色说明之后，任务体里不再重复
    expect(r.launch.prompt).toContain('# 节点补充要求\n\n【节点标记】必须给出可验证的验收标准')
    expect(r.launch.prompt.indexOf('# 角色说明')).toBeLessThan(r.launch.prompt.indexOf('# 节点补充要求'))
    expect(r.launch.prompt.indexOf('# 节点补充要求')).toBeLessThan(r.launch.prompt.indexOf('# 任务（TaskEnvelope）'))
    expect(r.launch.prompt).toContain('"objective":"写 PRD"')
    // Git 环境由宿主在进程边界修复，不再依赖模型每条命令手写绕过提示。
    expect(r.launch.prompt).not.toContain('GIT_CONFIG_COUNT=0')
    // 角色说明只在开头出现一次，任务体里不再重复 context.rolePrompt
    expect(r.launch.prompt.split('【角色标记】你是产品经理，只写 PRD。').length - 1).toBe(1)
    expect(r.launch.prompt).not.toContain('"rolePrompt"')
    expect(r.launch.prompt).not.toContain('"nodePrompt"')
    expect(JSON.parse(taskBody(r.launch.prompt)).context.role.label).toBe('产品经理')
    expect(r.note).toMatch(/launch\.prompt/)
  })

  it('没有角色时不带角色说明，但仍带上下文提示，withRole=false', async () => {
    const r = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'ship' }, exec())
    expect(r.ok).toBe(true)
    expect(r.launch.withRole).toBe(false)
    expect(r.launch.prompt).toContain('# 任务（TaskEnvelope）')
    expect(r.launch.prompt).toContain('# 上下文提示')
    expect(r.launch.prompt).not.toContain('# 角色说明')
    expect(JSON.parse(taskBody(r.launch.prompt)).nodeId).toBe('ship')
  })

  it('固定协议在动态内容之前：同角色两次派发的 prompt 前缀一致（前缀缓存可命中）', async () => {
    service.setRoles({
      projectTypes: [],
      list: async () => [],
      get: async (id) =>
        id === 'product_manager'
          ? { role: 'product_manager', label: '产品经理', description: '', aliases: [], isSystem: true, projectTypeId: 'x', systemPrompt: '【角色标记】你是产品经理。', permissions: [] }
          : undefined,
    })
    const a = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec' }, exec())
    const b = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec', force: true }, exec())
    const cut = (p: string) => p.slice(0, p.indexOf('# 节点补充要求'))
    expect(cut(a.launch.prompt)).toBe(cut(b.launch.prompt))
    expect(cut(a.launch.prompt)).toContain('【给用户留言：alflow_notify_user】')
    expect(cut(a.launch.prompt)).toContain('输出约定')
    expect(cut(a.launch.prompt)).toContain('CONTEXT_ACK')
  })

  it('M30：所有派发路径都带「给用户留言」指引（3 正例 / 2 反例 / main 与节点差别），只出现一次', async () => {
    service.setRoles({
      projectTypes: [],
      list: async () => [],
      get: async (id) =>
        id === 'product_manager'
          ? { role: 'product_manager', label: '产品经理', description: '', aliases: [], isSystem: true, projectTypeId: 'x', systemPrompt: '【角色标记】角色说明。', permissions: [] }
          : undefined,
    })
    const withRole = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec' }, exec())
    const noRole = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'ship' }, exec())
    const marker = '【给用户留言：alflow_notify_user】'
    for (const r of [withRole, noRole]) {
      expect(r.ok).toBe(true)
      // 有角色 / 无角色两条路径都含，且只出现一次（指引只放在共用 header 里）
      expect(r.launch.prompt.split(marker).length - 1).toBe(1)
      expect(r.launch.prompt).toContain('alflow_notify_user')
      expect(r.launch.prompt).toContain('适合发：')
      expect(r.launch.prompt).toContain('不要发：')
      expect(r.launch.prompt).toContain('非阻塞，不改任务状态')
      expect(r.launch.prompt).toContain('确实必须等用户回答才能继续，才用 alflow_ask_user')
      // 3 个正例：验收 / 里程碑 / 外部条件卡住
      expect(r.launch.prompt).toContain('需求评审已完成，PRD 在 docs/09')
      expect(r.launch.prompt).toContain('后端接口已联调通过')
      expect(r.launch.prompt).toContain('真机被别的任务占着')
      // 2 个反例：每步汇报 / 自己能判断
      expect(r.launch.prompt).toContain('我开始读代码了')
      expect(r.launch.prompt).toContain('要不要用 TypeScript')
      // main 与节点子代理的差别
      expect(r.launch.prompt).toContain('不要冒充 main')
      expect(r.launch.prompt).toContain('不会直接回到你的会话')
    }
  })

  it('M33：所有派发路径都带「默认自主推进」协议，且只出现一次', async () => {
    service.setRoles({
      projectTypes: [],
      list: async () => [],
      get: async (id) =>
        id === 'product_manager'
          ? { role: 'product_manager', label: '产品经理', description: '', aliases: [], isSystem: true, projectTypeId: 'x', systemPrompt: '【角色标记】角色说明。', permissions: [] }
          : undefined,
    })
    const withRole = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec' }, exec())
    const noRole = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'ship' }, exec())
    const marker = '【默认自主推进，不要停下来问】'
    for (const r of [withRole, noRole]) {
      expect(r.ok).toBe(true)
      expect(r.launch.prompt.split(marker).length - 1).toBe(1)
      expect(r.launch.prompt).toContain('只有这几种情况才允许停下问用户')
      expect(r.launch.prompt).toContain('不要用 alflow_ask_user 确认自己能决定的事')
      expect(r.launch.prompt).toContain('你是节点子代理：用户不会直接回复你的会话')
    }
  })

  it('节点角色不在注册表里时按无角色处理，不输出空的角色标题', async () => {
    service.setRoles({
      projectTypes: [],
      list: async () => [],
      get: async () => undefined,
    })
    const r = await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec' }, exec())
    expect(r.ok).toBe(true)
    expect(r.launch.withRole).toBe(false)
    expect(r.launch.persona).toBe('product_manager')
    expect(r.launch.prompt).toContain('# 节点补充要求')
    expect(r.launch.prompt).toContain('# 任务（TaskEnvelope）')
    expect(r.launch.prompt).not.toContain('# 角色说明')
    expect(envelopeOf(r.launch.prompt).context).not.toHaveProperty('rolePrompt')
  })
})

/** prompt = 可选角色说明 + 任务头 + JSON 任务体；取出 JSON 部分。 */
function taskBody(prompt: string): string {
  return prompt.slice(prompt.indexOf('{'))
}

function envelopeOf(prompt: string): any {
  return JSON.parse(taskBody(prompt))
}

describe('bind child / record result', () => {
  it('绑定子代理 id，回写结果并给出 forward/backward 建议', async () => {
    await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec' }, exec())
    const bound = await tool('alflow_bind_node_child').execute({ ticketId, nodeId: 'spec', childSessionId: 'child-spec' }, exec())
    expect(bound.ok).toBe(true)
    expect(bound.ticket.nodeSessions.spec.sessionId).toBe('child-spec')

    const res = await tool('alflow_record_result').execute(
      { ticketId, nodeId: 'spec', status: 'completed', summary: 'PRD 写好了', outputs: ['docs/prd.md'] },
      exec(),
    )
    expect(res.ok).toBe(true)
    expect(res.suggestedNext.forward).toContain('impl')
    expect(res.suggestedNext.backward).toEqual([])
    const { state } = await service.read()
    expect(state.tickets[0]?.nodeSessions?.spec).toMatchObject({ sessionId: 'child-spec', summary: 'PRD 写好了', finishedAt: expect.any(Number) })
    expect(state.tickets[0]?.agentOutput).toBe('PRD 写好了')
    expect(state.activities.at(-1)?.type).toBe('result')
  })

  it('gate 节点 fail 时 backward 包含打回边目标', async () => {
    await service.moveTicket({ ticketId, to: 'impl', actor: 'u' })
    await service.moveTicket({ ticketId, to: 'review', actor: 'u' })
    await tool('alflow_dispatch').execute({ ticketId, nodeId: 'review' }, exec())
    const res = await tool('alflow_record_result').execute(
      { ticketId, nodeId: 'review', status: 'completed', summary: '有两个阻塞问题', verdict: 'fail' },
      exec(),
    )
    expect(res.ok).toBe(true)
    expect(res.suggestedNext.backward).toContain('impl')
    expect(res.suggestedNext.forward).not.toContain('impl')
    expect(res.suggestedNext.verdict).toBe('fail')
  })

  it('未派发就回写 / 非法 status / 非法 verdict 都拒绝', async () => {
    const r = await tool('alflow_record_result').execute({ ticketId, nodeId: 'spec', status: 'completed', summary: 'x' }, exec())
    expect(r.ok).toBe(false)
    expect(r.error.code).toBe('node_not_dispatched')
    await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec' }, exec())
    expect((await tool('alflow_record_result').execute({ ticketId, nodeId: 'spec', status: 'weird', summary: 'x' }, exec())).error.code).toBe('invalid_status')
    expect(
      (await tool('alflow_record_result').execute({ ticketId, nodeId: 'spec', status: 'completed', summary: 'x', verdict: 'maybe' }, exec())).error.code,
    ).toBe('invalid_verdict')
  })
})

describe('回放与中断', () => {
  it('read_node_session 走 sessionQuery.readSurface(childId)', async () => {
    await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec' }, exec())
    await tool('alflow_bind_node_child').execute({ ticketId, nodeId: 'spec', childSessionId: 'child-spec' }, exec())
    hostCalls.length = 0
    const r = await tool('alflow_read_node_session').execute({ ticketId, nodeId: 'spec' }, exec())
    expect(r.ok).toBe(true)
    expect(r.sessionId).toBe('child-spec')
    expect(r.surface.id).toBe('child-spec')
    expect(hostCalls).toContain('sessionQuery')
  })

  it('interrupt_node 走 subagents.interruptByParent(child, orchestrator)', async () => {
    await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec' }, exec())
    await tool('alflow_bind_node_child').execute({ ticketId, nodeId: 'spec', childSessionId: 'child-spec' }, exec())
    const r = await tool('alflow_interrupt_node').execute({ ticketId, nodeId: 'spec' }, exec())
    expect(r.ok).toBe(true)
    expect(r.receipt).toEqual({ admitted: true, child: 'child-spec', parent: 'main-1' })
  })

  it('没有子代理会话时两者都返回 no_child_session', async () => {
    expect((await tool('alflow_read_node_session').execute({ ticketId, nodeId: 'spec' }, exec())).error.code).toBe('no_child_session')
    expect((await tool('alflow_interrupt_node').execute({ ticketId, nodeId: 'spec' }, exec())).error.code).toBe('no_child_session')
  })

  it('bind 回填的是 catalog label 时，换成父会话 catalog 里的真实 sessionId', async () => {
    await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec' }, exec())
    const r = await tool('alflow_bind_node_child').execute({ ticketId, nodeId: 'spec', childSessionId: 'cr-node' }, exec())
    expect(r.ok).toBe(true)
    expect(r.sessionId).toBe('real-child-1')
    const { state } = await service.read()
    expect(state.tickets.find((t) => t.id === ticketId)!.nodeSessions!.spec!.sessionId).toBe('real-child-1')
  })

  it('历史票里存的是 label：回放 / 中断时按 catalog 解析并回写真实 sessionId', async () => {
    await tool('alflow_dispatch').execute({ ticketId, nodeId: 'spec' }, exec())
    await service.bindNodeChild(ticketId, 'spec', 'cr-node') // 旧版本 bind 存下的短 id
    const read = await tool('alflow_read_node_session').execute({ ticketId, nodeId: 'spec' }, exec())
    expect(read.ok).toBe(true)
    expect(read.sessionId).toBe('real-child-1')
    expect(read.surface.id).toBe('real-child-1')
    const { state } = await service.read()
    expect(state.tickets.find((t) => t.id === ticketId)!.nodeSessions!.spec!.sessionId).toBe('real-child-1')
    const stop = await tool('alflow_interrupt_node').execute({ ticketId, nodeId: 'spec' }, exec())
    expect(stop.ok).toBe(true)
    expect(stop.receipt).toEqual({ admitted: true, child: 'real-child-1', parent: 'main-1' })
  })
})

describe('可见性', () => {
  it('M4 的四个工具对任意已识别会话开放（#142 无项目 main）；上下文读取对节点子代理开放', () => {
    for (const name of ['alflow_dispatch', 'alflow_bind_node_child', 'alflow_record_result', 'alflow_interrupt_node']) {
      expect(tools.guardFn!({ name, agent: { sessionId: 'stranger' } })).toBeUndefined()
      expect(tools.guardFn!({ name, agent: { sessionId: 'main-1' } })).toBeUndefined()
    }
    for (const name of ['alflow_list_tickets', 'alflow_read_node_session']) {
      expect(tools.guardFn!({ name, agent: { sessionId: 'stranger' } })).toBeUndefined()
    }
    // P0-3 / P1-4：代提交与活动查询对节点子代理开放（工具内部再限定本票）。
    for (const name of ['alflow_commit_worktree', 'alflow_query_events']) {
      expect(tools.guardFn!({ name, agent: { sessionId: 'stranger' } })).toBeUndefined()
    }
  })
})
