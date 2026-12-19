/**
 * HTML 卡片契约（Card Contract）—— 宿主与沙箱卡片之间**唯一**的通信面。
 *
 * 「卡片 = 跑在沙箱 iframe 里的函数」：入参 `CardInput`、出参 `CardOutput`、
 * runtime API `window.tm`。契约固定，卡片内部实现完全自由。
 *
 * 本模块刻意不 import React / storage / 任何 store：
 *   - 门禁脚本要用 esbuild 打包后**真跑**（解析器、参数校验、频率上限都要被断言）；
 *   - 渲染层与门禁必须共用同一份白名单，否则「门禁过了、运行时拒了」会很难查。
 *
 * 安全前提（真正的边界在 iframe + CSP，不在本文件）：
 *   卡片跑在 `sandbox="allow-scripts"` 的 opaque origin 里，拿不到宿主 DOM / storage /
 *   cookie，也发不出网络请求。本文件负责的是**收窄出参**：卡片能影响软件的全部通道
 *   就是这里的 5 个 action，参数一律过 schema，写操作由宿主二次确认。
 */

/** 卡片 → 宿主 的消息标记；宿主只认带这个标记的消息。 */
export const HTMLCARD_CARD_MARK = '__tm'
/** 宿主 → 卡片 的消息标记；runtime 只认带这个标记的消息。 */
export const HTMLCARD_HOST_MARK = '__tmHost'
/** 契约版本；卡片可据此判断宿主能力并自行降级。 */
export const HTMLCARD_CONTRACT_VERSION = 1

/** v1 开放的 action 全集。**不开放** runAgentTool / 任意文件读写 / 任意导航。 */
export const HTMLCARD_ACTION_IDS = [
  'openDocument',
  'openRoom',
  'focusNode',
  'openUrl',
  'createDocument',
] as const
export type CardActionId = typeof HTMLCARD_ACTION_IDS[number]

/** `createDocument` 允许的文档类型：只有宿主已有可视化编辑器的类型。 */
export const HTMLCARD_CREATE_DOC_TYPES = ['smart', 'mindmap', 'sketch'] as const
export type CardCreateDocType = typeof HTMLCARD_CREATE_DOC_TYPES[number]

/** 会产生副作用（写盘）的 action：宿主必须二次确认，画布只读时一律拒绝。 */
export const HTMLCARD_WRITE_ACTION_IDS: readonly CardActionId[] = ['createDocument']

export const HTMLCARD_CONTRACT_LIMITS = {
  /** 每卡片每分钟最多 action 次数；超出直接忽略并记审计日志。 */
  maxActionsPerMinute: 30,
  /** 单次会话（预览挂载到卸载）累计 action 上限。 */
  maxActionsPerSession: 200,
  /** 每卡片每分钟最多 resize 请求；超出直接忽略。 */
  maxResizesPerMinute: 6,
  /** 连续 error 达到该值 → 卸载 iframe 并降级为摘要占位。 */
  maxConsecutiveErrors: 5,
  /** 宿主 ping 间隔。 */
  heartbeatIntervalMs: 5_000,
  /** 连续多少次没收到 pong → 判定卡片卡死并重载。 */
  maxMissedPongs: 3,
  /** 重载仍失败多少次 → 降级为摘要占位，不再重试。 */
  maxReloads: 2,
  /** resize 请求的高度钳制区间（CSS 像素）。宽度由画布网格决定，卡片不可请求。 */
  resizeMinHeight: 120,
  resizeMaxHeight: 900,
  /** 出参里自由文本字段的截断长度，避免卡片用超长字符串刷爆日志。 */
  maxMessageLength: 500,
  maxPathLength: 512,
  maxIdLength: 96,
  maxTags: 16,
  maxTagLength: 64,
  maxUrlLength: 2_048,
} as const

export type CardTheme = 'light' | 'dark'

export interface CardInputNode {
  id: string
  title: string
  path: string
  /** 子房间 / 子节点数量。 */
  childCount: number
  /** 关联文档数（节点正文 + 关联文档）。 */
  docCount: number
  hasDoc: boolean
  /** epoch ms；宿主拿不到时为 0。 */
  updatedAt: number
  /** v1 宿主未提供节点标签体系，恒为空数组（字段保留给后续扩展）。 */
  tags: string[]
}

