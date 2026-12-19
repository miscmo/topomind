// @ts-check
/**
 * Electron 预加载脚本
 * 暴露统一的 IPC invoke 接口给渲染进程
 */
import { contextBridge, ipcRenderer } from 'electron';
import {
  IPC_INVOKE_CHANNELS,
  IPC_SEND_CHANNELS,
  IPC_RECEIVE_CHANNELS,
} from './ipc/channels.generated.js';

// IPC 通道白名单，只允许渲染进程调用这些通道。
// 清单唯一真源是 src/shared/ipc/contract.ts，经 `npm run gen:ipc` 生成通道 JS 产物；
// 禁止在此手写第二份副本（verify:ipc:contracts 会校验契约 / 生成物 / 主进程 handler 三方一致）。
/** @type {Set<string>} */
const ALLOWED_CHANNELS = new Set(IPC_INVOKE_CHANNELS);
/** @type {Set<string>} */
const ALLOWED_SEND_CHANNELS = new Set(IPC_SEND_CHANNELS);
/** @type {Set<string>} */
const ALLOWED_RECEIVE_CHANNELS = new Set(IPC_RECEIVE_CHANNELS);

/**
 * @typedef {Object} AuditChannelStat
 * @property {string} channel
 * @property {number} calls
 * @property {number} totalMs
 * @property {number} maxMs
 * @property {number} failures
 */

/**
 * @typedef {Object} AuditEntry
 * @property {number} v
 * @property {string} level
 * @property {string} category
 * @property {string} module
 * @property {string} action
 * @property {string} label
 * @property {string} message
 * @property {string} source
 * @property {string} outcome
 * @property {string} result
 * @property {number} durationMs
 * @property {Record<string, unknown>} params
 * @property {string} [traceId]
 */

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
/** @type {string | null} */
var rendererTraceId = null;
var auditWindowStart = Date.now();
var auditTotals = { calls: 0, failures: 0 };
/** @type {Map<string, AuditChannelStat>} */
var auditByChannel = new Map();

function nextAuditTraceId() {
  auditSeq += 1;
  return auditSession + ':' + auditSeq;
}

/**
 * @param {string} action
 * @param {string} level
 * @param {Record<string, unknown>} params
 * @param {number} durationMs
 * @param {string} outcome
 * @param {string | null} traceId
 * @returns {AuditEntry}
 */
function auditEntry(action, level, params, durationMs, outcome, traceId) {
  // P5：traceId === null 表示「显式独立」。60s 聚合汇总横跨几十次用户操作，
  // 强行挂到最近一次点击的链路上会伪造因果，因此不写 traceId 字段。
  var resolvedTrace = traceId === null ? null : (traceId || rendererTraceId || nextAuditTraceId());
  /** @type {AuditEntry} */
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
/** @param {AuditEntry} entry */
function auditWrite(entry) {
  try {
    var pending = ipcRenderer.invoke('log:write', entry);
    if (pending && typeof pending.catch === 'function') pending.catch(function () {});
  } catch {
    // 审计通道自身不可用时静默降级。
  }
}

/** @param {number} now */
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
  /** @type {Record<string, unknown>} */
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

/**
 * @param {string} channel
 * @param {number} durationMs
 * @param {boolean} failed
 * @param {string | null} traceId
 */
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

/** @type {Map<string, WeakMap<Function, (...args: any[]) => void>>} */
const listenerMap = new Map();

/** @param {string} channel @returns {WeakMap<Function, (...args: any[]) => void>} */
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
  /** @param {string | null} traceId */
  setTraceContext: function(traceId) {
    rendererTraceId = typeof traceId === 'string' && traceId ? traceId : null;
  },
  /** @param {string} channel */
  invoke: function(channel) {
    if (!ALLOWED_CHANNELS.has(channel)) {
      return Promise.reject(new Error('IPC 通道不在白名单中: ' + channel));
    }
    var args = Array.prototype.slice.call(arguments, 1);
    var audited = !channel.startsWith(AUDIT_LOG_PREFIX);
    var startedAt = audited ? Date.now() : 0;
    var traceId = audited ? (rendererTraceId || nextAuditTraceId()) : null;
    var promise = /** @type {any} */ (ipcRenderer).invoke.apply(ipcRenderer, [channel].concat(args));
    if (!audited) return promise;
    return promise.then(
      /** @param {any} value */
      function(value) {
        auditRecord(channel, Date.now() - startedAt, false, traceId);
        return value;
      },
      /** @param {any} err */
      function(err) {
        auditRecord(channel, Date.now() - startedAt, true, traceId);
        throw err;
      }
    );
  },
  /** @param {string} channel */
  send: function(channel) {
    if (!ALLOWED_SEND_CHANNELS.has(channel)) {
      // eslint-disable-next-line no-console -- preload 安全告警（未授权通道）必须直接输出，不依赖渲染进程日志桥
      console.error('[preload] send 通道不在白名单中:', channel);
      return;
    }
    var args = Array.prototype.slice.call(arguments, 1);
    /** @type {any} */ (ipcRenderer).send.apply(ipcRenderer, [channel].concat(args));
  },
  /** @param {string} channel @param {unknown} fn */
  on: function(channel, fn) {
    if (!ALLOWED_RECEIVE_CHANNELS.has(channel)) {
      // eslint-disable-next-line no-console -- preload 安全告警（未授权通道）必须直接输出，不依赖渲染进程日志桥
      console.warn('[preload] 忽略未授权的监听通道:', channel);
      return;
    }
    if (typeof fn !== 'function') {
      // eslint-disable-next-line no-console -- preload 安全告警（未授权通道）必须直接输出，不依赖渲染进程日志桥
      console.warn('[preload] on 需要函数回调:', channel);
      return;
    }
    var channelMap = getChannelListenerMap(channel);
    if (channelMap.has(fn)) {
      return;
    }
    /** @type {(...args: any[]) => void} */
    var wrapped = function() {
      var args = Array.prototype.slice.call(arguments, 1);
      fn.apply(null, args);
    };
    channelMap.set(fn, wrapped);
    ipcRenderer.on(channel, wrapped);
  },
  /** @param {string} channel @param {unknown} fn */
  off: function(channel, fn) {
    if (!ALLOWED_RECEIVE_CHANNELS.has(channel)) {
      // eslint-disable-next-line no-console -- preload 安全告警（未授权通道）必须直接输出，不依赖渲染进程日志桥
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
