/**
 * ai-index-service 伴生模块 · 分块 / 分词 / 本地重排打分（纯函数，无 IO）。
 */
import {
  CHUNK_OVERLAP,
  CHUNK_SIZE,
  MAX_CHUNKS_PER_FILE,
  RERANK_COVERAGE_WEIGHT,
  RERANK_EXACT_WEIGHT,
  RERANK_POSITION_WEIGHT,
  STOP_TERMS,
} from './constants.js';

/** 约 400 字一切、重叠 80 字；尽量在句号 / 换行处断开，charRange 相对抽取全文。 */
export function chunkText(text, size = CHUNK_SIZE, overlap = CHUNK_OVERLAP) {
  const source = String(text ?? '');
  if (!source) return [];
  const chunks = [];
  let start = 0;
  while (start < source.length && chunks.length < MAX_CHUNKS_PER_FILE) {
    let end = Math.min(source.length, start + size);
    if (end < source.length) {
      const slice = source.slice(start, end);
      const breakAt = Math.max(slice.lastIndexOf('\n'), slice.lastIndexOf('。'), slice.lastIndexOf('；'));
      if (breakAt >= Math.floor(size * 0.6)) end = start + breakAt + 1;
    }
    chunks.push({ start, end, text: source.slice(start, end) });
    if (end >= source.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}

/** 分词器复用：Intl.Segmenter 构造代价不低，每次 tokenize 重建会让单篇多 chunk 文档放大到几十 ms。 */
const WORD_SEGMENTER = new Intl.Segmenter('zh-CN', { granularity: 'word' });

/** 中文按词切 + bigram 兜底；ASCII 词整体保留，单字母与标点忽略。 */
export function tokenize(text) {
  const source = String(text ?? '').toLowerCase();
  const terms = new Set();
  for (const item of WORD_SEGMENTER.segment(source)) {
    const word = item.segment.replace(/[^\p{L}\p{N}]/gu, '');
    if (!word) continue;
    if (/^[a-z0-9]+$/.test(word)) {
      if (word.length >= 2 || /\d/.test(word)) terms.add(word);
      continue;
    }
    // 单字中文词一律丢弃（停用词兜底），只保留 >=2 字的词与词内 bigram。
    const chars = [...word];
    if (chars.length < 2 || STOP_TERMS.has(word)) continue;
    terms.add(word);
    for (let i = 0; i + 1 < chars.length; i += 1) {
      const bigram = `${chars[i]}${chars[i + 1]}`;
      if (!STOP_TERMS.has(bigram)) terms.add(bigram);
    }
  }
  return [...terms];
}

export function termCounts(tokens) {
  const counts = new Map();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

/**
 * P2-2 轻量重排打分（纯函数，无模型、无网络）。
 *
 * BM25 只看「词频 + 稀有度」，判断不了「这段是不是真的在讲这个问题」：
 * 一个把查询词各出现一次但彼此无关的长片段，排名可能高于真正对题的短段落。
 * 这里叠三个廉价特征做二次排序：
 *  - coverage：查询词在片段里**按原样子串**出现的比例（比倒排命中更严）；
 *  - exact：整句问题是否原样出现（短问题最强信号）；
 *  - position：命中越靠前越可能是主题句。
 *
 * 权重刻意保守：重排只在 BM25 分数接近时改变名次，不会把低分候选顶到高分前面。
 */
export function rerankScore(chunkText, baseScore, terms, question) {
  const text = String(chunkText ?? '').toLowerCase();
  const base = Number(baseScore) || 0;
  if (!text || base <= 0) return base;
  const list = Array.isArray(terms) ? terms.filter((term) => typeof term === 'string' && term) : [];
  let hits = 0;
  let firstIndex = -1;
  for (const term of list) {
    const at = text.indexOf(term);
    if (at < 0) continue;
    hits += 1;
    if (firstIndex < 0 || at < firstIndex) firstIndex = at;
  }
  if (hits === 0) return base;
  const coverage = list.length > 0 ? hits / list.length : 0;
  const compactQuestion = String(question ?? '').toLowerCase().replace(/\s+/g, '');
  const compactText = text.replace(/\s+/g, '');
  const exact = compactQuestion.length >= 4 && compactText.includes(compactQuestion) ? 1 : 0;
  const position = 1 - Math.min(1, firstIndex / Math.max(1, text.length));
  return base * (1 + RERANK_COVERAGE_WEIGHT * coverage + RERANK_EXACT_WEIGHT * exact)
    + RERANK_POSITION_WEIGHT * position;
}
