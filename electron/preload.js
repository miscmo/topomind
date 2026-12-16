/**
 * Electron 预加载脚本
 * 暴露统一的 IPC invoke 接口给渲染进程
 */
import { contextBridge, ipcRenderer } from 'electron';

// IPC 通道白名单，只允许渲染进程调用这些通道
const ALLOWED_CHANNELS = new Set([
  // db（SQLite 唯一真源能力；无 fs / 目录语义）
  'db:listKBs', 'db:listTrashKBs', 'db:restoreTrashKB', 'db:clearTrashKBs', 'db:readCardChildren', 'db:createKbsDir', 'db:deleteKbsDir',
  'db:readGraphMeta', 'db:readRoomNodeSummaries', 'db:writeGraphMeta', 'db:backupRoomGraph',
  'db:renameKB',
  'db:listAllTrashItems', 'db:restoreGlobalTrashItem', 'db:clearAllTrashItems',
  'db:listTopoDocuments', 'db:createTopoDocument', 'db:importLocalDocuments', 'db:readLocalMarkdownFiles', 'db:readImportedDocument', 'db:readTopoDocument', 'db:writeTopoDocument', 'db:renameTopoDocument', 'db:updateTopoDocumentMeta', 'db:deleteTopoDocument', 'db:listTrashTopoDocuments', 'db:restoreTrashTopoDocument', 'db:clearTrashTopoDocuments', 'db:repairTopoDocuments', 'db:exportTopoDocument', 'db:openTopoDocumentFolder', 'db:moveTopoDocument', 'db:moveTopoDocumentToCard', 'db:moveTopoNodesToRoom', 'db:listDocumentCandidates', 'db:resolveDocumentById', 'db:updateNodeLinkedDocuments', 'db:listDocumentBacklinks', 'db:listDocumentRelations',
  'db:listRoomNodeTargets',
  // CardSpec 容器媒体资源（assetScope 校验后返回 COS 稳定地址 / 导入 assets 引用）
  'db:resolveCardAssetUrl', 'db:importCardAsset', 'db:importImageAsset',
  'db:listUnifiedTreeLevel', 'db:searchUnifiedDocuments', 'db:resolveUnifiedDocumentPath',
  'db:writeAttachmentBase64', 'db:downloadAttachment', 'db:readAttachmentDataUrl', 'db:listAttachments', 'db:importAttachment', 'db:deleteAttachment', 'db:listTrashAttachments', 'db:restoreTrashAttachment', 'db:clearTrashAttachments', 'db:openAttachment', 'db:showAttachmentInFolder', 'db:getAttachmentAbsoluteUrl',
  'db:readAppConfig', 'db:writeAppConfig', 'db:patchAppConfig', 'db:readLearningStatsData', 'db:readAllLearningStatsData', 'db:writeLearningStatsData', 'db:readLearningStatsSummary',
  'db:isValidWorkDir', 'db:selectDirectory', 'db:createWorkDir',
  // app
  'app:openExternal',
  'app:navigateHome',
  'app:enterWorkDir',
  'app:switchWorkDir',
  'app:openFileDialog',
  'app:window:getState',
  'app:window:minimize',
  'app:window:toggleMaximize',
  'app:window:toggleDevTools',
  'app:window:close',
  // log
  'log:write', 'log:getBuffer', 'log:query', 'log:setLevel', 'log:getLevel',
  'log:clearBuffer', 'log:getAvailableDates', 'log:getLogDir', 'log:export',
  // P3：一键诊断包（主进程二次脱敏 + 双目录汇总后返回 JSON 字符串）
  'log:exportBundle',
  // 可插拔存储：非敏感配置 / 主进程凭证库；密钥只单向写入主进程
  'storage:config:get', 'storage:config:save', 'storage:credentials:unlock',
  'storage:credentials:clear', 'storage:test',
  // AI（P0）：配置 / 密钥；密钥只在主进程解密
  'ai:config:get', 'ai:config:save',
  // AI（S1）：智能体定义读 / 写，独立 agents.json，不含任何连接配置
  'ai:agents:get', 'ai:agents:set',
  // AI（P1-5）：跨会话记忆读 / 写，独立 memory.json；只存用户手动维护的一句话事实
  'ai:memory:get', 'ai:memory:set',
  // AI（P2-1）：回答反馈读 / 写，独立 feedback.json；只存问题与评分，不存回答正文
  'ai:feedback:get', 'ai:feedback:set',
  // AI（P3 / D）：本地简版 RAG 检索；只走主进程本地磁盘，不发起外部网络请求
  'ai:index:query',
  // 阶段 2B：pi 是唯一引擎。会话正文只走结构化小载荷，不进日志。
  'pi:agent:probe', 'pi:agent:status', 'pi:agent:test',
  'pi:agent:start', 'pi:agent:abort', 'pi:agent:steer', 'pi:agent:queue:clear', 'pi:delegate:run',
  // 上下文占用检视（只读）与手动压缩（pi 官方 compact）
  'pi:context:inspect', 'pi:context:compact',
  // 模型真实上下文窗口探测（只读，不写配置）
  'pi:model:probe-window',
  'pi:tool:response', 'pi:patch:decision',
  // 历史会话唯一真源：pi JSONL（旧 sessions.json 只读归档，不再写入）
  'pi:sessions:list', 'pi:sessions:get', 'pi:sessions:upsert', 'pi:sessions:delete',
  // 历史回溯：列出当前分支的提问点 / 回到某个提问点重新提问（pi 官方 navigateTree）
  'pi:session:fork:points', 'pi:session:fork',
  // 会话树可视化（只读）：主进程 SessionManager 的树快照 + 单条 entry 原文
  'pi:session:tree:get', 'pi:session:entry:get',
]);

