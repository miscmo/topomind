/**
 * 主进程侧的图片附件解析（纯函数，无 import，可被门禁打包真跑）。
 *
 * 渲染层传来的附件是 data URL 形式；这里统一做「格式 / 大小 / 数量」三道闸，
 * 再转成 pi 的 `ImageContent`（`{ type:'image', data, mimeType }`）。
 *
 * 为什么主进程还要再校验一遍：渲染层的校验只是为了给用户即时反馈，
 * 真正进请求体的东西必须由主进程自己把住 —— 任何一端放宽都不该让超限图片进模型。
 */

/** 与渲染层同源的上限；两处各自声明，门禁双向比对。 */
export const MAX_IMAGES = 4
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const ALLOWED_IMAGE_MIME = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

const DATA_URL_PREFIX = /^data:(image\/[a-z0-9.+-]+);base64,/

/**
 * @param {unknown} raw 渲染层传来的附件数组
 * @returns {{ ok: true, images: Array<{ type: 'image', data: string, mimeType: string }> } | { ok: false, message: string }}
 */
export function parseImageAttachments(raw) {
  if (raw === undefined || raw === null) return { ok: true, images: [] }
  if (!Array.isArray(raw)) return { ok: false, message: '图片附件格式不正确' }
  if (raw.length > MAX_IMAGES) return { ok: false, message: `一条消息最多带 ${MAX_IMAGES} 张图片` }
  /** @type {Array<{ type: 'image', data: string, mimeType: string }>} */
  const images = []
  for (const item of raw) {
    const dataUrl = item && typeof item === 'object' ? item.dataUrl : null
    if (typeof dataUrl !== 'string') return { ok: false, message: '图片附件缺少内容' }
    const match = DATA_URL_PREFIX.exec(dataUrl)
    if (!match) return { ok: false, message: '图片附件必须是 data:image/*;base64 形式' }
    const mimeType = match[1]
    if (!ALLOWED_IMAGE_MIME.includes(mimeType)) {
      return { ok: false, message: `不支持的图片格式：${mimeType}` }
    }
    const data = dataUrl.slice(match[0].length)
    if (!data || /[^A-Za-z0-9+/=]/.test(data)) return { ok: false, message: '图片内容不是合法的 base64' }
    const bytes = Math.floor((data.length * 3) / 4)
    if (bytes > MAX_IMAGE_BYTES) return { ok: false, message: '图片过大' }
    images.push({ type: 'image', data, mimeType })
  }
  return { ok: true, images }
}
