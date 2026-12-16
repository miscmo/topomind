/**
 * HTML 卡片容器载荷的领域类型与纯函数。
 *
 * 刻意不 import 任何渲染库 / React / storage：本模块要能被门禁脚本用 esbuild
 * 打包后真跑，主进程侧也能复用。未安装渲染器时也能独立编译、独立验证。
 *
 * 与 sketch / cardspec 载荷的三处关键差别（都是有意为之）：
 *   1. 载荷是**一段源码**（`html`）而不是结构化数据 —— 卡片 = 跑在沙箱 iframe 里的
 *      函数，宿主只提供契约，不约束实现。因此这里没有任何元素 / 组件白名单。
 *   2. `summary` 是**必填**的纯文本摘要：卡片内容在跨源 iframe 内，宿主拿不到 DOM，
 *      搜索 / 导出 / 无障碍 / 降级占位全部只能靠它。
 *   3. `normalize` 必须是**确定性纯函数**（不引入 Date.now() / 随机数）：AI 写通道靠
 *      `stableContentDigest` 比对「预览内容」与「落盘内容」，normalize 一旦不确定，
 *      预览与提交两次算出的摘要就会不同，写入会被误判为 revision 不匹配。
 *      因此缺失的时间戳 / generatedBy 一律**省略字段**，绝不用当前时间补齐。
 */
export const HTMLCARD_DOCUMENT_SCHEMA = 'topomind.htmlcard-document'
export const HTMLCARD_DOCUMENT_VERSION = 1
/** 与 ContainerRef.type 对应，同时也是 TopoDocumentType。 */
export const HTMLCARD_CONTAINER_TYPE = 'htmlcard'

/**
 * 阈值。`maxHtml` 远大于 CardSpec 的 20 000 —— 这里要装下 CSS + JS + SVG 三段。
 *
 * 注意：这些上限由 **AI 通道**（readHtmlCard）硬失败保证，`normalize` 刻意**不截断
 * `html`**：静默截断等于把模型写的内容改掉，而卡片源码是唯一真源，截断后卡片会
 * 渲染成一个语法坏掉的半截文档，且没有任何报错。
 */
export const HTMLCARD_LIMITS = {
  maxHtml: 64_000,
  maxSummary: 500,
  maxTitle: 200,
  maxHistory: 5,
} as const

export interface HtmlCardHistoryEntry {
  at: number
  html: string
  summary: string
}

