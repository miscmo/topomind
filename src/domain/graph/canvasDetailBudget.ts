/**
 * 画布远景 detail 预算（L0 / L1 / L2）。
 *
 * 【为什么不是 LOD】2026-12-13 已拆除「按从属树深度隐藏节点」的语义 LOD 管线：
 * 隐藏节点会牵动边锚点、框选、编组、落盘尺寸与持久化。这里只裁「每个已挂载节点的
 * 渲染复杂度」——拓扑 1:1 保留、节点数据不动、命中与选中照旧，只按镜头给每个挂载
 * 节点一个 DOM 预算。
 *
 * 成本根因：`onlyRenderVisibleElements` 的可见集合面积 ∝ 1/zoom²，30% 时视口内挂载
 * 651 节点 / 650 边（100% 时 73 / 80）；Blink `PaintArtifactCompositor::Update` 单次
 * 耗时 23~46ms（100% 时 3.7ms），与挂载节点的 DOM 复杂度成正比。因此远景真正的
 * 预算不是「再藏掉一些节点」，而是把每个仍挂载的节点从几十个 DOM 元素压到几个。
 *
 * 分档（raw zoom，参考倍率 1 = 100%，画布合法域 0.3~2）：
 *   L0 完整  ：zoom ≥ 0.75          —— 默认 100% 与既有行为逐像素一致
 *   L1 低细节：0.5 ≤ zoom < 0.75    —— 去选择控件 / 标题装饰 / 正文订阅，边不挂标签
 *   L2 远景  ：zoom < 0.5           —— 只留色块 + 标题 + 描边 + 单条 BaseEdge
 *
 * 滞回：降档用下阈（0.75 / 0.5），回升用上阈（0.80 / 0.55，各 +0.05），避免镜头停在
 * 阈值附近时整屏节点来回切换档位。首次计算（previousTier = 0）直接按下阈取自然档。
 *
 * 纯 TS、零依赖：Node 门禁可直接真跑本模块的档位语义。
 */
export type CanvasDetailTier = 0 | 1 | 2

/** 降档下阈：raw zoom 低于它就进入对应档位。 */
export const CANVAS_DETAIL_L1_BELOW_ZOOM = 0.75
export const CANVAS_DETAIL_L2_BELOW_ZOOM = 0.5
/** 回升上阈：RAW zoom 高于它才回到上一档（+0.05 滞回带）。 */
export const CANVAS_DETAIL_L1_RESTORE_ZOOM = 0.8
export const CANVAS_DETAIL_L2_RESTORE_ZOOM = 0.55

/** 脏值 / 历史值保守归 L0（完整），绝不因为一个坏读数把整屏节点降档。 */
export function normalizeCanvasDetailTier(value: unknown): CanvasDetailTier {
  return value === 1 || value === 2 ? value : 0
}

/**
 * 按镜头倍率与上一档位求当前档位（带滞回）。
 *
 * 非有限 zoom 按 100% 处理（完整档），脏输入不降级。
 */
export function resolveCanvasDetailTier(rawZoom: number, previousTier: unknown = 0): CanvasDetailTier {
  const zoom = Number.isFinite(rawZoom) ? rawZoom : 1
  const previous = normalizeCanvasDetailTier(previousTier)

  // 降档：跨过下阈立刻落档（程序化直达 30% 时一步到 L2，不会停在 L1）。
  if (zoom < CANVAS_DETAIL_L2_BELOW_ZOOM) return 2
  if (previous === 2) {
    if (zoom < CANVAS_DETAIL_L2_RESTORE_ZOOM) return 2
    return zoom >= CANVAS_DETAIL_L1_RESTORE_ZOOM ? 0 : 1
  }
  if (zoom < CANVAS_DETAIL_L1_BELOW_ZOOM) return 1
  // 回升：只有越过上阈才回到完整档，滞回带内保持原档。
  if (previous === 1 && zoom < CANVAS_DETAIL_L1_RESTORE_ZOOM) return 1
  return 0
}

/**
 * 档位 → 节点渲染细节级别（沿用 KnowledgeCard 既有的 detailLevel 语义）：
 *   2 = 完整、1 = 低细节、0 = 极简。
 */
export function detailLevelForCanvasTier(tier: CanvasDetailTier): 0 | 1 | 2 {
  if (tier === 0) return 2
  if (tier === 1) return 1
  return 0
}
