/**
 * 节点编组的唯一规则源（纯领域层，零 import，可被 esbuild 打包真跑）。
 *
 * 【心智模型 2026-12-11 三次修订】**矩形与归属都是落盘真源，互不派生**：
 *   - 组表只存「名字 + 整格矩形 + 边框样式 + 父组 id + header 显隐」；
 *   - 节点存 `groupId`（单父），组存 `parentGroupId`（单父）—— 组在归属语义上就是一个节点；
 *   - 归属只在三种**显式用户动作**下写入：编组动作 / 组内新建 / 从组外完整拖入；
 *     拖出（含跨组）是对称的显式解除。移动组、拉框扩缩、缩放、撤销、区域平移等
 *     一切几何变化**只读不写**归属，绝不「谁在框里谁就是成员」；
 *   - 嵌套 = 显式父子链，不再由矩形包含推出；因此必须做环检测（归一化 + 写入前）。
 *
 * 【为什么不再让成员纯派生】上一版「成员 = 完全落在矩形内」让任何改变矩形的操作
 * 都在隐式改写成员集合：拖组扫过一个节点、拉框扩大一圈都会把它无声编入组，
 * 用户既无法预期也无法表达「我只是想挪一下组」。显式归属把成员变更变成可预期、
 * 可撤销的用户动作。代价是多一份落盘真相，靠归一化、环检测与写入闸门保证一致。
 *
 * 【为什么存格数不存像素】与节点同一条「格数不变」契约：改房间格子尺寸时组的格矩形
 * 含义不变，只换算像素。
 */
export const NODE_GROUP_ID_PREFIX = 'grp-'
export const DEFAULT_NODE_GROUP_NAME = '未命名组'
/**
 * 「编组」/ resize 最小框相对成员包围盒外扩的格数：**0 = 零留白**。
 * 组框恰好等于成员占格的并集外廓，不多占一圈画布空间，也不会把邻近节点圈进来。
 */
export const NODE_GROUP_FRAME_PADDING_CELLS = 0
export const DEFAULT_NODE_GROUP_FRAME_STYLE = 'double'
export const NODE_GROUP_FRAME_STYLES = ['double', 'solid'] as const
export const NODE_GROUP_FRAME_STYLE_LABELS: Record<string, string> = {
  double: '双线',
  solid: '单线',
}
/** 边框带（外沿到内沿的总厚度，世界像素）：渲染可用厚度的上界。 */
export const NODE_GROUP_FRAME_BAND = 8
export const NODE_GROUP_FRAME_DOUBLE_GAP = 3
export const NODE_GROUP_FRAME_OUTER_WIDTH = 1
export const NODE_GROUP_FRAME_INNER_WIDTH = 1.5
/**
 * 组框直角口径（世界像素）：**0 = 直角**，组外线 / 内线 / 蒙版 / 拖入高亮 / 淡色面 /
 * 角手柄统一消费这一个常量。零留白后组框恰好压在成员最外侧格线上，圆角会让四角
 * 从格线上缩回去、露出方角底色并与格线错位，所以边框必须是直角。
 */
export const NODE_GROUP_FRAME_RADIUS_PX = 0

export interface GroupCellRect {
  col: number
  row: number
  columns: number
  rows: number
}

export interface NodeGroup {
  id: string
  name: string
  /** 落盘真源：组的矩形。 */
  frame: GroupCellRect
  /**
   * 边框样式 id；**只在显式设置时落盘**，缺省 = 跟随全局「编组样式」模板
   * （见 domain/style/groupStyleTemplate）。脏值一律丢弃（等价于跟随模板）。
   */
  frameStyle?: string
  /** 落盘真源：本组的直接父组。组在归属语义上就是一个节点，与 node.groupId 同口径。 */
  parentGroupId?: string
  /**
   * 组 header 是否常驻（与节点 `data.nodeStyle.showNodeTitle` 同语义）：
   * 缺省 / true = 常驻显示；**只有显式 false 才隐藏**，隐藏后回到「指针进组 / 已选中 /
   * 按住 Space 才浮出」的临时态。字段刻意只在 false 时落盘，缺省不写。
   */
  showHeader?: boolean
}

