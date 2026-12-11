/**
 * 「粘贴文本导入 · 新建节点默认占格」的全局规则源（2026-12-10）。
 *
 * 粘贴导入时一个非空单元格 = 一个节点，原先每个节点恒占 4 列 × 2 行
 * （pasteImportParser 里的硬编码常量）。现在把这份默认值做成可在导入预览面板里
 * 设置、写入工作区 _config.json 的**全局**偏好：
 *  - 单位恒为格数（columns / rows），实际像素 = 格数 × 房间格子尺寸；
 *  - 全局一份，不按房间区分（与「画布设置 → 新建节点」的房间级设置互补：
 *    那里管手动新建 / 常规创建，这里只管粘贴导入）；
 *  - 老档没有该字段时一律回落 4×2，行为零变化；
 *  - 非对象 / 缺维度 / 非法类型一律回落默认；数值越界按 roomNodeSize 的既有
 *    口径 clamp 到 1..32，绝不把 0 格或 999 列写进配置。
 *
 * 纯领域层：可被 Node 侧验收脚本直接 bundle 真跑。
 */
import { normalizeNewNodeCells, type NewNodeCells } from './roomNodeSize.ts'

/** 历史硬编码值，保留为缺省以保证老档 / 未设置时逐像素不变。 */
export const PASTE_IMPORT_DEFAULT_CELLS: NewNodeCells = { columns: 4, rows: 2 }

/** _config.json 读写边界：无配置 / 非对象 / 缺维度 / 非法类型返回 null（不写字段）。 */
export function normalizePasteImportNodeSize(raw: unknown): NewNodeCells | null {
  if (raw === undefined || raw === null) return null
  return normalizeNewNodeCells(raw)
}

/** 渲染 / 解析唯一入口：永远返回一份合法占格。 */
export function resolvePasteImportNodeSize(raw: unknown): NewNodeCells {
  return normalizePasteImportNodeSize(raw) ?? PASTE_IMPORT_DEFAULT_CELLS
}
