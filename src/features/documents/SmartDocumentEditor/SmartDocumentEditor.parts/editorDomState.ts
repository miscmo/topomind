/**
 * SmartDocumentEditor 伴生模块 · 编辑器头部 DOM 状态类型、附件块定位与头部常量。
 *
 * 从 SmartDocumentEditor.tsx 拆出（纯类型 / 纯查找函数 / 常量表，不依赖 React 与编辑器实例）。
 * 门禁读取入口文件时由 scripts/lib/source-galaxy.mjs 自动拼接 SmartDocumentEditor.parts。
 */
import { customCodeBlockOptions } from '../components/CustomCodeBlock'

export type HoveredCodeBlockState = {
  blockId: string
  element: HTMLElement
}

export type CodeToolbarPosition = {
  top: number
  left: number
  width: number
}

export type ImagePreviewState = {
  src: string
  alt: string
}

/**
 * 附件地址 tooltip：hover 图片/附件块停稳后锚定显示，纯信息、不可交互，
 * portal 到 body 不进 ProseMirror DOM。展示的是云端对象的规范 https 地址
 * （已去掉签名参数，避免把 q-ak 等密钥标识显示在界面上）；拿不到时降级为
 * 文档里持久化的相对引用。
 */
export type AttachmentPathMenuState = {
  blockId: string
  url: string
  top: number
  left: number
}

/** BlockNote 块的宽松形状（只用到 id / props / children，避免依赖第三方泛型）。 */
export type AttachmentBlockNode = {
  id: string
  props?: Record<string, unknown>
  children?: AttachmentBlockNode[]
}

const ATTACHMENT_BLOCK_SELECTOR = '.bn-block-content[data-content-type="image"], .bn-block-content[data-content-type="file"]'

export function getAttachmentBlockContainer(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null
  return target.closest(ATTACHMENT_BLOCK_SELECTOR) as HTMLElement | null
}

export function getAttachmentBlockId(element: HTMLElement): string | null {
  return element.closest('[data-node-type="blockContainer"][data-id], [data-node-type="blockOuter"][data-id]')?.getAttribute('data-id') ?? null
}

export function findAttachmentBlock(blocks: readonly AttachmentBlockNode[], id: string): AttachmentBlockNode | null {
  for (const block of blocks) {
    if (block.id === id) return block
    const found = block.children ? findAttachmentBlock(block.children, id) : null
    if (found) return found
  }
  return null
}

export const SUPPORTED_CODE_LANGUAGES = Object.entries(customCodeBlockOptions.supportedLanguages ?? {}).map(([value, config]) => ({
  value,
  label: config.name,
}))
export const SUPPORTED_CODE_LANGUAGES_MAP = customCodeBlockOptions.supportedLanguages as Record<string, { name: string }>

/**
 * 小于这个值的「记住的阅读位置」不予恢复。
 * 编辑器顶部留白 24px，再加一个块的高度余量；这么小的滚动量本来就不是有效的阅读
 * 位置，恢复它只会把 .bn-editor 的顶部留白滚掉，让首块 H1 看起来被上沿裁掉。
 */
export const MIN_RESTORE_SCROLL_TOP = 48

/**
 * 编辑器失焦时允许保留 DOM 选区的浮层：BlockNote 的浮层 portal 到 body，
 * 点格式化工具条「复制」会把焦点从 contenteditable 移到浮层里的 button，
 * 这时清选区会打断正在进行的复制（右栏容器层已有同类白名单，这里独立一份，
 * 避免编辑器反向依赖右栏实现）。淡出中的幽灵 DOM 一律排除。
 */
export const EDITOR_FOCUS_OVERLAY_SELECTOR = [
  '[role="toolbar"]', '[role="menu"]', '[role="dialog"]',
  '[data-tm-keep-right-panel]', '[data-tm-emoji-picker]',
  '.tm-menu', '.bn-formatting-toolbar', '.bn-link-toolbar',
  '.bn-side-menu', '.bn-suggestion-menu', '.bn-popover-content',
]
  .map((selector) => `${selector}:not([data-tm-exiting])`)
  .join(', ')
