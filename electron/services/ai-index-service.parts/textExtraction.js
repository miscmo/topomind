/**
 * ai-index-service 伴生模块 · 正文纯文本抽取（按文档类型抽「人看得见的文字」）。
 */
import {
  CONTAINER_TEXT_KEYS,
  MAX_TEXT_LENGTH,
  TEXT_KEYS,
  isPlainObject,
} from './constants.js';
import { replaceControlCharsWithSpace } from './io.js';

/** 从 BlockNote 块 / 脑图节点里递归抽纯文本，跳过 base64 与超长串。 */
export function visitText(node, depth) {
  if (node == null || depth > 14) return '';
  if (typeof node === 'string') {
    const value = node.trim();
    if (!value || value.startsWith('data:')) return '';
    return replaceControlCharsWithSpace(value).slice(0, 4000);
  }
  if (typeof node !== 'object') return '';
  if (Array.isArray(node)) {
    return node.map((item) => visitText(item, depth + 1)).filter(Boolean).join('\n');
  }
  const parts = [];
  for (const [key, value] of Object.entries(node)) {
    if (!TEXT_KEYS.has(key)) continue;
    if (key === 'props' && isPlainObject(value)) {
      for (const [propKey, propValue] of Object.entries(value)) {
        if (TEXT_KEYS.has(propKey)) parts.push(visitText(propValue, depth + 1));
      }
    } else {
      parts.push(visitText(value, depth + 1));
    }
  }
  return parts.filter(Boolean).join('\n');
}

export function extractPlainText(content, type) {
  if (!isPlainObject(content)) return '';
  const raw = textPieces(content, type).join('\n');
  return raw.slice(0, MAX_TEXT_LENGTH).trim();
}

/** 清洗单段文本：丢弃 data: / 空串 / 控制字符，并限长。 */
function cleanText(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || text.startsWith('data:')) return '';
  return replaceControlCharsWithSpace(text).slice(0, 4000);
}

/** 容器组件 props 里的人可见文案；数组（表头 / 表格行）逐格展开。 */
function pickContainerText(props) {
  if (!isPlainObject(props)) return [];
  const parts = [];
  for (const [key, value] of Object.entries(props)) {
    if (!CONTAINER_TEXT_KEYS.has(key)) continue;
    if (typeof value === 'string') {
      const text = cleanText(value);
      if (text) parts.push(text);
      continue;
    }
    if (!Array.isArray(value)) continue;
    for (const row of value) {
      if (typeof row === 'string') {
        const text = cleanText(row);
        if (text) parts.push(text);
      } else if (Array.isArray(row)) {
        for (const cell of row) {
          const text = cleanText(cell);
          if (text) parts.push(text);
        }
      }
    }
  }
  return parts;
}

/** 画板：只有 text 元素的文字是内容，几何 / 颜色 / 路径点一律不进索引。 */
function sketchPieces(content) {
  const pieces = [];
  for (const block of (Array.isArray(content.blocks) ? content.blocks : [])) {
    if (!isPlainObject(block) || !isPlainObject(block.props)) continue;
    for (const element of (Array.isArray(block.props.elements) ? block.props.elements : [])) {
      if (!isPlainObject(element)) continue;
      const text = cleanText(element.text);
      if (text) pieces.push(text);
    }
  }
  return pieces;
}

/** HTML 卡片：只索引 summary 摘要；html 源码绝不进索引（噪声 + 泄露面）。 */
function htmlCardPieces(content) {
  const summary = cleanText(content.summary);
  return summary ? [summary] : [];
}

/** 知识卡片：逐组件取人可见文案（标题 / 正文 / 徽标 / 表格单元格）。 */
function cardSpecPieces(content) {
  const pieces = [];
  for (const component of (Array.isArray(content.components) ? content.components : [])) {
    if (!isPlainObject(component)) continue;
    pieces.push(...pickContainerText(component.props));
  }
  return pieces;
}

/** Excalidraw：元素自带文本与箭头标签。 */
function excalidrawPieces(content) {
  const pieces = [];
  for (const element of (Array.isArray(content.elements) ? content.elements : [])) {
    if (!isPlainObject(element)) continue;
    const text = cleanText(element.text);
    if (text) pieces.push(text);
    if (isPlainObject(element.label)) {
      const label = cleanText(element.label.text);
      if (label) pieces.push(label);
    }
  }
  return pieces;
}

/**
 * 按文档类型把内容拆成「人看得见的文字片段」，片段之间用换行连接。
 * smart / mindmap 保持原有单段口径（块级 spans 仍由 extractBlockSpans 单独算）。
 */
