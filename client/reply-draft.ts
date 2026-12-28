// 详情页回复草稿：只存在前端 localStorage，按 ticket id 隔离。
// 离开详情 / 切换任务再回来，未发送的文字、附件、引用和直投目标都还在。
export interface ReplyDraft {
  text: string
  attachments: Array<{ name: string; path: string }>
  quote: { id: string; title: string } | null
  node: { nodeId: string; round: number } | null
  savedAt: number
}

const PREFIX = 'alflow.replyDraft.'

function storage(): Storage | undefined {
  try {
    return typeof globalThis === 'undefined' ? undefined : globalThis.localStorage
  } catch {
    return undefined
  }
}

export function isEmptyReplyDraft(draft: Pick<ReplyDraft, 'text' | 'attachments' | 'quote' | 'node'>): boolean {
  return !draft.text.trim() && draft.attachments.length === 0 && !draft.quote && !draft.node
}

export function loadReplyDraft(ticketId: string): ReplyDraft | undefined {
  let raw: string | null | undefined
  try {
    raw = storage()?.getItem(PREFIX + ticketId) ?? null
  } catch {
    return undefined
  }
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<ReplyDraft>
    if (!parsed || typeof parsed !== 'object') return undefined
    return {
      text: typeof parsed.text === 'string' ? parsed.text : '',
      attachments: Array.isArray(parsed.attachments)
        ? parsed.attachments
            .filter((a) => !!a && typeof a.name === 'string' && typeof a.path === 'string')
            .map((a) => ({ name: a.name, path: a.path }))
        : [],
      quote: parsed.quote && typeof parsed.quote.id === 'string' ? { id: parsed.quote.id, title: String(parsed.quote.title ?? '留言') } : null,
      node:
        parsed.node && typeof parsed.node.nodeId === 'string'
          ? { nodeId: parsed.node.nodeId, round: Number(parsed.node.round) || 0 }
          : null,
      savedAt: Number(parsed.savedAt) || 0,
    }
  } catch {
    return undefined
  }
}

export function saveReplyDraft(ticketId: string, draft: ReplyDraft): void {
  try {
    storage()?.setItem(PREFIX + ticketId, JSON.stringify(draft))
  } catch {
    // localStorage 满了 / 被禁用：草稿只是增强，不能影响正常回复。
  }
}

export function clearReplyDraft(ticketId: string): void {
  try {
    storage()?.removeItem(PREFIX + ticketId)
  } catch {
    // 同上，忽略。
  }
}
