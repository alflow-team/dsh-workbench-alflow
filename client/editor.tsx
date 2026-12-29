// 可视化 workflow 编辑器（设计稿：design/workflow-editor-demo.html）。
// 画布：按正向边分层自动布局 + 平移缩放 + 拖动节点 + 从节点右侧圆点拖出新连线；
// 属性面板：面板模式是底部抽屉，展开模式是右栏；侧栏里可一键展开成全屏浮层（portal，状态不丢）。
// 草稿只在前端；保存时 diffToOperations 拆成操作序列，走同一条原子编辑管线（workflow.edit）。
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { createPortal } from 'react-dom'
import type { WorkflowDef, WorkflowEdge, WorkflowStepDef } from '../src/domain/types'
import type { RoleDef } from '../src/roles/registry'
import { stepIdOf, validateWorkflow } from '../src/domain/workflow'
import { diffToOperations } from '../src/domain/workflow-edit'
import { LAYOUT, autoLayout, contentBounds, layoutSteps, type NodePos } from '../src/domain/workflow-layout'
import { command } from './api'
import {
  FlowTemplateField,
  NewTemplateDialog,
  flowTemplateGroups,
  newTemplateImportInput,
  projectWorkflowsInput,
  templateAutoRegisterInput,
  type FlowTemplateScope,
  type NewTemplateDraft,
  type TemplateRegisterChoice,
} from './flow-templates'

type Selection = { kind: 'step'; id: string } | { kind: 'edge'; from: string; to: string } | null

const ICON = {
  plus: 'M12 5v14M5 12h14',
  layout: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  max: 'M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3',
  min: 'M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3',
  x: 'M18 6 6 18M6 6l12 12',
  save: 'M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2zM17 21v-8H7v8M7 3v5h8',
  zin: 'M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14zM11 8v6M8 11h6M20 20l-3.5-3.5',
  zout: 'M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14zM8 11h6M20 20l-3.5-3.5',
  trash: 'M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6',
  shield: 'M20 13c0 5-3.5 7.5-7.7 9a1 1 0 0 1-.6 0C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.2-2.7a1.2 1.2 0 0 1 1.6 0C14.5 3.8 17 5 19 5a1 1 0 0 1 1 1z',
  userCheck: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 7m-4 0a4 4 0 1 0 8 0a4 4 0 1 0-8 0M16 11l2 2 4-4',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7zM12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6z',
  template: 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6M12 12v6M9 15h6',
}

function Icon({ d, size = 14 }: { d: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  )
}

