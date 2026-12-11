import type { EdgeArrowPosition, EdgeArrowShape } from '../../types/graph'
import type { CurveControl } from '../graph/edgeCurve'
import type { NodeTitleAlign } from './nodeTitleAlign.ts'

export interface DefaultEdgeStyle {
  lineMode: 'smoothstep' | 'straight' | 'curve'
  lineStyle: 'solid' | 'dashed'
  /** 曲线控制点（归一化 {u,v}）；null/缺省=直线；仅 lineMode='curve' 时生效 */
  curveControl?: CurveControl | null
  color: string
  /** 线条粗细（px）；主线在此基础上按比例加粗 */
  lineWidth: number
  arrow: boolean
  /** 箭头长度（px） */
  arrowSize: number
  /** 箭头形状：实心三角 / 空心 V 形 */
  arrowShape: EdgeArrowShape
  /** 箭头位置：仅终点 / 仅起点 / 两端都有 */
  arrowPosition: EdgeArrowPosition
}

export interface DefaultNodeStyle {
  headerFontSize: number
  bodyFontSize: number
  headerColor: string
  headerBackgroundColor: string
  headerFontWeight: 'normal' | 'bold'
  headerFontStyle: 'normal' | 'italic'
  /** 标题文字水平对齐；渲染时只对横向标题栏生效，竖向恒居中 */
  headerTextAlign: NodeTitleAlign
  borderColor: string
  borderWidth: number
  borderRadius: number
}

/**
 * 默认节点尺寸，语义是「格数」：width = 列数、height = 行数（最小 1）。
 * 实际像素 = 格数 × 房间格子尺寸；改格子尺寸时新建节点自动跟着变。
 */
export interface DefaultNodeSize {
  width: number
  height: number
}

/** 编辑器纸张背景样式：plain=无（沿用原有渐变），其余为纸张纹理效果 */
export type EditorPaperBackground = 'plain' | 'ruled' | 'dot-grid' | 'grid' | 'kraft' | 'manuscript'

export interface DefaultEditorStyle {
  fontSize: number
  fontFamily: string
  backgroundColor: string
  textColor: string
  lineHeight: number
  /** 内容最大宽度（px）。实际宽度 = min(编辑器可用宽度, 本值)：
   *  右栏很宽时铺到上限、两侧留白；右栏变窄时自动占满可用宽度，不浪费空间。 */
  contentWidth: number
  /** 剩余留白分给左侧的比例 0~1：0.5 居中、0 贴左、1 贴右（右侧自动取 1 - 该值） */
  contentMarginRatio: number
  blockSpacing: number
  headingSpacingRatio: number
  letterSpacing: number
  fontWeight: number
  /** 纸张背景样式（在“样式”面板中切换） */
  paperBackground: EditorPaperBackground
}

export interface StyleConfigDefaults {
  defaultEdgeStyle: DefaultEdgeStyle
  defaultNodeStyle: DefaultNodeStyle
  defaultNodeSize: DefaultNodeSize
  defaultEditorStyle: DefaultEditorStyle
}