export interface CardInputRoom {
  path: string
  nodeCount: number
  docCount: number
}

export interface CardInput {
  theme: CardTheme
  /** CSS 像素，宿主给定。卡片不得假设它不变。 */
  size: { width: number; height: number }
  locale: string
  host: { version: typeof HTMLCARD_CONTRACT_VERSION }
  node: CardInputNode
  room: CardInputRoom
}

export type CardActionArgs =
  | { target: 'self' | string }
  | { roomPath: string }
  | { nodeId: string }
  | { url: string }
  | { docType: CardCreateDocType }


export type CardOutput =
  | { type: 'boot' }
  | { type: 'ready' }
  | { type: 'pong'; at: number }
  | { type: 'action'; action: CardActionId; args: CardActionArgs }
  /**
   * 卡片请求高度。
   *
   * 【2026-12-17】**宿主一律忽略**：节点尺寸恒由用户手动管理（拖四角 resize）。
   * 出参与限频仍保留，是为了让存量卡片发的 resize 仍是合法消息（不会被判成
   * 非法出参刷审计日志），宿主只记 `htmlcard.resize_rejected` 便于观测。
   */
  | { type: 'resize'; height: number }
  /**
   * 卡片请求宿主收起交互态（退出选中）。
   *
   * 存在的唯一理由：交互态下键盘焦点在**跨源 iframe 里**，宿主的 window 收不到
   * keydown，因此「按 Esc 收起」这件事必须由 runtime 转发，否则验收清单里的
   * 「Esc 收起」在卡片内聚焦时永远不成立。
   */
  | { type: 'escape' }
  | { type: 'error'; message: string }
  | { type: 'log'; level: 'info' | 'warn'; message: string }

export type CardOutputParseResult =
  | { ok: true; output: CardOutput }
  /** reason 只进审计日志，绝不显示给用户（它可能含卡片可控的任意文本）。 */
  | { ok: false; reason: string }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function textOr(value: unknown, fallback: string, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : fallback
}

function countOr(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) return 0
  return Math.floor(parsed)
}

/**
 * 节点 id / 文档 id 的形状闸门。
 *
 * 只放行 `[A-Za-z0-9_-]`：宿主真实 id 是 `doc_<uuid>` / `n<uuid>`（见
 * electron/db/util.js 的 newDocId 与 hooks/useGraph/graphBuilder.ts 的 generateId）。
 * 任何带 `/`、`..`、空格或控制字符的「id」都不可能是真 id，直接拒。
 */
const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,96}$/
export function isSafeCardId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID_PATTERN.test(value)
}

/**
 * 相对路径闸门：拒绝绝对路径、`..` 段与控制字符。
 *
 * 卡片不能靠 `../../` 跳到别的知识库，也不能靠绝对路径指向磁盘任意位置。
 * 允许中文与空格（真实房间名就是中文），只卡「逃出当前知识库」这一类。
 */
export function isSafeRelativeCardPath(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const path = value.trim()
  if (!path || path.length > HTMLCARD_CONTRACT_LIMITS.maxPathLength) return false
  if (path.includes('\0')) return false
  // 控制字符（换行 / 制表 / ESC 等）不可能出现在真实房间路径里，出现即视为越界。
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(path)) return false
  // 绝对路径：POSIX 根、Windows 盘符、UNC。
  if (path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:/.test(path)) return false
  const segments = path.split(/[\\/]/)
  return segments.every((segment) => segment !== '..' && segment !== '.')
}

/**
 * 只放行 https：外链有钓鱼面，http / file / javascript / data 一律拒。
 *
 * 同时拒掉带 userinfo 的地址（`https://trusted.com@evil.com`）：浏览器会把
 * `trusted.com` 当用户名、真正的目标是 `evil.com`，这是最经典的钓鱼写法之一，
 * 而主进程的 sanitizeExternalUrl 也单独拒了这一类 —— 两层保持同一口径。
 */
