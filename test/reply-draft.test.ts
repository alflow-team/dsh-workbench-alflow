// 详情页回复草稿：按 ticket 存 localStorage，坏数据不炸。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { clearReplyDraft, isEmptyReplyDraft, loadReplyDraft, saveReplyDraft } from '../client/reply-draft'

const memoryStorage = () => {
  const data = new Map<string, string>()
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
    clear: () => data.clear(),
  }
}

describe('回复草稿', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage())
  })

  it('保存 / 读取 / 清空', () => {
    const draft = {
      text: ' 还没发 ',
      attachments: [{ name: 'a.png', path: '/tmp/a.png' }],
      quote: { id: 'm1', title: '留言' },
      node: { nodeId: 'ui-design', round: 2 },
      savedAt: 1,
    }
    saveReplyDraft('t1', draft)
    expect(loadReplyDraft('t1')).toEqual(draft)
    clearReplyDraft('t1')
    expect(loadReplyDraft('t1')).toBeUndefined()
  })

  it('空草稿判定 / 坏数据不炸', () => {
    expect(isEmptyReplyDraft({ text: '  ', attachments: [], quote: null, node: null })).toBe(true)
    expect(isEmptyReplyDraft({ text: 'x', attachments: [], quote: null, node: null })).toBe(false)
    localStorage.setItem('alflow.replyDraft.t2', '{bad json')
    expect(loadReplyDraft('t2')).toBeUndefined()
  })
})
