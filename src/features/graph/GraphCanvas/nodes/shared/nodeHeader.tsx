/**
 * 节点 header —— 所有节点统一两段式（header + body）的第一段。
 *
 * 【契约】header 是**同一套东西**，与节点类型无关：
 *   链环 + 表情 → 标题 → 文档图标 + 子节点徽章（+ 容器类型标记）；
 *   样式一律走节点外观模板（headerStyle / titleFieldStyle）；
 *   header 是节点拖拽移动的常规通道，body 一律 `nodrag nowheel`，内容区归内容本身。
 *
 * 【为什么抽出来】此前 header 只内联在 KnowledgeCard 里，容器节点（sketch / image /
 * htmlcard / cardspec / excalidraw）刻意不渲染标题栏，移动只能靠节点外侧 6px 的
 * 外框控制层 —— 于是「普通节点」与「容器节点」是两套操作逻辑。抽成共享组件后，
 * 两类节点共用同一份 DOM 结构与交互，容器只是在「是否常驻 / 是否浮出」上有区别。
 *
 * 【DOM 稳定性】data-tm-node-title / -layout / -align / -group / -leading / -label /
 * -trailing / -emojis 与改造前逐字一致：GUI 门禁与模板渲染断言都绑在这些属性上。
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type MutableRefObject, type ReactNode, type RefObject } from 'react'
import { Link2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { EmojiGlyph } from '@/shared/ui/emoji/EmojiGlyph'
import { EmojiPickerPanel } from '@/shared/ui/emoji/EmojiPickerPanel'
import { useGraphContext } from '../../../../../contexts/GraphContext'

// ===== 右键「添加表情」事件总线（模块级单例，按 nodeId 分发） =====

type AddEmojiEvent = CustomEvent<{ nodeId: string; position?: { x: number; y: number } }>
type AddEmojiListener = (event: AddEmojiEvent) => void

const addEmojiListeners = new Map<string, AddEmojiListener>()

function dispatchAddEmojiEvent(event: Event) {
  const customEvent = event as AddEmojiEvent
  const nodeId = customEvent.detail?.nodeId
  if (!nodeId) return
  addEmojiListeners.get(nodeId)?.(customEvent)
}

function subscribeToAddEmoji(nodeId: string, listener: AddEmojiListener) {
  addEmojiListeners.set(nodeId, listener)
  if (addEmojiListeners.size === 1 && typeof document !== 'undefined') {
    document.addEventListener('topomind:add-emoji', dispatchAddEmojiEvent)
  }

  return () => {
    if (addEmojiListeners.get(nodeId) !== listener) return
    addEmojiListeners.delete(nodeId)
    if (addEmojiListeners.size === 0 && typeof document !== 'undefined') {
      document.removeEventListener('topomind:add-emoji', dispatchAddEmojiEvent)
    }
  }
}

/**
 * header 的表情能力：订阅右键「添加表情」事件 + 持有选择器面板。
 *
 * 节点只要挂了 header 就该有这套能力（容器节点此前完全没有：右键「添加表情」
 * 在容器上点了没反应）。面板 DOM 由调用方渲染在自己想放的位置。
 */
export function useNodeHeaderEmoji(options: {
  nodeId: string
  emojis: string[]
  canvasReadOnly: boolean
}) {
  const { nodeId, emojis, canvasReadOnly } = options
  const { updateNodeEmojis } = useGraphContext()
  const rootRef = useRef<HTMLDivElement>(null)
  const [editingEmojiIndex, setEditingEmojiIndex] = useState<number | null>(null)
  const [emojiPickerPosition, setEmojiPickerPosition] = useState<{ x: number; y: number } | null>(null)

  useEffect(() => {
    let emojiTimer: ReturnType<typeof setTimeout> | null = null
    const handleAddEmojiEvent: AddEmojiListener = () => {
      if (canvasReadOnly) return
      emojiTimer = setTimeout(() => {
        const cardRect = rootRef.current?.getBoundingClientRect()
        if (!cardRect) return
        // 只记录触发点，面板位置交给 floating-ui 做翻转与视口钳制
        setEmojiPickerPosition({ x: cardRect.right, y: cardRect.top })
        setEditingEmojiIndex(null) // null means append new emoji
      }, 10)
    }
    const unsubscribe = subscribeToAddEmoji(nodeId, handleAddEmojiEvent)
    return () => {
      unsubscribe()
      if (emojiTimer) clearTimeout(emojiTimer)
    }
  }, [nodeId, canvasReadOnly])

  /** 点已有表情：index = 要替换的下标；传 null 表示追加。 */
  const openPickerAt = useCallback((index: number | null, position: { x: number; y: number }) => {
    setEmojiPickerPosition(position)
    setEditingEmojiIndex(index)
  }, [])

  const pickerElement = emojiPickerPosition && !canvasReadOnly && typeof document !== 'undefined' ? (
    <EmojiPickerPanel
      anchor={emojiPickerPosition}
      title={editingEmojiIndex !== null ? '更换表情' : '添加表情'}
      onClose={() => {
        setEmojiPickerPosition(null)
        setEditingEmojiIndex(null)
      }}
      onRemove={editingEmojiIndex !== null ? () => {
        const newEmojis = [...emojis]
        newEmojis.splice(editingEmojiIndex, 1)
        void updateNodeEmojis(nodeId, newEmojis.length > 0 ? newEmojis : undefined)
        setEmojiPickerPosition(null)
        setEditingEmojiIndex(null)
      } : undefined}
      onSelect={(emoji) => {
        const newEmojis = [...emojis]
        if (editingEmojiIndex !== null) {
          newEmojis[editingEmojiIndex] = emoji
        } else {
          newEmojis.push(emoji)
        }
        void updateNodeEmojis(nodeId, newEmojis)
        setEmojiPickerPosition(null)
        setEditingEmojiIndex(null)
      }}
    />
  ) : null

  return { rootRef, openPickerAt, pickerElement }
}

