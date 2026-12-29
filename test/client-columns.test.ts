// 看板列计算（纯函数）：所选流程的模板 ∪ 这套流程上票的快照，模板改版后新列立即出现；不同流程的列不混在一起。
import { describe, expect, it } from 'vitest'
import { SYSTEM_LABEL, boardColumns, columnLabel, completionTag, doneLabel, filterTickets, gateTargets, isGateStep, isUserGateTicket, labelSteps, listColumns, listLabelSteps, nodeFilterOptions, projectWorkflowIds, resolveFlowTemplateId, ticketsOfWorkflow } from '../client/api'
import type { Ticket, WorkflowDef } from '../src/domain/types'

const wf: WorkflowDef = {
  templateId: 't',
  name: 't',
  version: '1',
  steps: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }, { id: 'c', title: 'C' }],
  edges: [],
}
const ticket = (steps: WorkflowDef['steps']): Ticket => ({
  id: 'x', projectId: 'p', number: 1, title: 'x', description: '', status: 'a', priority: 'none', workflowId: 't',
  workflowSteps: steps, workflowEdges: [], labels: [], version: 1, archived: false, createdAt: 1, updatedAt: 1,
})

describe('系统态标签 / gate 判定', () => {
  it('系统态有中文标签；gate 只认 step.gate === true', () => {
    expect(SYSTEM_LABEL).toEqual({ blocked: '阻塞', done: '完成', cancelled: '取消' })
    expect(isGateStep([{ id: 'a' }, { id: 'cr', gate: true }], 'cr')).toBe(true)
    expect(isGateStep([{ id: 'a' }, { id: 'cr', gate: true }], 'a')).toBe(false)
    expect(isGateStep([{ id: 'a' }], 'done')).toBe(false)
  })

  it('用户等待态只认节点的 approvalBy / 无角色 gate，自定义节点 ID 和标题也生效', () => {
    const signoff = ticket([{ id: 'custom-signoff', title: '老板确认', approvalBy: 'user' }])
    expect(isUserGateTicket({ ...signoff, status: 'custom-signoff' })).toBe(true)
    const approval = ticket([{ id: 'custom-approval', title: '发货确认', gate: true }])
    expect(isUserGateTicket({ ...approval, status: 'custom-approval' })).toBe(true)
    expect(isUserGateTicket({ ...approval, status: 'a' })).toBe(false)
  })
})

describe('流程页默认流程', () => {
  it('当前项目绑定了流程就显示它，不是固定第一个；没绑定才退回第一个', () => {
    const simple: WorkflowDef = { ...wf, templateId: 'simple', name: '简易看板' }
    const standard: WorkflowDef = { ...wf, templateId: 'standard', name: '标准流程' }
    expect(resolveFlowTemplateId({ defaultWorkflowId: 'standard' }, [simple, standard])).toBe('standard')
    expect(resolveFlowTemplateId(undefined, [simple, standard])).toBe('simple')
    expect(resolveFlowTemplateId({ defaultWorkflowId: undefined }, [simple, standard])).toBe('simple')
  })
})

describe('gateTargets：gate 节点按审查结论过滤按钮', () => {
  const edges: WorkflowDef['edges'] = [
    { from: 'cr', to: 'merge', label: '通过', kind: 'forward' },
    { from: 'cr', to: 'dev', label: '打回', kind: 'reject' },
  ]
  it('fail 只留打回边 + 系统态', () => {
    expect(gateTargets(edges, 'cr', ['merge', 'dev', 'blocked', 'done', 'cancelled'], 'fail')).toEqual(['dev', 'blocked', 'done', 'cancelled'])
  })
  it('pass 不留打回边', () => {
    expect(gateTargets(edges, 'cr', ['merge', 'dev', 'blocked'], 'pass')).toEqual(['merge', 'blocked'])
  })
  it('老快照没有打回边时不过滤', () => {
    expect(gateTargets([{ from: 'cr', to: 'merge' }], 'cr', ['merge', 'dev'], 'fail')).toEqual(['merge', 'dev'])
  })
})

