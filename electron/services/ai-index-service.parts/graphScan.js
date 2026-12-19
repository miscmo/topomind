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

export function buildSource(fs, entry) {
  const content = readJsonSafe(fs, entry.filePath);
  if (!content) return null;
  const text = extractPlainText(content, entry.type);
  const chunks = chunkText(`${entry.title}\n${text}`.trim());
  return {
    signature: entry.signature,
    docId: entry.docId,
    cardPath: entry.cardPath,
    breadcrumb: entry.breadcrumb,
    title: entry.title,
    type: entry.type,
    textLength: text.length,
    chunks,
    titleTokens: tokenize(entry.title),
    terms: chunks.map((chunk) => [...termCounts(tokenize(`${entry.title}\n${chunk.text}`)).entries()]),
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
