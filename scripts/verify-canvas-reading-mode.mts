/**
 * 画布「阅读模式」（按住 Space）+ 中键拖拽平移的静态契约 & 运行时单例验证。
 *
 * 跑法：npm run verify:canvas:reading
 *
 * 【契约 2026-12-21】
 *  - 空格从「编组 scoped 层级键」整体让给阅读模式：按住期间节点 / 连线 / 组覆盖层
 *    整层 pointer-events:none，任意落点左键拖拽 = 平移视口（只写 scrollLeft/Top），
 *    普通滚轮 = 左上角锚定缩放，单击 / 右键完全惰性；松开空格镜头与缩放保持。
 *  - 三入口仲裁（输入总线）：
 *      canvas-reading-pan  gesture/120（阅读模式左键平移，压过组手势 100）
 *      canvas-reading-mode gesture/96 （Space 按键层，只写模块布尔 + 宿主属性）
 *      canvas-fixed-pan    gesture/50 （空白左键 + 中键 button===1 平移）
 *  - scoped 已下线：组选中只剩 header 显式入口 + selected 模态，旧模块 / 旧标记不得残留。
 *  - GUI 冒烟已并入 verify-node-groups-gui.mjs（第 6d / 13 段）与 verify-node-groups-header-gui.mjs。
 */
import { readGalaxyText } from './lib/source-galaxy.mjs'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'

const readSrc = (p: string) => readGalaxyText(new URL('../' + p, import.meta.url))
const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')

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

// ---- 1) 运行时单例：真跑模块，状态翻转幂等且可复位 ----
const readingRuntime = await loadBundled('../src/features/graph/GraphCanvas/model/canvasReadingMode.ts')
assert.equal(readingRuntime.READING_MODE_KEY_CODE, 'Space', '阅读模式键必须是 Space')
assert.equal(readingRuntime.READING_MODE_ATTR, 'data-tm-canvas-reading',
  '宿主语义属性必须稳定为 data-tm-canvas-reading（CSS 与 GUI 门禁共同读数源）')
assert.equal(readingRuntime.isCanvasReadingModeActive(), false, '初始不得处于阅读模式')
readingRuntime.setCanvasReadingModeActive(true)
assert.equal(readingRuntime.isCanvasReadingModeActive(), true)
readingRuntime.setCanvasReadingModeActive(true)
assert.equal(readingRuntime.isCanvasReadingModeActive(), true, '重复置真必须幂等')
readingRuntime.resetCanvasReadingModeForTest()
assert.equal(readingRuntime.isCanvasReadingModeActive(), false, '复位后必须回到 false')

const [
  modeSrc, keySrc, panGestureSrc, frameSrc, baseCssSrc, tokensSrc,
  groupGestureSrc, pointerTargetSrc, headerStateSrc, groupFramesSrc, graphCanvasSrc,
  verifyAllSrc, groupsGuiSrc, headerGuiSrc, baselineSrc, pkgSrc,
] = await Promise.all([
  readSrc('src/features/graph/GraphCanvas/model/canvasReadingMode.ts'),
  readSrc('src/features/graph/GraphCanvas/model/useCanvasReadingMode.ts'),
  readSrc('src/features/graph/GraphCanvas/model/useFixedCanvasPanGesture.ts'),
  readSrc('src/features/graph/GraphCanvas/components/CanvasScrollFrame.tsx'),
  readSrc('src/styles/base.css'),
  readSrc('src/styles/tokens.css'),
  readSrc('src/features/graph/GraphCanvas/group/useGroupGesture.ts'),
  readSrc('src/features/graph/GraphCanvas/group/pointerTarget.ts'),
  readSrc('src/features/graph/GraphCanvas/group/useGroupHeaderState.ts'),
  readSrc('src/features/graph/GraphCanvas/components/CanvasGroupFrames.tsx'),
  readSrc('src/features/graph/GraphCanvas/GraphCanvas.tsx'),
  readSrc('scripts/verify-all.mjs'),
  readSrc('scripts/verify-node-groups-gui.mjs'),
  readSrc('scripts/verify-node-groups-header-gui.mjs'),
  readSrc('scripts/design-system-baseline.json'),
  readFile(new URL('../package.json', import.meta.url), 'utf8'),
])

