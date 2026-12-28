import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadOpenTicket, saveOpenTicket } from '../client/open-ticket-state'

afterEach(() => vi.unstubAllGlobals())

describe('任务详情选择跨右侧标签重挂载保存', () => {
  it('按工作区保存并恢复；关闭详情会清除', () => {
    const values = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    })
    saveOpenTicket('ws-a', 'ticket-1')
    expect(values.get('alflow.openTicket.ws-a')).toBe('ticket-1')
    expect(loadOpenTicket('ws-a')).toBe('ticket-1')
    expect(loadOpenTicket('ws-b')).toBe('')
    saveOpenTicket('ws-a', '')
    expect(loadOpenTicket('ws-a')).toBe('')
  })

  it('sessionStorage 不可用时仍由内存保持本次切换后的详情', () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
      removeItem: () => {
        throw new Error('blocked')
      },
    })
    saveOpenTicket('ws-memory', 'ticket-memory')
    expect(loadOpenTicket('ws-memory')).toBe('ticket-memory')
  })
})
