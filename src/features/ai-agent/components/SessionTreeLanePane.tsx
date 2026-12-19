/**
 * 会话树「分支图（lane）」视图左栏：顶部统计 / 显示模式 / 预览提示，下面是一层 SVG
 * 轨道加绝对定位卡片。
 *
 * 纯展示：坐标全部来自 computeLaneLayout()，这里不含任何布局算法；checkout 只调
 * onCheckout 改本地预览 head，不触发 IPC、不写盘、不改真实会话。
 */
import { GitFork } from 'lucide-react'
import { TM_UI } from '@/shared/ui/controlStyles'
import { entryKindLabel, entryTone, formatEntryTime } from '../sessionTree/model/sessionTreeProjection'
import type { LaneLayout, LaneMode } from '../sessionTree/model/laneLayout'

export interface SessionTreeLanePaneProps {
  layout: LaneLayout
  laneMode: LaneMode
  previewHeadId: string | null
  selectedId: string | null
  noFile: boolean
  onSelect: (id: string) => void
  onCheckout: (id: string) => void
  onMode: (mode: LaneMode) => void
  onClearPreview: () => void
}

export function SessionTreeLanePane({
  layout, laneMode, previewHeadId, selectedId, noFile,
  onSelect, onCheckout, onMode, onClearPreview,
}: SessionTreeLanePaneProps) {
  return (
    <div
      className={TM_UI.sessionTreeLane}
      data-tm-ai-tree-lane=""
      data-tm-lane-mode={laneMode}
    >
      <div className={TM_UI.sessionTreeLaneBar} data-tm-ai-tree-lane-bar="">
        <span data-tm-ai-tree-lane-stats="">
          {layout.lanes} 列 · {layout.segments} 分支 · 峰值 {layout.peak}
        </span>
        <div className={TM_UI.sessionTreeSegment} role="group" aria-label="分支图显示模式">
          {(['hybrid', 'rail'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={laneMode === mode}
              data-tm-ai-tree-lane-mode={mode}
              data-tm-lane-mode-active={laneMode === mode}
              className={TM_UI.sessionTreeFilter}
              onClick={() => onMode(mode)}
            >
              {mode === 'hybrid' ? '混合' : '轨道'}
            </button>
          ))}
        </div>
        {previewHeadId && (
          <>
            <span className={TM_UI.sessionTreeLaneHint} data-tm-ai-tree-lane-preview="">
              预览分支 {previewHeadId.slice(0, 8)} · 不影响会话
            </span>
            <button
              type="button"
              className={TM_UI.button}
              data-tm-ai-tree-lane-reset=""
              onClick={onClearPreview}
            >
              回到当前
            </button>
          </>
        )}
      </div>
      {noFile || layout.rows.length === 0 ? (
        <div className={TM_UI.sessionTreeEmpty}>
          <GitFork className={TM_UI.iconLg} />
          <span>{noFile ? '当前会话还没有写入 JSONL 文件（发出第一条消息后出现）。' : '等待会话树数据…'}</span>
        </div>
      ) : (
        <div
          className={TM_UI.sessionTreeLaneStage}
          data-tm-ai-tree-lane-stage=""
          data-tm-lane-lanes={layout.lanes}
          data-tm-lane-segments={layout.segments}
          style={{ height: layout.height }}
        >
          <svg
            className={TM_UI.sessionTreeLaneSvg}
            width={layout.cardX}
            height={layout.height}
            role="img"
            aria-label="会话分支连线"
            data-tm-ai-tree-lane-svg=""
          >
            {layout.paths.map((path) => (
              <path
                key={path.id}
                d={path.d}
                data-tm-lane-kind={path.kind}
                data-tm-lane-segment={path.segment % 5}
                data-tm-lane-active={path.active}
              />
            ))}
            {layout.rows.map((row) => (
              <circle
                key={`dot:${row.node.id}`}
                className={TM_UI.sessionTreeLaneDot}
                cx={row.dotX}
                cy={row.dotY}
                r={row.isHead ? 5 : (row.active ? 4 : 3.5)}
                data-tm-lane-entry-id={row.node.id}
                data-tm-lane-segment={row.segment % 5}
                data-tm-lane-active={row.active}
                data-tm-lane-dimmed={row.dimmed}
                data-tm-lane-head={row.isHead}
                onClick={() => onCheckout(row.node.id)}
              />
            ))}
          </svg>
          {layout.rows.map((row) => {
            const node = row.node
            const selected = node.id === selectedId
            const select = () => { onSelect(node.id); onCheckout(node.id) }
            return (
              <div
                key={row.node.id}
                className={TM_UI.sessionTreeLaneCard}
                data-tm-ai-tree-lane-row=""
                data-tm-lane-entry-id={node.id}
                data-tm-lane-index={row.index}
                data-tm-lane-column={row.lane}
                data-tm-lane-segment={row.segment}
                data-tm-lane-active={row.active}
                data-tm-lane-selected={selected}
                data-tm-lane-dimmed={row.dimmed}
                data-tm-lane-matched={row.matched}
                data-tm-lane-head={row.isHead}
                style={{ left: row.cardX, top: row.y, height: row.h, right: 6 }}
                role="button"
                tabIndex={0}
                aria-pressed={selected}
                aria-label={`${entryKindLabel(node)} ${node.preview}`}
                onClick={select}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return
                  event.preventDefault()
                  select()
                }}
              >
                <span className={TM_UI.sessionTreeKind} data-tm-tree-tone={entryTone(node)}>
                  {entryKindLabel(node)}
                </span>
                {row.forks > 1 && (
                  <span className={TM_UI.sessionTreeTag} data-tm-tree-tag="fork">分叉 {row.forks}</span>
                )}
                <span className={TM_UI.sessionTreePreview}>{node.preview || '（空）'}</span>
                <span className={TM_UI.sessionTreeRowMeta}>{formatEntryTime(node.timestamp)}</span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
