/**
 * 画布设置 ·「当前画布节点」：一次性统一当前房间所有节点的外观。
 *
 * 与下方「节点与连线样式」分区的区别：
 *  - 那个分区改的是工作区全局**默认**样式，节点自带的 nodeStyle 会覆盖它
 *    （KnowledgeCard 的边框色还优先取 domainColor），所以历史节点常常「改了没反应」；
 *  - 这里是把三项显式写进当前画布每一个节点的 nodeStyle，走 graph.updateNodesStyle
 *    唯一写入口（一次 setNodes + saveLater），因此必然生效、可撤销、会落盘；
 *    同时同步写回全局默认，让之后新建的节点也继承同一套外观。
 *
 * 只覆盖圆角 / 边框宽度 / 边框颜色这三个键，节点已有的字号、字色、标题显隐等
 * 自有样式原样保留。按钮式提交而非逐帧写入：批量覆盖所有节点是重操作，
 * 取色器拖动时不应该每一帧都触发一次全图 setNodes + 写配置。
 */
import { memo, useCallback, useEffect, useState } from 'react'
import { useStorage } from '@/core/storage'
import { useGraphContext } from '@/contexts/GraphContext'
import { useGraphUiStore } from '@/stores/graphUiStore'
import { useGraphStore, useGraphStoreApi } from '@/stores/graphStore'
import { useActiveCanvasReadOnly } from '@/stores/canvasReadOnlyStore'
import { NODE_STYLE_NUMBER_LIMITS, clampNumber } from '@/domain/style/styleConstraints'
import { STYLE_CONFIG_DEFAULTS } from '@/domain/style/styleDefaults'
import { TM_UI } from '@/shared/ui/controlStyles'

const ROW = 'flex items-center gap-2'
const ROW_LABEL = 'tm-label w-[64px] shrink-0'
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/
// 原生取色器只认 6 位 hex；工作区配置里若存了其它写法，回退到配置真源的默认值。
const FALLBACK_BORDER_COLOR = STYLE_CONFIG_DEFAULTS.defaultNodeStyle.borderColor

function readNumber(raw: string, fallback: number, limits: { min: number; max: number }): number {
  const value = Number(raw)
  return raw.trim() !== '' && Number.isFinite(value)
    ? clampNumber(value, limits.min, limits.max)
    : fallback
}

export default memo(function CanvasNodeStyleSettings() {
  const storage = useStorage()
  const graph = useGraphContext()
  const graphStoreApi = useGraphStoreApi()
  const defaultNodeStyle = useGraphUiStore((s) => s.defaultNodeStyle)
  const setDefaultNodeStyle = useGraphUiStore((s) => s.setDefaultNodeStyle)
  const readOnly = useActiveCanvasReadOnly()
  // 只订阅数量：节点拖动每帧改坐标，订阅整个 nodes 数组会让设置页跟着重渲染。
  const nodeCount = useGraphStore((s) => s.nodes.length)

  const [radius, setRadius] = useState(() => String(defaultNodeStyle.borderRadius))
  const [borderWidth, setBorderWidth] = useState(() => String(defaultNodeStyle.borderWidth))
  const [borderColor, setBorderColor] = useState(() => (
    HEX_COLOR.test(defaultNodeStyle.borderColor) ? defaultNodeStyle.borderColor : FALLBACK_BORDER_COLOR
  ))
  const [appliedCount, setAppliedCount] = useState(0)
  const [error, setError] = useState('')

  // 全局默认样式在样式分区 / 预设里被改动时，这里的三个输入跟着同步。
  useEffect(() => {
    setRadius(String(defaultNodeStyle.borderRadius))
    setBorderWidth(String(defaultNodeStyle.borderWidth))
    setBorderColor(HEX_COLOR.test(defaultNodeStyle.borderColor)
      ? defaultNodeStyle.borderColor
      : FALLBACK_BORDER_COLOR)
  }, [defaultNodeStyle.borderRadius, defaultNodeStyle.borderWidth, defaultNodeStyle.borderColor])

  const applyToAll = useCallback(async () => {
    const patch = {
      borderRadius: readNumber(radius, defaultNodeStyle.borderRadius, NODE_STYLE_NUMBER_LIMITS.borderRadius),
      borderWidth: readNumber(borderWidth, defaultNodeStyle.borderWidth, NODE_STYLE_NUMBER_LIMITS.borderWidth),
      borderColor: HEX_COLOR.test(borderColor) ? borderColor : defaultNodeStyle.borderColor,
    }
    const ids = graphStoreApi.getState().nodes.map((node) => node.id)
    if (ids.length === 0) {
      setError('当前画布没有节点')
      return
    }
    try {
      await graph.updateNodesStyle(ids, patch)
      setDefaultNodeStyle(patch)
      await storage.writeConfig({ defaultNodeStyle: { ...defaultNodeStyle, ...patch } })
      setAppliedCount(ids.length)
      setError('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [radius, borderWidth, borderColor, defaultNodeStyle, graph, graphStoreApi, setDefaultNodeStyle, storage])

  return (
    <div data-tm-canvas-node-style="" className="flex flex-col gap-2">
      <p className="tm-hint leading-relaxed">
        统一覆盖当前画布全部 {nodeCount} 个节点的圆角 / 边框 / 颜色，并同步设为新建节点的默认外观；其它自有样式保留。
      </p>

      <div className={ROW}>
        <span className={ROW_LABEL}>圆角</span>
        <input
          type="number"
          aria-label="节点圆角"
          data-tm-canvas-node-style-radius=""
          min={NODE_STYLE_NUMBER_LIMITS.borderRadius.min}
          max={NODE_STYLE_NUMBER_LIMITS.borderRadius.max}
          step={1}
          value={radius}
          onChange={(event) => setRadius(event.target.value)}
          className="min-w-0 flex-1 tm-input"
        />
        <span className="tm-hint">px</span>
      </div>

      <div className={ROW}>
        <span className={ROW_LABEL}>边框</span>
        <input
          type="number"
          aria-label="边框粗细"
          data-tm-canvas-node-style-border-width=""
          min={NODE_STYLE_NUMBER_LIMITS.borderWidth.min}
          max={NODE_STYLE_NUMBER_LIMITS.borderWidth.max}
          step={1}
          value={borderWidth}
          onChange={(event) => setBorderWidth(event.target.value)}
          className="min-w-0 flex-1 tm-input"
        />
        <span className="tm-hint">px</span>
      </div>

      <div className={ROW}>
        <span className={ROW_LABEL}>边框色</span>
        <input
          type="color"
          aria-label="边框颜色"
          data-tm-canvas-node-style-border-color=""
          value={HEX_COLOR.test(borderColor) ? borderColor : FALLBACK_BORDER_COLOR}
          onChange={(event) => setBorderColor(event.target.value)}
          className={TM_UI.colorInput + ' min-w-0 flex-1'}
        />
      </div>

      <button
        type="button"
        data-tm-canvas-node-style-apply=""
        disabled={readOnly || nodeCount === 0}
        onClick={() => void applyToAll()}
        className="tm-btn tm-btn--primary"
      >
        应用到当前画布全部节点
      </button>

      <div data-tm-canvas-node-style-status="" data-tm-canvas-node-style-applied={appliedCount} className="tm-hint">
        {error
          ? `应用失败：${error}`
          : appliedCount > 0
            ? `已应用 ${appliedCount} 个节点，并保存为默认外观`
            : '尚未应用'}
      </div>
      {readOnly && (
        <div className="tm-hint">画布只读中 · 回到 100% 后可应用</div>
      )}
    </div>
  )
})
