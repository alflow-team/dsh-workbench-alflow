import { describe, expect, it, vi } from 'vitest'
import { assistantSegmentForTicket, checkpointText, createSessionEventWatcher, sessionIdOf, type SessionEvent } from '../src/host/session-events'
import type { WorkbenchService } from '../src/domain/service'

const flush = () => new Promise((r) => setTimeout(r, 10))

function harness(options: { mainSessionId?: string; items?: Array<{ ticketNumber?: number; nodeId: string; reason: string; suggestedAction: string }> } = {}) {
  let handler: ((session: unknown, event: SessionEvent) => void) | undefined
  const sendCheckpoint = vi.fn(async (_sessionId: string, _text: string) => undefined)
  const settle = vi.fn(async (_sessionId: string) => undefined)
  const orchestrationSnapshot = vi.fn(async (_options?: { projectId?: string }) => ({
    items: options.items ?? [{ ticketNumber: 25, nodeId: 'dev', reason: 'stuck', suggestedAction: 'alflow_interrupt_node' }],
    protocol: ['先 alflow_record_result 再 alflow_move_ticket'],
  }))
  const service = {
    read: async () => ({ state: {
      projects: [{ id: 'p-1' }],
      tickets: [{ archived: false, projectId: 'p-1', sessionId: options.mainSessionId ?? 'main-1' }],
    } }),
    orchestrationSnapshot,
  } as unknown as WorkbenchService
  const w = createSessionEventWatcher({
    service,
    on: (h) => {
      handler = h
      return () => undefined
    },
    sendCheckpoint,
    settle,
    log: () => undefined,
  })
  return { w, sendCheckpoint, settle, orchestrationSnapshot, emit: (session: unknown, event: SessionEvent) => handler!(session, event) }
}