const modeCode = strip(modeSrc)
const keyCode = strip(keySrc)
const panGestureCode = strip(panGestureSrc)
const frameCode = strip(frameSrc)
const groupGestureCode = strip(groupGestureSrc)
const pointerTargetCode = strip(pointerTargetSrc)
const headerStateCode = strip(headerStateSrc)

// ---- 2) 模块级运行时：无 React 依赖、只导出最小读写契约 ----
assert.ok(modeCode.includes('let active = false')
  && modeCode.includes('export function isCanvasReadingModeActive()')
  && modeCode.includes('export function setCanvasReadingModeActive(next: boolean)')
  && modeCode.includes('export function resetCanvasReadingModeForTest()'),
  '阅读模式运行时必须是模块级单例（事件热路径读布尔，不触发 React 重渲染）')
assert.ok(!modeCode.includes('useState') && !modeCode.includes('subscribe'),
  '运行时模块不得携带 React 状态或订阅')

// ---- 3) 按键层：Space 进入 / 松开退出 + 全部输入闸门 ----
assert.ok(keyCode.includes("id: 'canvas-reading-mode'")
  && keyCode.includes("phase: 'gesture'")
  && keyCode.includes('priority: 96')
  && keyCode.includes("types: ['keydown', 'keyup', 'windowblur']"),
  '按键层必须走输入总线 gesture/96（低于组手势 100，高于空白平移 50）')
assert.ok(keyCode.includes('event.code !== READING_MODE_KEY_CODE')
  && keyCode.includes('event.ctrlKey || event.metaKey || event.altKey')
  && keyCode.includes('event.isComposing || event.keyCode === 229'),
  '只认纯 Space（无修饰键 / 非输入法组合）')
assert.ok(keyCode.includes('function isTypingTarget')
  && keyCode.includes('el.isContentEditable')
  && keyCode.includes("tag === 'INPUT'")
  && keyCode.includes("tag === 'TEXTAREA'")
  && keyCode.includes("tag === 'SELECT'")
  && keyCode.includes("getAttribute('role') === 'textbox'"),
  '输入态（输入框 / textarea / select / contenteditable / textbox）里的空格是打字，绝不切模式')
assert.ok(keyCode.includes('if (!isActiveTab()) return')
  && keyCode.includes('document.querySelector(\'[data-tm-container-surface="active"]\')')
  && keyCode.includes('if (getCanvasDragSessionSnapshot().active) return'),
  '三道路由闸门：非活跃标签页 / 活跃全屏容器面 / 进行中的拖拽会话都不切模式')
assert.ok(keyCode.includes("ctx.consume('canvas-reading-mode:space')")
  && keyCode.includes('ctx.requestNativeStop()')
  && keyCode.includes('ctx.requestPreventDefault()')
  && keyCode.includes('apply(true)')
  && keyCode.includes("ctx.consume('canvas-reading-mode:space-up')")
  && keyCode.includes('apply(false)'),
  '空格必须被总线消费并阻止默认（不激活焦点按钮 / 不滚动页面），松开即退出')
assert.ok(keyCode.includes('currentHost.setAttribute(READING_MODE_ATTR, \'true\')')
  && keyCode.includes('removeAttribute(READING_MODE_ATTR)')
  && keyCode.includes('setCanvasReadingModeActive(true)')
  && keyCode.includes('setCanvasReadingModeActive(false)'),
  '按键层同时写宿主语义属性与模块布尔（失焦 / 切 tab / 卸载都要清干净）')
