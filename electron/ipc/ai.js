// @ts-check
/**
 * AI 通道：ai:*（9 个）与 pi 宿主初始化。
 *
 * 阶段 2B：唯一引擎 = pi-coding-agent。生产 CSP connect-src 'self' + renderer sandbox:true，
 * 模型请求只能在主进程发起；流式事件 / 工具反向请求由 pi-agent-host 经 webContents.send
 * 推回，不走高频 invoke。密钥只在本进程解密，会话正文只落 <workDir>/.topomind/ai/pi-sessions
 * 下的 JSONL。
 */
import { ipcMain } from 'electron';
import { createAiIndexVirtualFs } from '../db/ai-index-view.js';
import { createAiKeyStore } from '../services/ai-key-store.js';
import { createAiAgentStore } from '../services/ai-agent-store.js';
import { createAiMemoryStore } from '../services/ai-memory-store.js';
import { createAiFeedbackStore } from '../services/ai-feedback-store.js';
import { createAiIndexService } from '../services/ai-index-service.js';
import { initPiHost, getPiSessionStore } from '../services/pi-agent-host.js';
import { createPiWorkspacePort } from '../services/pi-workspace-port.js';
import { dbService } from '../db-service.js';
import { currentAiWorkDir } from '../app/workdir.js';
import { getMainWindow } from '../app/windowRef.js';
import { mainLog } from '../main-log.js';

/**
 * 创建 AI 各 store、初始化 pi 宿主并注册 ai:* handler。
 * 返回 piSessionStore 供 ipc/pi.js 注册 pi:sessions:* / pi:session:* 通道。
 */
export function registerAiHandlers() {
  // ----- AI handlers（阶段 2B：唯一引擎 = pi-coding-agent）-----
  // 生产 CSP connect-src 'self' + renderer sandbox:true，模型请求只能在主进程发起；
  // 流式事件 / 工具反向请求由 pi-agent-host 经 webContents.send 推回，不走高频 invoke。
  // 密钥只在本进程解密，会话正文只落 <workDir>/.topomind/ai/pi-sessions 下的 JSONL。
  const aiKeyStore = createAiKeyStore({ getWorkDir: currentAiWorkDir });
  const aiAgentStore = createAiAgentStore({ getWorkDir: currentAiWorkDir });
  const aiMemoryStore = createAiMemoryStore({ getWorkDir: currentAiWorkDir });
  const aiFeedbackStore = createAiFeedbackStore({ getWorkDir: currentAiWorkDir });
  // P3 / D：简版 RAG 索引。只在 kb.ask 首次问答时惰性建索引，不在启动时扫描业务文件；
  // 只写 .topomind/ai-index/，绝不改写业务文件；正文不入日志。
  // 索引的「可索引源 / 图元信息 / 正文」经 SQLite 派生视图读取；只有派生缓存
  // .topomind/ai-index/documents.json 仍由服务自己写，业务真源始终是 topomind.db。
  const aiIndexService = createAiIndexService({
    getWorkDir: currentAiWorkDir,
    fs: createAiIndexVirtualFs(currentAiWorkDir),
  });
  // initPiHost 本身不 import pi（延迟到 startPiRun / runPiDelegate / 会话读写内部）。
  /**
   * @param {string} channel
   * @param {unknown} payload
   */
  const piSend = function(channel, payload) {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };
  // Phase 1：主进程 WorkspacePort（工具运行时 / Patch 提案与提交）复用 SQLite 门面与索引服务；
  // 提交日志沿用既有 ai.patch_commit 事件（只记 id / 数量，不记正文）。
  const workspacePort = createPiWorkspacePort({
    getWorkDir: currentAiWorkDir,
    getDbService: () => dbService,
    getIndexService: () => aiIndexService,
    log: (actionId, detail) => {
      try {
        if (actionId === 'ai.patch_commit') mainLog.info('app', 'AI 变更提交', detail, 'ai.patch_commit');
      } catch {
        // 日志不可用不阻断提交。
      }
    },
  });
  // log 只用于写不含正文的轮次诊断元数据（ai.chat / ai.chat_failed）。
  initPiHost({ keyStore: aiKeyStore, getWorkDir: currentAiWorkDir, send: piSend, log: mainLog, workspacePort });
  const piSessionStore = getPiSessionStore();

  ipcMain.handle('ai:config:get', function() { return aiKeyStore.getPublicConfig(); });
  ipcMain.handle('ai:config:save', function(e, patch) {
    const publicConfig = aiKeyStore.saveConfig(patch);
    mainLog.info('app', 'AI 助手配置已保存', { model: publicConfig.model }, 'ai.config_save');
    return publicConfig;
  });
  // S1：Agent 定义独立存 .topomind/ai/agents.json，不混进 config.json。
  // 日志只记数量，绝不记系统提示词正文（§15.4）。
  ipcMain.handle('ai:agents:get', function() { return aiAgentStore.getConfig(); });
  ipcMain.handle('ai:agents:set', function(e, payload) {
    const next = aiAgentStore.saveConfig(payload);
    mainLog.info('app', 'AI 智能体配置已保存', { count: next.agents.length }, 'ai.agent_save');
    return next;
  });
  // P1-5：跨会话记忆独立存 .topomind/ai/memory.json。
  // 刻意不写日志：记忆正文是用户资产，且新增产生点会让事件覆盖率表过期（与 ai:index:query 同口径）。
  ipcMain.handle('ai:memory:get', function() { return aiMemoryStore.getMemory(); });
  ipcMain.handle('ai:memory:set', function(e, payload) { return aiMemoryStore.saveMemory(payload); });
  // P2-1：回答反馈独立存 .topomind/ai/feedback.json；同样不写日志（正文是用户资产）。
  ipcMain.handle('ai:feedback:get', function() { return aiFeedbackStore.getFeedback(); });
  ipcMain.handle('ai:feedback:set', function(e, payload) { return aiFeedbackStore.saveFeedback(payload); });
  // P3 / D：本地倒排检索（invoke 通道，不新增流式通道）。返回片段带 docId / cardPath /
  // charRange，由渲染层 buildContextEnvelope() 统一组装后才允许外发给模型。
  ipcMain.handle('ai:index:query', function(e, payload) { return aiIndexService.query(payload); });

  return { piSessionStore };
}
