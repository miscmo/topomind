/**
 * 落盘顺序字段 treeOrder 的唯一归一化规则源。
 * 单独成文件是为了让格式层（storage / mapper / normalizeGraphMeta）只依赖这个
 * 零依赖纯函数，不把 graphHierarchy / edgeRelations 拉进磁盘读写链路。
 *
 * 语义：treeOrder 是 _graph.json.children 上的持久化字段（老档兼容、AI 重排补丁
 * 仍会读写），绝不参与画布坐标计算；空白 / 脏值一律视为未排序。
 * 【2026-12-08】左侧节点结构页已下线，字段本身作为数据契约保留。
 */
export function normalizeTreeOrder(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