describe('boardColumns', () => {
  it('没有票时用模板节点 + 系统列', () => {
    expect(boardColumns([], [wf], { defaultWorkflowId: 't' } as never)).toEqual(['a', 'b', 'c', 'blocked', 'done', 'cancelled'])
  })
  it('老票快照里没有的新节点也出现在列里（模板改版后无需刷新）', () => {
    const old = ticket([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }])
    expect(boardColumns([old], [wf], { defaultWorkflowId: 't' } as never)).toEqual(['a', 'b', 'c', 'blocked', 'done', 'cancelled'])
  })
  it('老票独有的节点（模板已删）仍保留为列，避免票消失', () => {
    const legacy = ticket([{ id: 'a', title: 'A' }, { id: 'zz', title: '旧节点' }])
    expect(boardColumns([legacy], [wf], { defaultWorkflowId: 't' } as never)).toEqual(['a', 'b', 'c', 'zz', 'blocked', 'done', 'cancelled'])
  })
  it('列标题：模板新节点显示中文名，老票快照的节点也能显示', () => {
    const old = ticket([{ id: 'a', title: 'A旧名' }, { id: 'zz', title: '旧节点' }])
    const steps = labelSteps([old], [wf], { defaultWorkflowId: 't' } as never)
    expect(columnLabel(steps, 'c')).toBe('C')
    expect(columnLabel(steps, 'zz')).toBe('旧节点')
    expect(columnLabel(steps, 'a')).toBe('C'.length ? 'A' : 'A')
  })
})

describe('boardColumns：按流程切换（#18）', () => {
  const wf2: WorkflowDef = {
    templateId: 't2',
    name: 't2',
    version: '1',
    steps: [{ id: 'x', title: 'X' }, { id: 'y', title: 'Y' }],
    edges: [],
  }
  const base = (over: Partial<Ticket>): Ticket => ({
    id: 'id', projectId: 'p', number: 1, title: 'x', description: '', status: 'a', priority: 'none', workflowId: 't',
    workflowSteps: [], workflowEdges: [], labels: [], version: 1, archived: false, createdAt: 1, updatedAt: 1, ...over,
  })
  const onA = base({ id: 'a1', workflowId: 't', workflowSteps: [{ id: 'a', title: 'A' }] })
  const onB = base({ id: 'b1', workflowId: 't2', status: 'x', workflowSteps: [{ id: 'x', title: 'X' }] })
  const project = { defaultWorkflowId: 't', workflowIds: ['t', 't2'] } as never

  it('列只来自所选流程：另一套流程的节点不混进来', () => {
    expect(boardColumns([onA, onB], [wf, wf2], project, 't')).toEqual(['a', 'b', 'c', 'blocked', 'done', 'cancelled'])
    expect(boardColumns([onA, onB], [wf, wf2], project, 't2')).toEqual(['x', 'y', 'blocked', 'done', 'cancelled'])
  })

  it('不传所选流程时用项目默认流程', () => {
    expect(boardColumns([onA, onB], [wf, wf2], project)).toEqual(['a', 'b', 'c', 'blocked', 'done', 'cancelled'])
  })

  it('同一套流程里老票独有的节点仍保留为列，避免票消失', () => {
    const legacy = base({ id: 'b2', workflowId: 't2', status: 'zz', workflowSteps: [{ id: 'zz', title: '旧节点' }] })
    expect(boardColumns([legacy], [wf, wf2], project, 't2')).toEqual(['x', 'y', 'zz', 'blocked', 'done', 'cancelled'])
  })

  it('ticketsOfWorkflow 只留这套流程的票；老票没有 workflowId 时不排除', () => {
    const legacy = base({ id: 'legacy', workflowId: '' })
    expect(ticketsOfWorkflow([onA, onB, legacy], 't2').map((t) => t.id)).toEqual(['b1', 'legacy'])
    expect(ticketsOfWorkflow([onA, onB, legacy], '').map((t) => t.id)).toEqual(['a1', 'b1', 'legacy'])
  })

  it('projectWorkflowIds：默认流程排第一；老项目只有默认流程', () => {
    expect(projectWorkflowIds({ defaultWorkflowId: 't', workflowIds: ['t2'] }, [wf, wf2])).toEqual(['t', 't2'])
    expect(projectWorkflowIds({ defaultWorkflowId: 't' }, [wf, wf2])).toEqual(['t'])
    expect(projectWorkflowIds(undefined, [wf, wf2])).toEqual(['t'])
  })

  it('labelSteps 按所选流程给列标题', () => {
    const steps = labelSteps([onA, onB], [wf, wf2], project, 't2')
    expect(columnLabel(steps, 'y')).toBe('Y')
    expect(columnLabel(steps, 'c')).toBe('c')
  })
})