assert.ok(keyCode.includes('useTabStore.subscribe')
  && keyCode.includes('if (state.activeTabId !== tabId) apply(false)')
  && keyCode.includes('host?.removeAttribute(READING_MODE_ATTR)'),
  '切换标签页与组件卸载必须立即退出阅读模式，避免回来残留')

// ---- 4) 手势层：阅读模式左键拖拽（priority 120）+ 中键拖拽 ----
assert.ok(panGestureCode.includes("id: 'canvas-reading-pan'")
  && panGestureCode.includes('priority: 120')
  && panGestureCode.includes("case 'contextmenu'"),
  '阅读模式平移必须走独立订阅 canvas-reading-pan（gesture/120），并吞掉右键菜单事件')
assert.ok(panGestureCode.includes('if (!isCanvasReadingModeActive()) return')
  && panGestureCode.includes('event.button !== 0 || event.pointerType !== \'mouse\'')
  && panGestureCode.includes('host.contains(event.target as Node)')
  && panGestureCode.includes('isChromeTarget(event.target)'),
  '阅读模式只接管鼠标左键、滚动宿主内、非浮层控件的落点（缩放控件 / 滚动条 / 菜单仍可点）')
assert.ok(panGestureCode.includes("ctx.consume('canvas-reading-pan:pointerdown')")
  && panGestureCode.includes('inertClick: true')
  && panGestureCode.includes('suppressFollowUpClick()')
  && panGestureCode.includes('finishSession(readingSessionRef, session.dragging, session.inertClick)'),
  '阅读模式 pointerdown 必须消费且 inertClick 全程为真：单击不选中节点、不取消选中、不弹菜单')
assert.ok(panGestureCode.includes('event.isTrusted && event.buttons === 0')
  && panGestureCode.includes("case 'windowblur'"),
  '阅读模式必须有「窗口外松手不卡死」安全网（buttons===0 / windowblur 收口）')
assert.ok(panGestureCode.includes("ctx.consume('canvas-reading-pan:contextmenu')")
  && panGestureCode.includes('ctx.requestNativeStop()')
  && panGestureCode.includes('ctx.requestPreventDefault()')
  && panGestureCode.includes('onReadingContextMenu'),
  '阅读模式右键走总线消费标记位（组手势 / 浮层菜单据此让路），不弹任何上下文菜单')
assert.ok(panGestureCode.includes('event.button === 1')
  && panGestureCode.includes("ctx.consume('canvas-fixed-pan:middle')")
  && panGestureCode.includes('preventMiddleDefault')
  && panGestureSrc.includes("host.addEventListener('mousedown', preventMiddleDefault)")
  && panGestureSrc.includes("host.addEventListener('auxclick', preventMiddleDefault)"),
  '中键拖拽平移：任何落点（除浮层控件）都能用，并阻止浏览器中键自动滚动')
assert.ok(panGestureCode.includes('applier.scrollTo(next.left, next.top)')
  && panGestureCode.includes('host.scrollLeft = next.left')
  && panGestureCode.includes('host.scrollTop = next.top')
  && panGestureCode.includes('requestAnimationFrame(applyPendingScroll)')
  && !panGestureCode.includes('setViewport')
  && !panGestureCode.includes('panBy')
  && !panGestureCode.includes('panOnDrag')
  && !panGestureCode.includes('transform'),
  '阅读模式 / 中键平移优先走视觉滚动 applier（rAF 合并），未挂载时回落写 scrollLeft/Top；禁止绕过写 transform')
assert.ok(panGestureSrc.includes('PAN_CHROME_SELECTOR')
  && panGestureSrc.includes('[data-tm-canvas-zoom-control]')
  && panGestureSrc.includes('[data-tm-canvas-scrollbar]')
  && panGestureSrc.includes('[data-tm-room-breadcrumb]'),
  '中键 / 阅读模式拖拽必须避开画布浮层控件（缩放控件 / 滚动条 / 面包屑 / 菜单）')