/** 组 header 是否常驻：缺省即常驻，只有显式 false 才隐藏。 */
export function isGroupHeaderPinned(group: Pick<NodeGroup, 'showHeader'>): boolean {
  return group.showHeader !== false
}

/** 只需宽高两个数：本文件刻意不 import canvasGrid，保持零依赖可单独打包。 */
export interface GridSizeLike {
  width: number
  height: number
}

/** 节点只需位置、尺寸与归属；口径与 mirrorSelection / cellRegionShift 一致。 */
export interface GroupNodeLike {
  id: string
  position: { x: number; y: number }
  /** 显式落盘的直接父组；undefined / null = 不属于任何组。 */
  groupId?: string | null
  width?: number | null
  height?: number | null
  measured?: { width?: number | null; height?: number | null } | null
  initialWidth?: number | null
  initialHeight?: number | null
}

export interface GroupPixelRect {
  x: number
  y: number
  width: number
  height: number
}

// ───────────────────────── 选择层级：落点 → 组（纯几何） ─────────────────────────

/** 矩形 → 像素矩形（画框 / 命中判定用）。 */
export function groupFramePixels(frame: GroupCellRect, grid: GridSizeLike): GroupPixelRect {
  return {
    x: frame.col * grid.width,
    y: frame.row * grid.height,
    width: frame.columns * grid.width,
    height: frame.rows * grid.height,
  }
}

/**
 * 落盘 frame → **显示框**（格矩形，纯派生，零落盘）。
 *
 * 【2026-12-17 方案 3】组标题从「框外」搬进「框内」：显示框 = 落盘 frame **向上扩 headerRows 行**，
 * 标题画在显示框顶部那一段里。**落盘 frame 语义一个字都没变**（仍是成员包围盒、零留白、
 * 不参与归属判定的口径完全不变），所以零数据迁移、拖动 / 拉框的 row 下限钳制数值也不变
 * —— 那两行本来就是为了给标题留位置，现在只是从「框外」变成「框内」。
 *
 * 【为什么 row 不够就不扩】`frame.row < headerRows` ⇒ 上方放不下整条标题，
 * 显示框退回落盘 frame（标题仍走 `planGroupHeaderPlacement` 的 `below` 兜底）。
 * 绝不为了凑标题行数把框往上推到负 row：负坐标会被画布左上角裁掉且永远滚不到。
 * 整格前提下 `frame.row >= headerRows` 与 `planGroupHeaderPlacement(...) === 'above'` 恒等价，
 * 两个真源不会分叉。
 */
export function planGroupDisplayFrame(frame: GroupCellRect, headerRows: number): GroupCellRect {
  if (!Number.isFinite(headerRows) || headerRows <= 0) return frame
  if (frame.row < headerRows) return frame
  return {
    col: frame.col,
    row: frame.row - headerRows,
    columns: frame.columns,
    rows: frame.rows + headerRows,
  }
}

/**
 * 落点属于哪个组：**显示框完全包含该点**的组里取面积最小的（最内层）。
 * 这是「组选择层级」的唯一几何真源，与成员归属**无关**：它只决定选中哪个组，
 * 绝不写入任何归属关系。与内容密度、缩放倍率全都无关。
 *
 * `headerRows` 缺省 0 = 按落盘 frame 判定（老调用点与门禁真跑断言口径不变）；
 * 渲染 / 手势 / hover 传 `planGroupHeaderMinRow(...)`，让标题行也算「组的一部分」。
 */
export function resolveGroupAtPoint(
  point: { x: number; y: number },
  groups: Readonly<Record<string, NodeGroup>>,
  grid: GridSizeLike,
  headerRows = 0,
): string | undefined {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return undefined
  let bestId: string | undefined
  let bestArea = Infinity
  for (const group of Object.values(groups)) {
    const display = planGroupDisplayFrame(group.frame, headerRows)
    const rect = groupFramePixels(display, grid)
    if (point.x < rect.x || point.x > rect.x + rect.width) continue
    if (point.y < rect.y || point.y > rect.y + rect.height) continue
    const area = cellArea(display)
    if (area < bestArea || (area === bestArea && bestId !== undefined && group.id < bestId)) {
      bestArea = area
      bestId = group.id
    }
  }
  return bestId
}

