// 角色注册表面板：按项目类型浏览角色；所有角色（含内置与自定义）均可配置专属大模型；自定义角色可新建 / 编辑 / 删除。
import { useEffect, useState } from 'react'
import type { ProjectTypeDef, RoleDef, RoleModelConfig } from '../src/roles/registry'
import type { ModelCatalogView } from '../src/host/agent-session'
import { command } from './api'

type Draft = { role: string; label: string; aliases: string; systemPrompt: string; permissions: string; modelKey: string; effort: string }
const empty: Draft = { role: '', label: '', aliases: '', systemPrompt: '', permissions: '', modelKey: '', effort: '' }
const modelKeyOf = (m?: RoleModelConfig) => (m ? `${m.provider}::${m.model}` : '')
const parseModelKey = (key: string, effort?: string): RoleModelConfig | null => {
  const idx = key.indexOf('::')
  if (idx <= 0) return null
  const provider = key.slice(0, idx)
  const model = key.slice(idx + 2)
  if (!provider || !model) return null
  return { provider, model, ...(effort ? { effort } : {}) }
}
const toDraft = (r: RoleDef): Draft => ({
  role: r.role,
  label: r.label,
  aliases: r.aliases.join(', '),
  systemPrompt: r.systemPrompt,
  permissions: r.permissions.join(', '),
  modelKey: modelKeyOf(r.model),
  effort: r.model?.effort ?? '',
})

function findModelEntry(catalog: ModelCatalogView, key: string) {
  const idx = key.indexOf('::')
  if (idx <= 0) return undefined
  const provider = key.slice(0, idx)
  const model = key.slice(idx + 2)
  return catalog.providers.find((p) => p.id === provider)?.models.find((m) => m.id === model)
}