export interface HtmlCardDocumentContent {
  schema: typeof HTMLCARD_DOCUMENT_SCHEMA
  version: typeof HTMLCARD_DOCUMENT_VERSION
  title: string
  /** 整篇源码：HTML + `<style>` + `<script>` 一体，由模型（或源码编辑器）编写。 */
  html: string
  /** 纯文本摘要，≤ 500 字。搜索 / 导出 / 无障碍 / 降级占位的唯一来源。 */
  summary: string
  metadata?: {
    createdAt?: number
    updatedAt?: number
    generatedBy?: 'ai' | 'user'
    /** 最近几份快照，供回滚 / 对比。**不参与内容版本哈希**（见 htmlCardContentVersion）。 */
    history?: HtmlCardHistoryEntry[]
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function finiteOr(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

function normalizeHistory(raw: unknown): HtmlCardHistoryEntry[] {
  if (!Array.isArray(raw)) return []
  const entries: HtmlCardHistoryEntry[] = []
  // 只保留最近 maxHistory 份：数组按时间**升序**追加，尾部最新，因此从尾部往前取。
  for (const item of raw.slice(-HTMLCARD_LIMITS.maxHistory)) {
    if (!isPlainObject(item)) continue
    const at = finiteOr(item.at, Number.NaN, 0, Number.MAX_SAFE_INTEGER)
    if (!Number.isFinite(at)) continue
    entries.push({
      at,
      html: typeof item.html === 'string' ? item.html : '',
      summary: typeof item.summary === 'string' ? item.summary.slice(0, HTMLCARD_LIMITS.maxSummary) : '',
    })
  }
  return entries
}

/**
 * 新建空白载荷。只在「创建」时调用；`normalize` 路径绝不调它
 * （normalize 必须确定、纯函数，否则内容摘要会跟着时间戳抖动）。
 */
export function createEmptyHtmlCardDocumentContent(title: string): HtmlCardDocumentContent {
  const now = Date.now()
  return {
    schema: HTMLCARD_DOCUMENT_SCHEMA,
    version: HTMLCARD_DOCUMENT_VERSION,
    title: title || '未命名卡片',
    html: '',
    summary: '',
    metadata: { createdAt: now, updatedAt: now, generatedBy: 'user' },
  }
}

/**
 * 未知 version 必须抛错且绝不回写：旧档 / 未来版本都交由适配层显示「版本不受支持」，
 * 静默降级会把看不懂的数据当空卡片覆盖掉（与 excalidraw / image / sketch 同契约）。
 *
 * `html` / `summary` 类型不对时落空串而不是抛错：脏数据不该让整份文档打不开，
 * 空 html 的卡片会渲染成「空白卡片」占位，原始 JSON 仍留在磁盘上。
 */
export function normalizeHtmlCardDocumentContent(raw: unknown, fallbackTitle: string): HtmlCardDocumentContent {
  if (raw === undefined || raw === null || raw === '') {
    return createEmptyHtmlCardDocumentContent(fallbackTitle)
  }
  if (!isPlainObject(raw)) {
    return createEmptyHtmlCardDocumentContent(fallbackTitle)
  }
  if (raw.version !== undefined && raw.version !== HTMLCARD_DOCUMENT_VERSION) {
    throw new Error(`HTML 卡片文档版本不受支持: ${String(raw.version)}`)
  }

  const title = typeof raw.title === 'string' && raw.title.trim()
    ? raw.title.trim().slice(0, HTMLCARD_LIMITS.maxTitle)
    : (fallbackTitle || '未命名卡片')
  // html 刻意不截断（见 HTMLCARD_LIMITS 的注释）；summary 截断是安全的——
  // 摘要只是索引文本，截掉尾巴不影响卡片渲染，也不影响摘要本身的用途。
  const html = typeof raw.html === 'string' ? raw.html : ''
  const summary = typeof raw.summary === 'string' ? raw.summary.slice(0, HTMLCARD_LIMITS.maxSummary) : ''

  const metadata = isPlainObject(raw.metadata) ? raw.metadata : {}
  const history = normalizeHistory(metadata.history)
  const createdAt = finiteOr(metadata.createdAt, Number.NaN, 0, Number.MAX_SAFE_INTEGER)
  const updatedAt = finiteOr(metadata.updatedAt, Number.NaN, 0, Number.MAX_SAFE_INTEGER)

  return {
    schema: HTMLCARD_DOCUMENT_SCHEMA,
    version: HTMLCARD_DOCUMENT_VERSION,
    title,
    html,
    summary,
    metadata: {
      // 缺失就省略，绝不用 Date.now() 补：补了会让 normalize 变成不确定函数，
      // AI 写通道的 baseDigest 预校验会随机失败。
      ...(Number.isFinite(createdAt) ? { createdAt } : {}),
      ...(Number.isFinite(updatedAt) ? { updatedAt } : {}),
      ...(metadata.generatedBy === 'ai' || metadata.generatedBy === 'user'
        ? { generatedBy: metadata.generatedBy }
        : {}),
      ...(history.length > 0 ? { history } : {}),
    },
  }
}

export function serializeHtmlCardDocumentContent(value: HtmlCardDocumentContent): string {
  return JSON.stringify(value)
}

/**
 * 卡片在**宿主可读范围之外**（跨源 iframe，宿主拿不到 DOM）时的唯一文本表示。
 *
 * 搜索 / 导出 / 打印 / 复制富文本全部只能走这里（设计文档 §12）。刻意做成纯函数并
 * 把「这是交互卡片」的说明写进导出文本：导出结果里如果只有一段摘要而没有这句说明，
 * 读者会以为卡片本来就是一段文字。
 */
export const HTMLCARD_EXPORT_NOTICE = '该卡片为交互卡片，导出为摘要。'

export function htmlCardPlainText(value: HtmlCardDocumentContent): string {
  const title = value.title?.trim() || '未命名卡片'
  const summary = value.summary?.trim() || '（该卡片没有摘要）'
  return `${title}\n${HTMLCARD_EXPORT_NOTICE}\n${summary}`
}

/**
 * 内容版本：iframe 重挂与写盘去重的唯一依据。
 *
 * 覆盖所有「落盘后会改变画面」的字段 —— `html`（画面本身）与 `summary`
 * （降级占位 / 摘要视图的文案）。**刻意不含 title 与 metadata**：标题由文档元数据
 * 承载、不改变画面；updatedAt 每次写盘都变，纳入哈希会让每次保存都重挂 iframe，
 * 而重挂会丢掉卡片内部状态（这正是「主题 / 数据变化不重挂」要保住的东西）。
 */
export function htmlCardContentVersion(value: HtmlCardDocumentContent): number {
  let hash = 0x811c9dc5
  const mix = (part: string) => {
    for (let i = 0; i < part.length; i += 1) {
      hash ^= part.charCodeAt(i)
      hash = Math.imul(hash, 0x01000193)
    }
  }
  mix(value.html ?? '')
  // 分隔符不能省：否则 'ab'+'c' 与 'a'+'bc' 会碰撞。
  mix('\u0000')
  mix(value.summary ?? '')
  return hash | 0
}

/**
 * 在写入新内容前，把**旧内容**压进 `metadata.history`（最多保留 maxHistory 份）。
 *
 * 纯函数：返回新的 metadata，不改入参。AI 整篇覆盖与人工源码编辑都走这里，
 * 因此「AI 写坏了」永远可以回滚到上一版。
 */
export function appendHtmlCardHistory(
  previous: HtmlCardDocumentContent | null,
  next: HtmlCardDocumentContent,
  at: number,
): HtmlCardDocumentContent {
  const priorHistory = previous?.metadata?.history ?? []
  // 空白卡片（刚创建、还没写过内容）不进历史：否则历史里全是空快照，回滚列表没法看。
  const shouldRecord = Boolean(previous) && Boolean(previous?.html || previous?.summary)
  const entry: HtmlCardHistoryEntry[] = shouldRecord
    ? [{ at, html: previous?.html ?? '', summary: previous?.summary ?? '' }]
    : []
  const history = [...priorHistory, ...entry].slice(-HTMLCARD_LIMITS.maxHistory)
  const metadata = {
    ...(next.metadata ?? {}),
    updatedAt: at,
    ...(history.length > 0 ? { history } : {}),
  }
  return { ...next, metadata }
}

/**
 * 回滚到 `metadata.history[index]`。
 *
 * 回滚不是「撤销」而是**再写一版**：当前内容同样被压进 history，因此回滚本身也能
 * 被回滚（AI 写坏 → 回滚 → 发现回滚错了 → 再回滚回去）。这比「从历史里删掉一条」
 * 更安全 —— 历史永远只追加，没有任何一条路径能凭空丢掉一个版本。
 *
 * index 越界、或该条快照本身是空的，返回 `null`：调用方**必须放弃写入**，绝不能
 * 写出一个空卡片（那会把模型产出的内容直接清掉，且不可逆）。
 */
export function rollbackHtmlCardContent(
  current: HtmlCardDocumentContent,
  index: number,
  at: number,
): HtmlCardDocumentContent | null {
  const history = current.metadata?.history ?? []
  if (!Number.isInteger(index) || index < 0 || index >= history.length) return null
  const entry = history[index]
  if (!entry.html && !entry.summary) return null
  const next: HtmlCardDocumentContent = { ...current, html: entry.html, summary: entry.summary }
  return appendHtmlCardHistory(current, next, at)
}
