// @ts-check
/**
 * pi:* IPC 通道（21 个）——pi-coding-agent 宿主探针、运行控制、上下文与历史会话。
 *
 * 宿主实例由 ipc/ai.js 的 registerAiHandlers() 初始化；本模块只注册需要
 * piSessionStore 的会话读写通道。
 */
import { ipcMain } from 'electron';
import {
  abortPiRun,
  getPiAgentStatus,
  probePiAgent,
  compactPiContext,
  inspectPiContext,
  probePiContextWindow,
  steerPiRun,
  clearPiQueue,
  listPiForkPoints,
  forkPiSession,
  resolvePatchDecision,
  resolveToolResponse,
  runPiDelegate,
  startPiRun,
  testPiConnection,
} from '../services/pi-agent-host.js';

/** @param {ReturnType<typeof import('../services/pi-agent-host.js').getPiSessionStore>} piSessionStore */
export function registerPiHandlers(piSessionStore) {
  // 阶段 0 PoC：主进程宿主探针。返回结构化元数据，不记正文。
  // 刻意不写日志：探针失败信息已随 IPC 返回，新增产生点会让事件覆盖率表过期。
  ipcMain.handle('pi:agent:probe', function() { return probePiAgent(); });
  ipcMain.handle('pi:agent:status', function() { return getPiAgentStatus(); });
  // P5：测试连接可指定模型 id；空串由主进程回退到全局默认模型。
  ipcMain.handle('pi:agent:test', function(e, modelId) {
    return testPiConnection(typeof modelId === 'string' ? modelId.slice(0, 80) : '');
  });
  ipcMain.handle('pi:agent:start', function(e, payload) { return startPiRun(payload); });
  ipcMain.handle('pi:agent:abort', function(e, taskId) { return abortPiRun(taskId); });
  // 上下文占用检视（只读，不 prompt、不写盘）与手动压缩（走 pi 官方 compact()）。
  ipcMain.handle('pi:context:inspect', function(e, payload) { return inspectPiContext(payload); });
  ipcMain.handle('pi:context:compact', function(e, payload) { return compactPiContext(payload); });
  ipcMain.handle('pi:model:probe-window', function(e, modelId) { return probePiContextWindow(modelId); });
  ipcMain.handle('pi:agent:steer', function(e, payload) { return steerPiRun(payload); });
  ipcMain.handle('pi:agent:queue:clear', function(e, taskId) { return clearPiQueue(taskId); });
  ipcMain.handle('pi:session:fork:points', function(e, payload) { return listPiForkPoints(payload); });
  ipcMain.handle('pi:session:fork', function(e, payload) { return forkPiSession(payload); });
  // S3 子委托：一次性 inMemory 会话，await 完整 loop 后直接把结论作为 tool result 回灌。
  ipcMain.handle('pi:delegate:run', function(e, payload) { return runPiDelegate(payload); });
  ipcMain.handle('pi:tool:response', function(e, payload) { return resolveToolResponse(payload); });
  ipcMain.handle('pi:patch:decision', function(e, payload) { return resolvePatchDecision(payload); });
  // 历史会话唯一真源：pi JSONL（旧 sessions.json 只作一次性迁移源，不再写入）。
  ipcMain.handle('pi:sessions:list', function() { return piSessionStore.list(); });
  ipcMain.handle('pi:sessions:get', function(e, id) { return piSessionStore.get(id); });
  ipcMain.handle('pi:sessions:upsert', function(e, payload) { return piSessionStore.upsert(payload); });
  ipcMain.handle('pi:sessions:delete', function(e, id) { return piSessionStore.remove(id); });
  // 会话树可视化（一期只读）：树快照回结构化摘要，单条原文按需取；刻意不写日志，
  // 新增产生点会让事件覆盖率表判过期，会话正文也不允许进日志（C10 / C15）。
  ipcMain.handle('pi:session:tree:get', function(e, sessionId) { return piSessionStore.treeSnapshot(sessionId); });
  ipcMain.handle('pi:session:entry:get', function(e, payload) {
    return piSessionStore.entryDetail(payload?.sessionId, payload?.entryId);
  });
}
