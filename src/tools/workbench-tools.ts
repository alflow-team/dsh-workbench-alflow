// bot adapter 工具契约：#15 的两个只读工具。
//
// 这两个工具不属于 ALFLOW_TOOLS —— AlFlow 自己注册的 77 个 main / 节点工具集合。
// 适配层启用时用 AgentToolRegistry 只对 bot agent 注入这两个定义；未启用适配器时
// 不注册、不进入任何 agent 的可见工具表（PRD §6.6 / AC14–AC16）。
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { AlflowWorkbenchService, NavigateInput, TicketStatusInput } from '../host/alflow-workbench'

export const ALFLOW_WORKBENCH_TOOL_NAMES = ['alflow_ui_navigate', 'alflow_ticket_status'] as const

const text = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }]
const objectOutput = {
  schema: { type: 'json' as const },
  render: (_args: unknown, value: unknown) => text(value),
}

export interface AlflowWorkbenchToolLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  navigate(input: NavigateInput, options?: { source?: 'ui' | 'agent' }): Promise<any>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ticketStatus(input: TicketStatusInput): Promise<any>
}

/**
 * 返回两个 defineTool 定义。调用方（bot adapter）在启用时把它们交给
 * AgentToolRegistry 并只对 bot agent set(agent, names)；AlFlow 插件本身不调用本函数。
 */
export function createAlflowWorkbenchToolDefinitions(workbench: AlflowWorkbenchToolLike) {
  return [
    defineTool({
      name: 'alflow_ui_navigate',
      description: '在 AlFlow 工作台里代用户打开页面（只读导航，不改任务数据）：任务详情、看板、收件箱、某节点某轮的执行记录、票内文档。授权 / 写操作不在此工具范围。',
      parameters: {
        action: { type: 'string', required: true, description: 'open_ticket | open_board | open_inbox | open_round | open_document' },
        ticket: { type: 'string', description: '任务引用：id、#编号 / 编号、标题（子串唯一时可省 project）。open_board 可选，用于高亮定位' },
        project: { type: 'string', description: '项目 id 或名称；编号 / 标题跨项目重名时用来消歧；open_board / open_inbox 可选' },
        node: { type: 'string', description: 'open_round：节点 id 或标题，默认当前节点' },
        round: { type: 'integer', description: 'open_round：轮次序号，默认该节点最新一轮' },
        document: { type: 'string', description: 'open_document：alflow_ticket_status.documents 里的 href，或其 index（写成字符串）' },
        view: { type: 'string', description: 'open_board：kanban | list，默认保持当前' },
        event: { type: 'string', description: 'open_inbox：收件箱事件 id，高亮该条（一键回跳）' },
      },
      output: objectOutput,
      async execute(args: Record<string, unknown>) {
        return await workbench.navigate(args as NavigateInput, { source: 'agent' })
      },
    }),
    defineTool({
      name: 'alflow_ticket_status',
      description: '读取 AlFlow 任务的卡片级状态（节点 / 轮次 / 执行状态 / 等待原因 / 需要你的事 / 最近执行摘要 / 可打开的文档），或按 filter 列出任务。只读。',
      parameters: {
        ticket: { type: 'string', description: '任务引用（同上）；不给则进入列表模式' },
        project: { type: 'string', description: '项目 id 或名称（消歧 / 列表模式过滤）' },
        filter: { type: 'string', description: '列表模式：needs_you | open | waiting_human | running' },
        limit: { type: 'integer', description: '列表模式最多返回多少条，默认 20，最大 50' },
      },
      output: objectOutput,
      async execute(args: Record<string, unknown>) {
        return await workbench.ticketStatus(args as TicketStatusInput)
      },
    }),
  ]
}
