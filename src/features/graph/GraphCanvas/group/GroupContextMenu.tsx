/**
 * 组管理菜单（锚定小浮层）。只依赖编排层传入的纯派生信息与回调，
 * 不反向耦合手势层 / 写回层 / store。
 *
 * 成员数 / 子组数 / 上级组全部由**显式归属**派生（成员与父子链都是落盘真源），
 * 「上级组」同时是层级选择的一个可见入口（点它直接切到父组的选中模态）。
 */
import { memo, useRef, useState } from 'react'
import {
  NODE_GROUP_FRAME_STYLES,
  NODE_GROUP_FRAME_STYLE_LABELS,
} from '../../../../domain/graph/nodeGroups'
import { useDismissableOverlay } from '../../../../shared/ui/useDismissableOverlay'
import type { GroupMenuState } from './useGroupGesture'

export interface GroupMenuInfo {
  name: string
  memberCount: number
  childCount: number
  parentName?: string
  frameStyle: string
  /** 组表上是否显式写了边框样式；false = 跟随全局「编组样式」模板。 */
  frameStyleExplicit: boolean
  /** header 是否常驻（缺省常驻；显式 false 才隐藏成浮出态）。 */
  headerPinned: boolean
}

export default memo(function GroupContextMenu({
  menu,
  info,
  onRename,
  onStyle,
  onFollowTemplate,
  onDissolve,
  onSelectParent,
  onToggleHeader,
  onMoveToRoom,
  onClose,
}: {
  menu: GroupMenuState
  info: GroupMenuInfo
  onRename: (name: string) => void
  onStyle: (style: string) => void
  /** 边框样式回到「跟随全局编组样式模板」（删掉组表上的显式值）。 */
  onFollowTemplate: () => void
  onDissolve: () => void
  /** 无父组时不渲染该项；由编排层按派生结果决定是否传。 */
  onSelectParent: (() => void) | null
  /** 显隐组 header：与节点右键「隐藏 / 显示标题栏」同一语义。 */
  onToggleHeader: () => void
  /** 整组（含后代子组与成员）移动到别的房间；缺省不渲染该项。 */
  onMoveToRoom: (() => void) | null
  onClose: () => void
}) {
  const [renaming, setRenaming] = useState(false)
  const [draftName, setDraftName] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)

  // 菜单自己负责关闭：点画布 / 节点 / 另一个组 / 按 Esc 都走同一套契约，
  // 不再依赖画布手势命中了哪个分支。重命名输入框里的 Esc 不关闭菜单（hook 默认让位给控件）。
  useDismissableOverlay({ open: true, rootRef, onDismiss: onClose })

  return (
    <div
      ref={rootRef}
      data-tm-group-menu=""
      data-tm-group-id={menu.groupId}
      className="fixed min-w-[180px] bg-[var(--titlebar-menu-bg)] border border-[var(--color-border)] rounded-xl shadow-[var(--shadow-popover)] p-1.5"
      style={{ left: menu.x, top: menu.y, zIndex: 'var(--z-contextmenu)' }}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div className="px-2 py-1 text-[length:var(--font-size-sm)] text-[color:var(--color-text-muted)]">
        {info.name}
      </div>
      {/* 成员 / 子组 / 父组全由显式归属派生：让「谁算成员」在 UI 上可见。 */}
      <div
        data-tm-group-menu-info=""
        className="px-2 pb-1 text-[length:var(--font-size-sm)] text-[color:var(--color-text-muted)]"
      >
        {info.memberCount} 个成员
        {info.childCount > 0 ? ` · ${info.childCount} 个子组` : ''}
        {info.parentName ? ` · 上级：${info.parentName}` : ''}
      </div>
      <div className="h-px bg-[var(--color-border-subtle)] mx-1 my-1" />
      {renaming ? (
        <div className="flex items-center gap-1 px-1 py-1">
          <input
            aria-label="编组名称"
            data-tm-group-rename-input=""
            autoFocus
            value={draftName}
            onChange={(event) => setDraftName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                onRename(draftName)
                setRenaming(false)
                onClose()
              } else if (event.key === 'Escape') {
                setRenaming(false)
              }
            }}
            className="min-w-0 flex-1 h-8 px-2 rounded-md border border-[var(--color-border)] bg-transparent text-[length:var(--font-size-md)] text-[color:var(--color-text-primary)] outline-none"
          />
          <button
            type="button"
            data-tm-group-rename-confirm=""
            className="h-8 px-2 border-none rounded-md cursor-pointer text-[length:var(--font-size-md)] font-medium text-[color:var(--color-text-primary)] bg-transparent hover:bg-[var(--color-hover-bg)]"
            onClick={() => {
              onRename(draftName)
              setRenaming(false)
              onClose()
            }}
          >
            保存
          </button>
        </div>
      ) : (
        <button
          type="button"
          data-tm-group-menu-rename=""
          className="flex items-center gap-2 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium text-[color:var(--color-text-primary)] bg-transparent hover:bg-[var(--color-hover-bg)]"
          onClick={() => {
            setDraftName(info.name)
            setRenaming(true)
          }}
        >
          重命名
        </button>
      )}
      {onSelectParent && (
        <button
          type="button"
          data-tm-group-menu-parent=""
          className="flex items-center gap-2 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium text-[color:var(--color-text-primary)] bg-transparent hover:bg-[var(--color-hover-bg)]"
          onClick={() => { onSelectParent(); onClose() }}
        >
          选择上级组
        </button>
      )}
      <button
        type="button"
        data-tm-group-menu-header=""
        data-tm-group-header-pinned={info.headerPinned ? 'true' : 'false'}
        className="flex items-center gap-2 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium text-[color:var(--color-text-primary)] bg-transparent hover:bg-[var(--color-hover-bg)]"
        onClick={() => { onToggleHeader(); onClose() }}
      >
        {info.headerPinned ? '隐藏标题栏' : '显示标题栏'}
      </button>
      {onMoveToRoom && (
        <button
          type="button"
          data-tm-group-menu-move-room=""
          className="flex items-center gap-2 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium text-[color:var(--color-text-primary)] bg-transparent hover:bg-[var(--color-hover-bg)]"
          // 先收菜单再开对话框：对话框是模态，菜单残留在它上面只会挡视线。
          onClick={() => { onClose(); onMoveToRoom() }}
        >
          移动到房间…
        </button>
      )}
      <div className="h-px bg-[var(--color-border-subtle)] mx-1 my-1" />
      <button
        type="button"
        data-tm-group-menu-style-follow=""
        className="flex items-center gap-2 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium text-[color:var(--color-text-primary)] bg-transparent hover:bg-[var(--color-hover-bg)]"
        onClick={() => { onFollowTemplate(); onClose() }}
      >
        边框样式：跟随模板
        {!info.frameStyleExplicit ? ' ✓' : ''}
      </button>
      {NODE_GROUP_FRAME_STYLES.map((style) => (
        <button
          key={style}
          type="button"
          data-tm-group-menu-style={style}
          className="flex items-center gap-2 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium text-[color:var(--color-text-primary)] bg-transparent hover:bg-[var(--color-hover-bg)]"
          onClick={() => { onStyle(style); onClose() }}
        >
          边框样式：{NODE_GROUP_FRAME_STYLE_LABELS[style] ?? style}
          {info.frameStyleExplicit && info.frameStyle === style ? ' ✓' : ''}
        </button>
      ))}
      <div className="h-px bg-[var(--color-border-subtle)] mx-1 my-1" />
      <button
        type="button"
        data-tm-group-menu-dissolve=""
        className="flex items-center gap-2 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium text-[color:var(--color-danger)] bg-transparent hover:bg-[var(--color-danger-soft)]"
        onClick={() => { onDissolve(); onClose() }}
      >
        解散组
      </button>
    </div>
  )
})