/** 点是否落在某个组的显示框内（组选中模态的「组内任意位置」判定）。 */
export function isPointInsideGroup(
  point: { x: number; y: number },
  group: NodeGroup,
  grid: GridSizeLike,
  headerRows = 0,
): boolean {
  const rect = groupFramePixels(planGroupDisplayFrame(group.frame, headerRows), grid)
  return point.x >= rect.x && point.x <= rect.x + rect.width
    && point.y >= rect.y && point.y <= rect.y + rect.height
}

// ───────────────────────── 归一化 ─────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function toCellIndex(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.max(0, Math.round(value))
}

function toCellSpan(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const rounded = Math.round(value)
  return rounded >= 1 ? rounded : null
}

export function normalizeNodeGroupFrameStyle(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_NODE_GROUP_FRAME_STYLE
  const trimmed = value.trim()
  return (NODE_GROUP_FRAME_STYLES as readonly string[]).includes(trimmed)
    ? trimmed
    : DEFAULT_NODE_GROUP_FRAME_STYLE
}

/** 组 id / 归属 id 归一化：非字符串 / 空白一律 undefined。 */
export function normalizeNodeGroupId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

/** 组矩形归一化：col / row 钳到 ≥0 并取整，columns / rows 至少 1 格。 */
export function normalizeGroupCellRect(raw: unknown): GroupCellRect | null {
  if (!isRecord(raw)) return null
  const col = toCellIndex(raw.col)
  const row = toCellIndex(raw.row)
  const columns = toCellSpan(raw.columns)
  const rows = toCellSpan(raw.rows)
  if (col === null || row === null || columns === null || rows === null) return null
  return { col, row, columns, rows }
}

/** 父链是否会回到起点：显式父子关系不再天然无环，落盘前必须挡住。 */
function parentChainHasCycle(groups: Record<string, NodeGroup>, startId: string): boolean {
  const seen = new Set<string>([startId])
  let current = groups[startId]?.parentGroupId
  while (current) {
    if (seen.has(current)) return true
    seen.add(current)
    current = groups[current]?.parentGroupId
  }
  return false
}

/**
 * 组表归一化：矩形脏的组整条丢弃；归属脏值（不存在 / 指向自身 / 成环）清掉 parentGroupId。
 * 幂等：已规范的表逐字段不变。环清理按 id 字典序遍历，保证结果确定。
 */
export function normalizeNodeGroups(raw: unknown): Record<string, NodeGroup> {
  if (!isRecord(raw)) return {}
  const result: Record<string, NodeGroup> = {}
  for (const [key, value] of Object.entries(raw)) {
    const record = isRecord(value) ? value : {}
    const id = normalizeNodeGroupId(record.id) ?? normalizeNodeGroupId(key)
    if (!id) continue
    const frame = normalizeGroupCellRect(record.frame)
    if (!frame) continue
    const name = typeof record.name === 'string' && record.name.trim()
      ? record.name.trim()
      : DEFAULT_NODE_GROUP_NAME
    const parentId = normalizeNodeGroupId(record.parentGroupId)
    /**
     * 【2026-12-17】边框样式只在**显式写了合法值**时落盘：缺省 / 脏值一律不写字段，
     * 表示「跟随全局编组样式模板」。此前归一化会无条件补写 'double'，那会让
     * 「跟随模板」这个状态根本存不下来（读一次就变回显式值）。
     */
    const rawStyle = typeof record.frameStyle === 'string' ? record.frameStyle.trim() : ''
    const frameStyle = (NODE_GROUP_FRAME_STYLES as readonly string[]).includes(rawStyle) ? rawStyle : undefined
    result[id] = {
      id,
      name,
      frame,
      ...(frameStyle ? { frameStyle } : {}),
      ...(parentId && parentId !== id ? { parentGroupId: parentId } : {}),
      // header 显隐与节点同口径：只有显式 false 才落盘，缺省 / true 一律不写字段。
      ...(record.showHeader === false ? { showHeader: false } : {}),
    }
  }
  for (const id of Object.keys(result).sort()) {
    const parentId = result[id].parentGroupId
    if (!parentId || !result[parentId]) {
      if (parentId) delete result[id].parentGroupId
      continue
    }
    if (parentChainHasCycle(result, id)) delete result[id].parentGroupId
  }
  return result
}

