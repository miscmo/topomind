/**
 * 唯一输入总线：把「这次按下归谁」从 DOM 传播里拿出来，变成一次显式派发。
 *
 * 【为什么必须存在】
 * 旧架构里，谁先在传播路径上抢到事件、谁调用 `stopPropagation`，谁就赢 —— 仲裁是
 * **隐式**的：由「监听器挂在哪个节点 / 谁先注册 / 谁掐了传播」三个互相看不见的事实
 * 共同决定。典型事故：组手势层在 window 捕获阶段 `stopPropagation`，挂在 document
 * 捕获阶段的浮层关闭监听就永远收不到事件，菜单留在画布上。
 *
 * 修一次只能修「手势层 × 浮层」的某一种组合；只要仲裁还由传播决定，这类 bug 就会
 * 换一副面孔复发。所以这里的契约是：
 *
 *  1. **全应用只有这一份 window 捕获监听**（`scripts/verify-input-contracts.mts` 锁住）；
 *  2. 订阅者按 `phase` + `priority` **显式排序**，不靠注册先后碰运气；
 *  3. 消费用 `ctx.consume()` **标记位**，不是 `stopPropagation` —— 没有任何一层能
 *     让另一层「收不到事件」，只能让另一层**看到**「已被更高优先级消费」并自行让路；
 *  4. 原生 `stopPropagation` / `preventDefault` 由总线在**所有订阅者跑完之后**统一执行
 *     一次，只用来挡住 xyflow / React 合成事件这类下游，不参与仲裁。
 *
 * 【安装时机】`installInputBus()` 必须在 main.tsx 顶层、任何 React 渲染之前调用：总线
 * 必须是这些事件类型上**第一个** window 捕获监听，否则先注册的监听器用
 * `stopImmediatePropagation` 就能饿死它（`stopPropagation` 不会，见下）。
 *
 * 【为什么 stopPropagation 饿不死总线】同节点上的其它监听器不受 `stopPropagation`
 * 影响（那是 `stopImmediatePropagation` 的语义）。因此即便手势层在 window 捕获阶段
 * 掐了传播，总线监听器照样执行 —— 这正是「浮层永远能收到点外部」的结构性保证。
 */

/** 总线接管的事件类型。scroll / resize 只走捕获（不冒泡）。 */
export type InputEventType =
  | 'pointerdown'
  | 'pointermove'
  | 'pointerup'
  | 'pointercancel'
  | 'pointerleave'
  | 'click'
  | 'contextmenu'
  | 'keydown'
  | 'keyup'
  | 'wheel'
  | 'scroll'
  | 'resize'
  | 'focusin'
  | 'windowblur'

/**
 * 优先级档位，从高到低：
 *  - `overlay`   浮层栈（关闭判定永远先跑，且**永不被饿死**）；
 *  - `gesture`   画布 / 组 / 选区等手势层（尊重上层消费）；
 *  - `canvas`    画布兜底与普通交互；
 *  - `observer`  只观测不仲裁（hover tracker、埋点、交互边界）。
 */
export type InputPhase = 'overlay' | 'gesture' | 'canvas' | 'observer'

export const INPUT_PHASE_ORDER: readonly InputPhase[] = ['overlay', 'gesture', 'canvas', 'observer']

/** 默认是否尊重「已被更高优先级消费」。overlay / observer 恒不尊重。 */
const RESPECTS_CONSUMED: Readonly<Record<InputPhase, boolean>> = {
  overlay: false,
  gesture: true,
  canvas: true,
  observer: false,
}

export interface InputContext<E extends Event = Event> {
  readonly type: InputEventType
  readonly event: E
  /** `event.target` 归一为 Element（可能是文本节点 / null）。 */
  readonly target: Element | null
  /** `composedPath()` 快照：跨 Shadow DOM 也能拿到完整祖先链。 */
  readonly path: readonly EventTarget[]
  /** 是否已被更高优先级的订阅者消费。 */
  readonly consumed: boolean
  /** 消费方 id，便于诊断与门禁断言。 */
  readonly consumedBy: string | null
  /**
   * 声明「这次事件归我」。**只是标记位**，不影响任何其它订阅者是否收到事件。
   * 手势层据此让路，浮层栈据此知道要不要把这次按下算作「点外部」。
   */
  consume(reason?: string): void
  /** 请求总线在派发结束后调用一次原生 `stopPropagation()`（只挡下游）。 */
  requestNativeStop(): void
  /** 请求总线在派发结束后调用一次原生 `preventDefault()`。 */
  requestPreventDefault(): void
}

