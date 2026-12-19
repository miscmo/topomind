/**
 * P3 / D：简版 RAG 正文索引（主进程，纯 ESM，IO 全部可注入）。
 *
 * 设计依据：docs/design/native-ai-agent-design.md §9 / §8 / §4.1。
 * 索引 `.tdoc.json`（BlockNote blocks）与 `.tmind.json`（脑图节点标签）的纯文本；
 * P2-2 起额外索引画板 / 卡片类文档里**人看得见的文字**（`.tsketch.json` 元素文本、
 * `.thtmlcard.json` 的 summary、`.cardspec.json` 组件文案、`.exdraw.json` 元素文本），
 * 源码与资源路径一律不进索引。`.timg.json` / `.tflow.json` 仍沿用「不索引正文」约定。
 * 索引只写 `<workDir>/.topomind/ai-index/documents.json`，**绝不改写任何业务文件**；
 * 业务文件的读一律走注入的 fs/path，便于门禁真跑。
 *
 * 硬约束：
 *  - 首次问答才建索引（query 时惰性 ensureIndex），应用启动不扫描；
 *  - 按源文件 `mtime + size`（并叠加 tree.json 签名与标题）增量重解析，
 *    只重建变化的源文件，倒排表整体重算，删除的源文件自动裁掉；
 *  - 索引损坏 / 版本不符 / 结构异常一律全量重建自愈，任何失败都降级返回，
 *    绝不阻断本地功能（离线基线）；
 *  - 不引 embedding / 向量库 / 远程 rerank 服务 / native 模块，纯 JS；
 *    P2-2 的「重排」是候选池上的**本地特征重排**（覆盖率 / 整句命中 / 位置），不打模型；
 *  - 中文 `Intl.Segmenter` 分词 + bigram 兜底，简化 BM25 + 标题加权 + 一跳图邻居加权；
 *  - 不记正文日志、不发起任何网络请求。
 */
import nodeFs from 'fs';
import nodePath from 'path';
import {
  AI_INDEX_DIR,
  AI_INDEX_FILE,
  AI_INDEX_VERSION,
  MAX_FRAGMENT_LENGTH,
  MAX_RERANK_POOL,
  MIN_QUERY_TERM_COVERAGE,
  RERANK_POOL_MULTIPLIER,
  isPlainObject,
} from './ai-index-service.parts/constants.js';
import { readJsonSafe, writeJsonAtomic } from './ai-index-service.parts/io.js';
import { extractBlockSpans, findBlockLabel } from './ai-index-service.parts/textExtraction.js';
import { rerankScore, tokenize } from './ai-index-service.parts/search.js';
import {
  buildPostings,
  buildSource,
  collectGraphInfo,
  inScope,
  nodeDisplayName,
  normalizeQuery,
  readableBreadcrumb,
  scanSourceFiles,
} from './ai-index-service.parts/graphScan.js';

// 常量 / 文本抽取 / 分块分词重排 / 源文件扫描都在 ./ai-index-service.parts/，
// 入口只保留 createAiIndexService 闭包工厂，并原样重导出公共 API；
// 门禁读取本文件时经 scripts/lib/source-galaxy.mjs 自动拼接伴生模块。
export {
  AI_INDEX_VERSION,
  AI_INDEX_DIR,
  AI_INDEX_FILE,
  CHUNK_SIZE,
  CHUNK_OVERLAP,
  DEFAULT_TOP_K,
  MAX_TOP_K,
  MAX_QUESTION_LENGTH,
  RERANK_POOL_MULTIPLIER,
  MAX_RERANK_POOL,
} from './ai-index-service.parts/constants.js';
export {
  extractPlainText,
  extractBlockSpans,
  findBlockLabel,
} from './ai-index-service.parts/textExtraction.js';
export {
  chunkText,
  tokenize,
  rerankScore,
} from './ai-index-service.parts/search.js';

