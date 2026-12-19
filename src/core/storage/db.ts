import { DB } from '../db-backend'
import type { AppConfigRecord, DBDocumentCandidate, UnifiedTreeLevel, DBRoomNodeTarget, DBNodeMoveOptions, TopoDocumentContent } from '../db-backend'
import type { StorageBackend, TopoDocumentCreateInput, TopoDocumentImportInput, TopoDocumentManifestItem, TopoDocumentMetaPatch, ImportedDocumentView, LocalMarkdownFileSelection, ReadLocalMarkdownFilesInput, MoveTopoDocumentToCardResult, MoveTopoNodesToRoomResult } from './service'
import type { CardInfo, GraphMeta } from '../../domain/graph/model'
import type { EdgeRelation, EdgeWeight, EdgeArrowShape, EdgeArrowPosition, KnowledgeNodeStyle, EdgeAnchor, GraphNodeKind, ContainerRef } from '../../types'
import { normalizeContainerRef } from '../../domain/graph/containerRef'
import { basenameRef, joinRefs, normalizeRef } from '../../domain/graph/path-utils'
import { normalizeEdgeAnchor } from '../../domain/graph/edgeAnchors'
import { normalizeCurveControl, type CurveControl } from '../../domain/graph/edgeCurve'
import { normalizeLinkedDocuments, type LinkedDocumentRef, type DocumentResolution } from '../../domain/graph/linkedDocuments'
import { normalizeEdgeRelationLabel, readEdgeRelationId } from '../../domain/graph/edgeRelations'
import { normalizeTreeOrder } from '../../domain/graph/treeOrder.ts'
import { normalizeCanvasGridSize, type CanvasGridSize } from '../../domain/graph/canvasGrid.ts'
import { normalizeNodeGroups, type NodeGroup } from '../../domain/graph/nodeGroups.ts'
import { createLayoutSnapshot, planLayoutPatch, type LayoutRoomSnapshot } from './layoutPatch'

interface DBGraphChild {
  name: string
  /** P1 schema：知识节点 / 画布形状节点，缺省 = knowledge */
  kind?: GraphNodeKind
  /** 容器载荷指针；必须写在双向 map 本体里，否则画面生效但重开丢失 */
  container?: ContainerRef
  x?: number
  y?: number
  width?: number
  height?: number
  widthMode?: 'auto' | 'manual'
  heightMode?: 'auto' | 'manual'
  style?: KnowledgeNodeStyle
  /** 全局节点样式模板引用；必须写在双向 map 本体里，否则画面生效但重开丢失 */
  templateId?: string
  emojis?: string[]
  /** 关联到别处已有文档；docId 为全库主键 */
  linkedDocuments?: LinkedDocumentRef[]
  /** 落盘同级顺序字段 */
  treeOrder?: number
  /** 节点正文文档（全库 docId）；必须写在双向 map 本体里，否则重开丢失 */
  primaryDocumentId?: string
  /** 显式落盘的直接父组；必须写在双向 map 本体里，否则编入后刷新即丢 */
  groupId?: string
}

interface DBGraphEdge {
  id: string
  source: string
  target: string
  relation?: EdgeRelation
  /** 本条连线的自定义关系名；读入时归一化，空值不落盘 */
  relationLabel?: string
  weight?: EdgeWeight
  lineMode?: 'smoothstep' | 'straight' | 'curve'
  lineStyle?: 'solid' | 'dashed'
  color?: string
  lineWidth?: number
  arrow?: boolean
  arrowSize?: number
  arrowShape?: EdgeArrowShape
  arrowPosition?: EdgeArrowPosition
  /** 曲线控制点（归一化 {u,v}），null/缺省=直线；仅 lineMode='curve' 时生效 */
  curveControl?: CurveControl | null
  /** 旧版单曲率系数，仅读入时兼容，写出时不再产生 */
  curveBend?: number | null
  sourceAnchor?: EdgeAnchor | null
  targetAnchor?: EdgeAnchor | null
  highlighted?: boolean
  faded?: boolean
}

