/**
 * 日志服务（主进程）· 纯工具伴生模块。
 *
 * 收录不依赖服务可变状态（_logDir / _buffer / 队列 / 缓存）的纯函数：
 * 日期键、短哈希、文本截断、读取兼容匹配与排序、尾部读取。
 * 保留原函数名（_前缀）是为了让门禁脚本按源码文本定位的断言无需改写；
 * 门禁读取 electron/log-service.js 时由 scripts/lib/source-galaxy.mjs 自动拼接本目录。
 */
import fs from 'node:fs';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}(\.\d+)?$/;

function _dateStr(value) {
  const d = value instanceof Date ? value : new Date(value);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/** FNV-1a：工作目录短哈希，不落明文路径（v3 §0.1）。 */
function _hashWorkspace(dir) {
  const value = String(dir || 'fallback').replace(/\\/g, '/').toLowerCase();
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function _newSessionId() {
  return `sess-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function _randomId() {
  return Math.random().toString(36).slice(2, 7).toUpperCase();
}

function _shortString(value, max) {
  if (typeof value !== 'string') return undefined;
  // 控制字符会破坏 JSON Lines 的单行结构；逐码点过滤，避免正则里的控制字符字面量。
  const clean = Array.from(value, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 32 || code === 127 ? ' ' : ch;
  }).join('');
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function _safeJsonSize(value, failBytes) {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8'); } catch { return failBytes + 1; }
}

/** 日期白名单 + 目录穿越校验；非法输入返回 null（绝不拼进 path.join）。 */
function _validateDate(raw) {
  if (raw === undefined || raw === null || raw === '') return _dateStr(new Date());
  const value = String(raw).replace(/\.log$/, '');
  if (!DATE_PATTERN.test(value)) return null;
  return value;
}

function _matches(entry, filters) {
  if (filters.keyword) {
    const lower = String(filters.keyword).toLowerCase();
    // 与 LogList 的前端过滤口径一致：异常内容也必须可搜（v1 的 error 可能是字符串）。
    const errorText = typeof entry.error === 'string' ? entry.error : (entry.error?.message || '');
    const haystack = [entry.message, entry.label, entry.action, entry.module, errorText, JSON.stringify(entry.params ?? '')]
      .filter(Boolean).join(' ').toLowerCase();
    if (!haystack.includes(lower)) return false;
  }
  if (filters.levels && filters.levels.length > 0 && !filters.levels.includes(entry.level)) return false;
  if (filters.actions && filters.actions.length > 0 && !filters.actions.includes(entry.action)) return false;
  if (filters.categories && filters.categories.length > 0 && !filters.categories.includes(entry.category)) return false;
  if (filters.sessionId && entry.sessionId !== filters.sessionId) return false;
  if (filters.traceId && entry.traceId !== filters.traceId) return false;
  if (filters.startTime && entry.timestamp < filters.startTime) return false;
  if (filters.endTime && entry.timestamp > filters.endTime) return false;
  return true;
}

/** 跨类文件按 timestamp + seq 合并；单文件时物理顺序已有序，走流式快速路径。 */
function _sortEntries(entries) {
  return entries.sort((a, b) => {
    const ta = Date.parse(a.timestamp) || 0;
    const tb = Date.parse(b.timestamp) || 0;
    if (ta !== tb) return ta - tb;
    const sa = Number.isFinite(a.seq) ? a.seq : -1000000000 + (a._readOrder ?? 0);
    const sb = Number.isFinite(b.seq) ? b.seq : -1000000000 + (b._readOrder ?? 0);
    if (sa !== sb) return sa - sb;
    return (a._readOrder ?? 0) - (b._readOrder ?? 0);
  });
}

function _hashText(value) {
  let hash = 0x811c9dc5;
  const text = String(value ?? '');
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** 错误指纹：name + 归一化 message + 栈顶业务帧；同类错误聚合，不同消息不误并。 */
function _fingerprint(error) {
  const name = typeof error?.name === 'string' ? error.name : (typeof error === 'string' ? 'Error' : 'Error');
  const rawMessage = typeof error === 'string' ? error : String(error?.message ?? '');
  const message = rawMessage
    .replace(/[a-zA-Z]:[\\/][^\s"']+/g, '<path>')
    .replace(/\b0x[0-9a-f]+\b/gi, '0x0')
    .replace(/\b\d+\b/g, '#')
    .replace(/\s+/g, ' ')
    .slice(0, 200);
  const frames = String(error?.stack ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  const top = frames.find((frame) => !frame.startsWith('Error') && !frame.includes('node:internal')) ?? frames[0] ?? '';
  const frame = top
    .replace(/[a-zA-Z]:[\\/][^\s)]+/g, '<path>')
    .replace(/\b\d+:\d+\b/g, '#')
    .slice(0, 160);
  return `fp-${_hashText(`${name}|${message}|${frame}`)}`;
}

/** 只读文件末尾，避免把 10MB 分片整份读进内存。 */
function _tailFile(file, maxBytes) {
  try {
    const size = fs.statSync(file).size;
    if (size <= 0) return [];
    const length = Math.min(size, maxBytes);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(length);
    try {
      fs.readSync(fd, buf, 0, length, size - length);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buf.toString('utf8').split('\n');
    if (size > length) lines.shift(); // 首行可能被从中间截断
    const out = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* 坏行跳过，不中断恢复 */ }
    }
    return out;
  } catch {
    return [];
  }
}

export {
  DATE_PATTERN,
  _dateStr,
  _hashWorkspace,
  _newSessionId,
  _randomId,
  _shortString,
  _safeJsonSize,
  _validateDate,
  _matches,
  _sortEntries,
  _hashText,
  _fingerprint,
  _tailFile,
};
