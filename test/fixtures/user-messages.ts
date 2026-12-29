// #131 冻结契约 fixture（PRD §4.7）。字段命名按 #130 冻结契约 §4.1/§4.3：
// recipient=user && status=pending 且 title/whatUserMustDo/action.label/action.target 齐全才可渲染。
// 工作台 / H5 / 同步对比测试共用同一份字段口径（跨仓不直接 import，复制后以本文件为准）。

export interface FixtureMessage {
  id: string
  messageType: string
  recipient: 'user' | 'main' | 'log'
  status: 'pending' | 'resolved' | 'expired' | 'withdrawn'
  read: boolean
  title: string
  detail?: string
  whatUserMustDo?: string
  action?: { kind?: string; label?: string; target?: { surface: string; ticketId?: string; projectId?: string; focus?: string; url?: string } }
  ticketId?: string
  ticketNumber?: number
  projectId?: string
  createdAt: number
  updatedAt: number
  revision: number
  // 旧字段仅存在于 legacy fixture，新渠道不得读取。
  type?: string
  kind?: string
  actor?: string
}

const base = (over: Partial<FixtureMessage> & Pick<FixtureMessage, 'id' | 'messageType'>): FixtureMessage => ({
  recipient: 'user',
  status: 'pending',
  read: false,
  title: '需要你处理的一件事',
  detail: '这是只给处理区 / 消息卡片正文的 detail，不应出现在列表行里。',
  whatUserMustDo: '请打开后完成这件事',
  action: { kind: 'open', label: '去处理', target: { surface: 'ticket', ticketId: 't-1', focus: 'reply' } },
  ticketId: 't-1',
  ticketNumber: 131,
  projectId: 'p-1',
  createdAt: 1_800_000_000_000,
  updatedAt: 1_800_000_000_000,
  revision: 1,
  ...over,
})

export const USER_TODOS: FixtureMessage[] = [
  base({
    id: 'u-acceptance',
    messageType: 'user.acceptance',
    title: '验收：消息治理用户侧收敛',
    whatUserMustDo: '查看交付物并决定通过或打回',
    action: { kind: 'decide', label: '去验收', target: { surface: 'ticket', ticketId: 't-1', focus: 'acceptance' } },
  }),
  base({
    id: 'u-release-approval',
    messageType: 'user.release_approval',
    title: '审批发布计划 v1.36.50',
    whatUserMustDo: '确认发布计划后批准或驳回',
    action: { kind: 'approve', label: '去审批', target: { surface: 'ticket', ticketId: 't-1', focus: 'release-approval' } },
  }),
  base({
    id: 'u-release-result',
    messageType: 'user.release_result',
    title: 'v1.36.50 已上线',
    whatUserMustDo: '查看发布记录并确认已知悉',
    action: { kind: 'ack', label: '查看发布记录', target: { surface: 'ticket', ticketId: 't-1', focus: 'release-record' } },
  }),
  base({
    id: 'u-question',
    messageType: 'user.question',
    title: '子任务提问：采用哪个方案？',
    whatUserMustDo: '回复确认采用 A 还是 B 方案',
    action: { kind: 'answer', label: '去回复', target: { surface: 'ticket', ticketId: 't-1', focus: 'reply' } },
  }),
  base({
    id: 'u-review',
    messageType: 'user.review',
    title: '评审完成，请查看交付物',
    whatUserMustDo: '查看交付物并给出反馈',
    action: { kind: 'open', label: '查看交付物', target: { surface: 'ticket', ticketId: 't-1', focus: 'deliverable' } },
  }),
  base({
    id: 'u-confirm',
    messageType: 'user.confirm',
    title: '请确认下一步执行方式',
    whatUserMustDo: '确认后才会继续执行',
    action: { kind: 'confirm', label: '去确认', target: { surface: 'ticket', ticketId: 't-1', focus: 'confirm' } },
  }),
  base({
    id: 'u-effect-confirm',
    messageType: 'user.effect_confirm',
    title: '有一个副作用结果需要你确认',
    whatUserMustDo: '确认该操作是否已经生效',
    action: { kind: 'confirm', label: '确认结果', target: { surface: 'ticket', ticketId: 't-1', focus: 'effect-confirm' } },
  }),
  base({
    id: 'u-main-permission-lost',
    messageType: 'user.main_permission_lost',
    title: '你已不是项目 main 会话',
    whatUserMustDo: '如仍需要操作，请重新设为 main',
    action: { kind: 'claim', label: '查看 main 设置', target: { surface: 'project', projectId: 'p-1', focus: 'main-settings' } },
    ticketId: undefined,
    ticketNumber: undefined,
  }),
  base({
    id: 'u-external',
    messageType: 'user.acceptance',
    title: '去外部系统验收',
    whatUserMustDo: '在外部系统完成验收后回来',
    action: { kind: 'open', label: '打开外部系统', target: { surface: 'external', url: 'https://example.com/acceptance' } },
  }),
  base({
    id: 'u-read',
    messageType: 'user.question',
    title: '已经看过的待办仍待处理',
    whatUserMustDo: '读完仍需回复',
    read: true,
    revision: 3,
    action: { kind: 'answer', label: '去回复', target: { surface: 'ticket', ticketId: 't-1', focus: 'reply' } },
  }),
]

