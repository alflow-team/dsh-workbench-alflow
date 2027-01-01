// 流程页的模板切换器、「新建模板」弹窗和「登记到项目 / 设为默认」勾选（#28）。
// 纯函数（选项分组 / 新建导入体 / 登记入参）都在这里，界面只是它们的接线：
// 命令入参不藏在组件里，单测直接测纯函数 + 静态渲染。
import { useEffect, useState, type CSSProperties } from 'react'
import type { Project, Ticket, WorkflowDef } from '../src/domain/types'
import { command, projectWorkflowIds } from './api'
import { useEnterSubmit } from './enter-submit'

/** 流程页用到的项目字段：默认流程 + 登记列表 + id（登记命令要 projectId）+ #161 作用域字段。 */
export type FlowTemplateScope = Partial<Pick<Project, 'id' | 'name' | 'workspaceId' | 'defaultWorkflowId' | 'workflowIds' | 'automations'>>

export interface FlowTemplateOption {
  id: string
  name: string
  revision: number
  isDefault: boolean
}

export interface FlowTemplateGroups {
  /** 项目登记的流程：默认流程排第一，其余保持项目登记顺序。 */
  registered: FlowTemplateOption[]
  /** 没登记到当前项目的模板：仍可在流程页查看 / 编辑。 */
  others: FlowTemplateOption[]
}

/**
 * 流程页切换器的选项：项目登记的流程在前（默认流程第一），没登记的模板收在「其它模板」。
 * 登记列表里已经不存在的模板（被删掉）不出现在任何分组里。
 */
export function flowTemplateGroups(
  project: FlowTemplateScope | undefined,
  workflows: WorkflowDef[],
): FlowTemplateGroups {
  const known = new Map(workflows.map((w) => [w.templateId, w]))
  const defaultId = project?.defaultWorkflowId
  const registeredIds = projectWorkflowIds(project, workflows)
    .filter((id) => known.has(id))
    .sort((a, b) => Number(b === defaultId) - Number(a === defaultId))
  const option = (w: WorkflowDef): FlowTemplateOption => ({
    id: w.templateId,
    name: w.name || w.templateId,
    revision: w.revision ?? 1,
    isDefault: w.templateId === defaultId,
  })
  const registeredSet = new Set(registeredIds)
  return {
    registered: registeredIds.map((id) => option(known.get(id)!)),
    others: workflows.filter((w) => !registeredSet.has(w.templateId)).map(option),
  }
}

/**
 * 流程页是否出现切换器。
 * - 项目登记了多套流程：出现。
 * - 项目只登记了一套、页面显示的也是它：退化成原来的静态文本（单流程老项目观感不变）。
 * - 页面正在显示的模板不是项目那套（刚新建 / 导入的未登记模板）：必须能切回来，出现。
 * - 整个库只有一套模板：没有可切换的对象，不出现。
 */
export function hasTemplateChoice(groups: FlowTemplateGroups, currentTemplateId?: string): boolean {
  if (groups.registered.length + groups.others.length <= 1) return false
  if (groups.registered.length !== 1) return true
  return !!currentTemplateId && currentTemplateId !== groups.registered[0]!.id
}

export function flowTemplateOptionLabel(option: FlowTemplateOption): string {
  return `${option.name}${option.isDefault ? '（默认）' : ''}`
}

export type NewTemplateStart = 'blank' | 'copy'

export interface NewTemplateDraft {
  name: string
  description?: string
  /** blank = 只建一个入口节点；copy = 复制 source（已保存的那套模板）。 */
  start: NewTemplateStart
  source?: WorkflowDef
}

/**
 * workflow.import 的入参：不带 templateId（服务端生成），也不带 store 管的 revision / builtin。
 * #161：workspaceId 由宿主按调用方会话 / 项目解析，客户端不传，避免误把模板写到别的工区。
 */
export type NewTemplateImportInput = Omit<WorkflowDef, 'templateId' | 'revision' | 'builtin' | 'workspaceId'> & {
  templateId?: string
}

