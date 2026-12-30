// 用户在 Agent 会话里回复（不走详情页）：agent 判断归属后用 alflow_record_user_reply 回写。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { classifyStopStatus } from '../src/host/stop-status'
import { ALFLOW_TOOLS, registerAlflowTools, type ToolRuntimeLike } from '../src/tools'
import type { WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = {
  templateId: 't-user-reply',
  name: 'user reply flow',
  version: '1',
  steps: [
    { id: 'dev', title: '开发' },
    { id: 'review', title: '审查' },
  ],
  edges: [{ from: 'dev', to: 'review' }],
}

class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, { name: string; execute(args: any, exec: any): Promise<any> }>()
  register(definition: unknown) {
    const tool = definition as { name: string; execute(args: any, exec: any): Promise<any> }
    this.registered.set(tool.name, tool)
  }
  guard() {
    return () => undefined
  }
}

let root: string
let service: WorkbenchService
let tools: FakeTools
let projectId: string
let ticketId: string

const exec = { agent: { sessionId: 'main-1' }, signal: new AbortController().signal }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-user-reply-'))
  service = new WorkbenchService(createStore(root))
  await service.importWorkflow(flow)
  const project = await service.createProject({ name: 'P', defaultWorkflowId: 't-user-reply' })
  projectId = project.id
  const ticket = await service.createTicket({ projectId, title: '登录页', creatorSessionId: 'main-1' })
  ticketId = ticket.id
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(['main-1']))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('recordUserReply（会话回复回写）', () => {
  it('清掉等待态、openQuestions 标记已回复、问题消息按条件关闭且不改 read', async () => {
    await service.askUser(ticketId, '回调地址用什么？')
    await service.recordNodeSession(ticketId, 'dev', {
      agentName: 't-1-dev-1',
      sessionId: 'child-1',
      round: 1,
    })

    const before = (await service.read()).state.tickets.find((t) => t.id === ticketId)!
    expect(before.waitReason).toBe('waiting_human')
    expect(before.openQuestions).toHaveLength(1)
    expect((await service.read()).state.inbox!.filter((e) => e.ticketId === ticketId && !e.read)).toHaveLength(1)

    const ticket = await service.recordUserReply(ticketId, { text: '用 https://example.com/cb', nodeId: 'dev' })

    expect(ticket.waitReason).toBeUndefined()
    expect(ticket.openQuestions![0]).toMatchObject({ repliedAt: expect.any(Number), answer: '用 https://example.com/cb' })
    expect(ticket.nodeSessions!.dev!.userRepliedAt).toEqual(expect.any(Number))
    const state = (await service.read()).state
    const question = state.inbox!.find((e) => e.ticketId === ticketId && e.messageType === 'user.question')!
    // #130：回复关闭事实（status=resolved），用户消息的 read 不由 host 自动改写。
    expect(question).toMatchObject({ status: 'resolved', read: false })
    expect(await service.listInbox({ ticketId })).toEqual([])
    expect(state.activities!.at(-1)).toMatchObject({ type: 'reply', actor: 'user' })

    // 回写后 stop-status 不再把它判成「待用户反馈」。
    expect(classifyStopStatus({ ticket, rounds: [], unreadInbox: [] })).toBeUndefined()
  })

  it('不在等待态时拒绝（新需求不该走这个工具）', async () => {
    await expect(service.recordUserReply(ticketId, { text: '再加个分享按钮' })).rejects.toMatchObject({
      code: 'ticket_not_waiting',
    })
  })

  it('工具已注册，所有角色都能调', () => {
    expect(ALFLOW_TOOLS).toContain('alflow_record_user_reply')
    expect(tools.registered.has('alflow_record_user_reply')).toBe(true)
  })

  it('工具执行：回写后返回 ok', async () => {
    await service.askUser(ticketId, '回调地址用什么？')
    const r = await tools.registered.get('alflow_record_user_reply')!.execute(
      { ticketId, text: '用 https://example.com/cb' },
      exec,
    )
    expect(r.ok).toBe(true)
    expect(r.ticket.waitReason).toBeUndefined()
  })
})
