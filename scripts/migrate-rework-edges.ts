// 一次性数据修复：把内置模板里的打回边（kind=reject）补到 live workflow。
//   --dry-run   只打印将要做的操作，不写盘
//   --ticket <id> --to <node> [--reason <text>]  顺带把指定票按打回边退回某个节点
//   --clear-review-inbox <ticketId>  把指定票未读的 feedback/review 留言标已读（返工后旧验收请求作废）
// 用法：npx tsx scripts/migrate-rework-edges.ts [--dry-run] [--ticket <id> --to ui-design --reason "..."]
import { readFile } from 'node:fs/promises'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'

const root =
  process.env.ALFLOW_WORKBENCH_ROOT ??
  `${process.env.HOME}/Library/Application Support/dsh-desktop/harness/alflow-workbench`
const WORKFLOW_ID = 'software-dev-standard'

const args = process.argv.slice(2)
const value = (key: string) => {
  const index = args.indexOf(key)
  return index >= 0 ? args[index + 1] : undefined
}

async function main(): Promise<void> {
  const dryRun = args.includes('--dry-run')
  const store = createStore(root)
  const service = new WorkbenchService(store)
  service.setPaths({ root })

  const template = JSON.parse(await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8')) as WorkflowDef
  const { state } = await service.read()
  const live = state.workflows.find((w) => w.templateId === WORKFLOW_ID)
  if (!live) throw new Error(`live workflow 不存在：${WORKFLOW_ID}`)
  const stepIds = new Set(live.steps.map((s) => s.id))
  const byKey = new Map(live.edges.map((e) => [`${e.from}->${e.to}`, e]))

  const ops: Parameters<typeof service.editWorkflow>[1] = []
  let added = 0
  let fixed = 0
  for (const e of template.edges) {
    if (e.kind !== 'reject') continue
    if (!stepIds.has(e.from) || !stepIds.has(e.to)) continue
    const existing = byKey.get(`${e.from}->${e.to}`)
    if (!existing) {
      ops.push({
        op: 'add_edge',
        from: e.from,
        to: e.to,
        label: e.label,
        rules: e.rules,
        kind: 'reject',
      })
      added += 1
    } else if (existing.kind !== 'reject') {
      // live 里这条被标成了 normal：gate 上 verdict=fail 会被 fail_requires_reject 拦住，
      // 而且会被当成正向后续节点。按模板修正为打回边。
      ops.push({
        op: 'update_edge',
        from: e.from,
        to: e.to,
        kind: 'reject',
        ...(e.label ? { label: e.label } : {}),
        ...(e.rules ? { rules: e.rules } : {}),
      })
      fixed += 1
    }
  }

  if (ops.length) {
    console.log(`${dryRun ? '[dry-run] ' : ''}新增打回边 ${added} 条，修正 ${fixed} 条：`)
    for (const op of ops) {
      console.log(`  - ${op.op === 'add_edge' ? 'add' : 'fix'} ${op.from} -> ${op.to}`)
    }
    if (!dryRun) {
      const r = await service.editWorkflow(WORKFLOW_ID, ops)
      console.log(`workflow updated: ${r.workflow.templateId} v${r.workflow.version}, applied=${r.applied}`)
    }
  } else {
    console.log('没有需要变更的打回边。')
  }

  const ticketId = value('--ticket')
  const to = value('--to')
  if (ticketId && to) {
    if (dryRun) {
      console.log(`[dry-run] 将把 ${ticketId} 退回 ${to}`)
      return
    }
    const { ticket, activity } = await service.moveTicket({
      ticketId,
      to,
      verdict: 'fail',
      actor: 'main',
      reason: value('--reason') ?? '验收不通过，退回重做',
    })
    console.log(`moved #${ticket.number} ${ticket.status} (activity ${activity.id})`)
  }

  const clearInbox = value('--clear-review-inbox')
  if (clearInbox) {
    if (dryRun) {
      console.log(`[dry-run] 将把 ${clearInbox} 的未读 feedback/review 留言标已读`)
      return
    }
    const marked = await service.markReviewInboxRead(clearInbox)
    console.log(`cleared review inbox for ${clearInbox}: ${marked.marked}`)
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
