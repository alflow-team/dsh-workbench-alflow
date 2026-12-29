// #141 收件箱可读性：user.question 真实摘要 + 同一票只保留最新问题 + 文案回填的 read 语义。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { appendMessageToState } from '../src/domain/messages'
import { QUESTION_FACT } from '../src/domain/message-lifecycle'
import {
  QUESTION_DETAIL_MAX,
  QUESTION_MUST_MAX,
  QUESTION_TITLE_MAX,
  codepointLength,
  questionHostCopy,
} from '../src/domain/question-summary'
import type { WorkflowDef } from '../src/domain/types'

// #116 的真实两段 openQuestion 文本（第一段：关联仓登记丢了；第二段：A/B/C 合并方式选择）。
const Q116_REPO = '需要一个只有面板能做的操作：项目「example-docs」的关联仓登记丢了（现在 `repositories` 为空，上午 10:20 建 #116 时还登记着 `example-workbench`；同步引擎每轮会用主仓路径重新发现关联仓，发现不到就删除，而插件仓在主仓目录之外）。后果：`alflow_merge` 只会合文档仓 example-docs，三张票的插件代码（example-workbench 上的 alflow/t-114、t-115、t-116）都合不进 main。\n\n请在工作台 → example-docs → 项目设置/关联仓库 里重新添加：\n- 路径：/Users/example/DEV/alflow/example-workbench\n- 主干分支：main\n- 相对路径（如需填）：example-workbench\n\n添加完回我「仓库加好了」，我会重新附着三张票的插件 worktree、把 #116 验收重新绑定到当前 HEAD，再派合并。其它进展：#116 已过全部质量门禁卡在合并；#115 安全审查通过进入质量验收；#114 代码审查驳回（会话恢复后 main 写工具仍被服务层拒绝、模板编辑未认可 creator），宿主已打回开发修复。'
const Q116_CHOICE = '#116（输入法回车）全部门禁已通过、两仓预演无冲突，唯一卡点是跨设备同步坏了（#117 的 outbox 积压，服务端查不到新票），导致 alflow_merge 在做「副作用登记」时就被拦下，我的 override 也绕不过。三条路请你选：\n\nA（推荐，治本但慢）：等 #117 把同步修好（outbox 排空、服务端出现票文档）再合并——#117 正在修复中（代码审查 r2），可能还要一会儿。\nB（立即可做，需你操作一次）：在工作台把「跨设备同步」关掉，然后完整退出并重启 DSH（运行中改设置不会停同步引擎）；重启后告诉我，我用纯本地合并把 #116 合进去，合完再让你开同步。\nC（最快，由我直接做）：我现在直接用 git 把两仓 alflow/t-116 以 --no-ff 合入 main 并 push origin，再用 alflow_record_merge 补录——绕过了同步服务的副作用日志，其它设备要等同步恢复后才会看到这次合并；审计留痕靠票面活动。\n\n回我 A / B / C。另外提醒：这个同步故障会卡住所有新票的合并（#114/#115 修完后也会撞上），所以 B 或 #117 尽快恢复二者至少要有一个。'