/** 非用户消息：任何用户渠道都必须 0 新增 / 不建卡 / 不计未读。 */
export const NON_USER_MESSAGES: FixtureMessage[] = [
  base({
    id: 'm-result-missing',
    messageType: 'main.result_missing',
    recipient: 'main',
    title: '子代理没有回写结果',
    whatUserMustDo: undefined,
    action: undefined,
    detail: '归 main 处理',
  }),
  base({
    id: 'm-disk-usage',
    messageType: 'main.disk_usage',
    recipient: 'main',
    title: '磁盘水位偏高',
    whatUserMustDo: undefined,
    action: undefined,
    ticketId: undefined,
    ticketNumber: undefined,
  }),
  base({
    id: 'l-env-ready',
    messageType: 'log.env_ready',
    recipient: 'log',
    title: '测试环境就绪',
    whatUserMustDo: undefined,
    action: undefined,
  }),
  base({
    id: 'l-progress',
    messageType: 'log.progress',
    recipient: 'log',
    title: '子代理进展',
    whatUserMustDo: undefined,
    action: undefined,
  }),
]

/** 旧数据 / 契约破坏：只有 legacy type/kind，或缺 canonical 必填字段（fail-closed）。 */
export const INVALID_MESSAGES: Array<Record<string, unknown>> = [
  { id: 'legacy-env', type: 'env_ready', actor: 'system', detail: '环境就绪', ticketId: 't-1', createdAt: 1, read: false },
  { id: 'legacy-agent', type: 'agent_message', actor: 'main', title: '进展', detail: '来自 main', kind: 'info', createdAt: 1, read: false },
  {
    id: 'missing-what',
    messageType: 'user.acceptance',
    recipient: 'user',
    status: 'pending',
    read: false,
    title: '缺 whatUserMustDo',
    action: { label: '去验收', target: { surface: 'ticket', ticketId: 't-1', focus: 'acceptance' } },
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
  },
  {
    id: 'missing-target',
    messageType: 'user.acceptance',
    recipient: 'user',
    status: 'pending',
    read: false,
    title: '缺 action.target',
    whatUserMustDo: '请验收',
    action: { label: '去验收' },
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
  },
  {
    id: 'missing-label',
    messageType: 'user.acceptance',
    recipient: 'user',
    status: 'pending',
    read: false,
    title: '缺 action.label',
    whatUserMustDo: '请验收',
    action: { target: { surface: 'ticket', ticketId: 't-1', focus: 'acceptance' } },
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
  },
  {
    id: 'bad-target',
    messageType: 'user.acceptance',
    recipient: 'user',
    status: 'pending',
    read: false,
    title: '非法 target',
    whatUserMustDo: '请验收',
    action: { label: '去验收', target: { surface: 'ticket', ticketId: 't-1' } },
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
  },
  {
    id: 'no-message-type',
    recipient: 'user',
    status: 'pending',
    read: false,
    title: '缺 messageType',
    whatUserMustDo: '请验收',
    action: { label: '去验收', target: { surface: 'ticket', ticketId: 't-1', focus: 'acceptance' } },
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
  },
  {
    id: 'unknown-type',
    messageType: 'user.unknown_future',
    recipient: 'user',
    status: 'pending',
    read: false,
    title: '未知但合法的 user 类型',
    whatUserMustDo: '按通用标签显示并保留原动作',
    action: { label: '去处理', target: { surface: 'ticket', ticketId: 't-1', focus: 'reply' } },
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
  },
]

/** 生命周期：同一事实（id 不变）revision 递增；关闭态非 pending。 */
export const LIFECYCLE: FixtureMessage[] = [
  base({ id: 'life-1', messageType: 'user.acceptance', title: '验收 v1', revision: 1, updatedAt: 1_800_000_000_000 }),
  base({
    id: 'life-1',
    messageType: 'user.acceptance',
    title: '验收 v2（内容更新）',
    whatUserMustDo: '更新后的要求',
    revision: 2,
    updatedAt: 1_800_000_100_000,
  }),
  base({ id: 'life-1', messageType: 'user.acceptance', status: 'resolved', revision: 3, updatedAt: 1_800_000_200_000 }),
  base({ id: 'life-2', messageType: 'user.question', status: 'expired', revision: 2, ticketId: 't-2' }),
  base({ id: 'life-3', messageType: 'user.review', status: 'withdrawn', revision: 2, ticketId: 't-3' }),
]