/**
 * 「新建模板」的导入体。
 * - 从零开始：只有一个入口节点、没有连线（入口存在即可通过图校验）。
 * - 复制当前模板：深拷贝节点 / 连线 / 完成方式声明，不带原模板的 id / revision / builtin。
 */
export function newTemplateImportInput(draft: NewTemplateDraft): NewTemplateImportInput {
  const name = draft.name.trim()
  const description = draft.description?.trim()
  const base = { name, ...(description ? { description } : {}), version: '1' }
  if (draft.start === 'copy' && draft.source) {
    const source = draft.source
    return {
      ...base,
      steps: structuredClone(source.steps),
      edges: structuredClone(source.edges),
      ...(source.completionModes?.length ? { completionModes: structuredClone(source.completionModes) } : {}),
    }
  }
  return {
    ...base,
    steps: [{ id: 'start', name: '开始', title: '开始', isStart: true, color: '#4f6ef7' }],
    edges: [],
  }
}

export interface TemplateRegisterChoice {
  /** 登记到当前项目：登记后建票可以选这套流程。 */
  register: boolean
  /** 同时设为项目默认流程（隐含登记）。 */
  setDefault: boolean
}

export interface ProjectWorkflowsInput {
  projectId: string
  workflowIds: string[]
  defaultWorkflowId?: string
}

/** 勾选联动：设为默认隐含登记；取消登记同时取消默认；默认开着时登记勾选被锁住。 */
export function nextRegisterChoice(
  choice: TemplateRegisterChoice,
  field: 'register' | 'setDefault',
  value: boolean,
): TemplateRegisterChoice {
  if (field === 'setDefault') return { register: value ? true : choice.register, setDefault: value }
  if (choice.setDefault) return choice
  return { register: value, setDefault: false }
}

/**
 * 「登记到项目 / 设为默认」的 project.workflows 入参；两个都没勾、没有项目或没有模板 id 时返回 null（不发命令）。
 * 与工具层 alflow_set_project_workflows 同口径：workflowIds 是完整替换（原有登记 + 新模板），
 * 设默认时 defaultWorkflowId 必须包含在 workflowIds 里。
 */
export function projectWorkflowsInput(
  project: FlowTemplateScope | undefined,
  templateId: string,
  choice: TemplateRegisterChoice,
): ProjectWorkflowsInput | null {
  if (!project?.id || !templateId) return null
  if (!choice.register && !choice.setDefault) return null
  return {
    projectId: project.id,
    workflowIds: [...new Set([...(project.workflowIds ?? []), templateId])],
    ...(choice.setDefault ? { defaultWorkflowId: templateId } : {}),
  }
}

/**
 * 保存模板前的自动登记（#24 R3-M1）：workflow.edit 走归属校验，模板必须登记在调用方所属项目；
 * 新建 / 导入时没勾登记、或切换器里选了未登记到当前项目的模板，直接保存必然 403
 * workflow_caller_project_mismatch。保存前若还没登记到当前项目，返回要先执行的 project.workflows 入参
 * （只追加，不改默认流程）；已登记 / 没有当前项目 → null（不产生写入，交给服务端照旧校验）。
 */
export function templateAutoRegisterInput(
  project: FlowTemplateScope | undefined,
  workflows: WorkflowDef[],
  templateId: string,
): ProjectWorkflowsInput | null {
  if (!project?.id || !templateId) return null
  const registered = projectWorkflowIds(project, workflows)
  if (registered.includes(templateId)) return null
  return { projectId: project.id, workflowIds: [...new Set([...registered, templateId])] }
}

const field: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }
const fieldLabel: CSSProperties = { color: 'var(--af-text-2)' }
const control: CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  padding: '6px 8px',
  border: '1px solid var(--af-border)',
  borderRadius: 8,
  background: 'var(--af-hover)',
  color: 'var(--af-text)',
  fontSize: 12,
  fontFamily: 'inherit',
}
const plainBtn: CSSProperties = {
  height: 28,
  padding: '0 10px',
  border: '1px solid var(--af-border-soft)',
  borderRadius: 8,
  background: 'transparent',
  color: 'var(--af-text)',
  fontSize: 12,
  cursor: 'pointer',
}
const primaryBtn: CSSProperties = {
  ...plainBtn,
  border: '1px solid var(--af-accent)',
  background: 'var(--af-accent)',
  color: '#fff',
  fontWeight: 600,
}

