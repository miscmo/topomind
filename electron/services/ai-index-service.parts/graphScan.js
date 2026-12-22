/**
 * ai-index-service 伴生模块 · 源文件扫描、源条目构建与查询规范化（含图信息采集）。
 */
import { collectDocsDirs, formatDocumentSource, TOPO_DOCUMENT_MANIFEST } from '../document-id-service.js';
import {
  DEFAULT_TOP_K,
  INDEXABLE_EXTENSIONS,
  INDEXABLE_TYPES,
  MAX_INDEX_FILES,
  MAX_QUESTION_LENGTH,
  MAX_TOP_K,
  SKIP_DIRS,
  isPlainObject,
} from './constants.js';
import { readJsonSafe, safeFileName, signatureOf, toPosix } from './io.js';
import { extractPlainText } from './textExtraction.js';
import { chunkText, termCounts, tokenize } from './search.js';

/** 把房间图的 children / edges 写入 info：邻居名按边表一次建邻接表（O(children + edges)）。 */
function appendRoomGraph(info, roomPath, children, edges) {
  const adjacency = new Map()
  const link = (from, to) => {
    if (!from || !to) return
    const list = adjacency.get(from)
    if (list) list.push(to)
    else adjacency.set(from, [to])
  }
  for (const edge of edges) {
    if (!isPlainObject(edge)) continue
    if (typeof edge.source === 'string' && typeof edge.target === 'string') {
      // 与旧逐边扫描保持同一邻居顺序：source 端取 target、target 端取 source。
      link(edge.source, edge.target)
      link(edge.target, edge.source)
    }
  }
  for (const [key, child] of Object.entries(children)) {
    const cardPath = roomPath ? `${roomPath}/${key}` : key
    const neighborNames = []
    for (const other of adjacency.get(key) || []) {
      const neighbor = children[other]
      const name = isPlainObject(neighbor) ? neighbor.name : ''
      if (typeof name === 'string' && name) neighborNames.push(name.toLowerCase())
    }
    const displayName = String(isPlainObject(child) && child.name ? child.name : key).trim() || key
    info[cardPath] = {
      name: displayName.toLowerCase(),
      /** P5-r：引用展示用的原始节点名，与统一文档树 / 右栏来源同一口径。 */
      displayName,
      neighborNames: [...new Set(neighborNames)].slice(0, 24),
    }
  }
}

/** 读 v1 单文件 / v2 分片的房间图，产出 cardPath → { name, neighborNames }。 */
export function collectGraphInfo(fs, path, kbsDir) {
  const info = {}
  const mergeChildren = (target, raw) => {
    if (!isPlainObject(raw)) return
    if (isPlainObject(raw.children)) Object.assign(target, raw.children)
  }
  // SQLite 虚拟 fs 的增量快路：房间表 + readGraphMeta 直接取图，不再逐目录探测 _graph.json。
  if (typeof fs.listRoomGraphs === 'function') {
    try {
      const rooms = fs.listRoomGraphs(kbsDir)
      if (Array.isArray(rooms)) {
        for (const room of rooms) {
          const raw = room?.meta
          if (!isPlainObject(raw)) continue
          const children = {}
          const edges = []
          mergeChildren(children, raw)
          if (Array.isArray(raw.edges)) edges.push(...raw.edges)
          appendRoomGraph(info, toPosix(String(room.roomPath ?? '')), children, edges)
        }
        return info
      }
    } catch { /* 退化到目录遍历 */ }
  }
  const walk = (dir, depth) => {
    if (depth > 12) return
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return }
    const graphPath = path.join(dir, '_graph.json');
    const raw = readJsonSafe(fs, graphPath);
    if (raw) {
      const children = {};
      const edges = [];
      mergeChildren(children, raw);
      if (Array.isArray(raw.edges)) edges.push(...raw.edges);
      const shardsDir = path.join(dir, '_graph');
      if (raw.version === 2 && fs.existsSync(shardsDir)) {
        let names;
        try { names = fs.readdirSync(shardsDir); } catch { names = []; }
        for (const name of names) {
          if (!/^(nodes|edges)-.*\.json$/.test(name)) continue;
          const shard = readJsonSafe(fs, path.join(shardsDir, name));
          if (!shard) continue;
          if (name.startsWith('nodes-')) mergeChildren(children, shard);
          else if (Array.isArray(shard)) edges.push(...shard);
        }
      }
      const roomPath = toPosix(path.relative(kbsDir, dir));
      appendRoomGraph(info, roomPath, children, edges);
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };
  if (fs.existsSync(kbsDir)) walk(kbsDir, 0);
  return info;
}