// ===== header 装饰（leading / trailing） =====

export interface NodeHeaderDecorationProps {
  nodeId: string
  /** 竖版标题栏：多个装饰沿主轴竖排 */
  isVerticalTitle: boolean
  linkedDocumentCount: number
  emojis: string[]
  hasDetail: boolean
  childCount: number
  badgeStyle: CSSProperties
  docIconStyle: CSSProperties
  docIconSvgStyle: CSSProperties
  canvasReadOnly: boolean
  /** 点已有表情（传下标与触发点） */
  onEmojiClick: (index: number, position: { x: number; y: number }) => void
  /** 链环点击；不传则不渲染链环 */
  onOpenLinkedDocuments?: () => void
  /** 文档图标点击；不传则不渲染文档图标 */
  onOpenDocument?: () => void
  documentIconTitle?: string
  /** 子节点徽章点击；childCount > 0 且不传时徽章仍渲染但不可点 */
  onDrillDown?: (event: React.MouseEvent | React.PointerEvent) => void
  childBadgeTitle?: string
}

/** 标题左侧装饰：关联文档链环 + 表情。 */
export function NodeHeaderLeading({
  isVerticalTitle,
  linkedDocumentCount,
  emojis,
  canvasReadOnly,
  onEmojiClick,
  onOpenLinkedDocuments,
}: NodeHeaderDecorationProps) {
  return (
    <>
      {linkedDocumentCount > 0 && (
        <button
          type="button"
          className="tm-card-detail nodrag nowheel flex items-center gap-[1px] shrink-0 px-[2px] rounded text-[var(--color-accent)] hover:bg-[var(--color-accent-soft)] leading-none cursor-pointer border-none bg-transparent"
          style={{ fontSize: '0.92em' }}
          title={`${linkedDocumentCount} 篇关联文档 · 点击在右栏查看`}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            e.preventDefault()
            onOpenLinkedDocuments?.()
          }}
        >
          <Link2 style={{ width: '1em', height: '1em' }} />
          {linkedDocumentCount > 1 && <span className="font-semibold" style={{ fontSize: '0.82em' }}>{linkedDocumentCount}</span>}
        </button>
      )}
      {emojis.length > 0 && (
        <div
          data-tm-node-title-emojis=""
          className={cn(
            "tm-card-detail flex items-center shrink-0 gap-[2px]",
            // 竖版：多个表情沿主轴竖排，而不是挤成一行。
            isVerticalTitle ? "flex-col pb-[2px]" : "flex-row pr-[2px]"
          )}
          onDoubleClick={e => e.stopPropagation()}
        >
          {emojis.map((emoji, index) => (
            <div
              key={`${index}-${emoji}`}
              className="inline-flex items-center justify-center cursor-pointer rounded-md px-[2px] transition-colors leading-none hover:bg-[var(--color-hover-subtle)]"
              style={{ fontSize: '1.08em', lineHeight: 1, transform: 'translateY(0.02em)' }}
              onClick={(e) => {
                e.stopPropagation()
                if (canvasReadOnly) return
                const rect = e.currentTarget.getBoundingClientRect()
                onEmojiClick(index, { x: rect.left, y: rect.bottom })
              }}
            >
              <EmojiGlyph char={emoji} size="1.08em" />
            </div>
          ))}
        </div>
      )}
    </>
  )
}