/** 运行时写入前的单条防环：不能把组挂到自己或自己的后代下。 */
export function canAssignGroupParent(
  groups: Readonly<Record<string, NodeGroup>>,
  groupId: string,
  parentId: string | undefined,
): boolean {
  if (!parentId) return true
  if (parentId === groupId || !groups[parentId] || !groups[groupId]) return false
  const probe: Record<string, NodeGroup> = {
    ...groups,
    [groupId]: { ...groups[groupId], parentGroupId: parentId },
  }
  return !parentChainHasCycle(probe, groupId)
}

// ───────────────────────── 几何工具 ─────────────────────────

function nodePixelSize(node: GroupNodeLike): { width: number; height: number } {
  const pick = (candidates: Array<number | null | undefined>, fallback: number) => {
    for (const candidate of candidates) {
      if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) return candidate
    }
    return fallback
  }
  return {
    width: pick([node.width, node.measured?.width, node.initialWidth], 120),
    height: pick([node.height, node.measured?.height, node.initialHeight], 52),
  }
}

/** 像素 → 格矩形；宽高至少 1 格，与 canvasGrid 的「格数不变」换算同口径。 */
export function nodeCellRect(node: GroupNodeLike, grid: GridSizeLike): GroupCellRect {
  const size = nodePixelSize(node)
  return {
    col: Math.max(0, Math.round(node.position.x / grid.width)),
    row: Math.max(0, Math.round(node.position.y / grid.height)),
    columns: Math.max(1, Math.round(size.width / grid.width)),
    rows: Math.max(1, Math.round(size.height / grid.height)),
  }
}

/** 命中口径：inner 必须**完全**落在 outer 内（蹭一角不算）。 */
export function isCellRectInside(inner: GroupCellRect, outer: GroupCellRect): boolean {
  return inner.col >= outer.col
    && inner.row >= outer.row
    && inner.col + inner.columns <= outer.col + outer.columns
    && inner.row + inner.rows <= outer.row + outer.rows
}

function cellArea(rect: GroupCellRect): number {
  return rect.columns * rect.rows
}

/** 完全包含 rect 的最小组（面积相同时 id 字典序）；excludeIds 用于排除自身与后代。 */
export function resolveSmallestContainingGroup(
  rect: GroupCellRect,
  groups: Readonly<Record<string, NodeGroup>>,
  excludeIds?: ReadonlySet<string>,
): string | undefined {
  let bestId: string | undefined
  let bestArea = Infinity
  for (const group of Object.values(groups)) {
    if (excludeIds?.has(group.id)) continue
    if (!isCellRectInside(rect, group.frame)) continue
    const area = cellArea(group.frame)
    if (area < bestArea || (area === bestArea && bestId !== undefined && group.id < bestId)) {
      bestArea = area
      bestId = group.id
    }
  }
  return bestId
}

// ───────────────────────── 显式归属 ─────────────────────────

/** 直接父组：只读落盘的 parentGroupId，绝不按矩形反推。 */
export function resolveGroupParentId(
  groups: Readonly<Record<string, NodeGroup>>,
  groupId: string,
): string | undefined {
  const parentId = groups[groupId]?.parentGroupId
  return parentId && groups[parentId] ? parentId : undefined
}

/** 全部后代组 id（含自身）：按显式父子链 BFS，seen 兜底防脏数据成环。 */
export function collectGroupLineage(
  groups: Readonly<Record<string, NodeGroup>>,
  groupId: string,
): string[] {
  if (!groups[groupId]) return []
  const childrenOf = new Map<string, string[]>()
  for (const group of Object.values(groups)) {
    const parentId = group.parentGroupId
    if (!parentId || !groups[parentId]) continue
    const bucket = childrenOf.get(parentId)
    if (bucket) bucket.push(group.id)
    else childrenOf.set(parentId, [group.id])
  }
  const result: string[] = []
  const seen = new Set<string>()
  const queue = [groupId]
  for (let i = 0; i < queue.length; i += 1) {
    const current = queue[i]
    if (seen.has(current) || !groups[current]) continue
    seen.add(current)
    result.push(current)
    for (const child of childrenOf.get(current) ?? []) if (!seen.has(child)) queue.push(child)
  }
  return result
}

