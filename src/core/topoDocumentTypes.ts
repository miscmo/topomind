/**
 * TopoMind 文档类型唯一规则源。
 *
 * 两层概念刻意分开：
 * - TOPO_DOCUMENT_TYPES：落盘/校验类型全集，供 storage 创建校验、扩展名表、导入重映射使用。
 * - TOPO_PANEL_DOCUMENT_TYPES：右栏「可见 surface」。容器载荷（excalidraw、cardspec、image）与已退场的
 *   compat 类型（flowchart）都不在这里，因此不会出现在新建菜单与文档树中。
 * - TOPO_IMPORTABLE_DOCUMENT_TYPES：从本地导入的只读文档（html 起步，后续 pdf 等）。
 *   只走导入链路，不进新建菜单、不能由编辑器写入；树里可见、按普通文档管理。
 *
 * 联合类型定义在 `src/shared/ipc/db-types.ts`（IPC 契约共用），这里用
 * `satisfies readonly TopoDocumentType[]` 保持运行时数组与联合的编译期一致。
 *
 * 旧 `.tflow.json` 只在主进程 electron/file-service.js 保留为「只索引不渲染」的 compat 类型，
 * 不进渲染层枚举，保证 tree.json 条目不被 normalize/reconcile 静默删除。
 */
import type { TopoDocumentType, TopoImportableDocumentType } from '../shared/ipc/db-types'

export type { TopoDocumentType, TopoImportableDocumentType } from '../shared/ipc/db-types'

export const TOPO_DOCUMENT_TYPES = ['smart', 'mindmap', 'excalidraw', 'cardspec', 'image', 'html', 'sketch', 'htmlcard'] as const satisfies readonly TopoDocumentType[]

export function isTopoDocumentType(type: unknown): type is TopoDocumentType {
  return typeof type === 'string' && (TOPO_DOCUMENT_TYPES as readonly string[]).includes(type)
}

/** 右栏新建菜单与文档树只认这些类型。 */
export const TOPO_PANEL_DOCUMENT_TYPES = ['smart', 'mindmap'] as const

export type TopoPanelDocumentType = typeof TOPO_PANEL_DOCUMENT_TYPES[number]

export function isPanelDocumentType(type: unknown): type is TopoPanelDocumentType {
  return typeof type === 'string' && (TOPO_PANEL_DOCUMENT_TYPES as readonly string[]).includes(type)
}

/**
 * 导入型文档（只读阅读）。这是「文档 = 元数据 + 载荷文件」框架的扩展点：
 * 新增一种格式时在这里登记类型，再补导入定义与阅读器即可，列表 / 菜单 / 管理主链路不动。
 */
export const TOPO_IMPORTABLE_DOCUMENT_TYPES = ['html'] as const satisfies readonly TopoImportableDocumentType[]

export function isImportableDocumentType(type: unknown): type is TopoImportableDocumentType {
  return typeof type === 'string' && (TOPO_IMPORTABLE_DOCUMENT_TYPES as readonly string[]).includes(type)
}
