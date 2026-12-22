/**
 * pi-coding-agent 会话真源（主进程，阶段 1）。
 *
 * 用户 2026-12-02 拍板：会话真源从 <workDir>/.topomind/ai/sessions.json
 * 迁到 pi 的 JSONL 树。本文件是**唯一适配层**：
 *  - 磁盘格式完全交给 pi 的 SessionManager（create / open / list / appendSessionInfo /
 *    appendMessage），不手写第二套 JSONL schema；
 *  - 对外仍返回与旧 ai-session-store.js（2B 已删除）同构的 AiSessionRecord / AiSessionSummary，
 *    因此 agentSessionListStore / AgentSessionTabs / SessionHistory / AgentQuestionRail
 *    零改动 —— 只把 backend 换成 pi-backend 的门面即可；
 *  - 消息 id 由 entry.timestamp 生成 `${role}-<base36 时间>-<短哈希>`，让
 *    AgentQuestionRail.timeFromMessageId() 的 base36 解析继续生效，无需给 JSONL 加字段。
 *
 * 与旧 store 的语义差异（刻意为之）：
 *  - pi JSONL 是 append-only，不提供整篇覆盖命令：assistant 正文 / toolResult
 *    一律由 AgentSession 自己 append，渲染层快照不会污染真源；
 *  - 对外只保留两个正式写入命令：
 *    · createSession：登记空会话元数据（只写 sessions-index.json，不创建 JSONL）；
 *    · appendUserMessage：无 Key 降级等 pi 未接管路径把用户提问按消息 id 追加进
 *      JSONL，否则「第一条问题之后的所有追问」在切会话 / 重开软件后凭空消失；
 *  - toolResult / model_change / compaction / usage 等条目保留在 JSONL 里供 pi
 *    还原上下文与分支，但投影给 UI 时只取 user / assistant 文本；
 *  - 会话正文不进日志（C10 / C15），IPC 调用本身由 preload 单点审计覆盖。
 *
 * 目录：<workDir>/.topomind/ai/pi-sessions 下的 JSONL，按工作目录隔离。
 * sessions.json 保留不删：阶段 1 首次进入时一次性导入，此后只作历史归档（2B 已无回退引擎）。
 */
import nodeFs from 'node:fs'
import nodePath from 'node:path'

const SESSION_SCHEMA = 'topomind.ai-session-file'
const SESSION_VERSION = 1
const SESSION_DIR_NAME = 'pi-sessions'
const LEGACY_FILE = 'sessions.json'
const INDEX_FILE = 'sessions-index.json'
const MIGRATED_MARK = '.migrated'

const LIMITS = Object.freeze({
  maxSessions: 60,
  maxMessages: 100,
  messageContentMax: 12000,
  titleMax: 60,
  idMax: 100,
})

const ID_PATTERN = /^[A-Za-z0-9._-]{1,100}$/
const ENTRY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/
const ROLES = new Set(['user', 'assistant'])
const REASONING_MODES = new Set(['off', 'on', 'auto'])

/** 会话树只读快照的载荷上限：窗口打开 / settled 刷新时才拉一次，正文一律不进日志。 */
const TREE_LIMITS = Object.freeze({
  maxNodes: 1200,
  previewMax: 160,
  rawLinesMax: 500,
  rawLineMax: 2000,
  rawBytesMax: 240000,
  entryCharsMax: 120000,
  stringFieldMax: 4000,
})

