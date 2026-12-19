/**
 * 容器节点的「nodeId → 卡片文档 id」解析（纯函数，门禁可 esbuild 打包后真跑）。
 *
 * 【为什么需要】`card.html` 原地修改一张已有卡片时，模型手里往往只有 nodeId
 * （用户是「点选这个节点」再发问的），而写链路只认 documentId：
 *   - 传 documentId ⇒ `htmlcard.update`，原地覆盖载荷；
 *   - 只传 nodeId   ⇒ `htmlcard.create`，**新建一篇文档并追加一个同 id 节点**，
 *     原卡片一个字节都不动 —— 这就是「模型说改完了但节点没变」的根因。
 *
 * 因此这里提供唯一解析口径：节点存在、且它就是 HTML 卡片容器时，返回它绑定的
 * 文档 id，调用方据此改走 update。解析不到（节点不是卡片容器 / 没有绑定文档）
 * 一律返回 null，由调用方决定是新建还是报错，绝不猜。
 */

export interface HtmlCardTargetNode {
  id: string
  containerType?: string
  linkedDocumentIds?: readonly string[]
}

export interface HtmlCardTargetSnapshot {
  nodes: readonly HtmlCardTargetNode[]
}

/** 容器节点绑定的文档 id：取第一个非空 id（HTML 卡片容器只有一篇主文档）。 */
export function resolveContainerDocumentId(
  snapshot: HtmlCardTargetSnapshot | null | undefined,
  nodeId: string,
  containerType: string,
): string | null {
  if (!snapshot || typeof nodeId !== 'string' || !nodeId.trim()) return null
  const node = snapshot.nodes.find((item) => item?.id === nodeId)
  if (!node || node.containerType !== containerType) return null
  const documentId = (node.linkedDocumentIds ?? []).find(
    (id) => typeof id === 'string' && id.trim().length > 0,
  )
  return documentId ?? null
}

/** HTML 卡片专用快捷入口。 */
export function resolveHtmlCardDocumentId(
  snapshot: HtmlCardTargetSnapshot | null | undefined,
  nodeId: string,
): string | null {
  return resolveContainerDocumentId(snapshot, nodeId, 'htmlcard')
}

/** 节点是否已经存在（任何类型）：create 复用已存在 nodeId 会产出重复 id 记录。 */
export function snapshotHasNode(
  snapshot: HtmlCardTargetSnapshot | null | undefined,
  nodeId: string,
): boolean {
  if (!snapshot || typeof nodeId !== 'string' || !nodeId.trim()) return false
  return snapshot.nodes.some((item) => item?.id === nodeId)
}