describe('#141 问题摘要提取（questionHostCopy）', () => {
  it('#116 第一段：标题能看出「关联仓登记丢了」，必做文案能看出「重新添加 / 回我仓库加好了」', () => {
    const copy = questionHostCopy(116, Q116_REPO)
    expect(copy.title.startsWith('#116 ')).toBe(true)
    expect(copy.title).toContain('关联仓登记丢了')
    expect(copy.title).not.toContain('等待你的回复')
    expect(codepointLength(copy.title)).toBeLessThanOrEqual(QUESTION_TITLE_MAX)
    expect(copy.title).not.toContain('\n')
    expect(copy.whatUserMustDo).toContain('重新添加')
    expect(copy.whatUserMustDo).toContain('添加完回我「仓库加好了」')
    expect(copy.whatUserMustDo).not.toBe('回答这个问题')
    expect(codepointLength(copy.whatUserMustDo)).toBeLessThanOrEqual(QUESTION_MUST_MAX)
    // detail 保留完整问题（含旧实现 300 字截断之外的路径信息），供详情/审计。
    expect(copy.detail.startsWith('等待用户决策：')).toBe(true)
    expect(copy.detail).toContain('example-workbench')
    expect(copy.detail).toContain('添加完回我「仓库加好了」')
    expect(codepointLength(copy.detail)).toBeLessThanOrEqual(QUESTION_DETAIL_MAX)
  })

  it('#116 第二段：标题能看出同步问题，必做文案给出明确的「A / B / C」选择指令', () => {
    const copy = questionHostCopy(116, Q116_CHOICE)
    expect(copy.title.startsWith('#116 ')).toBe(true)
    // 正文自带 #116 时标题不重复票号。
    expect(copy.title).not.toContain('#116 #116')
    expect(copy.title).toContain('同步坏了')
    expect(codepointLength(copy.title)).toBeLessThanOrEqual(QUESTION_TITLE_MAX)
    expect(copy.whatUserMustDo).toContain('选')
    expect(copy.whatUserMustDo).toContain('A / B / C')
    expect(copy.whatUserMustDo).toBe('三条路请你选；回我 A / B / C')
    expect(codepointLength(copy.whatUserMustDo)).toBeLessThanOrEqual(QUESTION_MUST_MAX)
    expect(copy.detail).toContain('回我 A / B / C')
  })

  it('A / B / C 选择、markdown、多段问题：标题去掉标记、必做文案取明确指令', () => {
    const copy = questionHostCopy(7, '## 合并方式\n\n请选择 **A / B / C** 合并方式：\n- A：直接合并\n- B：先同步再合并\n- C：手工合并\n\n回我 A / B / C。')
    expect(copy.title.startsWith('#7 ')).toBe(true)
    expect(copy.title).toContain('合并方式')
    expect(copy.title).not.toContain('##')
    expect(copy.title).not.toContain('**')
    expect(copy.title).not.toContain('\n')
    expect(copy.title).not.toContain('```')
    expect(copy.whatUserMustDo).toContain('请选择 A / B / C')
    expect(copy.whatUserMustDo).toContain('回我 A / B / C')
    expect(codepointLength(copy.title)).toBeLessThanOrEqual(QUESTION_TITLE_MAX)
    expect(codepointLength(copy.whatUserMustDo)).toBeLessThanOrEqual(QUESTION_MUST_MAX)
  })

  it('没有明确指令：用问题原文的「回复：<问句>」，不编造选项', () => {
    const copy = questionHostCopy(12, '要支持离线吗？')
    expect(copy.title).toBe('#12 要支持离线吗？')
    expect(copy.whatUserMustDo).toBe('回复：要支持离线吗？')
    // 陈述句也能给出可执行文案，而不是「回答这个问题」。
    const statement = questionHostCopy(12, '关联仓登记丢了，三张票都合不进 main。')
    expect(statement.whatUserMustDo).toContain('回复：')
    expect(statement.whatUserMustDo).not.toBe('回答这个问题')
  })

  it('空/超长/emoji：不崩、不超字段上限、不拆码点、不用空占位', () => {
    const empty = questionHostCopy(9, '   \n\t  ')
    expect(empty.title).not.toContain('等待你的回复')
    expect(empty.title).toContain('问题')
    expect(empty.whatUserMustDo.length).toBeGreaterThan(0)
    expect(empty.whatUserMustDo).not.toBe('回答这个问题')
    expect(empty.detail.startsWith('等待用户决策：')).toBe(true)
    expect(codepointLength(empty.title)).toBeLessThanOrEqual(QUESTION_TITLE_MAX)
    expect(codepointLength(empty.whatUserMustDo)).toBeLessThanOrEqual(QUESTION_MUST_MAX)

    const long = questionHostCopy(9, `很长的开放问题：${'内容'.repeat(1500)}`)
    expect(codepointLength(long.title)).toBeLessThanOrEqual(QUESTION_TITLE_MAX)
    expect(long.title.endsWith('…')).toBe(true)
    expect(codepointLength(long.whatUserMustDo)).toBeLessThanOrEqual(QUESTION_MUST_MAX)
    expect(codepointLength(long.detail)).toBeLessThanOrEqual(QUESTION_DETAIL_MAX)
    expect(long.title).toContain('很长的开放问题')

    const emoji = questionHostCopy(9, `😀${'🎉'.repeat(300)}请选择 A / B / C 😀`)
    expect(codepointLength(emoji.title)).toBeLessThanOrEqual(QUESTION_TITLE_MAX)
    expect(codepointLength(emoji.whatUserMustDo)).toBeLessThanOrEqual(QUESTION_MUST_MAX)
    expect(codepointLength(emoji.detail)).toBeLessThanOrEqual(QUESTION_DETAIL_MAX)
    // 码点截断不会留下孤立高代理项。
    expect(/[\uD800-\uDBFF]$/u.test(emoji.title)).toBe(false)
    expect(emoji.whatUserMustDo).toContain('A / B / C')
  })

  it('超长明确指令：whatUserMustDo 截断到 200 码点并带省略号', () => {
    const copy = questionHostCopy(3, `请${'按这个很长的说明执行'.repeat(60)}`)
    expect(codepointLength(copy.whatUserMustDo)).toBeLessThanOrEqual(QUESTION_MUST_MAX)
    expect(copy.whatUserMustDo.endsWith('…')).toBe(true)
  })
})

