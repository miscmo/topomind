/**
 * 「新建节点默认尺寸」的房间级规则源（纯函数，零 import）。
 *
 * 【2026-12-10 新增】新建节点的默认占格原先只有全局一份（`_config.json` 的
 * `defaultNodeSize`，4 列 × 3 行），所有画布共用。现在改为**每个画布（房间）可独立
 * 设置**：真源是 `_config.json` 的 `roomNewNodeSizes`（roomKey → {columns, rows}），
 * 房间没有记录时回落到全局 `defaultNodeSize`，于是老档行为逐像素不变。
 *
 * 硬契约：
 *  - 纯领域层：零 React / DOM / IO / store / import，可被回归脚本 esbuild 真跑；
 *  - 单位恒为「格数」（columns / rows），不是像素：实际像素 = 格数 × 该房间自己的
 *    格子尺寸（`domain/graph/canvasGrid.ts`），所以改格子尺寸后新节点自动跟着变；
 *  - 房间键口径与 `roomProfiles` / `roomCanvasPanModes` / `roomCanvasRulers` 完全同源
 *    （`roomPath || tabId`），不另立一套；
 *  - 脏值（NaN / 字符串 / 缺字段）一律丢弃该房间记录，让它回落全局默认，
 *    绝不把「0 格」或「120 列」写进配置。
 */

/** 新建节点占格的可调区间：与全局 `normalizeDefaultNodeSize` / 「选中节点」面板同口径。 */
export const NEW_NODE_CELLS_MIN = 1
export const NEW_NODE_CELLS_MAX = 32

export interface NewNodeCells {
  columns: number
  rows: number
}

function clampCells(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.max(NEW_NODE_CELLS_MIN, Math.min(NEW_NODE_CELLS_MAX, Math.round(value)))
}

/**
 * 单个房间记录的读写边界归一化。
 * 同时接受 `{columns, rows}` 与 `{width, height}`（全局 DefaultNodeSize 的历史字段名），
 * 任一维非法则整条丢弃（返回 null），让该房间回落全局默认。
 */
export function normalizeNewNodeCells(raw: unknown): NewNodeCells | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  const columns = clampCells(value.columns ?? value.width)
  const rows = clampCells(value.rows ?? value.height)
  if (columns === null || rows === null) return null
  return { columns, rows }
}

/** `_config.json` 的 roomNewNodeSizes 归一化：丢空房间键、丢脏记录、幂等。 */
export function normalizeRoomNewNodeSizes(raw: unknown): Record<string, NewNodeCells> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, NewNodeCells> = {}
  for (const [room, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!room) continue
    const cells = normalizeNewNodeCells(value)
    if (cells) result[room] = cells
  }
  return result
}

/**
 * 取某房间的「新建节点占格」；没有记录 / 房间键为空时返回 null，
 * 调用方据此回落到全局 `defaultNodeSize`（老档零变化）。
 */
export function resolveRoomNewNodeCells(raw: unknown, roomKey: string): NewNodeCells | null {
  if (!roomKey) return null
  const map = normalizeRoomNewNodeSizes(raw)
  return map[roomKey] ?? null
}
