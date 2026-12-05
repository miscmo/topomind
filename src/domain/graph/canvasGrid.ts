/**
 * 画布格子定位（最小验证版）。
 *
 * 心智模型：画布是唯一视图，格子只是它的离散坐标尺。单元格从左上角起按
 * (col, row) 编号，一个格子固定 30 × 24 画布像素，向四周无限延伸。
 * 节点左上角吸附到格点、宽高吸附到格子的整数倍，于是节点边界永远落在格线上。
 *
 * 硬契约：
 *  - 纯领域层：零 React / DOM / IO，不依赖 xyflow 类型，可被 Node 直跑验证。
 *  - 「不自动完成」：绝不批量修正存量节点。只有用户手动交互派发的 change 才吸附；
 *    加载旧档、撤销重放、程序化定位都不经过这条链路，坐标保持原样。
 *  - auto-size 与 React Flow 的自动测量一律不吸附，否则标题自适应会被格子尺寸破坏。
 */
export const CANVAS_GRID_CELL_WIDTH = 30
export const CANVAS_GRID_CELL_HEIGHT = 24

function snapSteps(value: number, cellSize: number, minSteps: number): number {
  if (!Number.isFinite(value)) return value
  const snapped = Math.max(minSteps, Math.round(value / cellSize)) * cellSize
  // Math.round(-0.4) 得到 -0，乘格宽会留下负零；坐标落盘前统一归一成 0。
  return snapped === 0 ? 0 : snapped
}

/** 左上角坐标吸附到格点；允许 0 与负方向，格子本来就向四周无限延伸。 */
export function snapCanvasGridPosition(position: { x: number; y: number }) {
  return {
    x: snapSteps(position.x, CANVAS_GRID_CELL_WIDTH, Number.NEGATIVE_INFINITY),
    y: snapSteps(position.y, CANVAS_GRID_CELL_HEIGHT, Number.NEGATIVE_INFINITY),
  }
}

/** 宽高吸附到整数格，最小 1 格。 */
export function snapCanvasGridDimensions(dimensions: { width: number; height: number }) {
  return {
    width: snapSteps(dimensions.width, CANVAS_GRID_CELL_WIDTH, 1),
    height: snapSteps(dimensions.height, CANVAS_GRID_CELL_HEIGHT, 1),
  }
}

type MutableChange = {
  type?: string
  position?: { x: number; y: number } | null
  dimensions?: { width: number; height: number } | null
  resizing?: boolean
  origin?: string
}

/**
 * 就地吸附一批 NodeChange，返回同一数组。只认两条手动交互链路：
 *  - type=position 且带 position（拖动过程帧与松手结束帧都必须吸附，否则回弹）；
 *  - type=dimensions 且带 dimensions、resizing 明确为 true/false、非 auto-size
 *    （手动 resize）。React Flow 自动测量派发的 dimensions 不带 resizing，不碰。
 */
export function applyCanvasGridSnap<T extends object>(changes: T[]): T[] {
  for (const raw of changes) {
    const change = raw as unknown as MutableChange
    if (change.type === 'position' && change.position) {
      change.position = snapCanvasGridPosition(change.position)
    } else if (
      change.type === 'dimensions'
      && change.dimensions
      && change.origin !== 'auto-size'
      && (change.resizing === true || change.resizing === false)
    ) {
      change.dimensions = snapCanvasGridDimensions(change.dimensions)
    }
  }
  return changes
}
