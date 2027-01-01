// #155 · AI 介入频率：全局三档配置（前端 / 后端共用的纯数据契约）。
// 设置存在 WorkbenchSettings（本机全局，不随设备同步）；默认「有疑必问」= 现状。

export type AiIntervention = 'autonomous' | 'key_only' | 'ask_on_doubt'

/** 三档的展示顺序（与 UI 设计 §3.3 一致）。 */
export const AI_INTERVENTION_MODES: readonly AiIntervention[] = ['autonomous', 'key_only', 'ask_on_doubt']

/** 缺省档 = 有疑必问（= 现状；旧 store 无字段时行为不变）。 */
export const DEFAULT_AI_INTERVENTION: AiIntervention = 'ask_on_doubt'

export const AI_INTERVENTION_LABEL: Record<AiIntervention, string> = {
  autonomous: '全自动',
  key_only: '关键决策才问',
  ask_on_doubt: '有疑必问',
}

export function isAiIntervention(value: unknown): value is AiIntervention {
  return value === 'autonomous' || value === 'key_only' || value === 'ask_on_doubt'
}

/** 读值收敛：非法 / 缺失统一落到默认档（前端只做读侧兜底；写入校验由服务端负责）。 */
export function normalizeAiIntervention(value: unknown): AiIntervention {
  return isAiIntervention(value) ? value : DEFAULT_AI_INTERVENTION
}

export function aiInterventionLabel(value: unknown): string {
  return AI_INTERVENTION_LABEL[normalizeAiIntervention(value)]
}

/**
 * #155：AI 自主决策的结构化审计载荷（Activity.type === 'ai_decision'，挂在 Activity.aiDecision）。
 * 时间 / 节点 / 轮次 / 当时档位来源由 Activity.at / nodeId / round 与 aiDecision 结构共同表达；
 * 前端在字段缺失时按任务轨迹「降级为普通事件行 + 标志 chip」渲染（设计 §3.7.5）。
 */
export interface AiDecisionRecord {
  /** 原请求来源：ask_user / questions / decision / review / feedback / open_question 等。 */
  source?: string
  /** 原请求（问题原文摘要）。 */
  request?: string
  /** 决定（选了什么）。 */
  decision?: string
  /** 理由 / 证据（结论式，不贴思维链、不写凭据）。 */
  rationale?: string
  /** 当时档位：全自动 / 关键决策才问 / 有疑必问。 */
  tier?: AiIntervention | string
}

/** blocked 四要素里「试过什么」的单条尝试（至少一条；结果 / 证据必填）。 */
export interface BlockedAttempt {
  /** 试过什么（动作）。 */
  attempt: string
  /** 结果 / 证据。 */
  outcome?: string
  /** 额外汇总证据（可省略）。 */
  evidence?: string
}

/** #155：blocked 四要素报告（写入侧校验非空；旧 blocked 票可缺，前端回退旧文案）。 */
export interface BlockedReport {
  /** 卡在哪（节点 / 步骤 / 外部对象 / 文件）。 */
  where: string
  /** 试过什么（每条 = 尝试 + 结果 / 证据；至少 1 条）。 */
  tried: BlockedAttempt[]
  /** 为什么解不了（根因 / 缺什么）。 */
  why: string
  /** 需要你做什么（给用户的具体动作）。 */
  whatYouMustDo: string
  /** 报告来源节点 / 轮次 / 时间（可选，展示 meta 用）。 */
  nodeId?: string
  round?: number
  at?: number
}
