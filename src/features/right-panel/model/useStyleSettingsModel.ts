/**
 * 「连线样式与关系」分区的数据模型（P4 精简）。
 *
 * 节点外观已统一由全局模板库管理，画布设置里不再有任何逐节点 / 批量的
 * 逐节点 / 批量的散装外观写入口已随浮动工具栏一起下线，
 * 这里只保留连线样式与连线关系所需的状态。
 */
import { useCallback, useEffect, useState } from 'react'
import { useGraphUiStore } from '../../../stores/graphUiStore'
import { useRightPanelStore } from '@/stores/rightPanelStore'
import { useOptionalGraphContext } from '../../../contexts/GraphContext'
// 设置页不在 GraphStoreProvider 内：用可选版本读画布选中态，缺失时得到恒空快照。
// 绝不能改回 useGraphStore —— 那会在设置页抛 Missing GraphStoreProvider。
import { useOptionalGraphStore } from '../../../stores/graphStore'
import { useStorage } from '../../../core/storage'
import type { DefaultEdgeStyle } from '../../../types/uiStoreTypes'
import { STYLE_CONFIG_DEFAULTS } from '../../../domain/style/styleDefaults'
import { EDGE_STYLE_PRESETS } from './stylePresets'

export function useStyleSettingsModel(_active = true) {
  const storage = useStorage()
  const selectedEdgeId = useGraphUiStore((s) => s.selectedEdgeId)
  const defaultEdgeStyle = useGraphUiStore((s) => s.defaultEdgeStyle)
  const setDefaultEdgeStyle = useGraphUiStore((s) => s.setDefaultEdgeStyle)
  const graph = useOptionalGraphContext()

  const selectedEdge = useOptionalGraphStore((s) => selectedEdgeId ? s.edgesMap.get(selectedEdgeId) : null)
  // 连线两端要展示节点标题而不是内部 id —— UI 上只呈现用户能理解的内容。
  // 节点缺失或标题为空时回退为"未命名节点"，不回退成 id。
  const selectedEdgeSourceLabel = useOptionalGraphStore((s) => {
    const id = selectedEdge?.source
    if (!id) return ''
    return s.nodesMap.get(id)?.data.label?.trim() || '未命名节点'
  })
  const selectedEdgeTargetLabel = useOptionalGraphStore((s) => {
    const id = selectedEdge?.target
    if (!id) return ''
    return s.nodesMap.get(id)?.data.label?.trim() || '未命名节点'
  })
  const currentEdgeStyle = selectedEdge?.data
    ? {
        lineMode: selectedEdge.data.lineMode ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.lineMode,
        lineStyle: selectedEdge.data.lineStyle ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.lineStyle,
        // 必须带上曲线控制点，否则样式面板的弯曲位置/幅度滑杆永远显示缺省值
        curveControl: selectedEdge.data.curveControl ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.curveControl ?? null,
        color: selectedEdge.data.color ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.color,
        lineWidth: selectedEdge.data.lineWidth ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.lineWidth,
        arrow: selectedEdge.data.arrow ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.arrow,
        arrowSize: selectedEdge.data.arrowSize ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.arrowSize,
        arrowShape: selectedEdge.data.arrowShape ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.arrowShape,
        arrowPosition: selectedEdge.data.arrowPosition ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.arrowPosition,
      }
    : defaultEdgeStyle

  // 样式面板的小 Tab 放在 store 中：右键菜单"连线样式"等外部入口需要
  // 在面板未挂载/折叠时也能确定性地切到连线 Tab。
  const activeTab = useRightPanelStore((s) => s.stylePanelTab)
  const setActiveTab = useRightPanelStore((s) => s.setStylePanelTab)
  const [expandedState, setExpandedState] = useState<{ edgeId: string | null; blocks: Record<string, boolean> }>(() => {
    const blocks: Record<string, boolean> = selectedEdgeId ? { ownEdge: true, defaultEdge: false } : {}
    return { edgeId: selectedEdgeId, blocks }
  })
  const [saveError, setSaveError] = useState('')

  // 选中边切换时：展开「本边」、收起「默认样式」（渲染期调整，等价旧 effect 的 setExpandedBlocks）。
  if (expandedState.edgeId !== selectedEdgeId) {
    setExpandedState({
      edgeId: selectedEdgeId,
      blocks: selectedEdgeId ? { ...expandedState.blocks, ownEdge: true, defaultEdge: false } : expandedState.blocks,
    })
  }
  const expandedBlocks = expandedState.blocks

  useEffect(() => {
    if (!selectedEdgeId) return
    setActiveTab('edges')
  }, [selectedEdgeId, setActiveTab])

  const toggleBlock = useCallback((key: string) => {
    setExpandedState(prev => {
      const isCurrentlyExpanded = prev.blocks[key] ?? (key === 'defaultEdge' ? false : true)
      return { ...prev, blocks: { ...prev.blocks, [key]: !isCurrentlyExpanded } }
    })
  }, [])

  const writeStyleConfig = useCallback((patch: Parameters<typeof storage.writeConfig>[0]) => {
    setSaveError('')
    void storage.writeConfig(patch).catch((e) => {
      setSaveError(e instanceof Error ? e.message : String(e))
    })
  }, [storage])

  const updateDefaultStyle = useCallback((patch: Partial<DefaultEdgeStyle>) => {
    const next = { ...defaultEdgeStyle, ...patch }
    setDefaultEdgeStyle(patch)
    writeStyleConfig({ defaultEdgeStyle: next })
  }, [defaultEdgeStyle, setDefaultEdgeStyle, writeStyleConfig])

  const applyToSelectedEdge = useCallback((patch: Partial<DefaultEdgeStyle>) => {
    if (!selectedEdgeId) return
    void graph?.updateEdgeStyle(selectedEdgeId, patch)
  }, [selectedEdgeId, graph])

  const applyEdgePreset = useCallback((preset: typeof EDGE_STYLE_PRESETS[number]) => {
    setDefaultEdgeStyle(preset.style)
    writeStyleConfig({ defaultEdgeStyle: preset.style })
  }, [setDefaultEdgeStyle, writeStyleConfig])

  return {
    state: {
      activeTab,
      expandedBlocks,
      saveError,
      selectedEdge,
      selectedEdgeSourceLabel,
      selectedEdgeTargetLabel,
      defaultEdgeStyle,
      currentEdgeStyle,
    },
    actions: {
      setActiveTab,
      toggleBlock,
      updateDefaultStyle,
      applyToSelectedEdge,
      applyEdgePreset,
    }
  }
}
