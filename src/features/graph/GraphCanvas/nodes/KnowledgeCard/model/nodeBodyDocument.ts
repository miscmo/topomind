/**
 * 「节点正文文档」的懒创建 / 复用。
 *
 * 设计取舍：不新增文档类型、不改主进程 manifest schema。主文档就是节点 _docs 里
 * 一篇普通 smart 文档，只是由 RoomGraphNode.primaryDocumentId 指出来，因此
 * AI 按 docId 引用、重命名、删除、附件路径、右栏切换这些既有链路全部可用。
 * 指针随 _graph.json 落盘，逻辑与 treeOrder / linkedDocuments 完全同构。
 *
 * 懒创建：节点第一次从右键菜单选择「编辑节点正文」时才确定主文档。已有顶层 smart 文档就复用第一篇，
 * 避免给历史节点凭空造空文档；一篇都没有才新建。
 */
import { publishTopoDocumentListChange } from '../../../../../../features/documents/services/topoDocumentListChangeBus'
import type { TopoDocumentManifestItem } from '../../../../../../core/storage'
import { resolveRoomChildRef } from '../../../../../../domain/graph/path-utils'
import { refreshNodeBodyPreview } from './nodeBodyPreviewStore'

interface NodeBodyStorage {
  listTopoDocuments: (cardPath: string) => Promise<TopoDocumentManifestItem[]>
  createTopoDocument: (
    cardPath: string,
    input: { type: 'smart'; title: string },
  ) => Promise<TopoDocumentManifestItem>
}

export interface EnsureNodeBodyOptions {
  cardPath: string
  /** 节点标题，用于新建文档的默认名 */
  title: string
  currentDocumentId: string | null
  storage: NodeBodyStorage
  /** 把最终 docId 写回 node.data（由调用方持有 graphStore，服务层不反向依赖） */
  onResolved: (documentId: string, created: boolean) => void | Promise<void>
}

export async function ensureNodeBodyDocumentId(options: EnsureNodeBodyOptions): Promise<string | null> {
  const { cardPath, title, currentDocumentId, storage, onResolved } = options
  if (!cardPath) return null

  let documents: TopoDocumentManifestItem[] = []
  try {
    documents = await storage.listTopoDocuments(cardPath)
  } catch {
    documents = []
  }

  // 指针仍指向现存文档：什么都不做，绝不重复建文档。
  if (currentDocumentId && documents.some((item) => item.id === currentDocumentId)) {
    return currentDocumentId
  }

  const reusable = documents.find((item) => item.type === 'smart' && !item.parentId)
  let documentId: string
  let created = false
  if (reusable) {
    documentId = reusable.id
  } else {
    try {
      const createdDocument = await storage.createTopoDocument(cardPath, {
        type: 'smart',
        title: `${title || '未命名节点'} · 正文`,
      })
      documentId = createdDocument.id
      created = true
    } catch {
      return null
    }
  }

  // 必须等落盘回调走完再返回 docId：否则右栏可能先打开、指针却还没进 _graph.json。
  await onResolved(documentId, created)
  // 右栏已打开时立刻重读文档树；未打开时由打开动作自己 load。
  publishTopoDocumentListChange(cardPath)
  // 懒创建可能发生在节点预览已经发起读盘之后：这里只请求一次重读，保留旧内容，
  // 绝不直接删缓存 —— 删了而不重读会把节点永久钉在「正在加载节点正文」。
  refreshNodeBodyPreview(documentId)
  return documentId
}

/** 与 useKnowledgeCardModel 的 cardPath 计算保持同源：查错目录会建出节点永远读不到的文档。 */
export interface NodeBodyNodeData {
  parent?: unknown
  cardRef?: unknown
  label?: unknown
  primaryDocumentId?: unknown
}

export function resolveNodeCardPath(nodeId: string, data: NodeBodyNodeData): string {
  const parent = typeof data.parent === 'string' ? data.parent : ''
  const cardRef = typeof data.cardRef === 'string' ? data.cardRef : nodeId
  return resolveRoomChildRef(parent, cardRef)
}

export interface EnsureNodeBodyForNodeOptions {
  nodeId: string
  data: NodeBodyNodeData
  storage: NodeBodyStorage
  /** 把最终 docId 写回 node.data 并落盘；调用方走 graph.setNodeBodyDocumentId */
  onResolved: (documentId: string, created: boolean) => void | Promise<void>
}

/**
 * 右键「编辑节点正文」的唯一入口（卡片默认只显示正文，不再放编辑按钮）。
 * 右键是首次创建时唯一可见的入口：卡片正文区（含其编辑按钮）只在指针已存在时渲染，
 * 不能把创建入口反过来藏进它里面。
 */
export async function ensureNodeBodyForNode(options: EnsureNodeBodyForNodeOptions): Promise<string | null> {
  const { nodeId, data, storage, onResolved } = options
  return ensureNodeBodyDocumentId({
    cardPath: resolveNodeCardPath(nodeId, data),
    title: typeof data.label === 'string' ? data.label : '',
    currentDocumentId: typeof data.primaryDocumentId === 'string' ? data.primaryDocumentId : null,
    storage,
    onResolved,
  })
}
