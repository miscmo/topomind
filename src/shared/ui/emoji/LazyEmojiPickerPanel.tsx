/**
 * 懒加载的表情选择器门面。
 *
 * 选择器引擎（emoji-picker-react）约 574KB、中文词库约 480KB，只在用户真正
 * 打开面板时才需要；三个触发入口（卡片 emoji、文档图标、文档样式面板）统一
 * 从这里引用，避免把整套选择器静态带进画布 / 文档 chunk。
 */
import { lazy, Suspense } from 'react'
import type { EmojiPickerPanelProps } from './EmojiPickerPanel'

const Impl = lazy(() =>
  import('./EmojiPickerPanel').then((m) => ({ default: m.EmojiPickerPanel })),
)

export function LazyEmojiPickerPanel(props: EmojiPickerPanelProps) {
  return (
    <Suspense fallback={null}>
      <Impl {...props} />
    </Suspense>
  )
}
