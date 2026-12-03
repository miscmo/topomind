/**
 * 会话树的 git-graph / lane 布局（纯函数，无 React / 无 IPC / 无写盘）。
 *
 * 与 buildTimeline() 的「主线平铺 + 旁路折叠」是两套并列的呈现，互不覆盖：
 * 这里把所有 entry 按写盘顺序铺成一张时间序列图，用「列」表达同时活着的分支。
 *
 * 规则（对齐用户提供的 lane 布局原型）：
 *  - 行 = 写盘顺序（node.order，来自主进程 getEntries() 索引），不用 timestamp：
 *    branch() 追加可能同一毫秒，旧档也可能缺时间字段；
 *  - 列 = 仍活着的分支（segment），不是分支总数；主线孩子继承父 segment，
 *    其余子节点各开新 segment；分支最后一行之后立即释放列，新分支复用最小空列；
 *  - 主线孩子优先取「当前 head 祖先链」上的那个，其次取写盘最早的那个；
 *    head 切换到预览分支后，被选中的线自动回到最左列；
 *  - 轨道与卡片分居：左侧窄轨只放圆点与折线，右侧单列卡片；
 *    折线只有两种：同列竖线、跨列「父点下方打肘 → 横穿 → 竖直下行」，
 *    多叉时肘形按 10 + i*6 错开；
 *  - 卡片行高固定两档（当前路径完整 / 其余压成细条），因此全部坐标 O(n) 可算，
 *    不需要量 DOM，也不需要虚拟滚动就能撑住主进程 1200 节点上限；
 *  - 过滤 / 搜索只做 dim / 命中高亮，绝不删行，否则折线会断、图结构失真。
 *
 * checkout 一期只做**视觉预览**：previewHeadId 只影响这里的 headPath / 列分配，
 * 不调用 SessionManager.branch()，不写盘，不改变 pi 会话的真实 leaf。
 */
import type { PiSessionTreeNode } from '@/core/pi-backend'
import {
  matchesFilter, matchesQuery, nodeSearchText,
  type SessionTreeFilterId,
} from './sessionTreeProjection'

export type LaneMode = 'hybrid' | 'rail'

export interface LaneLayoutOptions {
  /** 真实 head（snapshot.leafId）。 */
  headId: string | null
  /** 视觉 checkout 的预览 head；null 表示跟随真实 head。 */
  previewHeadId?: string | null
  mode?: LaneMode
  filter?: SessionTreeFilterId
  query?: string
  lanePitch?: number
  rowFull?: number
  rowCompact?: number
  rowGap?: number
  padX?: number
  padY?: number
}

export interface LaneRow {
  node: PiSessionTreeNode
  index: number
  lane: number
  segment: number
  /** 在当前 head 的祖先链上（混合视图里给完整高度）。 */
  active: boolean
  isHead: boolean
  forks: number
  /** 不满足过滤 / 搜索，仅淡出保留，不删行。 */
  dimmed: boolean
  /** 搜索命中自身。 */
  matched: boolean
  y: number
  h: number
  dotX: number
  dotY: number
  cardX: number
}

export interface LanePath {
  id: string
  from: string | null
  to: string
  d: string
  kind: 'straight' | 'elbow' | 'tick'
  segment: number
  active: boolean
}

export interface LaneLayout {
  rows: LaneRow[]
  paths: LanePath[]
  headId: string | null
  previewHeadId: string | null
  /** 从 head 回溯到 root 的 id 列表。 */
  headPath: string[]
  lanes: number
  segments: number
  peak: number
  railWidth: number
  cardX: number
  width: number
  height: number
}

const byOrder = (a: PiSessionTreeNode, b: PiSessionTreeNode): number => {
  const oa = a.order >= 0 ? a.order : Number.MAX_SAFE_INTEGER
  const ob = b.order >= 0 ? b.order : Number.MAX_SAFE_INTEGER
  return oa - ob || a.id.localeCompare(b.id)
}

/** 展平防御性树副本；节点上限由主进程 TREE_LIMITS.maxNodes 保证。 */
export function flattenLaneNodes(nodes: PiSessionTreeNode[]): PiSessionTreeNode[] {
  const out: PiSessionTreeNode[] = []
  const walk = (list: PiSessionTreeNode[]): void => {
    for (const node of list) {
      out.push(node)
      walk(node.children)
    }
  }
  walk(nodes)
  return out.sort(byOrder)
}

