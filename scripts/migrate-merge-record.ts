// 一次性数据修复：
//   --update-workflow            把内置模板 merge 节点的提示词刷到 live workflow + 活跃票快照
//   --ticket <id> --commit <sha> 给指定票补录实际合并 commit（写 mergedAt/mergedRev）
//   --verify                     补录后顺带跑一次交付验证（quiet，不写活动）
// 用法：npx tsx scripts/migrate-merge-record.ts --update-workflow --ticket <id> --commit <sha> --verify
import { readFile } from 'node:fs/promises'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'

const root =
  process.env.ALFLOW_WORKBENCH_ROOT ??
  `${process.env.HOME}/Library/Application Support/dsh-desktop/harness/alflow-workbench`

const args = process.argv.slice(2)
const value = (key: string) => {
  const index = args.indexOf(key)
  return index >= 0 ? args[index + 1] : undefined
}

async function main(): Promise<void> {
  const store = createStore(root)
  const service = new WorkbenchService(store)
  service.setPaths({ root })

  if (args.includes('--update-workflow')) {
    const template = JSON.parse(await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8')) as WorkflowDef
    const merge = template.steps.find((s) => s.id === 'merge')
    if (!merge) throw new Error('模板里没有 merge 节点')
    const r = await service.editWorkflow('software-dev-standard', [
      {
        op: 'update_step',
        step_id: 'merge',
        fields: { description: merge.description, action: merge.action, agentPrompt: merge.agentPrompt },
      },
    ])
    console.log(`workflow updated: ${r.workflow.templateId} v${r.workflow.version}, applied=${r.applied}`)
  }

  const ticketId = value('--ticket')
  const commit = value('--commit')
  if (ticketId && commit) {
    const ticket = await service.recordMerge(ticketId, commit, '数据修复：补录实际合并 commit')
    console.log(`recorded merge: #${ticket.number} mergedRev=${ticket.mergedRev} mergedAt=${ticket.mergedAt}`)
  }

  if (args.includes('--verify') && ticketId) {
    const verified = await service.verifyTicketDelivery(ticketId, { quiet: true })
    console.log(JSON.stringify(verified.delivery, null, 2))
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
