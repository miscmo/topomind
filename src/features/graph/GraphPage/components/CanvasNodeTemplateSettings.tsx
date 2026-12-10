/**
 * 画布设置 ·「节点样式模板」：全局模板库唯一管理入口（P2）。
 *
 * 契约：节点外观只能由模板决定，节点自己只存 templateId 引用。这里的新建 /
 * 重命名 / 复制 / 删除 / 设为默认 / 恢复预设 / 编辑 9 项外观全部走
 * domain/style/nodeStyleTemplate 的纯函数，再经 useNodeTemplateLibrary 写
 * _config.json，编辑即时生效自动保存。删除被引用模板时二次确认并把当前画布
 * 引用节点回落到默认模板（其它房间的失效引用由解析层自动回落）。
 */
import { memo, useCallback, useEffect, useState } from 'react'
import { PaintRoller } from 'lucide-react'
import { useGraphContext } from '@/contexts/GraphContext'
import { useGraphStore, useGraphStoreApi } from '@/stores/graphStore'
import { useGraphUiStore } from '@/stores/graphUiStore'
import { useActiveCanvasReadOnly } from '@/stores/canvasReadOnlyStore'
import { NODE_STYLE_NUMBER_LIMITS, clampNumber } from '@/domain/style/styleConstraints'
import { deriveNodeDecorationScale } from '@/domain/style/nodeDecorationScale'
import { STYLE_CONFIG_DEFAULTS } from '@/domain/style/styleDefaults'
import type { DefaultNodeStyle } from '@/domain/style/styleTypes'
import {
  NODE_STYLE_TEMPLATE_PRESETS,
  createNodeStyleTemplate,
  deleteNodeStyleTemplate,
  renameNodeStyleTemplate,
  resolveNodeStyleTemplate,
  restoreNodeStyleTemplatePreset,
  setDefaultNodeStyleTemplate,
  updateNodeStyleTemplateStyle,
  type NodeStyleTemplate,
  type NodeStyleTemplateLibrary,
  type TemplateMutationResult,
} from '@/domain/style/nodeStyleTemplate'
import { TM_UI } from '@/shared/ui/controlStyles'
import { nextTemplateName, useNodeTemplateLibrary } from '../model/useNodeTemplateLibrary'

const ROW = 'flex items-center gap-2'
const ROW_LABEL = 'tm-label w-[56px] shrink-0'
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/

const NUMBER_FIELDS: Array<{
  key: 'headerFontSize' | 'bodyFontSize' | 'borderWidth' | 'borderRadius'
  label: string
}> = [
  { key: 'headerFontSize', label: '标题字号' },
  { key: 'bodyFontSize', label: '正文字号' },
  { key: 'borderWidth', label: '边框宽' },
  { key: 'borderRadius', label: '圆角' },
]

const COLOR_FIELDS: Array<{
  key: 'headerColor' | 'headerBackgroundColor' | 'borderColor'
  label: string
}> = [
  { key: 'headerColor', label: '文字色' },
  { key: 'headerBackgroundColor', label: '背景色' },
  { key: 'borderColor', label: '边框色' },
]

function toHex(value: string, fallback: string): string {
  return HEX_COLOR.test(value) ? value : fallback
}

/** 预览与 P0 的字号联动同源：改标题字号，徽章一起变大。 */
function TemplatePreview({ style }: { style: DefaultNodeStyle }) {
  const scale = deriveNodeDecorationScale(style.headerFontSize)
  return (
    <div
      data-tm-node-template-preview=""
      className="overflow-hidden rounded-md"
      style={{
        borderStyle: 'solid',
        borderColor: style.borderColor,
        borderWidth: style.borderWidth,
        borderRadius: style.borderRadius,
        background: 'var(--color-surface)',
      }}
    >
      <div
        className="flex items-center justify-between gap-2 px-2 py-1.5"
        style={{
          background: style.headerBackgroundColor,
          color: style.headerColor,
          fontSize: style.headerFontSize,
          fontWeight: style.headerFontWeight,
          fontStyle: style.headerFontStyle,
        }}
      >
        <span className="truncate">节点标题</span>
        <span
          className="inline-flex shrink-0 items-center justify-center rounded-full bg-[var(--color-accent-soft)] text-[var(--color-accent)]"
          style={{ width: scale.badgeSize, height: scale.badgeSize, fontSize: scale.badgeFontSize }}
        >3</span>
      </div>
      <div className="px-2 py-1.5 text-[var(--color-text-secondary)]" style={{ fontSize: style.bodyFontSize }}>
        正文示例文字
      </div>
    </div>
  )
}

