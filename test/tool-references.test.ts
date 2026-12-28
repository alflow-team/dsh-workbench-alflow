// 悬空工具引用守卫（#27 第 8 轮，QA 第 4 轮发现 #35 的确认工具随闭源块一起被剥掉）。
// 两个变体都真实执行：扫描保留源码（src / client / dsh/server.ts）里出现的所有 alflow_* 标识，
// 凡是工具名形态（alflow_verb_noun）却不在 ALFLOW_TOOLS 里的，直接判失败——
// 这样「提示词让 agent 调用某个工具，而该工具被闭源标记块剥掉」会在开源版 vitest 里立刻变红，
// 不再依赖人工发现。工具名按段拼接，避免测试文件自己出现禁用词字面量。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ALFLOW_TOOLS } from '../src/tools'
import { WORKBENCH_VARIANT } from '../src/variant'

const roots = ['src', 'client', 'dsh/server.ts']
const sourceExt = /\.(ts|tsx)$/

function collect(path: string, out: string[] = []): string[] {
  const stat = statSync(path)
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) collect(join(path, name), out)
  } else if (sourceExt.test(path)) {
    out.push(path)
  }
  return out
}

const files = roots.flatMap((root) => collect(root)).sort()
const toolPattern = new RegExp(['alflow', '_[a-z]+(?:_[a-z]+)+'].join(''), 'g')
const registered = new Set<string>(ALFLOW_TOOLS)

// 同前缀但不是 agent 工具的标识：宿主事件名 / 命令名 / 票号前缀 / 临时分支名。
// 新增此类标识时在这里登记；新增真实工具则必须同时进 ALFLOW_TOOLS 并注册。
const nonToolIdentifiers = new Set([
  'alflow_env',
  'alflow_host_managed_dispatch',
  'alflow_intake_clarification_required',
  // DSH 宿主内置的子代理消息工具，不是工作台注册的 alflow_* 工具（同前缀，全等放行）。
  'alflow_send_message',
  'alflow_ticket_status',
  'alflow_ui_navigate',
])

describe('工具引用守卫：源码里提到的 alflow_* 工具都必须已注册', () => {
  it('扫描范围非空且 ALFLOW_TOOLS 非空', () => {
    expect(files.length).toBeGreaterThan(50)
    expect(registered.size).toBeGreaterThan(20)
  })

  it(`${WORKBENCH_VARIANT}：源码中不存在指向未注册工具的引用`, () => {
    const dangling = new Map<string, Set<string>>()
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      for (const match of text.matchAll(toolPattern)) {
        const name = match[0]
        if (registered.has(name) || nonToolIdentifiers.has(name)) continue
        if (!dangling.has(name)) dangling.set(name, new Set())
        dangling.get(name)!.add(file)
      }
    }
    expect(
      [...dangling.entries()].map(([name, where]) => `${name} ← ${[...where].join(', ')}`),
    ).toEqual([])
  })

  it('开源版保留的运行时确认指令所指向的工具已注册', () => {
    const confirmTool = ['alflow', 'confirm', 'side', 'effect'].join('_')
    const recovery = readFileSync(new URL('../src/runtime/recovery.ts', import.meta.url), 'utf8')
    const effects = readFileSync(new URL('../src/runtime/effects.ts', import.meta.url), 'utf8')
    // 运行时通过常量 EFFECT_CONFIRMATION_TOOL 引用该工具名；常量值必须就是已注册的工具。
    expect(recovery).toContain('EFFECT_CONFIRMATION_TOOL')
    expect(effects).toContain(`EFFECT_CONFIRMATION_TOOL = '${confirmTool}'`)
    expect(registered.has(confirmTool)).toBe(true)
  })
})