describe('doneLabel：完成方式展示', () => {
  const base = (over: Partial<Ticket>): Ticket => ({
    id: 'id', projectId: 'p', number: 1, title: 'x', description: '', status: 'done', priority: 'none', workflowId: 't',
    workflowSteps: [], workflowEdges: [], labels: [], version: 1, archived: false, createdAt: 1, updatedAt: 1, ...over,
  })
  const withModes: WorkflowDef = {
    ...wf,
    completionModes: [{ id: 'released', name: '已上线', requiresVersion: true }, { id: 'unreleased', name: '未发布' }],
  }

  it('已上线带版本号 / 未发布 / 老票没有完成方式', () => {
    expect(doneLabel(base({ completion: { modeId: 'released', modeName: '已上线', version: '1.36.31', at: 1 } }), [withModes]))
      .toBe('完成 · 已上线 · 1.36.31')
    expect(doneLabel(base({ completion: { modeId: 'unreleased', at: 1 } }), [withModes])).toBe('完成 · 未发布')
    expect(doneLabel(base({}), [withModes])).toBe('完成')
  })

  it('老票没有 modeName 快照时按当前模板声明取名；非 done 不带完成方式', () => {
    expect(doneLabel(base({ completion: { modeId: 'released', version: '1.0.0', at: 1 } }), [withModes])).toBe('完成 · 已上线 · 1.0.0')
    expect(doneLabel(base({ status: 'a', completion: { modeId: 'released', version: '1.0.0', at: 1 } }), [withModes])).toBe('完成')
  })

  it('只有发布记录的票只显示版本号（不写死任何发版文案）', () => {
    expect(doneLabel(base({ releaseRecord: { version: '1.36.31', at: 1 } }), [withModes])).toBe('完成 · 1.36.31')
    // 完成方式 + 发布记录：版本号以发布记录为准。
    expect(doneLabel(base({
      completion: { modeId: 'released', modeName: '已上线', at: 1 },
      releaseRecord: { version: '1.36.32', at: 1 },
    }), [withModes])).toBe('完成 · 已上线 · 1.36.32')
  })
})

describe('completionTag：done 票的紧凑标签（#120）', () => {
  const base = (over: Partial<Ticket>): Ticket => ({
    id: 'id', projectId: 'p', number: 1, title: 'x', description: '', status: 'done', priority: 'none', workflowId: 't',
    workflowSteps: [], workflowEdges: [], labels: [], version: 1, archived: false, createdAt: 1, updatedAt: 1, ...over,
  })
  const withModes: WorkflowDef = {
    ...wf,
    completionModes: [{ id: 'released', name: '已上线', requiresVersion: true }, { id: 'unreleased', name: '未发布' }],
  }

  it('已上线带上线版本号（只取票上数据，不带「完成」前缀）', () => {
    expect(completionTag(base({ completion: { modeId: 'released', modeName: '已上线', version: '1.36.45', at: 1 } }), [withModes]))
      .toBe('已上线 · 1.36.45')
    expect(completionTag(base({ completion: { modeId: 'unreleased', at: 1 } }), [withModes])).toBe('未发布')
  })

  it('没有 modeName 快照时按本票流程声明的 name 取名', () => {
    expect(completionTag(base({ completion: { modeId: 'released', version: '1.0.0', at: 1 } }), [withModes])).toBe('已上线 · 1.0.0')
    // 方式名快照优先于模板改名后的声明。
    expect(completionTag(base({ completion: { modeId: 'released', modeName: '已发布', version: '1.0.0', at: 1 } }), [withModes])).toBe('已发布 · 1.0.0')
  })

  it('没有 completion 但有 releaseRecord.version：用「已上线 · <版本号>」', () => {
    expect(completionTag(base({ releaseRecord: { version: '1.36.31', at: 1 } }), [withModes])).toBe('已上线 · 1.36.31')
    // 完成方式 + 发布记录：版本号以发布记录为准（与 doneLabel 同源）。
    expect(completionTag(base({
      completion: { modeId: 'released', modeName: '已上线', at: 1 },
      releaseRecord: { version: '1.36.32', at: 1 },
    }), [withModes])).toBe('已上线 · 1.36.32')
  })

  it('老票（无 completion / 无 releaseRecord）与非 done 票不显示', () => {
    expect(completionTag(base({}), [withModes])).toBe('')
    expect(completionTag(base({ status: 'dev', completion: { modeId: 'released', modeName: '已上线', version: '1.0.0', at: 1 } }), [withModes])).toBe('')
    expect(completionTag(base({ status: 'cancelled' }), [withModes])).toBe('')
  })
})

