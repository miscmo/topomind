/**
 * 画板描边色板 —— **用户可选的落盘数据**，不是界面外观。
 *
 * 刻意放在 .ts 而不是 .tsx：这些色值会写进 `topomind.sketch-document` 的
 * `element.stroke`，属于文档内容；设计系统门禁对 .ts 只检查 Tailwind 调色板类名，
 * 正是为了放行这类数据常量（与 styleDefaults.ts 的 EDGE_COLOR_PRESETS 同一口径）。
 * 放在 .tsx 里会被当成「新增视觉值违规」直接拦住。
 *
 * 新增颜色必须满足 normalizeSketchDocumentContent 的 COLOR_PATTERN
 * （#rgb / #rrggbb / #rrggbbaa / transparent），否则会被静默回落成默认色。
 */
export const SKETCH_STROKE_SWATCHES: readonly string[] = [
  '#1f2937',
  '#dc2626',
  '#2563eb',
  '#16a34a',
  '#d97706',
  '#7c3aed',
]

/** 描边粗细档位（逻辑像素）。上限见 SKETCH_LIMITS.maxStrokeWidth。 */
export const SKETCH_STROKE_WIDTHS: readonly number[] = [2, 4, 8]
