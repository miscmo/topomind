/**
 * document-id-service 伴生模块 · 常量与共享内部工具。
 *
 * 从 electron/services/document-id-service.js 拆出：常量是纯函数层与索引工厂
 * 的共同依赖，集中放这里避免入口与伴生模块互引成环；`isPlainObject` 等内部
 * 工具只给 parts 用，入口 barrel 不对外重导出。门禁读取宿主文件时由
 * scripts/lib/source-galaxy.mjs 自动拼接本目录。
 */
export const DOCUMENT_ID_PREFIX = 'doc_'
export const DOCUMENT_ID_PATTERN = /^doc_[0-9a-f]{32}$/
export const MAX_LINKED_DOCUMENTS = 8
export const DOCUMENT_EXTENSIONS = {
  smart: '.tdoc.json',
  mindmap: '.tmind.json',
  excalidraw: '.exdraw.json',
  cardspec: '.cardspec.json',
  image: '.timg.json',
  sketch: '.tsketch.json',
  htmlcard: '.thtmlcard.json',
  // compat：旧版 X6 流程图已退场，但必须继续被扫描/归一化/重映射，
  // 否则 tree.json 条目会被 reconcile 静默删除（磁盘文件仍在，索引却丢了）。
  flowchart: '.tflow.json',
}
export const TOPO_DOCUMENT_DIR = '_docs'
export const TOPO_DOCUMENT_MANIFEST = 'tree.json'
/** 文档双链的行内引用类型名，必须与渲染层 docLinkModel.ts 保持一致。 */
export const DOC_LINK_INLINE_TYPE = 'docLink'
/** 派生关系索引放在工作区根下，不进 kbs，避免被房间 / _docs 目录扫描误判。 */
export const DOCUMENT_RELATIONS_DIR = '.topomind'
export const DOCUMENT_RELATIONS_INDEX = 'doc-relations.json'
export const DOCUMENT_RELATIONS_VERSION = 1
/** 单次索引遍历的递归深度上限，与 countDocumentLinks 保持一致。 */
export const LINK_SCAN_MAX_DEPTH = 64
/** 节点内文档树的上溯深度上限，与渲染层 buildDocumentTree 的环保护同口径。 */
export const DOCUMENT_PATH_MAX_DEPTH = 64

export const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)
