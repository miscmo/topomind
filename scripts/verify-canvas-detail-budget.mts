/**
 * 画布远景 detail 预算（L0/L1/L2）验证：纯函数 esbuild 真跑 + 源码接线契约。
 *
 * 跑法：npm run verify:canvas:detail-budget
 *
 * 契约范围：
 *  - 档位真源 domain/graph/canvasDetailBudget.ts：阈值 / 滞回 / 脏值保守 / 细节级别映射；
 *  - 写入链路：graphUiStore.canvasDetailTier 只在跨档时写，且只允许活跃标签页写
 *    （多标签页常驻挂载，后台房间倍率不得污染当前画布档位）；endZooming 不重置远景档位；
 *  - 消费链路：KnowledgeCard（L1 静态正文占位 / L2 不挂正文、去装饰）、FloatingEdge
 *    （L1+ 不挂中点浮层）、HtmlCardPreview（L2 降级摘要，保留 HTMLCARD_LOD_MIN_ZOOM）、
 *    GraphCanvas（根宿主 data-tm-canvas-detail-tier）；
 *  - 不变量：拓扑 1:1、锚点壳 / 视觉壳 / 描边层 / 标题 span[title] / Handle 恒保留，
 *    L0 逐像素不变；不做按节点隐藏、不做硬上限。
 */
import { readGalaxyText } from './lib/source-galaxy.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const readSrc = (p: string) => readGalaxyText(new URL('../' + p, import.meta.url)).replace(/\r\n/g, '\n')

const { build } = await import('esbuild')
const { fileURLToPath } = await import('node:url')