function textPieces(content, type) {
  if (!isPlainObject(content)) return [];
  if (type === 'mindmap') {
    const text = visitText(content.root, 0);
    return text ? [text] : [];
  }
  if (type === 'sketch') return sketchPieces(content);
  if (type === 'htmlcard') return htmlCardPieces(content);
  if (type === 'cardspec') return cardSpecPieces(content);
  if (type === 'excalidraw') return excalidrawPieces(content);
  const text = visitText(content.blocks, 0);
  return text ? [text] : [];
}

/** 块类型的中文可读名，供 [ref:i] 显示「命中了哪个块」。 */
const BLOCK_TYPE_LABELS = {
  paragraph: '段落',
  heading: '标题',
  bulletListItem: '列表项',
  numberedListItem: '编号列表',
  checkListItem: '待办',
  quote: '引用',
  codeBlock: '代码块',
  table: '表格',
  image: '图片',
  file: '附件',
};
const MAX_BLOCK_LABEL_LENGTH = 24;

/** 容器型文档的块标签前缀（纯展示用）。 */
const CONTAINER_TYPE_LABELS = {
  sketch: '画板',
  htmlcard: '卡片摘要',
  cardspec: '卡片',
  excalidraw: '画布',
};

function containerLabelOf(type, text) {
  const kind = CONTAINER_TYPE_LABELS[type] || '内容';
  const firstLine = String(text).split('\n').find((line) => line.trim()) ?? '';
  const excerpt = firstLine.replace(/\s+/g, ' ').trim().slice(0, MAX_BLOCK_LABEL_LENGTH);
  return excerpt ? `${kind}「${excerpt}」` : kind;
}

function blockLabelOf(node, text, type) {
  const firstLine = String(text).split('\n').find((line) => line.trim()) ?? '';
  const excerpt = firstLine.replace(/\s+/g, ' ').trim().slice(0, MAX_BLOCK_LABEL_LENGTH);
  if (type === 'mindmap') return excerpt ? `脑图「${excerpt}」` : '脑图';
  const kind = isPlainObject(node) && typeof node.type === 'string' ? node.type : '';
  const kindLabel = BLOCK_TYPE_LABELS[kind] || kind || '块';
  return excerpt ? `${kindLabel}「${excerpt}」` : kindLabel;
}

/**
 * 顶层块在 fullText（`${title}\n${text}`）里的字符区间与可读标签。
 * 只用于展示，绝不写进倒排索引：节点改名 / 文档重排后不影响检索结果，
 * 旧索引无需重建、AI_INDEX_VERSION 也不用 bump。
 * @param prefixLength 标题行 + 换行符的长度，chunk.charRange 相对 fullText 计算。
 */
export function extractBlockSpans(content, type, prefixLength = 0) {
  if (!isPlainObject(content)) return [];
  const limit = Math.max(0, Number(prefixLength) || 0) + MAX_TEXT_LENGTH;
  const spans = [];
  let cursor = Math.max(0, Number(prefixLength) || 0);
  // P2-2：画板 / 卡片没有「块」概念，一个文字片段就是一块，标签直接按类型给。
  if (type === 'sketch' || type === 'htmlcard' || type === 'cardspec' || type === 'excalidraw') {
    for (const piece of textPieces(content, type)) {
      if (!piece) continue;
      if (cursor + piece.length > limit) break;
      spans.push({ start: cursor, end: cursor + piece.length, label: containerLabelOf(type, piece) });
      cursor += piece.length + 1;
    }
    return spans;
  }
  const roots = type === 'mindmap'
    ? [content.root]
    : (Array.isArray(content.blocks) ? content.blocks : []);
  for (const node of roots) {
    const piece = visitText(node, type === 'mindmap' ? 0 : 1);
    if (!piece) continue;
    if (cursor + piece.length > limit) break;
    spans.push({ start: cursor, end: cursor + piece.length, label: blockLabelOf(node, piece, type) });
    cursor += piece.length + 1;
  }
  return spans;
}

/** 取与命中片段重叠最多的块标签；只读失败 / 无重叠时返回空串，不影响检索。 */
export function findBlockLabel(start, end, spans) {
  let best = '';
  let bestOverlap = 0;
  for (const span of (Array.isArray(spans) ? spans : [])) {
    const overlap = Math.min(end, span.end) - Math.max(start, span.start);
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      best = typeof span.label === 'string' ? span.label : '';
    }
  }
  return best;
}