describe('session event watcher', () => {
  it('sessionIdOf 兼容 session.id / session.header.id', () => {
    expect(sessionIdOf({ id: 'a' })).toBe('a')
    expect(sessionIdOf({ header: { id: 'b' } })).toBe('b')
    expect(sessionIdOf(undefined)).toBe('')
  })

  it('checkpointText 包含待处理项和协议', () => {
    const text = checkpointText({
      items: [{ ticketNumber: 25, nodeId: 'dev', reason: 'stuck', suggestedAction: 'alflow_interrupt_node' }],
      protocol: ['先 alflow_record_result 再 alflow_move_ticket'],
    })
    expect(text).toContain('#25 dev/stuck')
    expect(text).toContain('alflow_interrupt_node')
    expect(text).toContain('alflow_record_result')
  })

  it('compaction/summary：项目 main 会话注入检查点', async () => {
    const h = harness()
    h.emit({ header: { id: 'main-1' } }, { type: 'compaction/summary' })
    await flush()
    expect(h.sendCheckpoint).toHaveBeenCalledTimes(1)
    expect(h.sendCheckpoint.mock.calls[0]![0]).toBe('main-1')
    expect(h.sendCheckpoint.mock.calls[0]![1]).toContain('#25 dev/stuck')
    expect(h.orchestrationSnapshot).toHaveBeenCalledWith({ projectId: 'p-1', filter: 'needs_decision', limit: 8 })
    h.w.dispose()
  })

  it('compaction/summary：不是项目 main 的会话不注入', async () => {
    const h = harness({ mainSessionId: 'other' })
    h.emit({ header: { id: 'child-1' } }, { type: 'compaction/summary' })
    await flush()
    expect(h.sendCheckpoint).not.toHaveBeenCalled()
    h.w.dispose()
  })

  it('turn/end error：立即触发 settlement；正常结束不触发', async () => {
    const h = harness()
    h.emit({ header: { id: 'child-1' } }, { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'boom' } } } })
    await flush()
    expect(h.settle).toHaveBeenCalledWith('child-1')
    h.settle.mockClear()
    h.emit({ header: { id: 'child-2' } }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await flush()
    expect(h.settle).not.toHaveBeenCalled()
    h.w.dispose()
  })

  it('assistantSegmentForTicket：同一 main 上并行的两张票各拿各的回话（#62 / #59 串写事故）', () => {
    const ev = (type: string, time: number, text: string) => ({ type, time, data: { message: { role: type === 'user/message' ? 'user' : 'assistant', content: [{ type: 'text', text }] } } })
    const events = [
      ev('user/message', 1000, '[AlFlow 用户回复]\n任务：#62「答题反馈链路」\n项目：英语启蒙助手\n\n现在真机上是跑的这个版本的代码吗？'),
      ev('assistant/message', 2000, '真机包 f459944b 只含 #57b，不含 #62 的改动。'),
      ev('assistant/message', 3000, '冲突处理记录……'),
      ev('user/message', 4000, '[AlFlow 用户回复]\n任务：#59「RTC 偶发无法识别」\n项目：英语启蒙助手\n\n啥结论？'),
      ev('assistant/message', 5000, '先回 #59，再继续打 APK……'),
    ]
    expect(assistantSegmentForTicket(events, 62, 1000)).toBe('真机包 f459944b 只含 #57b，不含 #62 的改动。\n\n冲突处理记录……')
    expect(assistantSegmentForTicket(events, 59, 4000)).toBe('先回 #59，再继续打 APK……')
    expect(assistantSegmentForTicket(events, 61, 1000)).toBeUndefined()
  })

  it('turn/end：有原始事件时按票分段写回话，不把一张票的回话复制到另一张', async () => {
    const ev = (type: string, time: number, text: string) => ({ type, time, data: { message: { role: type === 'user/message' ? 'user' : 'assistant', content: [{ type: 'text', text }] } } })
    const events = [
      ev('user/message', 1000, '[AlFlow 用户回复]\n任务：#62「时延」\n\n真机上是这个版本吗？'),
      ev('assistant/message', 2000, '#62 的回答'),
      ev('user/message', 3000, '[AlFlow 用户回复]\n任务：#59「ASR」\n\n啥结论？'),
      ev('assistant/message', 4000, '#59 的回答'),
    ]
    const recordMainReply = vi.fn(async () => undefined)
    const service = {
      read: async () => ({
        state: {
          projects: [],
          tickets: [
            { id: 't-62', number: 62, pendingMainReply: { sessionId: 'main-1', askedAt: 900 } },
            { id: 't-59', number: 59, pendingMainReply: { sessionId: 'main-1', askedAt: 2900 } },
          ],
        },
      }),
    } as unknown as WorkbenchService
    let handler: ((session: unknown, event: SessionEvent) => void) | undefined
    const w = createSessionEventWatcher({
      service,
      on: (h) => {
        handler = h
        return () => undefined
      },
      readSession: async () => ({ events }),
      recordMainReply,
      log: () => undefined,
    })
    handler!({ header: { id: 'main-1' } }, { type: 'turn/end' })
    await flush()
    expect(recordMainReply).toHaveBeenCalledTimes(2)
    expect(recordMainReply).toHaveBeenCalledWith('t-62', 'main-1', '#62 的回答', undefined)
    expect(recordMainReply).toHaveBeenCalledWith('t-59', 'main-1', '#59 的回答', undefined)
    w.dispose()
  })

  it('turn/end：拿不到原始事件时只写最近回复的那张票，不串写', async () => {
    const recordMainReply = vi.fn(async () => undefined)
    const service = {
      read: async () => ({
        state: {
          projects: [],
          tickets: [
            { id: 't-62', number: 62, pendingMainReply: { sessionId: 'main-1', askedAt: 1000 } },
            { id: 't-59', number: 59, pendingMainReply: { sessionId: 'main-1', askedAt: 3000 } },
          ],
        },
      }),
    } as unknown as WorkbenchService
    let handler: ((session: unknown, event: SessionEvent) => void) | undefined
    const w = createSessionEventWatcher({
      service,
      on: (h) => {
        handler = h
        return () => undefined
      },
      readSurface: async () => ({ events: [{ type: 'assistant/message', time: 4000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '最后一条回话' }] } } }] }),
      recordMainReply,
      log: () => undefined,
    })
    handler!({ header: { id: 'main-1' } }, { type: 'turn/end' })
    await flush()
    expect(recordMainReply).toHaveBeenCalledTimes(1)
    expect(recordMainReply).toHaveBeenCalledWith('t-59', 'main-1', '最后一条回话', undefined)
    w.dispose()
  })
})
