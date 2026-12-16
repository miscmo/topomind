/**
 * Sketch 容器载荷的领域类型与纯函数。
 *
 * 刻意不 import 任何渲染库 / React / storage：本模块要能被门禁脚本用 esbuild
 * 打包后真跑，主进程侧也能复用。未安装编辑器时也能独立编译、独立验证。
 *
 * 与 excalidraw 载荷的三处关键差别（都是有意为之）：
 *   1. 元素只有 6 种、字段收敛 —— AI 要能稳定产出，不能有 versionNonce / seed 这类噪声。
 *   2. `rev` 是**元素内容哈希**，不是编辑器维护的计数器 —— 内容变则 rev 必变，
 *      因此「AI 只改数据、没通知重绘」时画面仍然会更新（见 computeElementRev）。
 *   3. **视口完全不落盘** —— 编辑器平移 / 缩放 / 选中一律不调 onChange，
 *      不需要靠哈希把视口瞬态过滤掉，也就不会出现「哈希漏了某个字段」的静默 bug。
 */
export const SKETCH_DOCUMENT_SCHEMA = 'topomind.sketch-document'
export const SKETCH_DOCUMENT_VERSION = 1
/** 与 ContainerRef.type 对应，同时也是 TopoDocumentType。 */
export const SKETCH_CONTAINER_TYPE = 'sketch'
/** 文档内数据块的 type；智能文档里的引用块也用同一个名字。 */
export const SKETCH_BLOCK_TYPE = 'sketch'
/** 画布默认底色。canvas fillStyle 必须是具体色值，不能用未解析的 var(--...)。 */
export const SKETCH_DEFAULT_BACKGROUND = '#ffffff'
export const SKETCH_DEFAULT_STROKE = '#1f2937'

/**
 * 元素类型白名单。
 *
 * 新增类型必须同步四处：这里、normalizeElement、渲染器（SketchCanvasPreview /
 * SketchContainerEditor）、AI schema。漏 normalize 的话，AI 产出的元素会被
 * 静默丢弃且不报错 —— 这是最难发现的一类缺失，门禁会锁住本列表。
 */
export const SKETCH_ELEMENT_TYPES = ['rect', 'ellipse', 'line', 'arrow', 'text', 'path'] as const
export type SketchElementType = typeof SKETCH_ELEMENT_TYPES[number]

/** 需要 points 的类型（相对元素原点）。 */
export const SKETCH_POINT_TYPES: readonly SketchElementType[] = ['line', 'arrow', 'path']

/** 阈值：v1 刻意保守。AI 写的是整篇不是增量，元素数直接等于 token 成本。 */
export const SKETCH_LIMITS = {
  maxBlocks: 1,
  maxElements: 2000,
  maxPoints: 4096,
  maxText: 2000,
  maxString: 512,
  maxCanvasSize: 20_000,
  maxStrokeWidth: 64,
  maxFontSize: 200,
  minFontSize: 8,
} as const

export interface SketchElement {
  id: string
  type: SketchElementType
  /**
   * 元素内容哈希（FNV-1a）。**不是计数器**：由 computeElementRev 从规范化后的
   * 字段算出，因此任何几何 / 样式变化都会改变它，与谁写的、有没有发通知无关。
   */
  rev: number
  x: number
  y: number
  w: number
  h: number
  stroke: string
  strokeWidth: number
  fill: string
  opacity: number
  /** line / arrow / path 专用；相对 (x, y) 的折线点，至少 2 个。 */
  points?: number[][]
  /** text 专用。 */
  text?: string
  /** text 专用。 */
  fontSize?: number
}

export interface SketchBlockProps {
  /** 逻辑画布宽高。元素坐标相对块原点，与渲染分辨率无关 —— 这是「缩放不重绘」的前提。 */
  width: number
  height: number
  background: string
  gridSize: number
  elements: SketchElement[]
}

export interface SketchBlock {
  id: string
  type: typeof SKETCH_BLOCK_TYPE
  props: SketchBlockProps
}

