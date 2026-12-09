import type { TopoImportableDocumentType } from '../../../core/topoDocumentTypes'
// Node 直跑 .ts 的门禁脚本会加载本文件，值导入必须带 .ts 后缀。
import { MARKDOWN_IMPORT_LIMITS } from './markdownImportValidation.ts'

/**
 * 本地文档导入的渲染层注册表（唯一扩展点）。
 *
 * 框架约定：文档 = tree.json 元数据 + 引用 JSON + 载荷文件。新增一种格式只需要
 * 1) 在 topoDocumentTypes.ts 登记类型；2) 在这里加一条 definition；
 * 3) 在 documentEditorRegistry.tsx 加一个只读阅读器；4) 主进程导入规格表加同类型配置。
 * 文档列表、右键菜单、重命名 / 拖放 / 删除 / 回收站 / 跨节点移动主链路都不用改。
 *
 * 上限是 UI 侧的展示与预判；主进程 electron/file-service.js 的 TOPO_IMPORT_SPECS
 * 是强制真源，两份数值由 scripts/verify-html-import.mts 断言一致，防止静默漂移。
 */
export interface ImportableDocumentDefinition {
  type: TopoImportableDocumentType
  /** 右键「导入」子菜单显示名 */
  label: string
  /** 允许的小写扩展名（不含点） */
  extensions: readonly string[]
  /** 载荷 mime（用于阅读器与导出） */
  mimeType: string
  /** 单文件字节上限 */
  maxFileBytes: number
  /** 单次最多导入文件数 */
  maxFilesPerImport: number
  /** 单次总字节上限 */
  maxTotalBytesPerImport: number
  /** 导出时追加的扩展名（含点） */
  exportExtension: string
}

const MB = 1024 * 1024

export const DOCUMENT_IMPORT_REGISTRY: Record<TopoImportableDocumentType, ImportableDocumentDefinition> = {
  html: {
    type: 'html',
    label: 'HTML 文档',
    extensions: ['html', 'htm'],
    mimeType: 'text/html',
    maxFileBytes: 20 * MB,
    maxFilesPerImport: 20,
    maxTotalBytesPerImport: 200 * MB,
    exportExtension: '.html',
  },
}

export function getImportableDocumentDefinitions(): readonly ImportableDocumentDefinition[] {
  return Object.values(DOCUMENT_IMPORT_REGISTRY)
}

export function getImportableDocumentDefinition(type: TopoImportableDocumentType): ImportableDocumentDefinition {
  return DOCUMENT_IMPORT_REGISTRY[type]
}

/**
 * 「Markdown 转智能文档」是**导入动作**，不是新的文档类型：
 * HTML 项会创建 html 类型的只读引用卡片，这一项会创建 smart 类型的可编辑文档。
 * 因此它不进 TOPO_IMPORTABLE_DOCUMENT_TYPES / DOCUMENT_IMPORT_REGISTRY，
 * 只作为「导入」子菜单里的一条独立动作登记，点下去走另一条回调链。
 */
export const MARKDOWN_SMART_IMPORT_ACTION = 'markdown' as const

export interface MarkdownSmartImportDefinition {
  action: typeof MARKDOWN_SMART_IMPORT_ACTION
  label: string
  /** 产物类型：智能文档，导入后可自由编辑保存 */
  targetType: 'smart'
  extensions: readonly string[]
  maxFileBytes: number
  maxFilesPerImport: number
  maxTotalBytesPerImport: number
}

export const MARKDOWN_SMART_IMPORT_DEFINITION: MarkdownSmartImportDefinition = {
  action: MARKDOWN_SMART_IMPORT_ACTION,
  label: 'Markdown 转智能文档',
  targetType: 'smart',
  extensions: MARKDOWN_IMPORT_LIMITS.extensions,
  maxFileBytes: MARKDOWN_IMPORT_LIMITS.maxFileBytes,
  maxFilesPerImport: MARKDOWN_IMPORT_LIMITS.maxFiles,
  maxTotalBytesPerImport: MARKDOWN_IMPORT_LIMITS.maxTotalBytes,
}

export function getMarkdownSmartImportDefinition(): MarkdownSmartImportDefinition {
  return MARKDOWN_SMART_IMPORT_DEFINITION
}

/**
 * 导出文件名 = 文档列表中的 title（用户第 1 条确认），只做文件系统安全清洗。
 * title 已经带合法扩展名时不重复追加；危险字符统一换成下划线，避免下载路径注入。
 */
export function importedDocumentExportFileName(title: string, definition: ImportableDocumentDefinition): string {
  // eslint-disable-next-line no-control-regex -- 文件名清洗：有意过滤控制字符
  const safe = String(title || '').trim().replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/[. ]+$/g, '').slice(0, 180)
  const base = safe || '未命名文档'
  const alreadyHasExt = definition.extensions.some((ext) => base.toLowerCase().endsWith('.' + ext))
  return alreadyHasExt ? base : base + definition.exportExtension
}
