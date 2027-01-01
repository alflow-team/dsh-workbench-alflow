// #164 QA B1 回归 harness（真实浏览器）：把真实客户端组件挂到无头 Chrome 页面里。
// 由 test/ticket-ref-focus.test.ts 用 esbuild 打包后运行；结果写入 <pre id="result">。
// 只验证渲染 / 焦点 / 键盘 / hover，不请求任何接口（目录用 setTicketDirectoryForTests 预置）。
import * as React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { RichText } from '../client/rich-text'
import { TicketRefHandlersContext } from '../client/ticket-ref-context'
import {
  resetTicketDirectoryForTests,
  setChatWorkspaceId,
  setTicketDirectoryForTests,
} from '../client/ticket-directory'
import {
  NativeAlflowLinkOverlay,
  TicketFenceLayer,
  setChatSessionOpener,
  startNativeAlflowLinkDelegation,
} from '../client/dsh-chat-refs'

const STEPS = [
  { id: 'req-review', name: '需求评审', title: '需求评审' },
  { id: 'dev-frontend', name: '前端开发', title: '前端开发' },
  { id: 'qa-testing', name: '质量验收', title: '质量验收' },
]
const PROJECTS = [
  { id: 'p-a', name: '项目甲', archived: false, workspaceId: 'ws-a' },
  { id: 'p-b', name: '项目乙', archived: false, workspaceId: 'ws-b' },
]
const TICKETS = [
  { id: 't-a-161', projectId: 'p-a', number: 161, title: '会话内任务引用快捷链接', status: 'dev-frontend', archived: false, assigneeRole: 'developer', workflowSteps: STEPS },
  { id: 't-a-164', projectId: 'p-a', number: 164, title: '甲项目的 #164', status: 'qa-testing', archived: false, assigneeRole: 'tester', workflowSteps: STEPS },
  { id: 't-b-164', projectId: 'p-b', number: 164, title: '乙项目的 #164', status: 'done', archived: false, assigneeRole: 'developer', workflowSteps: STEPS },
]
const ROLE_LABELS: Record<string, string> = { developer: '开发', tester: '测试' }

const handlers = {
  openTicket: () => undefined,
  openSession: () => undefined,
  openInbox: () => undefined,
  openDocument: () => undefined,
  openProject: () => undefined,
  notify: () => undefined,
}

interface CheckResult {
  name: string
  ok: boolean
  detail?: string
}

const results: CheckResult[] = []
function check(name: string, cond: unknown, detail?: string): void {
  const ok = !!cond
  results.push({ name, ok, ...(ok ? {} : { detail: detail ?? '' }) })
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

let roots: Root[] = []
let stopDelegation: (() => void) | undefined

function unmountAll(): void {
  for (const root of roots) {
    try { root.unmount() } catch { /* 已卸载 */ }
  }
  roots = []
  if (stopDelegation) {
    try { stopDelegation() } catch { /* 已停止 */ }
    stopDelegation = undefined
  }
  resetTicketDirectoryForTests()
  setChatSessionOpener(undefined)
  // 只重建挂载容器，保留 harness 自己的 <pre id="result">。
  for (const id of ['app', 'overlay-root', 'native-root']) {
    const old = document.getElementById(id)
    const fresh = document.createElement('div')
    fresh.id = id
    if (old) old.replaceWith(fresh)
    else document.body.appendChild(fresh)
  }
}

function seed(): void {
  setChatWorkspaceId('ws-a')
  setTicketDirectoryForTests({
    tickets: TICKETS as never,
    projects: PROJECTS as never,
    currentProjectId: 'p-a',
    roleLabels: ROLE_LABELS,
    status: 'ready',
  })
}

async function mount(node: React.ReactNode): Promise<void> {
  unmountAll()
  seed()
  const root = createRoot(document.getElementById('app')!)
  roots.push(root)
  root.render(
    <TicketRefHandlersContext.Provider value={handlers as never}>{node}</TicketRefHandlersContext.Provider>,
  )
  await sleep(45)
}

function menuitems(): HTMLElement[] {
  return Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLElement[]
}

function activeDesc(): string {
  const el = document.activeElement as HTMLElement | null
  return `active=${el?.tagName ?? 'null'}:${(el?.textContent ?? '').slice(0, 28)}`
}

function click(el: Element): void {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window, button: 0 }))
}

function pressEscape(el: Element): void {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
}

async function testWorkbenchCandidates(): Promise<void> {
  await mount(<div data-block="multi"><RichText text="看 #164。" /></div>)
  const link = document.querySelector('[data-block="multi"] a') as HTMLAnchorElement | null
  check('WB-1 工作台多候选链接已渲染', !!link)
  if (!link) return
  link.click()
  await sleep(70)
  const items = menuitems()
  check('WB-2 候选弹层打开（2 项）', items.length === 2 && !!document.querySelector('[role="menu"]'), String(items.length))
  check('WB-3 打开后 activeElement 是首项（DC-10）', document.activeElement === items[0], activeDesc())
  check('WB-4 首项是当前项目候选', (items[0]?.textContent ?? '').includes('当前项目'), items[0]?.textContent)

  pressEscape(document.activeElement!)
  await sleep(50)
  check('WB-5 Esc 关闭候选', !document.querySelector('[role="menu"]'))
  check('WB-6 Esc 后焦点回触发链接', document.activeElement === link, activeDesc())
  await sleep(300)
  check('WB-7 焦点归还后不立即重开预览', !document.getElementById('af-tooltip'))
}