/** P5-r：节点显示名。优先取图元信息里的原始名，缺失时回退到 cardPath 末段 id。 */
export function nodeDisplayName(cardPath, graph) {
  if (!cardPath || cardPath === '__ROOT__') return '根节点';
  const info = isPlainObject(graph) ? graph[cardPath] : null;
  const name = isPlainObject(info) && typeof info.displayName === 'string' ? info.displayName.trim() : '';
  return name || cardPath.split('/').filter(Boolean).pop() || cardPath;
}

/** P5-r：面包屑走主进程统一口径（末段换成节点名），与右栏「来源」/ 选择器同源。 */
export function readableBreadcrumb(cardPath, graph) {
  return formatDocumentSource(cardPath, nodeDisplayName(cardPath, graph));
}

/** 枚举全部可索引源文件（不读正文，只取 stat / 标题 / 签名）。 */
export function scanSourceFiles(fs, path, workDir, graph) {
  const kbsDir = path.join(workDir, 'kbs');
  const docsDirs = fs.existsSync(kbsDir) ? collectDocsDirs(fs, path, kbsDir, 24) : [];
  const rootDocs = path.join(workDir, '_docs');
  if (fs.existsSync(path.join(rootDocs, TOPO_DOCUMENT_MANIFEST))) docsDirs.push(rootDocs);
  const found = [];
  for (const docsDir of docsDirs) {
    const manifestPath = path.join(docsDir, TOPO_DOCUMENT_MANIFEST);
    const manifest = readJsonSafe(fs, manifestPath);
    if (!manifest || manifest.version !== 2 || !isPlainObject(manifest.documents)) continue;
    let treeStat;
    try { treeStat = fs.statSync(manifestPath); } catch { continue; }
    const cardPath = path.dirname(docsDir) === workDir
      ? '__ROOT__'
      : toPosix(path.relative(kbsDir, path.dirname(docsDir)));
    const breadcrumb = readableBreadcrumb(cardPath, graph);
    for (const [docId, item] of Object.entries(manifest.documents)) {
      if (!isPlainObject(item) || !INDEXABLE_TYPES.has(item.type)) continue;
      const extension = INDEXABLE_EXTENSIONS[item.type];
      const fileName = safeFileName(item.path, extension);
      if (!fileName) continue;
      const filePath = path.resolve(docsDir, fileName);
      if (path.dirname(filePath) !== path.resolve(docsDir)) continue;
      let stat;
      try { stat = fs.statSync(filePath); } catch { continue; }
      if (!stat.isFile()) continue;
      const title = String(item.title || docId).trim().slice(0, 200) || docId;
      found.push({
        sourceKey: toPosix(path.relative(workDir, filePath)),
        filePath, docId, cardPath, breadcrumb, title, type: item.type,
        signature: `${signatureOf(stat)}:${signatureOf(treeStat)}:${title}`,
      });
      if (found.length >= MAX_INDEX_FILES) return found;
    }
  }
  return found;
}

/**
 * P0-5 快速枚举（仅 SQLite 虚拟 fs）：调用 fs.listIndexDocs 一次轻量查询拿到与
 * scanSourceFiles 同序的文档元数据，合成与虚拟目录扫描完全同形的 entry。
 *
 * 签名格式为 mtime:len:0:0:title：树的 mtime 不再参与（旧目录清单 mtime 会在作用域
 * 内任意文档变动时整体跳变，把整间房的文档全部判脏重建）；枚举本身已包含全部 live
 * 文档，新增 / 删除 / 改名 / 改内容都会反映在行元数据或长度上。
 * 元数据（updated_at / title / 精确复核模式下的 len）未变的行复用旧索引签名
 * （保留旧签名字符串，避免无谓重建与整体重写盘），只对变更行按主键补查 contentLength。
 */