/** 直接子组 id（稳定顺序：id 字典序）。 */
export function collectDirectChildGroupIds(
  groups: Readonly<Record<string, NodeGroup>>,
  groupId: string,
): string[] {
  return Object.values(groups)
    .filter((group) => group.parentGroupId === groupId)
    .map((group) => group.id)
    .sort()
}

/** groupId → 直接成员节点 id（按 nodes 顺序稳定）：读显式归属，不做几何判定。 */
export function buildGroupMemberIndex(
  groups: Readonly<Record<string, NodeGroup>>,
  nodes: readonly GroupNodeLike[],
): Map<string, string[]> {
  const index = new Map<string, string[]>()
  for (const node of nodes) {
    const ownerId = node.groupId
    if (!ownerId || !groups[ownerId]) continue
    const bucket = index.get(ownerId)
    if (bucket) bucket.push(node.id)
    else index.set(ownerId, [node.id])
  }
  return index
}

/**
 * 拖整组要带走的全部对象：**显式归属在本组或任一后代组下的节点** + 后代组本身。
 * 归属只看直接父，搬运才递归展开，二者不混。
 */
export function collectMoveTargets(
  groups: Readonly<Record<string, NodeGroup>>,
  nodes: readonly GroupNodeLike[],
  groupId: string,
): { nodeIds: string[]; groupIds: string[] } {
  const groupIds = collectGroupLineage(groups, groupId)
  const lineage = new Set(groupIds)
  const nodeIds = nodes
    .filter((node) => !!node.groupId && lineage.has(node.groupId))
    .map((node) => node.id)
  return { nodeIds, groupIds }
}

// ───────────────────────── 尺寸约束 ─────────────────────────

/**
 * resize 的最小框：直接成员节点格矩形 + 直接子组矩形 的包围盒（+ 缺省 0 格留白）。
 * 没有成员时返回 null（可自由缩到 1 格）。与「编组」用同一个 planGroupFrameFromNodeRects。
 */
export function planMinimumGroupFrame(
  groups: Readonly<Record<string, NodeGroup>>,
  nodes: readonly GroupNodeLike[],
  grid: GridSizeLike,
  groupId: string,
  paddingCells = NODE_GROUP_FRAME_PADDING_CELLS,
): GroupCellRect | null {
  const rects: GroupCellRect[] = []
  for (const node of nodes) {
    if (node.groupId === groupId) rects.push(nodeCellRect(node, grid))
  }
  for (const group of Object.values(groups)) {
    if (group.parentGroupId === groupId) rects.push(group.frame)
  }
  return planGroupFrameFromNodeRects(rects, paddingCells)
}

export interface TightenedGroupFrames {
  groups: Record<string, NodeGroup>
  /** 本次被收紧的组 id；空数组 = 已贴合，加载不必触发落盘。 */
  changedIds: string[]
}

/**
 * 加载时一次性收紧老档组框：每组框 = 直接成员节点 + 直接子组框 的包围盒（零留白）。
 *
 * - **自底向上**：子组先收紧，父组再按新子组框算，嵌套不会残留层层累加的留白；
 * - 没有任何直接成员 / 子组的组没有包围盒，保留原框（手画的空框不该被抹掉）；
 * - 纯函数：不读 store、不写盘，由加载链路按 changedIds 决定是否 saveLater；
 * - 幂等：已贴合的框不再进 changedIds，下次加载不会重复落盘。
 * 口径与 planMinimumGroupFrame 完全同源，只是把「resize 下限」变成「加载时的实际值」。
 */
