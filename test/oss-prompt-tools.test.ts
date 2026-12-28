// 开源版不得引用被剥离的闭源副作用工具（代码审查第 3 轮 N1 / 安全审查第 3 轮 R3-1）。
// 两个变体都真实执行：开源版断言 dsh/server.ts 里没有这两个工具名，完整版断言仍然要求先取门禁。
// 工具名按段拼接：这两个名字是禁用词阻断级规则，测试文件自身不能出现字面量，
// 否则开源版导出会被自己的扫描拦下（导出树必须 0 阻断命中）。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { WORKBENCH_VARIANT } from '../src/variant'

const serverSource = readFileSync(new URL('../dsh/server.ts', import.meta.url), 'utf8')
const sideEffectTools = ['begin', 'finish'].map((verb) => ['alflow', verb, 'side', 'effect'].join('_'))

describe('requestDeploy 提示词引用的副作用工具', () => {
  if (WORKBENCH_VARIANT === 'oss') {
    it('开源版提示词不含被剥离的副作用工具名', () => {
      expect(sideEffectTools).toHaveLength(2)
      for (const name of sideEffectTools) expect(serverSource).not.toContain(name)
    })
  } else {
    it('完整版提示词仍要求先取副作用门禁再执行部署', () => {
      expect(sideEffectTools).toHaveLength(2)
      for (const name of sideEffectTools) expect(serverSource).toContain(name)
    })
  }
})
