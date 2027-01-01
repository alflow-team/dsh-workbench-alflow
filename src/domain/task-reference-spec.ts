// #164 任务引用输出规范：单一来源，追加到 main 与全部角色 skill（避免每个角色各自漂移）。
//
// 依据 DSH 0.4.0-rc.2 的 PoC 结论（PRD §5.5）：
//   P1 assistant 内联扩展：不支持；P2 conversation.chat.markdown.fence：支持；
//   P3/P4 原生 alflow:// 链接点击 / hover：支持（插件事件委托 + shell.overlay）；
//   P5 uiConversation.userText：支持。
// 所以选定路径 A：聊天区醒目入口用 `alflow-ticket` 围栏卡片，其余用标准 markdown 链接；
// 聊天区裸 #N 不会自动成为链接，必须写成链接或卡片。

export const TASK_REFERENCE_SPEC_MARKER = '<!-- alflow-task-references -->'

export const TASK_REFERENCE_SPEC = `${TASK_REFERENCE_SPEC_MARKER}
## 任务引用与链接（AlFlow 输出规范）

在 AlFlow 会话的回复 / 交付说明里引用任务时，写成可点的任务引用，让用户点一下就能看到对应任务 / 页面：

- **行内引用任务**：标准 markdown 链接 \`[#161](alflow://ticket/161)\`。聊天区里裸写的 \`#161\` 不会自动变成链接（DSH 助手正文没有内联扩展点），只写 \`#161\` 用户只能手动去工作台找票。
- **需要醒目入口 / 列出相关任务**：用 \`alflow-ticket\` 围栏卡片，每块一张票、正文只写一行 \`#N\`；卡片常显编号、项目、状态、标题、当前节点、负责角色，整卡可点：

\`\`\`alflow-ticket
#161
\`\`\`

- **其它目标**（只链接工具结果里确认存在、属于当前项目或已确认的项目 / 会话的对象）：
  - 节点轮次：\`[#161 质量验收 第 2 轮](alflow://ticket/161?round=qa-testing:2)\`
  - 会话：\`[会话](alflow://session/<sessionId>)\`（不要把整串 UUID 当标签）
  - 收件箱事件：\`[收件箱事件](alflow://inbox/<eventId>)\`
  - 文档 / 产出：\`[PRD](alflow://document?ticket=161&href=docs%2F35-PRD.md)\`，或直接写文件路径
  - 项目：\`[AlFlow 工作台](alflow://project/<projectId>)\`
- **规则**：
  - 只链接确认存在的票号 / ID；不确定就不写编号，不改写用户输入、不编造对象；链接只用于只读导航，不宣称写操作。
  - 链接不要放在代码块 / 行内代码里；引用外部 issue 用完整 URL 或 \`owner/repo#123\`，避免和本地票号混淆。
  - 多项目同号时仍写 \`[#161](alflow://ticket/161)\`，点击会自动给出候选，不用自己拼项目参数。
- **正例**：「已按 [#161](alflow://ticket/161) 的验收标准实现，详见下文。」；相关任务列表用上面的 alflow-ticket 围栏卡片。
- **反例**：「已按 #161 实现」（聊天区不可点）；把 [#161](alflow://ticket/161) 放进行内代码或代码块；[#161](https://github.com/x/y/issues/161)（外部 issue）。
`