/** 多行输入：默认两行，内容超过后按 scrollHeight 自动增高。 */
function AutoTextarea({
  value,
  onChange,
  minRows = 2,
  placeholder,
}: {
  value: string
  onChange: (e: ChangeEvent<HTMLTextAreaElement>) => void
  minRows?: number
  placeholder?: string
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight + 2}px`
  }, [value])
  return <textarea ref={ref} className="af-flow-textarea" rows={minRows} value={value} onChange={onChange} placeholder={placeholder} />
}

const CSS = `
.af-flow{--aff-fs-title:14px;--aff-fs-body:13px;--aff-fs-meta:12px;--aff-fs-micro:11px;
  --aff-r-card:12px;--aff-r-ctl:8px;--aff-r-chip:999px;
  --aff-spring:cubic-bezier(.34,1.56,.64,1);--aff-out:cubic-bezier(.22,1,.36,1);
  --aff-canvas:#f5f6f8;
  --aff-edge:color-mix(in srgb,var(--af-accent) 62%,transparent);
  --aff-sh-1:0 1px 2px rgba(16,24,40,.05);
  --aff-sh-2:0 1px 2px rgba(16,24,40,.05),0 10px 24px -10px rgba(16,24,40,.22);
  --aff-sh-3:0 2px 4px rgba(16,24,40,.06),0 20px 48px -16px rgba(16,24,40,.28);
  display:flex;flex-direction:column;height:100%;min-height:0;position:relative;color:var(--af-text);
  background:var(--aff-canvas);transition:background-color .3s var(--aff-out)}
@media(prefers-color-scheme:dark){.af-flow{--aff-canvas:#141619;--aff-edge:color-mix(in srgb,var(--af-accent) 88%,transparent);--aff-sh-1:0 1px 2px rgba(0,0,0,.4);--aff-sh-2:0 1px 2px rgba(0,0,0,.4),0 12px 26px -12px rgba(0,0,0,.7);--aff-sh-3:0 2px 4px rgba(0,0,0,.45),0 22px 52px -16px rgba(0,0,0,.8)}}
.af-flow-toolbar{flex:none;display:flex;align-items:center;gap:6px;padding:7px 10px;border-bottom:1px solid var(--af-border);background:var(--af-surface);transition:background-color .3s,border-color .3s}
.af-flow-validation{flex:none;display:flex;align-items:flex-start;gap:8px;padding:7px 10px;border-bottom:1px solid color-mix(in srgb,var(--af-danger) 30%,var(--af-border));background:var(--af-danger-soft);color:var(--af-danger);font-size:var(--aff-fs-meta);line-height:1.45}
.af-flow-validation strong{flex:none;white-space:nowrap}
.af-flow-validation span{min-width:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.af-flow-tb-div{width:1px;height:18px;background:var(--af-border);margin:0 2px;flex:none}
.af-flow-tb-spacer{flex:1;min-width:4px}
.af-flow:not(.is-expanded) .af-flow-select{max-width:168px}
.af-flow:not(.is-expanded) .af-flow-counts{display:none}
.af-flow-select{height:28px;max-width:230px;min-width:0;border:1px solid var(--af-border);background:var(--af-surface);color:var(--af-text);border-radius:var(--aff-r-ctl);font-size:var(--aff-fs-meta);padding:0 24px 0 9px;appearance:none;cursor:pointer;
  background-image:linear-gradient(45deg,transparent 50%,var(--af-text-2) 50%),linear-gradient(135deg,var(--af-text-2) 50%,transparent 50%);
  background-position:calc(100% - 13px) 12px,calc(100% - 9px) 12px;background-size:4px 4px,4px 4px;background-repeat:no-repeat}
.af-flow-btn{height:28px;display:inline-flex;align-items:center;gap:5px;padding:0 9px;border:1px solid var(--af-border);background:var(--af-surface);color:var(--af-text);border-radius:var(--aff-r-ctl);font-size:var(--aff-fs-meta);cursor:pointer;white-space:nowrap;transition:background-color .15s,border-color .15s,color .15s,transform .1s}
.af-flow-btn:hover{background:var(--af-hover);border-color:var(--af-border-soft)}
.af-flow-btn:active{transform:scale(.98)}
.af-flow-btn:disabled{opacity:.45;cursor:not-allowed}
.af-flow-btn.is-primary{background:var(--af-accent);border-color:var(--af-accent);color:#fff}
.af-flow-btn.is-primary:hover{background:var(--af-accent);filter:brightness(1.05)}
.af-flow-btn.is-ghost{background:transparent;border-color:transparent;color:var(--af-text-2)}
.af-flow-btn.is-ghost:hover{background:var(--af-hover);color:var(--af-text)}
.af-flow-btn.is-icon{width:28px;padding:0;justify-content:center}
.af-flow-btn.is-danger{color:var(--af-danger);border-color:transparent;background:transparent}
.af-flow-btn.is-danger:hover{background:var(--af-danger-soft)}
.af-flow-body{flex:1;min-height:0;display:flex;position:relative}
.af-flow-canvas{flex:1;min-width:0;position:relative;overflow:hidden;background:var(--aff-canvas);cursor:grab;touch-action:none}
.af-flow-canvas.is-dragging{cursor:grabbing}
.af-flow-world{position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform}
.af-flow-grid{position:absolute;left:-6000px;top:-6000px;width:20000px;height:20000px;pointer-events:none;
  background-image:radial-gradient(circle at 1px 1px,color-mix(in srgb,var(--af-text) 10%,transparent) 1px,transparent 0);background-size:22px 22px}
.af-flow-nodes{position:absolute;left:0;top:0;z-index:2}
.af-flow-node{position:absolute;width:${LAYOUT.nodeW}px;height:${LAYOUT.nodeH}px;padding:10px 12px 11px;background:var(--af-surface);
  border:1px solid var(--af-border);border-radius:var(--aff-r-card);box-shadow:var(--aff-sh-1);cursor:grab;user-select:none;
  transition:box-shadow .18s var(--aff-out),border-color .18s,transform .18s var(--aff-out),background-color .3s;
  animation:affNodeIn .5s var(--aff-spring) backwards;animation-delay:calc(var(--i,0) * 45ms + 80ms)}
.af-flow-node::before{content:"";position:absolute;left:0;top:12px;bottom:12px;width:3px;border-radius:0 3px 3px 0;background:color-mix(in srgb,var(--node-color) 82%,var(--af-text));opacity:.95}
.af-flow-node:hover{transform:translateY(-2px);border-color:var(--af-border-soft);box-shadow:var(--aff-sh-2)}
.af-flow-node.is-selected{border-color:var(--af-accent);box-shadow:0 0 0 3px var(--af-accent-soft),var(--aff-sh-2)}
.af-flow-node.is-anim{transition:box-shadow .18s,border-color .18s,left .55s var(--aff-out),top .55s var(--aff-out)}
.af-flow-nodehead{display:flex;align-items:center;gap:6px;min-height:18px;padding-right:8px}
.af-flow-chip{display:inline-flex;align-items:center;height:18px;padding:0 7px;border-radius:var(--aff-r-chip);font-size:10px;font-weight:600;letter-spacing:.02em;
  background:color-mix(in srgb,var(--node-color) 18%,transparent);color:color-mix(in srgb,var(--node-color) 55%,var(--af-text));max-width:88px;min-width:0;flex-shrink:1;overflow:hidden;white-space:nowrap}
.af-flow-chip-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.af-flow-badges{display:flex;align-items:center;gap:4px;margin-left:auto;flex:none;flex-wrap:nowrap}
.af-flow-badge{display:inline-flex;align-items:center;gap:3px;height:18px;padding:0 6px;border-radius:var(--aff-r-chip);font-size:10px;font-weight:600;background:var(--af-hover);color:var(--af-text-2);border:1px solid transparent;white-space:nowrap;flex:none}
.af-flow-badge svg{width:11px;height:11px}
.af-flow-badge.is-gate{background:var(--af-warn-soft);color:var(--af-warn)}
.af-flow-badge.is-critical{background:var(--af-danger-soft);color:var(--af-danger)}
.af-flow-badge.is-ind{background:transparent;border-color:var(--af-border);color:var(--af-text-2);padding:0 4px}
.af-flow-title{font-size:var(--aff-fs-title);font-weight:650;letter-spacing:0;margin-top:8px;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-right:8px}
.af-flow-desc{font-size:var(--aff-fs-body);line-height:1.5;color:var(--af-text-2);margin-top:4px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.af-flow-foot{display:flex;align-items:center;gap:6px;margin-top:9px}
.af-flow-id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px;color:var(--af-text-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.af-flow-handle{position:absolute;right:-6px;top:50%;margin-top:-5px;width:10px;height:10px;border-radius:50%;background:var(--af-surface);border:2px solid color-mix(in srgb,var(--node-color) 82%,var(--af-text));box-shadow:0 0 0 3px var(--af-surface);opacity:0;cursor:crosshair;transition:opacity .18s,transform .18s var(--aff-spring);z-index:2}
.af-flow-node:hover .af-flow-handle,.af-flow-node.is-selected .af-flow-handle{opacity:1}
.af-flow-handle:hover{transform:scale(1.35)}
.af-flow-edges{position:absolute;left:0;top:0;overflow:visible;pointer-events:none;z-index:1}
.af-flow-edge{pointer-events:auto;cursor:pointer;animation:affEdgeIn .4s var(--aff-out) backwards;animation-delay:calc(var(--i,0) * 45ms + 200ms)}
.af-flow-edge-hit{fill:none;stroke:transparent;stroke-width:18px}
.af-flow-edge-line{fill:none;stroke:var(--aff-edge);stroke-width:1.6px;transition:stroke .15s,stroke-width .15s}
.af-flow-edge.is-reject .af-flow-edge-line{stroke:var(--af-danger);stroke-dasharray:5 4}
.af-flow-edge:hover .af-flow-edge-line{stroke:var(--af-accent);stroke-width:2.4px}
.af-flow-edge.is-reject:hover .af-flow-edge-line{stroke:var(--af-danger)}
.af-flow-edge.is-selected .af-flow-edge-line{stroke:var(--af-accent);stroke-width:2.6px}
.af-flow-edge.is-reject.is-selected .af-flow-edge-line{stroke:var(--af-danger)}
.af-flow-labels{position:absolute;left:0;top:0;pointer-events:none;z-index:3}
.af-flow-label{position:absolute;transform:translate(-50%,-50%);display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:var(--aff-r-chip);
  background:color-mix(in srgb,var(--af-accent) 6%,var(--af-surface));border:1px solid color-mix(in srgb,var(--af-accent) 26%,transparent);box-shadow:var(--aff-sh-1);font-size:var(--aff-fs-micro);color:color-mix(in srgb,var(--af-accent) 85%,var(--af-text));white-space:nowrap;
  pointer-events:auto;cursor:pointer;transition:border-color .15s,color .15s,box-shadow .15s;animation:affLabelIn .4s var(--aff-out) backwards;animation-delay:calc(var(--i,0) * 45ms + 420ms)}
.af-flow-label:hover{border-color:var(--af-border-soft);color:var(--af-text);box-shadow:var(--aff-sh-2)}
.af-flow-label.is-reject{color:var(--af-danger);border-color:color-mix(in srgb,var(--af-danger) 30%,transparent);background:color-mix(in srgb,var(--af-danger) 6%,var(--af-surface))}
.af-flow-label.is-selected{border-color:var(--af-accent);color:var(--af-accent);box-shadow:0 0 0 3px var(--af-accent-soft)}
.af-flow-zoom{position:absolute;left:12px;bottom:12px;display:flex;flex-direction:column;align-items:center;background:var(--af-surface);border:1px solid var(--af-border);border-radius:10px;box-shadow:var(--aff-sh-2);overflow:hidden;z-index:4}
.af-flow-zoom button{width:32px;height:28px;border:0;background:transparent;color:var(--af-text-2);cursor:pointer;display:flex;align-items:center;justify-content:center}
.af-flow-zoom button:hover{background:var(--af-hover);color:var(--af-text)}
.af-flow-zoom-val{font-size:10px;color:var(--af-text-2);font-family:ui-monospace,Menlo,monospace;padding:2px 0;border-top:1px solid var(--af-border);border-bottom:1px solid var(--af-border);width:100%;text-align:center}
.af-flow-minimap{position:absolute;right:12px;bottom:12px;width:160px;height:96px;background:color-mix(in srgb,var(--af-surface) 92%,transparent);border:1px solid var(--af-border);border-radius:10px;box-shadow:var(--aff-sh-2);overflow:hidden;z-index:4;cursor:pointer}
.af-flow-mm-node{position:absolute;height:5px;border-radius:2px;background:color-mix(in srgb,var(--af-text-2) 60%,transparent)}
.af-flow-mm-node.is-critical{background:color-mix(in srgb,var(--af-danger) 60%,transparent)}
.af-flow-mm-view{position:absolute;border:1px solid color-mix(in srgb,var(--af-accent) 70%,transparent);background:color-mix(in srgb,var(--af-accent) 8%,transparent);border-radius:3px;pointer-events:none}
.af-flow-inspector{width:312px;flex:none;background:var(--af-surface);border-left:1px solid var(--af-border);display:flex;flex-direction:column;min-height:0;transition:background-color .3s,border-color .3s}
.af-flow-sheet{position:absolute;left:8px;right:8px;bottom:8px;height:300px;max-height:70%;background:var(--af-surface);border:1px solid var(--af-border);border-radius:var(--aff-r-card);box-shadow:var(--aff-sh-3);display:flex;flex-direction:column;min-height:0;z-index:8;animation:affSheetIn .32s var(--aff-spring)}
.af-flow-insp-head{padding:12px 14px 10px;border-bottom:1px solid var(--af-border);display:flex;align-items:flex-start;gap:9px;flex:none}
.af-flow-insp-title{font-size:var(--aff-fs-title);font-weight:650;margin-top:4px;letter-spacing:0;line-height:1.35}
.af-flow-insp-sub{font-size:var(--aff-fs-micro);color:var(--af-text-2);margin-top:2px;font-family:ui-monospace,Menlo,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.af-flow-insp-close{margin-left:auto;width:24px;height:24px;border:0;background:transparent;border-radius:7px;color:var(--af-text-2);cursor:pointer;display:flex;align-items:center;justify-content:center;flex:none}
.af-flow-insp-close:hover{background:var(--af-hover);color:var(--af-text)}
.af-flow-insp-body{flex:1;overflow:auto;padding:2px 14px 12px}
.af-flow-sec{padding:12px 0 4px;border-top:1px solid var(--af-border-soft)}
.af-flow-sec:first-child{border-top:0;padding-top:10px}
.af-flow-sec-title{display:flex;align-items:center;gap:6px;font-size:var(--aff-fs-meta);font-weight:600;color:var(--af-text-2);margin-bottom:9px}
.af-flow-field{margin-bottom:9px}
.af-flow-label-text{font-size:var(--aff-fs-micro);color:var(--af-text-2);margin-bottom:4px;display:flex;align-items:center;gap:6px}
.af-flow-label-text em{font-style:normal;color:var(--af-text-2);opacity:.9;font-size:9.5px;font-family:ui-monospace,Menlo,monospace}
.af-flow-input,.af-flow-textarea,.af-flow-select-field{width:100%;border:1px solid var(--af-border);background:var(--af-hover);border-radius:var(--aff-r-ctl);font-size:var(--aff-fs-meta);color:var(--af-text);padding:6px 8px;font-family:inherit;transition:border-color .15s,background-color .15s,box-shadow .15s}
.af-flow-textarea{resize:none;line-height:1.5;overflow:hidden;box-sizing:border-box;min-height:49px}
/* 宿主的全局规则 .dshWbBusiness textarea 会把面板里的 textarea 撑到 260px、加 12px 内边距；
   这里用更高优先级把编辑器的输入框收回来（展开浮层挂在 body 下，不受影响）。 */
.dshWbBusiness .af-flow-textarea{min-height:49px;resize:none;padding:6px 8px;background:var(--af-hover);border:1px solid var(--af-border);border-radius:var(--aff-r-ctl);line-height:1.5}
.dshWbBusiness .af-flow-textarea:hover{border-color:var(--af-border-soft)}
.dshWbBusiness .af-flow-textarea:focus{outline:0;border-color:var(--af-accent);background:var(--af-surface);box-shadow:0 0 0 3px var(--af-accent-soft)}
.af-flow-input:hover,.af-flow-textarea:hover,.af-flow-select-field:hover{border-color:var(--af-border-soft)}
.af-flow-input:focus,.af-flow-textarea:focus,.af-flow-select-field:focus{outline:0;border-color:var(--af-accent);background:var(--af-surface);box-shadow:0 0 0 3px var(--af-accent-soft)}
.af-flow-input::placeholder,.af-flow-textarea::placeholder{color:var(--af-text-2);opacity:.7}
.af-flow-switch-row{display:flex;align-items:flex-start;gap:9px;padding:7px 0}
.af-flow-switch{flex:none;width:32px;height:19px;border-radius:var(--aff-r-chip);border:1px solid var(--af-border);background:var(--af-hover);position:relative;cursor:pointer;padding:0;transition:background-color .2s,border-color .2s}
.af-flow-switch i{position:absolute;left:2px;top:2px;width:13px;height:13px;border-radius:50%;background:var(--af-surface);box-shadow:0 1px 2px rgba(16,24,40,.25);transition:transform .3s var(--aff-spring)}
.af-flow-switch[aria-checked="true"]{background:var(--af-accent);border-color:var(--af-accent)}
.af-flow-switch[aria-checked="true"] i{transform:translateX(13px)}
.af-flow-switch:active i{width:16px}
.af-flow-switch-text{font-size:var(--aff-fs-meta);font-weight:550;color:var(--af-text);line-height:1.35}
.af-flow-switch-desc{font-size:10.5px;color:var(--af-text-2);line-height:1.45;margin-top:2px}
.af-flow-seg{display:grid;gap:2px;padding:2px;background:var(--af-hover);border:1px solid var(--af-border);border-radius:var(--aff-r-ctl)}
.af-flow-seg button{border:0;background:transparent;font-size:10.5px;color:var(--af-text-2);padding:4px 0;border-radius:5px;cursor:pointer;transition:background-color .15s,color .15s,box-shadow .15s}
.af-flow-seg button:hover{color:var(--af-text)}
.af-flow-seg button.is-on{background:var(--af-surface);color:var(--af-text);font-weight:600;box-shadow:var(--aff-sh-1)}
.af-flow-callout{display:flex;gap:7px;padding:8px 9px;border-radius:var(--aff-r-ctl);background:var(--af-accent-soft);border:1px solid color-mix(in srgb,var(--af-accent) 22%,transparent);font-size:11px;line-height:1.5;color:var(--af-text);margin:9px 0 3px;animation:affCalloutIn .3s var(--aff-out)}
.af-flow-callout svg{width:13px;height:13px;color:var(--af-accent);margin-top:1px;flex:none}
.af-flow-hint-danger{font-size:10.5px;color:var(--af-danger);margin-top:4px;line-height:1.4}
.af-flow-swatches{display:flex;gap:7px;align-items:center;flex-wrap:wrap}
.af-flow-swatch{width:21px;height:21px;border-radius:6px;border:1px solid rgba(15,17,21,.12);cursor:pointer;padding:0;transition:transform .1s}
.af-flow-swatch:hover{transform:scale(1.08)}
.af-flow-swatch.is-on{box-shadow:0 0 0 2px var(--af-surface),0 0 0 4px var(--af-text-2)}
.af-flow-color-input{width:26px;height:24px;padding:0;border:1px solid var(--af-border);border-radius:6px;background:transparent;cursor:pointer}
.af-flow-insp-foot{flex:none;padding:10px 14px;border-top:1px solid var(--af-border);display:flex;align-items:center;gap:8px}
.af-flow-insp-foot .af-flow-btn{flex:1;justify-content:center}
.af-flow-collapsed{flex:1;display:flex;align-items:center;justify-content:center;gap:10px;color:var(--af-text-2);font-size:12px}
.af-flow.is-presenting .af-flow-toolbar{display:none}
.af-flow.is-presenting .af-flow-inspector{display:none}
.af-flow.is-presenting .af-flow-node{pointer-events:none}
.af-flow-present-chip{position:absolute;left:50%;top:12px;transform:translateX(-50%);display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 12px;border-radius:var(--aff-r-chip);background:var(--af-surface);border:1px solid var(--af-border);box-shadow:var(--aff-sh-2);font-size:var(--aff-fs-micro);color:var(--af-text-2);cursor:pointer;z-index:6}
.af-flow-overlay{position:fixed;inset:0;z-index:95;background:var(--af-surface);display:flex;flex-direction:column;color:var(--af-text)}
.af-flow-overlay-bar{height:44px;flex:none;display:flex;align-items:center;gap:10px;padding:0 14px;border-bottom:1px solid var(--af-border);background:var(--af-surface)}
.af-flow-overlay-bar strong{font-size:13.5px;font-weight:650}
.af-flow-rev{font-family:ui-monospace,Menlo,monospace;font-size:10.5px;color:var(--af-text-2);background:var(--af-hover);border-radius:999px;padding:2px 7px}
.af-flow-overlay-body{flex:1;min-height:0;display:flex}
.af-flow-overlay-body>.af-flow{flex:1;min-width:0}
.af-flow-empty{padding:30px 16px;text-align:center;color:var(--af-text-2);font-size:12px;line-height:1.7}
@keyframes affNodeIn{from{opacity:0;transform:translateY(10px) scale(.975)}to{opacity:1;transform:none}}
@keyframes affEdgeIn{from{opacity:0}to{opacity:1}}
@keyframes affLabelIn{from{opacity:0;transform:translate(-50%,-50%) translateY(4px)}to{opacity:1;transform:translate(-50%,-50%)}}
@keyframes affSheetIn{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}
@keyframes affCalloutIn{from{opacity:0;transform:translateY(-3px)}to{opacity:1;transform:none}}
@media(prefers-reduced-motion:reduce){.af-flow *{animation-duration:.001ms!important;animation-delay:0ms!important;transition-duration:.001ms!important}}
`

/** 连线几何：正向边走左右中点，打回边走上下弧线；返回 path 与标签中点。 */
function edgeGeometry(e: WorkflowEdge, pos: Record<string, NodePos>, index: number) {
  const a = pos[e.from]
  const b = pos[e.to]
  if (!a || !b) return null
  if (e.kind === 'reject') {
    const up = b.y < a.y || (b.y === a.y && index % 2 === 0)
    const x1 = a.x + LAYOUT.nodeW / 2
    const y1 = up ? a.y : a.y + LAYOUT.nodeH
    const x2 = b.x + LAYOUT.nodeW / 2
    const y2 = up ? b.y : b.y + LAYOUT.nodeH
    const off = up ? -120 : 120
    const c1: [number, number] = [x1, y1 + off]
    const c2: [number, number] = [x2, y2 + off]
    return {
      d: `M ${x1} ${y1} C ${c1[0]} ${c1[1]}, ${c2[0]} ${c2[1]}, ${x2} ${y2}`,
      mid: [(x1 + 3 * c1[0] + 3 * c2[0] + x2) / 8, (y1 + 3 * c1[1] + 3 * c2[1] + y2) / 8],
    }
  }
  const x1 = a.x + LAYOUT.nodeW
  const y1 = a.y + LAYOUT.nodeH / 2
  const x2 = b.x
  const y2 = b.y + LAYOUT.nodeH / 2
  const dx = Math.max(36, (x2 - x1) * 0.5)
  const c1: [number, number] = [x1 + dx, y1]
  const c2: [number, number] = [x2 - dx, y2]
  return {
    d: `M ${x1} ${y1} C ${c1[0]} ${c1[1]}, ${c2[0]} ${c2[1]}, ${x2} ${y2}`,
    mid: [(x1 + 3 * c1[0] + 3 * c2[0] + x2) / 8, (y1 + 3 * c1[1] + 3 * c2[1] + y2) / 8],
  }
}

export function WorkflowEditor({
  workflows,
  roles = [],
  onChanged,
  onError,
  workflowId,
  project,
  actorSessionId,
}: {
  workflows: WorkflowDef[]
  roles?: RoleDef[]
  onChanged: () => Promise<void>
  onError: (msg: string) => void
  /** 当前项目绑定的流程：只作为初始值和切项目 / 切工作区时的默认值，不覆盖用户在本页的选择。 */
  workflowId?: string
  /** 当前项目：切换器按它分组（登记的流程在前），新建模板时用它登记 / 设默认。 */
  project?: FlowTemplateScope
  /** 界面当前会话 id：workflow.edit 要带调用方做归属校验（与 alflow_edit_workflow 同一口径）。 */
  actorSessionId?: string
}) {
  const [templateId, setTemplateId] = useState(workflowId ?? workflows[0]?.templateId ?? '')
  const current = workflows.find((w) => w.templateId === templateId) ?? workflows[0]
  const groups = useMemo(() => flowTemplateGroups(project, workflows), [project, workflows])
  const [draft, setDraft] = useState<WorkflowDef | null>(null)
  const [selection, setSelection] = useState<Selection>(null)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [newOpen, setNewOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  // 用户在本页切换 / 新建过模板后保持下拉：切回项目流程后，未登记的模板仍然看得到。
  const [pickerPinned, setPickerPinned] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [view, setView] = useState({ x: 0, y: 0, k: 1 })
  const [drag, setDrag] = useState<{ id: string; x: number; y: number } | null>(null)
  const [layoutAnim, setLayoutAnim] = useState(false)
  const [panning, setPanning] = useState(false)
  const [presenting, setPresenting] = useState(false)
  const canvasRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef(view)
  const draftRef = useRef(draft)
  const dragRef = useRef<{ id: string; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null)
  const panRef = useRef<{ sx: number; sy: number; vx: number; vy: number; moved: boolean } | null>(null)
  const connectFrom = useRef('')
  const fitK = useRef(1)
  const fitRef = useRef<(animate?: boolean) => void>(() => {})
  const interacted = useRef(false)
  viewRef.current = view
  draftRef.current = draft

  useEffect(() => {
    if (!current) return
    setDraft(structuredClone(current))
    setDirty(false)
    setSelection((s) => {
      if (!s) return null
      if (s.kind === 'step') return current.steps.some((x) => stepIdOf(x) === s.id) ? s : null
      return current.edges.some((e) => e.from === s.from && e.to === s.to) ? s : null
    })
    // 草稿就绪后适应画布：双 rAF 确保布局与画布尺寸都已提交
    interacted.current = false
    requestAnimationFrame(() => requestAnimationFrame(() => fitRef.current(false)))
  }, [templateId, current?.templateId, current?.revision])

  // 切项目 / 切工作区后，流程页跟着当前项目的流程走；同一个项目里不再覆盖用户在本页选中的模板。
  const scopeRef = useRef(project?.id ?? '')
  useEffect(() => {
    const scope = project?.id ?? ''
    const scopeChanged = scopeRef.current !== scope
    scopeRef.current = scope
    // 没有项目时没有「切项目」的概念，继续跟随传入的默认模板（老行为）。
    if (!scopeChanged && scope) return
    setPickerPinned(false)
    if (workflowId && workflowId !== templateId) setTemplateId(workflowId)
  }, [project?.id, workflowId])

  const positions = useMemo(() => (draft ? layoutSteps(draft) : {}), [draft])
  const renderPos = useMemo(() => {
    const m = { ...positions }
    if (drag) m[drag.id] = { x: drag.x, y: drag.y }
    return m
  }, [positions, drag])
  const ops = useMemo(() => (draft && current ? diffToOperations(current, draft) : []), [draft, current])
  const validation = useMemo(() => (draft ? validateWorkflow(draft) : null), [draft])

  useEffect(() => {
    interacted.current = false
    requestAnimationFrame(() => requestAnimationFrame(() => fitRef.current(false)))
  }, [expanded])

  useEffect(() => {
    if (!layoutAnim) return
    const t = setTimeout(() => setLayoutAnim(false), 650)
    return () => clearTimeout(t)
  }, [layoutAnim])

  useEffect(() => {
    const el = canvasRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const r = el.getBoundingClientRect()
      const mx = e.clientX - r.left
      const my = e.clientY - r.top
      const v = viewRef.current
      const k = Math.max(0.3, Math.min(1.8, v.k * (e.deltaY < 0 ? 1.1 : 0.9)))
      interacted.current = true
      setView({ x: mx - (mx - v.x) * (k / v.k), y: my - (my - v.y) * (k / v.k), k })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [expanded])

  useEffect(() => {
    const ro = new ResizeObserver(() => {
      if (!interacted.current) fitRef.current(false)
    })
    if (canvasRef.current) ro.observe(canvasRef.current)
    return () => ro.disconnect()
  }, [expanded])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const tag = ((e.target as HTMLElement)?.tagName || '').toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return
      if (presenting) setPresenting(false)
      else if (expanded) setExpanded(false)
      else setSelection(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [expanded, presenting])

  // 新建模板弹窗：Esc 关闭（焦点在输入框里也要能关）。
  useEffect(() => {
    if (!newOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setNewOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [newOpen])

  if (!draft || !current) return <div className="af-flow-empty">还没有流程模板。</div>
  const valid = validation?.ok !== false

  const posOf = (id: string): NodePos => renderPos[id] ?? { x: 40, y: 40 }
  const roleLabel = (id?: string) => roles.find((r) => r.role === id)?.label ?? id ?? ''
  const nodeTitle = (id: string) => draft.steps.find((s) => stepIdOf(s) === id)?.title ?? id
  const step = selection?.kind === 'step' ? draft.steps.find((s) => stepIdOf(s) === selection.id) : undefined
  const edge = selection?.kind === 'edge' ? draft.edges.find((e) => e.from === selection.from && e.to === selection.to) : undefined

  const update = (fn: (d: WorkflowDef) => void) => {
    setDraft((d) => {
      if (!d) return d
      const copy = structuredClone(d)
      fn(copy)
      return copy
    })
    setDirty(true)
  }

  const fit = (animate = false) => {
    const el = canvasRef.current
    if (!el || !draftRef.current) return
    interacted.current = false
    const b = contentBounds(draftRef.current)
    const cw = el.clientWidth
    const ch = el.clientHeight
    const pad = 36
    const k = Math.max(0.3, Math.min((cw - pad * 2) / b.w, (ch - pad * 2) / b.h, 1.15))
    const x = (cw - b.w * k) / 2 - b.x * k
    const y = (ch - b.h * k) / 2 - b.y * k
    fitK.current = k
    setView({ x, y, k })
    if (animate) setLayoutAnim(true)
  }
  fitRef.current = fit

  const zoomAt = (factor: number) => {
    const el = canvasRef.current
    if (!el) return
    const cx = el.clientWidth / 2
    const cy = el.clientHeight / 2
    const v = viewRef.current
    const k = Math.max(0.3, Math.min(1.8, v.k * factor))
    interacted.current = true
    setView({ x: cx - (cx - v.x) * (k / v.k), y: cy - (cy - v.y) * (k / v.k), k })
  }

  const addNode = () => {
    const id = `n${Date.now().toString(36)}`
    const maxX = Math.max(0, ...Object.values(positions).map((p) => p.x))
    const last = draft.steps[draft.steps.length - 1]
    const y = last ? positions[stepIdOf(last)]?.y ?? 40 : 40
    update((d) => {
      d.steps.push({
        id, name: `新节点 ${d.steps.length + 1}`, title: `新节点 ${d.steps.length + 1}`, color: '#4f6ef7',
        description: '', action: '', x: maxX + LAYOUT.colPitch, y,
      })
    })
    setSelection({ kind: 'step', id })
    requestAnimationFrame(() => fitRef.current(false))
  }

  const removeNode = (id: string) => {
    if (draft.steps.length <= 1) return onError('不能删除最后一个节点。')
    update((d) => {
      d.steps = d.steps.filter((s) => stepIdOf(s) !== id)
      d.edges = d.edges.filter((e) => e.from !== id && e.to !== id)
    })
    setSelection(null)
  }

  const onDrop = (to: string) => {
    const from = connectFrom.current
    connectFrom.current = ''
    if (!from || from === to) return
    if (draft.edges.some((e) => e.from === from && e.to === to)) return onError('这条连线已存在。')
    update((d) => {
      d.edges.push({ id: `${from}-${to}`, from, to, label: '', rules: '' })
    })
    setSelection({ kind: 'edge', from, to })
  }

  const tidy = () => {
    const next = autoLayout(draft.steps, draft.edges)
    update((d) => {
      for (const s of d.steps) {
        const p = next[stepIdOf(s)]
        if (p) { s.x = Math.round(p.x); s.y = Math.round(p.y) }
      }
    })
    setLayoutAnim(true)
    setTimeout(() => fitRef.current(false), 620)
  }

  const save = async () => {
    if (ops.length === 0) return
    if (validation && !validation.ok) {
      onError(`流程图校验未通过：${validation.errors.join('；')}`)
      return
    }
    setSaving(true)
    // R3-M1：未登记到当前项目的模板先登记再保存——workflow.edit 的归属校验要求模板登记在调用方所属项目
    // （不放宽服务端校验）；登记失败直接报错，不继续保存。
    const autoRegister = actorSessionId ? templateAutoRegisterInput(project, workflows, draft.templateId) : null
    if (autoRegister) {
      const registered = await command({ op: 'project.workflows', input: autoRegister })
      if (!registered.ok) {
        setSaving(false)
        onError(registered.error?.message ?? '登记到当前项目失败，无法保存')
        return
      }
    }
    const r = await command<{ needsMapping: string[] }>({
      op: 'workflow.edit',
      input: { workflowId: draft.templateId, operations: ops, force: false, ...(actorSessionId ? { actorSessionId } : {}) },
    })
    setSaving(false)
    if (!r.ok) {
      const msg = r.error?.message ?? '保存失败'
      onError(msg)
      if (r.error?.code === 'step_in_use' && window.confirm(`${msg}\n\n仍然删除并把任务标为「待映射」？`)) {
        const r2 = await command({ op: 'workflow.edit', input: { workflowId: draft.templateId, operations: ops, force: true, ...(actorSessionId ? { actorSessionId } : {}) } })
        if (!r2.ok) return onError(r2.error?.message ?? '保存失败')
        await onChanged()
        setDirty(false)
      }
      return
    }
    await onChanged()
    setDirty(false)
  }

  // 切换器只换本页显示的模板；有未保存修改时先确认，避免静默丢弃。
  const pickTemplate = (id: string) => {
    if (!id || id === templateId) return
    if (dirty && typeof window !== 'undefined' && !window.confirm('当前模板有未保存的修改，切换后会丢弃。继续？')) return
    setPickerPinned(true)
    setTemplateId(id)
  }

  // 新建模板：workflow.import（不传 templateId，服务端生成）→ 可选 project.workflows 登记 / 设默认 → 切到新模板。
  const createTemplate = async (input: NewTemplateDraft, choice: TemplateRegisterChoice) => {
    if (creating) return
    setCreating(true)
    try {
      const r = await command<{ templateId: string; message: string }>({
        op: 'workflow.import',
        input: newTemplateImportInput(input),
      })
      if (!r.ok || !r.result) {
        onError(r.error?.message ?? '新建模板失败')
        return
      }
      const created = r.result.templateId
      const registerInput = projectWorkflowsInput(project, created, choice)
      let registerError = ''
      if (registerInput) {
        const r2 = await command({ op: 'project.workflows', input: registerInput })
        if (!r2.ok) registerError = r2.error?.message ?? '登记到项目失败'
      }
      setNewOpen(false)
      await onChanged()
      setPickerPinned(true)
      setTemplateId(created)
      if (registerError) onError(`模板已创建，但登记到项目失败：${registerError}`)
    } finally {
      setCreating(false)
    }
  }

  const badges = (s: WorkflowStepDef) => (
    <>
      {s.gate && <span className="af-flow-badge is-gate">gate</span>}
      {s.critical && (
        <span className="af-flow-badge is-critical">
          <Icon d={ICON.shield} size={11} />
          关键
        </span>
      )}
      {s.independent && (
        <span className="af-flow-badge is-ind" title="独立执行">
          <Icon d={ICON.userCheck} size={11} />
        </span>
      )}
    </>
  )

  const switchRow = (prop: 'gate' | 'critical' | 'independent' | 'isStart', title: string, desc: string) => {
    if (!step) return null
    return (
      <div className="af-flow-switch-row">
        <button
          type="button"
          className="af-flow-switch"
          role="switch"
          aria-checked={step[prop] === true}
          aria-label={title}
          onClick={() =>
            update((d) => {
              const s = d.steps.find((x) => stepIdOf(x) === stepIdOf(step))!
              const next = s[prop] !== true
              ;(s as unknown as Record<string, unknown>)[prop] = next
              if (prop === 'critical' && next) { s.independent = true; s.skippable = false }
              if (prop === 'critical' && !next) s.skippable = true
              if (prop === 'isStart' && next) {
                for (const other of d.steps) if (stepIdOf(other) !== stepIdOf(step)) other.isStart = false
              }
            })
          }
        >
          <i />
        </button>
        <div>
          <div className="af-flow-switch-text">{title}</div>
          <div className="af-flow-switch-desc">{desc}</div>
        </div>
      </div>
    )
  }

  const inspectorFlow = (
    <>
      <div className="af-flow-insp-head">
        <div style={{ minWidth: 0 }}>
          <span className="af-flow-chip" style={{ ['--node-color' as string]: 'var(--af-accent)' }}>流程</span>
          <div className="af-flow-insp-title">{draft.name}</div>
          <div className="af-flow-insp-sub">{draft.templateId} · rev {draft.revision ?? 1}</div>
        </div>
      </div>
      <div className="af-flow-insp-body">
        <div className="af-flow-sec">
          <div className="af-flow-sec-title">基础</div>
          <div className="af-flow-field">
            <div className="af-flow-label-text">名称</div>
            <input className="af-flow-input" value={draft.name} onChange={(e) => update((d) => { d.name = e.target.value })} />
          </div>
          <div className="af-flow-field">
            <div className="af-flow-label-text">说明</div>
            <AutoTextarea value={draft.description ?? ''} onChange={(e) => update((d) => { d.description = e.target.value })} />
          </div>
        </div>
        <div className="af-flow-sec">
          <div className="af-flow-sec-title">概览</div>
          <div className="af-flow-switch-text" style={{ fontWeight: 500 }}>
            {draft.steps.length} 个节点 · {draft.edges.length} 条连线 · {draft.steps.filter((s) => s.critical).length} 个关键节点
          </div>
          <div className="af-flow-switch-desc" style={{ marginTop: 4 }}>
            关键节点不可跳过，必须由指定角色的独立子会话提交结果。
          </div>
        </div>
      </div>
      <div className="af-flow-insp-foot">
        <button type="button" className="af-flow-btn is-primary" onClick={() => void save()} disabled={!dirty || saving || !valid}>
          <Icon d={ICON.save} />{saving ? '保存中…' : '保存变更'}
        </button>
      </div>
    </>
  )

  const inspectorNode = step && (
    <>
      <div className="af-flow-insp-head">
        <div style={{ minWidth: 0 }}>
          <span className="af-flow-chip" style={{ ['--node-color' as string]: step.color ?? 'var(--af-accent)' }}>
            <span className="af-flow-chip-text">{roleLabel(step.assigneeRole) || '未指定角色'}</span>
          </span>
          <div className="af-flow-insp-title">{step.title || stepIdOf(step)}</div>
          <div className="af-flow-insp-sub">{stepIdOf(step)} · rev {draft.revision ?? 1}</div>
        </div>
        <button type="button" className="af-flow-insp-close" onClick={() => setSelection(null)} aria-label="关闭">
          <Icon d={ICON.x} size={13} />
        </button>
      </div>
      <div className="af-flow-insp-body">
        <div className="af-flow-sec">
          <div className="af-flow-sec-title">基础</div>
          <div className="af-flow-field">
            <div className="af-flow-label-text">名称</div>
            <input className="af-flow-input" value={step.name ?? step.title ?? ''} onChange={(e) => update((d) => { const s = d.steps.find((x) => stepIdOf(x) === stepIdOf(step))!; s.name = e.target.value; s.title = e.target.value })} />
          </div>
          <div className="af-flow-field">
            <div className="af-flow-label-text">描述</div>
            <AutoTextarea value={step.description ?? ''} onChange={(e) => update((d) => { d.steps.find((x) => stepIdOf(x) === stepIdOf(step))!.description = e.target.value })} />
          </div>
        </div>
        <div className="af-flow-sec">
          <div className="af-flow-sec-title">执行</div>
          <div className="af-flow-field">
            <div className="af-flow-label-text">负责角色 <em>assigneeRole</em></div>
            <select
              className="af-flow-select-field"
              style={{ appearance: 'auto' }}
              value={step.assigneeRole ?? ''}
              onChange={(e) => update((d) => { d.steps.find((x) => stepIdOf(x) === stepIdOf(step))!.assigneeRole = e.target.value || undefined })}
            >
              <option value="">不指定</option>
              {roles.map((r) => (
                <option key={r.role} value={r.role}>{r.label}（{r.role}）</option>
              ))}
            </select>
            {(step.critical || step.independent) && !step.assigneeRole && !step.requiredRoles?.length && (
              <div className="af-flow-hint-danger">{step.critical ? '关键' : '独立'}节点必须指定负责角色。</div>
            )}
          </div>
          <div className="af-flow-field">
            <div className="af-flow-label-text">动作（给 agent 的目标）</div>
            <AutoTextarea value={step.action ?? ''} onChange={(e) => update((d) => { d.steps.find((x) => stepIdOf(x) === stepIdOf(step))!.action = e.target.value })} />
          </div>
          <div className="af-flow-field">
            <div className="af-flow-label-text">流转条件（给编排会话）</div>
            <AutoTextarea value={step.transitionConditions ?? ''} onChange={(e) => update((d) => { d.steps.find((x) => stepIdOf(x) === stepIdOf(step))!.transitionConditions = e.target.value })} />
          </div>
          <div className="af-flow-field">
            <div className="af-flow-label-text">证据类型 <em>evidence</em></div>
            <div className="af-flow-seg" style={{ gridTemplateColumns: 'repeat(5,1fr)' }}>
              {[['implementation', '实现'], ['review', '审查'], ['qa', '验收'], ['deploy', '部署'], ['merge', '合并']].map(([v, l]) => (
                <button
                  key={v}
                  type="button"
                  className={step.evidence === v ? 'is-on' : ''}
                  onClick={() => update((d) => { d.steps.find((x) => stepIdOf(x) === stepIdOf(step))!.evidence = v as WorkflowStepDef['evidence'] })}
                >
                  {l}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="af-flow-sec">
          <div className="af-flow-sec-title">门禁</div>
          {switchRow('gate', 'gate 节点', '出边需要 pass / fail 判定')}
          {switchRow('critical', '关键节点', '不可跳过，离开前必须有已结算轮次')}
          {switchRow('independent', '独立执行', '只能由该节点的子会话提交结果')}
          {switchRow('isStart', '设为入口', '流程从这里开始（同时只有一个入口）')}
          {step.critical && (
            <div className="af-flow-callout">
              <Icon d={ICON.shield} size={13} />
              <div>关键节点默认由 <b>{roleLabel(step.assigneeRole) || '指定角色'}</b> 的独立子会话执行；main 只有在填写覆盖理由后，才能代表用户收口并留下审计记录。</div>
            </div>
          )}
        </div>
        <div className="af-flow-sec">
          <div className="af-flow-sec-title">外观</div>
          <div className="af-flow-field">
            <div className="af-flow-label-text">节点颜色</div>
            <div className="af-flow-swatches">
              {['#4f6ef7', '#7c5cff', '#c2417f', '#2f7de1', '#b06a0e', '#178a4c'].map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`af-flow-swatch${(step.color ?? '#4f6ef7') === c ? ' is-on' : ''}`}
                  style={{ background: c }}
                  aria-label={c}
                  onClick={() => update((d) => { d.steps.find((x) => stepIdOf(x) === stepIdOf(step))!.color = c })}
                />
              ))}
              <input
                type="color"
                className="af-flow-color-input"
                value={step.color ?? '#4f6ef7'}
                onChange={(e) => update((d) => { d.steps.find((x) => stepIdOf(x) === stepIdOf(step))!.color = e.target.value })}
                title="自定义颜色"
              />
            </div>
          </div>
        </div>
      </div>
      <div className="af-flow-insp-foot">
        <button type="button" className="af-flow-btn is-danger" onClick={() => removeNode(stepIdOf(step))}>
          <Icon d={ICON.trash} />删除节点
        </button>
        <button type="button" className="af-flow-btn is-primary" onClick={() => void save()} disabled={!dirty || saving || !valid}>
          <Icon d={ICON.save} />{saving ? '保存中…' : '保存变更'}
        </button>
      </div>
    </>
  )

  const inspectorEdge = edge && (
    <>
      <div className="af-flow-insp-head">
        <div style={{ minWidth: 0 }}>
          <span className="af-flow-chip" style={{ ['--node-color' as string]: 'var(--af-accent)' }}>连线</span>
          <div className="af-flow-insp-title">{nodeTitle(edge.from)} → {nodeTitle(edge.to)}</div>
          <div className="af-flow-insp-sub">{edge.from} → {edge.to} · {edge.kind ?? 'forward'}</div>
        </div>
        <button type="button" className="af-flow-insp-close" onClick={() => setSelection(null)} aria-label="关闭">
          <Icon d={ICON.x} size={13} />
        </button>
      </div>
      <div className="af-flow-insp-body">
        <div className="af-flow-sec">
          <div className="af-flow-sec-title">规则</div>
          <div className="af-flow-field">
            <div className="af-flow-label-text">标签（看板上的按钮文字）</div>
            <input className="af-flow-input" value={edge.label ?? ''} onChange={(e) => update((d) => { d.edges.find((x) => x.from === edge.from && x.to === edge.to)!.label = e.target.value })} />
          </div>
          <div className="af-flow-field">
            <div className="af-flow-label-text">类型</div>
            <div className="af-flow-seg" style={{ gridTemplateColumns: '1fr 1fr' }}>
              <button type="button" className={(edge.kind ?? 'forward') === 'forward' ? 'is-on' : ''} onClick={() => update((d) => { d.edges.find((x) => x.from === edge.from && x.to === edge.to)!.kind = 'forward' })}>正向</button>
              <button type="button" className={edge.kind === 'reject' ? 'is-on' : ''} onClick={() => update((d) => { d.edges.find((x) => x.from === edge.from && x.to === edge.to)!.kind = 'reject' })}>打回</button>
            </div>
          </div>
          <div className="af-flow-field">
            <div className="af-flow-label-text">流转规则（给编排会话判断）</div>
            <AutoTextarea value={edge.rules ?? ''} onChange={(e) => update((d) => { d.edges.find((x) => x.from === edge.from && x.to === edge.to)!.rules = e.target.value })} />
          </div>
        </div>
      </div>
      <div className="af-flow-insp-foot">
        <button type="button" className="af-flow-btn is-danger" onClick={() => { update((d) => { d.edges = d.edges.filter((x) => !(x.from === edge.from && x.to === edge.to)) }); setSelection(null) }}>
          <Icon d={ICON.trash} />删除连线
        </button>
        <button type="button" className="af-flow-btn is-primary" onClick={() => void save()} disabled={!dirty || saving || !valid}>
          <Icon d={ICON.save} />{saving ? '保存中…' : '保存变更'}
        </button>
      </div>
    </>
  )

  const inspector = step ? inspectorNode : edge ? inspectorEdge : inspectorFlow
  const inspectorEl = <aside className={expanded ? 'af-flow-inspector' : 'af-flow-sheet'}>{inspector}</aside>

  const editor = (
    <div className={`af-flow${expanded ? ' is-expanded' : ''}${presenting ? ' is-presenting' : ''}`}>
      <style>{CSS}</style>
      <div className="af-flow-toolbar">
        <FlowTemplateField groups={groups} current={current} onChange={pickTemplate} keepPicker={pickerPinned} />
        <button type="button" className="af-flow-btn" onClick={() => setNewOpen(true)} title="新建一套流程模板：可从零开始，也可复制当前模板">
          <Icon d={ICON.template} />新建模板
        </button>
        <div className="af-flow-tb-div" />
        <button type="button" className="af-flow-btn" onClick={addNode}>
          <Icon d={ICON.plus} />添加节点
        </button>
        <button type="button" className="af-flow-btn" onClick={tidy} title="按连线重新分层排布">
          <Icon d={ICON.layout} />整理布局
        </button>
        <button
          type="button"
          className={`af-flow-btn is-icon${presenting ? ' is-on' : ''}`}
          onClick={() => setPresenting((v) => !v)}
          title="展示模式"
          aria-label="展示模式"
        >
          <Icon d={ICON.eye} />
        </button>
        {!expanded && (
          <button type="button" className="af-flow-btn is-icon" onClick={() => setExpanded(true)} title="展开编辑" aria-label="展开编辑">
            <Icon d={ICON.max} />
          </button>
        )}
        <div className="af-flow-tb-spacer" />
        <span className="af-flow-counts" style={{ fontSize: 10.5, color: 'var(--af-text-2)', whiteSpace: 'nowrap' }}>
          {draft.steps.length} 节点 · {draft.edges.length} 连线
        </span>
        <button type="button" className="af-flow-btn" onClick={() => { setDraft(structuredClone(current)); setDirty(false); setSelection(null) }} disabled={!dirty}>
          {expanded ? '放弃修改' : '放弃'}
        </button>
        <button type="button" className="af-flow-btn is-primary" onClick={() => void save()} disabled={!dirty || saving || !valid}>
          <Icon d={ICON.save} />{saving ? '保存中…' : `保存${ops.length ? `（${ops.length}）` : ''}`}
        </button>
      </div>
      {!valid && validation && (
        <div className="af-flow-validation" role="alert" title={validation.errors.join('；')}>
          <strong>流程图校验未通过</strong>
          <span>
            {validation.errors.slice(0, 2).join('；')}
            {validation.errors.length > 2 ? `；另有 ${validation.errors.length - 2} 项` : ''}
          </span>
        </div>
      )}

      <div className="af-flow-body">
        <div
          ref={canvasRef}
          className={`af-flow-canvas${panning ? ' is-dragging' : ''}`}
          onPointerDown={(e) => {
            const t = e.target as HTMLElement
            if (t.closest('[data-node],[data-edge],[data-label],button,input,select,textarea')) return
            panRef.current = { sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y, moved: false }
            interacted.current = true
            setPanning(true)
            ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
          }}
          onPointerMove={(e) => {
            const p = panRef.current
            if (!p) return
            const dx = e.clientX - p.sx
            const dy = e.clientY - p.sy
            if (Math.abs(dx) + Math.abs(dy) > 3) p.moved = true
            setView((v) => ({ ...v, x: p.vx + dx, y: p.vy + dy }))
          }}
          onPointerUp={(e) => {
            const p = panRef.current
            panRef.current = null
            setPanning(false)
            if (p) {
              try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId) } catch { /* 未捕获时忽略 */ }
            }
            if (p && !p.moved) setSelection(null)
          }}
        >
          <div className="af-flow-world" style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.k})` }}>
            <div className="af-flow-grid" />
            <svg className="af-flow-edges" width={1} height={1}>
              <defs>
                <marker id="af-flow-ar" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M0 0 L10 5 L0 10 z" style={{ fill: 'var(--af-accent)' }} />
                </marker>
                <marker id="af-flow-ar-r" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M0 0 L10 5 L0 10 z" style={{ fill: 'var(--af-danger)' }} />
                </marker>
              </defs>
              {draft.edges.map((e, i) => {
                const g = edgeGeometry(e, renderPos, i)
                if (!g) return null
                const selected = selection?.kind === 'edge' && selection.from === e.from && selection.to === e.to
                return (
                  <g
                    key={`${e.from}-${e.to}`}
                    data-edge={`${e.from}-${e.to}`}
                    className={`af-flow-edge${e.kind === 'reject' ? ' is-reject' : ''}${selected ? ' is-selected' : ''}`}
                    style={{ ['--i' as string]: i }}
                    onClick={(ev) => { ev.stopPropagation(); setSelection({ kind: 'edge', from: e.from, to: e.to }) }}
                    onPointerDown={(ev) => ev.stopPropagation()}
                  >
                    <path className="af-flow-edge-hit" d={g.d} />
                    <path className="af-flow-edge-line" d={g.d} markerEnd={e.kind === 'reject' ? 'url(#af-flow-ar-r)' : 'url(#af-flow-ar)'} />
                  </g>
                )
              })}
            </svg>
            <div className="af-flow-labels">
              {draft.edges.map((e, i) => {
                if (!e.label) return null
                const g = edgeGeometry(e, renderPos, i)
                if (!g) return null
                const selected = selection?.kind === 'edge' && selection.from === e.from && selection.to === e.to
                return (
                  <div
                    key={`l-${e.from}-${e.to}`}
                    data-label={`${e.from}-${e.to}`}
                    className={`af-flow-label${e.kind === 'reject' ? ' is-reject' : ''}${selected ? ' is-selected' : ''}`}
                    style={{ left: g.mid[0], top: g.mid[1], ['--i' as string]: i }}
                    onClick={(ev) => { ev.stopPropagation(); setSelection({ kind: 'edge', from: e.from, to: e.to }) }}
                    onPointerDown={(ev) => ev.stopPropagation()}
                  >
                    {e.label}
                  </div>
                )
              })}
            </div>
            <div className="af-flow-nodes">
              {draft.steps.map((s, i) => {
                const id = stepIdOf(s)
                const p = posOf(id)
                const selected = selection?.kind === 'step' && selection.id === id
                return (
                  <div
                    key={id}
                    data-node={id}
                    className={`af-flow-node${selected ? ' is-selected' : ''}${s.critical ? ' is-critical' : ''}${layoutAnim ? ' is-anim' : ''}`}
                    style={{
                      left: p.x,
                      top: p.y,
                      ['--i' as string]: i,
                      ['--node-color' as string]: s.color ?? '#4f6ef7',
                    }}
                    onClick={(ev) => { ev.stopPropagation(); setSelection({ kind: 'step', id }) }}
                    onPointerDown={(ev) => {
                      if ((ev.target as HTMLElement).closest('[data-connect]')) return
                      if (ev.button !== 0) return
                      ev.stopPropagation()
                      dragRef.current = { id, sx: ev.clientX, sy: ev.clientY, ox: p.x, oy: p.y, moved: false }
                      ;(ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId)
                    }}
                    onPointerMove={(ev) => {
                      const d = dragRef.current
                      if (!d || d.id !== id) return
                      const dx = (ev.clientX - d.sx) / view.k
                      const dy = (ev.clientY - d.sy) / view.k
                      if (Math.abs(dx) + Math.abs(dy) > 2) d.moved = true
                      if (d.moved) setDrag({ id, x: Math.round(d.ox + dx), y: Math.round(d.oy + dy) })
                    }}
                    onPointerUp={(ev) => {
                      const d = dragRef.current
                      dragRef.current = null
                      if (d) {
                        try { (ev.currentTarget as HTMLElement).releasePointerCapture(ev.pointerId) } catch { /* 未捕获时忽略 */ }
                        if (d.moved) {
                          const dx = (ev.clientX - d.sx) / view.k
                          const dy = (ev.clientY - d.sy) / view.k
                          const nx = Math.round(d.ox + dx)
                          const ny = Math.round(d.oy + dy)
                          setDrag(null)
                          update((dd) => {
                            const s2 = dd.steps.find((x) => stepIdOf(x) === id)
                            if (s2) { s2.x = nx; s2.y = ny }
                          })
                        }
                      }
                    }}
                    onDragOver={(ev) => { ev.preventDefault() }}
                    onDrop={(ev) => { ev.preventDefault(); onDrop(id) }}
                  >
                    <span className="af-flow-handle" data-connect draggable onDragStart={(ev) => { ev.stopPropagation(); connectFrom.current = id }} title="拖到目标节点创建连线" />
                    <div className="af-flow-nodehead">
                      <span className="af-flow-chip"><span className="af-flow-chip-text">{roleLabel(s.assigneeRole) || '未指定角色'}</span></span>
                      <span className="af-flow-badges">{badges(s)}</span>
                    </div>
                    <div className="af-flow-title">{s.title || s.name || id}</div>
                    <div className="af-flow-desc">{s.description || s.action || <span style={{ opacity: 0.72 }}>暂无描述</span>}</div>
                    <div className="af-flow-foot">
                      <span className="af-flow-id">{id}</span>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          <div className="af-flow-zoom">
            <button type="button" onClick={() => zoomAt(1.18)} title="放大" aria-label="放大"><Icon d={ICON.zin} /></button>
            <span className="af-flow-zoom-val">{Math.round(view.k * 100)}%</span>
            <button type="button" onClick={() => zoomAt(0.85)} title="缩小" aria-label="缩小"><Icon d={ICON.zout} /></button>
            <button type="button" onClick={() => fit(false)} title="适应画布" aria-label="适应画布"><Icon d={ICON.max} /></button>
          </div>

          {presenting && (
            <button type="button" className="af-flow-present-chip" onClick={() => setPresenting(false)}>
              <Icon d={ICON.eye} size={13} />展示模式
            </button>
          )}

          {expanded && (
            <Minimap draft={draft} positions={positions} view={view} onJump={(x, y) => {
              const el = canvasRef.current
              if (!el) return
              setView({ x: el.clientWidth / 2 - x * view.k, y: el.clientHeight / 2 - y * view.k, k: view.k })
            }} />
          )}
        </div>

        {!presenting && (expanded || selection) ? inspectorEl : null}
      </div>

      {newOpen && (
        <NewTemplateDialog
          source={current}
          canRegister={!!project?.id}
          busy={creating}
          onCancel={() => setNewOpen(false)}
          onSubmit={(input, choice) => void createTemplate(input, choice)}
        />
      )}
    </div>
  )

  if (expanded) {
    return (
      <>
        <div className="af-flow-collapsed">
          <span>流程编辑器已展开</span>
          <button type="button" className="af-flow-btn" onClick={() => setExpanded(true)}>
            <Icon d={ICON.max} />返回编辑
          </button>
        </div>
        {createPortal(
          <div className="af af-flow-overlay" role="dialog" aria-modal="true" aria-label="流程编辑器">
            <div className="af-flow-overlay-bar">
              <button type="button" className="af-flow-btn is-icon" onClick={() => setExpanded(false)} title="收起" aria-label="收起">
                <Icon d={ICON.min} />
              </button>
              <strong>{draft.name}</strong>
              <span className="af-flow-rev">rev {draft.revision ?? 1}</span>
              <span style={{ flex: 1 }} />
              <button type="button" className="af-flow-btn" onClick={() => void save()} disabled={!dirty || saving || !valid}>
                <Icon d={ICON.save} />{saving ? '保存中…' : `保存${ops.length ? `（${ops.length}）` : ''}`}
              </button>
            </div>
            <div className="af-flow-overlay-body">{editor}</div>
          </div>,
          document.body,
        )}
      </>
    )
  }

  return editor
}

function Minimap({
  draft,
  positions,
  view,
  onJump,
}: {
  draft: WorkflowDef
  positions: Record<string, NodePos>
  view: { x: number; y: number; k: number }
  onJump: (x: number, y: number) => void
}) {
  const b = contentBounds(draft, 24)
  const W = 160
  const H = 96
  const s = Math.min((W - 16) / b.w, (H - 16) / b.h)
  const ox = (W - b.w * s) / 2 - b.x * s
  const oy = (H - b.h * s) / 2 - b.y * s
  return (
    <div
      className="af-flow-minimap"
      onPointerDown={(e) => {
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
        onJump((e.clientX - r.left - ox) / s, (e.clientY - r.top - oy) / s)
      }}
    >
      {draft.steps.map((st) => {
        const p = positions[stepIdOf(st)]
        if (!p) return null
        return (
          <i
            key={stepIdOf(st)}
            className={`af-flow-mm-node${st.critical ? ' is-critical' : ''}`}
            style={{ left: ox + p.x * s, top: oy + p.y * s, width: Math.max(5, LAYOUT.nodeW * s) }}
          />
        )
      })}
      <i
        className="af-flow-mm-view"
        style={{
          left: ox + (-view.x / view.k) * s,
          top: oy + (-view.y / view.k) * s,
          width: (W / view.k) * s,
          height: (H / view.k) * s,
        }}
      />
    </div>
  )
}