/**
 * @param {{ getWorkDir: () => string, fs?: object, path?: object, now?: () => number }} deps
 */
export function createAiIndexService({ getWorkDir, fs = nodeFs, path = nodePath, now = () => Date.now() }) {
  // 索引解析缓存：索引 JSON 在万级文档时达 8MB，每次 query 重新 parse 要 100ms+；
  // 以索引文件 stat 签名失效——磁盘被外部改写 / 损坏时仍走原读盘 + 全量重建自愈路径。
  let parsedIndexCache = null
  // 图信息缓存：虚拟 fs 能给出图内容指纹时（SQLite 真源），指纹不变就复用上次采集结果；
  // 真实 fs 没有指纹方法时保持每次重算。图元信息只更新内存，不因展示字段触发写盘。
  let graphInfoCache = null

  function indexPath() {
    return path.join(getWorkDir(), '.topomind', AI_INDEX_DIR, AI_INDEX_FILE);
  }

  function statSignature(target) {
    if (typeof fs.statSync !== 'function') return 'missing';
    try {
      const stat = fs.statSync(target);
      if (!stat) return 'missing';
      return `${Math.round(Number(stat.mtimeMs) || 0)}:${Number(stat.size) || 0}`;
    } catch {
      return 'missing';
    }
  }

  function loadIndex() {
    const target = indexPath();
    const signature = statSignature(target);
    if (signature !== 'missing' && parsedIndexCache
      && parsedIndexCache.filePath === target && parsedIndexCache.signature === signature) {
      return parsedIndexCache.index;
    }
    const raw = readJsonSafe(fs, target);
    if (!raw || raw.version !== AI_INDEX_VERSION
      || !isPlainObject(raw.sources) || !isPlainObject(raw.postings) || !isPlainObject(raw.graph)) {
      parsedIndexCache = null;
      return null;
    }
    parsedIndexCache = { filePath: target, signature, index: raw };
    return raw;
  }

  function rememberIndex(target, index) {
    const signature = statSignature(target);
    parsedIndexCache = signature === 'missing' ? null : { filePath: target, signature, index };
  }

  function resolveGraphInfo(workDir) {
    const kbsDir = path.join(workDir, 'kbs');
    let key = null;
    if (typeof fs.graphFingerprint === 'function') {
      try {
        const fingerprint = fs.graphFingerprint();
        if (typeof fingerprint === 'string' && fingerprint) key = `${workDir}|${fingerprint}`;
      } catch {
        key = null;
      }
    }
    if (key && graphInfoCache && graphInfoCache.key === key) return graphInfoCache.info;
    const info = collectGraphInfo(fs, path, kbsDir);
    if (key) graphInfoCache = { key, info };
    return info;
  }

  /** 惰性增量重建；返回 null 表示索引服务暂不可用（调用方降级，不抛错）。 */
  function ensureIndex() {
    const workDir = String(getWorkDir() || '').trim();
    if (!workDir || !fs.existsSync(workDir)) return null;
    let index = loadIndex();
    const created = !index;
    if (!index) index = { version: AI_INDEX_VERSION, sources: {}, postings: {}, graph: {} };
    // P5-r：节点改名不会改变文档 stat 签名，图元信息必须保证反映最新图（指纹变化即重算，
    // 缓存命中说明图内容未变）。只更新内存，不因这个纯展示字段触发额外写盘。
    const graphInfo = resolveGraphInfo(workDir);
    const files = scanSourceFiles(fs, path, workDir, graphInfo);
    const seen = new Set();
    let rebuilt = 0;
    let removed = 0;
    for (const entry of files) {
      seen.add(entry.sourceKey);
      const previous = index.sources[entry.sourceKey];
      if (previous && previous.signature === entry.signature && Array.isArray(previous.chunks)) continue;
      const built = buildSource(fs, entry);
      if (!built) continue;
      index.sources[entry.sourceKey] = built;
      rebuilt += 1;
    }
    for (const key of Object.keys(index.sources)) {
      if (seen.has(key)) continue;
      delete index.sources[key];
      removed += 1;
    }
    index.graph = graphInfo;
    if (created || rebuilt > 0 || removed > 0) {
      index.postings = buildPostings(index.sources);
      index.version = AI_INDEX_VERSION;
      index.generatedAt = now();
      const target = indexPath();
      try {
        writeJsonAtomic(fs, path, target, index);
        rememberIndex(target, index);
      } catch {
        // 只写派生目录失败不应阻断问答：本次查询仍用内存里的索引继续。
      }
    }
    return { index, created, rebuilt, removed };
  }

  function query(raw) {
    const started = now();
    const queryState = normalizeQuery(raw);
    const meta = {
      created: false, rebuiltSources: 0, removedSources: 0,
      totalSources: 0, totalChunks: 0, scope: queryState.scope,
      tookMs: 0, noHit: false, rerankPool: 0,
    };
    if (!queryState.question) {
      return { ok: false, code: 'invalid_request', message: '问题不能为空', hits: [], meta: { ...meta, tookMs: now() - started } };
    }
    let state;
    try {
      state = ensureIndex();
    } catch {
      return { ok: false, code: 'index_unavailable', message: '本地索引暂不可用，请稍后重试', hits: [], meta: { ...meta, tookMs: now() - started } };
    }
    if (!state) {
      return { ok: false, code: 'index_unavailable', message: '工作目录不可用，无法建立本地索引', hits: [], meta: { ...meta, tookMs: now() - started } };
    }
    const { index, created, rebuilt, removed } = state;
    meta.created = created;
    meta.rebuiltSources = rebuilt;
    meta.removedSources = removed;
    meta.totalSources = Object.keys(index.sources).length;
    const sources = Object.entries(index.sources).filter(([, source]) => inScope(source, queryState));
    const chunksBySource = sources.map(([, source]) => (Array.isArray(source.chunks) ? source.chunks.length : 0));
    const totalChunks = chunksBySource.reduce((sum, count) => sum + count, 0);
    meta.totalChunks = totalChunks;

    const terms = tokenize(queryState.question);
    const scores = new Map();
    const matchedTerms = new Set();
    if (terms.length > 0 && totalChunks > 0) {
      for (const term of terms) {
        const postings = Array.isArray(index.postings[term]) ? index.postings[term] : [];
        const df = new Set(postings.map((item) => `${item[0]}#${item[1]}`)).size;
        if (df === 0) continue;
        matchedTerms.add(term);
        const idf = Math.log(1 + (totalChunks - df + 0.5) / (df + 0.5));
        for (const posting of postings) {
          const [sourceKey, chunkIndex, tf] = posting;
          const source = index.sources[sourceKey];
          if (!source || !inScope(source, queryState)) continue;
          const key = `${sourceKey}#${chunkIndex}`;
          scores.set(key, (scores.get(key) ?? 0) + idf * (Number(tf) / (Number(tf) + 1.2)));
        }
      }
      // 标题加权 + 一跳图邻居标题加权：让「只命中标题 / 关联节点」的文档也能被找到。
      for (const [sourceKey, source] of sources) {
        const titleHits = terms.filter((term) => Array.isArray(source.titleTokens) && source.titleTokens.includes(term)).length;
        const graph = index.graph?.[source.cardPath];
        let graphBoost = 0;
        if (graph) {
          if (terms.some((term) => graph.name.includes(term))) graphBoost += 0.8;
          if (terms.some((term) => graph.neighborNames.some((name) => name.includes(term)))) graphBoost += 0.4;
        }
        const boost = titleHits * 1.6 + graphBoost;
        if (boost <= 0 || !Array.isArray(source.chunks) || source.chunks.length === 0) continue;
        const key = `${sourceKey}#0`;
        scores.set(key, (scores.get(key) ?? 0) + boost);
      }
    }

    const coverage = terms.length > 0 ? matchedTerms.size / terms.length : 0;
    meta.termCoverage = Math.round(coverage * 1000) / 1000;
    // 覆盖率过低时直接判定未命中：不把「只撞上一个通用词」的无关片段交给模型。
    const poolSize = Math.min(MAX_RERANK_POOL, queryState.topK * RERANK_POOL_MULTIPLIER);
    const candidates = coverage < MIN_QUERY_TERM_COVERAGE ? [] : [...scores.entries()]
      .filter(([, score]) => score > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, poolSize);
    // P2-2：候选池上做一次轻量重排（覆盖率 / 整句命中 / 命中位置），再截回 topK。
    meta.rerankPool = candidates.length;
    const ranked = candidates
      .map(([key, baseScore]) => {
        const split = key.lastIndexOf('#');
        const source = index.sources[key.slice(0, split)];
        const chunk = source?.chunks?.[Number(key.slice(split + 1))];
        const text = `${source?.title ?? ''}\n${chunk?.text ?? ''}`;
        return [key, rerankScore(text, baseScore, terms, queryState.question)];
      })
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, queryState.topK);
    // P5-r：块标签 / 节点名都是纯展示字段，按需读源文档，绝不写进倒排索引；
    // 同一 sourceKey 一轮 query 只读一次，读失败降级为空标签，不影响检索。
    const workDir = String(getWorkDir() || '').trim();
    const blockSpanCache = new Map();
    const blockLabelOf = (sourceKey, source, chunk) => {
      if (!blockSpanCache.has(sourceKey)) {
        const content = readJsonSafe(fs, path.resolve(workDir, sourceKey));
        const spans = content
          ? extractBlockSpans(content, source.type, String(source.title ?? '').length + 1)
          : [];
        blockSpanCache.set(sourceKey, spans);
      }
      return findBlockLabel(chunk.start, chunk.end, blockSpanCache.get(sourceKey));
    };
    const hits = ranked.map(([key, score], position) => {
      const split = key.lastIndexOf('#');
      const sourceKey = key.slice(0, split);
      const chunkIndex = Number(key.slice(split + 1));
      const source = index.sources[sourceKey];
      const chunk = source.chunks[chunkIndex] ?? { start: 0, end: 0, text: '' };
      const text = String(chunk.text).slice(0, MAX_FRAGMENT_LENGTH);
      return {
        ref: position + 1,
        docId: source.docId,
        cardPath: source.cardPath,
        title: source.title,
        breadcrumb: readableBreadcrumb(source.cardPath, index.graph),
        /** 所属节点的可读名，供回答里的 [ref:i] 直接展示给用户。 */
        nodeName: nodeDisplayName(source.cardPath, index.graph),
        /** 命中片段落在哪个块（类型 + 首句），供引用来源清单展示。 */
        blockLabel: blockLabelOf(sourceKey, source, chunk),
        snippet: text.replace(/\s+/g, ' ').trim().slice(0, 80),
        charRange: [chunk.start, chunk.end],
        text,
        score: Math.round(score * 1000) / 1000,
      };
    });
    meta.noHit = hits.length === 0;
    meta.tookMs = Math.max(0, now() - started);
    return { ok: true, hits, meta };
  }

  /** 设置页 / 诊断用：不建索引，只回报当前索引文件的统计。 */
  function stats() {
    const index = loadIndex();
    if (!index) return { built: false, sources: 0, chunks: 0 };
    const chunks = Object.values(index.sources)
      .reduce((sum, source) => sum + (Array.isArray(source.chunks) ? source.chunks.length : 0), 0);
    return { built: true, sources: Object.keys(index.sources).length, chunks, generatedAt: index.generatedAt ?? 0 };
  }

  return { query, stats, ensureIndex };
}

export default createAiIndexService;