/** 标题右侧装饰：文档图标 + 子节点数量徽章。 */
export function NodeHeaderTrailing({
  nodeId,
  hasDetail,
  childCount,
  badgeStyle,
  docIconStyle,
  docIconSvgStyle,
  onOpenDocument,
  documentIconTitle,
  onDrillDown,
  childBadgeTitle,
}: NodeHeaderDecorationProps) {
  return (
    <>
      {hasDetail && (
        <button
          type="button"
          className="tm-card-doc-icon flex items-center justify-center shrink-0 text-[var(--color-text-muted)] hover:text-[var(--color-accent)] hover:bg-[var(--color-accent-soft)] rounded leading-none cursor-pointer border-none bg-transparent nodrag nowheel"
          title={documentIconTitle ?? '包含详情 · 点击在右栏查看本节点文档'}
          data-tm-doc-icon={nodeId}
          style={docIconStyle}
          onPointerDownCapture={(event) => {
            if (event.button !== 0 || !event.isPrimary) return
            event.stopPropagation()
            onOpenDocument?.()
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            event.preventDefault()
            // 真实鼠标已由 pointerdown 处理；这里只接键盘 / 程序化 click。
            if (event.detail === 0) onOpenDocument?.()
          }}
        >
          <svg viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" style={docIconSvgStyle}>
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
            <polyline points="14 2 14 8 20 8"></polyline>
            <line x1="16" y1="13" x2="8" y2="13"></line>
            <line x1="16" y1="17" x2="8" y2="17"></line>
            <polyline points="10 9 9 9 8 9"></polyline>
          </svg>
        </button>
      )}
      {childCount > 0 && (
        <div
          className="flex items-center justify-center bg-[var(--color-accent)] text-[var(--color-text-inverse)] cursor-pointer transition-colors duration-75 hover:bg-[var(--color-accent-hover)] font-bold select-none nodrag nowheel"
          onPointerDownCapture={(e) => {
            e.stopPropagation()
          }}
          onClick={(e) => {
            e.stopPropagation()
            e.preventDefault()
            onDrillDown?.(e)
          }}
          title={childBadgeTitle ?? `点击进入包含 ${childCount} 个子节点的画布`}
          style={badgeStyle}
        >
          {childCount}
        </div>
      )}
    </>
  )
}

// ===== header 本体 =====

export interface NodeHeaderProps {
  nodeId: string
  label: string
  titleLayout: 'horizontal' | 'vertical'
  titleAlign: 'left' | 'center' | 'right'
  headerStyle: CSSProperties
  titleFieldStyle: CSSProperties
  /** 标题栏唯一的水平内边距（来自 decorations 真源） */
  horizontalPadding: number
  /** 固定高度（px）。不传则沿用 headerStyle 自身高度。 */
  height?: number
  /** 没有 body 的节点：标题栏铺满整张卡 */
  fillHeight?: boolean
  editing: boolean
  inputRef: RefObject<HTMLInputElement | null>
  draftRef: MutableRefObject<string>
  onDraftChange: (value: string) => void
  onStartEdit?: (event: React.MouseEvent) => void
  editTitleHint?: string
  onConfirmEdit: (options?: { restoreFocus?: boolean }) => void
  onCancelEdit: (options?: { restoreFocus?: boolean }) => void
  leading?: ReactNode
  trailing?: ReactNode
  /**
   * 浮出态：header 绝对定位盖在 body 顶部，**不占布局高度**。
   * 用于「容器节点隐藏标题栏」时 hover / 选中临时浮出，body 尺寸不因 hover 跳动。
   */
  floating?: boolean
  floatingVisible?: boolean
}

