/**
 * 画布缩放规则唯一源（纯函数：无 DOM / 无 store / 无 IPC，供回归 esbuild 真跑）。
 *
 * 【用户决策 2026-12-06】远景缩放（far，语义缩放）整体下线：它会把节点视觉壳
 * 按 `--tm-glyph-comp` 放大，导致节点边框离开格线坐标，同一格列的边界互相错开。
 * 画布现在只有一种行为——纯几何等比缩放：节点与文字整体跟着镜头放大缩小，
 * 不隐藏节点、不做字形补偿 / 装饰淡出 / 紧凑行程、任意比例可编辑，30%~200%。
 *
 * 【兼容旧档】`roomZoomModes` 里存过 `far` 的房间，经 `normalizeRoomZoomModes`
 * 一律收敛为 `normal`，无需磁盘迁移、用户无需手动切模式。字段与配置链路保留，
 * 只是不再提供第二个可选值（左栏「缩放模式」开关已下线）。
 */
import {
  ZOOM_REFERENCE,
  type SemanticZoomVars,
  type ViewportLike,
} from './zoomScale.ts'
import {
  CANVAS_EDITABLE_STATE,
  type CanvasReadOnlyState,
} from './canvasReadOnly.ts'
import type { LodMode } from './lod.ts'

/** 单一缩放模式：远景模式已移除，不再有第二态。 */
export const ZOOM_MODE_IDS = ['normal'] as const
export type ZoomMode = typeof ZOOM_MODE_IDS[number]

export const DEFAULT_ZOOM_MODE: ZoomMode = 'normal'

/** 放大到 200%、缩小到 30%（1:1 基准下 raw 0.3~2）。 */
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
  normal: {
    minRawZoom: NORMAL_MIN_RAW_ZOOM,
    maxRawZoom: NORMAL_MAX_RAW_ZOOM,
    minDisplayPercent: NORMAL_MIN_DISPLAY_PERCENT,
    maxDisplayPercent: NORMAL_MAX_DISPLAY_PERCENT,
  },
}

export const ZOOM_MODE_LABELS: Record<ZoomMode, string> = {
  normal: '普通缩放',
}

export const ZOOM_MODE_HINTS: Record<ZoomMode, string> = {
  normal: '节点与文字整体等比缩放，不隐藏节点、随时可编辑',
}

/** 单一模式：任何值（含旧档 `far`）都收敛到 normal。 */
export function normalizeZoomMode(_raw: unknown): ZoomMode {
  return DEFAULT_ZOOM_MODE
}

/** `_config.json` 的 roomZoomModes 归一化：只保留合法房间键，值一律为 normal。 */
export function normalizeRoomZoomModes(raw: unknown): Record<string, ZoomMode> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, ZoomMode> = {}
  for (const room of Object.keys(raw as Record<string, unknown>)) {
    if (!room) continue
    result[room] = DEFAULT_ZOOM_MODE
  }
  return result
}

export function resolveZoomModeForRoom(_raw: unknown, _roomKey: string): ZoomMode {
  return DEFAULT_ZOOM_MODE
}

export function clampRawZoomForMode(mode: ZoomMode, zoom: number): number {
  const bounds = ZOOM_MODE_BOUNDS[normalizeZoomMode(mode)]
  const value = Number.isFinite(zoom) ? zoom : ZOOM_REFERENCE
  return Math.min(bounds.maxRawZoom, Math.max(bounds.minRawZoom, value))
}

/** 只做边界钳制，绝不重定基：用户手动停在 65% 的镜头重开后仍是 65%。 */
export function rebaseViewportZoomForMode(mode: ZoomMode, zoom: number): number {
  if (!Number.isFinite(zoom)) return ZOOM_REFERENCE
  return clampRawZoomForMode(mode, zoom)
}

export function rebaseViewportForMode<T extends ViewportLike>(mode: ZoomMode, viewport: T): T {
  return { ...viewport, zoom: rebaseViewportZoomForMode(mode, viewport.zoom) } as T
}

/** 显示百分比 → raw zoom：GUI 桥 `__tmZoomTo` 用，允许到 200%。 */
export function fromDisplayPercentForMode(mode: ZoomMode, percent: number): number {
  const value = Number.isFinite(percent) ? percent : 100
  return clampRawZoomForMode(mode, (value / 100) * ZOOM_REFERENCE)
}

/** 纯几何缩放下语义缩放的全部视觉变量恒等，节点随 viewport 等比缩放。 */
export const NORMAL_SEMANTIC_ZOOM_VARS: SemanticZoomVars = {
  glyphCompensation: 1,
  detailAlpha: 1,
  detailHit: 'auto',
}

/**
 * 以下 *ForMode 函数保留签名是为了让画布 / LOD / 配置链路等调用点保持单一真源，
 * 但远景分支已整体移除，返回值恒为普通缩放语义。参数保留，便于未来若要新增
 * 别的镜头策略时不必再改一圈调用点。
 */

export function semanticZoomVarsForMode(mode: ZoomMode, rawZoom: number): SemanticZoomVars {
  void normalizeZoomMode(mode); void rawZoom
  return NORMAL_SEMANTIC_ZOOM_VARS
}

export function screenCompensationForMode(
  mode: ZoomMode,
  rawZoom: number,
  glyphCompensation: number,
): number {
  void normalizeZoomMode(mode); void rawZoom; void glyphCompensation
  return 1
}

export function detailTierForMode(mode: ZoomMode, rawZoom: number): 0 | 1 | 2 {
  void normalizeZoomMode(mode); void rawZoom
  return 2
}

export function computeCanvasReadOnlyForMode(
  mode: ZoomMode,
  zoom: number,
  hiddenNodeCount: number,
): CanvasReadOnlyState {
  void normalizeZoomMode(mode); void zoom; void hiddenNodeCount
  return CANVAS_EDITABLE_STATE
}

export function isCompactZoomForMode(mode: ZoomMode, rawZoom: number): boolean {
  void normalizeZoomMode(mode); void rawZoom
  return false
}

/** LOD 随远景模式一起下线：所有节点恒显示。 */
export function lodModeForZoomMode(mode: ZoomMode, lodMode: LodMode): LodMode {
  void normalizeZoomMode(mode); void lodMode
  return 'off'
}