/**
 * 流程页工具栏的模板字段：多套模板时是分组下拉，只有一套时保持原来的静态文本。
 * 选中值跟随 current（选中的模板被删掉时回落到实际显示的那套）。
 */
export function FlowTemplateField(props: {
  groups: FlowTemplateGroups
  current: WorkflowDef | undefined
  onChange: (templateId: string) => void
  /** 用户在本页切换 / 新建过模板后保持下拉：切回项目流程后，未登记的模板仍然看得到。 */
  keepPicker?: boolean
  className?: string
}) {
  const { groups, current, onChange, keepPicker, className = 'af-flow-select' } = props
  if (!keepPicker && !hasTemplateChoice(groups, current?.templateId)) {
    return (
      <span
        className={className}
        style={{ display: 'inline-flex', alignItems: 'center' }}
        title="当前项目使用的流程"
        aria-label="当前项目流程"
      >
        {current?.name ?? '未绑定流程'}（版本 {current?.revision ?? 1}）
      </span>
    )
  }
  return (
    <select
      className={className}
      value={current?.templateId ?? ''}
      onChange={(e) => onChange(e.target.value)}
      title="切换要查看 / 编辑的流程模板；项目登记的流程在前"
      aria-label="流程模板"
    >
      <optgroup label="项目流程">
        {groups.registered.map((option) => (
          <option key={option.id} value={option.id}>
            {flowTemplateOptionLabel(option)}
          </option>
        ))}
      </optgroup>
      {groups.others.length > 0 && (
        <optgroup label="其它模板">
          {groups.others.map((option) => (
            <option key={option.id} value={option.id}>
              {flowTemplateOptionLabel(option)}
            </option>
          ))}
        </optgroup>
      )}
    </select>
  )
}

/** 「登记到当前项目 / 设为项目默认」两个勾选；新建弹窗与导入弹窗共用。设为默认隐含登记。 */
export function TemplateRegisterChecks(props: {
  choice: TemplateRegisterChoice
  onChange: (next: TemplateRegisterChoice) => void
  disabled?: boolean
}) {
  const { choice, onChange, disabled } = props
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, fontSize: 12 }}>
      <label
        style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: disabled ? 'not-allowed' : 'pointer' }}
        title="登记后，建票时可以选这套流程"
      >
        <input
          type="checkbox"
          checked={choice.register || choice.setDefault}
          disabled={disabled || choice.setDefault}
          onChange={(e) => onChange(nextRegisterChoice(choice, 'register', e.target.checked))}
        />
        登记到当前项目
      </label>
      <label
        style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: disabled ? 'not-allowed' : 'pointer' }}
        title="新任务默认使用这套流程；勾选后自动登记到当前项目"
      >
        <input
          type="checkbox"
          checked={choice.setDefault}
          disabled={disabled}
          onChange={(e) => onChange(nextRegisterChoice(choice, 'setDefault', e.target.checked))}
        />
        设为项目默认
      </label>
    </div>
  )
}

