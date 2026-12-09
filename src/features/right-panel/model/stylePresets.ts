import type { DefaultEdgeStyle } from '../../../types/uiStoreTypes'
import { STYLE_CONFIG_DEFAULTS } from '../../../domain/style/styleDefaults'

// 编辑器预设已下沉到 domain：顶部工具栏样式浮层与右栏共用同一份，避免两套定义漂移。
export { EDITOR_STYLE_PRESETS } from '../../../domain/style/editorStyleOptions'

// 节点预设已随「节点卡片」Tab 下线：节点外观预设统一由
// domain/style/nodeStyleTemplate.ts 的 NODE_STYLE_TEMPLATE_PRESETS 提供。
export const EDGE_STYLE_PRESETS: Array<{ label: string; style: DefaultEdgeStyle }> = [
  { label: '默认', style: STYLE_CONFIG_DEFAULTS.defaultEdgeStyle },
  { label: '柔和', style: { lineMode: 'smoothstep', lineStyle: 'solid', color: '#60a5fa', lineWidth: 1.2, arrow: true, arrowSize: 12, arrowShape: 'hollow', arrowPosition: 'end' } },
  { label: '虚线', style: { lineMode: 'smoothstep', lineStyle: 'dashed', color: '#94a3b8', lineWidth: 1.2, arrow: false, arrowSize: 12, arrowShape: 'hollow', arrowPosition: 'end' } },
  { label: '强调', style: { lineMode: 'straight', lineStyle: 'solid', color: '#e74c3c', lineWidth: 2.4, arrow: true, arrowSize: 18, arrowShape: 'solid', arrowPosition: 'end' } },
  { label: '双向', style: { lineMode: 'smoothstep', lineStyle: 'solid', color: '#8b5cf6', lineWidth: 1.6, arrow: true, arrowSize: 12, arrowShape: 'solid', arrowPosition: 'both' } },
  { label: '弧线', style: { lineMode: 'curve', lineStyle: 'solid', curveControl: { u: 0.5, v: 0.35 }, color: '#7f8c8d', lineWidth: 1.2, arrow: true, arrowSize: 12, arrowShape: 'hollow', arrowPosition: 'end' } },
]

