/**
 * 粘贴内容解析：Markdown / HTML 中的数学公式、Markdown 表格、剪贴板噪声。
 * 实现位于 ./mathPaste.parts/（按「消毒 / 剪贴板噪声 / 公式 HTML / 语法探测 / Markdown 转换 / HTML 转换」拆分），
 * 本入口只做聚合再导出，调用方与门禁的 import 路径保持不变。
 */
export {
  escapeUnknownHtmlTags,
  hasMeaningfulHtmlStructure,
  stripClipboardMetaTags,
  stripClipboardHtmlNoise,
} from './mathPaste.parts/clipboardNoise.ts'
export { createInlineMathHtml, createBlockMathHtml } from './mathPaste.parts/mathHtml.ts'
export {
  containsMathDelimiters,
  containsMarkdownTable,
  hasRenderedHtmlTable,
  getMarkdownTablePasteSource,
  containsMarkdownDelimiters,
  containsStrictMarkdownDelimiters,
} from './mathPaste.parts/markdownDetection.ts'
export { convertMarkdownWithMathToHtml } from './mathPaste.parts/markdownConversion.ts'
export { convertMixedHtmlToHtml } from './mathPaste.parts/htmlMathConversion.ts'