const ALLOWED_SEND_CHANNELS = new Set([
  'app:close-guard:response',
  'log:subscribe',
  'log:unsubscribe',
  // P3：原始输入黑匣子的内存镜像，主进程只进内存缓冲、绝不落盘
  'log:breadcrumbs',
]);

const ALLOWED_RECEIVE_CHANNELS = new Set([
  'app:close-guard:request',
  'app:menu-action',
  'app:reset-session',
  'app:window-state-change',
  'log:entry',
  'log:level',
  // 存储配置 / 凭证变更广播：渲染层据此作废图片 URL 缓存与封面重试态（方案 B）
  'storage:config-changed',
  // 阶段 2B：pi 引擎的流式事件 / 工具反向请求 / 写闸门变更建议
  'pi:agent:event', 'pi:tool:request', 'pi:patch:request',
]);

// preload loaded — intentionally silent (no console output in production)

// ---------------------------------------------------------------------------
// P2 IPC 单点审计（observability-v3-plan.md §4）
//
// 所有渲染侧 invoke 都经过这里，一次覆盖 82 个业务通道，不需要 db-backend
// 或业务代码再埋点。三条硬约束：
//  1. `log:*` 通道显式排除，否则 log:write -> IPC -> 审计 -> log:write 无限递归；
//  2. 审计日志直接走 ipcRenderer，不经过暴露给渲染进程的 invoke 包装函数；
//  3. 正常调用只按分钟聚合成一条 ipc.audit，失败/慢调用才即时记明细，
//     避免 1s 轮询之类的高频通道把日志刷成洪水。
// ---------------------------------------------------------------------------
var AUDIT_LOG_PREFIX = 'log:';
var AUDIT_WINDOW_MS = 60000;
var AUDIT_SLOW_MS = 500;
var AUDIT_MAX_CHANNELS = 30;

var auditSession = 'ipc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
var auditSeq = 0;
var rendererTraceId = null;
var auditWindowStart = Date.now();
var auditTotals = { calls: 0, failures: 0 };
var auditByChannel = new Map();

function nextAuditTraceId() {
  auditSeq += 1;
  return auditSession + ':' + auditSeq;
}

function auditEntry(action, level, params, durationMs, outcome, traceId) {
  // P5：traceId === null 表示「显式独立」。60s 聚合汇总横跨几十次用户操作，
  // 强行挂到最近一次点击的链路上会伪造因果，因此不写 traceId 字段。
  var resolvedTrace = traceId === null ? null : (traceId || rendererTraceId || nextAuditTraceId());
  var entry = {
    v: 3,
    level: level,
    category: 'internal',
    module: 'app',
    action: action,
    label: action === 'ipc.invoke' ? 'IPC 调用明细' : 'IPC 调用汇总',
    message: action === 'ipc.invoke' ? 'IPC 调用明细' : 'IPC 调用汇总',
    source: 'preload',
    outcome: outcome,
    result: outcome,
    durationMs: durationMs,
    params: params,
  };
  if (resolvedTrace) entry.traceId = resolvedTrace;
  return entry;
}

/** 审计写入失败绝不影响业务调用，也不允许再触发一次审计。 */
function auditWrite(entry) {
  try {
    var pending = ipcRenderer.invoke('log:write', entry);
    if (pending && typeof pending.catch === 'function') pending.catch(function () {});
  } catch {
    // 审计通道自身不可用时静默降级。
  }
}