function parseUnsigned(signature, start, end) {
  if (end <= start) return Number.NaN;
  let value = 0;
  for (let i = start; i < end; i += 1) {
    const code = signature.charCodeAt(i);
    if (code < 48 || code > 57) return Number.NaN;
    value = value * 10 + (code - 48);
  }
  return value;
}

function parseSourceSignature(signature) {
  if (typeof signature !== 'string') return null;
  // 手写解析（格式固定 mtime:len:treeMtime:0:title）：避开每轮 800 次正则与回溯。
  const c1 = signature.indexOf(':');
  if (c1 < 0) return null;
  const c2 = signature.indexOf(':', c1 + 1);
  if (c2 < 0) return null;
  const c3 = signature.indexOf(':', c2 + 1);
  if (c3 < 0) return null;
  const c4 = signature.indexOf(':', c3 + 1);
  if (c4 < 0) return null;
  if (signature.slice(c3 + 1, c4) !== '0') return null;
  const mtime = parseUnsigned(signature, 0, c1);
  const len = parseUnsigned(signature, c1 + 1, c2);
  const treeMtime = parseUnsigned(signature, c2 + 1, c3);
  if (Number.isNaN(mtime) || Number.isNaN(len) || Number.isNaN(treeMtime)) return null;
  return { signature, mtime, len, treeMtime, title: signature.slice(c4 + 1) };
}

/** 解析结果按 source 对象缓存：源对象写时复制不可变，跨查询无需重复解析签名。 */
const parsedSignatureCache = new WeakMap();
function parsedSignatureOf(source) {
  if (!source || typeof source !== 'object') return parseSourceSignature(source?.signature);
  let parsed = parsedSignatureCache.get(source);
  if (parsed === undefined) {
    parsed = parseSourceSignature(source.signature);
    parsedSignatureCache.set(source, parsed);
  }
  return parsed;
}

export function scanSourceFilesFast(fs, path, workDir, graph, previousSources, options = {}) {
  if (typeof fs.listIndexDocs !== 'function') return null;
  const withLengths = options.withLengths === true;
  let payload;
  try {
    payload = fs.listIndexDocs(workDir, { withLengths, limit: MAX_INDEX_FILES });
  } catch {
    return null;
  }
  if (!payload || !Array.isArray(payload.docs)) return null;
  const prior = new Map();
  if (previousSources && typeof previousSources === 'object') {
    for (const [key, source] of Object.entries(previousSources)) {
      const parsed = parsedSignatureOf(source);
      if (parsed) prior.set(key, parsed);
    }
  }
  const found = [];
  // 同卡片的文档共用面包屑，避免逐文档重算（按 cardPath 记忆化）。
  const breadcrumbCache = new Map();
  const breadcrumbOf = (cardPath) => {
    let value = breadcrumbCache.get(cardPath);
    if (value === undefined) {
      value = readableBreadcrumb(cardPath, graph);
      breadcrumbCache.set(cardPath, value);
    }
    return value;
  };
  for (const doc of payload.docs) {
    const title = String(doc.title ?? '');
    const mtime = Math.round(Number(doc.updatedAt) || 0);
    const cached = prior.get(doc.sourceKey);
    let signature;
    if (cached && cached.mtime === mtime && cached.title === title
      && (!withLengths || (typeof doc.len === 'number' && cached.len === doc.len))) {
      signature = cached.signature;
    } else {
      let len = null;
      if (withLengths) {
        if (typeof doc.len !== 'number') continue;
        len = doc.len;
      } else if (typeof fs.contentLength === 'function') {
        try { len = fs.contentLength(doc.docId); } catch { len = null; }
      }
      if (typeof len !== 'number') continue;
      signature = `${mtime}:${len}:0:0:${title}`;
    }
    found.push({
      sourceKey: doc.sourceKey,
      filePath: doc.filePath,
      docId: doc.docId,
      cardPath: doc.cardPath,
      breadcrumb: breadcrumbOf(doc.cardPath),
      title,
      type: doc.type,
      signature,
    });
  }
  return { entries: found, digest: typeof payload.digest === 'string' ? payload.digest : null };
}

