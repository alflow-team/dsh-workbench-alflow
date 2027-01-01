// 看板：节点列 + 系统列，HTML5 拖拽，拖到非法列回弹并提示。
import { useEffect, useMemo, useRef, useState } from 'react'
import type { InboxEvent, LiveNode, Project, Ticket, TicketExecutionBadge, TicketExecutionStatus, TicketStopBadge, WorkflowDef } from './api'
import { CHILD_BUCKET_LABEL, SYSTEM_LABEL, boardColumns, boardVisibleTickets, childBucket, childDeliveryLabel, childProgress, columnLabel, completionTag, executionDeviceLabel, filterTickets, isUserGateTicket, labelSteps, legalTargets, listColumns, listLabelSteps, nodeFilterOptions, parentDeliveryBadge, projectWorkflowIds, resolveFlowTemplateId, runningNodes, sortByUpdatedAtDesc, stoppedNodes, ticketStopBadge, ticketsOfWorkflow, toExecutionBadge, type ChildProgress, type TicketListFilters } from './api'
import { CompletionTag } from './completion-tag'
import { StatusBadge, statusOpenLabel } from './status-badge'
import { tooltipChildren } from './status-tooltip'
import { isChildAwaitingUserReply, pendingMessagesFor, pendingReplyFullText, pendingReplySummaryLabel } from './pending-replies'
import { FlowEmptyIllustration } from './workflow-empty'
import { workflowReady } from './workflow-scope'

