// M21 流程完整性：done 遇到剩余正向节点必须显式跳过 + 原因；cancelled 不受限；simple-kanban 的 done 是节点不适用；
// main 直接上线写 deploy 活动 + deployedAt。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { ALFLOW_TOOLS, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { WorkflowDef } from '../src/domain/types'

type AnyTool = { name: string; execute(args: any, exec: any): Promise<any> }
class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, AnyTool>()
  guardFn?: (execution: GuardExecution) => string | undefined
  register(definition: unknown) {
    const t = definition as AnyTool
    this.registered.set(t.name, t)
  }
  guard(g: (e: GuardExecution) => string | undefined) {
    this.guardFn = g
    return () => undefined
  }
}

const flow: WorkflowDef = {
  templateId: 't-gate-flow',
  name: 'gate flow',
  version: '1',
  steps: [
    { id: 'spec', title: '需求' },
    { id: 'review', title: '评审' },
    { id: 'ship', title: '发布' },
  ],
  edges: [
    { from: 'spec', to: 'review' },
    { from: 'review', to: 'ship' },
  ],
}

const kanban: WorkflowDef = {
  templateId: 't-kanban-done-node',
  name: 'kanban',
  version: '1',
  steps: [
    { id: 'todo', title: '待开始' },
    { id: 'executing', title: '进行中' },
    { id: 'finished', title: '已完成' },
  ],
  edges: [
    { from: 'todo', to: 'executing' },
    { from: 'executing', to: 'finished' },
  ],
}

const acceptanceFlow: WorkflowDef = {
  templateId: 't-acceptance',
  name: 'acceptance',
  version: '1',
  steps: [
    { id: 'staging', title: '预发布' },
    { id: 'user-acceptance', title: '待用户验收', gate: true, skippable: false },
    { id: 'production', title: '上线', skippable: false },
  ],
  edges: [
    { from: 'staging', to: 'user-acceptance' },
    { from: 'user-acceptance', to: 'production' },
    { from: 'user-acceptance', to: 'staging', kind: 'reject' },
    { from: 'production', to: 'done' },
  ],
}

let root: string
let repo: string
let service: WorkbenchService
let tools: FakeTools
let projectId: string