export function isSafeCardUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const url = value.trim()
  if (!url || url.length > HTMLCARD_CONTRACT_LIMITS.maxUrlLength) return false
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return false
    return !parsed.username && !parsed.password
  } catch {
    return false
  }
}

export interface CardInputSource {
  theme: CardTheme
  size: { width: number; height: number }
  locale: string
  node: {
    id: string
    title: string
    path: string
    childCount?: number
    docCount?: number
    hasDoc?: boolean
    updatedAt?: number
    tags?: readonly unknown[]
  }
  room: {
    path: string
    nodeCount?: number
    docCount?: number
  }
}

/**
 * 入参规范化：把宿主侧「可能有、可能没有」的字段收敛成一份形状恒定的快照。
 *
 * 必须是**确定性**的：预览靠 `cardInputKey` 判断「入参有没有变」，形状抖动会被误判成
 * 变化，从而每次渲染都重推一遍 postMessage。
 */
export function buildCardInput(source: CardInputSource): CardInput {
  const tags = Array.isArray(source.node.tags)
    ? source.node.tags
      .filter((tag): tag is string => typeof tag === 'string' && tag.trim() !== '')
      .slice(0, HTMLCARD_CONTRACT_LIMITS.maxTags)
      .map((tag) => tag.slice(0, HTMLCARD_CONTRACT_LIMITS.maxTagLength))
    : []
  return {
    theme: source.theme === 'dark' ? 'dark' : 'light',
    size: {
      width: Math.max(0, Math.round(Number(source.size.width) || 0)),
      height: Math.max(0, Math.round(Number(source.size.height) || 0)),
    },
    locale: textOr(source.locale, 'zh-CN', 32),
    host: { version: HTMLCARD_CONTRACT_VERSION },
    node: {
      id: textOr(source.node.id, '', HTMLCARD_CONTRACT_LIMITS.maxIdLength),
      title: textOr(source.node.title, '', 200),
      path: textOr(source.node.path, '', HTMLCARD_CONTRACT_LIMITS.maxPathLength),
      childCount: countOr(source.node.childCount),
      docCount: countOr(source.node.docCount),
      hasDoc: source.node.hasDoc === true,
      updatedAt: countOr(source.node.updatedAt),
      tags,
    },
    room: {
      path: textOr(source.room.path, '', HTMLCARD_CONTRACT_LIMITS.maxPathLength),
      nodeCount: countOr(source.room.nodeCount),
      docCount: countOr(source.room.docCount),
    },
  }
}

/** 入参比较键：buildCardInput 的字段顺序固定，因此 JSON 串可以直接当键用。 */
export function cardInputKey(input: CardInput): string {
  return JSON.stringify(input)
}

export type CardActionValidation =
  | { ok: true; action: CardActionId; args: CardActionArgs }
  | { ok: false; reason: string }

// @__PURE__：这两个 Set 构造无副作用，允许 esbuild 在主进程生成物里 tree-shake 掉
// 未被 buildHtmlCardSrcDoc 引用的声明，避免产物出现 no-unused-vars 死代码。
const ACTION_ID_SET: ReadonlySet<string> = /* @__PURE__ */ new Set(HTMLCARD_ACTION_IDS)
const CREATE_DOC_TYPE_SET: ReadonlySet<string> = /* @__PURE__ */ new Set(HTMLCARD_CREATE_DOC_TYPES)

/**
 * action 白名单 + 参数 schema。
 *
 * 这一层是**出参唯一的收窄处**：卡片能要求宿主做的事只有这 5 种，且每种的参数都被
 * 削到只剩必要字段（多余字段一律丢弃，不透传给宿主实现 —— 透传等于把未校验输入
 * 交给下游，那是历史上最容易出注入的地方）。
 */
