/**
 * 超长文档拖宽时的正文宽度冻结（纯 DOM 工具，左右栏 / 文档侧栏共用）。
 *
 * 普通文档实时换行仍能保持 60fps；1200 段约 4806 个编辑器节点时，每次容器宽度变化
 * 都会让整篇文档重排（实测约 8–10ms/帧），把拖拽帧推到 27ms 以上。超过阈值时在
 * 拖拽期把 `.smart-document-content` 宽度固定为起始值并裁掉横向溢出，松手后恢复，
 * 只做一次最终重排。面板外壳 / 背景 / 滚动条仍实时跟手。
 */
export interface EditorWidthFreezeEntry {
  content: HTMLElement
  scroll: HTMLElement
  previousWidth: string
  previousOverflowX: string
}

/** 编辑器 DOM 节点数阈值：低于此值保持实时换行，避免牺牲普通文档体验。 */
export const LONG_DOCUMENT_DRAG_FREEZE_DOM_THRESHOLD = 1600

export function freezeHeavyEditorWidthIn(root: Element | null): EditorWidthFreezeEntry[] {
  if (!root) return []
  const targets: Array<EditorWidthFreezeEntry & { width: number }> = []
  const scrolls = root.querySelectorAll<HTMLElement>('.tm-smart-editor-scroll')
  for (const scroll of scrolls) {
    if (scroll.clientHeight <= 0) continue
    const content = scroll.querySelector<HTMLElement>('.smart-document-content')
    if (!content) continue
    if (content.getElementsByTagName('*').length <= LONG_DOCUMENT_DRAG_FREEZE_DOM_THRESHOLD) continue
    const width = content.getBoundingClientRect().width
    if (!(width > 0)) continue
    targets.push({
      content,
      scroll,
      width,
      previousWidth: content.style.width,
      previousOverflowX: scroll.style.overflowX,
    })
  }
  if (targets.length === 0) return []
  for (const target of targets) {
    // 先锁横向溢出，再固定宽度：拖窄时右侧超出部分裁掉，不出现横向滚动条。
    target.scroll.style.overflowX = 'hidden'
    target.content.style.width = `${target.width}px`
  }
  return targets.map(({ content, scroll, previousWidth, previousOverflowX }) => ({
    content, scroll, previousWidth, previousOverflowX,
  }))
}

export function restoreEditorWidthFreeze(entries: readonly EditorWidthFreezeEntry[]): void {
  for (const entry of entries) {
    entry.content.style.width = entry.previousWidth
    entry.scroll.style.overflowX = entry.previousOverflowX
  }
}