// ---- 5) 滚轮层：Ctrl/⌘ 与阅读模式普通滚轮统一走左上角锚定缩放 ----
assert.ok(frameSrc.includes('useCanvasReadingMode(tabId, scrollHostRef)')
  && frameSrc.includes('useFixedCanvasPanGesture(scrollHostRef, tabId)'),
  '滚动宿主必须同时挂上平移手势与阅读模式按键层')
assert.ok(frameCode.includes('const zoomModifier = event.ctrlKey || event.metaKey')
  && frameCode.includes('const shiftHorizontal = event.shiftKey && event.deltaX === 0')
  && frameCode.includes('applyVisualScrollOffset(offset.left + dx, offset.top + dy)'),
  '普通滚轮转为视觉滚动（不写原生 scroll）；Ctrl/⌘ 与阅读模式仍走左上角锚定缩放')
assert.ok(frameCode.includes("'.nowheel, .react-flow__panel, [data-tm-container-surface=\"active\"]'")
  && frameCode.includes('if (!zoomModifier && overControl) return')
  && frameCode.includes('if (overControl) return')
  && frameCode.includes('event.preventDefault()')
  && frameCode.includes('event.stopPropagation()')
  && frameSrc.includes("host.addEventListener('wheel', onWheel, { capture: true, passive: false })"),
  '阅读模式滚轮必须在捕获阶段拦下默认滚动；控件落点（面板 / 容器面）不缩放也不拦')
assert.ok(frameCode.includes("clampRawZoomForMode('normal', fromZoom * Math.pow(2, -delta * 0.002))")
  && frameCode.includes('zoomAtViewportTopLeft(boundsRef.current, fromZoom, toZoom, { x, y, zoom: fromZoom })')
  && frameCode.includes('applyLegalViewport(next.viewport)'),
  '阅读模式滚轮必须复用与 Ctrl+滚轮相同的左上角锚定缩放与合法域投影（不朝光标缩放）')
assert.ok(!frameCode.includes('zoomAtPoint'),
  '禁止朝光标缩放：锚点统一为视口左上角')

// ---- 6) CSS 层：整层穿透指针 + grab/grabbing 光标，浮层控件保持可点 ----
assert.ok(baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-reading='true'] .react-flow__nodes")
  && baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-reading='true'] .react-flow__nodes *")
  && baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-reading='true'] .react-flow__edges")
  && baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-reading='true'] .react-flow__edges *")
  && baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-reading='true'] .react-flow__edgelabel-renderer")
  && baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-reading='true'] [data-tm-group-frames]")
  && baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-reading='true'] [data-tm-group-frames] *")
  && baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-reading='true'] .react-flow__handle")
  && baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-reading='true'] .react-flow__selection")
  && baseCssSrc.includes('pointer-events:none!important'),
  '阅读模式必须让节点 / 连线 / 边标签 / 组覆盖层 / 手柄整层 pointer-events:none')
assert.ok(baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-reading='true'] .react-flow__pane{cursor:grab!important}")
  && baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-reading='true'][data-tm-canvas-pan-dragging='true'] .react-flow__pane{cursor:grabbing!important}"),
  '阅读模式画布光标必须是 grab / 拖拽中 grabbing')
assert.ok(!baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-reading='true'] [data-tm-canvas-zoom-control]")
  && !baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-reading='true'] .react-flow__panel")
  && !baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-reading='true'] [data-tm-canvas-scrollbar]"),
  '浮层控件（缩放控件 / 面板 / 滚动条）不得进入阅读模式穿透名单，必须保持可点')

