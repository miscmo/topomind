/**
 * GUI 夹具探针的按需加载器（仅浏览器副作用模块）。
 *
 * 真正的转换器 markdownToSmartBlocks 依赖完整 smartDocumentSchema（katex / mermaid /
 * excalidraw / shiki），已改为动态 import 按需加载，因此它的 window.__tmMarkdownImportProbe
 * 也要等模块评估后才挂上。夹具先调本加载器再走原有的同步探针断言，不改变断言语义。
 *
 * 单独成文件（而不是塞进 markdownImportValidation.ts）：后者会被 Node 侧 esbuild 门禁
 * 整份打包，动态 import 链会把 Excalidraw CSS 等浏览器资源一并拉进来导致打包失败。
 */
if (typeof window !== 'undefined') {
  const target = window as unknown as Record<string, unknown>
  target.__tmLoadMarkdownImportProbe = () =>
    import('./markdownToSmartBlocks').then(() => target.__tmMarkdownImportProbe)
}