export function validateCardAction(action: unknown, args: unknown): CardActionValidation {
  if (typeof action !== 'string' || !ACTION_ID_SET.has(action)) {
    return { ok: false, reason: `action 不在白名单内: ${String(action).slice(0, 64)}` }
  }
  if (!isPlainObject(args)) return { ok: false, reason: 'action 参数必须是对象' }
  const id = action as CardActionId

  switch (id) {
    case 'openDocument': {
      const target = args.target
      if (target === 'self') return { ok: true, action: id, args: { target: 'self' } }
      if (isSafeCardId(target)) return { ok: true, action: id, args: { target } }
      return { ok: false, reason: 'openDocument.target 必须是 "self" 或合法文档 id' }
    }
    case 'openRoom': {
      if (!isSafeRelativeCardPath(args.roomPath)) {
        return { ok: false, reason: 'openRoom.roomPath 必须是不含 .. 的相对路径' }
      }
      return { ok: true, action: id, args: { roomPath: args.roomPath.trim() } }
    }
    case 'focusNode': {
      if (!isSafeCardId(args.nodeId)) return { ok: false, reason: 'focusNode.nodeId 不是合法节点 id' }
      return { ok: true, action: id, args: { nodeId: args.nodeId } }
    }
    case 'openUrl': {
      if (!isSafeCardUrl(args.url)) return { ok: false, reason: 'openUrl.url 必须是不超过长度上限的 https 地址' }
      return { ok: true, action: id, args: { url: args.url.trim() } }
    }
    case 'createDocument': {
      const docType = args.docType
      if (typeof docType !== 'string' || !CREATE_DOC_TYPE_SET.has(docType)) {
        return { ok: false, reason: 'createDocument.docType 不在允许的文档类型内' }
      }
      return { ok: true, action: id, args: { docType: docType as CardCreateDocType } }
    }
    default:
      // 上面已穷尽白名单；走到这里说明白名单被改了而这里没同步 —— 宁可拒，不可放。
      return { ok: false, reason: 'action 白名单与校验实现不同步' }
  }
}

const OUTPUT_TYPE_SET: ReadonlySet<string> = new Set([
  'boot', 'ready', 'pong', 'action', 'resize', 'escape', 'error', 'log',
])

/**
 * 解析卡片出参。
 *
 * 宿主**必须**先自己确认 `event.source === iframe.contentWindow` 再调这里：
 * iframe 是 opaque origin，`event.origin` 恒为 `"null"`，不能拿它做来源判断。
 * 本函数只负责「形状与白名单」，不承担来源鉴权。
 *
 * 解析失败一律返回 `{ ok: false, reason }` 而不是抛错：卡片是任意代码，
 * 它可以每帧发一万条垃圾消息，抛错会把宿主的 message 监听器打爆。
 */
export function parseCardOutput(raw: unknown): CardOutputParseResult {
  if (!isPlainObject(raw)) return { ok: false, reason: '消息不是对象' }
  if (raw[HTMLCARD_CARD_MARK] !== 1) return { ok: false, reason: '缺少卡片消息标记' }
  const payload = raw.payload
  if (!isPlainObject(payload)) return { ok: false, reason: 'payload 不是对象' }
  const type = payload.type
  if (typeof type !== 'string' || !OUTPUT_TYPE_SET.has(type)) {
    return { ok: false, reason: `出参 type 不在白名单内: ${String(type).slice(0, 64)}` }
  }

  switch (type) {
    case 'boot':
    case 'ready':
    case 'escape':
      return { ok: true, output: { type } }
    case 'pong': {
      const at = Number(payload.at)
      if (!Number.isFinite(at)) return { ok: false, reason: 'pong.at 不是有限数' }
      return { ok: true, output: { type: 'pong', at } }
    }
    case 'action': {
      const validated = validateCardAction(payload.action, payload.args)
      if (!validated.ok) return { ok: false, reason: validated.reason }
      return { ok: true, output: { type: 'action', action: validated.action, args: validated.args } }
    }
    case 'resize': {
      const height = Number(payload.height)
      if (!Number.isFinite(height) || height <= 0) return { ok: false, reason: 'resize.height 必须为正数' }
      const clamped = Math.min(
        HTMLCARD_CONTRACT_LIMITS.resizeMaxHeight,
        Math.max(HTMLCARD_CONTRACT_LIMITS.resizeMinHeight, Math.round(height)),
      )
      return { ok: true, output: { type: 'resize', height: clamped } }
    }
    case 'error':
      return {
        ok: true,
        output: { type: 'error', message: textOr(payload.message, '未知错误', HTMLCARD_CONTRACT_LIMITS.maxMessageLength) },
      }
    case 'log': {
      const level = payload.level === 'warn' ? 'warn' : 'info'
      return {
        ok: true,
        output: { type: 'log', level, message: textOr(payload.message, '', HTMLCARD_CONTRACT_LIMITS.maxMessageLength) },
      }
    }
    default:
      return { ok: false, reason: '出参 type 白名单与解析实现不同步' }
  }
}

