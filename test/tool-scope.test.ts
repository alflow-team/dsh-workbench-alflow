import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { MERGE_NODE_TOOLS, NODE_AGENT_TOOLS, RELEASE_NODE_TOOLS, isMergeNode, isReleaseDeployNode, isReleaseNode, nodeAgentTools } from '../src/host/tool-scope'
import type { Ticket } from '../src/domain/types'

type ScopeTicket = Pick<Ticket, 'workflowSteps'> & { workflowId?: Ticket['workflowId']; releaseTicket?: Ticket['releaseTicket'] }

const releaseTicket: ScopeTicket = {
  workflowId: 'release-flow',
  // #161：发版身份快照（kind:'release' 模板建票时写入）；纯函数测试用快照，不依赖固定 templateId。
  releaseTicket: true,
  workflowSteps: [
    { id: 'stocking', title: '备货' },
    { id: 'release-plan', title: '发布准备' },
    { id: 'release-approval', title: '待用户发布审批', gate: true },
    { id: 'production-deploy', title: '上线部署' },
    { id: 'production-smoke', title: '正式环境验证', gate: true },
    { id: 'release-rollback', title: '回滚正式发布', recoveryKind: 'release-rollback' },
  ],
}

const reqFlowTicket: ScopeTicket = {
  workflowId: 'req-flow',
  workflowSteps: [
    { id: 'dev-backend', title: '后端开发' },
    { id: 'merge', title: '代码合并' },
  ],
}

