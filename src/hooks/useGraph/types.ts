import type { KnowledgeEdge, KnowledgeNode } from '../../types'
import type { GraphMeta } from '../../core/storage'

export interface GraphState {
  nodes: KnowledgeNode[]
  edges: KnowledgeEdge[]
  loading: boolean
  selectedNode: KnowledgeNode | null
}

/**
 * 图操作层需要的存储能力端口。
 *
 * 真源放在 types.ts：原先定义在 graphOperations.ts，而 nodeCrudOperations 又需要
 * 它的类型，形成 graphOperations ↔ nodeCrudOperations 的静态循环。
 */
export interface StorageApi {
  saveGraphDebounced: (dirPath: string, buildMeta: () => GraphMeta, onSaved: (() => void) | undefined) => Promise<void>
  /** 仅视口（zoom/pan）轻量落盘：缩放结束等只改视口的保存走这条，避免整图重传。 */
  saveGraphViewportDebounced: (
    dirPath: string,
    buildViewport: () => { zoom: number; pan: { x: number; y: number } },
    buildMetaFallback: () => GraphMeta,
    onSaved: (() => void) | undefined,
  ) => Promise<void>
  hasPendingGraphSave: (dirPath: string) => boolean
  deleteCard: (cardPath: string, label?: string) => Promise<unknown>
  renameCard: (cardPath: string, newName: string) => Promise<unknown>
  flushGraphSave: (dirPath: string, buildMeta: () => GraphMeta, onFlush: (() => void) | undefined) => Promise<void>
  readLayout: (dirPath: string) => Promise<GraphMeta>
  writeLayout: (dirPath: string, meta: GraphMeta) => Promise<void>
}
