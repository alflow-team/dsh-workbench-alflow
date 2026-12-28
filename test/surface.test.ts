// 子代理输出解析：平台 readSurface 的事件日志 → 可读 transcript（给详情抽屉和看板实时行用）。
import { describe, expect, it } from 'vitest'
import { parseTranscript, resultSummary, toolSummary } from '../src/host/surface'

const ev = (type: string, data: unknown, time: number) => ({ type, time, data })

/** 真机形状（2026-12-04，code-review 子代理）：system / user / assistant(reasoning+text+tool-call) / tool/result。 */
const surface = {
  session: { id: 's1', origin: 'subagent' },
  events: [
    ev('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'You are an AI agent…' }] } }, 1),
    ev(
      'user/message',
      { content: [{ type: 'text', text: '# 角色说明：标记审查员\n\n# 任务（TaskEnvelope）\n做审查，不要改代码' }] },
      2,
    ),
    ev(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '' },
            { type: 'text', text: '我先看 worktree 状态。' },
            {
              type: 'tool-call',
              name: 'run_code',
              arguments: JSON.stringify({
                code: 'const r = await tools.bash({ description: "Inspect worktree status", command: "git status" })\nreturn r',
              }),
            },
          ],
        },
      },
      3,
    ),
    ev(
      'tool/result',
      { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: JSON.stringify({ exitCode: 0, stdout: { text: 'clean' } }) }], isError: false } },
      4,
    ),
    ev('tool/result', { turn: 1, step: 2, message: { role: 'tool', content: [{ type: 'text', text: 'boom' }], isError: true } }, 5),
    ev('assistant/message', { turn: 1, step: 3, message: { role: 'assistant', content: [{ type: 'text', text: '审查通过\n细节：42/42 全绿' }] } }, 6),
  ],
}

describe('parseTranscript', () => {
  it('真机事件日志：任务 / 文字 / 工具调用（带 description）/ 工具结果（带 exit code）/ 错误计数', () => {
    const t = parseTranscript(surface)
    expect(t.items.map((i) => i.kind)).toEqual(['task', 'text', 'tool', 'result', 'result', 'text'])
    const tool = t.items[2]!
    expect(tool.tool).toBe('run_code')
    expect(tool.text).toBe('Inspect worktree status')
    const ok = t.items[3]!
    expect(ok.exitCode).toBe(0)
    expect(ok.text).toBe('clean')
    expect(ok.isError).toBe(false)
    const bad = t.items[4]!
    expect(bad.isError).toBe(true)
    expect(bad.text).toBe('boom')
    expect(t.toolCalls).toBe(1)
    expect(t.errors).toBe(1)
    expect(t.lastText).toBe('审查通过\n细节：42/42 全绿')
    expect(t.lastLine).toBe('审查通过')
    expect(t.updatedAt).toBe(6)
    expect(t.dropped).toBe(0)
  })

  it('system 提示与空 reasoning 不占条目', () => {
    const t = parseTranscript(surface)
    expect(t.items.some((i) => i.kind === 'reasoning')).toBe(false)
    expect(t.items.some((i) => i.text.includes('You are an AI agent'))).toBe(false)
  })

  it('兼容 { messages } 形状（user / assistant 文字 / tool 结果）', () => {
    const t = parseTranscript({
      messages: [
        { role: 'user', content: '看看' },
        { role: 'assistant', content: [{ type: 'text', text: '好的' }] },
        { role: 'tool', content: 'output', isError: false },
      ],
    })
    expect(t.items.map((i) => i.kind)).toEqual(['task', 'text', 'result'])
    expect(t.lastText).toBe('好的')
    expect(t.lastLine).toBe('好的')
  })

  it('最新一行优先取文字 / 工具调用，而不是最后一条工具结果', () => {
    const t = parseTranscript({
      events: [
        ev('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', name: 'run_code', arguments: '{"code":"tools.bash({ description: \\"跑测试\\" })"}' }] } }, 1),
        ev('tool/result', { message: { role: 'tool', content: [{ type: 'text', text: 'ok' }] } }, 2),
      ],
    })
    expect(t.lastLine).toBe('run_code · 跑测试')
    expect(t.lastText).toBe('')
  })

  it('只有工具结果时 lastLine 给 exit code；空 surface 不炸', () => {
    const only = parseTranscript({ events: [ev('tool/result', { message: { role: 'tool', content: [{ type: 'text', text: '{"exitCode":1,"stdout":{"text":"x"}}' }] } }, 1)] })
    expect(only.lastLine).toBe('工具结果（exit 1）')
    expect(parseTranscript(undefined).items).toEqual([])
    expect(parseTranscript(null).lastLine).toBe('')
  })

  it('超过 500 条只保留最近的，dropped 计数', () => {
    const events = Array.from({ length: 550 }, (_, i) =>
      ev('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: `line ${i}` }] } }, i),
    )
    const t = parseTranscript({ events })
    expect(t.items.length).toBe(500)
    expect(t.dropped).toBe(50)
    expect(t.items[0]!.text).toBe('line 50')
  })
})

describe('toolSummary', () => {
  it('arguments 自带 description 直接用；code 里的 tools.xxx({ description }) 也能抽出来', () => {
    expect(toolSummary('bash', JSON.stringify({ description: '列目录', command: 'ls' }))).toBe('列目录')
    expect(toolSummary('run_code', JSON.stringify({ code: "await tools.bash({ description: '跑测试', command: 'npm test' })" }))).toBe('跑测试')
  })

  it('没有 description 就给 tools.xxx(…)，再不行给代码第一行；非 JSON 原样', () => {
    expect(toolSummary('run_code', JSON.stringify({ code: '// note\nconst x = 1; await tools.read({ p: 1 })' }))).toBe('read(…)')
    expect(toolSummary('bash', 'ls -la')).toBe('ls -la')
    expect(toolSummary(undefined, undefined)).toBe('')
  })
})

describe('resultSummary', () => {
  it('平台 bash 结果 JSON：抽 stdout 文本 + exitCode；非 JSON 原样', () => {
    expect(resultSummary(JSON.stringify({ exitCode: 0, stdout: { text: 'hello\nworld' } }))).toEqual({ text: 'hello\nworld', exitCode: 0 })
    expect(resultSummary('plain text')).toEqual({ text: 'plain text' })
    // 工具结果给到 8000 字符（测试输出容易长），超出部分标 …(+N)
    const long = 'x'.repeat(9000)
    const r = resultSummary(long)
    expect(r.text.length).toBeLessThan(9000)
    expect(r.text).toMatch(/\(\+\d+\)$/)
  })
})
