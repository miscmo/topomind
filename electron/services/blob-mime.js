/**
 * `local-file://tm-blob` 的 Content-Type 判定。
 *
 * 远程存储的本地回源缓存按 `blob_key` 落盘；v3 key（`v3/<uuid>`）没有扩展名，
 * 不能靠路径猜类型。这里优先按文件头魔数识别常见媒体，其次用 key 扩展名兜底，
 * 最后回退 `application/octet-stream`。纯函数无 IO，协议层读头部字节后调用。
 */

/** @type {Record<string, string>} */
const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.zip': 'application/zip',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

/** @param {Buffer} head @param {number} offset @param {number} length */
function asciiAt(head, offset, length) {
  if (head.length < offset + length) return '';
  return head.subarray(offset, offset + length).toString('latin1');
}

/** @param {Buffer} head @param {number[]} bytes */
function startsWithBytes(head, bytes) {
  if (head.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (head[i] !== bytes[i]) return false;
  }
  return true;
}

/** @param {Buffer} head @returns {string | null} */
function sniffByMagic(head) {
  if (!head.length) return null;
  if (startsWithBytes(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWithBytes(head, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (asciiAt(head, 0, 6) === 'GIF87a' || asciiAt(head, 0, 6) === 'GIF89a') return 'image/gif';
  if (asciiAt(head, 0, 4) === 'RIFF') {
    const form = asciiAt(head, 8, 4);
    if (form === 'WEBP') return 'image/webp';
    if (form === 'WAVE') return 'audio/wav';
    if (form === 'AVI ') return 'video/x-msvideo';
  }
  if (startsWithBytes(head, [0x00, 0x00, 0x01, 0x00])) return 'image/x-icon';
  if (asciiAt(head, 0, 5) === '%PDF-') return 'application/pdf';
  if (asciiAt(head, 0, 4) === 'OggS') return 'audio/ogg';
  if (asciiAt(head, 0, 4) === 'fLaC') return 'audio/flac';
  if (startsWithBytes(head, [0x1a, 0x45, 0xdf, 0xa3])) return 'video/webm';
  if (asciiAt(head, 4, 4) === 'ftyp') {
    const brand = asciiAt(head, 8, 4).trim().toLowerCase();
    if (brand === 'qt') return 'video/quicktime';
    if (brand === 'm4a' || brand === 'm4b') return 'audio/mp4';
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand.startsWith('hei') || brand.startsWith('mif') || brand === 'msf1') return 'image/heic';
    return 'video/mp4';
  }
  if (asciiAt(head, 0, 3) === 'ID3') return 'audio/mpeg';
  if (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return 'audio/mpeg';
  if (startsWithBytes(head, [0x50, 0x4b, 0x03, 0x04])) return 'application/zip';
  const textHead = head.subarray(0, 512).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (textHead.startsWith('<svg') || (textHead.startsWith('<?xml') && textHead.includes('<svg'))) {
    return 'image/svg+xml';
  }
  return null;
}

/** @param {string} key @returns {string | null} */
export function mimeTypeFromKey(key) {
  const raw = String(key ?? '').trim();
  const lastSegment = raw.split('/').pop() || '';
  const dot = lastSegment.lastIndexOf('.');
  if (dot <= 0) return null;
  const ext = lastSegment.slice(dot).toLowerCase();
  return MIME_BY_EXT[ext] || null;
}

/**
 * 判定缓存 blob 的 Content-Type：魔数优先，key 扩展名兜底。
 * @param {Buffer | Uint8Array} head 文件头部若干字节（建议 >= 512）
 * @param {string} key 业务存储 key（用于扩展名兜底）
 * @returns {string}
 */
export function sniffBlobMimeType(head, key) {
  const buffer = Buffer.isBuffer(head) ? head : Buffer.from(head.buffer, head.byteOffset, head.byteLength);
  return sniffByMagic(buffer) || mimeTypeFromKey(key) || 'application/octet-stream';
}
