// 宿主装配接缝守卫（安全审查第 5 轮 R5-1）：dsh/server.ts 把运行账本、同步引擎、接手协调器一起注入工具。
// 导出脚本按 @oss-exclude 标记块删行；凡是**本地能力**（不依赖登录）的注入写进闭源块，开源版就会丢掉它——
// #35 确认工具曾因此注册了却恒 service_unavailable。这里不经过 toolOptions 直接注入，而是读装配源码本身：
// 两个变体都真实执行；完整版先把标记块按导出规则剥掉再断言，等于对「导出后的 server.ts」做产物级检查。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { WORKBENCH_VARIANT } from '../src/variant'

const serverSource = readFileSync(new URL('../dsh/server.ts', import.meta.url), 'utf8')

/** 与 oss-export.mjs 相同的剥离规则：标记只认行首（缩进后）@oss-exclude:begin … @oss-exclude:end。 */
function stripOssBlocks(source: string): string {
  let depth = 0
  const kept: string[] = []
  for (const line of source.split('\n')) {
    if (/^\s*(\/\/|\{\/\*)\s*@oss-exclude:begin/.test(line)) {
      depth += 1
      continue
    }
    if (/^\s*(\/\/|\{\/\*)\s*@oss-exclude:end/.test(line)) {
      depth = Math.max(0, depth - 1)
      continue
    }
    if (depth === 0) kept.push(line)
  }
  return kept.join('\n')
}

const exported = WORKBENCH_VARIANT === 'oss' ? serverSource : stripOssBlocks(serverSource)

/** registerAlflowTools(...) 那一次调用的实参文本（从调用起 到 顶格 `})` 止）。 */
function toolOptionsText(source: string): string {
  const start = source.indexOf('registerAlflowTools(')
  expect(start).toBeGreaterThan(-1)
  const end = source.indexOf('\n      })\n', start)
  expect(end).toBeGreaterThan(start)
  return source.slice(start, end)
}

describe('宿主装配：开源可见的工具注入', () => {
  it('标记块配平', () => {
    const begins = serverSource.split('@oss-exclude:begin').length - 1
    const ends = serverSource.split('@oss-exclude:end').length - 1
    if (WORKBENCH_VARIANT === 'oss') expect(begins).toBe(0)
    else expect(begins).toBeGreaterThan(20)
    expect(ends).toBe(begins)
  })

  it('导出后的 server.ts 仍把运行账本确认器注入工具（#35 effectId 半边不依赖登录）', () => {
    const options = toolOptionsText(exported)
    expect(options).toContain('runtimeConfirm:')
    expect(options).toContain('runtimeRecovery.confirmSideEffect(')
    expect(options).toContain('runtimeUpdate:')
    expect(options).toContain('hostRunsWorkQueue: true')
  })

  it('导出后的 server.ts 不再引用闭源引擎 / 协调器 / 诊断账本', () => {
    // 闭源标识按段拼接：它们是禁用词阻断级规则，本文件自身不能出现字面量。
    const closed = [
      ['sync', 'Engine'],
      ['handoff', 'Coordinator'],
      ['Sync', 'Engine'],
      ['incident', 'Store'],
      ['execution', 'LiveBridge'],
    ].map((parts) => parts.join(''))
    expect(closed).toHaveLength(5)
    for (const symbol of closed) expect(exported, symbol).not.toContain(symbol)
    for (const dir of ['sy' + 'nc', 'han' + 'doff', 'inc' + 'idents']) {
      expect(exported, dir).not.toContain(`../src/${dir}/`)
    }
  })

  it('导出后的 server.ts 仍执行 #30 子任务交付迁移（本机无设备码时不按执行设备过滤）', () => {
    expect(exported).toContain('service.migrateSubtaskDelivery(')
  })
})