function clipText(value, max) {
  const text = typeof value === 'string' ? value : ''
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function safeNumber(value) {
  const num = Number(value)
  return Number.isFinite(num) ? num : undefined
}

/**
 * 把任意 SessionEntry 压成「一行可读摘要 + 少量结构化元数据」。
 * 长正文（尤其 toolResult）绝不整篇过 IPC：只给字符数 / 行数与一小段预览。
 */
function describeEntry(entry) {
  const result = { type: typeof entry?.type === 'string' ? entry.type : 'unknown', preview: '', chars: 0 }
  if (!entry || typeof entry !== 'object') return result
  try { result.chars = JSON.stringify(entry).length } catch { result.chars = 0 }
  const oneLine = (value) => clipText(String(value ?? '').replace(/\s+/g, ' ').trim(), TREE_LIMITS.previewMax)

  switch (entry.type) {
    case 'message': {
      const message = entry.message ?? {}
      if (typeof message.role === 'string') result.role = message.role
      const text = messageText(message.content)
      if (message.role === 'toolResult') {
        const lines = text ? text.split('\n').length : 0
        result.preview = `工具结果 · ${text.length} 字符 / ${lines} 行${text ? ` · ${oneLine(text).slice(0, 80)}` : ''}`
      } else {
        result.preview = oneLine(text) || oneLine(JSON.stringify(message.content ?? ''))
      }
      const usage = message.usage
      if (usage && typeof usage === 'object') {
        const tokens = safeNumber(usage.totalTokens)
        const cost = safeNumber(usage.cost?.total)
        if (tokens !== undefined) result.tokens = tokens
        if (cost !== undefined) result.cost = cost
      }
      if (typeof message.stopReason === 'string') result.stopReason = message.stopReason
      if (typeof message.model === 'string') result.model = clipText(message.model, 60)
      if (Array.isArray(message.content)) {
        const calls = message.content
          .filter((part) => part && (part.type === 'toolCall' || part.type === 'tool_use'))
          .map((part) => clipText(part.name ?? part.toolName ?? '', 60))
          .filter(Boolean)
        if (calls.length > 0) result.toolCalls = calls
      }
      break
    }
    case 'compaction':
      result.preview = `上下文压缩 · ${oneLine(entry.summary)}`
      result.firstKeptEntryId = clipText(entry.firstKeptEntryId, 200)
      break
    case 'branch_summary':
      result.preview = `分支摘要 · ${oneLine(entry.summary)}`
      break
    case 'model_change':
      result.preview = `模型切换 · ${oneLine(`${entry.provider ?? ''}/${entry.modelId ?? ''}`)}`
      break
    case 'thinking_level_change':
      result.preview = `思考级别 · ${oneLine(entry.thinkingLevel)}`
      break
    case 'usage':
      result.preview = `用量 · ${oneLine(entry.kind)} · ${oneLine(entry.provider)}/${oneLine(entry.model)}`
      result.tokens = safeNumber(entry.usage?.totalTokens)
      result.cost = safeNumber(entry.usage?.cost?.total)
      break
    case 'session_info':
      result.preview = `会话信息 · ${oneLine(entry.name) || '(无标题)'}`
      break
    case 'label':
      result.preview = `标记 · ${oneLine(entry.label) || '(已清除)'} → ${oneLine(entry.targetId)}`
      break
    case 'context_edit':
      result.preview = `上下文编辑 · ${oneLine(entry.targetId)}${entry.replacement ? '' : ' (忽略)'}`
      break
    case 'custom':
      result.preview = `自定义 · ${oneLine(entry.customType)}`
      break
    case 'custom_message':
      result.preview = `自定义消息 · ${oneLine(entry.customType)}`
      break
    default:
      result.preview = oneLine(JSON.stringify(entry))
      break
  }
  return result
}

/** 递归裁剪长字符串，保证传给 renderer 的原始 JSON 始终是合法、可展开的结构。 */
function clipJsonValue(value, maxLen, depth = 0) {
  if (typeof value === 'string') {
    return value.length > maxLen ? `[已截断 ${value.length} 字符] ${value.slice(0, 200)}` : value
  }
  if (depth > 12) return '[已截断：层级过深]'
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => clipJsonValue(item, maxLen, depth + 1))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = clipJsonValue(item, maxLen, depth + 1)
    return out
  }
  return value
}

function compact(obj) {
  const out = {}
  for (const [key, value] of Object.entries(obj)) {
    // 保留 null：根节点的 parentId 必须是 null，删掉会让树形语义退化成「字段缺失」。
    if (value !== undefined) out[key] = value
  }
  return out
}

/** 磁盘 JSONL 原文（逐行、逐行截断、总量封顶），只给「原始 JSONL」只读视图用。 */
function readRawLines(filePath) {
  if (!filePath) return { lines: [], truncated: false }
  let all
  try {
    all = nodeFs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter((line) => line.trim())
  } catch {
    return { lines: [], truncated: false }
  }
  const lines = []
  let bytes = 0
  for (const line of all.slice(0, TREE_LIMITS.rawLinesMax)) {
    const clipped = clipText(line, TREE_LIMITS.rawLineMax)
    bytes += clipped.length
    if (bytes > TREE_LIMITS.rawBytesMax) break
    lines.push(clipped)
  }
  return { lines, truncated: all.length > lines.length }
}

function projectTreeNode(node, ctx, depth) {
  if (!node || ctx.count >= TREE_LIMITS.maxNodes) {
    ctx.truncated = true
    return null
  }
  ctx.count += 1
  ctx.maxDepth = Math.max(ctx.maxDepth, depth)
  const entry = node.entry ?? {}
  const id = typeof entry.id === 'string' ? entry.id : ''
  const children = Array.isArray(node.children) ? node.children : []
  if (children.length > 1) ctx.branchPoints += 1
  const projected = compact({
    ...describeEntry(entry),
    id,
    parentId: typeof entry.parentId === 'string' ? entry.parentId : null,
    timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : '',
    depth,
    label: typeof node.label === 'string' ? node.label : undefined,
    childCount: children.length,
    inPath: ctx.branchIds.has(id),
    isLeaf: id === ctx.leafId,
    // getEntries() 就是 append-only 的写盘顺序；lane 视图按它排行序，比 timestamp
    // 可靠（branch() 追加可能同一毫秒，旧档也可能缺时间字段）。缺 id 的条目兜底 -1。
    order: ctx.orderById.get(id) ?? -1,
  })
  projected.children = children
    .map((child) => projectTreeNode(child, ctx, depth + 1))
    .filter(Boolean)
  return projected
}

function shortText(value, max, fallback = '') {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, max) : fallback
}

function boundedTimestamp(value, fallback) {
  const num = value instanceof Date ? value.getTime() : Date.parse(value)
  if (!Number.isFinite(num) || num <= 0) return fallback
  return Math.round(num)
}

/** 与现有 store 的 deriveTitle 一致：取首条 user 文本，折叠空白、截断。 */
function deriveTitle(messages) {
  const first = messages.find((item) => item.role === 'user' && item.content.trim())
  if (!first) return '新会话'
  const text = first.content.replace(/\s+/g, ' ').trim()
  return text.length > 24 ? `${text.slice(0, 24)}…` : text
}

/** pi AssistantMessage.content 可能是 string 或 TextContent[]；只取纯文本。 */
function messageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
}