export default memo(function CanvasNodeTemplateSettings() {
  const { library, commit, readLatest, error, setError } = useNodeTemplateLibrary()
  const graph = useGraphContext()
  const graphStoreApi = useGraphStoreApi()
  const readOnly = useActiveCanvasReadOnly()
  // 只订阅数量：节点拖动每帧改坐标，订阅整个 nodes 数组会让设置页跟着重渲染。
  const nodeCount = useGraphStore((state) => state.nodes.length)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [restoreId, setRestoreId] = useState(NODE_STYLE_TEMPLATE_PRESETS[0].id)
  const [status, setStatus] = useState('')

  const activeId = selectedId && library.templates.some((item) => item.id === selectedId)
    ? selectedId
    : library.defaultTemplateId
  const active = resolveNodeStyleTemplate(library, activeId)

  /**
   * 节点模板格式刷：激活期间 active.id 恒等于 nodeTemplatePainterId。
   * 因此任何会改「当前选中模板」的动作都必须先退出格式刷，改外观 / 改名则不退出
   * （id 不变，已刷过的节点实时跟随模板改动）。
   */
  const painterId = useGraphUiStore((s) => s.nodeTemplatePainterId)
  const painterActive = painterId !== null
  const exitPainter = useCallback(() => {
    useGraphUiStore.getState().setNodeTemplatePainterId(null)
  }, [])
  const togglePainter = useCallback(() => {
    const ui = useGraphUiStore.getState()
    if (ui.nodeTemplatePainterId !== null) {
      ui.setNodeTemplatePainterId(null)
      return
    }
    if (readOnly) return
    // 两个格式刷共用同一份光标：进入节点格式刷前清掉连线格式刷
    ui.setEdgeFormatPainterStyle(null)
    ui.setNodeTemplatePainterId(active.id)
  }, [active.id, readOnly])

  // 左栏折叠 / 切 tab / 切到别的页都会卸载本组件：格式刷不跨挂载存活。
  useEffect(() => () => {
    useGraphUiStore.getState().setNodeTemplatePainterId(null)
  }, [])

  /** 当前画布里引用该模板的节点数（含未写 templateId、回落默认模板的节点）。 */
  const impactCount = useCallback((templateId: string) => {
    const currentLibrary = readLatest()
    const fallbackId = currentLibrary.defaultTemplateId
    return graphStoreApi.getState().nodes.filter((node) => (
      (node.data.templateId ?? fallbackId) === templateId
    )).length
  }, [graphStoreApi, readLatest])

  const runMutation = useCallback((
    mutate: (current: NodeStyleTemplateLibrary) => TemplateMutationResult,
    message: (result: TemplateMutationResult & { ok: true }) => string,
  ): (TemplateMutationResult & { ok: true }) | null => {
    const result = mutate(readLatest())
    if (!result.ok) {
      setStatus(result.error)
      return null
    }
    commit(result.library)
    setError('')
    setStatus(message(result))
    return result
  }, [commit, readLatest, setError])

  const createFrom = useCallback((source: NodeStyleTemplate | undefined, label: string) => {
    const current = readLatest()
    const id = `tpl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
    const result = runMutation(
      (lib) => createNodeStyleTemplate(lib, {
        id,
        name: nextTemplateName(current, label),
        style: source?.style,
      }),
      () => `已新建模板「${nextTemplateName(current, label)}」`,
    )
    if (result) {
      exitPainter()
      setSelectedId(result.templateId)
    }
    return result
  }, [exitPainter, readLatest, runMutation])

  const handleRename = useCallback((raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed || trimmed === active.name) return
    runMutation(
      (lib) => renameNodeStyleTemplate(lib, active.id, trimmed),
      () => `已重命名为「${trimmed}」`,
    )
  }, [active.id, active.name, runMutation])

  const handleDeleteConfirm = useCallback(() => {
    const targetId = confirmDeleteId
    setConfirmDeleteId(null)
    if (!targetId) return
    const current = readLatest()
    const fallbackId = current.defaultTemplateId
    const affectedIds = graphStoreApi.getState().nodes
      .filter((node) => (node.data.templateId ?? fallbackId) === targetId)
      .map((node) => node.id)
    const result = runMutation(
      (lib) => deleteNodeStyleTemplate(lib, targetId),
      () => `已删除模板，${affectedIds.length} 个节点回落到默认模板`,
    )
    if (!result) return
    if (selectedId === targetId) setSelectedId(null)
    // 删掉的模板不能再被格式刷引用，否则节点会存下悬空 templateId
    if (useGraphUiStore.getState().nodeTemplatePainterId === targetId) exitPainter()
    if (affectedIds.length > 0) {
      void graph.applyNodeTemplate(affectedIds, { templateId: fallbackId })
    }
  }, [confirmDeleteId, exitPainter, graph, graphStoreApi, readLatest, runMutation, selectedId])

  const updateField = useCallback((patch: Partial<DefaultNodeStyle>) => {
    runMutation(
      (lib) => updateNodeStyleTemplateStyle(lib, active.id, patch),
      (result) => `已保存，将影响当前画布 ${impactCount(result.templateId)} 个节点（模板全局共享）`,
    )
  }, [active.id, impactCount, runMutation])

  const activeImpact = impactCount(active.id)

  return (
    <div data-tm-node-template-settings="" className="flex flex-col gap-2.5">
      {/* 模板列表 */}
      <div data-tm-node-template-list="" className="flex max-h-[168px] flex-col gap-1 overflow-y-auto">
        {library.templates.map((template) => (
          <button
            key={template.id}
            type="button"
            data-tm-node-template-item=""
            data-tm-node-template-id={template.id}
            data-tm-node-template-active={template.id === active.id ? 'true' : 'false'}
            aria-pressed={template.id === active.id}
            onClick={() => { exitPainter(); setSelectedId(template.id); setConfirmDeleteId(null) }}
            className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left ${template.id === active.id ? 'tm-btn tm-btn--active' : 'tm-btn'}`}
          >
            <span className="min-w-0 flex-1 truncate">{template.name}</span>
            {template.builtinId && <span className="tm-hint shrink-0">预设</span>}
            {template.id === library.defaultTemplateId && <span className="tm-hint shrink-0">默认</span>}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-1">
        <div className="flex shrink-0 gap-1">
          <button
            type="button"
            data-tm-node-template-create=""
            onClick={() => { void createFrom(active, '新模板') }}
            className="tm-btn whitespace-nowrap"
          >新建</button>
          <button
            type="button"
            data-tm-node-template-duplicate=""
            onClick={() => { void createFrom(active, `${active.name} 副本`) }}
            className="tm-btn whitespace-nowrap"
          >复制</button>
          <button
            type="button"
            data-tm-node-template-set-default=""
            disabled={active.id === library.defaultTemplateId}
            onClick={() => runMutation(
              (lib) => setDefaultNodeStyleTemplate(lib, active.id),
              () => `已将「${active.name}」设为默认模板，新建节点继承它`,
            )}
            className="tm-btn whitespace-nowrap"
          >设为默认</button>
        </div>
        <div className="flex shrink-0 gap-1 ml-auto">
          <button
            type="button"
            data-tm-node-template-painter=""
            aria-pressed={painterActive}
            disabled={readOnly}
            title={painterActive ? '取消格式刷 (Esc)' : '格式刷'}
            onClick={togglePainter}
            className={painterActive ? 'tm-btn tm-btn--active whitespace-nowrap' : 'tm-btn whitespace-nowrap'}
          >
            <PaintRoller className={TM_UI.icon} aria-hidden="true" />
            格式刷
          </button>
          {confirmDeleteId === active.id ? (
            <>
              <button type="button" data-tm-node-template-delete-confirm="" onClick={handleDeleteConfirm} className="tm-btn tm-btn--primary whitespace-nowrap">确认删除</button>
              <button type="button" data-tm-node-template-delete-cancel="" onClick={() => setConfirmDeleteId(null)} className="tm-btn whitespace-nowrap">取消</button>
            </>
          ) : (
            <button
              type="button"
              data-tm-node-template-delete=""
              disabled={active.id === library.defaultTemplateId}
              onClick={() => setConfirmDeleteId(active.id)}
              className="tm-btn whitespace-nowrap"
            >删除</button>
          )}
        </div>
      </div>

      {confirmDeleteId === active.id && (
        <div data-tm-node-template-delete-warning="" className="tm-hint">
          删除「{active.name}」将影响当前画布 {activeImpact} 个节点，这些节点会回落到默认模板；其它房间的引用也会自动回落。
        </div>
      )}

      {/* 编辑当前模板 */}
      <div data-tm-node-template-editor="" data-tm-node-template-editing={active.id} className="flex flex-col gap-2">
        <div className={ROW}>
          <span className={ROW_LABEL}>名称</span>
          <input
            key={`${active.id}:${active.name}`}
            type="text"
            aria-label="模板名称"
            data-tm-node-template-name=""
            defaultValue={active.name}
            onBlur={(event) => handleRename(event.currentTarget.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }}
            className="min-w-0 flex-1 tm-input"
          />
        </div>

        <TemplatePreview style={active.style} />

        <div className="grid grid-cols-2 gap-x-2 gap-y-1.5">
          {NUMBER_FIELDS.map((field) => (
            <label key={field.key} className="flex min-w-0 items-center gap-1.5">
              <span className="tm-hint w-[52px] shrink-0">{field.label}</span>
              <input
                type="number"
                aria-label={field.label}
                data-tm-node-template-field={field.key}
                min={NODE_STYLE_NUMBER_LIMITS[field.key].min}
                max={NODE_STYLE_NUMBER_LIMITS[field.key].max}
                step={1}
                value={active.style[field.key]}
                onChange={(event) => {
                  const raw = event.target.value
                  if (raw.trim() === '') return
                  const parsed = Number(raw)
                  if (!Number.isFinite(parsed)) return
                  updateField({ [field.key]: clampNumber(parsed, NODE_STYLE_NUMBER_LIMITS[field.key].min, NODE_STYLE_NUMBER_LIMITS[field.key].max) })
                }}
                className="min-w-0 flex-1 tm-input"
              />
            </label>
          ))}
          {COLOR_FIELDS.map((field) => (
            <label key={field.key} className="flex min-w-0 items-center gap-1.5">
              <span className="tm-hint w-[52px] shrink-0">{field.label}</span>
              <input
                type="color"
                aria-label={field.label}
                data-tm-node-template-field={field.key}
                value={toHex(active.style[field.key], STYLE_CONFIG_DEFAULTS.defaultNodeStyle.borderColor)}
                onChange={(event) => updateField({ [field.key]: event.target.value })}
                className={TM_UI.colorInput + ' min-w-0 flex-1'}
              />
            </label>
          ))}
          <div className="col-span-full flex items-center gap-1.5">
            <span className="tm-hint w-[52px] shrink-0">字形</span>
            <button
              type="button"
              data-tm-node-template-bold=""
              aria-pressed={active.style.headerFontWeight === 'bold'}
              onClick={() => updateField({ headerFontWeight: active.style.headerFontWeight === 'bold' ? 'normal' : 'bold' })}
              className={active.style.headerFontWeight === 'bold' ? 'tm-btn tm-btn--active' : 'tm-btn'}
            >B</button>
            <button
              type="button"
              data-tm-node-template-italic=""
              aria-pressed={active.style.headerFontStyle === 'italic'}
              onClick={() => updateField({ headerFontStyle: active.style.headerFontStyle === 'italic' ? 'normal' : 'italic' })}
              className={active.style.headerFontStyle === 'italic' ? 'tm-btn tm-btn--active' : 'tm-btn'}
            >I</button>
          </div>
        </div>

        <div data-tm-node-template-impact={activeImpact} data-tm-node-template-node-count={nodeCount} className="tm-hint">
          {activeImpact} 个节点引用「{active.name}」
        </div>
      </div>

      {/* 恢复预设 */}
      <div className="flex items-center gap-1.5">
        <select
          aria-label="选择要恢复的预设"
          data-tm-node-template-restore-select=""
          value={restoreId}
          onChange={(event) => setRestoreId(event.target.value)}
          className="min-w-0 flex-1 tm-select"
        >
          {NODE_STYLE_TEMPLATE_PRESETS.map((preset) => (
            <option key={preset.id} value={preset.id}>{preset.name}</option>
          ))}
        </select>
        <button
          type="button"
          data-tm-node-template-restore=""
          onClick={() => runMutation(
            (lib) => restoreNodeStyleTemplatePreset(lib, restoreId),
            (result) => {
              exitPainter()
              setSelectedId(result.templateId)
              return '已恢复该预设'
            },
          )}
          className="tm-btn shrink-0"
        >恢复预设</button>
      </div>

      {(error || status) && (
        <div data-tm-node-template-status="" data-tm-node-template-error={error || ''} className="tm-hint">
          {error ? `保存失败：${error}` : status}
        </div>
      )}
      {readOnly && <div className="tm-hint">画布只读中 · 模板仍可编辑，但应用到节点需回到 100%</div>}
    </div>
  )
})