interface DBGraphLike {
  edges?: DBGraphEdge[]
  children?: Record<string, DBGraphChild>
  zoom?: number | null
  pan?: { x: number; y: number } | null
  /** 房间级格子尺寸；写在该房间 _graph.json 顶层，v1/v2 分片都原样透传。 */
  grid?: CanvasGridSize | null
  /** 房间级组表（矩形是落盘真源）；同样在顶层，v2 索引原样透传，主进程无需改动。 */
  groups?: Record<string, NodeGroup> | null
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
  typeof value === 'object' && value !== null && !Array.isArray(value)
)

/** 与 normalizeGraphMeta 同规则：只放行已知枚举，未知值回落缺省 knowledge。 */
const normalizeNodeKind = (value: unknown): GraphNodeKind | undefined => (
  value === 'knowledge' || value === 'shape' || value === 'container' ? value : undefined
)

const toCardInfo = (parentCardPath: string, key: string, rawChild: unknown): CardInfo => {
  const child = isRecord(rawChild) ? rawChild : {}
  const rawName = child.name
  const childPath = parentCardPath && !key.startsWith(`${parentCardPath}/`)
    ? joinRefs(parentCardPath, key)
    : normalizeRef(key)
  const fallbackName = basenameRef(childPath) || key
  const safeName = (typeof rawName === 'string' && rawName.trim()) ? rawName.trim() : fallbackName

  return {
    ref: childPath,
    name: safeName,
    updatedAt: undefined,
  }
}

async function updateCardName(rootDir: string, cardPath: string, newName: string): Promise<void> {
  const parentPath = cardPath.includes('/') ? cardPath.slice(0, cardPath.lastIndexOf('/')) : ''
  const cardId = basenameRef(cardPath)
  const graph = await DB.readGraphMeta(rootDir, parentPath)
  const children = isRecord(graph.children) ? { ...graph.children } : {}

  const entry = children[cardId]
  if (isRecord(entry)) {
    children[cardId] = { ...entry, name: newName }
    await DB.writeGraphMeta(rootDir, parentPath, { ...graph, children })
  }
}

export function convertDBToGraph(raw: DBGraphLike, _roomRef = ''): GraphMeta {
  const children = raw.children ?? {}

  const nodes: GraphMeta['nodes'] = {}
  for (const [key, child] of Object.entries(children)) {
    const ref = normalizeRef(key)
    nodes[ref] = {
      id: ref,
      card: { ref, name: child.name, updatedAt: undefined },
      kind: normalizeNodeKind(child.kind),
      container: normalizeContainerRef(child.container),
      height: Number.isFinite(child.height) ? child.height as number : 52,
      width: Number.isFinite(child.width) ? child.width as number : 120,
      widthMode: child.widthMode === 'manual' ? 'manual' : (child.widthMode === 'auto' ? 'auto' : undefined),
      heightMode: child.heightMode === 'manual' ? 'manual' : (child.heightMode === 'auto' ? 'auto' : undefined),
      position: Number.isFinite(child.x) && Number.isFinite(child.y)
        ? { x: child.x as number, y: child.y as number }
        : undefined,
      style: child.style,
      templateId: typeof child.templateId === 'string' && child.templateId ? child.templateId : undefined,
      emojis: Array.isArray(child.emojis) ? child.emojis.filter((emoji): emoji is string => typeof emoji === 'string') : undefined,
      linkedDocuments: normalizeLinkedDocuments(child.linkedDocuments),
      treeOrder: normalizeTreeOrder(child.treeOrder),
      primaryDocumentId: typeof child.primaryDocumentId === 'string' ? child.primaryDocumentId : undefined,
      groupId: typeof child.groupId === 'string' && child.groupId ? child.groupId : undefined,
    }
  }

  const edges: Array<{
    id: string; source: CardInfo; target: CardInfo; relation: EdgeRelation; weight: EdgeWeight
  relationLabel?: string
  lineMode?: 'smoothstep' | 'straight' | 'curve'; lineStyle?: 'solid' | 'dashed'
  color?: string; lineWidth?: number; arrow?: boolean; arrowSize?: number; arrowShape?: EdgeArrowShape; arrowPosition?: EdgeArrowPosition
  curveControl?: CurveControl | null; sourceAnchor?: EdgeAnchor | null; targetAnchor?: EdgeAnchor | null
  highlighted?: boolean; faded?: boolean
  }> = (raw.edges ?? []).map(e => ({
    id: e.id,
    source: { ref: normalizeRef(e.source), name: '', updatedAt: undefined },
    target: { ref: normalizeRef(e.target), name: '', updatedAt: undefined },
    relation: readEdgeRelationId(e.relation),
    relationLabel: normalizeEdgeRelationLabel(e.relationLabel),
    weight: e.weight ?? 'minor',
    lineMode: e.lineMode,
    lineStyle: e.lineStyle,
    color: e.color,
    lineWidth: e.lineWidth,
    arrow: e.arrow,
    arrowSize: e.arrowSize,
    arrowShape: e.arrowShape,
    arrowPosition: e.arrowPosition,
    curveControl: normalizeCurveControl(e.curveControl, e.curveBend),
    sourceAnchor: normalizeEdgeAnchor(e.sourceAnchor),
    targetAnchor: normalizeEdgeAnchor(e.targetAnchor),
    highlighted: e.highlighted,
    faded: e.faded,
  }))

  return {
    nodes,
    edges,
    viewport: {
      zoom: (typeof raw.zoom === 'number' && Number.isFinite(raw.zoom)) ? raw.zoom : 1,
      pan: (raw.pan && typeof raw.pan === 'object' && Number.isFinite(raw.pan.x) && Number.isFinite(raw.pan.y))
        ? raw.pan
        : { x: 0, y: 0 },
    },
    grid: normalizeCanvasGridSize(raw.grid),
    groups: normalizeNodeGroups(raw.groups),
  }
}

