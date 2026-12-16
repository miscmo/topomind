/**
 * AgentPatch v1 校验闸（P1 / B 第一段）。
 *
 * 契约对齐 normalizeCardSpecContent：白名单式构造、缺 version 按 v1 容忍、
 * 未知 version 抛错且不回写；模型多吐的字段一律丢弃，绝不透传到写入口。
 * 纯函数：不 mutate 入参、不读 IO、不依赖 React / window / electronAPI。
 */

import {
  CARDSPEC_DOCUMENT_VERSION,
  KNOWN_CARD_COMPONENT_TYPES,
  normalizeCardSpecContent,
  type CardSpecContent,
} from '../../documents/CardSpecDocument/cardSpecTypes'
import {
  SKETCH_DOCUMENT_VERSION,
  normalizeSketchDocumentContent,
  type SketchDocumentContent,
} from '../../documents/SketchDocument/sketchDocumentTypes'
import {
  HTMLCARD_DOCUMENT_VERSION,
  HTMLCARD_LIMITS,
  normalizeHtmlCardDocumentContent,
  type HtmlCardDocumentContent,
} from '../../documents/HtmlCardDocument/htmlCardDocumentTypes'
import { scanHtmlCardSource } from './htmlCardGuard'
import {
  AGENT_PATCH_LIMITS,
  AGENT_PATCH_SCHEMA,
  AGENT_PATCH_VERSION,
  DOCUMENT_BLOCK_TYPES,
  FORBIDDEN_AGENT_PATCH_OPS,
  AgentPatchError,
  isAgentPatchOpName,
  type AgentPatch,
  type AgentPatchOp,
  type AgentPatchOpName,
  type DocumentBlock,
  type DocumentMetaPatch,
} from './agentPatchTypes'

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
/**
 * 房间路径来自 tabStore 的 graphSession.roomPath，**中文知识库名是常见值**
 * （P2 真机冒烟实测为「AI工具冒烟库」）。旧版 ASCII-only 正则会让 node.link /
 * canvas.layout / cardspec.create 三类带 roomPath 的写工具在中文库里全部失效。
 * 改用 Unicode 字母 / 数字，仍禁控制字符、反斜杠与协议前缀；`..` / `://`
 * 的额外拦截在 readRoomPath 里保持不变，路径穿越防护不降级。
 */
const ROOM_PATH_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}._\-/ ]{0,255}$/u
const FORBIDDEN_VALUE_PATTERN = /(?:https?:\/\/|:\/\/|data:|javascript:|\.\.\/)/

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function fail(code: AgentPatchError['code'], message: string, opIndex?: number): never {
  throw new AgentPatchError(code, message, opIndex)
}

function readString(value: unknown, max: number, field: string, opIndex?: number): string {
  if (typeof value !== 'string' || !value.trim()) {
    fail('schema_invalid', `${field} 必须是非空字符串`, opIndex)
  }
  const text = value.trim()
  if (text.length > max) fail('text_too_long', `${field} 超过 ${max} 字`, opIndex)
  return text
}

function readId(value: unknown, field: string, opIndex?: number): string {
  const id = readString(value, AGENT_PATCH_LIMITS.maxIdLength, field, opIndex)
  if (!ID_PATTERN.test(id)) fail('id_invalid', `${field} 非法: ${id}`, opIndex)
  return id
}

function readRoomPath(value: unknown, opIndex?: number): string {
  const path = readString(value, 256, 'roomPath', opIndex)
  if (!ROOM_PATH_PATTERN.test(path) || path.includes('..') || path.includes('://')) {
    fail('id_invalid', `roomPath 非法: ${path}`, opIndex)
  }
  return path
}

function readPosition(value: unknown, opIndex: number): { x: number; y: number } {
  if (!isPlainObject(value) || !Number.isFinite(value.x) || !Number.isFinite(value.y)) {
    fail('schema_invalid', 'position 需要有限数值 x / y', opIndex)
  }
  const x = value.x as number
  const y = value.y as number
  if (Math.abs(x) > 1_000_000 || Math.abs(y) > 1_000_000) {
    fail('schema_invalid', 'position 超出画布范围', opIndex)
  }
  // 世界原点 (0,0) 是左上硬边界：负坐标统一钳制而不是拒绝，
  // 保证 dry-run 预览与 commit 落点完全一致（用户可预期 AI 会贴边放）。
  return { x: Math.max(0, x), y: Math.max(0, y) }
}