export function NodeHeader({
  nodeId,
  label,
  titleLayout,
  titleAlign,
  headerStyle,
  titleFieldStyle,
  horizontalPadding,
  height,
  fillHeight = false,
  editing,
  inputRef,
  draftRef,
  onDraftChange,
  onStartEdit,
  editTitleHint,
  onConfirmEdit,
  onCancelEdit,
  leading,
  trailing,
  floating = false,
  floatingVisible = true,
}: NodeHeaderProps) {
  // 标题栏三段装饰在两种主轴下共用同一份 JSX；只由 titleLayout 决定，
  // 不按宽高比 / 可用宽度做任何自动判定。
  const isVerticalTitle = titleLayout === 'vertical'
  // 三段内容内部的主轴与标题栏主轴一致：竖版里多个表情 / 多个徽章也沿竖直方向排。
  const segmentAxis = isVerticalTitle ? 'flex-col' : 'flex-row'
  // 【标题文字对齐】只对横向标题栏生效；竖向恒 center。
  //  · center（默认 / 历史值）：两侧各 1 1 0 等分余量 → 标题精确居中，零跳变；
  //  · left：左侧装饰收回内容宽、右侧吃满余量 → 标题贴左；
  //  · right：反之。
  const leadingFlex = isVerticalTitle || titleAlign !== 'left' ? '1 1 0' : '0 0 auto'
  const trailingFlex = isVerticalTitle || titleAlign !== 'right' ? '1 1 0' : '0 0 auto'

  return (
    <div
      data-tm-node-title={nodeId}
      data-tm-node-title-layout={titleLayout}
      data-tm-node-title-align={titleAlign}
      data-tm-node-title-floating={floating ? 'true' : 'false'}
      className={cn(
        isVerticalTitle
          ? "relative flex w-full shrink-0 min-h-0 flex-col items-stretch justify-start"
          : "relative flex w-full items-center justify-center shrink-0 min-h-0",
        fillHeight && "h-full",
        floating && cn(
          "absolute inset-x-0 top-0 z-30 bg-[var(--color-surface)] border-b border-[var(--color-border-light)] transition-opacity duration-75",
          floatingVisible ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none",
        ),
      )}
      style={height === undefined ? headerStyle : { ...headerStyle, height }}
    >
      {/* 统一布局：三段共用一条主轴，两侧装饰段是「可伸缩的留白」。
          · 宽松（文字短、装饰少）：两段各 flex:1 1 0 等分余量，段内装饰用
            justify-end / justify-start 主动朝标题靠拢，整组紧凑地居中。
          · 紧张（文字多、装饰多）：装饰段先被压回内容尺寸、自然贴到两端，
            标题段是唯一可收缩项，吃掉剩余空间。
          纯 flex，不做任何 JS 测量 / 尺寸自适应；横竖共用同一套规则。 */}
      <div
        data-tm-node-title-group=""
        className={cn(
          "flex w-full rounded-md transition-colors duration-75 min-w-0 pointer-events-auto select-none break-words whitespace-pre-wrap",
          isVerticalTitle ? "min-h-0 flex-1 flex-col" : "h-full",
          editing && "bg-[color-mix(in_srgb,var(--color-surface)_20%,transparent)] shadow-[inset_0_0_0_1px_var(--color-border-light)] focus-within:bg-[color-mix(in_srgb,var(--color-surface)_40%,transparent)] focus-within:shadow-[inset_0_0_0_1px_var(--color-border),0_0_0_2px_var(--color-accent-soft)]"
        )}
        style={{
          ...titleFieldStyle,
          // 覆盖 titleFieldStyle 里历史恒定的 center：横向按模板，竖向恒 center。
          textAlign: titleAlign,
          flexDirection: isVerticalTitle ? 'column' : 'row',
          // 居中由两侧等分的装饰段承担，不能用 center：溢出时会首尾一起裁掉。
          justifyContent: 'flex-start',
          // 零段间 gap：三段之间每多 1px gap 就直接从标题可用宽度里扣。
          gap: 0,
          // 唯一内边距，2px 仅防文字贴到描边；其余宽度全部给内容。
          paddingLeft: `${horizontalPadding}px`,
          paddingRight: `${horizontalPadding}px`,
        }}
        onDoubleClick={onStartEdit}
        title={editTitleHint}
      >
        {/* 即使没有装饰也恒渲染，两段等分才成立，标题才始终精确居中。 */}
        <div
          data-tm-node-title-leading=""
          className={cn("flex items-center justify-end gap-[3px]", segmentAxis)}
          style={{ flex: leadingFlex }}
        >
          {leading}
        </div>

        {editing ? (
          <input
            ref={inputRef}
            className="w-full px-[3px] py-[1px] border-none rounded-none bg-transparent text-inherit font-inherit leading-inherit outline-none box-border pointer-events-auto shadow-none caret-current transition-colors duration-75 nodrag nowheel"
            style={{ flex: '0 1 auto', minHeight: 0, textAlign: titleAlign }}
            defaultValue={draftRef.current}
            onChange={(event) => { onDraftChange(event.target.value) }}
            onBlur={() => onConfirmEdit({ restoreFocus: false })}
            onPointerDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key === 'Enter') {
                event.preventDefault()
                onConfirmEdit({ restoreFocus: true })
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                onCancelEdit({ restoreFocus: true })
              }
            }}
          />
        ) : (
          // 标题不设行数上限：文字按卡片实际高度自然折行，节点越高显示越多；
          // 节点尺寸仍不随标题变化，超出可视区域的部分由卡片盒裁切，tooltip 可看全文。
          <span
            data-tm-node-title-label=""
            className={cn(
              "min-w-0 break-words whitespace-pre-wrap leading-[inherit] tracking-[-0.005em]",
              isVerticalTitle && "w-full"
            )}
            style={{ flex: '0 1 auto', minHeight: 0, textAlign: titleAlign }}
            title={label}
          >{label}</span>
        )}

        <div
          data-tm-node-title-trailing=""
          className={cn("tm-card-detail flex items-center justify-start gap-[2px]", segmentAxis)}
          style={{ flex: trailingFlex }}
        >
          {trailing}
        </div>
      </div>
    </div>
  )
}
