/**
 * ai-index-service 伴生模块 · 注入式 fs / path 的底层读写与文件名安全。
 */
import nodePath from 'path';
import { isPlainObject } from './constants.js';

export function toPosix(value) {
  return String(value ?? '').split(nodePath.sep).join('/').replace(/\\/g, '/');
}

export function readJsonSafe(fs, filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeJsonAtomic(fs, path, filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(value)}\n`, 'utf8');
  fs.renameSync(tempPath, filePath);
}

export function signatureOf(stat) {
  return `${Math.round(stat?.mtimeMs ?? 0)}:${stat?.size ?? 0}`;
}

/** 逐码点判断 ASCII 控制字符（避开正则控制字符类的 no-control-regex 告警）。 */
export function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) <= 0x1f) return true;
  }
  return false;
}

/** 把 ASCII 控制字符替换为空格；等价于 replace(/[\u0000-\u001f]/g, ' ')。 */
export function replaceControlCharsWithSpace(value) {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    out += value.charCodeAt(i) <= 0x1f ? ' ' : value[i];
  }
  return out;
}

export function safeFileName(value, extension) {
  const name = String(value ?? '').replace(/\\/g, '/').split('/').pop() || '';
  if (!name.endsWith(extension) || name.includes('..') || hasControlChar(name)) return '';
  return name;
}
