/**
 * 文档领域的「纯函数出口」：无 React / DOM / store / IO。
 *
 * 为什么单独开一个出口而不是继续用 public.ts：
 *  - public.ts 会重导出编辑器组件、store、services（拖入 React / CSS），只适合渲染层；
 *  - 主进程生成物（`electron/agent-runtime.generated.js`，见 scripts/gen-agent-runtime.mts）
 *    需要把 `@/features/documents/public` 的值导入（CardSpec / Sketch / HTML 卡片归一、
 *    Smart 文档块 id 补齐）打进纯 JS bundle，若解析到 public.ts 会把整个编辑器拖进来。
 *  - 生成器用 esbuild 插件把 `@/features/documents/public` 重定向到本文件；
 *    渲染层源码继续 import public.ts，不受影响。
 *
 * 只允许重导出这四个无副作用、无外部依赖的纯类型/归一模块。
 */
export {
  CARDSPEC_DOCUMENT_VERSION,
  CARDSPEC_LAYOUTS,
  KNOWN_CARD_COMPONENT_TYPES,
  normalizeCardSpecContent,
  type CardSpecContent,
  type CardSpecLayout,
} from './CardSpecDocument/cardSpecTypes'

export {
  SKETCH_DOCUMENT_VERSION,
  SKETCH_ELEMENT_TYPES,
  normalizeSketchDocumentContent,
  type SketchDocumentContent,
} from './SketchDocument/sketchDocumentTypes'

export {
  HTMLCARD_DOCUMENT_VERSION,
  HTMLCARD_LIMITS,
  normalizeHtmlCardDocumentContent,
  appendHtmlCardHistory,
  type HtmlCardDocumentContent,
} from './HtmlCardDocument/htmlCardDocumentTypes'

export {
  ensureStableBlockIds,
  newSmartDocumentBlockId,
  normalizeSmartDocumentContent,
  type BlockNoteBlock,
  type SmartDocumentContent,
} from './SmartDocumentEditor/smartDocumentTypes'