export function buildSource(fs, entry, /** @type {any} */ previous = null) {
  const content = readJsonSafe(fs, entry.filePath);
  if (!content) return null;
  const text = extractPlainText(content, entry.type);
  const chunks = chunkText(`${entry.title}\n${text}`.trim());
  // 内容签名变化时仍按全量重建口径产出；同一标题下文本与旧源完全一致的 chunk，
  // 其 tokenize + termCounts 结果必然相同，直接复用（常见追加/局部编辑只重算受影响 chunk）。
  const reuse = previous && Array.isArray(previous.chunks) && Array.isArray(previous.terms)
    && previous.title === entry.title && previous.type === entry.type;
  const titleTokens = reuse && Array.isArray(previous.titleTokens)
    ? previous.titleTokens
    : tokenize(entry.title);
  const terms = chunks.map((chunk, index) => {
    if (reuse && previous.chunks[index]?.text === chunk.text && Array.isArray(previous.terms[index])) {
      return previous.terms[index];
    }
    return [...termCounts(tokenize(`${entry.title}\n${chunk.text}`)).entries()];
  });
  return {
    signature: entry.signature,
    docId: entry.docId,
    cardPath: entry.cardPath,
    breadcrumb: entry.breadcrumb,
    title: entry.title,
    type: entry.type,
    textLength: text.length,
    chunks,
    titleTokens,
    terms,
  };
}

/** 从每个 source 的局部 term 表合成全局倒排 term → [sourceKey, chunkIndex, tf]。 */
export function buildPostings(sources) {
  const postings = {};
  for (const [sourceKey, source] of Object.entries(sources)) {
    if (!Array.isArray(source.terms)) continue;
    source.terms.forEach((pairs, chunkIndex) => {
      if (!Array.isArray(pairs)) return;
      for (const [term, tf] of pairs) {
        if (!Array.isArray(postings[term])) postings[term] = [];
        postings[term].push([sourceKey, chunkIndex, tf]);
      }
    });
  }
  return postings;
}

/**
 * P0-5 增量倒排维护：按变更源替换受影响 term 的倒排列表，输出与
 * buildPostings(最新 sources) 逐项等价（包括每个 term 列表的
 * (源在 index.sources 中的插入序, chunkIndex) 顺序）。
 *
 * changes: [{ key, previous, next }]（新增 previous=null，删除 next=null）；
 * ordinalOf(sourceKey)：源的稳定插入序号（新源追加在末尾，删除源空出序号）。
 * 返回全新的 postings 对象，不改动传入的旧对象（供异步写盘安全持有旧快照）。
 */
/** 单个 chunk 的 (term, tf) 列表是否逐项一致（用于跳过未变 chunk 的倒排改动）。 */
function sameChunkTerms(left, right) {
  if (left === right) return true;
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    if (a[0] !== b[0] || a[1] !== b[1]) return false;
  }
  return true;
}

