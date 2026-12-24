/**
 * features/documents 公共契约出口。
 *
 * 跨 feature（graph 的节点/容器渲染、LinkDocumentDialog 等）只允许从这里引用：
 *  - 文档类型定义（各 *DocumentTypes）
 *  - 跨 feature 写入/列表变更总线（documentExternalWriteBus / topoDocumentListChangeBus）
 *  - 文档树入口（unifiedTree）与文档预览静态渲染（smartDocumentStaticHtml / editorLayout）
 *
 * 禁止直接引用内部子目录（unifiedTree/*、*Document/*Types、services/*）。
 * 本文件只做重导出，不引入新的状态或组件逻辑。
 */
export * from './types/documentTypes'
export * from './CardSpecDocument/cardSpecTypes'
export * from './ExcalidrawDocument/excalidrawDocumentTypes'
export * from './ExcalidrawDocument/excalidrawTheme'
export * from './HtmlCardDocument/htmlCardDocumentTypes'
export * from './HtmlCardDocument/htmlCardSourcePanelStore'
export * from './ImageDocument/imageDocumentTypes'
export * from './SketchDocument/sketchDocumentTypes'
export * from './services/documentExternalWriteBus'
export * from './services/topoDocumentListChangeBus'
export * from './model/editorDragWidthFreeze'
export * from './SmartDocumentEditor/editorLayout'
export * from './SmartDocumentEditor/smartDocumentStaticHtml'
export * from './SmartDocumentEditor/smartDocumentTypes'
export * from './SmartDocumentEditor/docLinkBridge'
export * from './unifiedTree/createStorageTreeDataSource'
export * from './unifiedTree/DocumentCandidateRow'
export * from './unifiedTree/UnifiedTreeView'
export * from './unifiedTree/useUnifiedTree'
export * from './unifiedTree/useUnifiedTreeSearch'
