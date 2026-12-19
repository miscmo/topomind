/**
 * ai-index-service 伴生模块 · 常量与共享判定。
 *
 * 从 electron/services/ai-index-service.js 拆出：索引版本 / 分块参数 / 重排权重 /
 * 可索引类型与扩展名白名单等是纯函数层与索引工厂的共同依赖，集中放这里避免
 * 入口与伴生模块互引成环。门禁读取宿主文件时由 scripts/lib/source-galaxy.mjs
 * 自动拼接本目录。
 */
export const AI_INDEX_VERSION = 1;
export const AI_INDEX_DIR = 'ai-index';
export const AI_INDEX_FILE = 'documents.json';
export const CHUNK_SIZE = 400;
export const CHUNK_OVERLAP = 80;
export const DEFAULT_TOP_K = 5;
export const MAX_TOP_K = 10;
export const MAX_QUESTION_LENGTH = 1000;
export const MAX_TEXT_LENGTH = 120000;
export const MAX_INDEX_FILES = 800;
export const MAX_CHUNKS_PER_FILE = 320;
export const MAX_FRAGMENT_LENGTH = 600;
/**
 * 查询词命中率下限。中文问题里常夹带「检索 / 方法 / 内容」这类通用词，只靠
 * 「有词撞上正文」会造成完全无关的问题也返回 [ref:i]，模型随后据此编造引用。
 * 只有 >= 1/4 的查询词真正命中索引时才认定检索成功，其余一律按未命中处理。
 */
export const MIN_QUERY_TERM_COVERAGE = 0.25;
/** P2-2 轻量重排：候选池取 topK 的 3 倍（上限 30），重排后再截回 topK。 */
export const RERANK_POOL_MULTIPLIER = 3;
export const MAX_RERANK_POOL = 30;
export const RERANK_COVERAGE_WEIGHT = 0.6;
export const RERANK_EXACT_WEIGHT = 0.4;
export const RERANK_POSITION_WEIGHT = 0.3;
export const SKIP_DIRS = new Set(['.trash', '_graph', '_attach', 'node_modules', '.git', '.topomind', AI_INDEX_DIR]);
export const INDEXABLE_TYPES = new Set(['smart', 'mindmap', 'sketch', 'htmlcard', 'cardspec', 'excalidraw']);
export const INDEXABLE_EXTENSIONS = {
  smart: '.tdoc.json',
  mindmap: '.tmind.json',
  // P2-2：画板 / 卡片类文档此前「不索引正文」，导致 AI 画出来的内容检索不到。
  // 这四类都只抽「人看得见的文字」，源码（html）/ 资源路径（src）绝不进索引。
  sketch: '.tsketch.json',
  htmlcard: '.thtmlcard.json',
  cardspec: '.cardspec.json',
  excalidraw: '.exdraw.json',
};
/** 正文抽取只走白名单键，避免把 id / type / 颜色 token / base64 当作文本内容。 */
export const TEXT_KEYS = new Set(['text', 'content', 'children', 'props', 'data', 'value', 'title', 'caption']);
/**
 * 容器型文档（画板 / 卡片）专用白名单：比 TEXT_KEYS 更窄，**刻意不含 src / html /
 * styleRef / id / type** —— 索引里混进源码或资源路径只会制造噪声命中。
 */
export const CONTAINER_TEXT_KEYS = new Set(['text', 'title', 'label', 'alt', 'value', 'summary', 'caption', 'headers', 'rows']);
/** 中文单字词（的 / 了 / 在 …）与常见虚词会让「完全不存在的问题」也命中正文，必须剔除。 */
export const STOP_TERMS = new Set([
  '什么', '怎么', '怎样', '如何', '可以', '是否', '关于', '一下', '这个', '那个',
  '我们', '你们', '他们', '以及', '并且', '但是', '因为', '所以', '请帮', '帮我',
  '告诉', '哪些', '多少', '没有', '还有', '一些', '一种', '这样', '那样', '然后',
]);

export const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