const flow: WorkflowDef = {
  templateId: 't-msg-question',
  name: 'message-question',
  version: '1',
  steps: [
    { id: 'spec', title: '需求' },
    { id: 'dev', title: '开发' },
    { id: 'finished', title: '完成' },
  ],
  edges: [{ from: 'spec', to: 'dev' }, { from: 'dev', to: 'finished' }],
}

let root: string
let clock: number
let service: WorkbenchService
let projectId: string
let ticketId: string

const storeOf = () => (service as any).store as ReturnType<typeof createStore>
const allInbox = () => service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-msg-question-'))
  clock = 5_000_000
  service = new WorkbenchService(createStore(root), () => clock)
  await service.importWorkflow(flow)
  const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-msg-question' })
  projectId = p.id
  const t = await service.createTicket({ projectId, title: '收件箱可读性' })
  ticketId = t.id
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

describe('#141 reconcile：同一票只保留最新 openQuestion', () => {
  it('多个未回答 openQuestion：只保留最新一条 pending；旧消息关闭为 question_superseded（不是已回答）且保留 read/历史', async () => {
    const store = storeOf()
    await store.update((s) => {
      s.tickets.find((t) => t.id === ticketId)!.openQuestions = [
        { id: 'q-old', question: Q116_REPO, nodeId: 'spec', blocking: true },
      ]
    })
    await service.reconcileMessages()
    let questions = (await allInbox()).filter((e) => e.messageType === 'user.question')
    expect(questions.filter((e) => e.status === 'pending')).toHaveLength(1)
    const oldMessage = questions.find((e) => e.factKey === QUESTION_FACT(ticketId, 'q-old'))!
    expect(oldMessage.title).toContain('关联仓登记丢了')
    // 用户已读旧待办，随后又出现新问题（绕过 askUser 直接写入存量多问题形态）。
    await store.update((s) => {
      const message = s.inbox!.find((e) => e.id === oldMessage.id)!
      message.read = true
      s.tickets.find((t) => t.id === ticketId)!.openQuestions!.push(
        { id: 'q-new', question: Q116_CHOICE, nodeId: 'spec', blocking: true },
      )
    })
    await service.reconcileMessages()
    questions = (await allInbox()).filter((e) => e.messageType === 'user.question')
    const oldAfter = questions.find((e) => e.id === oldMessage.id)!
    expect(oldAfter.status).toBe('resolved')
    // 旧问题只是被新问题取代，不伪造「已回答」。
    expect(oldAfter.resolutionReason).toBe('question_superseded')
    expect(oldAfter.read).toBe(true)
    const pending = questions.filter((e) => e.status === 'pending')
    expect(pending).toHaveLength(1)
    expect(pending[0]!.factKey).toBe(QUESTION_FACT(ticketId, 'q-new'))
    expect(pending[0]!.title).toContain('同步坏了')
    expect(pending[0]!.whatUserMustDo).toContain('A / B / C')
    expect(pending[0]!.read).toBe(false)
    // 历史详情仍在（没有直接改 #116 的业务状态 / 没有用户代答）。
    expect(questions.length).toBeGreaterThanOrEqual(2)
  })

  it('最新问题回答后旧问题不复活；之后再问新问题才出现新的 user.question', async () => {
    const store = storeOf()
    // 先只有旧问题（生成旧消息），再加入新问题（旧消息被关闭、新消息生成）。
    await store.update((s) => {
      s.tickets.find((t) => t.id === ticketId)!.openQuestions = [
        { id: 'q-old', question: Q116_REPO, nodeId: 'spec', blocking: true },
      ]
    })
    await service.reconcileMessages()
    const oldId = (await allInbox()).find((e) => e.factKey === QUESTION_FACT(ticketId, 'q-old'))!.id
    await store.update((s) => {
      s.tickets.find((t) => t.id === ticketId)!.openQuestions!.push(
        { id: 'q-new', question: Q116_CHOICE, nodeId: 'spec', blocking: true },
      )
    })
    await service.reconcileMessages()
    const before = (await allInbox()).filter((e) => e.messageType === 'user.question')
    expect(before.filter((e) => e.status === 'pending')).toHaveLength(1)
    const newId = before.find((e) => e.factKey === QUESTION_FACT(ticketId, 'q-new'))!.id

    // 用户只回答了最新问题；更早的问题仍未 resolved/replied。
    await service.recordUserReply(ticketId, { text: '选 B', questionId: 'q-new' })
    await service.reconcileMessages()
    let questions = (await allInbox()).filter((e) => e.messageType === 'user.question')
    expect(questions.filter((e) => e.status === 'pending')).toHaveLength(0)
    expect(questions.find((e) => e.id === newId)!.resolutionReason).toBe('question_answered')
    expect(questions.find((e) => e.id === oldId)!.status).toBe('resolved')
    expect(questions.find((e) => e.id === oldId)!.resolutionReason).toBe('question_superseded')

    // 再次 reconcile 也不会把旧问题重新浮出来。
    await service.reconcileMessages()
    questions = (await allInbox()).filter((e) => e.messageType === 'user.question')
    expect(questions.filter((e) => e.status === 'pending')).toHaveLength(0)

    // 真正的新问题出现：只有新事实 pending，旧的两条保持关闭。
    await service.askUser(ticketId, '要支持离线吗？', 'main')
    await service.reconcileMessages()
    questions = (await allInbox()).filter((e) => e.messageType === 'user.question')
    const pending = questions.filter((e) => e.status === 'pending')
    expect(pending).toHaveLength(1)
    expect(pending[0]!.title).toBe(`#${(await service.read()).state.tickets.find((t) => t.id === ticketId)!.number} 要支持离线吗？`)
    expect(pending[0]!.whatUserMustDo).toBe('回复：要支持离线吗？')
    expect(pending[0]!.factKey).not.toBe(QUESTION_FACT(ticketId, 'q-old'))
    expect(pending[0]!.factKey).not.toBe(QUESTION_FACT(ticketId, 'q-new'))
    expect(questions.find((e) => e.id === oldId)!.status).toBe('resolved')
  })

  it('同 fact 原地升级旧占位文案：id 不变、revision++、read 保留；同内容重复 reconcile 不再写', async () => {
    const store = storeOf()
    const longQuestion = `需要一个只有面板能做的操作：${'关联仓登记丢了，'.repeat(60)}请重新添加关联仓库。`
    await store.update((s) => {
      const ticket = s.tickets.find((t) => t.id === ticketId)!
      ticket.openQuestions = [{ id: 'q1', question: longQuestion, nodeId: 'spec', blocking: true }]
      appendMessageToState(s, {
        messageType: 'user.question',
        factKey: QUESTION_FACT(ticketId, 'q1'),
        ticketId,
        ticketNumber: ticket.number,
        projectId: ticket.projectId,
        nodeId: 'spec',
        title: `#${ticket.number} 等待你的回复`,
        detail: `等待用户决策：${longQuestion.slice(0, 300)}`,
        whatUserMustDo: '回答这个问题',
        actor: 'host',
        producer: 'reconcile:user.question',
      }, clock + 1)
      s.inbox!.find((e) => e.factKey === QUESTION_FACT(ticketId, 'q1'))!.read = true
    })
    const before = (await allInbox()).filter((e) => e.factKey === QUESTION_FACT(ticketId, 'q1'))
    expect(before).toHaveLength(1)
    const beforeId = before[0]!.id
    expect(before[0]!.revision).toBe(1)

    await service.reconcileMessages()
    let messages = (await allInbox()).filter((e) => e.factKey === QUESTION_FACT(ticketId, 'q1'))
    expect(messages).toHaveLength(1)
    expect(messages[0]!.id).toBe(beforeId)
    expect(messages[0]!.revision).toBe(2)
    expect(messages[0]!.title).not.toContain('等待你的回复')
    expect(messages[0]!.title).toContain('关联仓登记丢了')
    expect(messages[0]!.whatUserMustDo).not.toBe('回答这个问题')
    expect(messages[0]!.whatUserMustDo).toContain('重新添加')
    // 只是文案回填升级：用户已读的旧待办不被重新标未读。
    expect(messages[0]!.read).toBe(true)

    // 同内容再次 reconcile：不新增记录、不增加 revision。
    await service.reconcileMessages()
    messages = (await allInbox()).filter((e) => e.factKey === QUESTION_FACT(ticketId, 'q1'))
    expect(messages).toHaveLength(1)
    expect(messages[0]!.id).toBe(beforeId)
    expect(messages[0]!.revision).toBe(2)
  })

  it('真正的问题内容更新（同 fact 文本变了）仍重置 read=false', async () => {
    const store = storeOf()
    await store.update((s) => {
      const ticket = s.tickets.find((t) => t.id === ticketId)!
      // 新问题文本以旧文本为前缀（旧详情是新详情的前缀），但旧详情不是「300 字截断」的旧文案格式：
      // 这是真正的内容更新，必须重置 read。
      ticket.openQuestions = [{ id: 'q1', question: '请选择 A / B / C 合并方式（补充：可选 D）', nodeId: 'spec', blocking: true }]
      appendMessageToState(s, {
        messageType: 'user.question',
        factKey: QUESTION_FACT(ticketId, 'q1'),
        ticketId,
        ticketNumber: ticket.number,
        projectId: ticket.projectId,
        nodeId: 'spec',
        title: `#${ticket.number} 等待你的回复`,
        detail: '等待用户决策：请选择 A / B / C 合并方式',
        whatUserMustDo: '回答这个问题',
        actor: 'host',
        producer: 'reconcile:user.question',
      }, clock + 1)
      s.inbox!.find((e) => e.factKey === QUESTION_FACT(ticketId, 'q1'))!.read = true
    })
    await service.reconcileMessages()
    const message = (await allInbox()).find((e) => e.factKey === QUESTION_FACT(ticketId, 'q1'))!
    expect(message.revision).toBe(2)
    expect(message.title).toContain('选择 A / B / C 合并方式')
    expect(message.detail).toContain('补充：可选 D')
    expect(message.read).toBe(false)
  })
})
