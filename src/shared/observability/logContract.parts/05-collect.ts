/**
 * 日志契约 · 05 采集层工具：异常归一化 / 消息清洗 / 脱敏
 * 伴生模块约定见 logContract.ts 头部与 scripts/lib/source-galaxy.mjs。
 */
import { LOG_LIMITS, type LogErrorInfo } from './04-fields.ts'

// ============================================================
// 4. 采集层工具：异常归一化、脱敏、消息清洗
// ============================================================

export function normalizeError(err: unknown): LogErrorInfo | null {
  if (err === null || err === undefined) return null
  if (typeof err === 'string') return { name: 'Error', message: err }
  if (err instanceof Error) {
    return { name: err.name || 'Error', message: err.message || String(err), stack: err.stack }
  }
  if (typeof err === 'object' && 'message' in err) {
    const record = err as { name?: unknown; message?: unknown; stack?: unknown }
    return {
      name: typeof record.name === 'string' ? record.name : 'Error',
      message: String(record.message ?? ''),
      stack: typeof record.stack === 'string' ? record.stack : undefined,
    }
  }
  return { name: 'Error', message: safeStringify(err) }
}

export function safeStringify(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined) return 'undefined'
  if (value === null) return 'null'
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/** 把 C0 控制字符与 DEL 替换为空格；用码点判断而非控制字符正则。 */
function replaceControlChars(value: string): string {
  let out = ''
  for (const ch of value) {
    const code = ch.charCodeAt(0)
    out += code <= 0x1f || code === 0x7f ? ' ' : ch
  }
  return out
}

export function sanitizeMessage(message: string, max: number = LOG_LIMITS.maxMessageLength): string {
  const clean = replaceControlChars(String(message ?? '')).trim()
  return clean.length > max ? `${clean.slice(0, max)}…（已截断）` : clean
}

/** 与 electron/log-redact.js 保持同名同集合（小写比较），两端口径由 C8 用例交叉校验。 */
const SENSITIVE_KEYS = new Set([
  'content', 'text', 'body', 'markdown', 'html', 'raw', 'documentcontent',
  'filecontent', 'basecontent', 'password', 'token', 'secret', 'apikey',
  'credential', 'authorization', 'cookie', 'base64',
])
// 只匹配明确后缀，不用 includes：否则 context 会被 text 误伤。
const SENSITIVE_SUFFIX = /(?:Content|Text|Body|Markdown|Html|Raw|Password|Token|Secret|ApiKey|Credential|Authorization|Cookie|Base64)$/
const PATH_KEYS = new Set([
  'path', 'nodepath', 'documentpath', 'sourcepath', 'selectedpath', 'dirpath',
  'workdir', 'importedpath', 'attachmentcardpath', 'kbpath', 'roompath',
  'targetcardpath', 'absolutechildpath', 'currentdetaildocumentpath',
  'importdir', 'filepath', 'folderpath', 'rootdir', 'attachmentpath',
])
const PATH_KEY_LOOSE = /path|dir|uri|url|folder|file/i
const LENGTH_ONLY_KEYS = new Set([
  'keyword', 'query', 'searchterm', 'searchtext', 'searchquery',
  'newkeyword', 'previouskeyword', 'notifymessage', 'message',
  'documenttitle', 'nodetitle', 'notetitle', 'usernote',
])
const ABSOLUTE_PATH = /^(?:[a-zA-Z]:[\\/]|\/(?:users|home|root)\/|\\\\)/i

function toBasename(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '')
  const parts = normalized.split('/')
  const last = parts[parts.length - 1] || normalized
  return last.length > 80 ? last.slice(0, 80) : last
}

