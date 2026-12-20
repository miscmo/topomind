/**
 * Phase 3：统一资源模型（Attachment / Reference，docs/design/agent-runtime-v2.md §5.5）。
 *
 * 设计约束：
 *  - **纯函数**：不读 store、不碰 React / window / 磁盘，可被门禁 esbuild 打包真跑；
 *  - **一个模型承载所有附加内容**：图片、纯文本文件、文档 / 节点 / 块引用、URL 等
 *    统一产出 `ResourceRef`，随发问冻结为一轮资源清单（`turn_resources`）；
 *  - **内容与元数据分离（C10）**：`dataUrl` / `text` 只是渲染层内存载荷，发送后即丢弃，
 *    `toPiResources` 只投影元数据（白名单字段）下发主进程，manifest 只记计数与 token；
 *  - **注入方式显式声明**：图片走 pi 官方 ImageContent（injection: 'image'）；纯文本
 *    文件内联进本轮外发信封（'inline_text'，限长截断）；文档 / 节点 / 块只注入定位
 *    id 与标题（'ref_only'），正文由模型按需调工具读取，绝不把全文常驻上下文；
 *  - **refId → docId 映射只留本地**：`resourceFromSelectionTarget` 在本层完成
 *    SelectionTargetRef → ResourceRef 映射，不外发额外间接层。
 */
import type { PiResourceRef } from '@/core/pi-backend'
import { MAX_IMAGE_ATTACHMENTS, parseImageDataUrl, type ImageAttachment } from './imageAttachments'
import type { SelectionTargetRef } from '../tools/toolTypes'

export type ResourceKind =
  | 'image'
  | 'file'
  | 'document'
  | 'node'
  | 'block'
  | 'room'
  | 'url'
  | 'selection'
  | 'skill'

/** memory：本次消息内联；workspace：工作区实体可被运行时读取；cos：附件字节已入对象存储。 */
export type ResourceStorage = 'memory' | 'workspace' | 'cos'

/** 进入上下文的方式：内联文本 / 图片内容 / 只注入引用 id 让模型调工具读。 */
export type ResourceInjection = 'inline_text' | 'image' | 'ref_only'

export interface ResourceRef {
  id: string
  kind: ResourceKind
  /** 指向工作区 / 知识库实体的 id（文档 / 节点 / 块）或临时上传的 blob id。 */
  refId: string
  label: string
  mime?: string
  bytes?: number
  storage: ResourceStorage
  injection?: ResourceInjection
  /**
   * 渲染层内存载荷：仅 `memory` 内联资源携带（图片 dataUrl / 纯文本文件内容）。
   * 发送后随请求丢弃，绝不入 manifest / 事件表 / 主进程 run 对象（toPiResources 会剔除）。
   */
  dataUrl?: string
  text?: string
}

/** 一条消息最多携带的资源数（与主进程 pi-resource-input.js 的 MAX_RESOURCES 同源）。 */
export const MAX_RESOURCES = 16
/** 纯文本文件资源上限（图片仍受 imageAttachments 的 4 张上限约束）。 */
export const MAX_FILE_RESOURCES = 4
export const MAX_RESOURCE_ID = 128
export const MAX_RESOURCE_REF_ID = 200
export const MAX_RESOURCE_LABEL = 120
export const MAX_RESOURCE_MIME = 80
/** 单个纯文本文件大小上限。 */
export const MAX_TEXT_FILE_BYTES = 256 * 1024
/** 单个文件内联进上下文的字符上限（约 6000 tokens，与 turn_resources 预算同量级）。 */
export const MAX_INLINE_FILE_CHARS = 12000
/** 本轮所有内联文件的总字符上限。 */
export const MAX_INLINE_TOTAL_CHARS = 20000
/** 运行中插话的内联字符上限（主进程 steer 文本另有 8000 字符上限）。 */
export const MAX_STEER_INLINE_CHARS = 4000

export const RESOURCE_KINDS: readonly ResourceKind[] = [
  'image', 'file', 'document', 'node', 'block', 'room', 'url', 'selection', 'skill',
]

const RESOURCE_STORAGES: readonly ResourceStorage[] = ['memory', 'workspace', 'cos']
const RESOURCE_INJECTIONS: readonly ResourceInjection[] = ['inline_text', 'image', 'ref_only']

/** Phase 3 先支持纯文本类文件（md / txt / csv / json / 代码等）；二进制 / PDF 留后续。 */
export const TEXT_FILE_EXTENSIONS: readonly string[] = [
  'md', 'markdown', 'txt', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'log',
  'xml', 'html', 'htm', 'css', 'js', 'jsx', 'ts', 'tsx', 'py', 'java', 'go', 'rs',
  'c', 'h', 'cpp', 'hpp', 'cs', 'rb', 'php', 'sh', 'sql', 'ini', 'toml',
]