export interface InputSubscriber<E extends Event = Event> {
  /** 诊断用标识；门禁与运行时自检都靠它定位「谁消费了这次按下」。 */
  id: string
  types: readonly InputEventType[]
  phase: InputPhase
  /** 档内优先级，数值大者先跑；缺省 0。同档同优先级按注册顺序。 */
  priority?: number
  /** 缺省由 phase 决定：overlay / observer 永不尊重消费，gesture / canvas 尊重。 */
  respectConsumed?: boolean
  handle: (ctx: InputContext<E>) => void
}

/**
 * 【2026-12-22 P2】不参与手势仲裁的被动事件：wheel / scroll / resize 在 window 捕获阶段
 * 以 passive 监听进入总线（订阅者只有 observer / overlay 档的关闭 / 观测用途，从不需要
 * preventDefault）。旧实现用非 passive 捕获监听，Chromium 因此把整窗滚动判定为
 * 「主线程滚动区」，触控板 / 滚轮滚动都要等主线程跑完才能推进。
 * 需要拦 Ctrl/⌘+滚轮缩放的是画布宿主自己的非 passive wheel 监听（CanvasScrollFrame），
 * 与该总线无关。
 */
const PASSIVE_CAPTURE_TYPES: readonly InputEventType[] = ['wheel', 'scroll', 'resize']
const PASSIVE_TYPE_SET: ReadonlySet<InputEventType> = new Set(PASSIVE_CAPTURE_TYPES)

interface Entry {
  sub: InputSubscriber<never>
  seq: number
}

const entriesByType = new Map<InputEventType, Entry[]>()
let seqCounter = 0
let installed = false

/** 诊断开关（dev 由 main.tsx 打开）：只做断言与计数，不改变任何仲裁行为。 */
let diagnostics = false
const stats = {
  dispatched: 0,
  /** 进入总线时事件已被别人 stopPropagation —— 说明有人在总线之前抢仲裁。 */
  preemptedByLegacyStop: 0,
  lastPreemptedBy: null as string | null,
}

export function enableInputBusDiagnostics(): void {
  diagnostics = true
}

export function getInputBusStats(): Readonly<typeof stats> {
  return stats
}

function sortEntries(list: Entry[]): void {
  list.sort((a, b) => {
    const pa = INPUT_PHASE_ORDER.indexOf(a.sub.phase)
    const pb = INPUT_PHASE_ORDER.indexOf(b.sub.phase)
    if (pa !== pb) return pa - pb
    const ra = a.sub.priority ?? 0
    const rb = b.sub.priority ?? 0
    if (ra !== rb) return rb - ra
    return a.seq - b.seq
  })
}

function toElement(target: EventTarget | null): Element | null {
  if (!target) return null
  const node = target as Node
  if (typeof node.nodeType === 'number') return node.nodeType === 1 ? (node as Element) : node.parentElement
  return null
}