export function convertGraphToDB(meta: GraphMeta, _roomRef = ''): {
  children?: Record<string, DBGraphChild>
  edges?: Array<{
    id: string; source: string; target: string; relation: EdgeRelation; weight: EdgeWeight
  relationLabel?: string
  lineMode?: 'smoothstep' | 'straight' | 'curve'; lineStyle?: 'solid' | 'dashed'
    color?: string; lineWidth?: number; arrow?: boolean; arrowSize?: number; arrowShape?: EdgeArrowShape; arrowPosition?: EdgeArrowPosition
    curveControl?: CurveControl | null; sourceAnchor?: EdgeAnchor | null; targetAnchor?: EdgeAnchor | null
    highlighted?: boolean; faded?: boolean
  }>
  zoom?: number; pan?: { x: number; y: number }
  grid?: CanvasGridSize
  groups?: Record<string, NodeGroup>
} {
  const children: Record<string, DBGraphChild> = {}
  for (const node of Object.values(meta.nodes)) {
    const ref = normalizeRef(node.card?.ref || node.id)
    const key = ref || basenameRef(node.id) || node.id
    children[key] = {
      name: node.card.name,
      // P1：kind 必须写在 map 本体里。历史上只在返回类型加字段、漏写 map，
      // 结果画面生效但 _graph.json 从来没有该值，重开知识库全部复位。
      kind: normalizeNodeKind(node.kind),
      // 必须写在 map 本体里：历史上只在返回类型加字段，画面生效但从未落盘。
      container: normalizeContainerRef(node.container),
      x: node.position?.x,
      y: node.position?.y,
      width: node.width,
      height: node.height,
      widthMode: node.widthMode,
      heightMode: node.heightMode,
      style: node.style,
      // 模板引用必须写在 map 本体里：历史上只在返回类型加字段、
      // 画面生效但 _graph.json 从来没有该值，重开知识库全部复位。
      templateId: node.templateId,
      emojis: node.emojis,
      // 必须写在 map 本体里：历史上只在返回类型加字段，画面生效但从未落盘。
      linkedDocuments: normalizeLinkedDocuments(node.linkedDocuments),
      treeOrder: normalizeTreeOrder(node.treeOrder),
      primaryDocumentId: node.primaryDocumentId,
      groupId: node.groupId,
    }
  }

  return {
    children,
    edges: meta.edges.map(e => ({
      id: e.id,
      source: normalizeRef(e.source.ref),
      target: normalizeRef(e.target.ref),
      relation: e.relation,
      relationLabel: normalizeEdgeRelationLabel(e.relationLabel),
      weight: e.weight,
      lineMode: e.lineMode,
      lineStyle: e.lineStyle,
      color: e.color,
      lineWidth: e.lineWidth,
      arrow: e.arrow,
      arrowSize: e.arrowSize,
      arrowShape: e.arrowShape,
      arrowPosition: e.arrowPosition,
      // null 用 undefined 表示：JSON.stringify 会直接省略该键，避免每条边都写
      // 一个 "curveControl": null 白白撑大 _graph.json（万级边时尤其明显）。
      // 读入侧 normalizeCurveControl(undefined) 仍回落为 null，语义不变。
      curveControl: normalizeCurveControl(e.curveControl) ?? undefined,
      sourceAnchor: normalizeEdgeAnchor(e.sourceAnchor),
      targetAnchor: normalizeEdgeAnchor(e.targetAnchor),
      highlighted: e.highlighted,
      faded: e.faded,
    })),
    zoom: meta.viewport.zoom,
    pan: meta.viewport.pan,
    // 房间级格子尺寸必须写在 map 本体里：只在返回类型加字段会「画面生效、刷新即丢」。
    grid: normalizeCanvasGridSize(meta.grid),
    // 组表同理：v2 索引会原样透传这个顶层字段，主进程无需感知。
    groups: meta.groups,
  }
}

