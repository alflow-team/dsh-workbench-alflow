// D3 兜底：从节点子代理最后一条 assistant 消息里解析 <<<ALFLOW_RESULT>>> JSON 块（01 §19 D3）。
// 纯函数，host 的兜底结算与单测共用。票据 / 子代理输出都是数据，这里只做格式解析，不执行任何内容。
import type { ResultEnvelope } from './types'

export const RESULT_MARKER = '<<<ALFLOW_RESULT>>>'

export interface ParsedResult {
  status: ResultEnvelope['status']
  summary: string
  verdict?: 'pass' | 'fail'
  outputs?: string[]
  questions?: string[]
}

/** 平台 content blocks（或字符串）→ 纯文本。text / output_text 两种块都认。 */
export function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (typeof block === 'string') return block
      const text = (block as { text?: unknown } | null)?.text
      return typeof text === 'string' ? text : ''
    })
    .join('\n')
}

/**
 * 取最后一个 marker 之后的文本，跳过 ``` 围栏，截到第一个平衡的 `{...}` 再 JSON.parse。
 * status 只认 completed / failed / blocked（缺省 completed）；summary 为空时用 marker 前的正文末尾兜底；
 * verdict 只认 pass / fail；outputs / questions 只收字符串。解析不到返回 undefined。
 */
export function parseAlflowResult(text: string): ParsedResult | undefined {
  // 子代理常在 JSON 后面再补一个闭合标记（<<<ALFLOW_RESULT>>> {...} <<<ALFLOW_RESULT>>>），
  // 最后一个标记后面是空的；从最后一个标记往前逐个尝试，取第一个能解出 JSON 的。
  let idx = text.lastIndexOf(RESULT_MARKER)
  let json: string | undefined
  while (idx >= 0 && json === undefined) {
    json = extractJsonObject(text.slice(idx + RESULT_MARKER.length))
    // idx === 0 时 lastIndexOf(marker, -1) 会回到 0 造成死循环，必须显式退出
    if (json !== undefined || idx === 0) break
    idx = text.lastIndexOf(RESULT_MARKER, idx - 1)
  }
  if (idx < 0 || json === undefined) return undefined
  const before = text.slice(0, idx).trim()
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return undefined
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const status: ResultEnvelope['status'] = o.status === 'failed' || o.status === 'blocked' ? o.status : 'completed'
  const explicitSummary = typeof o.summary === 'string' ? o.summary.trim() : ''
  const summary = explicitSummary || before.slice(-2000) || '（子代理未给出摘要）'
  const verdict = o.verdict === 'pass' || o.verdict === 'fail' ? o.verdict : undefined
  const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  const outputs = strList(o.outputs)
  const questions = strList(o.questions)
  return {
    status,
    summary,
    ...(verdict ? { verdict } : {}),
    ...(outputs.length ? { outputs } : {}),
    ...(questions.length ? { questions } : {}),
  }
}

/** 从 s 里找第一个平衡的 JSON 对象（跳过 ```json 围栏与前后文字）；字符串内的括号与转义不计入深度。 */
function extractJsonObject(s: string): string | undefined {
  const start = s.indexOf('{')
  if (start < 0) return undefined
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < s.length; i++) {
    const c = s[i]
    if (inString) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') inString = true
    else if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return s.slice(start, i + 1)
    }
  }
  return undefined
}