export function tightenGroupFramesToMembers(
  groups: Readonly<Record<string, NodeGroup>>,
  nodes: readonly GroupNodeLike[],
  grid: GridSizeLike,
): TightenedGroupFrames {
  const next: Record<string, NodeGroup> = {}
  for (const [id, group] of Object.entries(groups)) {
    next[id] = { ...group, frame: { ...group.frame } }
  }
  const groupCount = Object.keys(next).length
  // 归一化已打断父子环，这里仍做防御：脏档有环时不能让深度计算死循环。
  const depthOf = (id: string): number => {
    let depth = 0
    let cursor: string | undefined = id
    const seen = new Set<string>()
    while (cursor && !seen.has(cursor) && depth <= groupCount) {
      seen.add(cursor)
      const parent: string | undefined = next[cursor]?.parentGroupId
      if (!parent || !next[parent]) break
      depth += 1
      cursor = parent
    }
    return depth
  }
  const order = Object.keys(next).sort((a, b) => depthOf(b) - depthOf(a))
  const changedIds: string[] = []
  for (const id of order) {
    const rects: GroupCellRect[] = []
    for (const node of nodes) {
      if (node.groupId === id) rects.push(nodeCellRect(node, grid))
    }
    for (const group of Object.values(next)) {
      if (group.parentGroupId === id) rects.push(group.frame)
    }
    const tight = planGroupFrameFromNodeRects(rects, 0)
    if (!tight) continue
    const current = next[id].frame
    if (current.col === tight.col && current.row === tight.row
      && current.columns === tight.columns && current.rows === tight.rows) continue
    next[id] = { ...next[id], frame: tight }
    changedIds.push(id)
  }
  return { groups: next, changedIds }
}

/** 把候选框钳到「仍完全包含最小框」：继续缩小只会停住，不会让成员出框。 */
export function clampGroupFrameToMinimum(
  next: GroupCellRect,
  minimum: GroupCellRect | null,
): GroupCellRect {
  if (!minimum) return next
  const col = Math.min(next.col, minimum.col)
  const row = Math.min(next.row, minimum.row)
  const endCol = Math.max(next.col + next.columns, minimum.col + minimum.columns)
  const endRow = Math.max(next.row + next.rows, minimum.row + minimum.rows)
  return { col: Math.max(0, col), row: Math.max(0, row), columns: endCol - col, rows: endRow - row }
}

/**
 * 拖入编入的目标组：矩形**完全**落在其中的最小组（最内层）。
 * 与拖动中高亮、松手落盘共用这一个函数，杜绝「高亮了却没编入」。
 * excludeIds 用于组拖动时排除自身与后代（不能把自己挂进自己）。
 */
export function resolveDropTargetGroup(
  rect: GroupCellRect,
  groups: Readonly<Record<string, NodeGroup>>,
  excludeIds?: ReadonlySet<string>,
): string | undefined {
  return resolveSmallestContainingGroup(rect, groups, excludeIds)
}

/**
 * 一次节点拖动手势结束后的归属规划（唯一真源）：
 *  - 原本不属于任何组 → 只有**完全落进某个组**才编入（明确拖入）；
 *  - 原本属于某组 → 不再完全落在该组内就改写：落到别的组 = 一次手势改归属，
 *    落到组外 = 拖出解除；
 *  - 只在「被拖的这批节点」上判定，绝不扫描矩形范围内的其它节点去隐式编入。
 * startOwners 记录手势开始时的归属，用于区分「从组外拖入」与「组内挪动」。
 */
export function planNodeOwnershipAfterDrag(
  nodes: readonly GroupNodeLike[],
  changedIds: readonly string[],
  groups: Readonly<Record<string, NodeGroup>>,
  grid: GridSizeLike,
  startOwners: ReadonlyMap<string, string | undefined>,
): Map<string, string | undefined> {
  const patch = new Map<string, string | undefined>()
  const byId = new Map(nodes.map((node) => [node.id, node]))
  for (const id of changedIds) {
    const node = byId.get(id)
    if (!node) continue
    const owner = startOwners.get(id) ?? node.groupId ?? undefined
    if (owner && !groups[owner]) {
      patch.set(id, undefined)
      continue
    }
    const target = resolveDropTargetGroup(nodeCellRect(node, grid), groups)
    if (owner === undefined && !target) continue
    if (target === owner) continue
    patch.set(id, target)
  }
  return patch
}

// ───────────────────────── 矩形规划 / 平移 ─────────────────────────

