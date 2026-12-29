// #120：done 票的完成方式紧凑标签（看板卡片 / 列表行 / 详情页头部共用）。
// 只渲染票上已有的 completion / releaseRecord 数据；没有就不占位，不恢复 #52 删掉的完成方式列。
import type { Ticket, WorkflowDef } from './api'
import { completionTag } from './api'

export function CompletionTag(props: { ticket: Ticket; workflows?: WorkflowDef[] }) {
  const text = completionTag(props.ticket, props.workflows)
  if (!text) return null
  return (
    <span
      data-alflow-completion-tag
      style={{ fontSize: 10, lineHeight: '16px', padding: '0 5px', borderRadius: 3, background: 'var(--af-accent-soft)', color: 'var(--af-accent)', whiteSpace: 'nowrap' }}
    >
      {text}
    </span>
  )
}
