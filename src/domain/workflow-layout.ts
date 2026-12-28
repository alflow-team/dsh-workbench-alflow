// 流程画布布局（纯函数）：节点没存坐标时，按正向边分层（最长路径），同层纵向居中。
// 反向边（kind=reject）不参与分层，否则打回边会把层级算成环。
import type { WorkflowDef, WorkflowEdge, WorkflowStepDef } from './types'
import { stepIdOf } from './workflow'

export interface NodePos {
  x: number
  y: number
}

export const LAYOUT = {
  nodeW: 208,
  nodeH: 140,
  colPitch: 292,
  rowPitch: 184,
  padding: 40,
} as const

/** 按正向边最长路径分层；环或不可达节点按出现顺序追加，保证每个节点都有坐标。 */
export function autoLayout(steps: WorkflowStepDef[], edges: WorkflowEdge[] | undefined): Record<string, NodePos> {
  const ids = steps.map(stepIdOf)
  const forward = (edges ?? []).filter((e) => e.kind !== 'reject' && ids.includes(e.from) && ids.includes(e.to))
  const indeg = new Map(ids.map((id) => [id, 0]))
  const out = new Map(ids.map((id) => [id, [] as string[]]))
  for (const e of forward) {
    indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1)
    out.get(e.from)?.push(e.to)
  }
  const level = new Map(ids.map((id) => [id, 0]))
  const queue = ids.filter((id) => indeg.get(id) === 0)
  const seen = new Set<string>()
  while (queue.length) {
    const id = queue.shift()!
    if (seen.has(id)) continue
    seen.add(id)
    for (const to of out.get(id) ?? []) {
      level.set(to, Math.max(level.get(to) ?? 0, (level.get(id) ?? 0) + 1))
      indeg.set(to, (indeg.get(to) ?? 1) - 1)
      if (indeg.get(to) === 0) queue.push(to)
    }
  }
  for (const id of ids) if (!seen.has(id)) level.set(id, (level.get(id) ?? 0) + 1)

  const byLevel = new Map<number, string[]>()
  for (const id of ids) {
    const l = level.get(id) ?? 0
    if (!byLevel.has(l)) byLevel.set(l, [])
    byLevel.get(l)!.push(id)
  }
  const levels = [...byLevel.keys()].sort((a, b) => a - b)
  const pos: Record<string, NodePos> = {}
  levels.forEach((l, li) => {
    const list = byLevel.get(l)!
    list.forEach((id, i) => {
      pos[id] = {
        x: LAYOUT.padding + li * LAYOUT.colPitch,
        y: LAYOUT.padding + (i - (list.length - 1) / 2) * LAYOUT.rowPitch,
      }
    })
  })
  const minY = Math.min(...Object.values(pos).map((p) => p.y))
  for (const p of Object.values(pos)) p.y += LAYOUT.padding - minY
  return pos
}

/** 优先用节点上保存的坐标；没有坐标的节点用自动布局补位。 */
export function layoutSteps(def: Pick<WorkflowDef, 'steps' | 'edges'>): Record<string, NodePos> {
  const auto = autoLayout(def.steps, def.edges)
  const out: Record<string, NodePos> = {}
  let maxX = 0
  let maxY = 0
  for (const s of def.steps) {
    if (typeof s.x === 'number' && typeof s.y === 'number') {
      maxX = Math.max(maxX, s.x)
      maxY = Math.max(maxY, s.y)
    }
  }
  let fallback = 0
  for (const s of def.steps) {
    const id = stepIdOf(s)
    if (typeof s.x === 'number' && typeof s.y === 'number') {
      out[id] = { x: s.x, y: s.y }
    } else {
      out[id] = auto[id] ?? { x: LAYOUT.padding, y: LAYOUT.padding + fallback * LAYOUT.rowPitch }
      fallback += 1
    }
  }
  return out
}

/** 画布内容包围盒（含节点尺寸与边距），用于适应窗口。 */
export function contentBounds(def: Pick<WorkflowDef, 'steps' | 'edges'>, pad = 48) {
  const pos = layoutSteps(def)
  const xs = Object.values(pos)
  if (!xs.length) return { x: 0, y: 0, w: 800, h: 400 }
  const minX = Math.min(...xs.map((p) => p.x))
  const minY = Math.min(...xs.map((p) => p.y))
  const maxX = Math.max(...xs.map((p) => p.x + LAYOUT.nodeW))
  const maxY = Math.max(...xs.map((p) => p.y + LAYOUT.nodeH))
  return { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 }
}
