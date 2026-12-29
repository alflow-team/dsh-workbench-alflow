// #130 审查 N4 / AC-130-2：源码守卫 —— 消息统一写入入口 & 新增 messageType 必须进注册表。
// 直接往 state.inbox 写（绕过 appendMessageToState 的校验/确定性 id/事实合并/容量保护）应让测试失败。
import { describe, expect, it } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { MESSAGE_TYPES } from '../src/domain/messages'

const SRC = join(__dirname, '..', 'src')

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await sourceFiles(full))
    else if (entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

/** 允许直接操作 inbox 数组的文件：单一写入实现 + 同步远端合并/清理（不产生本机新事实）。 */
const INBOX_WRITE_ALLOWED: Record<string, string[]> = {
  'domain/messages.ts': ['inbox.push', 'state.inbox = trimInboxCapacity'],
  'sync/engine.ts': ['inbox.push', 'state.inbox = trimInboxCapacity', 'draft.inbox = draft.inbox.filter'],
}

describe('#130 AC-130-2 源码守卫：消息写入只能经统一入口', () => {
  it('state.inbox.push / state.inbox 整体赋值只出现在白名单文件（绕过统一写入即失败）', async () => {
    const violations: string[] = []
    for (const file of await sourceFiles(SRC)) {
      const rel = relative(SRC, file).replace(/\\/g, '/')
      const source = await readFile(file, 'utf8')
      const lines = source.split('\n')
      lines.forEach((line, index) => {
        const isPush = /\.inbox\.(push|unshift|splice)\s*\(/.test(line) || /(^|[^.\w])inbox\.push\s*\(/.test(line)
        const isAssign = /(?:state|draft|s)\.inbox\s*=\s*/.test(line)
        if (!isPush && !isAssign) return
        const allowed = INBOX_WRITE_ALLOWED[rel] ?? []
        if (!allowed.some((marker) => line.includes(marker))) {
          violations.push(`${rel}:${index + 1}: ${line.trim()}`)
        }
      })
    }
    expect(violations).toEqual([])
  })

  it('禁止逐字段直写 state.inbox（find / filter / 下标结果赋值），只能走 close/update helper', async () => {
    const violations: string[] = []
    for (const file of await sourceFiles(SRC)) {
      const rel = relative(SRC, file).replace(/\\/g, '/')
      const source = await readFile(file, 'utf8')
      source.split('\n').forEach((line, index) => {
        const indexed = /\.inbox\s*(?:\?\.)?\s*\[[^\]]+\]\s*!?\s*\.\s*[A-Za-z_$][\w$]*\s*(?:=(?!=)|\+=|-=)/.test(line)
        const viaCall = /\.inbox\s*(?:\?\.)?\s*\.(?:find|filter)\s*\([^\n]*?\)\s*(?:\[[^\]]+\])?\s*!?\s*\.\s*[A-Za-z_$][\w$]*\s*(?:=(?!=)|\+=|-=)/.test(line)
        if (indexed || viaCall) violations.push(`${rel}:${index + 1}: ${line.trim()}`)
      })
    }
    expect(violations).toEqual([])
  })

  it('动态 messageType 只允许出现在注册表驱动的写入/分类/查询链路（新文件绕过统一入口即失败）', async () => {
    const ALLOWED = new Set([
      'domain/messages.ts',
      'domain/message-lifecycle.ts',
      // #131 用户侧统一消费模型：只做 canonical 字段校验与归一化（透传 m.messageType），不生成/改写消息资格。
      'domain/user-message.ts',
      'domain/service.ts',
      'tools/index.ts',
    ])
    const violations: string[] = []
    for (const file of await sourceFiles(SRC)) {
      const rel = relative(SRC, file).replace(/\\/g, '/')
      const source = await readFile(file, 'utf8')
      source.split('\n').forEach((line, index) => {
        const match = /messageType\s*:\s*(.+)$/.exec(line)
        if (!match) return
        const value = match[1]!.trim()
        if (value.startsWith("'") || value.startsWith('"')) return
        // 类型注解 messageType: string / messageType: string | undefined 不是运行时写入。
        if (value.startsWith('string')) return
        if (ALLOWED.has(rel)) return
        violations.push(`${rel}:${index + 1}: ${line.trim()}`)
      })
    }
    expect(violations).toEqual([])
  })

  it('源码里出现的所有字面量 messageType 均已登记到注册表（新增类型必须先进注册表）', async () => {
    const unknown: string[] = []
    for (const file of await sourceFiles(SRC)) {
      const rel = relative(SRC, file).replace(/\\/g, '/')
      const source = await readFile(file, 'utf8')
      // 定义（messageType: '...'）、比较（=== / !==）、赋值（= '...'）三种写法；排除类型注解 `messageType: string`。
      const pattern = /messageType\s*(?::|===|!==|=)\s*['"]([^'"]+)['"]/g
      for (const match of source.matchAll(pattern)) {
        const value = match[1]!
        if (!/^(user|main|log)\./.test(value)) continue
        if (!MESSAGE_TYPES.includes(value)) unknown.push(`${rel}: ${value}`)
      }
    }
    expect(unknown).toEqual([])
  })

  it('注册表完整性自检为空，且 user/main/log 每个类型都有 resolveCondition 与渠道声明', async () => {
    const { MESSAGE_REGISTRY_LIST, registryIntegrityErrors } = await import('../src/domain/messages')
    expect(registryIntegrityErrors()).toEqual([])
    for (const entry of MESSAGE_REGISTRY_LIST) {
      expect(entry.resolveCondition).toBeTruthy()
      expect(entry.channels.length).toBeGreaterThan(0)
      if (entry.recipient === 'user' || entry.recipient === 'main' || entry.recipient === 'log') {
        expect(entry.description).toBeTruthy()
      }
    }
  })
})
