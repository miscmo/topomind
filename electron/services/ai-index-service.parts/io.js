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
    // 直接读并捕获异常：虚拟 fs 上每次 existsSync 都是一次 SQL 解析，冷扫 800 篇文档
    // 会白付 800 次探测；readFileSync 对缺失路径同样抛 ENOENT，语义等价。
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

/**
 * 异步分片原子写（P0-5）：大索引（几十 MB）在主线程上同步 JSON.stringify +
 * writeFileSync 会阻塞事件循环数百毫秒；这里逐片序列化并异步写入临时文件，
 * 每片之间用 setImmediate 让出事件循环，完成后 rename 原子替换目标文件。
 * 失败时保留原索引文件（临时文件下次覆盖），由调用方在后续查询重试自愈。
 */
export function writeJsonAtomicAsync(fs, path, filePath, value, done, options = {}) {
  let settled = false;
  const finish = (error) => {
    if (settled) return;
    settled = true;
    done(error || null);
  };
  const canCommit = () => typeof options.shouldCommit !== 'function' || options.shouldCommit();
  const tempPath = typeof options.tempPath === 'string' && options.tempPath
    ? options.tempPath
    : `${filePath}.${process.pid}.tmp`;
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    if (typeof fs.open !== 'function' || typeof fs.write !== 'function'
      || typeof fs.close !== 'function' || typeof fs.rename !== 'function') {
      finish(new Error('async fs unsupported'));
      return;
    }
    const discardTemp = (error) => {
      const fail = () => finish(error || new Error('write cancelled'));
      if (typeof fs.unlink === 'function') {
        fs.unlink(tempPath, () => fail());
        return;
      }
      fail();
    };
    const generator = serializeIndexChunks(value, 256 * 1024);
    let fd = null;
    const closeAndFinish = (error) => {
      if (fd == null) {
        if (error) { finish(error); return; }
        if (!canCommit()) { discardTemp(new Error('write cancelled')); return; }
        fs.rename(tempPath, filePath, (renameError) => finish(renameError));
        return;
      }
      const handle = fd;
      fd = null;
      fs.close(handle, (closeError) => {
        if (error || closeError) { discardTemp(error || closeError); return; }
        if (!canCommit()) { discardTemp(new Error('write cancelled')); return; }
        fs.rename(tempPath, filePath, (renameError) => finish(renameError));
      });
    };
    const writeBuffer = (buffer, offset) => {
      fs.write(fd, buffer, offset, buffer.length - offset, null, (writeError, written) => {
        if (writeError) { closeAndFinish(writeError); return; }
        const next = offset + (Number(written) || 0);
        if (next < buffer.length) { writeBuffer(buffer, next); return; }
        setImmediate(pump);
      });
    };
    const pump = () => {
      let step;
      try {
        step = generator.next();
      } catch (error) {
        closeAndFinish(error);
        return;
      }
      if (step.done) { closeAndFinish(null); return; }
      writeBuffer(Buffer.from(step.value, 'utf8'), 0);
    };
    fs.open(tempPath, 'w', (openError, handle) => {
      if (openError) { finish(openError); return; }
      fd = handle;
      pump();
    });
  } catch (error) {
    finish(error);
  }
}

/**
 * 把索引对象按 64KB 左右分片序列化为 JSON 字符串生成器（P0-5）。
 *
 * 输出与 `JSON.stringify(index)` 语义等价（字段顺序 version / sources / postings /
 * graph / generatedAt，末尾补换行），供异步原子写逐片落盘：单次 next() 只处理一个
 * 源条目或一个 term 倒排列表，配合调用方每个事件循环轮次写固定片数，避免在
 * 主线程上同步 stringify + 写 50MB 级派生缓存造成长阻塞。
 */
export function* serializeIndexChunks(index, budget = 64 * 1024) {
  const size = Math.max(4096, Number(budget) || 65536);
  const value = isPlainObject(index) ? index : {};
  const escapedKeys = new Map();
  const quote = (text) => {
    const key = String(text ?? '');
    let quoted = escapedKeys.get(key);
    if (quoted === undefined) {
      quoted = JSON.stringify(key);
      escapedKeys.set(key, quoted);
    }
    return quoted;
  };
  const numberText = (input) => (typeof input === 'number' && Number.isFinite(input) ? String(input) : 'null');
  let buf = `{"version":${JSON.stringify(value.version ?? 1)},"sources":{`;
  const sources = isPlainObject(value.sources) ? value.sources : {};
  const sourceKeys = Object.keys(sources);
  for (let i = 0; i < sourceKeys.length; i += 1) {
    const key = sourceKeys[i];
    buf += `${i > 0 ? ',' : ''}${JSON.stringify(key)}:${JSON.stringify(sources[key] ?? null)}`;
    if (buf.length >= size) {
      yield buf;
      buf = '';
    }
  }
  buf += '},"postings":{';
  const postings = isPlainObject(value.postings) ? value.postings : {};
  const terms = Object.keys(postings);
  let firstTerm = true;
  for (let t = 0; t < terms.length; t += 1) {
    const term = terms[t];
    const list = postings[term];
    if (!Array.isArray(list)) continue;
    buf += `${firstTerm ? '' : ','}${quote(term)}:[`;
    firstTerm = false;
    for (let j = 0; j < list.length; j += 1) {
      const item = list[j];
      if (!Array.isArray(item)) continue;
      buf += `${j > 0 ? ',' : ''}[${quote(item[0])},${numberText(item[1])},${numberText(item[2])}]`;
      if (buf.length >= size) {
        yield buf;
        buf = '';
      }
    }
    buf += ']';
  }
  buf += `},"graph":${JSON.stringify(value.graph ?? {})},"generatedAt":${JSON.stringify(value.generatedAt ?? 0)}}\n`;
  if (buf) yield buf;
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
