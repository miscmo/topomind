import type { DefaultEdgeStyle, DefaultNodeSize, DefaultNodeStyle } from '../../../types/uiStoreTypes'
import { STYLE_CONFIG_DEFAULTS } from '../../../domain/style/styleDefaults'

// 编辑器预设已下沉到 domain：顶部工具栏样式浮层与右栏共用同一份，避免两套定义漂移。
export { EDITOR_STYLE_PRESETS } from '../../../domain/style/editorStyleOptions'

export const NODE_STYLE_PRESETS: Array<{ label: string; style: DefaultNodeStyle; size: DefaultNodeSize }> = [
  {
    label: '清爽',
    style: {
      headerFontSize: 11,
      bodyFontSize: 12,
      headerColor: '#475569',
      headerBackgroundColor: '#f8fafc',
      headerFontWeight: 'normal',
      headerFontStyle: 'normal',
      borderColor: '#e2e8f0',
      borderWidth: 1,
      // 预设也归零：圆角会把边框描边层弯离直线格线，破坏重合契约。
      borderRadius: 0,
    },
    // 尺寸语义是「列数 × 行数」，不是像素；格子大小按房间独立配置。
    size: { width: 4, height: 3 },
  },
  {
    label: '蓝调',
    style: {
      headerFontSize: 12,
      bodyFontSize: 12,
      headerColor: '#1d4ed8',
      headerBackgroundColor: '#eff6ff',
      headerFontWeight: 'bold',
      headerFontStyle: 'normal',
      borderColor: '#93c5fd',
      borderWidth: 1,
      borderRadius: 0,
    },
    size: { width: 4, height: 3 },
  },
  {
    label: '高对比',
    style: {
      headerFontSize: 13,
      bodyFontSize: 12,
      headerColor: '#ffffff',
      headerBackgroundColor: '#0f172a',
      headerFontWeight: 'bold',
      headerFontStyle: 'normal',
      borderColor: '#334155',
      borderWidth: 2,
      borderRadius: 0,
    },
    size: { width: 5, height: 3 },
  },
]

export const EDGE_STYLE_PRESETS: Array<{ label: string; style: DefaultEdgeStyle }> = [
  { label: '默认', style: STYLE_CONFIG_DEFAULTS.defaultEdgeStyle },
  { label: '柔和', style: { lineMode: 'smoothstep', lineStyle: 'solid', color: '#60a5fa', lineWidth: 1.2, arrow: true, arrowSize: 12, arrowShape: 'hollow', arrowPosition: 'end' } },
  { label: '虚线', style: { lineMode: 'smoothstep', lineStyle: 'dashed', color: '#94a3b8', lineWidth: 1.2, arrow: false, arrowSize: 12, arrowShape: 'hollow', arrowPosition: 'end' } },
  { label: '强调', style: { lineMode: 'straight', lineStyle: 'solid', color: '#e74c3c', lineWidth: 2.4, arrow: true, arrowSize: 18, arrowShape: 'solid', arrowPosition: 'end' } },
  { label: '双向', style: { lineMode: 'smoothstep', lineStyle: 'solid', color: '#8b5cf6', lineWidth: 1.6, arrow: true, arrowSize: 12, arrowShape: 'solid', arrowPosition: 'both' } },
  { label: '弧线', style: { lineMode: 'curve', lineStyle: 'solid', curveControl: { u: 0.5, v: 0.35 }, color: '#7f8c8d', lineWidth: 1.2, arrow: true, arrowSize: 12, arrowShape: 'hollow', arrowPosition: 'end' } },
]

