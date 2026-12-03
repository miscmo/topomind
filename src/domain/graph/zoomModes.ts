/**
 * 画布缩放「模式」唯一规则源（纯函数：无 DOM / 无 store / 无 IPC，供回归 esbuild 真跑）。
 *
 * 【用户决策 2026-12-02】远景缩放（语义缩放）对节点较少的房间不友好：
 * 100% 已是放大上限、缩小就隐藏节点且整张画布只读。于是新增可选模式：
 *   - `far`   （默认）：既有远景语义缩放，行为逐值不变，区间 5%~100%；
 *   - `normal`（A 方案）：纯几何等比缩放，区间 30%~200%，节点与文字整体跟着镜头
 *     放大缩小，不隐藏节点、不做字形补偿 / 装饰淡出 / 紧凑行程、任意比例可编辑。
 *
 * 模式按房间记忆，存全局 `_config.json` 的 `roomZoomModes`（roomPath → mode），
 * 与 `roomProfiles` 完全同构：不进 `_graph.json`、不碰节点 / 边字段白名单。
 * 落盘 viewport 仍是同一份 raw zoom + pan，**不做磁盘迁移**：两种模式只是对同一
 * 个 raw 值采用不同的边界钳制与语义解释。
 *
 * 【重定基必须按模式分流】远景模式沿用 zoomScale 的三个历史默认值白名单
 * （raw 1 / 0.5 / 0.65 → 1）；普通模式**绝不重定基**，否则用户手动停在 65%
 * 的镜头每次重开都会被拉回 100%，而且 200% 会被钳回 100% 上限。
 */
import {
  MAX_DISPLAY_PERCENT,
  MAX_RAW_ZOOM,
  MIN_DISPLAY_PERCENT,
  MIN_RAW_ZOOM,
  ZOOM_REFERENCE,
  detailTierForZoom,
  fromDisplayPercent,
  isCompactZoom,
  rebaseViewportZoom,
  semanticZoomVarsForZoom,
  type SemanticZoomVars,
  type ViewportLike,
} from './zoomScale.ts'
import {
  CANVAS_EDITABLE_STATE,
  computeCanvasReadOnly,
  type CanvasReadOnlyState,
} from './canvasReadOnly.ts'
import type { LodMode } from './lod.ts'

export const ZOOM_MODE_IDS = ['far', 'normal'] as const
export type ZoomMode = typeof ZOOM_MODE_IDS[number]

/** 默认仍是远景：既有回归 / GUI 冒烟全部零改动，普通模式是 opt-in。 */
export const DEFAULT_ZOOM_MODE: ZoomMode = 'far'

/** 普通模式沿用 2026-11-09 的「放大到 200%、缩小到 30%」区间（1:1 基准下 raw 0.3~2）。 */
export const NORMAL_MIN_DISPLAY_PERCENT = 30
export const NORMAL_MAX_DISPLAY_PERCENT = 200
export const NORMAL_MIN_RAW_ZOOM = (ZOOM_REFERENCE * NORMAL_MIN_DISPLAY_PERCENT) / 100
export const NORMAL_MAX_RAW_ZOOM = (ZOOM_REFERENCE * NORMAL_MAX_DISPLAY_PERCENT) / 100

export interface ZoomModeBounds {
  minRawZoom: number
  maxRawZoom: number
  minDisplayPercent: number
  maxDisplayPercent: number
}

/** 边界唯一定义表：ReactFlow 的 minZoom / maxZoom 与 GUI 桥都从这里取。 */
export const ZOOM_MODE_BOUNDS: Record<ZoomMode, ZoomModeBounds> = {
  far: {
    minRawZoom: MIN_RAW_ZOOM,
    maxRawZoom: MAX_RAW_ZOOM,
    minDisplayPercent: MIN_DISPLAY_PERCENT,
    maxDisplayPercent: MAX_DISPLAY_PERCENT,
  },
  normal: {
    minRawZoom: NORMAL_MIN_RAW_ZOOM,
    maxRawZoom: NORMAL_MAX_RAW_ZOOM,
    minDisplayPercent: NORMAL_MIN_DISPLAY_PERCENT,
    maxDisplayPercent: NORMAL_MAX_DISPLAY_PERCENT,
  },
}

export const ZOOM_MODE_LABELS: Record<ZoomMode, string> = {
  far: '远景缩放',
  normal: '普通缩放',
}

export const ZOOM_MODE_HINTS: Record<ZoomMode, string> = {
  far: '按层级收起节点并放大主干文字；缩小后画布只读，适合节点多的大图',
  normal: '节点与文字整体等比缩放，不隐藏节点、随时可编辑，适合节点少的房间',
}

/** 脏配置 / 旧档 / 未知值一律收敛到默认远景。 */
export function normalizeZoomMode(raw: unknown): ZoomMode {
  return raw === 'normal' ? 'normal' : DEFAULT_ZOOM_MODE
}

