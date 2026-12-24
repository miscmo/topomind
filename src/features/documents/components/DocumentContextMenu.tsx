import React from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight, Download, FilePlus, FileUp, PenLine, Trash2, Smile, Palette, FolderInput } from 'lucide-react'
import type { DocumentContextMenuState } from '../model/useDocumentSidebarModel'
import { getTopoDocumentTypeDefinition, getPanelDocumentTypes } from '../services/documentTypeRegistry'
import { getImportableDocumentDefinitions, getMarkdownSmartImportDefinition } from '../services/documentImportRegistry'

/** 两个子菜单共用同一份浮层类名：避免重复登记 z-[var(--z-popover)] 这类存量视觉值。 */
const SUBMENU_CLASS = 'absolute left-[calc(100%-4px)] top-[-6px] min-w-[160px] p-1.5 bg-[var(--titlebar-menu-bg)] border border-[var(--color-border)] rounded-xl shadow-[var(--shadow-popover)] z-[var(--z-popover)] tm-popover-enter'

interface DocumentContextMenuProps {
  contextMenu: DocumentContextMenuState | null
  activeSubmenu: string | null
  menuRef: React.RefObject<HTMLDivElement | null>
  isBusy?: boolean
  onMouseEnterSubmenu: (menu: string) => void
  onMouseLeaveSubmenu: () => void
  onAction: (action: string) => void
}