/**
 * 运行时审计状态（每张卡片一份，随预览挂载 / 卸载生灭）。
 *
 * 静态门禁管不到脚本 —— 卡片是任意 JS，「它会不会发疯」只能在运行时观测。
 * 因此这里是**熔断**的落点：频率、连续 error、心跳、resize 限频全部记在这一个对象上，
 * 预览只负责读判定结果，不自己散着写计数器。
 */
export interface CardAuditState {
  actionTimestamps: number[]
  sessionActions: number
  resizeTimestamps: number[]
  consecutiveErrors: number
  missedPongs: number
  reloads: number
}

export function createCardAuditState(): CardAuditState {
  return {
    actionTimestamps: [],
    sessionActions: 0,
    resizeTimestamps: [],
    consecutiveErrors: 0,
    missedPongs: 0,
    reloads: 0,
  }
}

/**
 * 掐掉一分钟窗口之外的时间戳。
 *
 * 局部变量刻意不叫 `window`：门禁会断言本模块不出现 `window.`（它必须能被 Node
 * 真跑、不碰 DOM），一个叫 window 的数组会让那条断言误报。
 */
function pruneRecent(timestamps: number[], now: number): number[] {
  const cutoff = now - 60_000
  // 时间戳是追加的，掐掉头部即可；不做原地 splice 以免在高频调用下产生抖动。
  let firstLive = 0
  while (firstLive < timestamps.length && timestamps[firstLive] < cutoff) firstLive += 1
  return firstLive === 0 ? timestamps : timestamps.slice(firstLive)
}

/** action 闸门：分钟窗口 + 会话总量双上限。返回 false 时宿主必须忽略该 action。 */
export function allowCardAction(state: CardAuditState, now: number): boolean {
  if (state.sessionActions >= HTMLCARD_CONTRACT_LIMITS.maxActionsPerSession) return false
  const recent = pruneRecent(state.actionTimestamps, now)
  if (recent.length >= HTMLCARD_CONTRACT_LIMITS.maxActionsPerMinute) return false
  state.actionTimestamps = [...recent, now]
  state.sessionActions += 1
  return true
}

/** resize 闸门：只限频。高度钳制已在 parseCardOutput 里完成。 */
export function allowCardResize(state: CardAuditState, now: number): boolean {
  const recent = pruneRecent(state.resizeTimestamps, now)
  if (recent.length >= HTMLCARD_CONTRACT_LIMITS.maxResizesPerMinute) return false
  state.resizeTimestamps = [...recent, now]
  return true
}

/** error 计数：连续 error 达上限即降级；任何一次成功信号（ready / pong）都清零。 */
export function recordCardError(state: CardAuditState): boolean {
  state.consecutiveErrors += 1
  return state.consecutiveErrors >= HTMLCARD_CONTRACT_LIMITS.maxConsecutiveErrors
}

export function clearCardErrors(state: CardAuditState): void {
  state.consecutiveErrors = 0
}

/** 心跳：没收到 pong 就累加，达到上限返回 true（宿主应重载 iframe）。 */
export function recordMissedPong(state: CardAuditState): boolean {
  state.missedPongs += 1
  return state.missedPongs >= HTMLCARD_CONTRACT_LIMITS.maxMissedPongs
}

export function recordPong(state: CardAuditState): void {
  state.missedPongs = 0
  clearCardErrors(state)
}

/** 重载预算：返回 false 表示重载次数已用尽，宿主必须降级为摘要占位。 */
export function allowCardReload(state: CardAuditState): boolean {
  if (state.reloads >= HTMLCARD_CONTRACT_LIMITS.maxReloads) return false
  state.reloads += 1
  state.missedPongs = 0
  return true
}
