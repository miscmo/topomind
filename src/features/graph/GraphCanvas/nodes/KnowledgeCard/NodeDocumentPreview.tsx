/**
 * 节点正文的只读镜像 —— 与右栏编辑器共用同一份渲染真源。
 *
 * 不再手写 blocks -> DOM 投影：正文由 BlockNote 官方 `blocksToFullHTML()` 序列化成
 * 与编辑器完全相同的 DOM，套上 `.smart-document-content / .bn-container /
 * .bn-editor.bn-default-styles` 同款容器后，标题阶梯、textAlignment 对齐、行内
 * 样式、列表、引用、代码块等全部由 SmartDocumentEditor.css 与 BlockNote core CSS
 * 原样决定；本文件只负责「容器 + 同一组编辑器样式变量 + 只读约束」。
 *
 * 全链路零 BlockNote / ProseMirror EditorView：序列化器是模块级 headless 单例，
 * N 个节点只是 N 段静态 HTML。镜像不写盘、不注册全局单例、不上报选中态。
 */
import { memo, useMemo, type CSSProperties } from 'react'
import { TM_UI, tmUI } from '../../../../../shared/ui/controlStyles'
import { useGraphUiStore } from '../../../../../stores/graphUiStore'
import { useThemeStore, isDarkTheme } from '../../../../../stores/themeStore'
import { resolveEditorFontFamily } from '../../../../../domain/style/styleDefaults'
import {
  buildEditorLayoutVars,
  normalizeEditorLayout,
} from '../../../../../features/documents/SmartDocumentEditor/editorLayout'
import {
  renderBlocksToEditorHtml,
} from '../../../../../features/documents/SmartDocumentEditor/smartDocumentStaticHtml'
import type { NodeBodyPreviewEntry } from './model/nodeBodyPreviewStore'

// 画布页也会渲染节点预览，必须让编辑器那份 CSS 随本模块进入静态依赖图，
// 否则 .smart-document-content / :has(> hN) 规则只在右栏懒加载后才存在。
import '../../../../../features/documents/SmartDocumentEditor/SmartDocumentEditor.css'

/** 与 SmartDocumentEditor.tsx 的 blockNoteViewStyle 同源：字号/行高/间距不各写一套。 */
function useSmartDocumentEditorVars(): CSSProperties {
  const style = useGraphUiStore((state) => state.defaultEditorStyle)
  return useMemo(() => {
    const layout = buildEditorLayoutVars(normalizeEditorLayout({
      maxWidth: style.contentWidth,
      marginRatio: style.contentMarginRatio,
    }))
    return {
      '--topomind-smart-body-font-size': `${style.fontSize}px`,
      '--topomind-smart-font-family': resolveEditorFontFamily(style.fontFamily),
      '--topomind-smart-line-height': String(style.lineHeight),
      '--topomind-smart-content-max-width': layout.maxWidth,
      '--topomind-smart-content-margin-split': layout.marginRatio,
      '--topomind-smart-block-spacing': `${style.blockSpacing ?? 6}px`,
      '--topomind-smart-heading-spacing-ratio': String(style.headingSpacingRatio ?? 1.5),
      '--topomind-smart-letter-spacing': `${style.letterSpacing ?? -0.003}em`,
      '--topomind-smart-font-weight': String(style.fontWeight ?? 400),
    } as CSSProperties
  }, [style])
}

export const NodeDocumentPreview = memo(function NodeDocumentPreview({
  entry,
  onRetry,
}: {
  entry: NodeBodyPreviewEntry
  onRetry?: () => void
}) {
  const editorVars = useSmartDocumentEditorVars()
  const dark = isDarkTheme(useThemeStore((state) => state.theme))
  const html = useMemo(() => renderBlocksToEditorHtml(entry.blocks), [entry.blocks])

  if (entry.status === 'loading') {
    return <div className={tmUI(TM_UI.hint, 'flex h-full items-center justify-center')}>正在加载节点正文…</div>
  }

  const failed = entry.status === 'error' || (entry.blocks.length > 0 && !html)
  if (failed) {
    return (
      <button
        type="button"
        className={tmUI(TM_UI.button, 'nodrag nowheel pointer-events-auto flex h-full w-full items-center justify-center')}
        title="重新读取节点正文"
        onClick={onRetry}
      >
        节点正文读取失败，点击重试
      </button>
    )
  }

  if (entry.blocks.length === 0) {
    return <div className={tmUI(TM_UI.hint, 'flex h-full items-center justify-center')}>暂无正文</div>
  }

  return (
    <div
      data-tm-node-body-preview=""
      // 不要加 nodrag：文档节点默认隐藏标题，正文铺满整张卡片，nodrag 会让
      // xyflow 的 drag filter（hasSelector(target, '.nodrag')）判整个节点不可拖，
      // 表现为「节点没法移动」。去掉后 pointerdown 照常冒泡到 .react-flow__node，
      // 按住正文任意位置即可像流程图节点一样直接拖动。
      // nowheel 必须保留：正文是固定高度 + 内部滚动，滚轮要滚预览而不是缩放画布。
      // select-none 避免拖动手势同时选中只读文本；cursor 给「可拖」的直观提示。
      className={tmUI(TM_UI.scroll, 'nowheel pointer-events-auto h-full min-h-0 select-none cursor-grab overflow-y-auto active:cursor-grabbing')}
      style={editorVars}
    >
      <div className={tmUI(TM_UI.nodeDocEditor, 'smart-document-content min-h-0')}>
        <div className="bn-container" data-color-scheme={dark ? 'dark' : 'light'}>
          <div
            className="bn-editor bn-default-styles"
            contentEditable={false}
            spellCheck={false}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        </div>
      </div>
    </div>
  )
})