export function updatePostings(postings, changes, ordinalOf, options = {}) {
  // options.mutate：无并发读快照时原地改写传入 postings，省去万级 key 对象整体浅拷贝；
  // 默认仍返回全新对象，不改动旧对象（供异步写盘安全持有旧快照）。
  const mutate = options.mutate === true;
  const next = mutate ? postings : { ...postings };
  if (!Array.isArray(changes) || changes.length === 0) return next;
  const changedKeys = new Set();
  const affected = new Set();
  for (const change of changes) {
    changedKeys.add(change.key);
    const prevTerms = change.previous && Array.isArray(change.previous.terms) ? change.previous.terms : null;
    const nextTerms = change.next && Array.isArray(change.next.terms) ? change.next.terms : null;
    if (!prevTerms && !nextTerms) continue;
    const addChunkTerms = (pairs) => {
      if (!Array.isArray(pairs)) return;
      for (const pair of pairs) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[0]) affected.add(pair[0]);
      }
    };
    // 增量源只把「有变化的 chunk 里出现过的 term」标脏；追加/局部编辑时绝大多数
    // chunk 的 (term, tf) 完全一致，倒排列表无需重排，只重算真正变化的词。
    if (!prevTerms || !nextTerms) {
      if (prevTerms) for (const pairs of prevTerms) addChunkTerms(pairs);
      if (nextTerms) for (const pairs of nextTerms) addChunkTerms(pairs);
      continue;
    }
    const chunkCount = Math.max(prevTerms.length, nextTerms.length);
    for (let i = 0; i < chunkCount; i += 1) {
      const a = prevTerms[i];
      const b = nextTerms[i];
      if (sameChunkTerms(a, b)) continue;
      addChunkTerms(a);
      addChunkTerms(b);
    }
  }
  if (affected.size === 0) return next;
  const orderedNext = [];
  for (const change of changes) {
    const source = change.next;
    if (!source || !Array.isArray(source.terms)) continue;
    const byTerm = new Map();
    source.terms.forEach((pairs, chunkIndex) => {
      if (!Array.isArray(pairs)) return;
      for (const pair of pairs) {
        if (!Array.isArray(pair)) continue;
        const term = pair[0];
        if (!affected.has(term)) continue;
        let list = byTerm.get(term);
        if (!list) {
          list = [];
          byTerm.set(term, list);
        }
        list.push([change.key, chunkIndex, pair[1]]);
      }
    });
    if (byTerm.size > 0) {
      orderedNext.push({ key: change.key, ordinal: Number(ordinalOf(change.key)) || 0, byTerm });
    }
  }
  orderedNext.sort((a, b) => a.ordinal - b.ordinal);
  for (const term of affected) {
    const existing = Array.isArray(postings[term]) ? postings[term] : [];
    const base = [];
    for (const item of existing) {
      if (!Array.isArray(item) || changedKeys.has(item[0])) continue;
      base.push(item);
    }
    const additions = [];
    for (const source of orderedNext) {
      const list = source.byTerm.get(term);
      if (!list) continue;
      for (const item of list) additions.push(item);
    }
    if (base.length === 0 && additions.length === 0) {
      delete next[term];
      continue;
    }
    if (additions.length === 0) {
      next[term] = base;
      continue;
    }
    if (base.length === 0) {
      next[term] = additions;
      continue;
    }
    const merged = new Array(base.length + additions.length);
    let i = 0;
    let j = 0;
    let out = 0;
    while (i < base.length && j < additions.length) {
      const left = base[i];
      const right = additions[j];
      const leftOrdinal = Number(ordinalOf(left[0])) || 0;
      const rightOrdinal = Number(ordinalOf(right[0])) || 0;
      if (leftOrdinal < rightOrdinal
        || (leftOrdinal === rightOrdinal && (Number(left[1]) || 0) <= (Number(right[1]) || 0))) {
        merged[out++] = left;
        i += 1;
      } else {
        merged[out++] = right;
        j += 1;
      }
    }
    while (i < base.length) merged[out++] = base[i++];
    while (j < additions.length) merged[out++] = additions[j++];
    next[term] = merged;
  }
  return next;
}

export function normalizeQuery(raw) {
  const input = isPlainObject(raw) ? raw : {};
  const question = typeof input.question === 'string' ? input.question.trim().slice(0, MAX_QUESTION_LENGTH) : '';
  const scope = ['all', 'kb', 'room'].includes(input.scope) ? input.scope : 'all';
  const roomPath = typeof input.roomPath === 'string' ? input.roomPath.trim().replace(/\\/g, '/').slice(0, 256) : '';
  const topK = Math.min(MAX_TOP_K, Math.max(1, Math.round(Number(input.topK) || DEFAULT_TOP_K)));
  return { question, scope, roomPath, topK };
}

export function inScope(source, query) {
  if (query.scope === 'all') return true;
  const kbRoot = query.roomPath.split('/').filter(Boolean)[0] ?? '';
  if (!kbRoot) return true;
  if (query.scope === 'kb') return source.cardPath.split('/')[0] === kbRoot;
  return source.cardPath === query.roomPath || source.cardPath.startsWith(`${query.roomPath}/`);
}