export function Kanban(props: {
  tickets: Ticket[]
  /**
   * #85：子任务派生（父任务进度摘要 / 状态标签 hover 完整清单）用的全量项目票，不受列表页搜索词
   * 过滤（panel 的 allTickets）。只影响子任务派生，不改变看板 / 列表展示哪些票（仍由 tickets +
   * showSubtasks / revealSubtasks 决定）；缺省回退 tickets。
   */
  allTickets?: Ticket[]
  workflows: WorkflowDef[]
  project?: Project
  selectedId: string
  onSelect: (id: string) => void
  onMove: (ticket: Ticket, to: string) => void
  unreadByTicket?: Record<string, number>
  unreadInbox?: InboxEvent[]
  roleLabel?: Record<string, string>
  /** 运行中节点的实时输出（tickets.liveNodes 轮询结果），卡片上显示「节点 · 运行中 + 最新一行」。 */
  live?: Record<string, Record<string, LiveNode>>
  /** 点卡片上的运行行 → 直接切到该子代理的会话。 */
  onOpenSession?: (sessionId: string) => void
  /** 服务端统一算出的执行状态（列表 / 看板 / 详情同一份）。 */
  executionStatuses?: Record<string, TicketExecutionStatus>
  /** 设备 id → 用户自定义名称；缺失时不显示机器码。 */
  deviceNames?: Record<string, string>
  /** #16 agent 导航定位到的票：outline 高亮 2s 并滚到卡片。 */
  highlight?: { id: string; seq: number } | null
  /** #16 open_board(view) 的看板 / 列表视图切换请求。 */
  viewRequest?: { view: 'kanban' | 'list'; seq: number } | null
  /** #30「显示子任务」开关（默认关，panel 记住选择）；关着时看板 / 列表只画顶层任务，父卡片显示子任务进度摘要。 */
  showSubtasks?: boolean
  /** 搜索中临时显示子任务（搜到可打开详情），不改偏好。 */
  revealSubtasks?: boolean
  /** #161：零流程时 AI 设计会话真实失败，空看板提示改为可操作的「重试 / 修改描述」。 */
  designFailed?: boolean
}) {
  const { tickets, allTickets = tickets, workflows, project, selectedId, onSelect, onMove, unreadByTicket = {}, unreadInbox = [], roleLabel = {}, live, onOpenSession, executionStatuses, deviceNames = {}, highlight, viewRequest, showSubtasks = false, revealSubtasks = false, designFailed = false } = props
  // #16 open_board(子任务) 定位到被隐藏的子任务：本次会话临时展开（不写偏好）。
  const [forcedIds, setForcedIds] = useState<ReadonlySet<string>>(() => new Set())
  const highlightId = highlight?.id
  useEffect(() => {
    if (!highlightId) return
    if (!tickets.some((t) => t.id === highlightId && t.parentId)) return
    setForcedIds((prev) => (prev.has(highlightId) ? prev : new Set([...prev, highlightId])))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlight?.seq])
  // #30：默认只显示顶层任务；子任务进度摘要 / 徽标仍按全部（含被隐藏的）子任务计算。
  const visible = useMemo(
    () => boardVisibleTickets(tickets, { showSubtasks, reveal: revealSubtasks, forcedIds }),
    [tickets, showSubtasks, revealSubtasks, forcedIds],
  )
  // #161：项目没有可用流程且还没有任何任务 -> 空看板引导（不把无流程显示成报错 / 禁用）。
  const zeroFlow = !workflowReady(project, workflows) && visible.length === 0
  const workflowNames = useMemo(() => new Map(workflows.map((w) => [w.templateId, w.name])), [workflows])
  // 看板按流程切换（#18）：列和票都只来自所选流程，不同流程的列不混在一起；选择按项目记在本地。
  const workflowOptions = useMemo(() => projectWorkflowIds(project, workflows), [project, workflows])
  const [pickedWorkflowId, setPickedWorkflowId] = useState(() => readSavedBoardWorkflow(project?.id))
  const [pickedForProjectId, setPickedForProjectId] = useState(project?.id)
  if (pickedForProjectId !== project?.id) {
    // 换项目：按新项目记住的流程重新取（渲染期间改状态，不先闪一下默认流程）。
    setPickedForProjectId(project?.id)
    setPickedWorkflowId(readSavedBoardWorkflow(project?.id))
  }
  const boardWorkflowId = workflowOptions.includes(pickedWorkflowId) ? pickedWorkflowId : resolveFlowTemplateId(project, workflows)
  const chooseBoardWorkflow = (id: string) => {
    setPickedWorkflowId(id)
    try {
      localStorage.setItem(`alflow.boardWorkflow.${project?.id ?? ''}`, id)
    } catch {
      // 只影响本次会话。
    }
  }
  const columns = useMemo(() => boardColumns(visible, workflows, project, boardWorkflowId), [visible, workflows, project, boardWorkflowId])
  const stepsForLabel = useMemo(() => labelSteps(visible, workflows, project, boardWorkflowId), [visible, workflows, project, boardWorkflowId])
  const boardTickets = useMemo(() => ticketsOfWorkflow(visible, boardWorkflowId, project, workflows), [visible, boardWorkflowId, project, workflows])
  const otherWorkflowCount = visible.length - boardTickets.length
  const liveFor = useMemo(() => {
    const map: Record<string, Array<[string, LiveNode]>> = {}
    for (const t of allTickets) {
      const rows = runningNodes(t, live)
      if (rows.length) map[t.id] = rows
    }
    return map
  }, [allTickets, live])
  // 停了但没回写结果的轮次：DSH 退出 / 重启、一次性子代理跑完、崩溃都会这样。看板要能一眼看出来。
  const stoppedFor = useMemo(() => {
    const map: Record<string, Array<[string, LiveNode]>> = {}
    for (const t of allTickets) {
      const rows = stoppedNodes(t, live)
      if (rows.length) map[t.id] = rows
    }
    return map
  }, [allTickets, live])
  // 列表与看板统一显示的停止/异常状态徽章（待用户反馈 / 等待环境 / 异常阻塞 / 已停止）。
  const stopBadgeFor = useMemo(() => {
    const inboxByTicket: Record<string, InboxEvent[]> = {}
    for (const e of unreadInbox) {
      if (!e.ticketId || e.read) continue
      ;(inboxByTicket[e.ticketId] ??= []).push(e)
    }
    const map: Record<string, TicketStopBadge> = {}
    for (const t of allTickets) {
      const badge = ticketStopBadge(t, live?.[t.id], inboxByTicket[t.id])
      if (badge) map[t.id] = badge
    }
    return map
  }, [allTickets, live, unreadInbox])
  // #85：子任务家谱 / 进度 / hover 清单按全量项目票派生，搜索词只过滤看板与列表的展示集合，不裁子任务。
  const familyOf = useMemo(() => {
    const map: Record<string, Ticket[]> = {}
    for (const t of allTickets) {
      if (!t.parentId || t.archived) continue
      ;(map[t.parentId] ??= []).push(t)
    }
    return map
  }, [allTickets])
  const progressFor = useMemo(
    () => Object.fromEntries(Object.entries(familyOf).map(([parentId, list]) => [parentId, childProgress(list)])) as Record<string, ChildProgress>,
    [familyOf],
  )
  // 每张未完成票显示真实状态：运行中 / 等待回复 / 等待环境 / 等待子任务 / 等待推进 / 待派发 / 异常停止。
  const execBadgeFor = useMemo(() => {
    const map: Record<string, TicketExecutionBadge> = {}
    for (const t of tickets) {
      if (t.archived || t.status === 'done' || t.status === 'cancelled') continue
      const server = executionStatuses?.[t.id]
      if (server) {
        map[t.id] = server
        continue
      }
      const open = Object.entries(t.nodeSessions ?? {}).filter(([, r]) => !r.finishedAt && !r.supersededAt && !r.interruptedAt)
      const stop = toExecutionBadge(stopBadgeFor[t.id])
      if (stop) {
        map[t.id] = stop
        continue
      }
      if (liveFor[t.id]?.length) {
        map[t.id] = { kind: 'running', label: '运行中', detail: '执行中' }
        continue
      }
      if (stoppedFor[t.id]?.length) {
        map[t.id] = { kind: 'error_blocked', label: '异常停止', detail: '已停止，没有提交结果' }
        continue
      }
      if (isUserGateTicket(t) || t.waitReason === 'waiting_human') {
        const pendingQuestion = t.openQuestions
          ?.filter((question) => !question.resolvedAt && !question.repliedAt)
          .find((question) => !question.nodeId || question.nodeId === t.status)
        map[t.id] = {
          kind: 'waiting_feedback',
          label: '等待回复',
          detail: isUserGateTicket(t)
            ? '当前节点需要你确认验收通过 / 不通过'
            : pendingQuestion?.question.slice(0, 180) || '等待你的确认或回复',
        }
        continue
      }
      if (t.waitReason === 'waiting_env' || t.env?.status === 'waiting' || t.env?.status === 'provisioning') {
        map[t.id] = { kind: 'waiting_env', label: '等待环境', detail: t.env?.status === 'provisioning' ? '测试环境准备中' : '排队等待测试环境' }
        continue
      }
      if (open.length) {
        map[t.id] = { kind: 'running', label: '运行中', detail: '状态确认中' }
        continue
      }
      // #30 父卡片徽标（§4.2）：集成冲突 → 子任务阻塞 → 待集成 → 子任务等待回复 → 等待子任务完成；与 stop-status.deriveExecutionStatus 同序。
      const progress = progressFor[t.id]
      if (progress) {
        const family = familyOf[t.id] ?? []
        const parentBadge = parentDeliveryBadge(t, family)
        if (parentBadge) {
          map[t.id] = parentBadge
          continue
        }
        const waitingIds = family.filter((c) => childBucket(c) === 'waiting').map((c) => `#${c.number}`)
        if (waitingIds.length && !isUserGateTicket(t)) {
          map[t.id] = { kind: 'waiting_feedback', label: '等待回复', detail: `子任务等待你的回复：${waitingIds.join(' ')}` }
          continue
        }
        if (progress.total > progress.done + progress.cancelled) {
          const childRunning = family.some((c) => liveFor[c.id]?.length)
          map[t.id] = { kind: 'waiting_children', label: '等待子任务完成', detail: childRunning ? '子任务执行中' : '子任务进行中' }
          continue
        }
      }
      if (t.autoAdvance) {
        const target = columnLabel(t.workflowSteps, t.autoAdvance.toNodeId)
        const overdueMs = Date.now() - t.autoAdvance.deadlineAt
        map[t.id] = {
          kind: 'waiting_dispatch',
          label: '等待派发',
          detail:
            overdueMs >= 0
              ? `已进入 ${target}，超过 ${Math.max(1, Math.round(overdueMs / 60_000))} 分钟仍未开始执行`
              : `已进入 ${target}，等待 main 安排执行`,
        }
        continue
      }
      // 当前节点没有轮次 = 还没派发，不能拿别的节点的上一轮冒充「等待推进」。
      const currentRef = t.nodeSessions?.[t.status]
      if (!currentRef) {
        map[t.id] = { kind: 'not_started', label: '待派发', detail: '当前节点尚未派发' }
        continue
      }
      if (!currentRef.finishedAt) {
        map[t.id] = { kind: 'running', label: '运行中', detail: '执行中' }
        continue
      }
      // 不用 summary 关键词猜失败：测试 summary 里常见「0 failed」，会把 pass 误判成异常停止。
      if (currentRef.verdict === 'fail') {
        map[t.id] = { kind: 'error_blocked', label: '待返工', detail: '本轮未通过，需要重新执行或处理' }
      } else if (currentRef.state === 'ended_no_result' || currentRef.state === 'interrupted' || currentRef.interruptedAt) {
        map[t.id] = { kind: 'stopped', label: '已停止', detail: '本轮已中断，没有提交结果' }
      } else {
        map[t.id] = { kind: 'waiting_advance', label: '等待推进', detail: '本轮已通过，等待流转到下一节点' }
      }
    }
    // AC9：父任务的子任务进度摘要并入运行徽标文案（「等待子任务完成 · 3/8 完成 · 1 阻塞」「子任务阻塞 · 7/8 完成」），不单独占 Tag。
    for (const [parentId, progress] of Object.entries(progressFor)) {
      const badge = map[parentId]
      if (badge && !badge.label.includes(progress.text)) map[parentId] = { ...badge, label: `${badge.label} · ${progress.text}` }
    }
    return map
  }, [tickets, stopBadgeFor, liveFor, stoppedFor, executionStatuses, progressFor, familyOf])
  // M20 / #30 父子关系：卡片上不再标「↳ 父任务 #N」（AC9），父任务的子任务进度「x/y 完成 · 分桶」并入运行徽标文案；byId 供 hover 列表派生交付文案。
  const byId = useMemo(() => new Map(allTickets.map((t) => [t.id, t])), [allTickets])
  // 状态 hover 卡片里的子任务列表：可直接点「打开」跳到对应子任务。
  const childHover = (t: Ticket) => {
    // #85：全部未归档子任务（无条数上限）；浮层内滚动看全，标题换行不省略。
    const children = tooltipChildren(allTickets, t.id)
    if (!children.length) return undefined
    return (
      <div
        data-alflow-subtask-hover-list
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 3,
          maxHeight: 'min(50vh, 320px)',
          overflowY: 'auto',
          overscrollBehavior: 'contain',
          paddingRight: 2,
        }}
      >
        {children.map((c) => {
          // #106：待回复判据按并集（childBucket=waiting / 未读 feedback·review / blocked 轮次 questions），
          // 仅未读 agent 留言的子任务也显示「等待回复」并带消息摘要；完整文本放原生 title。
          const awaitingReply = isChildAwaitingUserReply(c, unreadInbox)
          const pendingMessages = awaitingReply ? pendingMessagesFor(c, unreadInbox) : []
          const pendingSummary = awaitingReply ? pendingReplySummaryLabel(pendingMessages) : ''
          const bucket = childBucket(c)
          return (
            <div key={c.id} data-alflow-subtask-hover-row={c.id} style={{ display: 'flex', gap: 6, alignItems: 'baseline' }}>
              <span style={{ opacity: 0.5, whiteSpace: 'nowrap' }}>↳ #{c.number}</span>
              <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{c.title}</span>
                {pendingSummary && (
                  <span
                    data-alflow-subtask-hover-pending={c.id}
                    title={pendingReplyFullText(pendingMessages)}
                    style={{ fontSize: 11, lineHeight: 1.45, color: 'var(--af-warn)', whiteSpace: 'normal', overflowWrap: 'anywhere' }}
                  >
                    {pendingSummary}
                  </span>
                )}
              </span>
              <span
                style={{
                  fontSize: 10,
                  opacity: 0.75,
                  whiteSpace: 'nowrap',
                  color: awaitingReply
                    ? 'var(--af-warn)'
                    : bucket === 'done'
                      ? 'var(--af-ok)'
                      : bucket === 'waiting'
                        ? 'var(--af-warn)'
                        : bucket === 'blocked'
                          ? 'var(--af-danger)'
                          : bucket === 'cancelled'
                            ? 'var(--af-text-2)'
                            : undefined,
                }}
              >
                {awaitingReply
                  ? '等待回复'
                  : bucket === 'done'
                    ? childDeliveryLabel(c, byId.get(t.id))
                    : c.waitReason === 'waiting_env' || c.env?.status === 'waiting' || c.env?.status === 'provisioning'
                      ? '等待环境'
                      : CHILD_BUCKET_LABEL[bucket]}
              </span>
              <span
                style={{ color: 'var(--af-accent)', cursor: 'pointer' }}
                onClick={(event) => {
                  event.stopPropagation()
                  onSelect(c.id)
                }}
              >
                打开
              </span>
            </div>
          )
        })}
      </div>
    )
  }
  const [dragId, setDragId] = useState('')
  const [over, setOver] = useState('')
  // 列表：显示全部票 + 两个筛选（流程 / 当前节点），可叠加。
  const [filters, setFilters] = useState<TicketListFilters>({})
  const listTickets = useMemo(() => filterTickets(visible, filters, project, workflows), [visible, filters, project, workflows])
  const listCols = useMemo(
    () => (filters.workflowId
      ? boardColumns(listTickets, workflows, project, filters.workflowId)
      : listColumns(listTickets, workflows, project)),
    [listTickets, workflows, project, filters.workflowId],
  )
  const listStepsForLabel = useMemo(() => listLabelSteps(listTickets, workflows, project), [listTickets, workflows, project])
  const workflowFilterOptions = useMemo(() => {
    const ids = [...workflowOptions]
    for (const t of visible) if (t.workflowId && !ids.includes(t.workflowId)) ids.push(t.workflowId)
    return ids
  }, [workflowOptions, visible])
  // 节点选项只来自流程筛选后还看得见的票（不随节点筛选收窄，否则选了就没法换）。
  const nodeOptions = useMemo(() => {
    const scoped = filters.workflowId ? ticketsOfWorkflow(visible, filters.workflowId, project, workflows) : visible
    const options = nodeFilterOptions(scoped, workflows, project)
    // 选中的节点暂时没有票（例如刚被移走）：保留这个选项，筛选不会悄悄失效。
    if (filters.node && !options.some((option) => option.id === filters.node)) {
      options.push({ id: filters.node, name: SYSTEM_LABEL[filters.node] ?? columnLabel(listStepsForLabel, filters.node) })
    }
    return options
  }, [visible, workflows, project, filters.workflowId, filters.node, listStepsForLabel])
  const filtersActive = !!filters.workflowId || !!filters.node
  // 视图：看板（按节点分列）/ 列表（所有任务排成一列，按状态分组）。记住上次的选择。
  const [view, setView] = useState<'board' | 'list'>(() => {
    try {
      return localStorage.getItem('alflow.kanbanView') === 'list' ? 'list' : 'board'
    } catch {
      return 'board'
    }
  })
  const changeView = (next: 'board' | 'list') => {
    setView(next)
    try {
      localStorage.setItem('alflow.kanbanView', next)
    } catch {
      // ignore
    }
  }
  // #16 open_board(view)：导航只切本次视图，不写用户偏好 kanbanView（复审 F6）。
  useEffect(() => {
    if (!viewRequest) return
    setView(viewRequest.view === 'kanban' ? 'board' : 'list')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewRequest?.seq])
  // #16 open_board(ticket) 定位：滚到卡片并高亮（样式复用 selectedId 的 outline）。
  useEffect(() => {
    if (!highlightId) return
    const card = Array.from(document.querySelectorAll<HTMLElement>('[data-alflow-ticket]'))
      .find((node) => node.dataset.alflowTicket === highlightId)
    card?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [highlight?.seq, highlightId])
  const dragTicket = tickets.find((t) => t.id === dragId)
  const allowed = dragTicket ? legalTargets(dragTicket) : []
  // AC9：空列不渲染（按可见票算）；拖拽时临时显示被拖卡片的合法目标列（子任务拖拽时交付节点列仍不出现），松手后恢复隐藏。
  const shownColumns = useMemo(
    () => columns.filter((col) => boardTickets.some((t) => t.status === col) || (!!dragTicket && allowed.includes(col))),
    [columns, boardTickets, dragTicket, allowed],
  )
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0, flex: 1 }}>
      <style>{`@keyframes alflow-live{0%,100%{opacity:1}50%{opacity:.35}}`}</style>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
        {view === 'board' && workflowOptions.length > 1 && (
          <>
            <select
              value={boardWorkflowId}
              onChange={(e) => chooseBoardWorkflow(e.target.value)}
              aria-label="看板流程"
              title="看板按流程切换：列和票都只来自所选流程；全部票在「列表」里看"
              style={{ fontSize: 12, padding: '3px 8px', maxWidth: 220 }}
            >
              {workflowOptions.map((id) => (
                <option key={id} value={id}>
                  {workflowNames.get(id) ?? id}{id === project?.defaultWorkflowId ? '（默认）' : ''}
                </option>
              ))}
            </select>
            {otherWorkflowCount > 0 && (
              <span style={{ fontSize: 11, opacity: 0.55, whiteSpace: 'nowrap' }}>其它流程 {otherWorkflowCount} 张</span>
            )}
          </>
        )}
        <span style={{ flex: 1 }} />
        <div role="group" aria-label="视图" style={{ display: 'inline-flex', gap: 2, padding: 2, background: 'var(--af-surface-2)', border: '1px solid var(--af-border-soft)', borderRadius: 8 }}>
          {(['board', 'list'] as const).map((v) => (
            <button
              key={v}
              type="button"
              aria-pressed={view === v}
              onClick={() => changeView(v)}
              style={{
                fontSize: 12,
                padding: '3px 10px',
                border: 'none',
                borderRadius: 6,
                background: view === v ? 'var(--af-accent-soft)' : 'transparent',
                color: view === v ? 'var(--af-accent)' : 'var(--af-text-2)',
                fontWeight: view === v ? 600 : 400,
                cursor: 'pointer',
              }}
            >
              {v === 'board' ? '看板' : '列表'}
            </button>
          ))}
        </div>
      </div>
      {zeroFlow ? (
        <section
          aria-label="空看板"
          style={{
            flex: 1,
            minHeight: 270,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            textAlign: 'center',
            gap: 8,
            padding: '26px 18px',
            border: '1px dashed var(--af-border-soft)',
            borderRadius: 12,
            background: 'var(--af-canvas, var(--af-surface-2))',
          }}
        >
          <FlowEmptyIllustration />
          <h2 style={{ margin: 0, fontSize: 15, fontWeight: 650 }}>还没有任务</h2>
          <p style={{ margin: 0, maxWidth: 520, color: 'var(--af-text-2)', fontSize: 12.5, lineHeight: 1.6 }}>
            {designFailed
              ? '点「重试」或修改描述后，任务会自动出现在这里。'
              : '在上方说说你想完成的事。AI 会先设计一套流程，等流程建好，任务会自动出现在这里并开始推进。'}
          </p>
        </section>
      ) : view === 'list' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0, overflow: 'auto' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 12 }}>
            <select
              value={filters.workflowId ?? ''}
              onChange={(e) => setFilters((prev) => ({ ...prev, workflowId: e.target.value || undefined }))}
              aria-label="按流程筛选"
              title="按流程筛选"
              style={{ fontSize: 12, padding: '3px 8px', maxWidth: 180 }}
            >
              <option value="">全部流程</option>
              {workflowFilterOptions.map((id) => (
                <option key={id} value={id}>{workflowNames.get(id) ?? id}</option>
              ))}
            </select>
            <select
              value={filters.node ?? ''}
              onChange={(e) => setFilters((prev) => ({ ...prev, node: e.target.value || undefined }))}
              aria-label="按当前节点筛选"
              title="按当前节点筛选"
              style={{ fontSize: 12, padding: '3px 8px', maxWidth: 160 }}
            >
              <option value="">全部节点</option>
              {nodeOptions.map((node) => (
                <option key={node.id} value={node.id}>{node.name}</option>
              ))}
            </select>
            {filtersActive && (
              <button type="button" onClick={() => setFilters({})} style={{ fontSize: 12, padding: '3px 8px', cursor: 'pointer' }}>
                清除筛选
              </button>
            )}
            <span style={{ opacity: 0.55, marginLeft: 'auto' }}>{listTickets.length} 张</span>
          </div>
          <div data-alflow-list-head style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '0 10px', fontSize: 11, opacity: 0.5 }}>
            <span style={{ flex: 1 }}>任务</span>
          </div>
          {listCols.map((col) => {
            const inCol = sortByUpdatedAtDesc(listTickets.filter((t) => t.status === col))
            if (!inCol.length) return null
            const label = SYSTEM_LABEL[col] ?? columnLabel(listStepsForLabel, col)
            return (
              <section key={col}>
                <h4 style={{ margin: '0 0 4px', fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span title={label} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 160 }}>
                    {label}
                  </span>
                  <span style={{ fontSize: 11, opacity: 0.5 }}>{inCol.length}</span>
                </h4>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {inCol.map((t) => (
                    <div
                      key={t.id}
                      data-alflow-ticket={t.id}
                      onClick={() => onSelect(t.id)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        padding: '7px 10px',
                        border: '1px solid var(--af-border-soft)',
                        borderRadius: 8,
                        cursor: 'pointer',
                        outline: selectedId === t.id || highlightId === t.id ? '2px solid var(--af-accent)' : undefined,
                        background: 'var(--af-surface-2)',
                      }}
                    >
                      <span style={{ fontSize: 12, opacity: 0.55, flexShrink: 0 }}>#{t.number}</span>
                      <HoverTitle text={t.title} />
                      {/* AC9：行内只保留运行徽标 + 执行设备徽标，靠右对齐；优先级 / 角色 / 待映射 / 副作用锁定 / 子任务进度等标签不再挤占标题。 */}
                      <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: 4, marginLeft: 'auto', flexShrink: 0 }}>
                        {/* #120：done 票的完成方式紧凑标签（已上线 · 上线版本号），不再恢复 #52 删掉的完成方式列。 */}
                        <CompletionTag ticket={t} workflows={workflows} />
                        {(unreadByTicket[t.id] ?? 0) > 0 && (
                          <span title={`${unreadByTicket[t.id]} 条未读提醒`} style={{ width: 7, height: 7, borderRadius: 4, background: '#c0392b', flexShrink: 0 }} />
                        )}
                        {execBadgeFor[t.id] && (
                          <StatusBadge
                            badge={execBadgeFor[t.id]!}
                            onOpen={() => onSelect(t.id)}
                            openLabel={statusOpenLabel(execBadgeFor[t.id]!.kind)}
                            maxWidth={120}
                          >
                            {progressFor[t.id] ? childHover(t) : undefined}
                          </StatusBadge>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )
          })}
        </div>
      ) : (
      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${Math.max(shownColumns.length, 1)}, minmax(150px, 1fr))`, gap: 8, minHeight: 0 }}>
      {shownColumns.map((col) => {
        const inCol = boardTickets.filter((t) => t.status === col)
        const canDrop = !!dragTicket && allowed.includes(col)
        const label = SYSTEM_LABEL[col] ?? columnLabel(stepsForLabel, col)
        return (
          <section
            key={col}
            data-alflow-column={col}
            onDragOver={(e) => {
              e.preventDefault()
              if (over !== col) setOver(col)
            }}
            onDragLeave={() => setOver('')}
            onDrop={(e) => {
              e.preventDefault()
              setOver('')
              if (dragTicket) onMove(dragTicket, col)
              setDragId('')
            }}
            style={{
              background: over === col ? (canDrop ? 'rgba(79,110,247,0.12)' : 'rgba(192,57,43,0.10)') : 'rgba(127,127,127,0.08)',
              borderRadius: 10,
              padding: 8,
              minWidth: 0,
              transition: 'background 120ms',
            }}
          >
            <h4 style={{ margin: '0 0 8px', fontSize: 13.5, display: 'flex', justifyContent: 'space-between' }}>
              <span title={label} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
                {label}
              </span>
              <span style={{ opacity: 0.55, fontSize: 12 }}>{inCol.length}</span>
            </h4>
            {inCol.map((t) => (
              <article
                key={t.id}
                data-alflow-ticket={t.id}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = 'move'
                  setDragId(t.id)
                }}
                onDragEnd={() => setDragId('')}
                onClick={() => onSelect(t.id)}
                style={{
                  background: 'var(--af-surface-2)',
                  border: '1px solid var(--af-border-soft)',
                  outline: selectedId === t.id || highlightId === t.id ? '2px solid var(--af-accent)' : undefined,
                  borderRadius: 8,
                  padding: '8px 10px',
                  marginBottom: 8,
                  cursor: 'grab',
                  opacity: dragId === t.id ? 0.5 : 1,
                  position: 'relative',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                {/* AC9：卡片同列表行——编号 + 标题（截断时 hover 显示完整标题）+ 右侧运行 / 执行设备两类徽标。 */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <span style={{ fontSize: 12, opacity: 0.55, flexShrink: 0 }}>#{t.number}</span>
                  <HoverTitle text={t.title} />
                  {(unreadByTicket[t.id] ?? 0) > 0 && (
                    <span title={`${unreadByTicket[t.id]} 条未读提醒`} style={{ width: 8, height: 8, borderRadius: 4, background: '#c0392b', flexShrink: 0 }} />
                  )}
                </div>
                {(liveFor[t.id]?.length ?? 0) > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                    {liveFor[t.id]?.slice(0, 2).map(([nodeId, n]) => (
                      <LiveRow
                        key={nodeId}
                        node={n}
                        label={columnLabel(t.workflowSteps, nodeId)}
                        onOpen={() => onSelect(t.id)}
                      />
                    ))}
                    {(liveFor[t.id]?.length ?? 0) > 2 && (
                      <div style={{ fontSize: 10, opacity: 0.5, paddingLeft: 2 }}>+{(liveFor[t.id]?.length ?? 0) - 2} 个节点运行中</div>
                    )}
                  </div>
                )}
                {(execBadgeFor[t.id]
                  || completionTag(t, workflows)
                ) && (
                  <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                    <CompletionTag ticket={t} workflows={workflows} />
                    {execBadgeFor[t.id] && (
                      <StatusBadge
                        badge={execBadgeFor[t.id]!}
                        onOpen={() => onSelect(t.id)}
                        openLabel={statusOpenLabel(execBadgeFor[t.id]!.kind)}
                        maxWidth={180}
                      >
                        {progressFor[t.id] ? childHover(t) : undefined}
                      </StatusBadge>
                    )}
                  </div>
                )}
              </article>
            ))}
            {inCol.length === 0 && <div style={{ fontSize: 11, opacity: 0.35, textAlign: 'center', padding: 6 }}>拖到这里</div>}
          </section>
        )
      })}
      {shownColumns.length === 0 && <div style={{ fontSize: 12, opacity: 0.5, padding: 12 }}>没有可见的任务</div>}
      </div>
      )}
    </div>
  )
}

/** 卡片上的运行行：节点名 + 「运行中」+ 最新一行输出；有会话 id 时整行可点，直接切到子代理会话。 */
function LiveRow(props: { node: LiveNode; label: string; onOpen?: () => void }) {
  const { node, label, onOpen } = props
  const stuck = node.state === 'stuck'
  const unbound = node.bindPending || !node.sessionId
  const accent = stuck ? 'var(--af-danger)' : unbound ? 'var(--af-warn)' : 'var(--af-accent)'
  const style: React.CSSProperties = {
    display: 'block',
    width: '100%',
    textAlign: 'left',
    fontFamily: 'inherit',
    fontSize: 11,
    lineHeight: 1.35,
    color: 'inherit',
    background: 'rgba(43,108,176,0.08)',
    borderLeft: `2px solid ${accent}`,
    borderRadius: 3,
    padding: '3px 5px',
    cursor: onOpen ? 'pointer' : 'default',
  }
  const body = (
    <>
      <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <span
          style={{
            width: 6,
            height: 6,
            borderRadius: 3,
            background: accent,
            flexShrink: 0,
            ...(!stuck && !unbound ? { animation: 'alflow-live 1.6s ease-in-out infinite' } : {}),
          }}
        />
        <span style={{ color: accent, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
        <span style={{ opacity: 0.55, flexShrink: 0, color: accent }}>{stuck ? '卡住' : unbound ? '正在启动' : '运行中'}</span>
        {onOpen && <span style={{ opacity: 0.45, flexShrink: 0 }}>· 打开会话 ↗</span>}
      </span>
      <span
        title={node.error ?? node.lastLine}
        style={{ display: 'block', paddingLeft: 10, opacity: 0.75, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
      >
        {node.error ? `读取失败：${node.error}` : node.lastLine || '…'}
      </span>
    </>
  )
  if (onOpen) {
    return (
      <button
        type="button"
      style={style}
      title={`打开 ${node.agentName} 的会话`}
        onClick={(e) => {
          e.stopPropagation()
          onOpen()
        }}
      >
        {body}
      </button>
    )
  }
  return <div style={style}>{body}</div>
}

/**
 * 列表标题（AC9）：占满剩余宽度、单行省略；只有真的被截断时 hover 才显示完整标题——
 * mouseenter 显示 / mouseleave 立即隐藏，不用原生 title（有系统延迟且不受控）。
 */
function HoverTitle(props: { text: string; lead?: React.ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [open, setOpen] = useState(false)
  const enter = () => {
    const node = ref.current
    if (node && node.scrollWidth > node.clientWidth + 1) setOpen(true)
  }
  return (
    <span
      style={{ position: 'relative', display: 'flex', alignItems: 'center', flex: 1, minWidth: 0 }}
      onMouseEnter={enter}
      onMouseLeave={() => setOpen(false)}
    >
      {props.lead}
      <span ref={ref} style={{ fontSize: 14, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {props.text}
      </span>
      {open && (
        <span
          style={{
            position: 'absolute',
            left: 0,
            top: '100%',
            zIndex: 50,
            marginTop: 4,
            maxWidth: 480,
            padding: '6px 10px',
            background: 'var(--af-surface, #ffffff)',
            color: 'var(--af-text, #0f1115)',
            border: '1px solid var(--af-border, rgba(127,127,127,.35))',
            borderRadius: 8,
            boxShadow: 'var(--af-shadow-soft, 0 4px 16px rgba(0,0,0,.14))',
            fontSize: 12,
            lineHeight: 1.45,
            whiteSpace: 'normal',
            overflowWrap: 'anywhere',
          }}
        >
          {props.text}
        </span>
      )}
    </span>
  )
}

function Tag(props: { bg: string; color?: string; children: React.ReactNode }) {
  return (
    <span style={{ fontSize: 10, lineHeight: '16px', padding: '0 5px', borderRadius: 3, background: props.bg, color: props.color, whiteSpace: 'nowrap' }}>
      {props.children}
    </span>
  )
}

/** 上次在这个项目看板上选的流程；拿不到本地存储就回落到默认流程。 */
function readSavedBoardWorkflow(projectId: string | undefined): string {
  try {
    return localStorage.getItem(`alflow.boardWorkflow.${projectId ?? ''}`) ?? ''
  } catch {
    return ''
  }
}
