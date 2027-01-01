// #161 零模板引导的公共展示组件：scope pill、空态线框插图、AI 图标。
// 纯展示，不发起任何写入；文案来自设计 36（流程按工作区隔离 / 零模板引导）。
import type { Project } from '../src/domain/types'
import { workflowScopeInfo } from './workflow-scope'

/** 装饰性线框流程图（aria-hidden）：文字本身已表达空态，不靠插图传达信息。 */
export function FlowEmptyIllustration() {
  return (
    <svg
      className="af-flow-illus"
      width="280"
      height="104"
      viewBox="0 0 280 104"
      fill="none"
      aria-hidden="true"
      style={{ maxWidth: '100%', height: 'auto' }}
    >
      <rect x="6" y="34" width="64" height="38" rx="9" fill="var(--af-surface)" stroke="var(--af-border)" />
      <rect x="108" y="34" width="64" height="38" rx="9" fill="var(--af-surface)" stroke="var(--af-border)" />
      <rect x="210" y="34" width="64" height="38" rx="9" fill="var(--af-surface)" stroke="var(--af-border)" strokeDasharray="4 4" />
      <path d="M71 53h35M173 53h35" stroke="var(--af-border)" strokeWidth="1.5" />
      <circle cx="90" cy="53" r="3" fill="var(--af-accent)" />
      <circle cx="190" cy="53" r="3" fill="var(--af-accent)" />
      <path d="M140 14l2.8 6.7 6.7 2.8-6.7 2.8L140 33l-2.8-6.7-6.7-2.8 6.7-2.8L140 14z" fill="var(--af-accent)" />
      <circle cx="38" cy="53" r="4" fill="var(--af-accent-soft)" />
      <path d="M36.5 53l1.2 1.2 2-2.2" stroke="var(--af-accent)" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="140" cy="53" r="4" fill="var(--af-accent-soft)" />
      <circle cx="242" cy="53" r="4" fill="var(--af-warn-soft)" />
      <path d="M242 50.8v3.2M242 55.8h.01" stroke="var(--af-warn)" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

/** 作用域 pill：真实工作区「本工作区」，项目独立兜底「仅本项目」；title 解释边界。 */
export function ScopePill({ project }: { project?: Pick<Project, 'workspaceId'> }) {
  const scope = workflowScopeInfo(project)
  return (
    <span className="af-scope-pill" title={scope.title} data-scope={scope.kind}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 2 2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5" />
      </svg>
      {scope.label}
    </span>
  )
}

/** 线性 spark 图标（不用 emoji 当状态 / 动作图标）。 */
export function SparkIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3z" />
      <path d="M19 15l.8 2 2 .8-2 .8L19 21l-.8-2.4-2-.8 2-.8L19 15z" />
    </svg>
  )
}