const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })
const tool = (name: (typeof ALFLOW_TOOLS)[number]) => {
  const t = tools.registered.get(name)
  if (!t) throw new Error(`tool not registered: ${name}`)
  return t
}

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-gate-'))
  repo = join(root, 'repo')
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 't@t'])
  await git(repo, ['config', 'user.name', 't'])
  await writeFile(join(repo, 'f.txt'), 'base\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'init'])
  service = new WorkbenchService(createStore(root))
  await service.importWorkflow(flow)
  await service.importWorkflow(kanban)
  const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-gate-flow', repoPath: repo, releaseBranch: 'main' })
  projectId = p.id
  // #105：deploy_check / record_deploy 工具按票所属项目校验调用方。
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set())
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('M21 完成门禁', () => {
  it('还有后续节点时迁 done 必须 skipRemaining + 原因', async () => {
    const t = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'A' })
    await expect(service.moveTicket({ ticketId: t.id, to: 'done', actor: 'u' })).rejects.toMatchObject({ code: 'remaining_steps' })
    await expect(service.moveTicket({ ticketId: t.id, to: 'done', actor: 'u', skipRemaining: true })).rejects.toMatchObject({ code: 'remaining_steps' })
    const moved = await service.moveTicket({ ticketId: t.id, to: 'done', actor: 'u', skipRemaining: true, skipReason: '本地交付' })
    expect(moved.ticket.status).toBe('done')
    expect(moved.ticket.skippedSteps?.map((s) => s.title)).toEqual(['评审', '发布'])
    expect(moved.activity.text).toContain('跳过剩余节点')
    expect(moved.activity.text).toContain('本地交付')
  })

  it('走到最后一个节点后迁 done 不需要跳过；cancelled 任何时候都不受限', async () => {
    const t = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'B' })
    await service.moveTicket({ ticketId: t.id, to: 'review', actor: 'u' })
    await service.moveTicket({ ticketId: t.id, to: 'ship', actor: 'u' })
    const done = await service.moveTicket({ ticketId: t.id, to: 'done', actor: 'u' })
    expect(done.ticket.status).toBe('done')
    expect(done.ticket.skippedSteps).toBeUndefined()
    const c = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'C' })
    const cancelled = await service.moveTicket({ ticketId: c.id, to: 'cancelled', actor: 'u' })
    expect(cancelled.ticket.status).toBe('cancelled')
  })

  it('最后一个节点是 finished：executing → done 要跳过；走到 finished 后再 done 不用跳过', async () => {
    const p = await service.createProject({ name: 'K', defaultWorkflowId: 't-kanban-done-node' })
    const t = await service.createTicket({ creatorSessionId: 'main-1', projectId: p.id, title: 'D' })
    await service.moveTicket({ ticketId: t.id, to: 'executing', actor: 'u' })
    await expect(service.moveTicket({ ticketId: t.id, to: 'done', actor: 'u' })).rejects.toMatchObject({ code: 'remaining_steps' })
    await service.moveTicket({ ticketId: t.id, to: 'finished', actor: 'u' })
    const done = await service.moveTicket({ ticketId: t.id, to: 'done', actor: 'u' })
    expect(done.ticket.status).toBe('done')
    expect(done.ticket.skippedSteps).toBeUndefined()
  })

  it('main 直接上线：recordDeploy 写 deployedAt + deploy 活动；空说明 422', async () => {
    const t = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'E' })
    await expect(service.recordDeploy(t.id, '  ')).rejects.toMatchObject({ code: 'empty_deploy_summary' })
    const rev = await git(repo, ['rev-parse', 'HEAD'])
    const deployed = await service.recordDeploy(t.id, '生产部署完成，真机验收通过', 'main', { rev })
    expect(deployed.deployedAt).toBeTruthy()
    expect(deployed.deployedRev).toBe(rev)
    const { state } = await service.read()
    const activity = state.activities.find((a) => a.ticketId === t.id && a.type === 'deploy')
    expect(activity?.text).toContain('main 直接执行')
    expect(activity?.text).toContain('生产部署完成')
  })

  it('recordDeploy 必须传实际部署 rev；rev 不在主干时拒绝；合法 rev 记录成功', async () => {
    const t = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'E2' })
    await expect(service.recordDeploy(t.id, '缺 rev 上线')).rejects.toMatchObject({ code: 'deploy_rev_required' })
    await expect(service.recordDeploy(t.id, '错误 rev 上线', 'main', { rev: 'deadbeef' })).rejects.toMatchObject({ code: 'deploy_precondition' })
    const rev = await git(repo, ['rev-parse', 'HEAD'])
    const deployed = await service.recordDeploy(t.id, '合法 rev 上线', 'main', { rev })
    expect(deployed.deployedRev).toBe(rev)
    expect(deployed.deployedBranch).toBe('main')
  })

  it('alflow_deploy_check 注册且只读返回 rev/clean/ancestor', async () => {
    expect(ALFLOW_TOOLS).toContain('alflow_deploy_check')
    const t = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'E3' })
    const r = await tool('alflow_deploy_check').execute({ ticketId: t.id }, exec('main-1'))
    expect(r.ok).toBe(true)
    expect(r.rev).toBeTruthy()
    expect(r.clean).toBe(true)
    expect(r.ancestorOfRelease).toBe(true)
  })

  it('alflow_record_deploy 对 main 开放、未绑定会话拒绝；main 工具写 deployedAt', async () => {
    expect(ALFLOW_TOOLS).toContain('alflow_record_deploy')
    expect(tools.guardFn!({ name: 'alflow_record_deploy', agent: { sessionId: 's-other' } })).toBeUndefined()
    const t = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'F' })
    const rev = await git(repo, ['rev-parse', 'HEAD'])
    // 未绑定会话（也不是 main）不能直接调 record_deploy：record_actor_unbound。
    const stranger = await tool('alflow_record_deploy').execute({ ticketId: t.id, summary: 'hotfix 上线', rev }, exec('stranger'))
    expect(stranger).toMatchObject({ ok: false, error: { code: 'ticket_not_owner' } })
    const r = await tool('alflow_record_deploy').execute({ ticketId: t.id, summary: 'hotfix 上线', rev }, exec('main-1'))
    expect(r.ok).toBe(true)
    expect(r.ticket.deployedAt).toBeTruthy()
    expect(r.ticket.deployedRev).toBe(rev)
  })

  it('模板：功能测试和用户确认后才允许合并，预览环境不作为独立工作流节点', async () => {
    const wf = JSON.parse(await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8')) as WorkflowDef
    expect(wf.edges.some((e) => e.id === 'production-smoke-done' && e.to === 'done')).toBe(true)
    expect(wf.steps.some((s) => s.id === 'preview-deploy')).toBe(false)
    expect(wf.edges.some((e) => e.id === 'code-review-qa-testing' && e.to === 'qa-testing')).toBe(true)
    expect(wf.edges.some((e) => e.id === 'qa-testing-user-acceptance' && e.to === 'user-acceptance')).toBe(true)
    expect(wf.edges.some((e) => e.id === 'user-acceptance-merge' && e.to === 'merge')).toBe(true)
    expect(wf.edges.some((e) => e.id === 'merge-staging-deploy' && e.to === 'staging-deploy')).toBe(true)
    expect(wf.edges.some((e) => e.from === 'merge' && e.to === 'qa-testing')).toBe(false)
    const acceptance = wf.steps.find((s) => s.id === 'user-acceptance')!
    expect(acceptance).toMatchObject({ gate: true, skippable: false, approvalBy: 'user', requiresPreview: true })
    const merge = wf.steps.find((s) => s.id === 'merge')!
    expect(merge.requiresAcceptedCommit).toBe(true)
    expect(wf.steps.find((s) => s.id === 'release-approval')).toMatchObject({ approvalBy: 'user', approvalKind: 'release' })
    expect(wf.steps.find((s) => s.id === 'production-smoke')?.requiresReleaseLive).toBe(true)
  })
})