/** FNV-1a 短哈希：同一个 entry.id 永远得到同一个 id 后缀，重开不会跳变。 */
function shortHash(value) {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36).slice(0, 6)
}

function toSummary(info, title) {
  const now = Date.now()
  return {
    id: info.id,
    title: shortText(title, LIMITS.titleMax, '新会话'),
    createdAt: boundedTimestamp(info.created, now),
    updatedAt: boundedTimestamp(info.modified, now),
    messageCount: Number.isFinite(info.messageCount) ? info.messageCount : 0,
  }
}

/** 把 pi 的 JSONL entries 投影成 Ui 侧 AiSessionMessage[]。 */
function projectMessages(manager) {
  const header = manager.getHeader()
  const headerTs = boundedTimestamp(header?.timestamp, Date.now())
  const entries = manager.getEntries()
  const messages = []
  for (const entry of entries) {
    if (entry.type !== 'message') continue
    const message = entry.message
    if (!message || !ROLES.has(message.role)) continue
    const ts = boundedTimestamp(entry.timestamp, headerTs)
    // 迁移进来的历史消息保留原 id（其中编码了原始时间）；pi 自己写的消息用
    // timestamp 生成同形 id，保证 AgentQuestionRail 的刻度时间始终可解析。
    const legacyId = shortText(message.topomindId, LIMITS.idMax)
    const id = legacyId || `${message.role}-${ts.toString(36)}-${shortHash(String(entry.id))}`
    const item = {
      id,
      role: message.role,
      content: messageText(message.content).slice(0, LIMITS.messageContentMax),
    }
    const agentId = shortText(message.agentId, 120)
    if (agentId) item.agentId = agentId
    if (REASONING_MODES.has(message.reasoningMode)) item.reasoningMode = message.reasoningMode
    messages.push(item)
  }
  return messages.slice(-LIMITS.maxMessages)
}

function toRecord(manager, info) {
  const messages = projectMessages(manager)
  const header = manager.getHeader()
  const now = Date.now()
  const createdAt = boundedTimestamp(header?.timestamp, now)
  const entries = manager.getEntries()
  const last = entries.length > 0 ? entries[entries.length - 1] : null
  const updatedAt = last ? Math.max(createdAt, boundedTimestamp(last.timestamp, createdAt)) : createdAt
  const name = manager.getSessionName()
  return {
    schema: SESSION_SCHEMA,
    version: SESSION_VERSION,
    id: info.id,
    title: shortText(name, LIMITS.titleMax) || deriveTitle(messages),
    createdAt,
    updatedAt,
    messages,
  }
}

/** 迁移时构造 pi 可还原上下文的最小合法消息；未知字段会被 pi 忽略，但投影会读回来。 */
function legacyMessage(raw) {
  const timestamp = Date.now()
  const content = typeof raw.content === 'string' ? raw.content : ''
  const extra = {}
  if (typeof raw.agentId === 'string') extra.agentId = raw.agentId
  if (REASONING_MODES.has(raw.reasoningMode)) extra.reasoningMode = raw.reasoningMode
  if (typeof raw.id === 'string') extra.topomindId = raw.id.slice(0, LIMITS.idMax)
  if (raw.role === 'user') {
    return { role: 'user', content, timestamp, ...extra }
  }
  return {
    role: 'assistant',
    content: [{ type: 'text', text: content }],
    api: 'openai-completions',
    provider: 'topomind-legacy',
    model: 'sessions.json',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp,
    ...extra,
  }
}

/**
 * @param {{ getWorkDir: () => string, loadSdk: () => Promise<any> }} deps
 *   loadSdk 由 pi-agent-host 提供，保证开关关闭时连模块都不解析。
 */