/** `_config.json` 的 roomZoomModes 归一化：非法键 / 值一律收敛，读多少次都幂等。 */
export function normalizeRoomZoomModes(raw: unknown): Record<string, ZoomMode> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, ZoomMode> = {}
  for (const [room, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!room) continue
    result[room] = normalizeZoomMode(value)
  }
  return result
}

/** 房间键与 roomProfiles 严格同源（roomPath 为空时用 tabId 兜底）。 */
export function resolveZoomModeForRoom(raw: unknown, roomKey: string): ZoomMode {
  if (!roomKey) return DEFAULT_ZOOM_MODE
  return normalizeZoomMode(normalizeRoomZoomModes(raw)[roomKey])
}

export function clampRawZoomForMode(mode: ZoomMode, zoom: number): number {
  const bounds = ZOOM_MODE_BOUNDS[normalizeZoomMode(mode)]
  const value = Number.isFinite(zoom) ? zoom : ZOOM_REFERENCE
  return Math.min(bounds.maxRawZoom, Math.max(bounds.minRawZoom, value))
}

/**
 * 远景：沿用历史默认值白名单重定基（1 / 0.5 / 0.65 → 1）。
 * 普通：只做边界钳制，用户保存过的任何镜头都不擅自改写。
 */
export function rebaseViewportZoomForMode(mode: ZoomMode, zoom: number): number {
  if (!Number.isFinite(zoom)) return ZOOM_REFERENCE
  return normalizeZoomMode(mode) === 'far'
    ? rebaseViewportZoom(zoom)
    : clampRawZoomForMode('normal', zoom)
}

export function rebaseViewportForMode<T extends ViewportLike>(mode: ZoomMode, viewport: T): T {
  return { ...viewport, zoom: rebaseViewportZoomForMode(mode, viewport.zoom) } as T
}

/** 显示百分比 → raw zoom：GUI 桥 `__tmZoomTo` 用，普通模式允许到 200%。 */
export function fromDisplayPercentForMode(mode: ZoomMode, percent: number): number {
  if (normalizeZoomMode(mode) === 'far') return fromDisplayPercent(percent)
  const value = Number.isFinite(percent) ? percent : 100
  return clampRawZoomForMode('normal', (value / 100) * ZOOM_REFERENCE)
}

/** 普通模式下语义缩放的全部视觉变量恒等，节点随 viewport 等比缩放。 */
export const NORMAL_SEMANTIC_ZOOM_VARS: SemanticZoomVars = {
  glyphCompensation: 1,
  detailAlpha: 1,
  detailHit: 'auto',
}

export function semanticZoomVarsForMode(mode: ZoomMode, rawZoom: number): SemanticZoomVars {
  return normalizeZoomMode(mode) === 'far'
    ? semanticZoomVarsForZoom(rawZoom)
    : NORMAL_SEMANTIC_ZOOM_VARS
}

/**
 * 节点正文预览的 `--tm-screen-comp` 值：远景抵消 viewport × 字形壳两层 transform，
 * 普通模式恒等 1（正文跟着镜头等比缩放，不再反向撑大）。
 */
export function screenCompensationForMode(
  mode: ZoomMode,
  rawZoom: number,
  glyphCompensation: number,
): number {
  if (normalizeZoomMode(mode) === 'normal') return 1
  return 1 / Math.max(1e-4, rawZoom * glyphCompensation)
}

/** 昂贵部件档位：普通模式恒为完整档（2），缩小也不卸载 resizer / 工具栏 / 手柄。 */
export function detailTierForMode(mode: ZoomMode, rawZoom: number): 0 | 1 | 2 {
  return normalizeZoomMode(mode) === 'normal' ? 2 : detailTierForZoom(rawZoom)
}

/** 普通模式任意比例可编辑；远景沿用「<100% 或有隐藏节点即只读」。 */
export function computeCanvasReadOnlyForMode(
  mode: ZoomMode,
  zoom: number,
  hiddenNodeCount: number,
): CanvasReadOnlyState {
  return normalizeZoomMode(mode) === 'normal'
    ? CANVAS_EDITABLE_STATE
    : computeCanvasReadOnly(zoom, hiddenNodeCount)
}

/** 普通模式不存在「紧凑行程」，20% 以下也不该出现紧凑提示。 */
export function isCompactZoomForMode(mode: ZoomMode, rawZoom: number): boolean {
  return normalizeZoomMode(mode) === 'far' && isCompactZoom(rawZoom)
}

/** 普通模式强制关闭 LOD（全部节点恒显示），远景沿用用户 / 图型派生的模式。 */
export function lodModeForZoomMode(mode: ZoomMode, lodMode: LodMode): LodMode {
  return normalizeZoomMode(mode) === 'normal' ? 'off' : lodMode
}