const softwareDevTicket: ScopeTicket = {
  workflowId: 'software-dev-standard',
  workflowSteps: [
    { id: 'dev-backend', title: '后端开发' },
    { id: 'code-review', title: '代码审查' },
    // software-dev-standard 自带 recoveryKind=release-rollback 的节点（审查 P1 回归夹具）
    { id: 'release-rollback', title: '回滚正式发布', recoveryKind: 'release-rollback' },
  ],
}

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
    expect(nodeAgentTools(ticket, 'dev-frontend')).not.toContain('alflow_merge_check')
  })

  it('AC-M2 #54：合并节点子代理只保留 alflow_merge_check，不再暴露 alflow_merge / alflow_record_merge', () => {
    const ticket = {
      workflowSteps: [
        { id: 'merge', title: '代码合并', opens_pr: true },
        { id: 'dev-backend', title: '后端开发' },
      ],
    }
    expect([...MERGE_NODE_TOOLS]).toEqual(['alflow_merge_check'])
    expect([...nodeAgentTools(ticket, 'merge')]).toEqual([...NODE_AGENT_TOOLS, 'alflow_merge_check'])
    expect(nodeAgentTools(ticket, 'merge')).not.toContain('alflow_merge')
    expect(nodeAgentTools(ticket, 'merge')).not.toContain('alflow_record_merge')
    // 非合并节点结果不变。
    expect([...nodeAgentTools(ticket, 'dev-backend')]).toEqual([...NODE_AGENT_TOOLS])
  })

  it('#106 isReleaseNode 认四个发版节点（备货 / 发布准备 / 上线部署 / recoveryKind=release-rollback）', () => {
    expect(RELEASE_NODE_TOOLS).toEqual([
      'alflow_record_merge',
      'alflow_record_deploy',
    ])
    for (const nodeId of ['stocking', 'release-plan', 'production-deploy', 'release-rollback']) {
      expect(isReleaseNode(releaseTicket, nodeId)).toBe(true)
      expect(nodeAgentTools(releaseTicket, nodeId)).toEqual(expect.arrayContaining([...NODE_AGENT_TOOLS, ...RELEASE_NODE_TOOLS]))
      // 不放开流转 / 合并 / 发版回写给发版节点子代理
      for (const denied of ['alflow_move_ticket', 'alflow_merge', 'alflow_record_release', 'alflow_prepare_release', 'alflow_execute_release', 'alflow_rollback_release']) {
        expect(nodeAgentTools(releaseTicket, nodeId)).not.toContain(denied)
      }
    }
    // 批处理 / 验收节点不是发版节点
    expect(isReleaseNode(releaseTicket, 'production-smoke')).toBe(false)
    expect(isReleaseNode(releaseTicket, 'release-approval')).toBe(false)
    expect(nodeAgentTools(releaseTicket, 'production-smoke')).not.toContain('alflow_record_deploy')
  })

  it('#106 req-flow / software-dev-standard 即使节点同名也不是发版节点', () => {
    expect(isReleaseNode(reqFlowTicket, 'dev-backend')).toBe(false)
    expect(isReleaseNode(softwareDevTicket, 'dev-backend')).toBe(false)
    expect(isReleaseNode(softwareDevTicket, 'code-review')).toBe(false)
    // 审查 P1 回归：别的流程自带 recoveryKind=release-rollback 也不得算发版节点
    expect(isReleaseNode(softwareDevTicket, 'release-rollback')).toBe(false)
    expect(nodeAgentTools(softwareDevTicket, 'release-rollback')).toEqual(NODE_AGENT_TOOLS)
    expect(nodeAgentTools(softwareDevTicket, 'release-rollback')).not.toContain('alflow_record_deploy')
    const rollbackOtherFlow: ScopeTicket = { workflowId: 'req-flow', workflowSteps: [{ id: 'release-rollback', recoveryKind: 'release-rollback' }] }
    expect(isReleaseNode(rollbackOtherFlow, 'release-rollback')).toBe(false)
    const sameIdOtherFlow: ScopeTicket = { workflowId: 'req-flow', workflowSteps: [{ id: 'stocking', title: '备货' }] }
    expect(isReleaseNode(sameIdOtherFlow, 'stocking')).toBe(false)
    expect(nodeAgentTools(sameIdOtherFlow, 'stocking')).not.toContain('alflow_record_deploy')
    expect(nodeAgentTools(reqFlowTicket, 'dev-backend')).toEqual(NODE_AGENT_TOOLS)
    expect(nodeAgentTools(softwareDevTicket, 'code-review')).toEqual(NODE_AGENT_TOOLS)
  })

  it('#106 P1 回归：内置 software-dev-standard 的 release-rollback 节点不是发版节点（读真实模板）', async () => {
    const template = JSON.parse(await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8')) as {
      steps: Ticket['workflowSteps']
    }
    expect(template.steps.some((s) => s.recoveryKind === 'release-rollback')).toBe(true)
    const ticket: ScopeTicket = { workflowId: 'software-dev-standard', workflowSteps: template.steps }
    expect(isReleaseNode(ticket, 'release-rollback')).toBe(false)
    expect(nodeAgentTools(ticket, 'release-rollback')).toEqual(NODE_AGENT_TOOLS)
  })

  it('#106 无 workflowSteps 快照的老票按模板 kind=release + 节点 id 认发版节点（不再看固定 templateId）', () => {
    const noSteps = (workflowId: string) => ({ workflowId, workflowSteps: undefined }) as unknown as ScopeTicket
    const releaseFlows = [
      { templateId: 'release-flow', kind: 'release' as const },
      { templateId: 'new-release-any-id', kind: 'release' as const },
    ]
    const plainFlows = [{ templateId: 'req-flow' }, { templateId: 'software-dev-standard' }]
    expect(isReleaseNode(noSteps('release-flow'), 'release-rollback', releaseFlows)).toBe(true)
    expect(isReleaseNode(noSteps('release-flow'), 'stocking', releaseFlows)).toBe(true)
    // 新建任意 id 的 kind:'release' 模板（迁移副本 / 新模板）同样生效（AC-161-04）。
    expect(isReleaseNode(noSteps('new-release-any-id'), 'production-deploy', releaseFlows)).toBe(true)
    expect(isReleaseNode(noSteps('new-release-any-id'), 'release-rollback', releaseFlows)).toBe(true)
    expect(isReleaseNode(noSteps('req-flow'), 'release-rollback', plainFlows)).toBe(false)
    expect(isReleaseNode(noSteps('software-dev-standard'), 'release-rollback', plainFlows)).toBe(false)
  })

  it('#161 发版语义：迁移副本 / 新 kind:release 模板拿 RELEASE_NODE_TOOLS，非发版身份模板没有', () => {
    const flows = [{ templateId: 'release-copy-9f2c', kind: 'release' as const }]
    const copy: ScopeTicket = { workflowId: 'release-copy-9f2c', workflowSteps: releaseTicket.workflowSteps }
    for (const nodeId of ['stocking', 'release-plan', 'production-deploy', 'release-rollback']) {
      expect(isReleaseNode(copy, nodeId, flows)).toBe(true)
      expect(nodeAgentTools(copy, nodeId, flows)).toEqual(expect.arrayContaining([...RELEASE_NODE_TOOLS]))
    }
    expect(isReleaseDeployNode(copy, 'production-deploy', flows)).toBe(true)
    // 模板缺失 / 不是 kind:release → 不给发版工具（fail-closed）。
    expect(isReleaseNode(copy, 'production-deploy', [{ templateId: 'release-copy-9f2c' }])).toBe(false)
    expect(nodeAgentTools(copy, 'production-deploy', [{ templateId: 'release-copy-9f2c' }])).toEqual(NODE_AGENT_TOOLS)
    // 没有模板表也没有 releaseTicket 快照 → fail-closed（不再按模板 id 猜）。
    const noFlag: ScopeTicket = { workflowId: 'release-flow', workflowSteps: releaseTicket.workflowSteps }
    expect(isReleaseNode(noFlag, 'production-deploy')).toBe(false)
    expect(isReleaseDeployNode(noFlag, 'production-deploy')).toBe(false)
    // 快照字段：recoveryKind / evidence / deploymentScope 在 kind:release 流程里同样认。
    const semantic: ScopeTicket = {
      workflowId: 'release-copy-9f2c',
      workflowSteps: [
        { id: 'go-live', title: '上线', evidence: 'deploy', deploymentScope: 'production' },
        { id: 'rollback-it', title: '回滚', recoveryKind: 'release-rollback' },
        { id: 'verify-live', title: '验证', requiresReleaseLive: true },
        { id: 'approve', title: '审批', approvalBy: 'user', approvalKind: 'release', gate: true },
      ],
    }
    expect(isReleaseNode(semantic, 'go-live', flows)).toBe(true)
    expect(isReleaseDeployNode(semantic, 'go-live', flows)).toBe(true)
    expect(isReleaseNode(semantic, 'rollback-it', flows)).toBe(true)
    expect(isReleaseDeployNode(semantic, 'rollback-it', flows)).toBe(true)
    expect(isReleaseNode(semantic, 'verify-live', flows)).toBe(true)
    // 审批门禁节点不能写上线记录。
    expect(isReleaseDeployNode(semantic, 'approve', flows)).toBe(false)
  })

  it('#106 QA r1 P2-1：能写上线记录的节点只有 production-deploy / release-rollback', () => {
    expect(isReleaseDeployNode(releaseTicket, 'production-deploy')).toBe(true)
    expect(isReleaseDeployNode(releaseTicket, 'release-rollback')).toBe(true)
    expect(isReleaseDeployNode(releaseTicket, 'stocking')).toBe(false)
    expect(isReleaseDeployNode(releaseTicket, 'release-plan')).toBe(false)
    expect(isReleaseDeployNode(releaseTicket, 'production-smoke')).toBe(false)
    expect(isReleaseDeployNode(reqFlowTicket, 'production-deploy')).toBe(false)
    expect(isReleaseDeployNode(softwareDevTicket, 'release-rollback')).toBe(false)
    const noSteps = (workflowId: string) => ({ workflowId, workflowSteps: undefined }) as unknown as ScopeTicket
    // #161：发版身份从模板 kind:release 派生（调用方传模板表），节点按 id / 字段判定。
    const releaseFlows = [{ templateId: 'release-flow', kind: 'release' as const }]
    const plainFlows = [{ templateId: 'req-flow' }, { templateId: 'software-dev-standard' }]
    expect(isReleaseDeployNode(noSteps('release-flow'), 'production-deploy', releaseFlows)).toBe(true)
    expect(isReleaseDeployNode(noSteps('release-flow'), 'release-rollback', releaseFlows)).toBe(true)
    expect(isReleaseDeployNode(noSteps('release-flow'), 'stocking', releaseFlows)).toBe(false)
    expect(isReleaseDeployNode(noSteps('req-flow'), 'production-deploy', plainFlows)).toBe(false)
    expect(isReleaseDeployNode(noSteps('req-flow'), 'production-deploy')).toBe(false)
  })

  it('#106 合并节点工具集保持原样：只有合并三件套，不含发版四件套', () => {
    const ticket: ScopeTicket = {
      workflowId: 'software-dev-standard',
      workflowSteps: [{ id: 'merge', title: '代码合并', evidence: 'merge' }],
    }
    expect(nodeAgentTools(ticket, 'merge')).toEqual(expect.arrayContaining([...NODE_AGENT_TOOLS, ...MERGE_NODE_TOOLS]))
    expect(nodeAgentTools(ticket, 'merge')).not.toContain('alflow_record_deploy')
  })
})
