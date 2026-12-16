/**
 * 图片附件的纯校验层（P1-2 多模态输入）。
 *
 * 边界：
 *  - 纯函数，无 import、无 IO、无 React —— 门禁可打包真跑；
 *  - 只做「能不能收 / 多大 / 什么格式」的判定，读取文件由调用方用 FileReader 完成；
 *  - 附件只在内存里流转：进请求体、进用户气泡预览，**不落盘、不写 localStorage、
 *    不进日志**（项目有 base64 撑爆 localStorage 的历史教训）。
 */

/** 单条消息最多带几张图。再多模型也看不过来，还容易把上下文顶爆。 */
export const MAX_IMAGE_ATTACHMENTS = 4
/** 单张上限 5 MB（按 base64 前的原始字节算）。 */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
/** 只收静态 / 常见动图格式；SVG 可以内嵌脚本，一律不收。 */
export const ALLOWED_IMAGE_MIME: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

export interface ImageAttachment {
  /** 渲染层用的稳定 id（不是模型看到的字段）。 */
  id: string
  name: string
  mimeType: string
  /** 形如 data:image/png;base64,... */
  dataUrl: string
}

export interface ImageFileLike {
  name: string
  type: string
  size: number
}

/** 校验一个待读取的文件；通过返回 null，否则返回给用户看的原因。 */
export function validateImageFile(file: ImageFileLike): string | null {
  if (!ALLOWED_IMAGE_MIME.includes(file.type)) {
    return `不支持的图片格式：${file.type || '未知'}（仅支持 PNG / JPEG / WebP / GIF）`
  }
  if (file.size <= 0) return '图片内容为空'
  if (file.size > MAX_IMAGE_BYTES) {
    return `图片过大：${(file.size / 1024 / 1024).toFixed(1)} MB（单张上限 ${MAX_IMAGE_BYTES / 1024 / 1024} MB）`
  }
  return null
}

/** 校验数量上限；通过返回 null。 */
export function validateAttachmentCount(current: number, incoming: number): string | null {
  if (current + incoming > MAX_IMAGE_ATTACHMENTS) {
    return `一条消息最多带 ${MAX_IMAGE_ATTACHMENTS} 张图片`
  }
  return null
}

const DATA_URL_PREFIX = /^data:(image\/[a-z0-9.+-]+);base64,/

export interface ParsedDataUrl {
  mimeType: string
  /** 不含前缀的 base64 正文。 */
  data: string
  /** 按 base64 长度反推的原始字节数。 */
  bytes: number
}

/**
 * 解析并校验 data URL。
 *
 * 只接受 `data:image/xxx;base64,` 形式：其它前缀（尤其是 `data:image/svg+xml`，
 * 它可以内嵌脚本）一律拒绝，避免把可执行内容塞进请求体。
 */
export function parseImageDataUrl(dataUrl: unknown): ParsedDataUrl | null {
  if (typeof dataUrl !== 'string') return null
  const match = DATA_URL_PREFIX.exec(dataUrl)
  if (!match) return null
  const mimeType = match[1]
  if (!ALLOWED_IMAGE_MIME.includes(mimeType)) return null
  const data = dataUrl.slice(match[0].length)
  if (!data || /[^A-Za-z0-9+/=]/.test(data)) return null
  const bytes = Math.floor((data.length * 3) / 4)
  if (bytes > MAX_IMAGE_BYTES) return null
  return { mimeType, data, bytes }
}
