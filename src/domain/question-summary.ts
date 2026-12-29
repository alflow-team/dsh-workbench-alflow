// #141 收件箱消息可读性：把 openQuestion 的真实文本确定性压缩成收件箱行可直接看懂的文案。
// 纯函数（无 IO、无随机、不依赖时钟）：title ≤80 码点、whatUserMustDo ≤200 码点、detail ≤1000 码点。
// 只从问题原文提取，不编造原文没有的结论/选项；空文本给出明确的兜底文案。

export const QUESTION_TITLE_MAX = 80
export const QUESTION_MUST_MAX = 200
export const QUESTION_DETAIL_MAX = 1000
export const QUESTION_DETAIL_PREFIX = '等待用户决策：'

export interface QuestionHostCopy {
  title: string
  detail: string
  whatUserMustDo: string
}

/** 按 Unicode 码点截断（不拆代理对）；超长时末尾补「…」，结果长度 ≤ max。 */
export function clipCodepoints(text: string, max: number): string {
  if (max <= 0) return ''
  const chars = [...text]
  if (chars.length <= max) return text
  if (max === 1) return '…'
  return chars.slice(0, max - 1).join('') + '…'
}

/** 展示文本的码点数。 */
export function codepointLength(text: string): number {
  return [...text].length
}

/** 清洗原文：统一换行、去掉控制字符（保留换行），供 detail 使用。 */
export function sanitizeQuestionRaw(raw: unknown): string {
  return (typeof raw === 'string' ? raw : '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
}

/** 去掉常见 markdown 标记并把多行缩成可读单行文本（标题/必做文案用，不用于 detail）。 */
function toPlainText(raw: string): string {
  let text = raw
  // 代码块：去掉围栏标记，保留内部文字（不把内容当结论）。
  text = text.replace(/```[^\n]*\n?/g, '\n').replace(/```/g, ' ')
  // 图片 / 链接保留可读文字。
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  // 标题 / 引用 / 无序列表 / 有序列表前缀。
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '')
  text = text.replace(/^\s{0,3}>\s?/gm, '')
  text = text.replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gm, '')
  // 行内代码 / 粗体 / 下划线强调 / HTML 标签。
  text = text.replace(/`([^`]*)`/g, '$1')
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1')
  text = text.replace(/__([^_]+)__/g, '$1')
  text = text.replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
  text = text.replace(/\u00a0/g, ' ')
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim()
}

/** 句级切分：中文/英文句末标点或换行；列表行各自成为一句。 */
function splitSentences(plain: string): string[] {
  const chunks: string[] = []
  for (const line of plain.split('\n')) {
    let buffer = ''
    for (const ch of line) {
      buffer += ch
      if (ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?') {
        const sentence = buffer.trim()
        if (sentence) chunks.push(sentence)
        buffer = ''
      }
    }
    const rest = buffer.trim()
    if (rest) chunks.push(rest)
  }
  return chunks
}

/** 去掉句尾句号 / 分号 / 冒号（保留问号，问句本身要能看出在问什么）。 */
function trimTail(text: string): string {
  return text.replace(/[。；;：:\s]+$/u, '').trim()
}

/** 句子是否包含对用户的明确指令（请… / 回我… / 选 A / B / C… 等）。 */
function isDirectiveSentence(sentence: string): boolean {
  const s = sentence.trim()
  if (!s) return false
  if (/(?:^|[，,；;：:！!？?\s])请/u.test(s)) return true
  if (/请(?:你|选择|选|确认|回|提供|告诉|决定|检查|查看|重新|把|将|帮|添|按|用|给|发|完成|执行|联系|登录|填写|打开|不要|注意|在|先)/u.test(s)) return true
  if (/(?:^|[，,；;：:！!？?\s])(?:麻烦|劳烦|回我|回个|告诉我|通知我|帮我|需要你|请你)/u.test(s)) return true
  if (/[回告]我/u.test(s)) return true
  if (/(?:^|[，,；;：:！!？?\s])麻烦/u.test(s)) return true
  if (/(?:请你?|需要你|麻烦你?)\s*选/u.test(s)) return true
  if (/选\s*[A-Za-z0-9]/u.test(s)) return true
  if (/^(?:请|麻烦)?选择/u.test(s)) return true
  return false
}

/** 标题主题：取首句；首句过短（如「请选择：」）时补下一句，避免无信息标题。 */
function titleTopic(plain: string): string {
  const chunks = splitSentences(plain)
  if (!chunks.length) return ''
  let topic = trimTail(chunks[0]!)
  for (let index = 1; index < chunks.length && codepointLength(topic) < 8; index++) {
    const next = trimTail(chunks[index]!)
    if (!next) continue
    topic = topic ? `${topic}；${next}` : next
  }
  return topic
}

/** 指令句只取用户要做的那一段：带「回我「…」」引语时截到引语结束，避免把 agent 的后续计划也塞进行上。 */
function trimDirective(sentence: string): string {
  let s = trimTail(sentence)
  // 超长句子（如 emoji / 长前情）里指令出现在后段时，从指令词开始取窗口，避免截断把真正的指令切没。
  if (codepointLength(s) > QUESTION_MUST_MAX) {
    let start = -1
    for (const pattern of [
      /请(?:你|选择|选|确认|回|提供|告诉|决定|检查|查看|重新|把|将|帮|添|按|用|给|发|完成|执行|联系|登录|填写|打开|不要|注意|在|先)/u,
      /(?:^|[，,；;：:！!？?\s])请/u,
      /[回告]我/u,
      /麻烦/u,
      /需要你/u,
      /选\s*[A-Za-z0-9]/u,
    ]) {
      const match = pattern.exec(s)
      if (!match) continue
      let index = match.index
      if (index < s.length && /[，,；;：:！!？?\s]/u.test(s[index]!)) index += 1
      if (index > 0 && (start < 0 || index < start)) start = index
    }
    if (start > 0) s = s.slice(start)
  }
  const quotedReply = s.match(/^(.*?[回告]我[^「“"『]*[「“"『][^」”"』]*[」”"』])/u)
  return quotedReply?.[1] ?? s
}

/** whatUserMustDo：优先取问题里明确写出的指令/选择（最多合并前两条）；没有指令时用「回复：<问句/首句>」，不编造选项。 */
function whatUserMustDoValue(plain: string): string {
  const chunks = splitSentences(plain)
  if (!chunks.length) return ''
  const directives = chunks
    .filter(isDirectiveSentence)
    .map(trimDirective)
    .filter(Boolean)
  if (directives.length) {
    const picked: string[] = []
    for (const directive of directives) {
      if (picked.length >= 2) break
      const candidate = picked.length ? `${picked.join('；')}；${directive}` : directive
      if (codepointLength(candidate) > QUESTION_MUST_MAX) {
        if (!picked.length) picked.push(clipCodepoints(directive, QUESTION_MUST_MAX))
        break
      }
      picked.push(directive)
    }
    if (picked.length) return picked.join('；')
  }
  const questionSentence = chunks.find((chunk) => /[？?]/u.test(chunk) || /(?:吗|呢|么)[？?]?$/u.test(trimTail(chunk))) ?? chunks[0]
  const sentence = trimTail(questionSentence ?? '')
  if (!sentence) return ''
  const prefix = '回复：'
  return prefix + clipCodepoints(sentence, QUESTION_MUST_MAX - codepointLength(prefix))
}

/** 收件箱行标题（含 #N 前缀，≤80 码点）；问题为空时给明确兜底，不用泛化占位。 */
export function questionTitle(ticketNumber: number, question: string): string {
  const plain = toPlainText(sanitizeQuestionRaw(question))
  const prefix = `#${ticketNumber} `
  // 问题正文常以本票号开头（如「#116（输入法回车）…」）；已有前缀时去掉重复的 #N。
  const topic = titleTopic(plain).replace(new RegExp(`^#${ticketNumber}(?!\\d)\\s*`, 'u'), '')
  if (!topic) return clipCodepoints(`${prefix}有一个问题待你回复`, QUESTION_TITLE_MAX)
  return clipCodepoints(`${prefix}${topic}`, QUESTION_TITLE_MAX)
}

/** 收件箱行必做文案（≤200 码点）。 */
export function questionWhatUserMustDo(question: string): string {
  const plain = toPlainText(sanitizeQuestionRaw(question))
  return clipCodepoints(whatUserMustDoValue(plain), QUESTION_MUST_MAX) || '请打开任务查看完整问题并回复'
}

/** 详情正文：保留完整问题（按字段上限截断），并保留 legacy 识别需要的「等待用户决策：」前缀。 */
export function questionDetail(question: string): string {
  const raw = sanitizeQuestionRaw(question)
  const body = raw || '（问题正文为空，请打开任务查看上下文）'
  const budget = QUESTION_DETAIL_MAX - codepointLength(QUESTION_DETAIL_PREFIX)
  return QUESTION_DETAIL_PREFIX + clipCodepoints(body, budget)
}

/** user.question 事实的权威文案（host 生成 / 存量迁移 / askUser 共用）。 */
export function questionHostCopy(ticketNumber: number, question: string): QuestionHostCopy {
  return {
    title: questionTitle(ticketNumber, question),
    detail: questionDetail(question),
    whatUserMustDo: questionWhatUserMustDo(question),
  }
}
