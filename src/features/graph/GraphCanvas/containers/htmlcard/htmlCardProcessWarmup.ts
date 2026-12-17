/**
 * HTML 卡片渲染进程预热。
 *
 * 【为什么需要（2026-12-16 实测）】卡片 iframe 是 `sandbox="allow-scripts"`（opaque origin）
 * + 自定义协议文档，Chromium 必须给它一个**独立的渲染进程**，而这个进程是在响应到达之后
 * （commit 时）才创建的。启动期实测：
 *
 *   - 响应 4ms 就到齐（`responseEnd`），`resources` 为空（没有任何子资源在等），
 *     但 `domInteractive` 要 **0.6~2.1s** —— 时间全花在等进程上；主进程 handler（0~1ms）
 *     与宿主 renderer（0 长任务、0 卡顿）都是干净的。
 *   - 只要进程池里已经有一张同类 iframe 活着，后续卡片全部复用：单张 **~17ms**，
 *     6 张卡的排队总时长从 **2196ms** 降到 **69ms**，串行队列的超时兜底也不再被触发。
 *
 * 【预热文档必须是真实卡片文档】这是踩过的坑：先试过用一个空的 `__warmup` 文档预热，
 * 结果第一张卡片确实变快了（76ms → 15ms），但第二张仍要 **2032ms**；换成用房间里真实
 * 卡片的 documentId 预热后，全部降到 ~15ms。Chromium 对空文档的 iframe 不会走完整的
 * 独立进程分配路径，预热等于只热了一半。
 *
 * 【三条硬约束】
 *   1. 预热 iframe **不得**带 `data-tm-htmlcard-frame` / `data-tm-htmlcard-preview` —— 否则
 *      会污染门禁与挂载预算对「真的挂了几张卡片」的计数；
 *   2. 必须走**同一个协议 + 同一个 sandbox**（`local-file://tm-card/<docId>` + `allow-scripts`）
 *      —— 进程复用靠的就是这些特征一致；
 *   3. 幂等且常驻：整个应用生命周期只挂一次，**不卸载** —— 卸载等于把进程还回去，预热白做。
 */
import { HTMLCARD_SANDBOX, createHtmlCardDocumentUrl } from './htmlCardRuntime'

/**
 * 预热 iframe 的张数。
 *
 * 【为什么不是 1 张】实测：只挂 1 张时第一张卡片确实变快（76ms → 15~74ms），但**第二张仍要
 * 2s**。多挂几张把进程池填起来，6 张卡片的排队总时长从 2196ms 降到 69ms。
 */
const WARMUP_FRAME_COUNT = 3

/**
 * 「上次用过的卡片文档 id」的存储键。
 *
 * 【为什么需要它】预热必须发生在**应用启动时**才有效（实测：等卡片组件挂载再预热，
 * 第一张卡片已经付完冷创建的钱，6 张卡排队仍要 2s）。但启动时还拿不到任何 documentId
 * —— 房间数据要等渲染层加载。所以让卡片组件把 docId 记下来，下次启动直接用它预热。
 * 首次使用（还没有任何记录）不预热，代价是那一次仍会慢，属于可接受的退化。
 */
const WARMUP_DOC_STORAGE_KEY = 'topomind_htmlcard_warmup_doc'

let warmHost: HTMLDivElement | null = null

/** 记住一张真实卡片文档 id，供下次启动时预热（卡片组件挂载时调用）。 */
export function rememberCardDocumentId(documentId: string): void {
  if (!/^doc_[0-9a-f]{32}$/i.test(documentId)) return
  try { localStorage.setItem(WARMUP_DOC_STORAGE_KEY, documentId) } catch { /* 隐私模式下可能不可写 */ }
}

function readRememberedDocumentId(): string | null {
  try {
    const value = localStorage.getItem(WARMUP_DOC_STORAGE_KEY)
    return value && /^doc_[0-9a-f]{32}$/i.test(value) ? value : null
  } catch { return null }
}

/**
 * 用真实卡片文档预热渲染进程（幂等；重复调用是空操作，只有第一次真的挂）。
 *
 * @param documentId 真实卡片文档 id；省略时用上次记住的那个（`main.tsx` 启动期调用走这条）
 */
export function ensureCardProcessWarmup(documentId?: string): void {
  if (warmHost || typeof document === 'undefined') return
  const id = documentId ?? readRememberedDocumentId()
  if (!id || !/^doc_[0-9a-f]{32}$/i.test(id)) return
  const host = document.createElement('div')
  host.setAttribute('data-tm-htmlcard-warmup', 'true')
  // 移出视口 + 不可命中：它对用户完全不可见，但**必须真的挂载并渲染**
  // （display:none 会让 Chromium 不为它创建渲染进程，预热就失效了）。
  // 尺寸刻意取一张真实卡片的典型大小（360×211），与线上卡片保持一致。
  host.style.cssText = 'position:fixed;left:-9999px;top:0;width:360px;height:211px;pointer-events:none'
  for (let i = 0; i < WARMUP_FRAME_COUNT; i += 1) {
    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', HTMLCARD_SANDBOX)
    frame.setAttribute('aria-hidden', 'true')
    frame.setAttribute('tabindex', '-1')
    frame.setAttribute('title', 'htmlcard process warmup')
    frame.style.cssText = 'width:360px;height:211px;border:0'
    // 每张换一个 v：避免被任何中间层当成同一份缓存响应。
    frame.src = createHtmlCardDocumentUrl(id, -1 - i)
    host.appendChild(frame)
  }
  // 启动早期 body 可能还没解析出来：退到 documentElement 上挂，进程照样会被创建。
  ;(document.body ?? document.documentElement).appendChild(host)
  warmHost = host
}

/** 预热是否已挂上（门禁 / 诊断用）。 */
export function isCardProcessWarm(): boolean {
  return warmHost !== null
}
