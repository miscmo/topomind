/**
 * 画布设置 ·「选中节点」：模板引用 + 不属于模板的节点级配置（P2）。
 *
 * 节点外观**只能**通过切换模板改变，这里不出现任何颜色 / 字号 / 边框 / 圆角控件。
 * 可单独配置的只有：尺寸（列 / 行格数，走 onNodesChange dimensions 链路守住
 * 格子契约）、标题栏横向 / 竖向、显示 / 隐藏标题。多选时批量应用。
 */
import { memo, useMemo, useRef, useState } from 'react'
import type { NodeDimensionChange } from '@xyflow/react'
import { useGraphContext } from '@/contexts/GraphContext'
import { useGraphStore, useGraphStoreApi } from '@/stores/graphStore'
import { useActiveCanvasReadOnly } from '@/stores/canvasReadOnlyStore'
import { useActiveRoomGrid } from '@/hooks/useActiveRoomGrid'
import {
  dimensionsToGridCells,
  gridCellsToDimensions,
} from '@/domain/graph/canvasGrid'
import { clampNumber } from '@/domain/style/styleConstraints'
import {
  createNodeStyleTemplate,
  resolveNodeStyleTemplate,
} from '@/domain/style/nodeStyleTemplate'
import { nextTemplateName, useNodeTemplateLibrary } from '../model/useNodeTemplateLibrary'

const ROW = 'flex items-center gap-2'
const ROW_LABEL = 'tm-label w-[62px] shrink-0'
const CELLS_MIN = 1
const CELLS_MAX = 32

/** 空输入代表「这一维不改」，不能把 Number('') = 0 夹成 1 格。 */
function parseCells(raw: string, fallback: number): number {
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? clampNumber(Math.round(parsed), CELLS_MIN, CELLS_MAX) : fallback
}

