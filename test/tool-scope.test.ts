import { describe, expect, it } from 'vitest'
import { isMergeNode, nodeAgentTools } from '../src/host/tool-scope'

describe('tool-scope', () => {
  it('只按结构化合并语义授予合并工具，节点 id / 标题不决定权限', () => {
    const ticket = {
      workflowSteps: [
        { id: 'merge', title: '代码合并' },
        { id: 'ship-code', title: '发版', evidence: 'merge' as const },
      ],
    }
    expect(isMergeNode(ticket, 'merge')).toBe(false)
    expect(nodeAgentTools(ticket, 'merge')).not.toContain('alflow_merge_check')
    expect(isMergeNode(ticket, 'ship-code')).toBe(true)
    expect(nodeAgentTools(ticket, 'ship-code')).toContain('alflow_merge_check')
    expect(nodeAgentTools(ticket, 'ship-code')).toContain('alflow_merge')
    expect(nodeAgentTools(ticket, 'ship-code')).toContain('alflow_record_merge')
    expect(nodeAgentTools(ticket, 'dev-frontend')).not.toContain('alflow_merge_check')
    expect(nodeAgentTools(ticket, 'dev-frontend')).not.toContain('alflow_merge')
  })
})
