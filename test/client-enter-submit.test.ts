// #116 工作台「回车即提交」的输入法组合保护：纯函数覆盖组合中回车不提交 / 组合后回车提交，
// 并静态守住客户端里不再出现散落的 nativeEvent.isComposing / keyCode === 229 判断。
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { isEnterSubmitKey, isImeComposingEvent, shouldSubmitOnEnter, type ImeKeyLike } from '../client/enter-submit'

const enter = (over: Partial<ImeKeyLike & { shiftKey?: boolean }> = {}) => ({
  key: 'Enter',
  keyCode: 13,
  which: 13,
  ...over,
})

describe('#116 输入法组合中回车不提交', () => {
  it('原生 / React 的 isComposing 为 true：不提交', () => {
    expect(shouldSubmitOnEnter(enter({ isComposing: true }))).toBe(false)
    expect(shouldSubmitOnEnter(enter({ nativeEvent: { isComposing: true } }))).toBe(false)
    expect(isImeComposingEvent(enter({ nativeEvent: { isComposing: true } }))).toBe(true)
  })

  it('Safari 先 compositionend 再 keydown（isComposing=false）时按 keyCode 229 拦截', () => {
    expect(shouldSubmitOnEnter(enter({ keyCode: 229, which: 229 }))).toBe(false)
    expect(shouldSubmitOnEnter(enter({ keyCode: 13, nativeEvent: { keyCode: 229 } }))).toBe(false)
    expect(isImeComposingEvent(enter({ keyCode: 229 }))).toBe(true)
  })

  it('compositionstart / compositionend 维护的组合状态为 true：即使事件没带 isComposing 也不提交', () => {
    expect(shouldSubmitOnEnter(enter(), { composing: true })).toBe(false)
    expect(isEnterSubmitKey(enter(), true)).toBe(false)
  })
})

describe('#116 组合结束后回车提交', () => {
  it('组合上屏回车被拦截，compositionend 之后立刻按回车（keyCode 13）即提交，不等待时间窗口', () => {
    const state = { composing: false }
    // compositionstart：组合开始，回车只上屏。
    state.composing = true
    expect(shouldSubmitOnEnter(enter({ keyCode: 229, which: 229 }), state)).toBe(false)
    // compositionend：组合结束；没有节流 / 延迟窗口，下一次回车必须马上能提交。
    state.composing = false
    expect(shouldSubmitOnEnter(enter(), state)).toBe(true)
    expect(isEnterSubmitKey(enter(), state.composing)).toBe(true)
  })

  it('非 Enter、Shift+Enter（多行输入框）与禁用态不提交，普通 Enter 提交', () => {
    expect(shouldSubmitOnEnter(enter({ key: 'a', keyCode: 65 }))).toBe(false)
    expect(shouldSubmitOnEnter(enter({ shiftKey: true }))).toBe(true)
    expect(shouldSubmitOnEnter(enter({ shiftKey: true }), { allowShiftNewline: true })).toBe(false)
    expect(shouldSubmitOnEnter(enter(), { enabled: false })).toBe(false)
    expect(shouldSubmitOnEnter(enter())).toBe(true)
  })
})

describe('#116 客户端回车提交统一走 enter-submit 工具', () => {
  const clientDir = new URL('../client/', import.meta.url)
  const files = readdirSync(clientDir).filter((f) => /\.(ts|tsx)$/.test(f))
  const guarded = [
    'panel.tsx', 'detail.tsx', 'flow-templates.tsx', 'model-picker.tsx',
  ]
  const read = (name: string) => readFileSync(new URL(name, clientDir), 'utf8')

  it('新会话 / 建任务 / 建项目 / 模板 / 设备名 / 回复框所在组件都接入了 useEnterSubmit', () => {
    for (const file of guarded) {
      const source = read(file)
      expect(source).toContain("from './enter-submit'")
      expect(source).toContain('useEnterSubmit(')
    }
  })

  it('不再散落 ad-hoc 的 isComposing / keyCode 229 判断（只允许集中在 enter-submit.ts）', () => {
    for (const file of files) {
      if (file === 'enter-submit.ts') continue
      const source = read(file)
      expect(source).not.toMatch(/nativeEvent\.isComposing/)
      expect(source).not.toMatch(/\.isComposing\b/)
      expect(source).not.toMatch(/keyCode\s*===\s*229/)
      expect(source).not.toMatch(/keyCode\s*==\s*229/)
    }
  })
})
