/**
 * AI 跨会话记忆存储（主进程，P1-5）。
 *
 * 设计约束（与 ai-agent-store.js 同构）：
 *  - 独立文件 <workDir>/.topomind/ai/memory.json，**不塞进 config.json / agents.json**：
 *    ai-key-store 的 normalizeAiConfig 会丢弃未知字段，混进去会被一次配置保存悄悄冲掉；
 *  - temp + rename 原子写、损坏自愈（读盘失败回退空列表，**不覆盖原文件**）；
 *  - 按工作目录隔离：换工作区就是另一份记忆；
 *  - 写入归一化失败抛带 code 的 Error 且绝不半写 —— 对齐 normalizeAgentConfig 语义；
 *  - 记忆正文是用户资产，**不入日志**（只记条数）。
 *
 * 主进程是 CJS 边界，无法 import features 下的 TS，因此上限常量是 agentMemory.ts 的
 * 主进程侧镜像；scripts/verify-ai-agent-contracts.mts 会校验两者一致。
 */
import nodeFs from 'fs';
import nodePath from 'path';

const MEMORY_VERSION = 1;
const MEMORY_SCHEMA = 'topomind.agent-memory';
const FILE_NAME = 'memory.json';

export const MAX_MEMORY_ENTRIES = 40;
export const MAX_MEMORY_TEXT = 300;

function memoryPath(workDir) {
  return nodePath.join(workDir, '.topomind', 'ai', FILE_NAME);
}

function readJsonSafe(filePath) {
  try {
    if (!nodeFs.existsSync(filePath)) return null;
    const parsed = JSON.parse(nodeFs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, value) {
  nodeFs.mkdirSync(nodePath.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  nodeFs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  nodeFs.renameSync(tempPath, filePath);
}

function memoryError(code, message) {
  /** @type {Error & { code?: string }} */
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeEntry(raw, fallbackId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (!text) return null;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 80) : fallbackId;
  const createdAt = Number(raw.createdAt);
  return {
    id,
    text: text.slice(0, MAX_MEMORY_TEXT),
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? Math.round(createdAt) : 0,
  };
}

/**
 * 写入归一化。校验失败抛带 code 的 Error，调用方转成 IPC 错误响应，
 * **绝不半写、绝不回写默认值**。
 */
export function normalizeMemoryFile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw memoryError('memory_invalid_shape', '记忆文件结构非法');
  }
  if (raw.version !== MEMORY_VERSION) {
    throw memoryError('memory_version_invalid', '记忆文件版本不兼容');
  }
  if (!Array.isArray(raw.entries)) {
    throw memoryError('memory_invalid_shape', 'entries 必须是数组');
  }
  if (raw.entries.length > MAX_MEMORY_ENTRIES) {
    throw memoryError('memory_invalid_shape', `记忆条数超过上限 ${MAX_MEMORY_ENTRIES}`);
  }
  const entries = [];
  const ids = new Set();
  const texts = new Set();
  raw.entries.forEach((item, index) => {
    const entry = normalizeEntry(item, `memory-${index + 1}`);
    if (!entry) return;
    if (ids.has(entry.id)) {
      throw memoryError('memory_duplicate_id', '记忆 id 重复');
    }
    if (texts.has(entry.text)) return;
    ids.add(entry.id);
    texts.add(entry.text);
    entries.push(entry);
  });
  return { schema: MEMORY_SCHEMA, version: MEMORY_VERSION, entries };
}

function emptyMemory() {
  return { schema: MEMORY_SCHEMA, version: MEMORY_VERSION, entries: [] };
}

/** @param {{ getWorkDir: () => string }} deps */
export function createAiMemoryStore({ getWorkDir }) {
  function getMemory() {
    const data = readJsonSafe(memoryPath(getWorkDir()));
    if (!data || data.version !== MEMORY_VERSION) return emptyMemory();
    try {
      return normalizeMemoryFile(data);
    } catch {
      // 损坏时自愈：回退空列表，不覆盖原文件，等用户下次保存再重建。
      return emptyMemory();
    }
  }

  function saveMemory(payload) {
    const next = normalizeMemoryFile(payload);
    writeJsonAtomic(memoryPath(getWorkDir()), next);
    return next;
  }

  return { getMemory, saveMemory };
}

export default createAiMemoryStore;