export function RolesPanel({
  roles,
  projectTypes,
  onChanged,
  onError,
}: {
  roles: RoleDef[]
  projectTypes: ProjectTypeDef[]
  onChanged: () => Promise<void>
  onError: (msg: string) => void
}) {
  const types = [...projectTypes.map((p) => ({ id: p.id, name: p.name })), { id: 'system', name: '系统' }, { id: 'custom', name: '未分类' }]
  const [typeId, setTypeId] = useState(types[0]?.id ?? '')
  const [editing, setEditing] = useState<{ original: string } | null>(null)
  const [draft, setDraft] = useState<Draft>(empty)
  const [catalog, setCatalog] = useState<ModelCatalogView>({ providers: [] })
  const [savingModel, setSavingModel] = useState<string>('')
  const [savingExecution, setSavingExecution] = useState<string>('')

  useEffect(() => {
    void command<ModelCatalogView>({ op: 'platform.modelCatalog', input: {} }).then((r) => {
      if (r.ok && r.result) setCatalog(r.result)
    })
  }, [])

  const shown = roles.filter((r) => r.projectTypeId === typeId)
  const input: React.CSSProperties = { width: '100%', fontSize: 13, padding: '6px 10px', borderRadius: 8, boxSizing: 'border-box' }
  const btn: React.CSSProperties = { padding: '5px 10px', fontSize: 13, borderRadius: 8, cursor: 'pointer' }

  const startNew = () => {
    setDraft({ ...empty, role: '', label: '', systemPrompt: '' })
    setEditing({ original: '' })
  }
  const startEdit = (r: RoleDef) => {
    setDraft(toDraft(r))
    setEditing({ original: r.role })
  }
  const updateRoleModel = async (roleId: string, modelKey: string, effort: string) => {
    setSavingModel(roleId)
    try {
      const parsed = parseModelKey(modelKey, effort)
      const res = await command({ op: 'roles.setModel', input: { id: roleId, model: parsed } })
      if (!res.ok) return onError(res.error?.message ?? '保存角色模型失败')
      await onChanged()
    } finally {
      setSavingModel('')
    }
  }
  const updateRoleExecution = async (roleId: string, newChildDefault: boolean) => {
    setSavingExecution(roleId)
    try {
      const res = await command({ op: 'roles.setExecution', input: { id: roleId, newChildDefault } })
      if (!res.ok) return onError(res.error?.message ?? '保存角色执行策略失败')
      await onChanged()
    } finally {
      setSavingExecution('')
    }
  }
  const save = async () => {
    const aliases = draft.aliases.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
    const permissions = draft.permissions.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
    const model = parseModelKey(draft.modelKey, draft.effort)
    const r = editing?.original
      ? await command({ op: 'roles.update', input: { id: editing.original, patch: { label: draft.label, aliases, systemPrompt: draft.systemPrompt, permissions, model } } })
      : await command({
          op: 'roles.create',
          input: { role: draft.role || undefined, label: draft.label, projectTypeId: typeId === 'system' ? 'custom' : typeId, aliases, systemPrompt: draft.systemPrompt, permissions, model },
        })
    if (!r.ok) return onError(r.error?.message ?? '保存失败')
    setEditing(null)
    await onChanged()
  }
  const remove = async (r: RoleDef) => {
    if (!window.confirm(`删除角色「${r.label}」？使用该角色的节点不会自动改。`)) return
    const res = await command({ op: 'roles.delete', input: { id: r.role } })
    if (!res.ok) return onError(res.error?.message ?? '删除失败')
    await onChanged()
  }

  const renderModelSelect = (valueKey: string, effort: string, onChange: (nextKey: string, nextEffort: string) => void, disabled = false) => {
    const entry = findModelEntry(catalog, valueKey)
    const knownKey = !!entry
    const defaultLabel = catalog.defaultModel ? `跟随默认（${catalog.defaultModel.model}）` : '跟随 DSH 默认模型'
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <select
          aria-label="角色模型"
          disabled={disabled}
          value={valueKey}
          onChange={(e) => {
            const nextKey = e.target.value
            const nextEntry = findModelEntry(catalog, nextKey)
            const keepEffort = nextEntry?.efforts.some((x) => x.id === effort) ? effort : ''
            onChange(nextKey, keepEffort)
          }}
          style={{ fontSize: 13, padding: '4px 8px', borderRadius: 8, maxWidth: 260 }}
        >
          <option value="">{defaultLabel}</option>
          {valueKey && !knownKey && <option value={valueKey}>{valueKey.replace('::', ' / ')}（当前配置）</option>}
          {catalog.providers.map((p) => (
            <optgroup key={p.id} label={p.name}>
              {p.models.map((m) => (
                <option key={`${p.id}::${m.id}`} value={`${p.id}::${m.id}`}>
                  {m.name}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        {entry && entry.efforts.length > 0 && (
          <select
            aria-label="思考档位"
            disabled={disabled}
            value={effort}
            onChange={(e) => onChange(valueKey, e.target.value)}
            style={{ fontSize: 13, padding: '4px 8px', borderRadius: 8 }}
          >
            <option value="">档位：默认{entry.defaultEffort ? `（${entry.defaultEffort}）` : ''}</option>
            {entry.efforts.map((ef) => (
              <option key={ef.id} value={ef.id}>
                {ef.name}
              </option>
            ))}
          </select>
        )}
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', gap: 12, height: '100%', minHeight: 0, fontSize: 13 }}>
      <div style={{ width: 170, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        {types.map((t) => {
          const n = roles.filter((r) => r.projectTypeId === t.id).length
          return (
            <button
              key={t.id}
              onClick={() => setTypeId(t.id)}
              style={{ ...btn, textAlign: 'left', background: typeId === t.id ? 'var(--af-accent-soft)' : 'transparent', color: typeId === t.id ? 'var(--af-accent)' : 'inherit', border: 'none' }}
            >
              {t.name} <span style={{ opacity: 0.5 }}>{n}</span>
            </button>
          )
        })}
      </div>
      <div style={{ flex: 1, minWidth: 0, overflow: 'auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
          <strong style={{ fontSize: 14 }}>{types.find((t) => t.id === typeId)?.name} · 角色</strong>
          {typeId !== 'system' && (
            <button style={btn} onClick={startNew}>
              + 新建角色
            </button>
          )}
        </div>
        {shown.map((r) => (
          <div key={r.role} style={{ border: '1px solid var(--af-border-soft)', background: 'var(--af-surface-2)', borderRadius: 10, padding: '10px 12px', marginBottom: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div>
                <strong style={{ fontSize: 14 }}>{r.label}</strong> <span style={{ opacity: 0.55 }}>{r.role}</span>
                {r.isSystem ? <span style={{ marginLeft: 6, fontSize: 11, opacity: 0.6 }}>内置（可覆盖）</span> : <span style={{ marginLeft: 6, fontSize: 11, color: 'var(--af-accent)' }}>自定义</span>}
              </div>
              <span style={{ display: 'flex', gap: 4 }}>
                <button style={btn} onClick={() => startEdit(r)}>
                  编辑
                </button>
                {!r.isSystem && (
                  <button style={{ ...btn, background: 'transparent', color: 'var(--af-danger)' }} onClick={() => void remove(r)}>
                    删除
                  </button>
                )}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, opacity: 0.7 }}>大模型</span>
              {renderModelSelect(modelKeyOf(r.model), r.model?.effort ?? '', (k, ef) => void updateRoleModel(r.role, k, ef), savingModel === r.role)}
              {savingModel === r.role && <span style={{ fontSize: 12, opacity: 0.6 }}>保存中…</span>}
            </div>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginTop: 6, fontSize: 12, opacity: 0.8, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={r.newChildDefault ?? false}
                disabled={savingExecution === r.role}
                onChange={(e) => void updateRoleExecution(r.role, e.target.checked)}
              />
              再次派发时默认新开子代理
              {savingExecution === r.role && <span style={{ opacity: 0.6 }}>保存中…</span>}
            </label>
            {r.description && <div style={{ opacity: 0.75, marginTop: 6 }}>{r.description}</div>}
            <div style={{ opacity: 0.6, fontSize: 12, marginTop: 4 }}>别名：{r.aliases.join(', ') || '-'} · 权限：{r.permissions.join(', ') || '-'}</div>
            <pre style={{ whiteSpace: 'pre-wrap', fontSize: 11, opacity: 0.55, margin: '6px 0 0', maxHeight: 60, overflow: 'hidden' }}>{r.systemPrompt}</pre>
          </div>
        ))}
      </div>
      {editing && (
        <aside style={{ width: 310, flexShrink: 0, borderLeft: '1px solid var(--af-border-soft)', paddingLeft: 12, overflow: 'auto' }}>
          <strong style={{ fontSize: 14 }}>{editing.original ? '编辑角色' : '新建角色'}</strong>
          {editing.original && roles.find((r) => r.role === editing.original)?.isSystem && (
            <div style={{ fontSize: 11, opacity: 0.65, margin: '6px 0 0' }}>
              内置角色会保存为覆盖层，不会修改包内文件；升级后仍然生效。
            </div>
          )}
          <div style={{ fontSize: 12, opacity: 0.7, margin: '8px 0 4px' }}>显示名</div>
          <input style={input} value={draft.label} onChange={(e) => setDraft({ ...draft, label: e.target.value })} />
          {!editing.original && (
            <>
              <div style={{ fontSize: 12, opacity: 0.7, margin: '8px 0 4px' }}>id（留空按显示名生成）</div>
              <input style={input} value={draft.role} placeholder="如 security_reviewer" onChange={(e) => setDraft({ ...draft, role: e.target.value })} />
            </>
          )}
          <div style={{ fontSize: 12, opacity: 0.7, margin: '8px 0 4px' }}>专属大模型</div>
          {renderModelSelect(draft.modelKey, draft.effort, (k, ef) => setDraft({ ...draft, modelKey: k, effort: ef }))}
          <div style={{ fontSize: 12, opacity: 0.7, margin: '8px 0 4px' }}>别名（逗号分隔）</div>
          <input style={input} value={draft.aliases} onChange={(e) => setDraft({ ...draft, aliases: e.target.value })} />
          <div style={{ fontSize: 12, opacity: 0.7, margin: '8px 0 4px' }}>System Prompt（作为数据注入 TaskEnvelope.context.rolePrompt）</div>
          <textarea style={{ ...input, height: 180 }} value={draft.systemPrompt} onChange={(e) => setDraft({ ...draft, systemPrompt: e.target.value })} />
          <div style={{ fontSize: 12, opacity: 0.7, margin: '8px 0 4px' }}>权限（逗号分隔）</div>
          <input style={input} value={draft.permissions} onChange={(e) => setDraft({ ...draft, permissions: e.target.value })} />
          <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
            <button style={btn} disabled={!draft.label.trim()} onClick={() => void save()}>
              保存
            </button>
            <button style={btn} onClick={() => setEditing(null)}>
              取消
            </button>
          </div>
        </aside>
      )}
    </div>
  )
}