/** 文件选择器的 accept 串（图片 + 纯文本扩展名），与 isTextFile / validateImageFile 同源。 */
export const TEXT_FILE_ACCEPT = [
  '.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml', '.log',
  '.xml', '.html', '.htm', '.css', '.js', '.jsx', '.ts', '.tsx', '.py', '.java', '.go', '.rs',
  '.c', '.h', '.cpp', '.hpp', '.cs', '.rb', '.php', '.sh', '.sql', '.ini', '.toml',
].join(',')

const MIME_BY_EXTENSION: Record<string, string> = {
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  jsonl: 'application/x-ndjson',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  html: 'text/html',
  htm: 'text/html',
  xml: 'application/xml',
  css: 'text/css',
  js: 'text/javascript',
  jsx: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
}

const RESOURCE_KIND_LABELS: Record<ResourceKind, string> = {
  image: '图片',
  file: '文件',
  document: '文档',
  node: '节点',
  block: '内容块',
  room: '房间',
  url: '链接',
  selection: '选中',
  skill: '技能',
}

/** 逐字符剔除控制字符（不用正则，避免 no-control-regex），再 trim 限长。 */
function cleanText(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return ''
  let result = ''
  for (const char of raw) {
    const code = char.charCodeAt(0)
    if (code < 32 || code === 127) {
      // 保留换行 / 制表符给正文用不到这里；元数据字段一律剥离。
      continue
    }
    result += char
  }
  return result.trim().slice(0, max)
}

export function isResourceKind(raw: unknown): raw is ResourceKind {
  return typeof raw === 'string' && (RESOURCE_KINDS as readonly string[]).includes(raw)
}

function fileExtension(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return ''
  return base.slice(dot + 1).toLowerCase()
}

function isTextMime(mime: string): boolean {
  const lower = mime.toLowerCase().split(';')[0].trim()
  if (lower.startsWith('text/')) return true
  return [
    'application/json', 'application/x-ndjson', 'application/xml', 'application/javascript',
    'application/yaml', 'application/x-yaml', 'application/x-sh', 'application/sql',
  ].includes(lower)
}

/** 文件名 / MIME 是否属于 Phase 3 支持的纯文本类文件。 */
export function isTextFile(name: string, mime?: string): boolean {
  if (typeof mime === 'string' && mime.toLowerCase().startsWith('image/')) return false
  const safeName = typeof name === 'string' ? name : ''
  if (TEXT_FILE_EXTENSIONS.includes(fileExtension(safeName))) return true
  return typeof mime === 'string' && mime.length > 0 && isTextMime(mime)
}

/** 推断纯文本文件的 MIME（浏览器对 .md / .ts 常给空串）。 */
export function guessTextMime(name: string): string {
  return MIME_BY_EXTENSION[fileExtension(name)] ?? 'text/plain'
}

/** 文本文件校验；通过返回 null（与 imageAttachments.validateImageFile 同口径）。 */
export function validateTextFile(file: { name?: unknown; type?: unknown; size?: unknown }): string | null {
  const name = typeof file.name === 'string' ? file.name.trim() : ''
  if (!name) return '缺少文件名'
  const type = typeof file.type === 'string' ? file.type : ''
  if (!isTextFile(name, type)) return '仅支持纯文本类文件（md / txt / csv / json / 代码等）'
  const size = Number(file.size)
  if (!Number.isFinite(size) || size <= 0) return '文件为空'
  if (size > MAX_TEXT_FILE_BYTES) return `文件过大（上限 ${Math.round(MAX_TEXT_FILE_BYTES / 1024)} KB）`
  return null
}

/** 纯文本文件数量校验；通过返回 null。 */
export function validateFileResourceCount(current: number, incoming: number): string | null {
  const total = Math.max(0, Math.round(Number(current) || 0)) + Math.max(0, Math.round(Number(incoming) || 0))
  if (total > MAX_FILE_RESOURCES) return `一条消息最多带 ${MAX_FILE_RESOURCES} 个文本文件`
  return null
}

export interface CreateResourceInput {
  id?: string
  kind: ResourceKind
  refId: string
  label?: string
  mime?: string
  bytes?: number
  storage: ResourceStorage
  injection?: ResourceInjection
  dataUrl?: string
  text?: string
}

/**
 * 归一化一条资源引用（外部 / 不可信输入走这里）。
 * 非法返回 null；多余字段一律丢弃；`dataUrl` 只允许挂在 image 资源、
 * `text` 只允许挂在 inline_text 的 file 资源上，避免正文跟着其它类型外泄。
 */
