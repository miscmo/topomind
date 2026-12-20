/**
 * 主进程侧的统一资源引用校验（纯函数，无 import，可被门禁打包真跑）。
 *
 * Phase 3（§5.5）：渲染层随 `pi:agent:start` 下发 `resources` 元数据，这里按白名单
 * 收敛并剔除任何正文载荷（`dataUrl` / `text` / 未知字段），保证：
 *  - 文件内容与图片字节永远不会经 resources 字段进入 run 对象、日志或事件表（C10）；
 *  - 非法资源（未知 kind / storage / injection、超量、缺 refId）直接拒绝，与图片附件
 *    同样在建 run 之前把关，绝不留下一个空跑的任务。
 */

/** 与渲染层 resourceRefs.MAX_RESOURCES 同源；两处各自声明，门禁双向比对。 */
export const MAX_RESOURCES = 16
const MAX_ID = 128
const MAX_REF_ID = 200
const MAX_LABEL = 120
const MAX_MIME = 80
const MAX_TOKEN = 32

const KINDS = new Set(['image', 'file', 'document', 'node', 'block', 'room', 'url', 'selection', 'skill'])
const STORAGES = new Set(['memory', 'workspace', 'cos'])
const INJECTIONS = new Set(['inline_text', 'image', 'ref_only'])

/** @param {unknown} raw @returns {string} */
function stripControlChars(raw) {
  if (typeof raw !== 'string') return ''
  let result = ''
  for (const char of raw) {
    const code = char.charCodeAt(0)
    if (code < 32 || code === 127) continue
    result += char
  }
  return result
}

/** @param {unknown} raw @param {number} max @returns {string} */
function shortText(raw, max) {
  return stripControlChars(raw).trim().slice(0, max)
}

/**
 * @typedef {{
 *   id: string,
 *   kind: string,
 *   refId: string,
 *   label: string,
 *   mime?: string,
 *   bytes?: number,
 *   storage: string,
 *   injection?: string,
 * }} PiResourceMeta
 */

/**
 * @param {unknown} raw 渲染层传来的 resources 数组
 * @returns {{ ok: true, resources: PiResourceMeta[] } | { ok: false, message: string }}
 */
export function normalizeResourceRefs(raw) {
  if (raw === undefined || raw === null) return { ok: true, resources: [] }
  if (!Array.isArray(raw)) return { ok: false, message: '资源引用格式不正确' }
  if (raw.length > MAX_RESOURCES) return { ok: false, message: `一条消息最多带 ${MAX_RESOURCES} 个资源` }
  /** @type {PiResourceMeta[]} */
  const resources = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') return { ok: false, message: '资源引用格式不正确' }
    const kind = shortText(item.kind, MAX_TOKEN)
    const storage = shortText(item.storage, MAX_TOKEN)
    if (!KINDS.has(kind)) return { ok: false, message: `未知资源类型：${kind || '（空）'}` }
    if (!STORAGES.has(storage)) return { ok: false, message: `未知资源存储位置：${storage || '（空）'}` }
    const refId = shortText(item.refId, MAX_REF_ID)
    if (!refId) return { ok: false, message: '资源引用缺少 refId' }
    const id = shortText(item.id, MAX_ID) || refId
    const label = shortText(item.label, MAX_LABEL) || refId
    const mime = shortText(item.mime, MAX_MIME)
    const injection = shortText(item.injection, MAX_TOKEN)
    if (injection && !INJECTIONS.has(injection)) return { ok: false, message: `未知资源注入方式：${injection}` }
    const bytesNum = Number(item.bytes)
    const bytes = Number.isFinite(bytesNum) && bytesNum > 0 ? Math.round(bytesNum) : 0
    // 白名单拷贝：dataUrl / text / 其它任何字段都不进入产物。
    resources.push({
      id,
      kind,
      refId,
      label,
      ...(mime ? { mime } : {}),
      ...(bytes ? { bytes } : {}),
      storage,
      ...(injection ? { injection } : {}),
    })
  }
  return { ok: true, resources }
}