describe('待用户验收节点', () => {
  it('预发布后必须经过用户验收：不能直接完成，也不能跳过；验收通过才能上线，不通过打回', async () => {
    await service.importWorkflow(acceptanceFlow)
    const p = await service.createProject({ name: '验收项目', defaultWorkflowId: 't-acceptance' })
    const t = await service.createTicket({ creatorSessionId: 'main-1', projectId: p.id, title: '验收票' })
    await expect(service.moveTicket({ ticketId: t.id, to: 'done', actor: 'u' })).rejects.toMatchObject({ code: 'remaining_steps' })
    await expect(service.moveTicket({ ticketId: t.id, to: 'done', actor: 'u', skipRemaining: true, skipReason: '想跳过验收' })).rejects.toMatchObject({
      code: 'critical_node_not_skippable',
    })
    await service.moveTicket({ ticketId: t.id, to: 'user-acceptance', actor: 'u' })
    await expect(service.moveTicket({ ticketId: t.id, to: 'production', actor: 'u' })).rejects.toMatchObject({ code: 'verdict_required' })
    const pass = await service.moveTicket({ ticketId: t.id, to: 'production', actor: 'u', verdict: 'pass' })
    expect(pass.ticket.status).toBe('production')

    const rejected = await service.createTicket({ creatorSessionId: 'main-1', projectId: p.id, title: '验收不通过' })
    await service.moveTicket({ ticketId: rejected.id, to: 'user-acceptance', actor: 'u' })
    const back = await service.moveTicket({ ticketId: rejected.id, to: 'staging', actor: 'u', verdict: 'fail' })
    expect(back.ticket.status).toBe('staging')
  })
})
