/**
 * 会话树时间线列表的行组件：主线平铺、旁路缩进（railDepth 驱动 CSS 变量），
 * 以及「查看更多旁路条目」的占位行。
 *
 * 纯展示：选中、展开/收起、分页都通过回调交给上层。
 */
import type { CSSProperties } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { TM_UI, tmUI } from '@/shared/ui/controlStyles'
import {
  entryKindLabel, entryTone, formatCount, formatEntryTime,
  type TimelineEntryItem, type TimelineMoreItem,
} from '../sessionTree/model/sessionTreeProjection'

/** 旁路层级的缩进步长；两个 CSS 变量供树杈横线定位与 GUI 断言使用。 */
const RAIL_INDENT_PX = 22

export const railStyle = (railDepth: number): CSSProperties => ({
  paddingLeft: `calc(var(--space-sm) + ${railDepth * RAIL_INDENT_PX}px)`,
  '--tm-tree-rail-depth': String(railDepth),
  '--tm-tree-rail-indent': `${railDepth * RAIL_INDENT_PX}px`,
} as CSSProperties)

export interface SessionTreeRowProps {
  item: TimelineEntryItem
  selected: boolean
  onSelect: (id: string) => void
  onToggleFork: (key: string, expanded: boolean) => void
  onShowMore: (key: string) => void
}

export function SessionTreeRow({ item, selected, onSelect, onToggleFork, onShowMore }: SessionTreeRowProps) {
  const node = item.row.node
  const tone = entryTone(node)
  const fork = item.fork
  // 同时是分叉点和旁路头时只显示分叉控件，避免两个 chevron 挤在一起；
  // 展开该旁路仍可走条目下方的「查看更多」。
  const head = !fork && item.head && item.head.remaining > 0 ? item.head : undefined
  const forkLabel = fork
    ? `${fork.expanded ? '收起' : '展开'} ${fork.sideCount} 条旁路`
    : ''
  return (
    <div
      role="treeitem"
      tabIndex={0}
      aria-selected={selected}
      aria-expanded={fork ? fork.expanded : undefined}
      data-tm-ai-tree-row=""
      data-tm-tree-entry-id={node.id}
      data-tm-tree-dimmed={item.row.dimmed}
      data-tm-tree-in-path={node.inPath}
      data-tm-tree-rail-depth={item.railDepth}
      data-tm-tree-compact={tone === 'meta'}
      data-tm-tree-side={item.side}
      data-tm-tree-side-head={item.head ? 'true' : 'false'}
      data-tm-ai-tree-fork={fork?.key ?? ''}
      className={tmUI(TM_UI.sessionTreeRow, item.side ? TM_UI.sessionTreeSide : '')}
      style={railStyle(item.railDepth)}
      onClick={() => onSelect(node.id)}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onSelect(node.id)
      }}
    >
      <span
        className={TM_UI.sessionTreeRail}
        data-tm-tree-in-path={node.inPath}
        aria-hidden="true"
      >
        <span className={TM_UI.sessionTreeDot} data-tm-tree-tone={tone} />
      </span>
      <div className={TM_UI.sessionTreeRowMain}>
        <div className="flex min-w-0 items-center gap-1">
          {fork ? (
            <button
              type="button"
              title={forkLabel}
              aria-label={forkLabel}
              data-tm-ai-tree-fork-toggle=""
              data-tm-tree-fork-expanded={fork.expanded}
              className={TM_UI.sessionTreeToggle}
              onClick={(event) => { event.stopPropagation(); onToggleFork(fork.key, fork.expanded) }}
            >
              {fork.expanded
                ? <ChevronDown className={TM_UI.iconSm} />
                : <ChevronRight className={TM_UI.iconSm} />}
            </button>
          ) : head ? (
            <button
              type="button"
              title="展开这条旁路的后续条目"
              aria-label="展开更多"
              data-tm-ai-tree-more-inline=""
              className={TM_UI.sessionTreeToggle}
              onClick={(event) => { event.stopPropagation(); onShowMore(head.key) }}
            >
              <ChevronRight className={TM_UI.iconSm} />
            </button>
          ) : (
            <span className="w-3 shrink-0" aria-hidden="true" />
          )}
          <span className={TM_UI.sessionTreeKind} data-tm-tree-tone={tone}>
            {entryKindLabel(node)}
          </span>
          {fork && (
            <span className={TM_UI.sessionTreeTag} data-tm-tree-tag="fork">
              {fork.sideCount} 条旁路
            </span>
          )}
          {item.head && (
            <span className={TM_UI.sessionTreeTag} data-tm-tree-tag="head">旁路 · 首条</span>
          )}
          {node.label && <span className={TM_UI.badgeAccent}>{node.label}</span>}
          <span className={TM_UI.sessionTreeRowMeta}>
            {node.isLeaf && <span className={TM_UI.badgeAccent}>leaf</span>}
            {node.tokens !== undefined && <span>{formatCount(node.tokens)} tok</span>}
            <span>{formatEntryTime(node.timestamp)}</span>
          </span>
        </div>
        <div className={TM_UI.sessionTreePreview}>{node.preview || '（空）'}</div>
      </div>
    </div>
  )
}

export function SessionTreeMoreRow({ item, onShowMore }: { item: TimelineMoreItem; onShowMore: (key: string) => void }) {
  return (
    <div
      className={tmUI(TM_UI.sessionTreeMore, TM_UI.sessionTreeSide)}
      data-tm-ai-tree-more=""
      data-tm-tree-more-key={item.branchKey}
      style={railStyle(item.railDepth)}
    >
      <button
        type="button"
        className={TM_UI.button}
        data-tm-ai-tree-more-btn=""
        onClick={() => onShowMore(item.branchKey)}
      >
        <ChevronDown className={TM_UI.iconSm} />
        {item.label}
      </button>
    </div>
  )
}