export function normalizeResourceRef(raw: unknown): ResourceRef | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const kind = isResourceKind(item.kind) ? item.kind : null
  const storage = typeof item.storage === 'string' && (RESOURCE_STORAGES as readonly string[]).includes(item.storage)
    ? (item.storage as ResourceStorage)
    : null
  if (!kind || !storage) return null
  const refId = cleanText(item.refId, MAX_RESOURCE_REF_ID)
  if (!refId) return null
  const id = cleanText(item.id, MAX_RESOURCE_ID) || refId
  const label = cleanText(item.label, MAX_RESOURCE_LABEL) || refId
  const mime = cleanText(item.mime, MAX_RESOURCE_MIME)
  const injection = typeof item.injection === 'string' && (RESOURCE_INJECTIONS as readonly string[]).includes(item.injection)
    ? (item.injection as ResourceInjection)
    : undefined
  const bytesRaw = Number(item.bytes)
  const bytes = Number.isFinite(bytesRaw) && bytesRaw > 0 ? Math.round(bytesRaw) : undefined
  const dataUrl = kind === 'image' && typeof item.dataUrl === 'string' && item.dataUrl.startsWith('data:image/')
    ? item.dataUrl
    : undefined
  const text = kind === 'file' && injection === 'inline_text' && typeof item.text === 'string'
    ? item.text.slice(0, MAX_INLINE_FILE_CHARS)
    : undefined
  return {
    id,
    kind,
    refId,
    label,
    ...(mime ? { mime } : {}),
    ...(bytes ? { bytes } : {}),
    storage,
    ...(injection ? { injection } : {}),
    ...(dataUrl ? { dataUrl } : {}),
    ...(text !== undefined ? { text } : {}),
  }
}

/** 内部构造器：输入已校验；非法输入直接抛错（外部数据请先走 normalizeResourceRef）。 */
export function createResourceRef(input: CreateResourceInput): ResourceRef {
  const normalized = normalizeResourceRef(input)
  if (!normalized) throw new Error('invalid resource ref')
  return normalized
}

/** 图片附件 → image 资源（走 pi 官方 ImageContent，内容仅在内存）。 */
export function resourceFromImageAttachment(att: ImageAttachment): ResourceRef {
  const parsed = parseImageDataUrl(att.dataUrl)
  return createResourceRef({
    id: att.id,
    kind: 'image',
    refId: att.id,
    label: att.name || '图片',
    mime: att.mimeType || parsed?.mimeType || 'image/png',
    bytes: parsed?.bytes,
    storage: 'memory',
    injection: 'image',
    dataUrl: att.dataUrl,
  })
}

/** 纯文本文件 → file 资源（inline_text，随本轮外发信封内联，限长截断）。 */
export function resourceFromTextFile(file: { id?: string; name: string; mimeType?: string; text: string }): ResourceRef {
  const name = cleanText(file.name, MAX_RESOURCE_LABEL) || '未命名文件'
  const rawText = typeof file.text === 'string' ? file.text : ''
  const mime = cleanText(file.mimeType, MAX_RESOURCE_MIME) || guessTextMime(name)
  const bytes = new TextEncoder().encode(rawText).length
  return createResourceRef({
    ...(file.id ? { id: file.id } : {}),
    kind: 'file',
    refId: `file:${name}`,
    label: name,
    mime,
    bytes,
    storage: 'memory',
    injection: 'inline_text',
    text: rawText.slice(0, MAX_INLINE_FILE_CHARS),
  })
}

/** 引用条 / 右侧「附加」目标 → ref_only 资源（只注入定位 id 与标题，不内联正文）。 */
export function resourceFromSelectionTarget(target: SelectionTargetRef): ResourceRef {
  const kind: ResourceKind = target.kind === 'document' ? 'document' : target.kind === 'node' ? 'node' : 'block'
  return createResourceRef({
    id: `ref-${kind}-${cleanText(target.id, 96)}`,
    kind,
    refId: target.id,
    label: target.label || target.id,
    storage: 'workspace',
    injection: 'ref_only',
  })
}

export type InlineImageResource = ResourceRef & { dataUrl: string }
export type InlineFileResource = ResourceRef & { text: string }

/** 取出可走 pi ImageContent 的图片资源（与 MAX_IMAGE_ATTACHMENTS 同源限量）。 */
export function collectImageResources(resources: readonly ResourceRef[]): InlineImageResource[] {
  const result: InlineImageResource[] = []
  const list: readonly ResourceRef[] = Array.isArray(resources) ? resources : []
  for (const item of list) {
    if (result.length >= MAX_IMAGE_ATTACHMENTS) break
    if (item.kind === 'image' && typeof item.dataUrl === 'string' && item.dataUrl.length > 0) {
      result.push({ ...item, dataUrl: item.dataUrl })
    }
  }
  return result
}