export default memo(function CanvasSelectedNodeSettings() {
  const { library, commit, readLatest, error, setError } = useNodeTemplateLibrary()
  const graph = useGraphContext()
  const graphStoreApi = useGraphStoreApi()
  const selectedNodeIds = useGraphStore((state) => state.selectedNodeIds)
  const grid = useActiveRoomGrid()
  const readOnly = useActiveCanvasReadOnly()
  const [status, setStatus] = useState('')
  const columnsRef = useRef<HTMLInputElement>(null)
  const rowsRef = useRef<HTMLInputElement>(null)

  // 只在选中集合变化时重算：拖动节点每帧改坐标，订阅整个 nodes 会让设置页跟着重渲染。
  const selectedNodes = useMemo(() => {
    const ids = new Set(selectedNodeIds)
    return graphStoreApi.getState().nodes.filter((node) => ids.has(node.id))
  }, [selectedNodeIds, graphStoreApi])

  const selectionKey = selectedNodeIds.join(',')
  const templateIds = new Set(selectedNodes.map((node) => node.data.templateId ?? library.defaultTemplateId))
  const currentTemplateId = templateIds.size === 1 ? [...templateIds][0] : ''
  const titleLayouts = new Set(selectedNodes.map((node) => node.data.nodeStyle?.titleLayout ?? 'horizontal'))
  const titleVisibilities = new Set(selectedNodes.map((node) => node.data.nodeStyle?.showNodeTitle ?? false))
  const cellValues = selectedNodes.map((node) => dimensionsToGridCells({
    width: node.width ?? node.initialWidth ?? node.measured?.width ?? 0,
    height: node.height ?? node.initialHeight ?? node.measured?.height ?? 0,
  }, grid))
  const columnSet = new Set(cellValues.map((cell) => cell.columns))
  const rowSet = new Set(cellValues.map((cell) => cell.rows))
  const columnsValue = columnSet.size === 1 ? [...columnSet][0] : ''
  const rowsValue = rowSet.size === 1 ? [...rowSet][0] : ''

  const applyTemplate = (templateId: string) => {
    if (selectedNodeIds.length === 0) return
    void graph.applyNodeTemplate(selectedNodeIds, { templateId })
    setStatus(`已把 ${selectedNodeIds.length} 个节点切换到「${resolveNodeStyleTemplate(library, templateId).name}」`)
  }

  const duplicateAndApply = () => {
    if (selectedNodeIds.length === 0) return
    const current = readLatest()
    const source = resolveNodeStyleTemplate(current, currentTemplateId || current.defaultTemplateId)
    const id = `tpl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
    const name = nextTemplateName(current, `${source.name} 副本`)
    const result = createNodeStyleTemplate(current, { id, name, style: source.style })
    if (!result.ok) {
      setStatus(result.error)
      return
    }
    commit(result.library)
    setError('')
    void graph.applyNodeTemplate(selectedNodeIds, { templateId: result.templateId })
    setStatus(`已创建「${name}」并只应用到 ${selectedNodeIds.length} 个节点；以后改它只影响引用它的节点`)
  }

  const applySize = () => {
    if (selectedNodes.length === 0) return
    const changes = selectedNodes.map((node, index) => {
      const current = cellValues[index]
      const columns = parseCells(columnsRef.current?.value ?? '', current.columns)
      const rows = parseCells(rowsRef.current?.value ?? '', current.rows)
      const { width, height } = gridCellsToDimensions({ columns, rows }, grid)
      return {
        id: node.id,
        type: 'dimensions',
        dimensions: { width, height },
        updateStyle: true,
        resizing: false,
      } as NodeDimensionChange
    })
    graph.onNodesChange(changes)
    setStatus(`已按格数调整 ${selectedNodes.length} 个节点尺寸`)
  }

  const applyLayout = (patch: { showNodeTitle?: boolean; titleLayout?: 'horizontal' | 'vertical' }) => {
    if (selectedNodeIds.length === 0) return
    void graph.applyNodeTemplate(selectedNodeIds, patch)
    setStatus(`已更新 ${selectedNodeIds.length} 个节点的排版`)
  }

  return (
    <div
      data-tm-selected-node-settings=""
      data-tm-selected-node-count={selectedNodeIds.length}
      className="flex flex-col gap-2.5"
    >
      <p className="tm-hint leading-relaxed">
        节点外观统一由模板管理，这里只切换模板，以及设置每个节点各自的尺寸与排版。
      </p>

      {selectedNodeIds.length === 0 ? (
        <div data-tm-selected-node-empty="" className="tm-hint">
          未选中节点 · 在画布上点选一个或多个节点后即可配置
        </div>
      ) : (
        <>
          <div className={ROW}>
            <span className={ROW_LABEL}>模板</span>
            <select
              aria-label="选中节点模板"
              data-tm-selected-node-template=""
              value={currentTemplateId || library.defaultTemplateId}
              onChange={(event) => applyTemplate(event.target.value)}
              disabled={readOnly}
              className="min-w-0 flex-1 tm-select"
            >
              {currentTemplateId === '' && (
                <option value={library.defaultTemplateId}>（多个模板）</option>
              )}
              {library.templates.map((template) => (
                <option key={template.id} value={template.id}>{template.name}</option>
              ))}
            </select>
          </div>

          <button
            type="button"
            data-tm-selected-node-duplicate-apply=""
            disabled={readOnly}
            onClick={duplicateAndApply}
            className="tm-btn"
          >
            以当前模板为副本新建，只应用到选中节点
          </button>

          <div className="flex flex-col gap-1.5">
            <span className="tm-label">尺寸（格数）</span>
            <div className={ROW}>
              <span className={ROW_LABEL}>列数 / 行数</span>
              <input
                key={`cols:${selectionKey}`}
                ref={columnsRef}
                type="number"
                aria-label="列数"
                data-tm-selected-node-columns=""
                min={CELLS_MIN}
                max={CELLS_MAX}
                step={1}
                defaultValue={columnsValue === '' ? '' : columnsValue}
                placeholder="多值"
                className="min-w-0 flex-1 tm-input"
              />
              <input
                key={`rows:${selectionKey}`}
                ref={rowsRef}
                type="number"
                aria-label="行数"
                data-tm-selected-node-rows=""
                min={CELLS_MIN}
                max={CELLS_MAX}
                step={1}
                defaultValue={rowsValue === '' ? '' : rowsValue}
                placeholder="多值"
                className="min-w-0 flex-1 tm-input"
              />
            </div>
            <button
              type="button"
              data-tm-selected-node-size-apply=""
              disabled={readOnly}
              onClick={applySize}
              className="tm-btn"
            >应用尺寸</button>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="tm-label">标题栏排布</span>
            <div className="flex gap-1">
              <button
                type="button"
                data-tm-selected-node-layout-horizontal=""
                aria-pressed={titleLayouts.size === 1 && [...titleLayouts][0] === 'horizontal'}
                disabled={readOnly}
                onClick={() => applyLayout({ titleLayout: 'horizontal' })}
                className={titleLayouts.size === 1 && [...titleLayouts][0] === 'horizontal' ? 'tm-btn tm-btn--active' : 'tm-btn'}
              >横向</button>
              <button
                type="button"
                data-tm-selected-node-layout-vertical=""
                aria-pressed={titleLayouts.size === 1 && [...titleLayouts][0] === 'vertical'}
                disabled={readOnly}
                onClick={() => applyLayout({ titleLayout: 'vertical' })}
                className={titleLayouts.size === 1 && [...titleLayouts][0] === 'vertical' ? 'tm-btn tm-btn--active' : 'tm-btn'}
              >竖向</button>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="tm-label">显示标题</span>
            <div className="flex gap-1">
              <button
                type="button"
                data-tm-selected-node-show-title-on=""
                aria-pressed={titleVisibilities.size === 1 && [...titleVisibilities][0] === true}
                disabled={readOnly}
                onClick={() => applyLayout({ showNodeTitle: true })}
                className={titleVisibilities.size === 1 && [...titleVisibilities][0] === true ? 'tm-btn tm-btn--active' : 'tm-btn'}
              >显示</button>
              <button
                type="button"
                data-tm-selected-node-show-title-off=""
                aria-pressed={titleVisibilities.size === 1 && [...titleVisibilities][0] === false}
                disabled={readOnly}
                onClick={() => applyLayout({ showNodeTitle: false })}
                className={titleVisibilities.size === 1 && [...titleVisibilities][0] === false ? 'tm-btn tm-btn--active' : 'tm-btn'}
              >隐藏</button>
            </div>
          </div>
        </>
      )}

      {(error || status) && (
        <div data-tm-selected-node-status="" data-tm-selected-node-error={error || ''} className="tm-hint">
          {error ? `保存失败：${error}` : status}
        </div>
      )}
      {readOnly && <div className="tm-hint">画布只读中 · 回到 100% 后可应用到节点</div>}
    </div>
  )
})