export interface SketchDocumentContent {
  schema: typeof SKETCH_DOCUMENT_SCHEMA
  version: typeof SKETCH_DOCUMENT_VERSION
  title: string
  /**
   * 块数组。v1 强制最多 1 个，但保持数组形态：与智能文档的 `blocks` 同构，
   * readDocumentBlockIds / describeDocuments.blockCount 零改动就能识别，
   * 且给「一份文档多张画布」留路。
   */
  blocks: SketchBlock[]
  metadata?: {
    createdAt?: number
    updatedAt?: number
    editor?: 'sketch'
  }
}

const MAX_BLOCKS = SKETCH_LIMITS.maxBlocks
const MAX_ELEMENTS = SKETCH_LIMITS.maxElements
const MAX_POINTS = SKETCH_LIMITS.maxPoints
const MAX_TEXT = SKETCH_LIMITS.maxText
const MAX_STRING = SKETCH_LIMITS.maxString
const MAX_CANVAS_SIZE = SKETCH_LIMITS.maxCanvasSize

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function isSketchElementType(value: unknown): value is SketchElementType {
  return typeof value === 'string' && (SKETCH_ELEMENT_TYPES as readonly string[]).includes(value)
}

function finiteOr(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

/**
 * 颜色只放行 #rgb / #rrggbb / #rrggbbaa 与 transparent。
 *
 * 绝不接受任意字符串：stroke / fill 会被直接喂给 canvas 的 strokeStyle / fillStyle，
 * 放行自由字符串等于把 CSS 注入面打开。非法值一律回落默认色。
 */
const COLOR_PATTERN = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
function colorOr(value: unknown, fallback: string): string {
  if (value === 'transparent') return 'transparent'
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return COLOR_PATTERN.test(trimmed) ? trimmed : fallback
}

/** 数值转稳定字符串：避免 1 与 1.0 在哈希里不同，也避免 -0。 */
function numText(value: number): string {
  return Object.is(value, -0) ? '0' : String(value)
}

function normalizePoints(raw: unknown): number[][] | null {
  if (!Array.isArray(raw)) return null
  const points: number[][] = []
  for (const item of raw.slice(0, MAX_POINTS)) {
    if (!Array.isArray(item) || item.length < 2) continue
    const x = finiteOr(item[0], Number.NaN, -MAX_CANVAS_SIZE, MAX_CANVAS_SIZE)
    const y = finiteOr(item[1], Number.NaN, -MAX_CANVAS_SIZE, MAX_CANVAS_SIZE)
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    points.push([x, y])
  }
  return points.length >= 2 ? points : null
}

/**
 * 元素的规范字符串：字段顺序固定、字段间插分隔符，供 rev 哈希使用。
 *
 * 分隔符不能省：否则相邻字段拼接相同会造成碰撞（'ab'+'c' 与 'a'+'bc'）。
 * points 用 `x,y` 拼、点之间用 `;` 分隔，同样避免边界歧义。
 */
function canonicalElementText(element: Omit<SketchElement, 'rev'>): string {
  return [
    element.id,
    element.type,
    numText(element.x),
    numText(element.y),
    numText(element.w),
    numText(element.h),
    element.stroke,
    numText(element.strokeWidth),
    element.fill,
    numText(element.opacity),
    element.points ? element.points.map((p) => `${numText(p[0])},${numText(p[1])}`).join(';') : '',
    element.text ?? '',
    numText(element.fontSize ?? 0),
  ].join('|')
}

/**
 * 元素内容哈希（FNV-1a，32 位有符号）。
 *
 * 这是整套重绘机制的地基：sketchSceneVersion 哈希的是 (id, rev) 而不是
 * (id, 计数器)，所以「AI 用同样的 id 写了不同几何」必然改变版本号 ⇒ 必然重绘。
 * 编辑器改一个元素只需重算这一个 rev（O(1)）；AI 整篇写入时 normalize 给
 * 全部重算 —— AI 写入是低频事件，这个成本可以接受。
 */
export function computeElementRev(element: Omit<SketchElement, 'rev'> | SketchElement): number {
  const text = canonicalElementText(element)
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash | 0
}

/**
 * 补一个 rev。渲染层 / 编辑器在改完元素字段后调用，保证落盘值与内容一致。
 */
export function withElementRev(element: Omit<SketchElement, 'rev'>): SketchElement {
  return { ...element, rev: computeElementRev(element) }
}

function normalizeElement(raw: unknown, seen: Set<string>): SketchElement | null {
  if (!isPlainObject(raw)) return null
  // id 缺失 / 重复一律丢弃，绝不随机补一个：随机 id 会让同一份落盘内容每次
  // normalize 都得到不同 id ⇒ 版本号每次都变 ⇒ 每次读盘都重绘。
  const id = typeof raw.id === 'string' ? raw.id.slice(0, MAX_STRING) : ''
  if (!id || seen.has(id)) return null
  if (!isSketchElementType(raw.type)) return null
  const type = raw.type
  const needsPoints = SKETCH_POINT_TYPES.includes(type)

  const base: Omit<SketchElement, 'rev'> = {
    id,
    type,
    x: finiteOr(raw.x, 0, -MAX_CANVAS_SIZE, MAX_CANVAS_SIZE),
    y: finiteOr(raw.y, 0, -MAX_CANVAS_SIZE, MAX_CANVAS_SIZE),
    w: finiteOr(raw.w, 0, 0, MAX_CANVAS_SIZE),
    h: finiteOr(raw.h, 0, 0, MAX_CANVAS_SIZE),
    stroke: colorOr(raw.stroke, SKETCH_DEFAULT_STROKE),
    strokeWidth: finiteOr(raw.strokeWidth, 2, 0, SKETCH_LIMITS.maxStrokeWidth),
    fill: colorOr(raw.fill, 'transparent'),
    opacity: finiteOr(raw.opacity, 1, 0, 1),
  }

  if (needsPoints) {
    const points = normalizePoints(raw.points)
    // 少于 2 个点的折线画不出来：丢弃该元素，而不是留一个永远不可见的脏图元。
    if (!points) return null
    base.points = points
  }
  if (type === 'text') {
    base.text = typeof raw.text === 'string' ? raw.text.slice(0, MAX_TEXT) : ''
    base.fontSize = finiteOr(raw.fontSize, 16, SKETCH_LIMITS.minFontSize, SKETCH_LIMITS.maxFontSize)
  }

  seen.add(id)
  // rev 必须从**规范化之后**的字段算：这样「落盘值」与「内容」永远一致，
  // 外部直接改 JSON 里的几何（不经过编辑器）也能被版本号捕捉到。
  return withElementRev(base)
}

function normalizeBlock(raw: unknown): SketchBlock | null {
  if (!isPlainObject(raw)) return null
  const id = typeof raw.id === 'string' ? raw.id.slice(0, MAX_STRING) : ''
  // 与元素同一契约：缺 id 的块直接丢弃。调用方据此得到 blocks: []，
  // 预览显示空态占位，绝不把没有可信 id 的内容当合法数据渲染。
  if (!id) return null
  const props = isPlainObject(raw.props) ? raw.props : {}
  const rawElements = Array.isArray(props.elements) ? props.elements : []
  const seen = new Set<string>()
  const elements: SketchElement[] = []
  for (const item of rawElements.slice(0, MAX_ELEMENTS)) {
    const element = normalizeElement(item, seen)
    if (element) elements.push(element)
  }
  return {
    id,
    type: SKETCH_BLOCK_TYPE,
    props: {
      width: finiteOr(props.width, 960, 1, MAX_CANVAS_SIZE),
      height: finiteOr(props.height, 600, 1, MAX_CANVAS_SIZE),
      background: colorOr(props.background, SKETCH_DEFAULT_BACKGROUND),
      gridSize: finiteOr(props.gridSize, 0, 0, MAX_CANVAS_SIZE),
      elements,
    },
  }
}

function newBlockId(): string {
  const uuid = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`
  return `blk_${uuid.replace(/-/g, '')}`
}

/**
 * 新建空白载荷。只在「创建」时调用，normalize 路径绝不调它
 * （normalize 必须确定、纯函数，否则版本号会跟着随机 id 抖动）。
 */
export function createEmptySketchDocumentContent(title: string): SketchDocumentContent {
  const now = Date.now()
  return {
    schema: SKETCH_DOCUMENT_SCHEMA,
    version: SKETCH_DOCUMENT_VERSION,
    title: title || '未命名画板',
    blocks: [{
      id: newBlockId(),
      type: SKETCH_BLOCK_TYPE,
      props: {
        width: 960,
        height: 600,
        background: SKETCH_DEFAULT_BACKGROUND,
        gridSize: 0,
        elements: [],
      },
    }],
    metadata: { createdAt: now, updatedAt: now, editor: 'sketch' },
  }
}

/**
 * 未知 version 必须抛错且绝不回写：旧档 / 未来版本都交由适配层显示「版本不受支持」，
 * 静默降级会把看不懂的数据当空场景覆盖掉（与 excalidraw / image 同契约）。
 *
 * 非法元素 / 块一律丢弃而非抛错：脏数据不该让整份文档打不开。
 */
export function normalizeSketchDocumentContent(raw: unknown, fallbackTitle: string): SketchDocumentContent {
  if (raw === undefined || raw === null || raw === '') {
    return createEmptySketchDocumentContent(fallbackTitle)
  }
  if (!isPlainObject(raw)) {
    return createEmptySketchDocumentContent(fallbackTitle)
  }
  if (raw.version !== undefined && raw.version !== SKETCH_DOCUMENT_VERSION) {
    throw new Error(`Sketch 文档版本不受支持: ${String(raw.version)}`)
  }
  const rawBlocks = Array.isArray(raw.blocks) ? raw.blocks : []
  const blocks: SketchBlock[] = []
  for (const item of rawBlocks.slice(0, MAX_BLOCKS)) {
    const block = normalizeBlock(item)
    if (block) blocks.push(block)
  }
  const title = typeof raw.title === 'string' && raw.title.trim()
    ? raw.title.trim().slice(0, MAX_STRING)
    : (fallbackTitle || '未命名画板')
  const metadata = isPlainObject(raw.metadata) ? raw.metadata : {}
  return {
    schema: SKETCH_DOCUMENT_SCHEMA,
    version: SKETCH_DOCUMENT_VERSION,
    title,
    blocks,
    metadata: {
      createdAt: finiteOr(metadata.createdAt, Date.now(), 0, Number.MAX_SAFE_INTEGER),
      updatedAt: finiteOr(metadata.updatedAt, Date.now(), 0, Number.MAX_SAFE_INTEGER),
      editor: 'sketch',
    },
  }
}

export function serializeSketchDocumentContent(value: SketchDocumentContent): string {
  return JSON.stringify(value)
}

/**
 * 内容版本：重绘与写盘去重的唯一依据。
 *
 * 覆盖所有「落盘后会改变画面」的字段 —— 每个元素的 (id, rev) 与块级的
 * 宽高 / 底色 / 网格。**刻意不含 title 与 metadata**：标题由文档元数据承载、
 * 不改变画面；updatedAt 每次写盘都变，纳入哈希会让每次保存都触发重绘。
 *
 * 因为 rev 本身是内容哈希，这里不需要遍历几何字段，O(n) 且常数极小。
 */
export function sketchSceneVersion(value: SketchDocumentContent): number {
  let hash = 0x811c9dc5
  const mix = (part: string) => {
    for (let i = 0; i < part.length; i += 1) {
      hash ^= part.charCodeAt(i)
      hash = Math.imul(hash, 0x01000193)
    }
  }
  for (const block of value.blocks ?? []) {
    const props = block.props
    mix(block.id)
    mix(numText(props.width))
    mix(numText(props.height))
    mix(props.background)
    mix(numText(props.gridSize))
    for (const element of props.elements ?? []) {
      mix(element.id)
      mix(numText(element.rev))
    }
    // 块间分隔符，避免相邻块字段拼接相同造成碰撞。
    mix('|')
  }
  return hash | 0
}