/**
 * 视觉 checkout 用：从被点节点沿「主线孩子」走到该分支的 tip。
 * 只返回 id，不碰任何真实会话状态。
 */
export function laneTipOf(
  all: PiSessionTreeNode[],
  startId: string,
  headPath: ReadonlyArray<string>,
): string {
  const byId = new Map(all.map((node) => [node.id, node]))
  const active = new Set(headPath)
  let cur: PiSessionTreeNode | undefined = byId.get(startId)
  const seen = new Set<string>()
  while (cur && cur.children.length > 0 && !seen.has(cur.id)) {
    seen.add(cur.id)
    const kids: PiSessionTreeNode[] = [...cur.children].sort(byOrder)
    const next: PiSessionTreeNode | undefined = kids.find((child) => active.has(child.id)) ?? kids[0]
    if (!next) break
    cur = next
  }
  return cur?.id ?? startId
}

export function computeLaneLayout(
  nodes: PiSessionTreeNode[],
  options: LaneLayoutOptions,
): LaneLayout {
  const {
    headId, previewHeadId = null, mode = 'hybrid', filter = 'all', query = '',
    lanePitch = 20, rowFull = 52, rowCompact = 28, rowGap = 6,
    padX = 10, padY = 12,
  } = options

  const rowsIn = flattenLaneNodes(nodes)
  const byId = new Map<string, PiSessionTreeNode>(rowsIn.map((node) => [node.id, node]))
  const searchText = query.trim()
  const empty: LaneLayout = {
    rows: [], paths: [], headId, previewHeadId, headPath: [],
    lanes: 0, segments: 0, peak: 0, railWidth: 0, cardX: 0, width: 0, height: 0,
  }
  if (rowsIn.length === 0) return empty

  // 1) head 祖先链：预览 head 无效时回落真实 head；两者都缺失时用最后一行兜底。
  const wanted: string | null = (previewHeadId && byId.has(previewHeadId)) ? previewHeadId : headId
  const effectiveHead: string | null = (wanted && byId.has(wanted))
    ? wanted
    : rowsIn[rowsIn.length - 1].id
  const headPath: string[] = []
  const active = new Set<string>()
  let cursor: PiSessionTreeNode | undefined = byId.get(effectiveHead)
  while (cursor && !active.has(cursor.id)) {
    active.add(cursor.id)
    headPath.push(cursor.id)
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined
  }

  // 2) 主线孩子：优先 head 祖先链上的，其次写盘最早的那个。
  const sortedChildren = (node: PiSessionTreeNode): PiSessionTreeNode[] =>
    [...node.children].sort(byOrder)
  const mainChild = new Map<string, string>()
  for (const node of rowsIn) {
    const kids = sortedChildren(node)
    if (kids.length === 0) continue
    const main = kids.find((child) => active.has(child.id)) ?? kids[0]
    mainChild.set(node.id, main.id)
  }

  // 3) segment 编号：主线继承父分支，其余各开一支。多个孤儿 root 也能正确分组。
  const segmentOf = new Map<string, number>()
  let seq = 0
  for (const node of rowsIn) {
    if (!node.parentId || !byId.has(node.parentId)) segmentOf.set(node.id, seq++)
  }
  for (const node of rowsIn) {
    const parentSegment: number = segmentOf.get(node.id) ?? 0
    for (const child of sortedChildren(node)) {
      if (segmentOf.has(child.id)) continue
      segmentOf.set(child.id, mainChild.get(node.id) === child.id ? parentSegment : seq++)
    }
  }
  for (const node of rowsIn) {
    if (!segmentOf.has(node.id)) segmentOf.set(node.id, seq++)
  }
  const segmentId = (id: string): number => segmentOf.get(id) ?? 0

  // 4) 列分配：父列右侧最近空列；分支末行之后释放，宽度 ≈ 峰值并行度。
  const lastRow = new Map<number, number>()
  rowsIn.forEach((node, index) => lastRow.set(segmentId(node.id), index))
  const laneOfSegment = new Map<number, number>()
  const laneOfNode = new Map<string, number>()
  const used = new Set<number>()
  const take = (prefer: number): number => {
    let lane = prefer
    while (used.has(lane)) lane += 1
    used.add(lane)
    return lane
  }
  let peak = 1
  let maxLane = 0
  rowsIn.forEach((node, index) => {
    const segment = segmentId(node.id)
    if (!laneOfSegment.has(segment)) {
      const parent = node.parentId ? byId.get(node.parentId) : undefined
      const parentSegment = parent ? segmentOf.get(parent.id) : undefined
      const prefer = parentSegment !== undefined && laneOfSegment.has(parentSegment)
        ? (laneOfSegment.get(parentSegment) ?? 0) + 1
        : 0
      laneOfSegment.set(segment, take(prefer))
    }
    const lane: number = laneOfSegment.get(segment) ?? 0
    laneOfNode.set(node.id, lane)
    maxLane = Math.max(maxLane, lane)
    peak = Math.max(peak, used.size)
    if (lastRow.get(segment) === index) used.delete(lane)
  })

  // 5) 固定行高 → 纯函数即可算全部 y，不需要量 DOM。
  const railWidth = padX + maxLane * lanePitch + 10
  const cardX = railWidth + 6
  let y = padY
  const rows: LaneRow[] = rowsIn.map((node, index): LaneRow => {
    const isActive = active.has(node.id)
    const h = mode === 'rail' ? rowCompact : (isActive ? rowFull : rowCompact)
    const lane: number = laneOfNode.get(node.id) ?? 0
    const row: LaneRow = {
      node,
      index,
      lane,
      segment: segmentId(node.id),
      active: isActive,
      isHead: node.id === effectiveHead,
      forks: node.children.length,
      dimmed: !matchesFilter(node, filter) || !matchesQuery(nodeSearchText(node), query),
      matched: searchText.length > 0 && matchesQuery(nodeSearchText(node), query),
      y,
      h,
      dotX: padX + lane * lanePitch,
      dotY: y + h / 2,
      cardX,
    }
    y += h + rowGap
    return row
  })
  const height = Math.max(padY, y - rowGap + padY)

  // 6) 折线：同列竖线 / 跨列肘形 / 圆点到卡片的淡 tick。
  const rowById = new Map<string, LaneRow>(rows.map((row) => [row.node.id, row]))
  const paths: LanePath[] = []
  for (const row of rows) {
    const segment = row.segment
    paths.push({
      id: `tick:${row.node.id}`,
      from: null,
      to: row.node.id,
      d: `M ${row.dotX} ${row.dotY} L ${cardX - 2} ${row.dotY}`,
      kind: 'tick',
      segment,
      active: row.active,
    })
    const parentId = row.node.parentId
    const parent = parentId ? rowById.get(parentId) : undefined
    if (!parent || !parentId) continue
    const siblings = sortedChildren(byId.get(parentId) as PiSessionTreeNode)
    const siblingIndex = Math.max(0, siblings.findIndex((child) => child.id === row.node.id))
    const base: Omit<LanePath, 'd' | 'kind'> = {
      id: `edge:${parentId}:${row.node.id}`,
      from: parentId,
      to: row.node.id,
      segment,
      active: row.active,
    }
    if (parent.lane === row.lane) {
      paths.push({
        ...base,
        kind: 'straight',
        d: `M ${parent.dotX} ${parent.dotY} L ${row.dotX} ${row.dotY}`,
      })
    } else {
      const dropY = Math.max(
        parent.dotY + 2,
        Math.min(parent.dotY + 10 + siblingIndex * 6, row.dotY - 6),
      )
      paths.push({
        ...base,
        kind: 'elbow',
        d: `M ${parent.dotX} ${parent.dotY} L ${parent.dotX} ${dropY}`
          + ` L ${row.dotX} ${dropY} L ${row.dotX} ${row.dotY}`,
      })
    }
  }

  return {
    rows,
    paths,
    headId,
    previewHeadId,
    headPath,
    lanes: maxLane + 1,
    segments: seq,
    peak,
    railWidth,
    cardX,
    width: cardX + 320 + padX,
    height,
  }
}