/** 错误对象保留 name/message/stack（排障主线索），只把其中的绝对路径换成 basename。 */
function redactErrorInfo(value: Record<string, unknown>, seen: WeakSet<object>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const field of ['name', 'message', 'stack'] as const) {
    const raw = value[field]
    if (typeof raw !== 'string') {
      out[field] = redactValue(raw, undefined, 1, seen)
      continue
    }
    const withoutPaths = raw.replace(/[a-zA-Z]:[\\/][^\s"']+/g, (match) => toBasename(match))
    const max = field === 'stack' ? 4000 : 500
    out[field] = withoutPaths.length > max ? `${withoutPaths.slice(0, max)}…` : withoutPaths
  }
  return out
}

function redactValue(value: unknown, key: string | undefined, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value
  const lowerKey = typeof key === 'string' ? key.toLowerCase() : ''
  if (typeof value === 'string') {
    if (SENSITIVE_KEYS.has(lowerKey) || SENSITIVE_SUFFIX.test(key ?? '')) return '[redacted]'
    if (LENGTH_ONLY_KEYS.has(lowerKey)) return `[length:${value.length}]`
    // data: URI 多为图片/附件的整段 base64，写进日志既无诊断价值，又会撑出
    // MB 级单行日志（实测 8.3MB/行）。统一换成 mime + 长度摘要，作为源头改造
    // 之外的框架层兜底：任何调用点误传封面图/附件内容都不会再造成日志洪水。
    if (value.startsWith('data:')) {
      const semicolon = value.indexOf(';')
      const comma = value.indexOf(',')
      const mimeEnd = semicolon > 5 ? semicolon : comma
      const mime = mimeEnd > 5 ? value.slice(5, mimeEnd) : 'unknown'
      return `[data-uri:${mime};length:${value.length}]`
    }
    // 值形态兜底：即使 key 语义在 params.args 里丢失，绝对路径也不落明文。
    if (ABSOLUTE_PATH.test(value)) return toBasename(value)
    if ((PATH_KEYS.has(lowerKey) || PATH_KEY_LOOSE.test(key ?? '')) && /[\\/]/.test(value)) return toBasename(value)
    return value.length > 200 ? `${value.slice(0, 200)}…` : value
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') return String(value)
  if (value instanceof Error) {
    return redactErrorInfo({ name: value.name, message: value.message, stack: value.stack }, seen)
  }
  if (typeof value === 'object') {
    if (seen.has(value as object)) return '[circular]'
    if (depth >= LOG_LIMITS.maxParamsDepth) return '[truncated]'
    if (lowerKey === 'error' && !Array.isArray(value)) {
      return redactErrorInfo(value as Record<string, unknown>, seen)
    }
    seen.add(value as object)
    const result: unknown = Array.isArray(value)
      ? value.slice(0, 50).map((item) => redactValue(item, undefined, depth + 1, seen))
      : (() => {
          const out: Record<string, unknown> = {}
          for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            if (SENSITIVE_KEYS.has(k.toLowerCase()) || SENSITIVE_SUFFIX.test(k)) {
              out[k] = '[redacted]'
              continue
            }
            out[k] = k.toLowerCase() === 'error' && v && typeof v === 'object' && !Array.isArray(v)
              ? redactErrorInfo(v as Record<string, unknown>, seen)
              : redactValue(v, k, depth + 1, seen)
          }
          return out
        })()
    // 只在递归路径上防环，退出时释放，避免「同一对象被引用两次」被误判为循环引用。
    seen.delete(value as object)
    return result
  }
  return String(value)
}

/** 结构化上下文清洗：脱敏、深度限制、循环引用保护、总体积限制。 */
export function redactParams(params: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!params || typeof params !== 'object') return null
  let cleaned: Record<string, unknown>
  try {
    cleaned = redactValue(params, undefined, 0, new WeakSet<object>()) as Record<string, unknown>
  } catch {
    return { redacted: true, reason: 'redact-failed' }
  }
  const size = (() => { try { return JSON.stringify(cleaned)?.length ?? 0 } catch { return 0 } })()
  if (size > LOG_LIMITS.maxParamsBytes) {
    const slim: Record<string, unknown> = { truncated: true, originalBytes: size }
    for (const [k, v] of Object.entries(cleaned)) {
      slim[k] = v !== null && typeof v === 'object' ? '[truncated]' : v
    }
    return slim
  }
  return cleaned
}