export const DocumentContextMenu: React.FC<DocumentContextMenuProps> = ({
  contextMenu,
  activeSubmenu,
  menuRef,
  isBusy,
  onMouseEnterSubmenu,
  onMouseLeaveSubmenu,
  onAction,
}) => {
  if (!contextMenu) return null

  const adjustedX = Math.max(0, Math.min(contextMenu.x, window.innerWidth - 180))
  const adjustedY = Math.max(0, Math.min(contextMenu.y, window.innerHeight - 240))

  return createPortal(
    <div
      ref={menuRef}
      id="document-context-menu"
      className="fixed min-w-[180px] p-1.5 bg-[var(--titlebar-menu-bg)] border border-[var(--color-border)] rounded-xl shadow-[var(--shadow-popover)] z-[var(--z-popover)] tm-popover-enter"
      style={{ left: adjustedX, top: adjustedY }}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div 
        className="relative"
        onMouseEnter={() => onMouseEnterSubmenu('create')}
        onMouseLeave={onMouseLeaveSubmenu}
      >
        <button
          type="button"
          className={`flex items-center gap-2.5 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium transition-colors outline-none text-[color:var(--color-text-primary)] ${activeSubmenu === 'create' ? 'bg-[var(--color-hover-bg)]' : 'bg-transparent'}`}
        >
          <span className="flex items-center justify-center text-[color:var(--color-text-muted)]">
            <FilePlus className="w-4 h-4" />
          </span>
          <span className="flex-1">新建文档</span>
          <span className="flex items-center justify-center text-[color:var(--color-text-muted)]">
            <ChevronRight className="w-4 h-4" />
          </span>
        </button>
        {activeSubmenu === 'create' && (
          <div className={SUBMENU_CLASS}>
            {getPanelDocumentTypes().map((type) => {
              const definition = getTopoDocumentTypeDefinition(type)
              return (
                <button
                  key={type}
                  type="button"
                  className="flex items-center gap-2.5 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium transition-colors outline-none bg-transparent hover:bg-[var(--color-hover-bg)] text-[color:var(--color-text-primary)] disabled:opacity-40 disabled:cursor-not-allowed"
                  onClick={() => onAction(`create:${type}`)}
                  disabled={isBusy}
                >
                  <span className="flex items-center justify-center text-[color:var(--color-text-muted)]">{definition.icon}</span>
                  {definition.label}
                </button>
              )
            })}
          </div>
        )}
      </div>
      {/* 「导入」子菜单由注册表生成：以后加 PDF 只加一条 definition，菜单结构不用改。 */}
      <div
        className="relative"
        onMouseEnter={() => onMouseEnterSubmenu('import')}
        onMouseLeave={onMouseLeaveSubmenu}
      >
        <button
          type="button"
          className={`flex items-center gap-2.5 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium transition-colors outline-none text-[color:var(--color-text-primary)] ${activeSubmenu === 'import' ? 'bg-[var(--color-hover-bg)]' : 'bg-transparent'}`}
        >
          <span className="flex items-center justify-center text-[color:var(--color-text-muted)]">
            <FileUp className="w-4 h-4" />
          </span>
          <span className="flex-1">导入</span>
          <span className="flex items-center justify-center text-[color:var(--color-text-muted)]">
            <ChevronRight className="w-4 h-4" />
          </span>
        </button>
        {activeSubmenu === 'import' && (
          <div className={SUBMENU_CLASS}>
            {getImportableDocumentDefinitions().map((definition) => (
              <button
                key={definition.type}
                type="button"
                data-tm-doc-import-item={definition.type}
                className="flex items-center gap-2.5 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium transition-colors outline-none bg-transparent hover:bg-[var(--color-hover-bg)] text-[color:var(--color-text-primary)] disabled:opacity-40 disabled:cursor-not-allowed"
                onClick={() => onAction(`import:${definition.type}`)}
                disabled={isBusy}
              >
                <span className="flex items-center justify-center text-[color:var(--color-text-muted)]">
                  {getTopoDocumentTypeDefinition(definition.type).icon}
                </span>
                {definition.label}
              </button>
            ))}
            {/* Markdown 不是「导入型只读文档」：它要转成 smart 文档，走独立动作与回调链。 */}
            <div className="h-px bg-[var(--color-border-subtle)] mx-1 my-1" />
            {(() => {
              const markdownImport = getMarkdownSmartImportDefinition()
              return (
                <button
                  type="button"
                  data-tm-doc-import-item={markdownImport.action}
                  title={`选择 ${markdownImport.extensions.map((ext) => '.' + ext).join(' / ')} 文件，校验后转换为可编辑的智能文档`}
                  className="flex items-center gap-2.5 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium transition-colors outline-none bg-transparent hover:bg-[var(--color-hover-bg)] text-[color:var(--color-text-primary)] disabled:opacity-40 disabled:cursor-not-allowed"
                  onClick={() => onAction(`import:${markdownImport.action}`)}
                  disabled={isBusy}
                >
                  <span className="flex items-center justify-center text-[color:var(--color-text-muted)]">
                    {getTopoDocumentTypeDefinition(markdownImport.targetType).icon}
                  </span>
                  {markdownImport.label}
                </button>
              )
            })()}
          </div>
        )}
      </div>
      {contextMenu.targetId && <div className="h-px bg-[var(--color-border-subtle)] mx-1 my-1" />}
      {contextMenu.targetId && (
        <button
          type="button"
          className="flex items-center gap-2.5 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium transition-colors outline-none bg-transparent hover:bg-[var(--color-hover-bg)] text-[color:var(--color-text-primary)] disabled:opacity-40 disabled:cursor-not-allowed"
          onClick={() => onAction('export')}
          disabled={isBusy}
        >
          <span className="flex items-center justify-center text-[color:var(--color-text-muted)]"><Download className="w-4 h-4" /></span>
          导出
        </button>
      )}
      {contextMenu.targetId && (
        <button
          type="button"
          className="flex items-center gap-2.5 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium transition-colors outline-none bg-transparent hover:bg-[var(--color-hover-bg)] text-[color:var(--color-text-primary)] disabled:opacity-40 disabled:cursor-not-allowed"
          onClick={() => onAction('rename')}
          disabled={isBusy}
        >
          <span className="flex items-center justify-center text-[color:var(--color-text-muted)]"><PenLine className="w-4 h-4" /></span>
          重命名
        </button>
      )}
      {contextMenu.targetId && (
        <button
          type="button"
          className="flex items-center gap-2.5 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium transition-colors outline-none bg-transparent hover:bg-[var(--color-hover-bg)] text-[color:var(--color-text-primary)] disabled:opacity-40 disabled:cursor-not-allowed"
          onClick={() => onAction('change-icon')}
          disabled={isBusy}
        >
          <span className="flex items-center justify-center text-[color:var(--color-text-muted)]"><Smile className="w-4 h-4" /></span>
          更换图标
        </button>
      )}
      {contextMenu.targetId && (
        <button
          type="button"
          className="flex items-center gap-2.5 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium transition-colors outline-none bg-transparent hover:bg-[var(--color-hover-bg)] text-[color:var(--color-text-primary)] disabled:opacity-40 disabled:cursor-not-allowed"
          onClick={() => onAction('change-color')}
          disabled={isBusy}
        >
          <span className="flex items-center justify-center text-[color:var(--color-text-muted)]"><Palette className="w-4 h-4" /></span>
          修改字体颜色
        </button>
      )}
      {contextMenu.targetId && (
        <button
          type="button"
          className="flex items-center gap-2.5 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium transition-colors outline-none bg-transparent hover:bg-[var(--color-hover-bg)] text-[color:var(--color-text-primary)] disabled:opacity-40 disabled:cursor-not-allowed"
          onClick={() => onAction('move-to-node')}
          disabled={isBusy}
        >
          <span className="flex items-center justify-center text-[color:var(--color-text-muted)]"><FolderInput className="w-4 h-4" /></span>
          移动到节点…
        </button>
      )}
      {contextMenu.targetId && (
        <button
          type="button"
          className="flex items-center gap-2.5 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium transition-colors outline-none bg-transparent hover:bg-[var(--color-danger-soft)] text-[color:var(--color-danger)] hover:text-[color:var(--color-danger-hover)] disabled:opacity-40 disabled:cursor-not-allowed group"
          onClick={() => onAction('delete')}
          disabled={isBusy}
        >
          <span className="flex items-center justify-center text-[color:var(--color-danger)] group-hover:text-[color:var(--color-danger-hover)]"><Trash2 className="w-4 h-4" /></span>
          删除
        </button>
      )}
    </div>,
    document.body
  )
}