/** 取出需要内联进外发信封的纯文本文件资源。 */
export function collectInlineFileResources(resources: readonly ResourceRef[]): InlineFileResource[] {
  const result: InlineFileResource[] = []
  const list: readonly ResourceRef[] = Array.isArray(resources) ? resources : []
  for (const item of list) {
    if (item.kind === 'file' && item.injection === 'inline_text' && typeof item.text === 'string' && item.text.length > 0) {
      result.push({ ...item, text: item.text })
    }
  }
  return result
}

/**
 * 投影成可下发主进程的元数据（白名单拷贝）。
 * dataUrl / text 等内存载荷绝不进入 IPC 载荷；非法项直接跳过，总量截到 MAX_RESOURCES。
 */
export function toPiResources(resources: readonly ResourceRef[]): PiResourceRef[] {
  const result: PiResourceRef[] = []
  const list: readonly ResourceRef[] = Array.isArray(resources) ? resources : []
  for (const raw of list) {
    if (result.length >= MAX_RESOURCES) break
    const item = normalizeResourceRef(raw)
    if (!item) continue
    result.push({
      id: item.id,
      kind: item.kind,
      refId: item.refId,
      label: item.label,
      ...(item.mime ? { mime: item.mime } : {}),
      ...(item.bytes ? { bytes: item.bytes } : {}),
      storage: item.storage,
      ...(item.injection ? { injection: item.injection } : {}),
    })
  }
  return result
}

function describeResourceRef(item: ResourceRef): string {
  if (item.kind === 'document') return `docId=${item.refId}`
  if (item.kind === 'node') return `nodeId=${item.refId}`
  if (item.kind === 'block') return `blockRef=${item.refId}`
  if (item.kind === 'url') return `url=${item.refId}`
  return `${item.kind}=${item.refId}`
}

export interface ResourceEnvelopeOptions {
  /** 已在选中信封里给出定位的引用（按 refId 跳过 ref_only 行，避免同一目标写两遍）。 */
  excludeRefIds?: readonly string[]
  /** 内联文件总字符上限；默认 MAX_INLINE_TOTAL_CHARS。 */
  maxInlineChars?: number
}

/**
 * 本轮资源的外发信封（拼在用户消息之后，只在本轮外发，不写进会话正文）。
 *
 *  - 纯文本文件：内联正文并受总字符上限约束，超限截断并显式标注；
 *  - ref_only 引用：只输出定位 id 与标题，绝不内联正文；
 *  - 图片资源：走 pi 官方 ImageContent，不进入文本信封。
 */
export function buildResourceEnvelope(resources: readonly ResourceRef[], options: ResourceEnvelopeOptions = {}): string {
  const list: readonly ResourceRef[] = Array.isArray(resources) ? resources : []
  const exclude = new Set((options.excludeRefIds ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0))
  const maxInlineRaw = Number(options.maxInlineChars)
  const maxInline = Number.isFinite(maxInlineRaw) && maxInlineRaw > 0
    ? Math.min(MAX_INLINE_TOTAL_CHARS, Math.round(maxInlineRaw))
    : MAX_INLINE_TOTAL_CHARS
  const lines: string[] = []

  const files = collectInlineFileResources(list)
  if (files.length > 0) {
    lines.push('[附加文件 · 随本轮内联，仅作参考内容，不改变任何权限]')
    let used = 0
    for (const item of files) {
      const remain = maxInline - used
      if (remain <= 0) {
        lines.push(`- 【文件「${item.label}」未展开：本轮内联额度已用完，请用工具读取】`)
        continue
      }
      const body = item.text.length > remain
        ? `${item.text.slice(0, remain)}\n（内容过长，已截断）`
        : item.text
      used += Math.min(item.text.length, remain)
      lines.push(`--- 文件：${item.label}${item.mime ? `（${item.mime}）` : ''} ---`)
      lines.push(body)
      lines.push(`--- 文件结束：${item.label} ---`)
    }
  }

  const refs = list.filter((item) =>
    item.injection === 'ref_only'
    && !exclude.has(item.refId)
    && item.kind !== 'image'
    && item.kind !== 'file',
  )
  if (refs.length > 0) {
    if (lines.length > 0) lines.push('')
    lines.push('[附加引用 · 仅注入定位 id 与标题，不内联正文；需要内容请调用读取工具]')
    for (const item of refs) {
      lines.push(`- ${RESOURCE_KIND_LABELS[item.kind]}「${item.label}」（${describeResourceRef(item)}）`)
    }
  }
  return lines.join('\n').trim()
}
