/**
 * AI 回答反馈存储（主进程，P2-1）。
 *
 * 与 ai-memory-store.js 同构：独立文件 <workDir>/.topomind/ai/feedback.json、
 * temp + rename 原子写、损坏自愈（读盘失败回退空列表，不覆盖原文件）、
 * 按工作目录隔离、写入校验失败抛 code 且绝不半写。
 *
 * **不写日志**：反馈正文是用户资产，且新增产生点会让事件覆盖率表过期。
 */
import nodeFs from 'fs';
import nodePath from 'path';

const FEEDBACK_VERSION = 1;
const FEEDBACK_SCHEMA = 'topomind.agent-feedback';
const FILE_NAME = 'feedback.json';

export const MAX_FEEDBACK_RECORDS = 500;
export const MAX_FEEDBACK_QUESTION = 500;
export const MAX_FEEDBACK_NOTE = 300;
export const MAX_FEEDBACK_TOOL_IDS = 24;

function feedbackPath(workDir) {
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

function feedbackError(code, message) {
  /** @type {Error & { code?: string }} */
  const error = new Error(message);
  error.code = code;
  return error;
}

function shortText(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function normalizeRecord(raw, fallbackId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.rating !== 'up' && raw.rating !== 'down') return null;
  const messageId = shortText(raw.messageId, 120);
  if (!messageId) return null;
  const createdAt = Number(raw.createdAt);
  const toolIds = Array.isArray(raw.toolIds)
    ? [...new Set(raw.toolIds.filter((item) => typeof item === 'string' && item.trim() !== ''))]
      .map((item) => item.trim().slice(0, 80))
      .sort()
      .slice(0, MAX_FEEDBACK_TOOL_IDS)
    : [];
  return {
    id: shortText(raw.id, 120) || fallbackId,
    messageId,
    rating: raw.rating,
    question: shortText(raw.question, MAX_FEEDBACK_QUESTION),
    note: shortText(raw.note, MAX_FEEDBACK_NOTE),
    agentId: shortText(raw.agentId, 80),
    modelId: shortText(raw.modelId, 80),
    toolIds,
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? Math.round(createdAt) : 0,
  };
}

/** 写入归一化：结构 / 版本 / 上限 / id 重复一律抛错，绝不半写。 */
export function normalizeFeedbackFile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw feedbackError('feedback_invalid_shape', '反馈文件结构非法');
  }
  if (raw.version !== FEEDBACK_VERSION) {
    throw feedbackError('feedback_version_invalid', '反馈文件版本不兼容');
  }
  if (!Array.isArray(raw.records)) {
    throw feedbackError('feedback_invalid_shape', 'records 必须是数组');
  }
  if (raw.records.length > MAX_FEEDBACK_RECORDS) {
    throw feedbackError('feedback_invalid_shape', `反馈条数超过上限 ${MAX_FEEDBACK_RECORDS}`);
  }
  const records = [];
  const ids = new Set();
  const messageIds = new Set();
  raw.records.forEach((item, index) => {
    const record = normalizeRecord(item, `feedback-${index + 1}`);
    if (!record) return;
    if (ids.has(record.id)) {
      throw feedbackError('feedback_duplicate_id', '反馈 id 重复');
    }
    if (messageIds.has(record.messageId)) {
      throw feedbackError('feedback_duplicate_message', '同一条回答只能有一条反馈');
    }
    ids.add(record.id);
    messageIds.add(record.messageId);
    records.push(record);
  });
  return { schema: FEEDBACK_SCHEMA, version: FEEDBACK_VERSION, records };
}

function emptyFeedback() {
  return { schema: FEEDBACK_SCHEMA, version: FEEDBACK_VERSION, records: [] };
}

/** @param {{ getWorkDir: () => string }} deps */
export function createAiFeedbackStore({ getWorkDir }) {
  function getFeedback() {
    const data = readJsonSafe(feedbackPath(getWorkDir()));
    if (!data || data.version !== FEEDBACK_VERSION) return emptyFeedback();
    try {
      return normalizeFeedbackFile(data);
    } catch {
      return emptyFeedback();
    }
  }

  function saveFeedback(payload) {
    const next = normalizeFeedbackFile(payload);
    writeJsonAtomic(feedbackPath(getWorkDir()), next);
    return next;
  }

  return { getFeedback, saveFeedback };
}

export default createAiFeedbackStore;