export function createPiSessionStore({ getWorkDir, loadSdk }) {
  const cwd = () => getWorkDir()
  const dir = () => nodePath.join(getWorkDir(), '.topomind', 'ai', SESSION_DIR_NAME)
  const legacyPath = () => nodePath.join(getWorkDir(), '.topomind', 'ai', LEGACY_FILE)
  const markPath = () => nodePath.join(dir(), MIGRATED_MARK)
  const indexPath = () => nodePath.join(dir(), INDEX_FILE)

  /**
   * pi 只在会话含 user/assistant 消息时才创建 JSONL 文件（_hasConversation()），
   * 只写标题的空会话不会落盘。索引文件只存 id / 标题 / 时间这类**元数据**，
   * 不含任何正文（C10 / C15），用来表示「已新建但还没对话」的会话。
   */
  function readIndex(targetDir = dir()) {
    try {
      const target = nodePath.join(targetDir, INDEX_FILE)
      if (!nodeFs.existsSync(target)) return []
      const parsed = JSON.parse(nodeFs.readFileSync(target, 'utf8'))
      return Array.isArray(parsed?.sessions) ? parsed.sessions : []
    } catch {
      return []
    }
  }

  function writeIndex(rows) {
    nodeFs.mkdirSync(dir(), { recursive: true })
    const target = indexPath()
    const temp = `${target}.${process.pid}.tmp`
    nodeFs.writeFileSync(temp, `${JSON.stringify({ version: 1, sessions: rows }, null, 2)}\n`, 'utf8')
    nodeFs.renameSync(temp, target)
    const cache = cacheFor(dir())
    cache.indexRows = Array.isArray(rows) ? rows : []
    cache.dirty = true
    if (cache.initialized) refreshDirMtime(cache)
  }

  /**
   * 列表摘要内存缓存（按工作目录隔离）。
   *
   * 旧实现每次 list() 都走 SDK SessionManager.list()，逐个读完工作目录下全部
   * JSONL 才能得到标题 / 时间 / 消息数；这里只在首次冷启动或目录 mtime 变化
   * （外部新增/删除会话夹）时回源一次，之后 list()/get()/findInfo() 都读缓存。
   * createSession / appendUserMessage / remove / migrateFromLegacy 以及交给
   * AgentSession 的 manager 写盘成功时同步更新缓存（info + 索引行）。
   */
  const caches = new Map()
  const trackedManagers = new WeakSet()
  const NO_MESSAGE_TITLE = deriveTitle([{ role: 'user', content: '(no messages)' }])

  function dirMtime(targetDir) {
    try { return nodeFs.statSync(targetDir).mtimeMs } catch { return 0 }
  }

  function cacheFor(targetDir) {
    let cache = caches.get(targetDir)
    if (!cache) {
      cache = {
        dir: targetDir,
        initialized: false,
        syncing: null,
        infos: new Map(),
        indexRows: [],
        mutations: new Map(),
        seq: 0,
        mtimeEpoch: 0,
        dirMtime: 0,
        dirty: true,
        derived: null,
      }
      caches.set(targetDir, cache)
    }
    return cache
  }

  function refreshDirMtime(cache) {
    cache.mtimeEpoch += 1
    cache.dirMtime = dirMtime(cache.dir)
  }

  function recordInfo(cache, id, info) {
    cache.seq += 1
    cache.mutations.set(id, { seq: cache.seq, info: info ?? null })
    if (info) cache.infos.set(id, info)
    else cache.infos.delete(id)
    cache.dirty = true
  }

  /** 与 SDK buildSessionInfo 的 extractTextContent 同口径：string 或 text block 拼接。 */
  function extractMessageText(message) {
    const content = message?.content
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content
      .filter((block) => block && block.type === 'text')
      .map((block) => (typeof block.text === 'string' ? block.text : ''))
      .join(' ')
  }

  /** 与 SDK getMessageActivityTime 同口径：仅 user/assistant 消息推进 updatedAt。 */
  function messageActivityTime(entry) {
    const message = entry?.message
    if (!message || typeof message !== 'object') return undefined
    if (typeof message.role !== 'string' || !('content' in message)) return undefined
    if (message.role !== 'user' && message.role !== 'assistant') return undefined
    if (typeof message.timestamp === 'number') return message.timestamp
    const parsed = Date.parse(entry.timestamp)
    return Number.isNaN(parsed) ? undefined : parsed
  }

  /** 由 manager 当前内存条目全量推导摘要（首次落盘 / 分支重写后调用）。 */
  function buildInfoFromManager(manager) {
    const entries = Array.isArray(manager?.fileEntries) ? manager.fileEntries : []
    const header = entries.length > 0 && entries[0]?.type === 'session' ? entries[0] : null
    if (!header || typeof header.id !== 'string' || !ID_PATTERN.test(header.id)) return null
    let name
    let messageCount = 0
    let hasFirstUserText = false
    let firstTitle = NO_MESSAGE_TITLE
    let activityTime
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]
      if (!entry || typeof entry !== 'object') continue
      if (entry.type === 'session') continue
      if (entry.type === 'session_info') {
        name = typeof entry.name === 'string' ? (entry.name.trim() || undefined) : undefined
        continue
      }
      if (entry.type !== 'message') continue
      messageCount += 1
      const message = entry.message
      if (!message || typeof message !== 'object' || typeof message.role !== 'string' || !('content' in message)) continue
      if (message.role !== 'user' && message.role !== 'assistant') continue
      const activity = messageActivityTime(entry)
      if (typeof activity === 'number') activityTime = Math.max(activityTime ?? 0, activity)
      if (!hasFirstUserText && message.role === 'user') {
        const text = extractMessageText(message)
        if (text) {
          firstTitle = deriveTitle([{ role: 'user', content: text }])
          hasFirstUserText = true
        }
      }
    }
    const headerTime = typeof header.timestamp === 'string' ? new Date(header.timestamp).getTime() : NaN
    const created = new Date(typeof header.timestamp === 'string' ? header.timestamp : NaN)
    let modified
    if (typeof activityTime === 'number' && activityTime > 0) modified = new Date(activityTime)
    else if (!Number.isNaN(headerTime)) modified = new Date(headerTime)
    else {
      try { modified = nodeFs.statSync(manager.sessionFile).mtime } catch { modified = new Date() }
    }
    return {
      id: header.id,
      path: typeof manager.sessionFile === 'string' ? manager.sessionFile : '',
      cwd: typeof manager.cwd === 'string' ? manager.cwd : '',
      name,
      created,
      modified,
      messageCount,
      activityTime,
      hasFirstUserText,
      firstTitle,
      title: name || firstTitle,
    }
  }

  function replaceInfoFromManager(cache, manager) {
    const info = buildInfoFromManager(manager)
    if (info) recordInfo(cache, info.id, info)
  }

  /** 增量吸收一条刚持久化的 entry（与 SDK buildSessionInfo 的字段口径逐项一致）。 */
  function applyEntryToInfo(cache, manager, entry) {
    const id = shortText(manager?.sessionId, LIMITS.idMax)
    if (!ID_PATTERN.test(id)) return
    const info = cache.infos.get(id)
    if (!info) {
      replaceInfoFromManager(cache, manager)
      return
    }
    let changed = false
    if (entry?.type === 'session_info') {
      const nextName = typeof entry.name === 'string' ? (entry.name.trim() || undefined) : undefined
      if (nextName !== info.name) {
        info.name = nextName
        changed = true
      }
    } else if (entry?.type === 'message') {
      info.messageCount += 1
      changed = true
      const message = entry.message
      if (message && typeof message === 'object' && typeof message.role === 'string' && 'content' in message) {
        if (message.role === 'user' || message.role === 'assistant') {
          const activity = messageActivityTime(entry)
          if (typeof activity === 'number') {
            const next = Math.max(info.activityTime ?? 0, activity)
            info.activityTime = next
            if (next > 0) info.modified = new Date(next)
          }
          if (!info.hasFirstUserText && message.role === 'user') {
            const text = extractMessageText(message)
            if (text) {
              info.firstTitle = deriveTitle([{ role: 'user', content: text }])
              info.hasFirstUserText = true
            }
          }
        }
      }
    }
    if (!changed) return
    info.title = info.name || info.firstTitle
    recordInfo(cache, id, info)
  }

  /** 把 SDK list 返回的临时 info 压缩成缓存记录（丢弃 allMessagesText，避免常驻正文）。 */
  function normalizeSdkInfo(item) {
    const firstMessage = typeof item.firstMessage === 'string' && item.firstMessage
      ? item.firstMessage
      : '(no messages)'
    const name = typeof item.name === 'string' ? (item.name.trim() || undefined) : undefined
    const created = item.created instanceof Date ? item.created : new Date(item.created ?? NaN)
    const modified = item.modified instanceof Date ? item.modified : new Date(item.modified ?? NaN)
    const messageCount = Number.isFinite(item.messageCount) ? item.messageCount : 0
    const firstTitle = deriveTitle([{ role: 'user', content: firstMessage }])
    const modifiedMs = modified.getTime()
    return {
      id: item.id,
      path: typeof item.path === 'string' ? item.path : '',
      cwd: typeof item.cwd === 'string' ? item.cwd : '',
      name,
      created,
      modified,
      messageCount,
      activityTime: messageCount > 0 && Number.isFinite(modifiedMs) ? modifiedMs : undefined,
      hasFirstUserText: firstMessage !== '(no messages)',
      firstTitle,
      title: name || firstTitle,
    }
  }

  /** 包装交给 AgentSession 的 manager：pi 自己 append 后同步缓存。 */
  function attachManagerTracking(manager, cache) {
    if (!manager || typeof manager !== 'object' || trackedManagers.has(manager)) return manager
    trackedManagers.add(manager)
    if (typeof manager._appendEntry === 'function') {
      const originalAppend = manager._appendEntry
      manager._appendEntry = function appendEntryTracked(entry) {
        const wasFlushed = Boolean(this.flushed)
        const result = originalAppend.call(this, entry)
        if (this.persist && this.sessionFile && this.flushed) {
          if (!wasFlushed) {
            replaceInfoFromManager(cache, this)
            refreshDirMtime(cache)
          } else {
            applyEntryToInfo(cache, this, entry)
          }
        }
        return result
      }
    }
    if (typeof manager._rewriteFile === 'function') {
      const originalRewrite = manager._rewriteFile
      manager._rewriteFile = function rewriteFileTracked() {
        const existed = Boolean(this.sessionFile && nodeFs.existsSync(this.sessionFile))
        const result = originalRewrite.call(this)
        if (this.persist && this.sessionFile && nodeFs.existsSync(this.sessionFile)) {
          replaceInfoFromManager(cache, this)
          if (!existed) refreshDirMtime(cache)
        }
        return result
      }
    }
    return manager
  }

  /** 惰性物化 top60 SDK info（保持旧 infos() 的排序与截断口径）。 */
  function ensureDerived(cache) {
    if (!cache.dirty && cache.derived) return cache.derived
    const all = []
    for (const info of cache.infos.values()) {
      if (info && typeof info.id === 'string' && ID_PATTERN.test(info.id)) all.push(info)
    }
    all.sort((a, b) => {
      const av = a.modified instanceof Date ? a.modified.getTime() : Number(a.modified)
      const bv = b.modified instanceof Date ? b.modified.getTime() : Number(b.modified)
      return (Number.isFinite(bv) ? bv : 0) - (Number.isFinite(av) ? av : 0)
    })
    const topInfos = all.slice(0, LIMITS.maxSessions)
    cache.derived = { topInfos }
    cache.dirty = false
    return cache.derived
  }

  /** 与旧 list() 完全同口径的合并 / 排序：JSONL info 优先，索引行补空会话。 */
  function listSessions(cache) {
    const { topInfos } = ensureDerived(cache)
    const merged = new Map()
    for (const info of topInfos) merged.set(info.id, toSummary(info, info.title))
    for (const row of cache.indexRows) {
      if (!row || typeof row !== 'object' || merged.has(row.id)) continue
      merged.set(row.id, {
        id: row.id,
        title: shortText(row.title, LIMITS.titleMax, '新会话'),
        createdAt: boundedTimestamp(row.createdAt, Date.now()),
        updatedAt: boundedTimestamp(row.updatedAt, Date.now()),
        messageCount: 0,
      })
    }
    return [...merged.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, LIMITS.maxSessions)
  }

  function infoForId(cache, id) {
    const { topInfos } = ensureDerived(cache)
    for (const info of topInfos) {
      if (info.id === id) return info
    }
    return null
  }

  async function SessionManager(targetDir = dir()) {
    const sdk = await loadSdk()
    nodeFs.mkdirSync(targetDir, { recursive: true })
    return sdk.SessionManager
  }

  /** 单飞回源：SDK list 只跑一次，同步期间发生的本地写入按序号回放覆盖。 */
  function syncCache(cache) {
    if (cache.syncing) return cache.syncing
    const promise = (async () => {
      const targetDir = cache.dir
      const workCwd = cwd()
      const epochBefore = cache.mtimeEpoch
      const beforeMtime = dirMtime(targetDir)
      const baseSeq = cache.seq
      const SM = await SessionManager(targetDir)
      const list = await SM.list(workCwd, targetDir)
      const nextInfos = new Map()
      for (const item of Array.isArray(list) ? list : []) {
        if (!item || typeof item.id !== 'string' || !ID_PATTERN.test(item.id)) continue
        nextInfos.set(item.id, normalizeSdkInfo(item))
      }
      for (const [id, mutation] of cache.mutations) {
        if (mutation.seq <= baseSeq) continue
        if (mutation.info) nextInfos.set(id, mutation.info)
        else nextInfos.delete(id)
      }
      cache.infos = nextInfos
      cache.mutations.clear()
      cache.indexRows = readIndex(targetDir)
      cache.initialized = true
      cache.dirty = true
      if (cache.mtimeEpoch === epochBefore) {
        cache.dirMtime = beforeMtime === 0 ? dirMtime(targetDir) : beforeMtime
      }
    })()
    cache.syncing = promise
    promise.then(
      () => { if (cache.syncing === promise) cache.syncing = null },
      () => { if (cache.syncing === promise) cache.syncing = null },
    )
    return promise
  }

  async function freshCache() {
    const targetDir = dir()
    const cache = cacheFor(targetDir)
    if (!cache.initialized) {
      await syncCache(cache)
      return cache
    }
    if (dirMtime(targetDir) !== cache.dirMtime) await syncCache(cache)
    return cache
  }

  async function findInfo(id) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) return null
    const cache = await freshCache()
    return infoForId(cache, id)
  }

  async function open(info) {
    const SM = await SessionManager()
    return SM.open(info.path, dir(), cwd())
  }

  /** 首次进入工作目录：把 sessions.json 的历史会话一次性导入 pi JSONL。原文件不删。 */
  async function migrateFromLegacy() {
    if (nodeFs.existsSync(markPath())) return { ok: true, imported: 0, skipped: true }
    let parsed
    try {
      if (!nodeFs.existsSync(legacyPath())) {
        nodeFs.writeFileSync(markPath(), `${new Date().toISOString()} empty\n`, 'utf8')
        return { ok: true, imported: 0, skipped: true }
      }
      parsed = JSON.parse(nodeFs.readFileSync(legacyPath(), 'utf8'))
    } catch {
      parsed = null
    }
    const cache = await freshCache()
    const records = Array.isArray(parsed?.sessions) ? parsed.sessions : []
    const SM = await SessionManager(cache.dir)
    const existing = new Set(ensureDerived(cache).topInfos.map((info) => info.id))
    const index = readIndex(cache.dir)
    let imported = 0
    for (const raw of records.slice(0, LIMITS.maxSessions)) {
      const id = shortText(raw?.id, LIMITS.idMax)
      if (!ID_PATTERN.test(id)) continue
      const title = shortText(raw?.title, LIMITS.titleMax, deriveTitle(raw?.messages ?? []))
      // 元数据先进索引：即使历史会话没有任何消息，也不会在迁移后凭空消失。
      if (!index.some((row) => row?.id === id)) {
        index.unshift({
          id,
          title,
          createdAt: boundedTimestamp(raw?.createdAt, Date.now()),
          updatedAt: boundedTimestamp(raw?.updatedAt, Date.now()),
        })
      }
      if (existing.has(id)) continue
      const messages = (Array.isArray(raw?.messages) ? raw.messages : [])
        .filter((message) => message && ROLES.has(message.role))
        .slice(-LIMITS.maxMessages)
      if (messages.length === 0) continue
      const manager = SM.create(cwd(), cache.dir, { id })
      manager.appendSessionInfo(title)
      for (const message of messages) manager.appendMessage(legacyMessage(message))
      replaceInfoFromManager(cache, manager)
      imported += 1
    }
    writeIndex(index)
    nodeFs.writeFileSync(markPath(), `${new Date().toISOString()} imported=${imported}\n`, 'utf8')
    refreshDirMtime(cache)
    return { ok: true, imported }
  }

  /** 列表只回摘要：不把全部历史正文常驻渲染层内存。JSONL 优先，索引补空会话。 */
  async function list() {
    await migrateFromLegacy()
    const cache = await freshCache()
    return {
      schema: SESSION_SCHEMA,
      version: SESSION_VERSION,
      sessions: listSessions(cache),
    }
  }

  async function get(id) {
    const info = await findInfo(id)
    if (info) return toRecord(await open(info), info)
    const row = readIndex().find((item) => item?.id === id)
    if (!row) return null
    return {
      schema: SESSION_SCHEMA,
      version: SESSION_VERSION,
      id: row.id,
      title: shortText(row.title, LIMITS.titleMax, '新会话'),
      createdAt: boundedTimestamp(row.createdAt, Date.now()),
      updatedAt: boundedTimestamp(row.updatedAt, Date.now()),
      messages: [],
    }
  }

  /**
   * 空会话元数据登记：只写 sessions-index.json 的 id / 标题 / 时间，不创建 JSONL。
   * 供渲染层首次进入 / 新建会话 / 删空后补位调用；pi 只在会话首次有消息时才落盘。
   */
  async function createSession(payload) {
    const input = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
    const id = shortText(input.id, LIMITS.idMax)
    if (!ID_PATTERN.test(id)) throw new Error('会话标识不合法')
    const cache = await freshCache()
    const title = shortText(input.title, LIMITS.titleMax, '新会话')
    const now = Date.now()
    const index = readIndex()
    const previous = index.find((row) => row?.id === id)
    const createdAt = typeof previous?.createdAt === 'number' && Number.isFinite(previous.createdAt) && previous.createdAt > 0
      ? Math.round(previous.createdAt)
      : now
    const row = { id, title, createdAt, updatedAt: now }
    writeIndex([row, ...index.filter((item) => item?.id !== id)])
    const info = infoForId(cache, id)
    return { ...row, messageCount: info?.messageCount ?? 0 }
  }

  /**
   * 正式会话写入命令：pi 未接管的失败路径（无 Key / 无会话 / 启动失败 / 异常）把
   * 用户刚发出的提问追加进 JSONL 真源。assistant 正文只由 AgentSession append，
   * 这里只写 user，且按消息 id（topomindId）幂等去重 —— 重复调用不会写重，
   * 用户连续追问同一句话（不同消息 id）也不会被误去重。
   */
  async function appendUserMessage(payload) {
    const input = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
    const sessionId = shortText(input.sessionId, LIMITS.idMax)
    if (!ID_PATTERN.test(sessionId)) throw new Error('会话标识不合法')
    await freshCache()
    const raw = input.message && typeof input.message === 'object' && !Array.isArray(input.message)
      ? input.message
      : {}
    const content = typeof raw.content === 'string' ? raw.content.slice(0, LIMITS.messageContentMax) : ''
    const messageId = shortText(raw.id, LIMITS.idMax)
    const index = readIndex()
    const previous = index.find((row) => row?.id === sessionId)
    const now = Date.now()
    const createdAt = typeof previous?.createdAt === 'number' && Number.isFinite(previous.createdAt) && previous.createdAt > 0
      ? Math.round(previous.createdAt)
      : now
    const previousTitle = shortText(previous?.title, LIMITS.titleMax, '新会话')
    if (!content.trim()) {
      // 只发图不打字等空正文：不写 JSONL，仅保证索引里存在该会话。
      const kept = { id: sessionId, title: previousTitle, createdAt, updatedAt: now }
      writeIndex([kept, ...index.filter((row) => row?.id !== sessionId)])
      return { ...kept, messageCount: 0 }
    }
    const manager = await getSessionManager(sessionId)
    const projected = projectMessages(manager)
    const duplicate = messageId
      ? projected.some((item) => item.role === 'user' && item.id === messageId)
      : projected.length > 0
        && projected[projected.length - 1].role === 'user'
        && projected[projected.length - 1].content.trim() === content.trim()
    if (!duplicate) {
      manager.appendMessage(legacyMessage({
        role: 'user',
        content,
        ...(messageId ? { id: messageId } : {}),
        ...(typeof raw.agentId === 'string' ? { agentId: raw.agentId } : {}),
        ...(REASONING_MODES.has(raw.reasoningMode) ? { reasoningMode: raw.reasoningMode } : {}),
      }))
    }
    const projectedAfter = duplicate ? projected : [...projected, { role: 'user', content }]
    const title = previousTitle === '新会话' ? deriveTitle(projectedAfter) : previousTitle
    const kept = { id: sessionId, title, createdAt, updatedAt: now }
    writeIndex([kept, ...index.filter((row) => row?.id !== sessionId)])
    return { ...kept, messageCount: projectedAfter.length }
  }

  /**
   * 给 AgentSession 用：已有 JSONL 则 open，只有索引（空会话）则 create。
   * 必须返回**同一个 manager 实例**交给 createAgentSession —— pi 在第一次
   * prompt() 写 user message 时才真正落盘（_hasConversation），此时 header 里
   * 的 id 才是我们在 index 里分配的 id；用 open(不存在的路径) 会重置成随机 id。
   */
  async function getSessionManager(id) {
    const valid = shortText(id, LIMITS.idMax)
    if (!ID_PATTERN.test(valid)) throw new Error('会话标识不合法')
    const cache = await freshCache()
    const SM = await SessionManager(cache.dir)
    const info = infoForId(cache, valid)
    if (info) return attachManagerTracking(SM.open(info.path, cache.dir, cwd()), cache)
    const row = readIndex().find((item) => item?.id === valid)
    const manager = SM.create(cwd(), cache.dir, { id: valid })
    attachManagerTracking(manager, cache)
    const title = shortText(row?.title, LIMITS.titleMax, '新会话')
    if (title !== '新会话') manager.appendSessionInfo(title)
    return manager
  }

  async function remove(id) {
    const cache = await freshCache()
    const info = typeof id === 'string' && ID_PATTERN.test(id) ? infoForId(cache, id) : null
    if (info) {
      nodeFs.unlinkSync(info.path)
      recordInfo(cache, id, null)
      refreshDirMtime(cache)
    }
    const index = readIndex()
    const kept = index.filter((row) => row?.id !== id)
    if (kept.length !== index.length) writeIndex(kept)
    return { ok: true, removed: Boolean(info) || kept.length !== index.length }
  }

  /**
   * 会话树可视化（只读）快照。
   *
   * 数据源刻意走 SessionManager.getTree() / getBranch() / getLeafId()：JSONL 里可能
   * 有旧版本 schema、迁移条目与 inMemory 会话，只有 SDK 的防御性副本才能给出正确的
   * parentId 树；renderer 绝不自己解析 JSONL。载荷只回摘要，单条完整原文走 entryDetail()，
   * 磁盘原文逐行截断后回 rawLines，会话正文一律不进日志。
   */
  async function treeSnapshot(id) {
    const valid = shortText(id, LIMITS.idMax)
    const blank = {
      ok: false,
      reason: 'invalid_id',
      header: null,
      nodes: [],
      leafId: null,
      branchIds: [],
      rawLines: [],
      rawTruncated: false,
      filePath: null,
      stats: {
        totalEntries: 0, nodeCount: 0, byType: {}, branchPoints: 0, maxDepth: 0,
        truncated: false, messageCount: 0, totalTokens: 0, totalCost: 0,
      },
    }
    if (!ID_PATTERN.test(valid)) return blank
    try {
      const info = await findInfo(valid)
      // 只有索引、还没写 JSONL 的空会话：不 create() 新 manager，避免误建文件。
      if (!info) return { ...blank, ok: true, reason: 'no_file' }
      const manager = await open(info)
      const header = manager.getHeader()
      const leafId = manager.getLeafId() ?? null
      let branchIds = []
      try {
        branchIds = manager.getBranch().map((entry) => entry?.id).filter((item) => typeof item === 'string')
      } catch {
        branchIds = []
      }
      const entries = manager.getEntries()
      const ctx = {
        count: 0, maxDepth: 0, branchPoints: 0, truncated: false,
        branchIds: new Set(branchIds), leafId,
        orderById: new Map(entries.map((entry, index) => [entry?.id, index])),
      }
      const roots = typeof manager.getTree === 'function' ? manager.getTree() : []
      const nodes = roots.map((node) => projectTreeNode(node, ctx, 0)).filter(Boolean)

      const byType = {}
      let messageCount = 0
      let totalTokens = 0
      let totalCost = 0
      for (const entry of entries) {
        const kind = typeof entry?.type === 'string' ? entry.type : 'unknown'
        byType[kind] = (byType[kind] ?? 0) + 1
        if (kind === 'message') {
          messageCount += 1
          totalTokens += safeNumber(entry.message?.usage?.totalTokens) ?? 0
          totalCost += safeNumber(entry.message?.usage?.cost?.total) ?? 0
        } else if (kind === 'usage') {
          totalTokens += safeNumber(entry.usage?.totalTokens) ?? 0
          totalCost += safeNumber(entry.usage?.cost?.total) ?? 0
        }
      }
      const raw = readRawLines(info.path)
      return {
        ok: true,
        reason: 'ok',
        header: compact({
          id: header?.id,
          timestamp: header?.timestamp,
          cwd: header?.cwd,
          version: header?.version,
          parentSession: header?.parentSession,
        }),
        nodes,
        leafId,
        branchIds,
        rawLines: raw.lines,
        rawTruncated: raw.truncated,
        filePath: info.path,
        stats: {
          totalEntries: entries.length,
          nodeCount: ctx.count,
          byType,
          branchPoints: ctx.branchPoints,
          maxDepth: ctx.maxDepth,
          truncated: ctx.truncated,
          messageCount,
          totalTokens,
          totalCost,
        },
      }
    } catch (error) {
      return { ...blank, ok: false, reason: 'read_failed', message: shortText(error?.message, 200) }
    }
  }

  /** 点树节点时按需取整条 entry 的裁剪副本与格式化 JSON；同样只读、不落盘。 */
  async function entryDetail(id, entryId) {
    const valid = shortText(id, LIMITS.idMax)
    const target = shortText(entryId, 200)
    if (!ID_PATTERN.test(valid) || !ENTRY_ID_PATTERN.test(target)) {
      return { ok: false, reason: 'invalid_id', entry: null, json: '', truncated: false }
    }
    try {
      const info = await findInfo(valid)
      if (!info) return { ok: true, reason: 'no_file', entry: null, json: '', truncated: false }
      const manager = await open(info)
      const entry = manager.getEntry(target)
      if (!entry) return { ok: true, reason: 'not_found', entry: null, json: '', truncated: false }
      const safe = clipJsonValue(entry, TREE_LIMITS.stringFieldMax)
      let json = JSON.stringify(safe, null, 2) ?? ''
      const truncated = json.length > TREE_LIMITS.entryCharsMax
      if (truncated) json = `${json.slice(0, TREE_LIMITS.entryCharsMax)}\n…（原始条目过长，已截断）`
      return { ok: true, reason: 'ok', entry: safe, json, truncated, filePath: info.path }
    } catch (error) {
      return {
        ok: false, reason: 'read_failed', entry: null, json: '', truncated: false,
        message: shortText(error?.message, 200),
      }
    }
  }

  return { list, get, createSession, appendUserMessage, remove, getSessionManager, migrateFromLegacy, treeSnapshot, entryDetail }
}

export default createPiSessionStore