/** 把一批矩形合成一个组矩形（包围盒 + 可选外扩格数，缺省零留白）；越界钳在第一象限。 */
export function planGroupFrameFromNodeRects(
  rects: readonly GroupCellRect[] | null | undefined,
  paddingCells = NODE_GROUP_FRAME_PADDING_CELLS,
): GroupCellRect | null {
  let minCol = Infinity
  let minRow = Infinity
  let maxCol = -Infinity
  let maxRow = -Infinity
  let found = false
  for (const rect of rects ?? []) {
    if (!Number.isFinite(rect.col) || !Number.isFinite(rect.row)) continue
    if (!Number.isFinite(rect.columns) || !Number.isFinite(rect.rows)) continue
    if (rect.columns < 1 || rect.rows < 1) continue
    found = true
    minCol = Math.min(minCol, rect.col)
    minRow = Math.min(minRow, rect.row)
    maxCol = Math.max(maxCol, rect.col + rect.columns - 1)
    maxRow = Math.max(maxRow, rect.row + rect.rows - 1)
  }
  if (!found) return null
  const pad = Math.max(0, Math.round(Number.isFinite(paddingCells) ? paddingCells : NODE_GROUP_FRAME_PADDING_CELLS))
  const col = Math.max(0, minCol - pad)
  const row = Math.max(0, minRow - pad)
  return { col, row, columns: maxCol - col + 1 + pad, rows: maxRow - row + 1 + pad }
}

/**
 * 标题行数：把「标题区高度（世界像素）」换算成「标题区占几行」。
 *
 * 【2026-12-17 方案 3】它同时是三件事的唯一真源：① 显示框向上扩几行
 * （`planGroupDisplayFrame`）；② 拖动 / 拉框的 row 下限（`clampGroupShiftDelta` /
 * `updateGroupFrame`），保证显示框永不越过世界原点；③ `planGroupHeaderPlacement`
 * 的 above / below 分界（整格前提下 `frame.row >= headerRows` 与 above 恒等价）。
 *
 * 【为什么不 import UI 常量】领域层刻意零依赖，标题区高度由调用方注入
 * （ops / 手势层 import 节点 header 常量后传进来）。
 *
 * 【为什么是「下限」而不是「强制值」】组框 = 成员包围盒（零留白），成员本来就贴在
 * 世界原点时框不可能让出上方空间；这类历史组由渲染层把 header 改画到框外下方，
 * 绝不回到「header 压住本组内容第一行」的老路（见 GroupHeader 的 placement）。
 * 这里只约束**用户手势**（拖动 / 拉框）不要主动把组推到放不下标题区的位置。
 */
export function planGroupHeaderMinRow(headerHeightPx: number, grid: GridSizeLike): number {
  const height = Number.isFinite(headerHeightPx) ? headerHeightPx : 0
  const cell = Number.isFinite(grid.height) ? grid.height : 0
  if (height <= 0 || cell <= 0) return 0
  return Math.max(0, Math.ceil(height / cell))
}

/**
 * 【2026-12-17】组标题区**恒占 1 行**（= `grid.height`）。
 *
 * 【为什么不按 header 本体高度算】旧口径 `planGroupHeaderMinRow(28, {h:24}) = 2`
 * 会让标题区白占两行（48px 里只有 28px 是标题），组因此被顶到 row 2。
 * 方案 3 之后标题区在显示框**内部**，高度不必 ≥ header 本体：标题区取 1 行，
 * header 本体高度由渲染层 clamp 到标题区高度（`Math.min(GROUP_HEADER_HEIGHT, bandHeight)`）。
 *
 * 脏格子尺寸（height ≤ 0 / NaN）⇒ 0：显示框不扩行、也不设 row 下限，与旧口径一致。
 * 调用方仍可用 `planGroupHeaderMinRow` 处理「高度 → 行数」的一般换算。
 */
export function planGroupHeaderBandRows(grid: GridSizeLike): number {
  return planGroupHeaderMinRow(Number.isFinite(grid.height) ? grid.height : 0, grid)
}

/**
 * 标题区高度（世界像素）：`planGroupHeaderBandRows(grid) × grid.height`。
 * above / below 分界与 row 下限都认这一份，保证整格等价（`frame.row >= bandRows`
 * ⟺ `planGroupHeaderPlacement(frame.y, bandHeight) === 'above'`）。
 */
