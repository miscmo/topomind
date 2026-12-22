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
 *    只重建变化的源文件，倒排表按源增量替换，删除的源文件自动裁掉；
 *  - 索引损坏 / 版本不符 / 结构异常一律全量重建自愈，任何失败都降级返回，
 *    绝不阻断本地功能（离线基线）；
 *  - 不引 embedding / 向量库 / 远程 rerank 服务 / native 模块，纯 JS；
 *    P2-2 的「重排」是候选池上的**本地特征重排**（覆盖率 / 整句命中 / 位置），不打模型；
 *  - 中文 `Intl.Segmenter` 分词 + bigram 兜底，简化 BM25 + 标题加权 + 一跳图邻居加权；
 *  - 不记正文日志、不发起任何网络请求（不得出现任何网络请求调用）。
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
import { readJsonSafe, writeJsonAtomic, writeJsonAtomicAsync } from './ai-index-service.parts/io.js';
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
  scanSourceFilesFast,
  updatePostings,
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

/** 低于该源数量的索引走同步落盘（门禁夹具 / 小型工作区）；大索引改后台分片异步写。 */
const ASYNC_WRITE_MIN_SOURCES = 128;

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
  // P0-5 常驻索引：首次构建后留在进程内，以数据版本戳（PRAGMA data_version +
  // total_changes）做 0.01ms 级变更探测；未变更时 query 直接复用常驻 index/postings，
  // 跳过读盘解析、目录扫描、图指纹与写盘。变更时增量替换脏源与倒排，不整体重建。
  let resident = null
  // 最近一次确认落盘（同步写成功 / 异步写完成）对应的代次；generation > 该值表示内存有未落盘变更。
  let persistedGeneration = 0
  // 单飞异步写盘：大索引用分片写（临时文件 + rename），期间索引更新走写时复制（COW），
  // 旧快照保持不可变供异步序列化器安全读取；写盘失败不影响查询，下次查询重试自愈。
  let pendingWrite = null
  let writeSequence = 0
  // 块标签展示缓存：命中源文档解析出的块区间只用于展示，按 source 签名复用（最多 128 篇）。
  let blockSpanCache = new Map()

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

  function resolveGraphInfo(workDir) {
    const kbsDir = path.join(workDir, 'kbs');
    let key = null;
    // 优先用便宜的图修订戳（不扫全量节点名/边）；只覆盖图相关表的虚拟 fs 实现仍可回退指纹。
    if (typeof fs.graphRevision === 'function') {
      try {
        const revision = fs.graphRevision();
        if (typeof revision === 'string' && revision) key = `${workDir}|rev:${revision}`;
      } catch {
        key = null;
      }
    }
    if (!key && typeof fs.graphFingerprint === 'function') {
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

  /** 虚拟 fs 数据版本戳；真实 fs（门禁夹具）没有该方法时返回 null，走每轮扫描路径。 */
  function readRevision() {
    if (typeof fs.dataRevision !== 'function') return null;
    try {
      const value = fs.dataRevision();
      return typeof value === 'string' && value ? value : null;
    } catch {
      return null;
    }
  }

  function canWriteAsync() {
    return typeof fs.open === 'function' && typeof fs.write === 'function'
      && typeof fs.close === 'function' && typeof fs.rename === 'function';
  }

  /** 按 sources 键插入序分配稳定源序号（新源追加在末尾，与 Object.keys 顺序一致）。 */
  function buildOrdinals(sources) {
    const ordinals = new Map();
    let next = 0;
    for (const key of Object.keys(sources)) ordinals.set(key, next++);
    return { ordinals, nextOrdinal: next };
  }

  /** 丢弃常驻索引（工作区切换 / 索引文件被外部改写），同时取消未完成的异步写盘。 */
  function discardResident() {
    if (pendingWrite) {
      pendingWrite.cancelled = true;
      pendingWrite = null;
    }
    resident = null;
    persistedGeneration = 0;
  }

  function writeIndexSync(state) {
    const target = indexPath();
    const snapshot = state.index;
    try {
      writeJsonAtomic(fs, path, target, snapshot);
      const signature = statSignature(target);
      parsedIndexCache = { filePath: target, signature, index: snapshot };
      state.diskSignature = signature;
      if (state === resident) persistedGeneration = Math.max(persistedGeneration, state.generation);
      return true;
    } catch {
      // 只写派生目录失败不应阻断问答：保留内存索引与未落盘标记，下次查询重试自愈。
      return false;
    }
  }

  function schedulePersist(state) {
    if (!state || state !== resident) return;
    if (pendingWrite) return;
    if (state.generation <= persistedGeneration) return;
    const sourceCount = Object.keys(state.index.sources).length;
    if (sourceCount < ASYNC_WRITE_MIN_SOURCES || !canWriteAsync()) {
      writeIndexSync(state);
      return;
    }
    const target = indexPath();
    const snapshot = state.index;
    const token = ++writeSequence;
    const entry = {
      token, snapshot, generation: state.generation, target,
      workDir: state.workDir, cancelled: false,
    };
    pendingWrite = entry;
    writeJsonAtomicAsync(fs, path, target, snapshot, (error) => {
      if (pendingWrite !== entry) return;
      pendingWrite = null;
      if (!error) {
        const signature = statSignature(target);
        parsedIndexCache = { filePath: target, signature, index: snapshot };
        if (resident && resident.workDir === entry.workDir) resident.diskSignature = signature;
        persistedGeneration = Math.max(persistedGeneration, entry.generation);
      }
      // 写盘期间索引又推进了：成功后继续把最新快照落盘；失败留待下次查询重试自愈。
      if (!error && resident && resident.generation > persistedGeneration) schedulePersist(resident);
    }, {
      tempPath: `${target}.${process.pid}.${token}.tmp`,
      shouldCommit: () => pendingWrite === entry && !entry.cancelled,
    });
  }

  /** 惰性增量重建；返回 null 表示索引服务暂不可用（调用方降级，不抛错）。 */
  function ensureIndex() {
    const workDir = String(getWorkDir() || '').trim();
    if (!workDir || !fs.existsSync(workDir)) return null;
    const target = indexPath();
    const diskSignature = statSignature(target);
    const revision = readRevision();

    if (resident && (resident.workDir !== workDir || resident.diskSignature !== diskSignature)) {
      discardResident();
    }

    // P0-5 热路径：数据版本戳未变且索引文件未被外部改写 → 直接复用常驻索引。
    if (resident && revision !== null && resident.revision === revision) {
      if (resident.generation > persistedGeneration && !pendingWrite) schedulePersist(resident);
      return { index: resident.index, created: false, rebuilt: 0, removed: 0 };
    }

    const previousResident = resident;
    let index;
    let created = false;
    if (previousResident) {
      index = previousResident.index;
    } else {
      const loaded = loadIndex();
      if (loaded) {
        index = loaded;
      } else {
        index = { version: AI_INDEX_VERSION, sources: {}, postings: {}, graph: {} };
        created = true;
      }
    }

    // P5-r：节点改名不会改变文档 stat 签名，图元信息必须保证反映最新图（指纹变化即重算，
    // 缓存命中说明图内容未变）。只更新内存，不因这个纯展示字段触发额外写盘。
    const graphInfo = resolveGraphInfo(workDir);
    let files = null;
    let scanDigest = previousResident ? previousResident.scanDigest : null;
    if (typeof fs.listIndexDocs === 'function') {
      const fast = scanSourceFilesFast(fs, path, workDir, graphInfo, index.sources, { withLengths: false });
      if (fast) {
        files = fast.entries;
        scanDigest = fast.digest;
      }
    }
    // 极少数绕过 updated_at 的正文直改兜底：全部 live 文档元数据摘要与图信息都没变、
    // 但数据版本戳变了 → 用带 LENGTH(content_json) 的精确枚举复核（仅此路径付该成本）。
    if (files && previousResident && revision !== null && revision !== previousResident.revision
      && typeof scanDigest === 'string' && scanDigest === previousResident.scanDigest
      && graphInfo === previousResident.index.graph) {
      const full = scanSourceFilesFast(fs, path, workDir, graphInfo, index.sources, { withLengths: true });
      if (full) {
        files = full.entries;
        scanDigest = full.digest;
      }
    }
    if (!files) files = scanSourceFiles(fs, path, workDir, graphInfo);

    const seen = new Set();
    let rebuilt = 0;
    let removed = 0;
    let sources = index.sources;
    let sourcesCloned = false;
    const changes = [];
    const cloneSources = () => {
      if (sourcesCloned) return sources;
      sources = { ...index.sources };
      sourcesCloned = true;
      return sources;
    };
    for (const entry of files) {
      seen.add(entry.sourceKey);
      const previous = sources[entry.sourceKey];
      if (previous && previous.signature === entry.signature && Array.isArray(previous.chunks)) continue;
      const built = buildSource(fs, entry, previous || null);
      if (!built) continue;
      cloneSources()[entry.sourceKey] = built;
      changes.push({ key: entry.sourceKey, previous: previous || null, next: built });
      rebuilt += 1;
    }
    for (const key of Object.keys(index.sources)) {
      if (seen.has(key)) continue;
      cloneSources();
      delete sources[key];
      changes.push({ key, previous: index.sources[key], next: null });
      removed += 1;
    }

    // 稳定源序号表：续用常驻表，新键追加到末尾（与 index.sources 键顺序一致）。
    let ordinals;
    let nextOrdinal;
    if (previousResident) {
      ordinals = previousResident.ordinals;
      nextOrdinal = previousResident.nextOrdinal;
    } else {
      const fresh = buildOrdinals(index.sources);
      ordinals = fresh.ordinals;
      nextOrdinal = fresh.nextOrdinal;
    }
    for (const key of Object.keys(sources)) {
      if (!ordinals.has(key)) ordinals.set(key, nextOrdinal++);
    }
    for (const change of changes) {
      if (!change.next) ordinals.delete(change.key);
    }

    const dirtyNow = created || rebuilt > 0 || removed > 0;
    const graphChanged = index.graph !== graphInfo;
    let nextIndex = index;
    if (dirtyNow) {
      let nextPostings;
      if (created) {
        const fresh = buildOrdinals(sources);
        ordinals = fresh.ordinals;
        nextOrdinal = fresh.nextOrdinal;
        nextPostings = buildPostings(sources);
      } else {
        // 无进行中的异步写盘时原地更新倒排（省去万级 term 对象整体浅拷贝）；
        // 写盘期间旧快照不可变，改用复制模式。原地修改前丢弃共享旧 postings 的解析缓存。
        const mutatePostings = !pendingWrite;
        if (mutatePostings) parsedIndexCache = null;
        nextPostings = updatePostings(index.postings, changes, (key) => ordinals.get(key) ?? 0, { mutate: mutatePostings });
      }
      nextIndex = {
        ...index,
        sources: sourcesCloned || created ? sources : index.sources,
        postings: nextPostings,
        graph: graphInfo,
        version: AI_INDEX_VERSION,
        generatedAt: now(),
      };
    } else if (graphChanged) {
      // 写时复制顶层对象：异步写盘期间旧索引快照保持不可变。
      nextIndex = { ...index, graph: graphInfo };
    }

    const baseGeneration = previousResident ? previousResident.generation : 0;
    const nextResident = {
      workDir,
      index: nextIndex,
      ordinals,
      nextOrdinal,
      generation: dirtyNow ? baseGeneration + 1 : baseGeneration,
      revision,
      scanDigest,
      diskSignature,
    };
    resident = nextResident;
    if (!previousResident) persistedGeneration = 0;
    if (dirtyNow) {
      const sourceCount = Object.keys(nextIndex.sources).length;
      const forceSync = created || sourceCount < ASYNC_WRITE_MIN_SOURCES || !canWriteAsync();
      if (!pendingWrite) {
        if (forceSync) writeIndexSync(nextResident);
        else schedulePersist(nextResident);
      }
    } else if (nextResident.generation > persistedGeneration && !pendingWrite) {
      schedulePersist(nextResident);
    }
    return { index: nextIndex, created, rebuilt, removed };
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
    const blockSpanBySource = new Map();
    const blockLabelOf = (sourceKey, source, chunk) => {
      if (!blockSpanBySource.has(sourceKey)) {
        const spanKey = `${sourceKey}\u0000${source.signature ?? ''}`;
        let spans = blockSpanCache.get(spanKey);
        if (spans === undefined) {
          const content = readJsonSafe(fs, path.resolve(workDir, sourceKey));
          spans = content
            ? extractBlockSpans(content, source.type, String(source.title ?? '').length + 1)
            : [];
          if (blockSpanCache.size >= 128) blockSpanCache.clear();
          blockSpanCache.set(spanKey, spans);
        }
        blockSpanBySource.set(sourceKey, spans);
      }
      return findBlockLabel(chunk.start, chunk.end, blockSpanBySource.get(sourceKey));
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