describe('列表：两个筛选（流程列与完成方式列已删除）', () => {
  const releaseFlow: WorkflowDef = {
    ...wf,
    templateId: 't2',
    name: '发版流程',
    steps: [{ id: 'dev', title: '开发' }, { id: 'release-wait', title: '待发版' }],
    completionModes: [{ id: 'released', name: '已上线', requiresVersion: true }, { id: 'unreleased', name: '未发布' }],
  }
  const base = (over: Partial<Ticket>): Ticket => ({
    id: 'id', projectId: 'p', number: 1, title: 'x', description: '', status: 'a', priority: 'none', workflowId: 't',
    workflowSteps: [], workflowEdges: [], labels: [], version: 1, archived: false, createdAt: 1, updatedAt: 1, ...over,
  })
  const waiting = base({ id: 'w', workflowId: 't2', status: 'release-wait', workflowSteps: releaseFlow.steps })
  const shipped = base({
    id: 's', workflowId: 't2', status: 'done', workflowSteps: releaseFlow.steps,
    completion: { modeId: 'released', modeName: '已上线', version: '1.36.31', at: 1 },
  })
  const unreleased = base({
    id: 'u', workflowId: 't2', status: 'done', workflowSteps: releaseFlow.steps,
    completion: { modeId: 'unreleased', modeName: '未发布', at: 1 },
  })
  const legacyDone = base({ id: 'l', workflowId: 't', status: 'done', workflowSteps: wf.steps })
  const running = base({ id: 'r', workflowId: 't', status: 'a', workflowSteps: wf.steps })
  const all = [waiting, shipped, unreleased, legacyDone, running]
  const project = { defaultWorkflowId: 't', workflowIds: ['t', 't2'] } as never

  it('listColumns：两套流程的节点都在，票不会因为列被裁剪而消失（默认流程的节点排前面）', () => {
    expect(listColumns(all, [releaseFlow, wf], project)).toEqual(['a', 'b', 'c', 'dev', 'release-wait', 'blocked', 'done', 'cancelled'])
  })

  it('listLabelSteps：任何流程的节点都能显示中文名', () => {
    const steps = listLabelSteps(all, [releaseFlow, wf], project)
    expect(columnLabel(steps, 'release-wait')).toBe('待发版')
    expect(columnLabel(steps, 'c')).toBe('C')
  })

  it('filterTickets：按流程 / 当前节点筛选，可叠加', () => {
    expect(filterTickets(all, {}).map((t) => t.id)).toEqual(['w', 's', 'u', 'l', 'r'])
    expect(filterTickets(all, { workflowId: 't2' }).map((t) => t.id)).toEqual(['w', 's', 'u'])
    expect(filterTickets(all, { node: 'done' }).map((t) => t.id)).toEqual(['s', 'u', 'l'])
    expect(filterTickets(all, { node: 'release-wait' }).map((t) => t.id)).toEqual(['w'])
    // 叠加：流程 + 节点。
    expect(filterTickets(all, { workflowId: 't2', node: 'done' }).map((t) => t.id)).toEqual(['s', 'u'])
    expect(filterTickets(all, { workflowId: 't', node: 'done' }).map((t) => t.id)).toEqual(['l'])
    // 老票没有 workflowId：流程筛选不排除它，节点筛选照常。
    const legacy = base({ id: 'legacy', workflowId: '', status: 'a', workflowSteps: wf.steps })
    expect(filterTickets([...all, legacy], { workflowId: 't2' }).map((t) => t.id)).toEqual(['w', 's', 'u', 'legacy'])
    expect(filterTickets([...all, legacy], { workflowId: 't2', node: 'a' }).map((t) => t.id)).toEqual(['legacy'])
  })

  it('nodeFilterOptions：选项只来自有票的节点；节点名来自票的快照 / 模板 / 系统态名称', () => {
    // 有票的节点：a（默认流程）、release-wait（发版流程）、done（系统态）；没票的 b / c / blocked / cancelled 不出现。
    expect(nodeFilterOptions(all, [releaseFlow, wf], project)).toEqual([
      { id: 'a', name: 'A' },
      { id: 'release-wait', name: '待发版' },
      { id: 'done', name: '完成' },
    ])
    expect(nodeFilterOptions([running], [wf, releaseFlow], project)).toEqual([{ id: 'a', name: 'A' }])
    // 名字来自数据：模板里没有「待发版」这个节点，选项里就没有。
    expect(nodeFilterOptions([running, legacyDone], [wf], project).map((o) => o.name)).toEqual(['A', '完成'])
    // 系统态用系统态名称；模板已删的旧节点用票快照里的名字。
    const blocked = base({ id: 'bl', status: 'blocked', workflowSteps: wf.steps })
    const stale = base({ id: 'st', status: 'zz', workflowSteps: [{ id: 'zz', title: '旧节点' }] })
    expect(nodeFilterOptions([blocked, stale], [wf], project)).toEqual([
      { id: 'zz', name: '旧节点' },
      { id: 'blocked', name: '阻塞' },
    ])
  })

  it('客户端不再暴露软件发版专用筛选 / 判定', async () => {
    const api = await import('../client/api') as Record<string, unknown>
    for (const name of ['completionFilterOptions', 'isReleasedTicket', 'isAwaitingRelease', 'RELEASED_MODE_ID', 'RELEASED_MODE_NAME']) {
      expect(api[name], name).toBeUndefined()
    }
  })
})