/** 派发一次事件。导出仅为门禁 / 单测能在 Node 里直接驱动总线语义。 */
export function dispatchInput(type: InputEventType, event: Event): void {
  const list = entriesByType.get(type)
  stats.dispatched += 1
  if (diagnostics && (event as Event & { cancelBubble?: boolean }).cancelBubble) {
    stats.preemptedByLegacyStop += 1
    stats.lastPreemptedBy = type
    // eslint-disable-next-line no-console -- 仅 dev 诊断：有人在用传播抢仲裁
    console.warn(
      `[inputBus] ${type} 进入总线前已被 stopPropagation：有人在用传播抢仲裁，` +
      '挂在下游的监听器会因此收不到事件。请改为 subscribeInput + ctx.consume()。',
    )
  }
  if (!list || list.length === 0) return

  let consumed = false
  let consumedBy: string | null = null
  let nativeStop = false
  let preventDefault = false

  const ctx: InputContext = {
    type,
    event,
    target: toElement(event.target),
    path: typeof event.composedPath === 'function' ? event.composedPath() : [],
    get consumed() { return consumed },
    get consumedBy() { return consumedBy },
    consume(reason?: string) {
      if (consumed) return
      consumed = true
      consumedBy = reason ?? 'anonymous'
    },
    requestNativeStop() { nativeStop = true },
    requestPreventDefault() { preventDefault = true },
  }

  // 快照：订阅者可能在 handle 里增删订阅（React 同步卸载等），不能边遍历边改。
  for (const entry of list.slice()) {
    const sub = entry.sub as InputSubscriber
    const respects = sub.respectConsumed ?? RESPECTS_CONSUMED[sub.phase]
    if (respects && consumed) continue
    sub.handle(ctx)
  }

  // 仲裁已经跑完，这里才动原生事件：只影响 xyflow / React 合成事件等下游。
  if (nativeStop) event.stopPropagation()
  // 被动通道上的 preventDefault 在浏览器里会被忽略并告警，这里直接不调用。
  if (preventDefault && !PASSIVE_TYPE_SET.has(type)) event.preventDefault()
}

/** 安装唯一 window 捕获监听。幂等；`main.tsx` 顶层必须显式调用一次。 */
export function installInputBus(target: Window = window): void {
  if (installed) return
  installed = true
  // 这几类事件在 window 捕获阶段派发：早于 document / 目标节点，且同节点上的
  // stopPropagation 饿不死总线。
  const captureTypes: InputEventType[] = [
    'pointerdown', 'pointermove', 'pointerup', 'pointercancel',
    'click', 'contextmenu', 'keydown', 'keyup', 'focusin',
  ]
  for (const type of captureTypes) {
    target.addEventListener(type, (event) => dispatchInput(type, event), true)
  }
  // wheel / scroll / resize 改 passive 捕获监听：总线仍能观测，但不再阻塞浏览器滚动合成。
  for (const type of PASSIVE_CAPTURE_TYPES) {
    target.addEventListener(type, (event) => dispatchInput(type, event), { capture: true, passive: true })
  }
  // pointerleave 不冒泡、且语义是「离开文档」，挂在 document 上最贴近原语义。
  const doc = target.document
  if (doc) doc.addEventListener('pointerleave', (event) => dispatchInput('pointerleave', event))
  // window 失焦不是 DOM 事件路径上的事件，单独补一份；iframe 抢焦点会触发它。
  target.addEventListener('blur', (event) => dispatchInput('windowblur', event))
}

/**
 * 订阅总线。返回退订函数。
 *
 * 订阅即安装：即便 `main.tsx` 忘了显式安装，第一次订阅也会兜底装上（但顺序就不可控了，
 * 所以门禁同时要求显式安装）。
 */
export function subscribeInput<E extends Event = Event>(sub: InputSubscriber<E>): () => void {
  if (!installed && typeof window !== 'undefined') installInputBus()
  const entry: Entry = { sub: sub as unknown as InputSubscriber<never>, seq: seqCounter++ }
  for (const type of sub.types) {
    const list = entriesByType.get(type) ?? []
    list.push(entry)
    entriesByType.set(type, list)
    sortEntries(list)
  }
  return () => {
    for (const type of sub.types) {
      const list = entriesByType.get(type)
      if (!list) continue
      const index = list.indexOf(entry)
      if (index >= 0) list.splice(index, 1)
    }
  }
}

/** 仅供门禁 / 单测：清空所有订阅与安装标记。 */
export function resetInputBusForTest(): void {
  entriesByType.clear()
  seqCounter = 0
  installed = false
  stats.dispatched = 0
  stats.preemptedByLegacyStop = 0
  stats.lastPreemptedBy = null
}