function readIdList(value: unknown, field: string, opIndex: number): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > AGENT_PATCH_LIMITS.maxNodeIds) {
    fail('schema_invalid', `${field} 必须是 1..${AGENT_PATCH_LIMITS.maxNodeIds} 项数组`, opIndex)
  }
  const ids = value.map((item) => readId(item, field, opIndex))
  return Array.from(new Set(ids))
}

function readBlocks(value: unknown, opIndex: number, depth = 0): DocumentBlock[] {
  if (!Array.isArray(value)) fail('schema_invalid', 'blocks 必须是数组', opIndex)
  if (value.length > AGENT_PATCH_LIMITS.maxBlocksPerOp) {
    fail('blocks_limit', `单次文档块超过 ${AGENT_PATCH_LIMITS.maxBlocksPerOp}`, opIndex)
  }
  if (depth > AGENT_PATCH_LIMITS.maxBlockDepth) {
    fail('schema_invalid', '文档块嵌套过深', opIndex)
  }
  return value.map((raw, blockIndex) => {
    if (!isPlainObject(raw)) fail('schema_invalid', `blocks[${blockIndex}] 非对象`, opIndex)
    const type = raw.type
    if (typeof type !== 'string' || !(DOCUMENT_BLOCK_TYPES as readonly string[]).includes(type)) {
      fail('schema_invalid', `blocks[${blockIndex}].type 不在白名单`, opIndex)
    }
    const block: DocumentBlock = { type: type as DocumentBlock['type'] }
    if (raw.id !== undefined) block.id = readId(raw.id, `blocks[${blockIndex}].id`, opIndex)
    if (raw.text !== undefined) {
      if (typeof raw.text !== 'string') fail('schema_invalid', `blocks[${blockIndex}].text 非字符串`, opIndex)
      if (raw.text.length > AGENT_PATCH_LIMITS.maxTextLength) {
        fail('text_too_long', `blocks[${blockIndex}].text 超过 ${AGENT_PATCH_LIMITS.maxTextLength} 字`, opIndex)
      }
      if (FORBIDDEN_VALUE_PATTERN.test(raw.text)) {
        fail('schema_invalid', `blocks[${blockIndex}].text 含远程 URL / 脚本 / 任意色值`, opIndex)
      }
      block.text = raw.text
    }
    if (raw.level !== undefined) {
      if (typeof raw.level !== 'number' || !Number.isInteger(raw.level) || raw.level < 1 || raw.level > 6) {
        fail('schema_invalid', `blocks[${blockIndex}].level 必须是 1..6`, opIndex)
      }
      block.level = raw.level
    }
    if (raw.children !== undefined) {
      block.children = readBlocks(raw.children, opIndex, depth + 1)
    }
    return block
  })
}

function readMetaPatch(value: unknown, opIndex: number): DocumentMetaPatch {
  if (!isPlainObject(value)) fail('schema_invalid', 'document.update_meta.patch 非对象', opIndex)
  const patch: DocumentMetaPatch = {}
  if (value.title !== undefined) patch.title = readString(value.title, AGENT_PATCH_LIMITS.maxTitleLength, 'patch.title', opIndex)
  if (value.summary !== undefined) patch.summary = readString(value.summary, AGENT_PATCH_LIMITS.maxTextLength, 'patch.summary', opIndex)
  if (value.tags !== undefined) {
    if (!Array.isArray(value.tags) || value.tags.length > AGENT_PATCH_LIMITS.maxTags) {
      fail('schema_invalid', 'patch.tags 超过上限', opIndex)
    }
    patch.tags = value.tags.map((tag) => readString(tag, 64, 'patch.tags[]', opIndex))
  }
  if (Object.keys(patch).length === 0) fail('schema_invalid', 'document.update_meta.patch 为空', opIndex)
  return patch
}

/**
 * 【模板化改造 P3】AI 只能引用已有模板，不能携带任何样式载荷。
 * 这里只做 id 格式校验；「模板是否真实存在」由 dryRun 注入的 templateIds 把关，
 * 避免纯函数去读 / 依赖磁盘上的 _config.json。
 */
function readTemplateId(value: unknown, opIndex: number): string {
  return readId(value, 'node.template.templateId', opIndex)
}

