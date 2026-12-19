/**
 * 节点正文静态只读序列化（smartDocumentStaticHtml）专用的轻量 BlockNote schema。
 *
 * 为什么不直接复用编辑器的 smartDocumentSchema：那份 schema 为了支持公式 / 图表 /
 * 手绘流程图 / 代码高亮，静态 import 了 katex、mermaid、@excalidraw、shiki 与
 * xl-multi-column；节点正文静态序列化会把非标准块统一降级成文字占位，根本用不到它们，
 * 却会把这一整套重依赖拖进 GraphPage chunk（实测 ~1.2MB）。
 *
 * 这里只保留序列化白名单真正用到的标准块（BlockNoteSchema.create() 的默认块）与
 * 代码块语言注册表：代码块必须显式用同一份 supportedLanguages 重新包一次，否则静态
 * 输出里会丢失与编辑器一致的 <select> 语言选择器。修改编辑器 schema 里的标准块
 * 配置时，这里要同步；DOM 一致性由 `npm run verify:node:body:gui` 校验。
 */
import { BlockNoteSchema, createCodeBlockSpec } from '@blocknote/core'
import { supportedLanguages } from './components/codeBlockLanguages'

export const smartDocumentStaticSchema = BlockNoteSchema.create().extend({
  blockSpecs: {
    codeBlock: createCodeBlockSpec({
      defaultLanguage: 'javascript',
      supportedLanguages,
    }),
  },
})