/** 「新建模板」弹窗：名称 / 描述 / 起点（从零开始 | 复制当前模板）+ 两个登记勾选（有当前项目时默认登记）。 */
export function NewTemplateDialog(props: {
  /** 「复制当前模板」的来源：流程页当前显示的那套已保存模板；没有就不提供复制。 */
  source?: WorkflowDef
  /** 没有当前项目时不给登记勾选。 */
  canRegister: boolean
  /** #161：项目还没有可用流程时默认把新模板设为默认，导入后直接进入可建票状态。 */
  preferDefault?: boolean
  busy?: boolean
  onCancel: () => void
  onSubmit: (draft: NewTemplateDraft, choice: TemplateRegisterChoice) => void
}) {
  const { source, canRegister, preferDefault, busy, onCancel, onSubmit } = props
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [start, setStart] = useState<NewTemplateStart>('blank')
  // R3-M1：新建后切到新模板编辑要能保存——有当前项目时默认登记到项目（与导入弹窗默认一致）。
  // #161：零可用流程时默认设为项目默认，建好就能建票；这是默认勾选，不是额外确认步骤。
  const [choice, setChoice] = useState<TemplateRegisterChoice>({
    register: canRegister,
    setDefault: canRegister && preferDefault === true,
  })
  const canCopy = !!source
  const submit = () => {
    if (!name.trim() || busy) return
    onSubmit(
      {
        name,
        description,
        start: start === 'copy' && canCopy ? 'copy' : 'blank',
        ...(canCopy ? { source } : {}),
      },
      choice,
    )
  }
  // #116：模板名称输入框在输入法组合中按回车只上屏，不提交新建模板。
  const enterSubmit = useEnterSubmit(submit)
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="新建模板"
      onClick={onCancel}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 120,
        background: 'var(--af-mask)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 380,
          maxWidth: '94%',
          boxSizing: 'border-box',
          padding: 14,
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          background: 'var(--af-surface)',
          color: 'var(--af-text)',
          border: '1px solid var(--af-border)',
          borderRadius: 10,
        }}
      >
        <strong style={{ fontSize: 13 }}>新建模板</strong>
        <label style={field}>
          <span style={fieldLabel}>名称</span>
          <input
            autoFocus
            value={name}
            placeholder="模板名称"
            onChange={(e) => setName(e.target.value)}
            {...enterSubmit}
            style={control}
          />
        </label>
        <label style={field}>
          <span style={fieldLabel}>描述</span>
          <textarea
            value={description}
            rows={2}
            placeholder="可选"
            onChange={(e) => setDescription(e.target.value)}
            style={{ ...control, resize: 'vertical' }}
          />
        </label>
        <div style={field}>
          <span style={fieldLabel}>起点</span>
          <div role="radiogroup" aria-label="起点" style={{ display: 'flex', flexWrap: 'wrap', gap: 12, fontSize: 12 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }} title="只建一个入口节点，之后在画布上补节点和连线">
              <input
                type="radio"
                name="af-new-template-start"
                checked={start === 'blank'}
                onChange={() => setStart('blank')}
              />
              从零开始
            </label>
            <label
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5, opacity: canCopy ? 1 : 0.5 }}
              title={canCopy ? `复制「${source!.name}」的节点和连线` : '当前没有可复制的模板'}
            >
              <input
                type="radio"
                name="af-new-template-start"
                checked={start === 'copy'}
                disabled={!canCopy}
                onChange={() => setStart('copy')}
              />
              复制当前模板
            </label>
          </div>
        </div>
        {canRegister && <TemplateRegisterChecks choice={choice} onChange={setChoice} />}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
          <button type="button" style={plainBtn} onClick={onCancel}>
            取消
          </button>
          <button type="button" style={primaryBtn} disabled={!name.trim() || busy} onClick={submit}>
            创建
          </button>
        </div>
      </div>
    </div>
  )
}


/** #24 FR-14 / §6.1：项目设置「项目流程」区（勾选登记 / 设为默认 / 保存）。 */

export interface ProjectWorkflowsSectionProps {
  project: { id: string; defaultWorkflowId?: string; workflowIds?: string[] }
  workflows: WorkflowDef[]
  tickets: Ticket[]
  onChanged: () => Promise<void> | void
  onNotice: (message: string) => void
  onError: (message: string) => void
}