export function planGroupHeaderBandHeight(grid: GridSizeLike): number {
  return planGroupHeaderBandRows(grid) * (Number.isFinite(grid.height) ? grid.height : 0)
}

/**
 * header 相对组框的放置：**唯一判定真源**（渲染层与 hover 命中面都用它，不再各判各的）。
 *
 * 【2026-12-17 方案 3】
 * - `above`：上方放得下整条标题（frame.y ≥ header 高度）⇒ **画在显示框内的顶部标题区**
 *   （显示框 = 落盘 frame 向上扩 `planGroupHeaderMinRow` 行，见 `planGroupDisplayFrame`）；
 * - `below`：上方放不下（成员贴世界原点的组）⇒ 仍画在框外下方，显示框退回落盘 frame。
 *
 * **header 永不压住本组内容**（铁律 13）：标题区恒在落盘 frame 之上、成员包围盒之外。
 * 脏值一律按 `below` 处理 —— 与旧口径 `frame.y >= headerHeight` 的真值表完全一致
 * （NaN / undefined 比较恒为 false），整格前提下与 `frame.row >= headerRows` 恒等价。
 */
export type GroupHeaderPlacement = 'above' | 'below'

export function planGroupHeaderPlacement(frameYPx: number, headerHeightPx: number): GroupHeaderPlacement {
  // 脏值一律 below：与旧口径 `frame.y >= headerHeight` 的真值表逐格一致（任何 NaN 比较恒 false）。
  if (!Number.isFinite(frameYPx) || !Number.isFinite(headerHeightPx)) return 'below'
  return frameYPx >= headerHeightPx ? 'above' : 'below'
}

/**
 * 拖整组的位移钳制（**逐轴**）。
 *
 * 【为什么不再「越界整条拒绝」】旧口径是 `shiftGroupFrame` 返回 null ⇒ 整条不动：
 * 往上顶到头之后，连左右拖都拖不动，用户看到的是「组卡死了」。
 * 位移钳制不会压扁队形（columns / rows 一个都不改），只是让组停在边界上，
 * 另一个轴照常跟手 —— 这与节点拖到画布边缘的手感一致。
 *
 * - 所有参与框（含后代子组）都不得越过世界原点（col / row ≥ 0）；
 * - 被拖的根组额外不得低于 `minRow`（= 标题行数 `planGroupHeaderMinRow`），但**只在它本来就合规时**才生效：
 *   历史组（row 已 < minRow）不会被强行往下推，只是不能继续往上。
 *   2026-12-17 起这条约束的语义是「显示框（向上扩标题行）不得越过世界原点」。
 */
export function clampGroupShiftDelta(
  frames: readonly GroupCellRect[],
  dCol: number,
  dRow: number,
  minRow = 0,
  rootFrame?: GroupCellRect | null,
): { dCol: number; dRow: number } {
  let floorCol = -Infinity
  let floorRow = -Infinity
  for (const frame of frames) {
    if (!Number.isFinite(frame.col) || !Number.isFinite(frame.row)) continue
    floorCol = Math.max(floorCol, -frame.col)
    floorRow = Math.max(floorRow, -frame.row)
  }
  if (rootFrame && Number.isFinite(rootFrame.row)) {
    const rootFloor = rootFrame.row >= minRow ? minRow : 0
    floorRow = Math.max(floorRow, rootFloor - rootFrame.row)
  }
  const col = Math.round(Number.isFinite(dCol) ? dCol : 0)
  const row = Math.round(Number.isFinite(dRow) ? dRow : 0)
  return { dCol: Math.max(col, floorCol), dRow: Math.max(row, floorRow) }
}

/** 矩形平移（整格）；向左 / 向上越界时整条不动（不静默截断，避免组被压扁）。 */
export function shiftGroupFrame(
  frame: GroupCellRect,
  dCol: number,
  dRow: number,
): GroupCellRect | null {
  if (!Number.isFinite(dCol) || !Number.isFinite(dRow)) return null
  const col = frame.col + Math.round(dCol)
  const row = frame.row + Math.round(dRow)
  if (col < 0 || row < 0) return null
  return { col, row, columns: frame.columns, rows: frame.rows }
}