async function testChatCardCandidates(): Promise<void> {
  await mount(
    <div data-block="card">
      <TicketFenceLayer code="#164"><pre>FALLBACK</pre></TicketFenceLayer>
    </div>,
  )
  const card = document.querySelector('a[data-af-ticket-card]') as HTMLAnchorElement | null
  check('CARD-1 多候选卡片已渲染', !!card && (card.textContent ?? '').includes('2 个同号任务'), card?.textContent)
  if (!card) return
  card.click()
  await sleep(70)
  const items = menuitems()
  check('CARD-2 卡片候选弹层打开（2 项）', items.length === 2 && !!document.querySelector('[role="menu"]'), String(items.length))
  check('CARD-3 卡片候选打开后 activeElement 是首项', document.activeElement === items[0], activeDesc())
}

async function testNativeOverlayCandidates(): Promise<void> {
  unmountAll()
  seed()
  document.getElementById('native-root')!.innerHTML = '<p><a id="native164" href="alflow://ticket/164">#164</a></p>'
  const overlayRoot = createRoot(document.getElementById('overlay-root')!)
  roots.push(overlayRoot)
  overlayRoot.render(<NativeAlflowLinkOverlay />)
  stopDelegation = startNativeAlflowLinkDelegation()
  await sleep(50)
  const anchor = document.getElementById('native164') as HTMLAnchorElement
  click(anchor)
  await sleep(70)
  let items = menuitems()
  check('NATIVE-1 原生链接多候选弹层打开（2 项）', items.length === 2 && !!document.querySelector('[role="menu"]'), String(items.length))
  check('NATIVE-2 原生链接候选打开后 activeElement 是首项', document.activeElement === items[0], activeDesc())

  // QA B1 要求：焦点仍在触发链接上时 Esc 也必须关闭弹层。
  anchor.focus()
  await sleep(20)
  pressEscape(anchor)
  await sleep(60)
  check('NATIVE-3 焦点在触发链接上时 Esc 关闭弹层', !document.querySelector('[role="menu"]'), activeDesc())
  check('NATIVE-4 Esc 后焦点回触发链接', document.activeElement === anchor, activeDesc())
  await sleep(300)
  check('NATIVE-5 关闭后不立即重开 hover 预览', !document.getElementById('af-tooltip'))

  // 重新打开后焦点应再次进入菜单；焦点在菜单内时 Esc 走同一条关闭路径。
  click(anchor)
  await sleep(70)
  items = menuitems()
  check('NATIVE-6 重新打开后首项聚焦', document.activeElement === items[0], activeDesc())
  pressEscape(document.activeElement!)
  await sleep(60)
  check('NATIVE-7 焦点在菜单内时 Esc 关闭弹层', !document.querySelector('[role="menu"]'), activeDesc())
  check('NATIVE-8 Esc 后焦点回触发链接', document.activeElement === anchor, activeDesc())
}

async function testHoverCard(): Promise<void> {
  await mount(<div data-block="single"><RichText text="看 #161。" /></div>)
  const link = document.querySelector('[data-block="single"] a') as HTMLElement | null
  check('HOVER-1 唯一命中链接已渲染', !!link)
  if (!link) return
  ;(document.activeElement as HTMLElement | null)?.blur?.()
  await sleep(20)
  link.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, view: window, relatedTarget: null }))
  await sleep(80)
  check('HOVER-2 hover 80ms 不显示预览', !document.getElementById('af-tooltip'))
  await sleep(220)
  const tip = document.getElementById('af-tooltip')
  const text = tip?.textContent ?? ''
  check('HOVER-3 hover 220ms 后显示预览卡', !!tip)
  check('HOVER-4 预览四字段齐全', text.includes('会话内任务引用快捷链接') && text.includes('进行中') && text.includes('前端开发') && text.includes('开发'), text)
  check('HOVER-5 浮层可见且不抢焦点', !!tip && getComputedStyle(tip).visibility === 'visible' && document.activeElement === document.body, activeDesc())

  link.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, cancelable: true, view: window, relatedTarget: null }))
  await sleep(200)
  check('HOVER-6 移出后预览关闭', !document.getElementById('af-tooltip'))
}

async function runAll(): Promise<{ total: number; passed: number; failed: number; results: CheckResult[] }> {
  const suites: Array<[string, () => Promise<void>]> = [
    ['workbench-candidates', testWorkbenchCandidates],
    ['chat-card-candidates', testChatCardCandidates],
    ['native-overlay-candidates', testNativeOverlayCandidates],
    ['hover-card', testHoverCard],
  ]
  for (const [name, fn] of suites) {
    try {
      await fn()
    } catch (error) {
      results.push({ name: `SUITE-CRASH ${name}`, ok: false, detail: String((error as Error)?.stack ?? error) })
    }
  }
  unmountAll()
  const failed = results.filter((r) => !r.ok)
  return { total: results.length, passed: results.length - failed.length, failed: failed.length, results }
}

const resultEl = document.getElementById('result')
runAll().then(
  (summary) => { if (resultEl) resultEl.textContent = JSON.stringify(summary) },
  (error) => {
    if (resultEl) resultEl.textContent = JSON.stringify({ total: 1, passed: 0, failed: 1, results: [{ name: 'RUN-CRASH', ok: false, detail: String(error) }] })
  },
)
