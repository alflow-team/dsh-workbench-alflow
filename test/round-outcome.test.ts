import { describe, expect, it } from 'vitest'
import { assistantTexts, deriveRoundOutcome, lastGoal, lastTurnEnd, stuckReasonOf } from '../src/host/round-outcome'
import type { RoundEvent } from '../src/host/round-outcome'

const start = (seq = 1): RoundEvent => ({ type: 'turn/start', seq, data: {} })
const end = (kind: string, error?: string, seq = 99): RoundEvent => ({
  type: 'turn/end',
  seq,
  data: { turn: 1, reason: { kind, ...(error ? { error: { message: error } } : {}) } },
})
const say = (text: string, seq = 2): RoundEvent => ({
  type: 'assistant/message',
  seq,
  data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
})
const goal = (phase: string, seq = 50): RoundEvent => ({
  type: 'goal/change',
  seq,
  data: { operation: 'complete', goal: { phase, objective: '把节点做完' } },
})

describe('deriveRoundOutcome', () => {
  it('goal complete + sentinel 在上一轮 + 最后一轮是总结：从上一轮 sentinel 回写', () => {
    const events = [
      start(1),
      say('做完了\n<<<ALFLOW_RESULT>>> {"status":"completed","verdict":"pass","summary":"上一轮结果"}', 2),
      end('completed', undefined, 3),
      start(4),
      say('## 交付结果：全部完成并验证', 5),
      goal('complete', 6),
      end('completed', undefined, 7),
    ]
    const out = deriveRoundOutcome(events)
    expect(out).toMatchObject({ status: 'completed', verdict: 'pass', summary: '上一轮结果', source: 'result', hasSentinel: true })
  })

  it('goal complete 但没有任何 sentinel：按 goal 判 completed', () => {
    const events = [start(), say('做完了，全部验证通过'), goal('complete'), end('completed')]
    expect(deriveRoundOutcome(events)).toMatchObject({ status: 'completed', source: 'goal', goalPhase: 'complete', hasSentinel: false })
  })

  it('早期 sentinel 不能越过新 turn：goal 仍 active 时按 blocked 处理，不自动完成', () => {
    const events = [
      start(1),
      say('<<<ALFLOW_RESULT>>> {"status":"completed","summary":"中间结果"}', 2),
      end('completed', undefined, 3),
      start(4),
      say('还在做，没写结果', 5),
      goal('active', 6),
    ]
    expect(deriveRoundOutcome(events)).toMatchObject({
      status: 'blocked',
      source: 'turn',
      goalPhase: 'active',
      hasSentinel: true,
      earlySentinel: true,
    })
  })

  it('goal 还是 active 但 turn 正常结束：判 blocked/agent_yielded，不自动完成', () => {
    const events = [start(), say('只做了一半'), end('completed'), goal('active')]
    expect(deriveRoundOutcome(events)).toMatchObject({
      status: 'blocked',
      source: 'turn',
      goalPhase: 'active',
      turnEndReason: 'completed',
    })
  })

  it('turn/end error：判 failed，带错误信息', () => {
    const events = [start(), say('执行失败'), end('error', 'transport failed')]
    const out = deriveRoundOutcome(events)
    expect(out).toMatchObject({ status: 'failed', source: 'turn', error: 'transport failed' })
    // 真实错误要进 summary，不能被 agent 最后一条文本盖掉。
    expect(out.summary).toContain('执行出错：transport failed')
    expect(out.runtimeInterrupted).toBeUndefined()
  })

  it('turn/end aborted/disposed：判运行时中断，不是 agent failed', () => {
    for (const kind of ['aborted', 'disposed']) {
      const out = deriveRoundOutcome([start(), say('跑到一半'), end(kind)])
      expect(out).toMatchObject({ status: 'failed', source: 'turn', turnEndReason: kind, runtimeInterrupted: true })
      expect(out.summary).toContain('运行时中断')
    }
  })

  it('turn/end error 是 DSH context 失活：判运行时中断', () => {
    const out = deriveRoundOutcome([
      start(),
      say('最后一条无关的 assistant 文本'),
      end('error', 'cannot get required service "workspaceRegistry" in inactive context'),
    ])
    expect(out).toMatchObject({ status: 'failed', source: 'turn', runtimeInterrupted: true })
    expect(out.summary).toContain('workspaceRegistry')
  })

  it('没有 goal、没有 sentinel、turn 正常结束：unknown，不猜', () => {
    const events = [start(), say('## 交付结果：看起来做完了'), end('completed')]
    expect(deriveRoundOutcome(events)).toMatchObject({ status: 'unknown', source: 'unknown', hasSentinel: false })
  })

  it('sentinel 在最后一轮：正常取 status/verdict', () => {
    const events = [start(), say('<<<ALFLOW_RESULT>>> {"status":"completed","verdict":"fail","summary":"审查不通过"}'), goal('complete')]
    const out = deriveRoundOutcome(events)
    expect(out).toMatchObject({ status: 'completed', verdict: 'fail', source: 'result' })
    expect(out.conflict).toBeUndefined()
  })

  it('sentinel 说 failed、goal 说 complete：标 conflict，调用方不自动结算', () => {
    const events = [start(), say('<<<ALFLOW_RESULT>>> {"status":"failed","summary":"挂了"}'), goal('complete')]
    expect(deriveRoundOutcome(events)).toMatchObject({ status: 'failed', source: 'result', conflict: true })
  })

  it('goal blocked / failed：按 goal 判', () => {
    expect(deriveRoundOutcome([start(), goal('blocked')])).toMatchObject({ status: 'blocked', source: 'goal' })
    expect(deriveRoundOutcome([start(), goal('failed')])).toMatchObject({ status: 'failed', source: 'goal' })
  })

  it('没有事件时用 fallbackText 解析 sentinel', () => {
    expect(deriveRoundOutcome(undefined, '做完了\n<<<ALFLOW_RESULT>>> {"status":"completed","summary":"兜底文本"}')).toMatchObject({
      status: 'completed',
      source: 'result',
      summary: '兜底文本',
    })
  })

  it('没有事件、没有 sentinel：unknown', () => {
    expect(deriveRoundOutcome(undefined, '只有一段总结')).toMatchObject({ status: 'unknown', source: 'unknown' })
  })

  it('assistantTexts / lastGoal / lastTurnEnd 的形状', () => {
    const events = [start(), say('第一段', 2), say('第二段', 3), goal('complete', 4), end('completed', undefined, 5)]
    expect(assistantTexts(events).map((x) => x.text)).toEqual(['第一段', '第二段'])
    expect(assistantTexts(events).every((x) => x.afterLastTurnStart)).toBe(true)
    expect(lastGoal(events)).toMatchObject({ phase: 'complete', operation: 'complete' })
    expect(lastTurnEnd(events)).toMatchObject({ kind: 'completed', turn: 1 })
  })

  it('stuckReasonOf：turn 没结束 / job 没 settle / 工具没返回 / 已 settle 不算', () => {
    const now = 1_000_000
    const threshold = 10 * 60_000
    expect(stuckReasonOf([{ type: 'turn/start', time: now - 20 * 60_000, data: {} }], now, threshold)).toContain('turn 已开始')
    expect(
      stuckReasonOf(
        [
          { type: 'turn/start', time: now - 20 * 60_000, data: {} },
          { type: 'job/registered', time: now - 15 * 60_000, data: { jobId: 'bash-1' } },
        ],
        now,
        threshold,
      ),
    ).toContain('bash-1')
    expect(
      stuckReasonOf(
        [
          { type: 'job/registered', time: now - 15 * 60_000, data: { jobId: 'bash-1' } },
          { type: 'job/settled', time: now - 14 * 60_000, data: { jobId: 'bash-1' } },
        ],
        now,
        threshold,
      ),
    ).toBeUndefined()
    // job 在后台跑，之后还有别的事件：不能因为「最后一条不是 job/registered」就漏掉未 settle 的 job。
    expect(
      stuckReasonOf(
        [
          { type: 'job/registered', time: now - 20 * 60_000, data: { jobId: 'bash-2' } },
          { type: 'assistant/message', time: now - 20 * 60_000, data: {} },
        ],
        now,
        threshold,
      ),
    ).toContain('bash-2')
    // 最后一条事件还很新：整体仍在推进，不因为老 job 误判卡住。
    expect(
      stuckReasonOf(
        [
          { type: 'job/registered', time: now - 20 * 60_000, data: { jobId: 'bash-3' } },
          { type: 'assistant/message', time: now - 60_000, data: {} },
        ],
        now,
        threshold,
      ),
    ).toBeUndefined()
    expect(stuckReasonOf([{ type: 'tool/call', time: now - 20 * 60_000, data: {} }], now, threshold)).toContain('工具调用')
    expect(stuckReasonOf([{ type: 'turn/start', time: now - 60_000, data: {} }], now, threshold)).toBeUndefined()
    // 模型重试中（最后一条是 llm/retry）不算卡住，避免把活跃重试误判成「异常阻塞」。
    expect(stuckReasonOf([{ type: 'llm/retry', time: now - 20 * 60_000, data: {} }], now, threshold)).toBeUndefined()
  })
})