function auditFlush(now) {
  var elapsed = now - auditWindowStart;
  auditWindowStart = now;
  if (auditTotals.calls === 0) return;
  var rows = Array.from(auditByChannel.values()).sort(function (a, b) { return b.calls - a.calls; });
  var channels = rows.slice(0, AUDIT_MAX_CHANNELS).map(function (stat) {
    return {
      channel: stat.channel,
      calls: stat.calls,
      avgMs: Math.round(stat.totalMs / stat.calls),
      maxMs: stat.maxMs,
      failures: stat.failures,
    };
  });
  var params = {
    windowMs: elapsed,
    totalCalls: auditTotals.calls,
    failures: auditTotals.failures,
    distinctChannels: rows.length,
    channels: channels,
  };
  if (rows.length > AUDIT_MAX_CHANNELS) params.otherChannels = rows.length - AUDIT_MAX_CHANNELS;
  auditWrite(auditEntry(
    'ipc.audit', 'INFO', params, elapsed,
    auditTotals.failures > 0 ? 'partial' : 'success',
    null,
  ));
  auditByChannel.clear();
  auditTotals.calls = 0;
  auditTotals.failures = 0;
}

function auditRecord(channel, durationMs, failed, traceId) {
  var now = Date.now();
  var stat = auditByChannel.get(channel);
  if (!stat) {
    stat = { channel: channel, calls: 0, totalMs: 0, maxMs: 0, failures: 0 };
    auditByChannel.set(channel, stat);
  }
  stat.calls += 1;
  stat.totalMs += durationMs;
  if (durationMs > stat.maxMs) stat.maxMs = durationMs;
  if (failed) stat.failures += 1;
  auditTotals.calls += 1;
  if (failed) auditTotals.failures += 1;

  if (failed || durationMs >= AUDIT_SLOW_MS) {
    auditWrite(auditEntry(
      'ipc.invoke', failed ? 'WARN' : 'INFO',
      { channel: channel, reason: failed ? 'rejected' : 'slow', thresholdMs: AUDIT_SLOW_MS },
      durationMs, failed ? 'failure' : 'slow', traceId,
    ));
  }
  if (now - auditWindowStart >= AUDIT_WINDOW_MS) auditFlush(now);
}

const listenerMap = new Map();

function getChannelListenerMap(channel) {
  var channelMap = listenerMap.get(channel);
  if (!channelMap) {
    channelMap = new WeakMap();
    listenerMap.set(channel, channelMap);
  }
  return channelMap;
}

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  /**
   * 渲染侧当前操作的 traceId 镜像。只改 preload 闭包变量，不发起 IPC，
   * 因此不会触发本文件的审计逻辑（P2 因果链跨进程透传）。
   */
  setTraceContext: function(traceId) {
    rendererTraceId = typeof traceId === 'string' && traceId ? traceId : null;
  },
  invoke: function(channel) {
    if (!ALLOWED_CHANNELS.has(channel)) {
      return Promise.reject(new Error('IPC 通道不在白名单中: ' + channel));
    }
    var args = Array.prototype.slice.call(arguments, 1);
    var audited = !channel.startsWith(AUDIT_LOG_PREFIX);
    var startedAt = audited ? Date.now() : 0;
    var traceId = audited ? (rendererTraceId || nextAuditTraceId()) : null;
    var promise = ipcRenderer.invoke.apply(ipcRenderer, [channel].concat(args));
    if (!audited) return promise;
    return promise.then(
      function(value) {
        auditRecord(channel, Date.now() - startedAt, false, traceId);
        return value;
      },
      function(err) {
        auditRecord(channel, Date.now() - startedAt, true, traceId);
        throw err;
      }
    );
  },
  send: function(channel) {
    if (!ALLOWED_SEND_CHANNELS.has(channel)) {
      console.error('[preload] send 通道不在白名单中:', channel);
      return;
    }
    var args = Array.prototype.slice.call(arguments, 1);
    ipcRenderer.send.apply(ipcRenderer, [channel].concat(args));
  },
  on: function(channel, fn) {
    if (!ALLOWED_RECEIVE_CHANNELS.has(channel)) {
      console.warn('[preload] 忽略未授权的监听通道:', channel);
      return;
    }
    if (typeof fn !== 'function') {
      console.warn('[preload] on 需要函数回调:', channel);
      return;
    }
    var channelMap = getChannelListenerMap(channel);
    if (channelMap.has(fn)) {
      return;
    }
    var wrapped = function() {
      var args = Array.prototype.slice.call(arguments, 1);
      fn.apply(null, args);
    };
    channelMap.set(fn, wrapped);
    ipcRenderer.on(channel, wrapped);
  },
  off: function(channel, fn) {
    if (!ALLOWED_RECEIVE_CHANNELS.has(channel)) {
      console.warn('[preload] 忽略未授权的移除通道:', channel);
      return;
    }
    if (typeof fn !== 'function') {
      return;
    }
    var channelMap = getChannelListenerMap(channel);
    var wrapped = channelMap.get(fn);
    if (!wrapped) {
      return;
    }
    ipcRenderer.off(channel, wrapped);
    channelMap.delete(fn);
  }
});