async function loadBundled(relative: string): Promise<Record<string, any>> {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL(relative, import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  return await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`) as Record<string, any>
}

// ---- 1) 纯函数真跑：阈值 / 滞回 / 脏值 / 细节级别 ----
const budget = await loadBundled('../src/domain/graph/canvasDetailBudget.ts')
const {
  CANVAS_DETAIL_L1_BELOW_ZOOM,
  CANVAS_DETAIL_L2_BELOW_ZOOM,
  CANVAS_DETAIL_L1_RESTORE_ZOOM,
  CANVAS_DETAIL_L2_RESTORE_ZOOM,
  normalizeCanvasDetailTier,
  resolveCanvasDetailTier,
  detailLevelForCanvasTier,
} = budget

assert.equal(CANVAS_DETAIL_L1_BELOW_ZOOM, 0.75)
assert.equal(CANVAS_DETAIL_L2_BELOW_ZOOM, 0.5)
assert.equal(CANVAS_DETAIL_L1_RESTORE_ZOOM, 0.8)
assert.equal(CANVAS_DETAIL_L2_RESTORE_ZOOM, 0.55)
assert.ok(CANVAS_DETAIL_L1_RESTORE_ZOOM > CANVAS_DETAIL_L1_BELOW_ZOOM, 'L1 回升阈必须高于降档阈（滞回）')
assert.ok(CANVAS_DETAIL_L2_RESTORE_ZOOM > CANVAS_DETAIL_L2_BELOW_ZOOM, 'L2 回升阈必须高于降档阈（滞回）')

// 1a) 首次计算（previousTier = 0）按下阈取自然档
assert.equal(resolveCanvasDetailTier(1.0), 0)
assert.equal(resolveCanvasDetailTier(2.0), 0)
assert.equal(resolveCanvasDetailTier(0.75), 0, '恰好 0.75 仍是完整档（下阈严格小于）')
assert.equal(resolveCanvasDetailTier(0.7499), 1)
assert.equal(resolveCanvasDetailTier(0.6), 1)
assert.equal(resolveCanvasDetailTier(0.5), 1, '恰好 0.5 是低细节档（尚未进入 L2）')
assert.equal(resolveCanvasDetailTier(0.4999), 2)
assert.equal(resolveCanvasDetailTier(0.3), 2, '画布下限 30% 直达 L2')

// 1b) 滞回：降档用下阈，回升用上阈
assert.equal(resolveCanvasDetailTier(0.74, 0), 1)
assert.equal(resolveCanvasDetailTier(0.76, 1), 1, '滞回带 [0.75, 0.80) 内 L1 保持')
assert.equal(resolveCanvasDetailTier(0.79, 1), 1)
assert.equal(resolveCanvasDetailTier(0.8, 1), 0, '越过 0.80 才回 L0')
assert.equal(resolveCanvasDetailTier(0.76, 0), 0, '未跨下阈的 L0 保持 L0')
assert.equal(resolveCanvasDetailTier(0.54, 2), 2, '滞回带 [0.50, 0.55) 内 L2 保持')
assert.equal(resolveCanvasDetailTier(0.55, 2), 1, '越过 0.55 回到 L1')
assert.equal(resolveCanvasDetailTier(0.52, 1), 1, 'L1 降回 L2 必须跌破 0.50')
assert.equal(resolveCanvasDetailTier(0.49, 1), 2)
assert.equal(resolveCanvasDetailTier(0.85, 2), 0, 'L2 一步越过 0.80 直达 L0')
assert.equal(resolveCanvasDetailTier(0.76, 2), 1, 'L2 在 [0.55, 0.80) 回到 L1')
assert.equal(resolveCanvasDetailTier(0.3, 0), 2, '程序化直达 30% 一步到 L2，不停在 L1')

// 1c) 抖动稳定：在阈值附近来回抖动不翻档
{
  let tier = 0
  for (const z of [0.74, 0.76, 0.74, 0.76, 0.79, 0.76, 0.74]) {
    tier = resolveCanvasDetailTier(z, tier)
    assert.equal(tier, 1, `L1 滞回带内抖动保持 L1（zoom=${z}）`)
  }
  for (const z of [0.8, 0.79, 0.8, 0.76]) {
    tier = resolveCanvasDetailTier(z, tier)
    assert.equal(tier, 0, `越过 0.80 后保持 L0（zoom=${z}）`)
  }
  tier = resolveCanvasDetailTier(0.49, tier)
  assert.equal(tier, 2)
  for (const z of [0.52, 0.49, 0.54, 0.52]) {
    tier = resolveCanvasDetailTier(z, tier)
    assert.equal(tier, 2, `L2 滞回带内抖动保持 L2（zoom=${z}）`)
  }
  tier = resolveCanvasDetailTier(0.55, tier)
  assert.equal(tier, 1)
}

// 1d) 单调回放：从 100% 一路降到 30% 只降不升；再一路升回 100% 只升不降
{
  let tier = 0
  const down: number[] = []
  for (let z = 1.0; z >= 0.299; z -= 0.01) {
    const next = resolveCanvasDetailTier(z, tier)
    assert.ok(next >= tier, `降档扫描不得回升（zoom=${z.toFixed(2)}）`)
    assert.equal(Math.abs(next - tier) <= 1, true, '一次只跨一档')
    tier = next
    down.push(tier)
  }
  assert.deepEqual([down[0], down[down.length - 1]], [0, 2], '100%→30% 必到 L2')
  const up: number[] = []
  for (let z = 0.3; z <= 1.001; z += 0.01) {
    const next = resolveCanvasDetailTier(z, tier)
    assert.ok(next <= tier, `升档扫描不得回落（zoom=${z.toFixed(2)}）`)
    tier = next
    up.push(tier)
  }
  assert.deepEqual([up[0], up[up.length - 1]], [2, 0], '30%→100% 必回 L0')
}

// 1e) 脏值保守：不因为坏读数把整屏节点降档
assert.equal(resolveCanvasDetailTier(Number.NaN), 0, 'NaN 按 100% 处理 → L0')
assert.equal(resolveCanvasDetailTier(Number.POSITIVE_INFINITY), 0)
assert.equal(resolveCanvasDetailTier(Number.NEGATIVE_INFINITY), 0)
assert.equal(resolveCanvasDetailTier(Number.NaN, 2), 0, 'NaN 按 100% 处理，从 L2 升回 L0')
assert.equal(resolveCanvasDetailTier(0.6, 99), 1, '非法上一档归 0 后重新计算')
assert.equal(resolveCanvasDetailTier(1.0, '2'), 0, '字符串脏档位保守归 0')
assert.equal(normalizeCanvasDetailTier(0), 0)
assert.equal(normalizeCanvasDetailTier(1), 1)
assert.equal(normalizeCanvasDetailTier(2), 2)
for (const dirty of [-1, 3, 99, 1.5, '1', '2', null, undefined, Number.NaN]) {
  assert.equal(normalizeCanvasDetailTier(dirty), 0, `脏档位 ${String(dirty)} 归 L0`)
}

// 1f) 档位 → 细节级别（沿用 KnowledgeCard 既有语义：2 完整 / 1 低细节 / 0 极简）
assert.equal(detailLevelForCanvasTier(0), 2)
assert.equal(detailLevelForCanvasTier(1), 1)
assert.equal(detailLevelForCanvasTier(2), 0)

// 1g) 模块必须是纯 TS（零 React / 零 store 依赖），门禁才能在 Node 真跑
const budgetSrc = await readSrc('src/domain/graph/canvasDetailBudget.ts')
assert.ok(!/from\s+['"]react/.test(budgetSrc) && !budgetSrc.includes('@/'), '档位模块必须零依赖纯 TS')
assert.ok(budgetSrc.includes('export type CanvasDetailTier = 0 | 1 | 2'), '档位类型必须是 0 | 1 | 2 字面量联合')

// ---- 2) 写入链路 ----
const storeSrc = await readSrc('src/stores/graphUiStore.ts')
assert.ok(storeSrc.includes("from '../domain/graph/canvasDetailBudget.ts'"), 'store 必须从档位真源导入（不得另写一套阈值）')
assert.ok(storeSrc.includes('canvasDetailTier: CanvasDetailTier'), 'store 接口必须声明 canvasDetailTier')
assert.ok(storeSrc.includes('| \'canvasDetailTier\' |') || storeSrc.includes("'canvasDetailTier'"), '初始状态 Pick 清单必须含 canvasDetailTier')
assert.ok(storeSrc.includes('canvasDetailTier: 0,'), '初始档位必须是 0（完整档，老档零变化）')
assert.ok(storeSrc.includes('setCanvasDetailTier: (canvasDetailTier) => set({'), '必须提供 setCanvasDetailTier')
assert.ok(storeSrc.includes('canvasDetailTier: normalizeCanvasDetailTier(canvasDetailTier)'), '写入必须经 normalize 归一')

const gestureSrc = await readSrc('src/features/graph/GraphCanvas/model/useGraphCanvasModel.parts/useCanvasViewportGesture.ts')
assert.ok(gestureSrc.includes('resolveCanvasDetailTier'), '手势模块必须消费档位真源')
assert.ok(gestureSrc.includes('resolveCanvasDetailTier(nextZoom, detailTierRef.current)'), '按上一档位 + 当前 zoom 带滞回求档')
assert.ok(gestureSrc.includes('const detailTierRef = useRef<CanvasDetailTier>(0)'), '档位 ref 必须是本画布自己的真源')
assert.ok(gestureSrc.includes('isCanvasActive && useGraphUiStore.getState().canvasDetailTier !== detailTierRef.current'),
  '只有活跃标签页且与全局档位不同才写 store（不是每帧写）')
assert.equal((gestureSrc.match(/setCanvasDetailTier\(/g) || []).length, 1, '手势链路只允许一处 setCanvasDetailTier 写入')
assert.ok(gestureSrc.includes('isCanvasActive: boolean'), '手势 hook 必须接收活跃标志')
assert.ok(gestureSrc.includes('}, [isCanvasActive])'), 'updateZoomLevel 必须依赖 isCanvasActive：切回活跃时重跑对齐档位')
{
  const endZoomingStart = gestureSrc.indexOf('const endZooming = useCallback')
  const handleMoveStart = gestureSrc.indexOf('const handleMove = useCallback')
  assert.ok(endZoomingStart > 0 && handleMoveStart > endZoomingStart, '手势模块必须仍导出 endZooming / handleMove')
  const endZoomingBody = gestureSrc.slice(endZoomingStart, handleMoveStart)
  assert.ok(!endZoomingBody.includes('setCanvasDetailTier') && !endZoomingBody.includes('detailTierRef'),
    'endZooming 不得重置远景档位（远景是持久态，不是手势瞬态）')
}
const modelSrc = await readSrc('src/features/graph/GraphCanvas/model/useGraphCanvasModel.ts')
assert.ok(modelSrc.includes('isCanvasActive: activeTabId === tabId'), '模型必须把本标签页活跃状态传给手势 hook')

// ---- 3) 消费链路 ----
const cardModelSrc = await readSrc('src/features/graph/GraphCanvas/nodes/KnowledgeCard/model/useKnowledgeCardModel.ts')
assert.ok(cardModelSrc.includes('useGraphUiStore((state) => state.canvasDetailTier)'), '卡片模型必须订阅档位')
assert.ok(cardModelSrc.includes('canvasDetailTier,'), '卡片模型必须把档位传给卡片')

const cardSrc = await readSrc('src/features/graph/GraphCanvas/nodes/KnowledgeCard/KnowledgeCard.tsx')
assert.ok(cardSrc.includes("from '../../../../../domain/graph/canvasDetailBudget.ts'"), '卡片必须消费档位真源')
assert.ok(cardSrc.includes('detailLevelForCanvasTier(canvasDetailTier)'), 'detailLevel 必须由档位派生')
assert.ok(cardSrc.includes('const detailLevel = detailLevelForCanvasTier(canvasDetailTier)'),
  'detailLevel 只能由镜头档位派生，不得在缩放手势中临时降级')
assert.equal(cardSrc.includes('zoomDegradedDuringZoom'), false,
  '真实 DOM 直出模式下不得存在缩放期间强制最低档的视觉降级')
assert.ok(cardSrc.includes('isLowDetail ? undefined : <NodeHeaderLeading'), 'L1/L2 不渲染标题左侧装饰')
assert.ok(cardSrc.includes('isLowDetail ? undefined : <NodeHeaderTrailing'), 'L1/L2 不渲染标题右侧装饰')
assert.ok(cardSrc.includes('hasNodeBody && primaryDocumentId && !isMinimalDetail'), 'L2 不挂节点正文')
assert.ok(cardSrc.includes('data-tm-node-body-static="true"'), 'L1 正文必须是静态占位（不挂订阅）')
assert.ok(cardSrc.includes('data-tm-node-body={id}'), '正文语义宿主必须保留')
// 禁项：不得把标题整块卸载（旧 LOD 契约）；不得按 zoom 另算档位
assert.equal(cardSrc.includes('isMinimalDetail ? null'), false, '标题不得整块卸载成纯色块')
assert.ok(!cardSrc.includes('detailTierForZoom('), '不得回退到旧的按 zoom 卸载分档')
// 拓扑不变量：锚点壳 / 视觉壳 / 描边层 / NodeResizer / Handle 契约片段必须保留
assert.ok(cardSrc.includes('data-tm-glyph-layer="true"') && cardSrc.includes('data-tm-card-anchor="true"'), '锚点壳与视觉壳语义宿主必须保留')
assert.ok(cardSrc.includes('<NodeResizer') && cardSrc.includes('!isLowDetail && !isMultiSelected && !canvasReadOnly'), 'NodeResizer 只在低细节档收起，L0 恒挂载')
assert.ok(cardSrc.includes('showConnectHandle = handleConnectable && showSelectionControls'), '连线手柄显隐契约不变')
assert.ok(cardSrc.includes('showConnectHandle ? "opacity-100 cursor-crosshair"'), '可见手柄的 class 契约不变')
assert.ok(cardSrc.includes('showConnectHandle ? "opacity-100 cursor-crosshair" : "invisible pointer-events-none"')
  && cardSrc.includes('w-0 h-0 border-none invisible'),
  '隐藏手柄必须用 invisible（visibility:hidden）而不是 opacity:0，避免 opacity < 1 触发合成/绘制层推高 Layerize')
assert.ok(cardSrc.includes('data-tm-node-stroke="true"'), '描边层恒保留')
assert.ok(cardSrc.includes('buildCenteredNodeStroke(isConnectTarget ? 2 : (nodeStyle.borderWidth ?? 1))'), '描边居中 box-shadow 契约不变')
assert.ok(cardSrc.includes('const glyphLayerStyle = useMemo<CSSProperties>(() => ({ borderRadius: 0 }), [])'), '视觉壳恒不做 transform')
// L2 仍保留标题：NodeHeader 始终渲染（showNodeTitle 分支），L2 不得裁剪标题
assert.ok(/showNodeTitle && \(\s*\n\s*<NodeHeader/.test(cardSrc), '标题必须仍由 NodeHeader 渲染（L2 lint 读取的 span[title] 存在）')
// 节庆门禁锁的标题装饰类名仍由共享 header 持有
const headerSrc = await readSrc('src/features/graph/GraphCanvas/nodes/shared/nodeHeader.tsx')
assert.ok(headerSrc.includes('tm-card-detail'), '共享 header 必须保留 tm-card-detail 装饰层')

const edgeSrc = await readSrc('src/features/graph/GraphCanvas/edges/FloatingEdge.tsx')
assert.ok(edgeSrc.includes('useGraphUiStore((s) => s.canvasDetailTier)'), '边必须订阅档位')
assert.ok(edgeSrc.includes('canvasDetailTier === 0 && (showToolbar || showAnchorHandles || showRelationLabel)'),
  'L1/L2 不挂中点浮层（标签 / 锚点 / 弯曲手柄 / 工具栏）')
assert.ok(edgeSrc.includes('<BaseEdge') && edgeSrc.includes('data-tm-edge-relation-label'), '边本体与标签契约仍在（L0 可用）')

const htmlSrc = await readSrc('src/features/graph/GraphCanvas/containers/htmlcard/HtmlCardPreview.tsx')
assert.ok(htmlSrc.includes('useGraphUiStore((state) => state.canvasDetailTier)'), 'HTML 卡片必须订阅档位')
assert.ok(htmlSrc.includes('canvasDetailTier >= 2'), 'L2 必须降级为摘要（不挂 iframe）')
assert.ok(htmlSrc.includes('state.transform[2] < HTMLCARD_LOD_MIN_ZOOM'), '必须保留 HTMLCARD_LOD_MIN_ZOOM 阈值接线')
assert.ok(htmlSrc.includes('acquireFrameLease(storeApi,'), '挂载预算租约接线不得丢失')
assert.ok(htmlSrc.includes('data-tm-htmlcard-lod="true"'), '远景降级摘要宿主仍保留')

const canvasSrc = await readSrc('src/features/graph/GraphCanvas/GraphCanvas.tsx')
assert.ok(canvasSrc.includes('useGraphUiStore.subscribe(')
  && canvasSrc.includes("host.setAttribute('data-tm-canvas-detail-tier', tier)"),
  '画布根宿主必须通过 store 订阅直写 detail-tier 属性，不订阅 React state 重渲染整棵树')
assert.equal(canvasSrc.includes('data-tm-canvas-detail-tier={canvasDetailTier}'), false,
  '根宿主不得把 detail-tier 放进 React 渲染属性（跨档会重渲染 GraphCanvas 全树）')
assert.ok(canvasSrc.includes('NORMAL_SEMANTIC_ZOOM_VARS') && !canvasSrc.includes('semanticZoomVarsForZoom('),
  '语义变量恒等契约不变')

// ---- 4) 总入口登记 ----
const verifyAllSrc = await readFile(new URL('./verify-all.mjs', import.meta.url), 'utf-8')
assert.ok(verifyAllSrc.includes("'verify:canvas:detail-budget'"), 'verify:canvas:detail-budget 必须登记进 verify-all STEPS')
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf-8'))
assert.ok(typeof pkg.scripts['verify:canvas:detail-budget'] === 'string', 'package.json 必须登记 verify:canvas:detail-budget')
assert.ok(typeof pkg.scripts['verify:canvas:detail-budget:gui'] === 'string', 'package.json 必须登记 verify:canvas:detail-budget:gui')

console.log(`CANVAS_DETAIL_BUDGET_VERIFIED: 阈值 ${CANVAS_DETAIL_L2_BELOW_ZOOM}/${CANVAS_DETAIL_L1_BELOW_ZOOM} 降档 · 滞回 ${CANVAS_DETAIL_L2_RESTORE_ZOOM}/${CANVAS_DETAIL_L1_RESTORE_ZOOM} 回升 · 写入仅活跃标签页 · L0 不变量锁定`)