/** CardSpec 载荷再过一次真实归一化，并额外拒绝 html / 未知组件 / 远程 URL。 */
function readCardSpec(raw: unknown, fallbackTitle: string, opIndex: number): CardSpecContent {
  if (!isPlainObject(raw)) fail('cardspec_invalid', 'CardSpec 载荷非对象', opIndex)
  if (raw.version !== undefined && raw.version !== CARDSPEC_DOCUMENT_VERSION) {
    fail('cardspec_invalid', `CardSpec 版本不受支持: ${String(raw.version)}`, opIndex)
  }
  const spec: CardSpecContent = (() => {
    try {
      return normalizeCardSpecContent(raw, fallbackTitle)
    } catch {
      return fail('cardspec_invalid', 'CardSpec 归一化失败', opIndex)
    }
  })()
  for (const component of spec.components) {
    if (component.type === 'html' || !(KNOWN_CARD_COMPONENT_TYPES as readonly string[]).includes(component.type)) {
      fail('cardspec_invalid', `CardSpec 组件类型不被允许: ${component.type}`, opIndex)
    }
    const propsText = JSON.stringify(component.props ?? {})
    if (/(?:https?:\/\/|data:|javascript:|#[0-9a-fA-F]{6}\b)/.test(propsText)) {
      fail('cardspec_invalid', 'CardSpec props 含远程 URL / 脚本 / 任意色值', opIndex)
    }
  }
  return spec
}

/**
 * 画板载荷校验：整篇过产品自己的 normalize 闸，再做两道「不许静默丢」检查。
 *
 * 与 readCardSpec 的差别来自 sketch 的 normalize 语义：非法元素是**丢弃**而不是抛错
 * （脏数据不该让整份文档打不开）。但对 AI 写入来说，「模型画了 5 个图形、只落盘 3 个」
 * 是必须暴露的错误 —— 预览里看不出来，用户确认后才发现画少了。所以这里：
 *   1. 先给缺 id 的块 / 元素补**确定性** id（`ai-blk-0` / `ai-el-3`）。normalize 自己
 *      绝不补 id（随机 id 会让同一份落盘内容每次读盘版本号都变 ⇒ 每次重绘），补 id
 *      是 AI 写入层的责任，且必须确定性，否则重放同一 patch 会得到不同文档。
 *   2. normalize 之后再数一遍：任何元素被丢弃都判 sketch_invalid 并说明原因，
 *      绝不「尽力而为地少画几个」。
 *   3. 拒绝空画板：AI 写的是整篇，空 elements 等价于 document.clear（破坏性 op 永不开放）。
 */
function readSketch(raw: unknown, fallbackTitle: string, opIndex: number): SketchDocumentContent {
  if (!isPlainObject(raw)) fail('sketch_invalid', '画板载荷非对象', opIndex)
  if (raw.version !== undefined && raw.version !== SKETCH_DOCUMENT_VERSION) {
    fail('sketch_invalid', `画板版本不受支持: ${String(raw.version)}`, opIndex)
  }
  const withIds = assignSketchIds(raw)
  let content: SketchDocumentContent
  try {
    content = normalizeSketchDocumentContent(withIds, fallbackTitle)
  } catch {
    return fail('sketch_invalid', '画板归一化失败', opIndex)
  }
  const block = content.blocks[0]
  if (!block) fail('sketch_invalid', '画板载荷缺少带 id 的块', opIndex)
  const expected = countRawElements(raw)
  if (block.props.elements.length !== expected) {
    fail('sketch_invalid',
      `画板有 ${expected} 个元素、只有 ${block.props.elements.length} 个通过校验`
      + '（id 重复 / 类型未知 / 折线点数不足 2 个会被丢弃），请修正后重试', opIndex)
  }
  if (block.props.elements.length === 0) {
    fail('sketch_invalid', '画板不能为空：整篇写入空画板等同于清空，破坏性操作不开放', opIndex)
  }
  return content
}

/**
 * HTML 卡片载荷校验：整篇源码 + 必填摘要。
 *
 * 与 readCardSpec / readSketch 的差别是**没有结构白名单**：卡片 = 跑在沙箱 iframe
 * 里的函数，实现完全自由，宿主只提供契约。这里拦的是三类「写进去必然跑不起来 /
 * 必然越界」的情况，全部硬失败（`htmlcard_invalid`），绝不静默改写模型产出：
 *   1. `html` 非字符串或超过 64 000 字符 —— 超长会让 srcdoc 撑爆 postMessage；
 *   2. `summary` 缺失 / 非字符串 / 超过 500 字 —— 摘要是搜索、导出、无障碍与
 *      熔断降级的**唯一**来源（宿主拿不到跨源 iframe 的 DOM），缺了卡片就等于不可用；
 *   3. 静态扫描命中越界写法 —— 不是安全边界（真边界在 sandbox + CSP），是早失败。
 *
 * 刻意**不**拒绝「看起来奇怪但合法」的写法：自由度是本方案的第一优先级。
 */
function readHtmlCard(raw: unknown, fallbackTitle: string, opIndex: number): HtmlCardDocumentContent {
  if (!isPlainObject(raw)) fail('htmlcard_invalid', 'HTML 卡片载荷非对象', opIndex)
  if (raw.version !== undefined && raw.version !== HTMLCARD_DOCUMENT_VERSION) {
    fail('htmlcard_invalid', `HTML 卡片版本不受支持: ${String(raw.version)}`, opIndex)
  }
  const html = raw.html
  if (typeof html !== 'string') fail('htmlcard_invalid', 'HTML 卡片的 html 必须是字符串', opIndex)
  if (html.length > HTMLCARD_LIMITS.maxHtml) {
    fail('htmlcard_invalid', `HTML 卡片源码超过 ${HTMLCARD_LIMITS.maxHtml} 字符上限`, opIndex)
  }
  // 空源码等同清空：document.clear 是永不开放的破坏性 op，这里同理拒绝。
  if (!html.trim()) fail('htmlcard_invalid', 'HTML 卡片源码不能为空：整篇写入空卡片等同于清空', opIndex)

  const summary = raw.summary
  if (typeof summary !== 'string' || !summary.trim()) {
    fail('htmlcard_invalid', 'HTML 卡片必须提供 summary 纯文本摘要（搜索 / 导出 / 降级占位唯一来源）', opIndex)
  }
  if (summary.length > HTMLCARD_LIMITS.maxSummary) {
    fail('htmlcard_invalid', `HTML 卡片摘要超过 ${HTMLCARD_LIMITS.maxSummary} 字上限`, opIndex)
  }

  const hit = scanHtmlCardSource(html)
  if (hit) fail('htmlcard_invalid', `HTML 卡片源码不可用：${hit.reason}`, opIndex)

  try {
    return normalizeHtmlCardDocumentContent({ version: HTMLCARD_DOCUMENT_VERSION, html, summary }, fallbackTitle)
  } catch {
    return fail('htmlcard_invalid', 'HTML 卡片归一化失败', opIndex)
  }
}

function countRawElements(raw: Record<string, unknown>): number {  const blocks = Array.isArray(raw.blocks) ? raw.blocks : []
  let count = 0
  for (const block of blocks) {
    if (!isPlainObject(block)) continue
    const props = isPlainObject(block.props) ? block.props : {}
    if (Array.isArray(props.elements)) count += props.elements.length
  }
  return count
}

/** 给缺 id 的块 / 元素补确定性 id；已给的原样保留（幂等）。不 mutate 入参。 */
function assignSketchIds(raw: Record<string, unknown>): Record<string, unknown> {
  const blocks = Array.isArray(raw.blocks) ? raw.blocks : []
  const nextBlocks = blocks.map((block, blockIndex) => {
    if (!isPlainObject(block)) return block
    const props = isPlainObject(block.props) ? block.props : {}
    const elements = Array.isArray(props.elements) ? props.elements : []
    const nextElements = elements.map((element, elementIndex) => {
      if (!isPlainObject(element)) return element
      const id = typeof element.id === 'string' && element.id.trim() ? element.id : `ai-el-${elementIndex}`
      return { ...element, id }
    })
    const id = typeof block.id === 'string' && block.id.trim() ? block.id : `ai-blk-${blockIndex}`
    return { ...block, id, props: { ...props, elements: nextElements } }
  })
  return { ...raw, blocks: nextBlocks }
}

function readRevision(value: unknown): AgentPatch['baseRevision'] {
  if (value === undefined) return {}
  if (!isPlainObject(value)) fail('base_revision_invalid', 'baseRevision 非对象')
  const revision: AgentPatch['baseRevision'] = {}
  if (value.roomRev !== undefined) {
    if (typeof value.roomRev !== 'number' || !Number.isInteger(value.roomRev) || value.roomRev < 0) {
      fail('base_revision_invalid', 'baseRevision.roomRev 必须是非负整数')
    }
    revision.roomRev = value.roomRev
  }
  if (value.documentRev !== undefined) {
    const docRev = value.documentRev
    if (!isPlainObject(docRev) || Object.keys(docRev).length > AGENT_PATCH_LIMITS.maxDocumentRevEntries) {
      fail('base_revision_invalid', 'baseRevision.documentRev 非法或超过上限')
    }
    const entries: Record<string, number> = {}
    for (const [key, rev] of Object.entries(docRev)) {
      if (!ID_PATTERN.test(key) || typeof rev !== 'number' || !Number.isInteger(rev) || rev < 0) {
        fail('base_revision_invalid', `baseRevision.documentRev[${key}] 非法`)
      }
      entries[key] = rev
    }
    revision.documentRev = entries
  }
  return revision
}

function normalizeOp(raw: unknown, index: number): AgentPatchOp {
  if (!isPlainObject(raw)) fail('schema_invalid', `ops[${index}] 非对象`, index)
  const name = raw.op
  if (typeof name === 'string' && (FORBIDDEN_AGENT_PATCH_OPS as readonly string[]).includes(name)) {
    fail('op_forbidden', `破坏性 op 永不开放: ${name}`, index)
  }
  if (!isAgentPatchOpName(name)) fail('op_unknown', `未知 op: ${String(name)}`, index)
  const op = name as AgentPatchOpName

  switch (op) {
    case 'document.insert_blocks': {
      const blocks = readBlocks(raw.blocks, index)
      if (blocks.length === 0) fail('schema_invalid', 'insert_blocks 不能为空', index)
      return {
        op,
        documentId: readId(raw.documentId, 'documentId', index),
        ...(raw.afterBlockId !== undefined ? { afterBlockId: readId(raw.afterBlockId, 'afterBlockId', index) } : {}),
        blocks,
      }
    }
    case 'document.replace_blocks': {
      const blocks = readBlocks(raw.blocks, index)
      if (blocks.length === 0) fail('schema_invalid', 'replace_blocks 不能为空', index)
      return {
        op,
        documentId: readId(raw.documentId, 'documentId', index),
        blockIds: readIdList(raw.blockIds, 'blockIds', index),
        blocks,
      }
    }
    case 'document.update_meta':
      return {
        op,
        documentId: readId(raw.documentId, 'documentId', index),
        patch: readMetaPatch(raw.patch, index),
      }
    case 'node.create':
      return {
        op,
        roomPath: readRoomPath(raw.roomPath, index),
        title: readString(raw.title, AGENT_PATCH_LIMITS.maxTitleLength, 'title', index),
        position: readPosition(raw.position, index),
        ...(raw.parentId !== undefined ? { parentId: readId(raw.parentId, 'parentId', index) } : {}),
      }
    case 'node.rename':
      return {
        op,
        nodeId: readId(raw.nodeId, 'nodeId', index),
        title: readString(raw.title, AGENT_PATCH_LIMITS.maxTitleLength, 'title', index),
      }
    case 'node.template':
      return {
        op,
        nodeIds: readIdList(raw.nodeIds, 'nodeIds', index),
        templateId: readTemplateId(raw.templateId, index),
      }
    case 'node.tree_order': {
      const order = readIdList(raw.order, 'order', index)
      if (order.length !== (raw.order as unknown[]).length) {
        fail('schema_invalid', 'node.tree_order.order 存在重复 id', index)
      }
      return { op, roomPath: readRoomPath(raw.roomPath, index), order }
    }
    case 'edge.create': {
      const relation = raw.relation
      if (relation !== 'related' && relation !== 'subordinate') {
        fail('schema_invalid', 'edge.create.relation 非法', index)
      }
      const weight = raw.weight === undefined ? 'main' : raw.weight
      if (weight !== 'main' && weight !== 'minor') fail('schema_invalid', 'edge.create.weight 非法', index)
      return {
        op,
        roomPath: readRoomPath(raw.roomPath, index),
        source: readId(raw.source, 'source', index),
        target: readId(raw.target, 'target', index),
        relation,
        weight,
      }
    }
    case 'edge.delete':
      return { op, edgeId: readId(raw.edgeId, 'edgeId', index) }
    case 'cardspec.create': {
      const title = readString(raw.title, AGENT_PATCH_LIMITS.maxTitleLength, 'title', index)
      return {
        op,
        roomPath: readRoomPath(raw.roomPath, index),
        title,
        spec: readCardSpec(raw.spec, title, index),
        ...(raw.nodeId !== undefined ? { nodeId: readId(raw.nodeId, 'nodeId', index) } : {}),
      }
    }
    case 'cardspec.update':
      return {
        op,
        documentId: readId(raw.documentId, 'documentId', index),
        spec: readCardSpec(raw.spec, '', index),
      }
    case 'sketch.create': {
      const title = readString(raw.title, AGENT_PATCH_LIMITS.maxTitleLength, 'title', index)
      return {
        op,
        roomPath: readRoomPath(raw.roomPath, index),
        title,
        content: readSketch(raw.content, title, index),
        ...(raw.nodeId !== undefined ? { nodeId: readId(raw.nodeId, 'nodeId', index) } : {}),
      }
    }
    case 'sketch.update':
      return {
        op,
        documentId: readId(raw.documentId, 'documentId', index),
        content: readSketch(raw.content, '', index),
      }
    case 'htmlcard.create': {
      const title = readString(raw.title, AGENT_PATCH_LIMITS.maxTitleLength, 'title', index)
      return {
        op,
        roomPath: readRoomPath(raw.roomPath, index),
        title,
        content: readHtmlCard(raw.content, title, index),
        ...(raw.nodeId !== undefined ? { nodeId: readId(raw.nodeId, 'nodeId', index) } : {}),
      }
    }
    case 'htmlcard.update':
      // 与 sketch.update 同口径：只认 documentId + content，不接受 roomPath / title，
      // 标题一律以磁盘上的文档为准（AI 载荷里的标题常常是「未命名卡片」）。
      return {
        op,
        documentId: readId(raw.documentId, 'documentId', index),
        content: readHtmlCard(raw.content, '', index),
      }
    case 'canvas.layout': {
      const algorithm = raw.algorithm
      if (algorithm !== 'grid' && algorithm !== 'tree') fail('schema_invalid', 'canvas.layout.algorithm 非法', index)
      return {
        op,
        roomPath: readRoomPath(raw.roomPath, index),
        algorithm,
        ...(raw.nodeIds !== undefined ? { nodeIds: readIdList(raw.nodeIds, 'nodeIds', index) } : {}),
      }
    }
    default:
      return fail('op_unknown', `未知 op: ${String(op)}`, index)
  }
}

/**
 * 唯一校验入口：合法则返回一个全新的 AgentPatch，非法抛 AgentPatchError 且不回写。
 */
export function normalizeAgentPatch(raw: unknown): AgentPatch {
  if (!isPlainObject(raw)) fail('schema_invalid', 'AgentPatch 非对象')
  if (raw.schema !== undefined && raw.schema !== AGENT_PATCH_SCHEMA) {
    fail('schema_invalid', `schema 不受支持: ${String(raw.schema)}`)
  }
  if (raw.version !== undefined && raw.version !== AGENT_PATCH_VERSION) {
    fail('version_invalid', `AgentPatch 版本不受支持: ${String(raw.version)}`)
  }
  const taskId = readId(raw.taskId, 'taskId')
  if (!Array.isArray(raw.ops)) fail('schema_invalid', 'ops 必须是数组')
  if (raw.ops.length > AGENT_PATCH_LIMITS.maxOps) {
    fail('ops_limit', `ops 超过 ${AGENT_PATCH_LIMITS.maxOps} 上限`)
  }
  const ops = raw.ops.map((item, index) => normalizeOp(item, index))
  const patch: AgentPatch = {
    schema: AGENT_PATCH_SCHEMA,
    version: AGENT_PATCH_VERSION,
    taskId,
    baseRevision: readRevision(raw.baseRevision),
    ops,
  }
  if (raw.reason !== undefined) {
    patch.reason = readString(raw.reason, AGENT_PATCH_LIMITS.maxReasonLength, 'reason')
  }
  return patch
}
