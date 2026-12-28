// #15 适配层工具契约：两个只读工具的定义（不注册进 AlFlow 的 ALFLOW_TOOLS）。
import { describe, expect, it } from 'vitest'
import { ALFLOW_TOOLS } from '../src/tools'
import {
  ALFLOW_WORKBENCH_TOOL_NAMES,
  createAlflowWorkbenchToolDefinitions,
} from '../src/tools/workbench-tools'

describe('bot adapter 的 alflow workbench 工具契约', () => {
  it('工具名只属于适配层，不在 ALFLOW_TOOLS（适配器未启用时零注入）', () => {
    expect([...ALFLOW_WORKBENCH_TOOL_NAMES]).toEqual(['alflow_ui_navigate', 'alflow_ticket_status'])
    for (const name of ALFLOW_WORKBENCH_TOOL_NAMES) expect(ALFLOW_TOOLS).not.toContain(name)
  })

  it('alflow_ui_navigate 把参数原样交给 service.navigate(source: agent)，alflow_ticket_status 走 ticketStatus', async () => {
    const calls: unknown[] = []
    const workbench = {
      navigate: async (input: unknown, options: unknown) => {
        calls.push({ input, options })
        return { ok: true, navId: 'nav_test' }
      },
      ticketStatus: async (input: unknown) => {
        calls.push({ input })
        return { ok: true, count: 0, tickets: [] }
      },
    }
    const definitions = createAlflowWorkbenchToolDefinitions(workbench as never) as Array<{
      name: string
      execute(args: Record<string, unknown>, exec?: unknown): Promise<unknown>
    }>
    expect(definitions.map((definition) => definition.name)).toEqual(['alflow_ui_navigate', 'alflow_ticket_status'])
    const nav = await definitions[0]!.execute({ action: 'open_ticket', ticket: '#15' })
    expect(nav).toEqual({ ok: true, navId: 'nav_test' })
    expect(calls[0]).toEqual({ input: { action: 'open_ticket', ticket: '#15' }, options: { source: 'agent' } })
    const status = await definitions[1]!.execute({ filter: 'needs_you', limit: 5 })
    expect(status).toEqual({ ok: true, count: 0, tickets: [] })
    expect(calls[1]).toEqual({ input: { filter: 'needs_you', limit: 5 } })
  })
})