describe('#30 子任务统一交付：可见性 / 分桶 / 交付文案 / 拖拽目标（纯函数）', () => {
  const deliveryFlow: WorkflowDef = {
    ...wf,
    steps: [
      { id: 'a', title: '开发' },
      { id: 'qa', title: '质量验收', evidence: 'qa', gate: true },
      { id: 'ua', title: '待用户验收', approvalBy: 'user' },
      { id: 'merge', title: '代码合并', evidence: 'merge' },
      { id: 'wait', title: '待发版', awaitingRelease: true },
    ],
    edges: [{ from: 'a', to: 'qa' }, { from: 'qa', to: 'ua' }, { from: 'ua', to: 'merge' }, { from: 'merge', to: 'wait' }],
  }
  const base = (over: Partial<Ticket>): Ticket => ({
    ...ticket(deliveryFlow.steps),
    workflowEdges: deliveryFlow.edges,
    ...over,
  })

  it('boardVisibleTickets：默认只留顶层；showSubtasks / reveal 全部显示；open_board 定位的子任务临时展开', async () => {
    const { boardVisibleTickets } = await import('../client/api')
    const parent = base({ id: 'p', number: 1 })
    const child = base({ id: 'c', number: 2, parentId: 'p' })
    expect(boardVisibleTickets([parent, child]).map((t) => t.id)).toEqual(['p'])
    expect(boardVisibleTickets([parent, child], { showSubtasks: true }).map((t) => t.id)).toEqual(['p', 'c'])
    expect(boardVisibleTickets([parent, child], { reveal: true }).map((t) => t.id)).toEqual(['p', 'c'])
    expect(boardVisibleTickets([parent, child], { forcedIds: new Set(['c']) }).map((t) => t.id)).toEqual(['p', 'c'])
    // 没有子任务时原样返回（不复制数组）。
    expect(boardVisibleTickets([parent])).toEqual([parent])
  })

  it('isDeliveryStep：只按节点字段判定交付节点（用户验收 / 待发版 / merge·deploy·release 证据 / 部署 / 恢复 / 发布门禁），质量验收不是', async () => {
    const { isDeliveryStep } = await import('../client/api')
    const byId = Object.fromEntries(deliveryFlow.steps.map((s) => [s.id, s]))
    expect(isDeliveryStep(byId['ua'])).toBe(true)
    expect(isDeliveryStep(byId['merge'])).toBe(true)
    expect(isDeliveryStep(byId['wait'])).toBe(true)
    expect(isDeliveryStep(byId['qa'])).toBe(false)
    expect(isDeliveryStep(byId['a'])).toBe(false)
    expect(isDeliveryStep({ id: 'x', deploymentScope: 'staging' })).toBe(true)
    expect(isDeliveryStep({ id: 'y', recoveryKind: 'merge-revert' })).toBe(true)
    expect(isDeliveryStep({ id: 'z', requiresReleasePlan: true })).toBe(true)
    expect(isDeliveryStep({ id: 'w', approvalBy: 'user', approvalKind: 'release', evidence: 'release' })).toBe(true)
  })

  it('legalTargets：子任务的可拖目标剔除交付节点（质量验收仍可拖）；顶层任务不变', async () => {
    const { legalTargets } = await import('../client/api')
    const atQa = base({ id: 'top', status: 'qa' })
    expect(legalTargets(atQa)).toContain('ua')
    const childAtQa = base({ id: 'kid', status: 'qa', parentId: 'p' })
    expect(legalTargets(childAtQa)).not.toContain('ua')
    expect(legalTargets(childAtQa)).toEqual(expect.arrayContaining(['blocked', 'done', 'cancelled']))
    const childAtDev = base({ id: 'kid2', status: 'a', parentId: 'p' })
    expect(legalTargets(childAtDev)).toContain('qa')
  })

  it('childProgress：按子任务状态分桶（完成 / 进行中 / 等待回复 / 阻塞 / 取消），摘要只列非零桶', async () => {
    const { childBucket, childProgress } = await import('../client/api')
    const done = base({ id: 'd', number: 2, status: 'done' })
    const running = base({ id: 'r', number: 3, status: 'a' })
    const blocked = base({ id: 'b', number: 4, status: 'blocked' })
    const waiting = base({ id: 'w', number: 5, status: 'a', waitReason: 'waiting_human' })
    const cancelled = base({ id: 'x', number: 6, status: 'cancelled' })
    const gate = base({ id: 'g', number: 7, status: 'ua' })
    const rework = base({
      id: 'f', number: 8, status: 'qa',
      nodeSessions: { qa: { round: 1, agentName: 'tester', sessionId: 's', startedAt: 1, finishedAt: 2, verdict: 'fail' } },
    })
    expect([done, running, blocked, waiting, cancelled, gate, rework].map(childBucket)).toEqual(['done', 'running', 'blocked', 'waiting', 'cancelled', 'waiting', 'blocked'])
    expect(childProgress([done, running, blocked]).text).toBe('1/3 完成 · 1 进行中 · 1 阻塞')
    expect(childProgress([done, done, blocked]).text).toBe('2/3 完成 · 1 阻塞')
    expect(childProgress([done, cancelled]).text).toBe('1/2 完成 · 1 取消')
    expect(childProgress([done, waiting]).text).toBe('1/2 完成 · 1 等待回复')
  })

  it('childDeliveryLabel：按父任务状态派生交付文案（自有发布记录 / 已合入 main / 父已合并 / 父已发布 / 待父任务合并）', async () => {
    const { childDeliveryLabel } = await import('../client/api')
    const child = base({ id: 'c', number: 2, status: 'done', parentId: 'p' })
    const parent = { number: 1, mergedRev: undefined as string | undefined, releaseRecord: undefined as Ticket['releaseRecord'] }
    expect(childDeliveryLabel(child, parent)).toBe('完成 · 待父任务合并')
    expect(childDeliveryLabel({ ...child, mergedRev: 'aa7c2ba1' }, parent)).toBe('完成 · 已合入 main · 随父任务发版')
    expect(childDeliveryLabel(child, { ...parent, mergedRev: 'm1' })).toBe('完成 · 已随父任务合并')
    expect(childDeliveryLabel({ ...child, mergedRev: 'aa7c2ba1' }, { ...parent, mergedRev: 'm1' })).toBe('完成 · 已随父任务合并')
    expect(childDeliveryLabel(child, { ...parent, mergedRev: 'm1', releaseRecord: { version: '1.37.0', at: 1 } })).toBe('完成 · 已随父任务 #1 发布 1.37.0')
    expect(childDeliveryLabel({ ...child, releaseRecord: { version: '1.36.31', at: 1 } }, parent)).toBe('完成 · 已随 1.36.31 发布')
    expect(childDeliveryLabel({ ...child, status: 'qa' }, parent)).toBe('完成')
  })
})
