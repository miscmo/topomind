/**
 * 固定左上角模式「覆盖式滚动条」验证（2026-12-10）。
 *
 * 跑法：npm run verify:canvas:scrollbar
 *
 * 换掉原生滚动条的原因（门禁要守住的就是这几条）：
 *  - 原生轨道覆盖整块宿主（含行列标号条），行程与内容区错位一个标头厚度：
 *    滑块顶端对齐「内容区顶端」时 scrollTop 其实还 > 0 ⇒ 滚到最顶部内容还没到顶；
 *  - 原生滚动条带上下三角按钮 + 按钮与滑块之间的空隙，一整列都是滚动条控件；
 *  - 内容不足一屏时原生滚动条也常驻。
 * 所以：滑块几何必须来自零 import 的领域纯函数（esbuild 真跑），
 * 轨道起点恒等于内容区起点（scroll = 0 ⇒ offset = 0），无溢出恒不可见。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const readSrc = (p: string) => readFile(new URL('../' + p, import.meta.url), 'utf-8')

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

const {
  CANVAS_SCROLLBAR_THICKNESS, CANVAS_SCROLLBAR_THUMB_THICKNESS,
  CANVAS_SCROLLBAR_EDGE_GAP, CANVAS_SCROLLBAR_MIN_THUMB,
  canvasScrollbarTrackLength, computeCanvasScrollbarThumb,
  scrollForCanvasScrollbarThumb, scrollForCanvasScrollbarPointer,
  CANVAS_SCROLLBAR_SNAPSHOT_KEYS, CANVAS_SCROLLBAR_EPSILON,
  CANVAS_SCROLLBAR_EPSILONS, canvasScrollbarValueChanged,
} = await loadBundled('../src/domain/graph/canvasScrollbar.ts')

// ---- 1) 常量：命中区比滑块宽，滑块有最小长度 ----
assert.equal(CANVAS_SCROLLBAR_THICKNESS, 12)
assert.equal(CANVAS_SCROLLBAR_THUMB_THICKNESS, 6)
assert.equal(CANVAS_SCROLLBAR_EDGE_GAP, 3)
assert.equal(CANVAS_SCROLLBAR_MIN_THUMB, 28)
assert.ok(CANVAS_SCROLLBAR_THUMB_THICKNESS < CANVAS_SCROLLBAR_THICKNESS,
  '命中区必须比可见滑块宽，否则拖不动')
assert.equal(canvasScrollbarTrackLength(816), 816 - 3 * 2, '轨道长度 = 内容区长度 − 两端间距')
assert.equal(canvasScrollbarTrackLength(4), 0, '内容区太窄时轨道长度为 0，不出负数')
assert.equal(canvasScrollbarTrackLength(Number.NaN), 0, '脏值收敛为 0')

// ---- 2) 没有溢出就不显示滚动条 ----
for (const maxScroll of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
  const thumb = computeCanvasScrollbarThumb({
    scroll: 0, maxScroll, trackLength: 800, viewportLength: 816,
  })
  assert.equal(thumb.visible, false, `maxScroll=${String(maxScroll)} 时不得渲染滚动条`)
  assert.equal(thumb.length, 0)
  assert.equal(thumb.offset, 0)
}
assert.equal(computeCanvasScrollbarThumb({
  scroll: 0, maxScroll: 100, trackLength: 0, viewportLength: 816,
}).visible, false, '轨道被压成 0 时不渲染')

// ---- 3) scroll = 0 ⇒ 滑块贴轨道起点（= 内容区起点）：这是「滚到顶内容也到顶」的关键 ----
const atTop = computeCanvasScrollbarThumb({
  scroll: 0, maxScroll: 2472, trackLength: 810, viewportLength: 816,
})
assert.equal(atTop.visible, true)
assert.equal(atTop.offset, 0, 'scroll = 0 时滑块偏移必须是 0，不能像原生滚动条那样骑在标号条上')

// ---- 4) 滑块长度按「视口 / 内容」比例，且有下限；滚到底贴轨道终点 ----
const expectedLength = 810 * (816 / (2472 + 816))
assert.ok(Math.abs(atTop.length - expectedLength) < 1e-6, `滑块长度应等于轨道 × 视口/内容（${atTop.length} vs ${expectedLength}）`)
const atBottom = computeCanvasScrollbarThumb({
  scroll: 2472, maxScroll: 2472, trackLength: 810, viewportLength: 816,
})
assert.ok(Math.abs(atBottom.offset - (810 - atBottom.length)) < 1e-6, '滚到底时滑块贴轨道终点')
const huge = computeCanvasScrollbarThumb({
  scroll: 0, maxScroll: 1e7, trackLength: 810, viewportLength: 816,
})
assert.equal(huge.length, CANVAS_SCROLLBAR_MIN_THUMB, '内容再长也要留一个能抓住的滑块')
const tinyTrack = computeCanvasScrollbarThumb({
  scroll: 0, maxScroll: 100, trackLength: 10, viewportLength: 816,
})
assert.equal(tinyTrack.length, 10, '轨道比最小滑块还短时，滑块铺满轨道而不是溢出')

// ---- 5) 脏 scroll 收敛：不产生越界偏移 ----
assert.equal(computeCanvasScrollbarThumb({
  scroll: -500, maxScroll: 100, trackLength: 800, viewportLength: 816,
}).offset, 0, '负滚动位置收敛到轨道起点')
assert.equal(computeCanvasScrollbarThumb({
  scroll: 99999, maxScroll: 100, trackLength: 800, viewportLength: 816,
}).offset, computeCanvasScrollbarThumb({
  scroll: 100, maxScroll: 100, trackLength: 800, viewportLength: 816,
}).offset, '超出上界的滚动位置收敛到轨道终点')
assert.equal(computeCanvasScrollbarThumb({
  scroll: Number.NaN, maxScroll: 100, trackLength: 800, viewportLength: 816,
}).offset, 0, 'NaN 收敛到轨道起点')

// ---- 6) 拖动反解与正向计算严格互逆（含两端钳制）----
for (const scroll of [0, 1, 37.5, 400, 1234, 2471, 2472]) {
  const thumb = computeCanvasScrollbarThumb({
    scroll, maxScroll: 2472, trackLength: 810, viewportLength: 816,
  })
  const back = scrollForCanvasScrollbarThumb({
    thumbOffset: thumb.offset, thumbLength: thumb.length, maxScroll: 2472, trackLength: 810,
  })
  assert.ok(Math.abs(back - scroll) < 1e-6, `拖动反解必须互逆：${scroll} → ${back}`)
}
assert.equal(scrollForCanvasScrollbarThumb({
  thumbOffset: -100, thumbLength: 100, maxScroll: 500, trackLength: 800,
}), 0, '拖出轨道顶端钳到 0')
assert.equal(scrollForCanvasScrollbarThumb({
  thumbOffset: 99999, thumbLength: 100, maxScroll: 500, trackLength: 800,
}), 500, '拖出轨道底端钳到上界')
assert.equal(scrollForCanvasScrollbarThumb({
  thumbOffset: 100, thumbLength: 800, maxScroll: 500, trackLength: 800,
}), 0, '滑块铺满轨道（无可滚行程）时恒为 0')
assert.equal(scrollForCanvasScrollbarThumb({
  thumbOffset: 100, thumbLength: 100, maxScroll: 0, trackLength: 800,
}), 0, '无滚动上界时恒为 0')

// ---- 7) 点击轨道：滑块中心落到指针 ----
const pointerScroll = scrollForCanvasScrollbarPointer({
  pointerOffset: 400, thumbLength: 100, maxScroll: 500, trackLength: 800,
})
assert.ok(Math.abs(pointerScroll - 500 * (350 / 700)) < 1e-6, '点击轨道中点应让滑块中心对齐指针')
assert.equal(scrollForCanvasScrollbarPointer({
  pointerOffset: 0, thumbLength: 100, maxScroll: 500, trackLength: 800,
}), 0, '点在轨道起点钳到 0')

// ---- 8) 高频通道阈值：全是像素量，0.25px 抖动丢弃、真实滚动提交 ----
assert.deepEqual([...CANVAS_SCROLLBAR_SNAPSHOT_KEYS], [
  'scrollLeft', 'scrollTop', 'maxScrollLeft', 'maxScrollTop',
  'trackWidth', 'trackHeight', 'viewportWidth', 'viewportHeight',
])
assert.equal(CANVAS_SCROLLBAR_EPSILON, 0.25)
for (const key of CANVAS_SCROLLBAR_SNAPSHOT_KEYS) {
  assert.equal(CANVAS_SCROLLBAR_EPSILONS[key], 0.25, `${key} 的阈值必须是像素阈值`)
  assert.equal(canvasScrollbarValueChanged(key, 100, 100.1), false, `${key} 亚像素抖动不算变化`)
  assert.equal(canvasScrollbarValueChanged(key, 100, 100.3), true, `${key} 真实滚动必须提交`)
  assert.equal(canvasScrollbarValueChanged(key, 100, Number.NaN), false, `${key} 脏值不提交`)
  assert.equal(canvasScrollbarValueChanged(key, Number.NaN, 100), true, `${key} 脏前值一律接受新值`)
}

// ---- 9) 静态契约：通道不自带阈值数字；样式不画原生滚动条；组件不另算几何 ----
const runtimeSrc = await readSrc('src/features/graph/GraphCanvas/model/canvasScrollbarRuntime.ts')
assert.ok(runtimeSrc.includes('useSyncExternalStore') && runtimeSrc.includes('requestAnimationFrame(flush)')
  && runtimeSrc.includes('publishCanvasScrollbar') && runtimeSrc.includes('resetCanvasScrollbar'),
  '滚动条数据必须走外部订阅通道 + rAF 合并，不能每帧重渲染整个滚动外壳')
assert.ok(runtimeSrc.includes('canvasScrollbarValueChanged'),
  '通道必须复用领域层判据')
assert.ok(!/0\.25/.test(runtimeSrc), '通道里禁止再出现阈值数字（判据唯一真源在领域层）')

const cssSrc = await readSrc('src/styles/controls.css')
assert.ok(/^\.tm-canvas-scroll-host\s*\{[^}]*scrollbar-width:\s*none/m.test(cssSrc),
  '原生滚动条必须整体隐藏（scrollbar-width: none）')
assert.ok(/\.tm-canvas-scroll-host::-webkit-scrollbar\s*\{\s*display:\s*none/.test(cssSrc),
  'webkit 伪元素也必须隐藏，否则老内核仍画系统滚动条')
assert.ok(!/\.tm-canvas-scroll-host::-webkit-scrollbar-thumb/.test(cssSrc),
  '不得再保留原生滑块样式（否则会与覆盖式滑块同时出现）')
assert.ok(cssSrc.includes('.tm-canvas-scrollbar[data-tm-canvas-scrollbar=\'vertical\']')
  && cssSrc.includes('.tm-canvas-scrollbar[data-tm-canvas-scrollbar=\'horizontal\']'),
  '纵向 / 横向两条轨道都必须有样式')
assert.ok(/data-tm-canvas-scrollbar='vertical'\]\s*\{[^}]*top:\s*calc\(var\(--tm-canvas-ruler-column-height/.test(cssSrc),
  '纵向轨道起点必须扣掉列标条高度，否则滚动条会骑在标号上')
assert.ok(/data-tm-canvas-scrollbar='horizontal'\]\s*\{[^}]*left:\s*calc\(var\(--tm-canvas-ruler-row-width/.test(cssSrc),
  '横向轨道起点必须扣掉行号条宽度')
assert.ok(!/::-webkit-scrollbar-button/.test(cssSrc.split('.tm-canvas-scrollbar')[0] ?? ''),
  '不得再出现三角按钮样式')

const componentSrc = await readSrc('src/features/graph/GraphCanvas/components/CanvasOverlayScrollbars.tsx')
assert.ok(componentSrc.includes('computeCanvasScrollbarThumb')
  && componentSrc.includes('scrollForCanvasScrollbarThumb')
  && componentSrc.includes('scrollForCanvasScrollbarPointer'),
  '组件只能调用领域纯函数算几何')
assert.ok(!/viewportLength\s*\/\s*contentLength|\*\s*ratio/.test(componentSrc),
  '组件里禁止另算一遍滑块比例')

const frameSrc = await readSrc('src/features/graph/GraphCanvas/components/CanvasScrollFrame.tsx')
assert.ok(frameSrc.includes('publishScrollbarState') && frameSrc.includes('<CanvasOverlayScrollbars'),
  '外壳必须发布滚动条快照并渲染覆盖式滚动条')
assert.ok(/canvasScrollbarTrackLength\(viewportWidth\)/.test(frameSrc)
  && /canvasScrollbarTrackLength\(viewportHeight\)/.test(frameSrc),
  '轨道长度必须与 CSS 里的间距同源（领域层 canvasScrollbarTrackLength）')

console.log('Canvas overlay scrollbar verified')