export function createDbStorageBackend(getRootDir: () => string | null): StorageBackend {
  const requireRootDir = () => {
    const rootDir = getRootDir()
    if (!rootDir) throw new Error('未选择工作目录')
    return rootDir
  }

  // 每房间「上次成功落盘的 DB 载荷」快照：写盘前与本次载荷做结构化对比，
  // 只把变化/新增节点、删除 id、变化边传给主进程（增量保存）。
  // 绕过 writeLayout 直接改 nodes/edges/rooms 的操作后必须清空，下一次保存自动回退全量写。
  const layoutSnapshots = new Map<string, LayoutRoomSnapshot>()
  const LAYOUT_SNAPSHOT_LIMIT = 24
  const layoutSnapshotKey = (rootDir: string, roomPath: string) => `${rootDir}\u0000${roomPath}`
  const rememberLayoutSnapshot = (rootDir: string, roomPath: string, payload: Parameters<typeof createLayoutSnapshot>[0]) => {
    const key = layoutSnapshotKey(rootDir, roomPath)
    layoutSnapshots.delete(key)
    layoutSnapshots.set(key, createLayoutSnapshot(payload))
    while (layoutSnapshots.size > LAYOUT_SNAPSHOT_LIMIT) {
      const oldest = layoutSnapshots.keys().next().value
      if (oldest === undefined) break
      layoutSnapshots.delete(oldest)
    }
  }
  const invalidateLayoutSnapshots = () => {
    layoutSnapshots.clear()
  }

  return {
    createVault: async (dirPath: string): Promise<void> => {
      const result = await DB.createWorkDir(dirPath)
      if (!result.valid) {
        throw new Error(result.error || '创建工作目录失败')
      }
    },

    isValidVault: async (dirPath: string) => {
      try {
        const result = await DB.isValidWorkDir(dirPath)
        return { valid: result.valid, error: result.error }
      } catch {
        return { valid: false, error: '工作目录校验失败' }
      }
    },

    listKBs: async () => {
      return DB.listKBs(requireRootDir())
    },

    listTrashKBs: async () => {
      return DB.listTrashKBs(requireRootDir())
    },

    restoreTrashKB: async (trashName: string) => {
      const restored = await DB.restoreTrashKB(requireRootDir(), trashName)
      invalidateLayoutSnapshots()
      return restored
    },

    clearTrashKBs: async () => {
      await DB.clearTrashKBs(requireRootDir())
      invalidateLayoutSnapshots()
    },

    listAllTrashItems: async () => {
      return DB.listAllTrashItems(requireRootDir())
    },

    restoreGlobalTrashItem: async (category: string, trashName: string) => {
      const restored = await DB.restoreGlobalTrashItem(requireRootDir(), category, trashName)
      invalidateLayoutSnapshots()
      return restored
    },

    clearAllTrashItems: async () => {
      await DB.clearAllTrashItems(requireRootDir())
      invalidateLayoutSnapshots()
    },

    createKB: async (name: string): Promise<void> => {
      await DB.createKbsDir(requireRootDir(), name)
    },

    deleteKB: async (kbPath: string): Promise<void> => {
      await DB.deleteKbsDir(requireRootDir(), kbPath)
      invalidateLayoutSnapshots()
    },

    renameKB: async (kbPath: string, newName: string): Promise<void> => {
      await DB.renameKB(requireRootDir(), kbPath, newName)
      invalidateLayoutSnapshots()
    },

    listCards: async (parentCardPath: string): Promise<CardInfo[]> => {
      const children = await DB.readCardChildren(requireRootDir(), parentCardPath)
      return Object.entries(children)
        .map(([key, child]) => toCardInfo(parentCardPath, key, child))
        .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN'))
    },

    deleteCard: async (cardPath: string, label?: string): Promise<void> => {
      await DB.deleteKbsDir(requireRootDir(), cardPath, { label })
      invalidateLayoutSnapshots()
    },

    renameCard: async (cardPath: string, newName: string): Promise<void> => {
      await updateCardName(requireRootDir(), cardPath, newName)
      invalidateLayoutSnapshots()
    },

    readLayout: async (roomPath: string): Promise<GraphMeta> => {
      try {
        const raw = await DB.readGraphMeta(requireRootDir(), roomPath)
        return convertDBToGraph(
          raw as Parameters<typeof convertDBToGraph>[0],
          roomPath
        )
      } catch {
        return { nodes: {}, edges: [], viewport: { zoom: 1, pan: { x: 0, y: 0 } } }
      }
    },

    readRoomNodeSummaries: async (roomPaths) => {
      return DB.readRoomNodeSummaries(requireRootDir(), roomPaths)
    },

    writeLayout: async (roomPath: string, meta: GraphMeta): Promise<void> => {
      const rootDir = requireRootDir()
      const converted = convertGraphToDB(meta, roomPath)
      const payload = converted as Parameters<typeof DB.writeGraphMeta>[2]
      const snapshotKey = layoutSnapshotKey(rootDir, roomPath)
      const plan = planLayoutPatch(layoutSnapshots.get(snapshotKey), payload)
      if (plan) {
        // 只传变化项：主进程跳过整图节点/边读取，IPC 也不再克隆 2MB 级整图载荷。
        const patchPayload = {
          zoom: converted.zoom,
          pan: converted.pan,
          grid: converted.grid,
          groups: converted.groups,
          patch: true,
          ...(plan.children ? { children: plan.children } : {}),
          ...(plan.removedChildren.length ? { removedChildren: plan.removedChildren } : {}),
          ...(plan.edges ? { edges: plan.edges } : {}),
          ...(plan.changedEdges ? { changedEdges: plan.changedEdges } : {}),
          ...(plan.removedEdgeIds.length ? { removedEdgeIds: plan.removedEdgeIds } : {}),
          baseChildCount: plan.baseChildCount,
          baseEdgeCount: plan.baseEdgeCount,
          childCount: plan.childCount,
        } as Parameters<typeof DB.writeGraphMeta>[2]
        try {
          await DB.writeGraphMeta(rootDir, roomPath, patchPayload)
        } catch {
          // 主进程基线校验失败（房间被其他入口改过）或后端不识别增量载荷：
          // 丢掉旧快照，用本次全量载荷重试一次，成功后重建快照。
          layoutSnapshots.delete(snapshotKey)
          await DB.writeGraphMeta(rootDir, roomPath, payload)
        }
        rememberLayoutSnapshot(rootDir, roomPath, payload)
        return
      }
      await DB.writeGraphMeta(rootDir, roomPath, payload)
      rememberLayoutSnapshot(rootDir, roomPath, payload)
    },

    writeRoomViewport: async (roomPath, viewport): Promise<void> => {
      await DB.writeRoomViewport(requireRootDir(), roomPath, viewport)
    },

    backupRoomGraph: async (roomPath: string): Promise<string> => {
      return DB.backupRoomGraph(requireRootDir(), roomPath)
    },

    listDocumentCandidates: async (): Promise<DBDocumentCandidate[]> => {
      return DB.listDocumentCandidates(requireRootDir())
    },

    listUnifiedTreeLevel: async (parentKey: string): Promise<UnifiedTreeLevel> => {
      return DB.listUnifiedTreeLevel(requireRootDir(), parentKey)
    },

    searchUnifiedDocuments: async (query: string, options?: { limit?: number; force?: boolean }): Promise<DBDocumentCandidate[]> => {
      return DB.searchUnifiedDocuments(requireRootDir(), query, options)
    },

    resolveUnifiedDocumentPath: async (docId: string): Promise<string[]> => {
      return DB.resolveUnifiedDocumentPath(requireRootDir(), docId)
    },

    resolveDocumentById: async (docId: string, cardRef?: string): Promise<DocumentResolution> => {
      return DB.resolveDocumentById(requireRootDir(), docId, cardRef)
    },

    updateNodeLinkedDocuments: async (nodePath: string, links: LinkedDocumentRef[]): Promise<LinkedDocumentRef[]> => {
      const updated = await DB.updateNodeLinkedDocuments(requireRootDir(), nodePath, links)
      invalidateLayoutSnapshots()
      return updated
    },

    listDocumentBacklinks: async (docId: string) => {
      return DB.listDocumentBacklinks(requireRootDir(), docId)
    },

    listDocumentRelations: async (docId: string, force?: boolean) => {
      return DB.listDocumentRelations(requireRootDir(), docId, force)
    },

    listTopoDocuments: async (cardPath: string): Promise<TopoDocumentManifestItem[]> => {
      return DB.listTopoDocuments(requireRootDir(), cardPath)
    },

    createTopoDocument: async (cardPath: string, input: TopoDocumentCreateInput): Promise<TopoDocumentManifestItem> => {
      return DB.createTopoDocument(requireRootDir(), cardPath, input)
    },

    importLocalDocuments: async (cardPath: string, input: TopoDocumentImportInput): Promise<TopoDocumentManifestItem[]> => {
      return DB.importLocalDocuments(requireRootDir(), cardPath, input)
    },

    readImportedDocument: async (cardPath: string, documentId: string): Promise<ImportedDocumentView> => {
      return DB.readImportedDocument(requireRootDir(), cardPath, documentId)
    },

    readLocalMarkdownFiles: async (cardPath: string, input: ReadLocalMarkdownFilesInput): Promise<LocalMarkdownFileSelection> => {
      return DB.readLocalMarkdownFiles(requireRootDir(), cardPath, input)
    },

    readTopoDocument: async (cardPath: string, documentId: string): Promise<TopoDocumentContent> => {
      return DB.readTopoDocument(requireRootDir(), cardPath, documentId)
    },

    writeTopoDocument: async (cardPath: string, documentId: string, content: TopoDocumentContent): Promise<void> => {
      await DB.writeTopoDocument(requireRootDir(), cardPath, documentId, content)
    },

    renameTopoDocument: async (cardPath: string, documentId: string, title: string): Promise<TopoDocumentManifestItem> => {
      return DB.renameTopoDocument(requireRootDir(), cardPath, documentId, title)
    },

    updateTopoDocumentMeta: async (cardPath: string, documentId: string, patch: TopoDocumentMetaPatch): Promise<TopoDocumentManifestItem> => {
      return DB.updateTopoDocumentMeta(requireRootDir(), cardPath, documentId, patch)
    },

    deleteTopoDocument: async (cardPath: string, documentId: string): Promise<void> => {
      await DB.deleteTopoDocument(requireRootDir(), cardPath, documentId)
    },

    listTrashTopoDocuments: async (cardPath: string) => {
      return DB.listTrashTopoDocuments(requireRootDir(), cardPath)
    },

    resolveCardAssetUrl: async (cardPath: string, relPath: string): Promise<string | null> => {
      return DB.resolveCardAssetUrl(requireRootDir(), cardPath, relPath)
    },

    importCardAsset: async (cardPath: string): Promise<{ src: string } | null> => {
      return DB.importCardAsset(requireRootDir(), cardPath)
    },

    importImageAsset: async (cardPath: string): Promise<{ src: string } | null> => {
      return DB.importImageAsset(requireRootDir(), cardPath)
    },

    restoreTrashTopoDocument: async (cardPath: string, trashName: string) => {
      return DB.restoreTrashTopoDocument(requireRootDir(), cardPath, trashName)
    },

    clearTrashTopoDocuments: async (cardPath: string) => {
      await DB.clearTrashTopoDocuments(requireRootDir(), cardPath)
    },

    moveTopoDocument: async (cardPath: string, documentId: string, newParentId: string | null, newSortOrder: number): Promise<TopoDocumentManifestItem> => {
      return DB.moveTopoDocument(requireRootDir(), cardPath, documentId, newParentId, newSortOrder)
    },

    moveTopoDocumentToCard: async (cardPath: string, documentId: string, targetCardPath: string): Promise<MoveTopoDocumentToCardResult> => {
      return DB.moveTopoDocumentToCard(requireRootDir(), cardPath, documentId, targetCardPath)
    },

    moveTopoNodesToRoom: async (sourceRoomPath: string, nodeIds: string[], targetRoomPath: string, options?: DBNodeMoveOptions): Promise<MoveTopoNodesToRoomResult> => {
      const result = await DB.moveTopoNodesToRoom(requireRootDir(), sourceRoomPath, nodeIds, targetRoomPath, options)
      invalidateLayoutSnapshots()
      return result
    },

    listRoomNodeTargets: async (): Promise<DBRoomNodeTarget[]> => {
      return DB.listRoomNodeTargets(requireRootDir())
    },

    repairTopoDocuments: async (cardPath: string) => {
      return DB.repairTopoDocuments(requireRootDir(), cardPath)
    },

    exportTopoDocument: async (cardPath: string, documentId: string) => {
      return DB.exportTopoDocument(requireRootDir(), cardPath, documentId)
    },

    openTopoDocumentFolder: async (cardPath: string, documentId: string) => {
      return DB.openTopoDocumentFolder(requireRootDir(), cardPath, documentId)
    },

    listAttachments: async (cardPath: string) => {
      return DB.listAttachments(requireRootDir(), cardPath)
    },

    importAttachment: async (cardPath: string, sourceFilePath: string, targetFileName?: string) => {
      return DB.importAttachment(requireRootDir(), cardPath, sourceFilePath, targetFileName)
    },

    deleteAttachment: async (cardPath: string, attachmentName: string) => {
      await DB.deleteAttachment(requireRootDir(), cardPath, attachmentName)
    },

    listTrashAttachments: async (cardPath: string) => {
      return DB.listTrashAttachments(requireRootDir(), cardPath)
    },

    restoreTrashAttachment: async (cardPath: string, trashName: string) => {
      return DB.restoreTrashAttachment(requireRootDir(), cardPath, trashName)
    },

    clearTrashAttachments: async (cardPath: string) => {
      await DB.clearTrashAttachments(requireRootDir(), cardPath)
    },

    openAttachment: async (cardPath: string, attachmentRef: string) => {
      return DB.openAttachment(requireRootDir(), cardPath, attachmentRef)
    },

    showAttachmentInFolder: async (cardPath: string, attachmentRef: string) => {
      return DB.showAttachmentInFolder(requireRootDir(), cardPath, attachmentRef)
    },

    getAttachmentAbsoluteUrl: async (cardPath: string, attachmentRef: string, canonical?: boolean) => {
      return DB.getAttachmentAbsoluteUrl(requireRootDir(), cardPath, attachmentRef, canonical)
    },

    writeAttachmentBase64: async (cardPath: string, fileName: string, mimeType: string, base64: string) => {
      return DB.writeAttachmentBase64(requireRootDir(), cardPath, fileName, mimeType, base64)
    },

    downloadAttachment: async (cardPath: string, url: string, targetFileName?: string) => {
      return DB.downloadAttachment(requireRootDir(), cardPath, url, targetFileName)
    },

    readAttachmentDataUrl: async (cardPath: string, attachmentRef: string) => {
      return DB.readAttachmentDataUrl(requireRootDir(), cardPath, attachmentRef)
    },

    readConfig: () => {
      return DB.readAppConfig(requireRootDir())
    },

    writeConfig: async (content: AppConfigRecord) => {
      // 必须走主进程合并写入：normalizeConfig 只认识渲染层自己的字段白名单，
      // 整体覆盖会把主进程独占的 storage 段（COS 桶/地域等）从 _config.json 抹掉，
      // 表现为每次重启后 COS 配置丢失。合并写入还能避开 30s 陈旧缓存的回写竞态。
      await DB.patchAppConfig(requireRootDir(), content)
    },
  }
}
