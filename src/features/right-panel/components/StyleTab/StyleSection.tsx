/**
 * 「连线样式与关系」分区（P4）。
 *
 * 节点卡片 Tab 已随模板化改造整体下线：节点外观统一由左栏「节点样式模板」管理，
 * 选中的节点级排版由「选中节点」分区管理，这里只剩连线样式与连线关系两个 Tab。
 */
import { memo } from 'react'
import { EdgeStylePanel } from './EdgeStylePanel'
import { EdgeRelationPanel } from './EdgeRelationPanel'
import { useStyleSettingsModel } from '../../model/useStyleSettingsModel'
import { useActiveCanvasReadOnly } from '../../../../stores/canvasReadOnlyStore'
import { SegmentedControl } from '../../../../shared/ui/SegmentedControl'

export default memo(function StyleSection({ active = true, showReadOnlyHint = true }: { active?: boolean; showReadOnlyHint?: boolean }) {
  const { state, actions } = useStyleSettingsModel(active)
  // 样式面板写的是画布上的连线数据，同样过 useGraph 只读闸门；
  // 这里给一条明确提示，避免用户以为「点了没反应」是应用坏了。
  const canvasReadOnly = useActiveCanvasReadOnly()

  const {
    activeTab,
    expandedBlocks,
    saveError,
    selectedEdge,
    selectedEdgeSourceLabel,
    selectedEdgeTargetLabel,
    defaultEdgeStyle,
    currentEdgeStyle,
  } = state

  const {
    setActiveTab,
    toggleBlock,
    updateDefaultStyle,
    applyToSelectedEdge,
    applyEdgePreset,
  } = actions

  return (
    <div className="flex flex-col h-full bg-[var(--color-bg)]">
      <div className="px-4 py-3 bg-[var(--color-surface)] border-b border-[var(--color-border)] shrink-0">
        <SegmentedControl
          ariaLabel="样式面板分区"
          options={[
            { label: '连线样式', value: 'edges' },
            { label: '连线关系', value: 'relations' },
          ]}
          value={activeTab}
          onChange={setActiveTab}
        />
        {canvasReadOnly && showReadOnlyHint && (
          <div
            data-tm-style-panel-readonly=""
            className="mt-2 rounded-md bg-[var(--color-accent-soft)] px-2 py-1 text-[length:var(--font-size-sm)] text-[color:var(--color-accent)]"
          >
            画布只读中 · 恢复到 100% 后可修改连线样式
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-4 min-h-0">
        {saveError && (
          <div className="max-w-[380px] mx-auto w-full mb-3 rounded-lg border border-[var(--color-danger-soft)] bg-[var(--color-danger-soft)] px-3 py-2 text-[length:var(--font-size-base)] leading-[1.45] text-[color:var(--color-danger)]">
            保存样式设置失败：{saveError}
          </div>
        )}
        {activeTab === 'edges' && (
          <EdgeStylePanel
            currentEdgeStyle={currentEdgeStyle}
            defaultEdgeStyle={defaultEdgeStyle}
            selectedEdge={selectedEdge ?? null}
            sourceLabel={selectedEdgeSourceLabel}
            targetLabel={selectedEdgeTargetLabel}
            expandedBlocks={expandedBlocks}
            onToggleBlock={toggleBlock}
            onApplyEdgePreset={applyEdgePreset}
            onUpdateDefaultStyle={updateDefaultStyle}
            onApplyToSelectedEdge={applyToSelectedEdge}
          />
        )}

        {activeTab === 'relations' && (
          <EdgeRelationPanel />
        )}
      </div>
    </div>
  )
})
