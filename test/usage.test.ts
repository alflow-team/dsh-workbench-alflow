import { describe, expect, it } from 'vitest'
import { addUsage, mergeUsage } from '../src/domain/usage'
import { usageOf } from '../src/host/round-outcome'

describe('token usage', () => {
  it('usageOf 只汇总 assistant/message 上报的 usage，多条相加', () => {
    const usage = usageOf([
      { type: 'user/message', data: { usage: { inputTokens: 999 } } },
      {
        type: 'assistant/message',
        data: { usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, reasoningTokens: 5, totalTokens: 120 } },
      },
      {
        type: 'assistant/message',
        data: { usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 30, totalTokens: 60 } },
      },
      { type: 'tool/result', data: { usage: { inputTokens: 999 } } },
    ])
    expect(usage).toEqual({
      inputTokens: 150,
      outputTokens: 30,
      cacheReadTokens: 90,
      reasoningTokens: 5,
      totalTokens: 180,
    })
    expect(usageOf(undefined)).toBeUndefined()
    expect(usageOf([{ type: 'assistant/message', data: {} }])).toBeUndefined()
  })

  it('addUsage 相加；mergeUsage 取最大值（重复回写不重复计数）', () => {
    expect(addUsage({ inputTokens: 100 }, { inputTokens: 20, outputTokens: 5 })).toEqual({
      inputTokens: 120,
      outputTokens: 5,
    })
    expect(mergeUsage({ inputTokens: 100, outputTokens: 10 }, { inputTokens: 120, outputTokens: 5 })).toEqual({
      inputTokens: 120,
      outputTokens: 10,
    })
    expect(mergeUsage(undefined, undefined)).toBeUndefined()
  })
})