// ---- 7) scoped 层级键彻底下线（空格已让给阅读模式）----
{
  const groupFiles = await readdir(new URL('../src/features/graph/GraphCanvas/group/', import.meta.url))
  assert.ok(!groupFiles.includes('scope.ts')
    && !groupFiles.includes('useGroupScopeKey.ts')
    && !groupFiles.includes('GroupScopeTint.tsx'),
    'scoped 状态机 / 空格层级键 / 淡色面模块必须整体删除，不得留下死代码')
}
assert.ok(!baseCssSrc.includes('data-tm-group-scope')
  && !tokensSrc.includes('--z-group-scope-tint')
  && !baselineSrc.includes('GroupScopeTint'),
  'CSS / token / 设计系统基线不得残留 scoped 旧规则')
assert.ok(!pointerTargetCode.includes('scopeHeld')
  && !pointerTargetCode.includes('resolveGroupAtPoint')
  && pointerTargetCode.includes('selectedGroupId: string | null')
  && pointerTargetCode.includes('context.headerRows ?? 0')
  && pointerTargetCode.includes("via: 'header'"),
  '落点分发只剩 header 显式入口 + selected 模态（不再读空格态）')
assert.ok(groupGestureCode.includes('GroupSelectionAction')
  && groupGestureCode.includes('selectedIdRef.current = selectedGroupId')
  && groupGestureCode.includes('const selectedId = selectedIdRef.current')
  && groupGestureCode.includes("dispatch({ kind: 'select', groupId: session.groupId })")
  && groupGestureCode.includes("dispatch({ kind: 'exit' })")
  && !groupGestureCode.includes('scopeHeld')
  && !groupGestureCode.includes('GROUP_SCOPE_KEY_CODE')
  && !groupGestureCode.includes('data-tm-group-scope'),
  '组手势改由 hook 自持选中态（selectedIdRef 同步、监听依赖稳定），旧 scoped 字段不得残留')
assert.ok(!groupFramesSrc.includes('scopeHeld')
  && !groupFramesSrc.includes('useGroupScopeKey')
  && !groupFramesSrc.includes('GroupScopeTint')
  && groupFramesSrc.includes('useGroupGesture({ grid })'),
  '编排层不得再渲染淡色面 / 挂空格层级键')
assert.ok(headerStateSrc.includes('isCanvasReadingModeActive()')
  && headerStateCode.includes('if (isCanvasReadingModeActive()) return null'),
  '阅读模式期间指针不接节点 / 组覆盖层：组 hover 必须抑制（避免隐藏态 header 浮出闪动）')
assert.ok(graphCanvasSrc.includes('panActivationKeyCode={null}'),
  '空格必须从 xyflow 平移激活键让出（不再同时触发 d3-zoom 平移）')

// ---- 8) 门禁登记与 GUI 冒烟覆盖 ----
const pkg = JSON.parse(pkgSrc)
const expectedScript = 'node --experimental-strip-types --experimental-specifier-resolution=node ./scripts/verify-canvas-reading-mode.mts'
assert.equal(pkg.scripts?.['verify:canvas:reading'], expectedScript,
  'package.json 必须登记 verify:canvas:reading')
assert.ok(verifyAllSrc.includes("'verify:canvas:reading'"),
  '新门禁必须接入 npm run verify 全量链（scripts/verify-all.mjs STEPS）')
assert.ok(groupsGuiSrc.includes('data-tm-canvas-reading=')
  && groupsGuiSrc.includes('withSpace(page')
  && groupsGuiSrc.includes('阅读模式')
  && groupsGuiSrc.includes("button: 'middle'")
  && groupsGuiSrc.includes('page.mouse.wheel')
  && !groupsGuiSrc.includes('withScope('),
  '编组 GUI 冒烟必须覆盖阅读模式（拖拽平移 / 惰性单击 / 滚轮缩放 / 中键平移），并清掉旧 withScope 用例')
assert.ok(headerGuiSrc.includes('按住 Space 不浮出隐藏的 header')
  && !headerGuiSrc.includes('Space 层级键浮出'),
  'header GUI 冒烟必须锁定「按住 Space 不再浮出隐藏 header」')

console.log('Canvas reading mode (Space pan / wheel zoom / middle pan / scoped retired) verified')