export function ProjectWorkflowsSection(props: ProjectWorkflowsSectionProps) {
  const { project, workflows, tickets, onChanged, onNotice, onError } = props
  const projectDefault = project.defaultWorkflowId ?? workflows[0]?.templateId ?? ''
  const [selected, setSelected] = useState<string[]>(() => {
    const ids = [...new Set([...(project.workflowIds ?? []), ...(projectDefault ? [projectDefault] : [])])]
    return ids.filter((id) => workflows.some((w) => w.templateId === id))
  })
  const [defaultPick, setDefaultPick] = useState(projectDefault)
  // L-4：main / 其它设备改了项目流程后，面板上的勾选与默认流程跟着项目数据刷新（不用切项目才更新）。
  useEffect(() => {
    const ids = [...new Set([...(project.workflowIds ?? []), ...(projectDefault ? [projectDefault] : [])])]
      .filter((id) => workflows.some((w) => w.templateId === id))
    setSelected(ids)
    setDefaultPick(projectDefault)
  }, [project.id, projectDefault, (project.workflowIds ?? []).join('|'), workflows.map((w) => w.templateId).join('|')])
  const [saving, setSaving] = useState(false)
  const inTransit = (id: string): number =>
    tickets.filter((t) => !t.archived && t.workflowId === id && t.status !== 'done' && t.status !== 'cancelled').length
  const ordered = [...workflows].sort((a, b) => {
    const rank = (w: WorkflowDef): number => (w.templateId === defaultPick ? 0 : selected.includes(w.templateId) ? 1 : 2)
    return rank(a) - rank(b)
  })

  const toggle = (id: string): void => {
    if (id === defaultPick) return
    // #161 铁律 a：取消登记不会破坏已有任务（在途票继续按自己的快照走），不再弹确认框；在途票数量已在行内展示。
    if (selected.includes(id)) {
      setSelected(selected.filter((x) => x !== id))
      return
    }
    setSelected([...selected, id])
  }

  const chooseDefault = (id: string): void => {
    setDefaultPick(id)
    if (!selected.includes(id)) setSelected([...selected, id])
  }

  const save = async (): Promise<void> => {
    const ids = [...new Set([...selected, defaultPick])].filter((id) => workflows.some((w) => w.templateId === id))
    setSaving(true)
    try {
      const r = await command({
        op: 'project.workflows',
        input: { projectId: project.id, workflowIds: ids, ...(defaultPick ? { defaultWorkflowId: defaultPick } : {}), actor: 'user' },
      })
      if (!r.ok) {
        onError(r.error?.message ?? '保存项目流程失败')
        return
      }
      onNotice('已保存项目流程')
      await onChanged()
    } catch (error) {
      onError((error as Error).message || '保存项目流程失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div data-testid="project-workflows" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 13 }}>项目流程</strong>
        <span style={{ fontSize: 11, opacity: 0.55 }}>建票只能选登记过的流程；取消登记不影响已在该流程上的票</span>
        <span style={{ flex: 1 }} />
        <button type="button" style={plainBtn} disabled={saving} onClick={() => void save()}>
          {saving ? '保存中…' : '保存'}
        </button>
      </div>
      {ordered.length === 0 && (
        <div style={{ fontSize: 12, opacity: 0.6 }}>这个工作区还没有可用模板。可以到流程页让 AI 帮我设计，或在「更多 → 导入 workflow 模板…」导入。</div>
      )}
      {ordered.map((w) => {
        const isDefault = w.templateId === defaultPick
        const registered = selected.includes(w.templateId)
        const waiting = registered ? 0 : inTransit(w.templateId)
        return (
          <div key={w.templateId} style={{ border: '1px solid var(--af-border-soft)', borderRadius: 8, padding: '6px 9px', background: 'var(--af-surface-2)', fontSize: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={registered || isDefault}
                  disabled={isDefault}
                  aria-label={`登记 ${w.name}`}
                  onChange={() => toggle(w.templateId)}
                />
                <span>{w.name}</span>
                {isDefault && <span style={{ fontSize: 11, opacity: 0.65 }}>（默认）</span>}
              </label>
              <span style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, opacity: 0.7 }}>{w.templateId}</span>
              <span style={{ fontSize: 11, opacity: 0.7 }}>{w.steps.length} 节点</span>
              {!isDefault && (
                <button type="button" style={plainBtn} onClick={() => chooseDefault(w.templateId)}>
                  设为默认
                </button>
              )}
            </div>
            {waiting > 0 && (
              <div style={{ fontSize: 11, opacity: 0.65, marginTop: 3 }}>{waiting} 张在途票在此流程上</div>
            )}
          </div>
        )
      })}
    </div>
  )
}
