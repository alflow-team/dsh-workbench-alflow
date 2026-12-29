// 「回车即提交」的输入法（IME）保护（#116）。
//
// 中文 / 日文输入法组合中按回车只是把候选上屏，但浏览器仍会派发 key === 'Enter' 的 keydown；
// 若直接提交，半截拼音会被当成正文提交（「新会话」会话标题输入框就是这个问题）。
// 统一判断依据：
// 1. KeyboardEvent.isComposing（React 里是 nativeEvent.isComposing）；
// 2. keyCode === 229（VK_PROCESSKEY）：Safari 会先派发 compositionend 再派发确认组合的
//    回车 keydown（WebKit bug 165004），那次 keydown 的 isComposing 已是 false，但 keyCode 仍是 229；
// 3. compositionstart / compositionend 维护的组合状态（兜底只派发 composition 事件的环境）。
//
// 组合结束后的下一次回车（keyCode 13）必须立即提交，所以这里不按 compositionend 的时间做延迟保护。
import { useCallback, useRef } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

/** 原生 KeyboardEvent 与 React 合成事件在 IME 判断上用到的字段。 */
export interface ImeKeyLike {
  key: string
  keyCode?: number
  which?: number
  isComposing?: boolean
  nativeEvent?: { isComposing?: boolean; keyCode?: number; which?: number } | null
}

/** 这次键盘事件是否处于输入法组合中（含 Safari 先 compositionend 后 keydown 的上屏回车）。 */
export function isImeComposingEvent(event: ImeKeyLike, composing = false): boolean {
  if (composing) return true
  if (event.isComposing || event.nativeEvent?.isComposing) return true
  return (
    event.keyCode === 229 ||
    event.which === 229 ||
    event.nativeEvent?.keyCode === 229 ||
    event.nativeEvent?.which === 229
  )
}

/** 这次键盘事件是否是应该触发提交的回车（Enter 且不在输入法组合中）。 */
export function isEnterSubmitKey(event: ImeKeyLike, composing = false): boolean {
  return event.key === 'Enter' && !isImeComposingEvent(event, composing)
}

export interface EnterSubmitOptions {
  /** true 时 Shift+Enter 不提交（多行输入框保留换行）。 */
  allowShiftNewline?: boolean
  /** false 时忽略回车（如 busy 中）。 */
  enabled?: boolean
}

/**
 * 纯函数：这次按键是否应触发「回车即提交」。
 * composing 是 compositionstart / compositionend 维护的状态；不依赖时间窗口，
 * 所以组合结束后的下一次回车（keyCode 13）会立即提交。
 */
export function shouldSubmitOnEnter(
  event: ImeKeyLike & { shiftKey?: boolean },
  state: { composing?: boolean; allowShiftNewline?: boolean; enabled?: boolean } = {},
): boolean {
  const { composing = false, allowShiftNewline = false, enabled = true } = state
  if (!enabled || !isEnterSubmitKey(event, composing)) return false
  if (allowShiftNewline && event.shiftKey) return false
  return true
}

/**
 * 给「回车即提交」的输入框用的 props：onKeyDown + composition 跟踪。
 * 用法：const enter = useEnterSubmit(submit)；<input {...enter} ... />。
 */
export function useEnterSubmit(onSubmit: () => void, options: EnterSubmitOptions = {}) {
  const { allowShiftNewline = false, enabled = true } = options
  const composingRef = useRef(false)
  const onCompositionStart = useCallback(() => {
    composingRef.current = true
  }, [])
  const onCompositionEnd = useCallback(() => {
    composingRef.current = false
  }, [])
  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (!shouldSubmitOnEnter(event, { composing: composingRef.current, allowShiftNewline, enabled })) return
      event.preventDefault()
      onSubmit()
    },
    [allowShiftNewline, enabled, onSubmit],
  )
  return { onKeyDown, onCompositionStart, onCompositionEnd }
}
