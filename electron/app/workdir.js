// @ts-check
/**
 * 当前会话工作目录的校验与访问（主进程唯一口径）。
 *
 * 渲染层传入的 rootDir 不可信，必须经 requireActiveWorkDir 与 LogService 记录的
 * 活动会话目录比对；AI 配置 / 密钥按活动目录隔离，渲染层不传目录参数。
 */
import nodePath from 'path';
import { requireValidWorkDir } from '../db-service.js';
import LogService from '../log-service.js';
import { normalizedPathForCompare } from './security.js';

/** @param {string} rootDir @returns {string} */
export function requireActiveWorkDir(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) throw new Error('工作目录路径无效');
  var requested = nodePath.resolve(rootDir);
  var active = LogService.getCurrentWorkDir();
  if (!active) throw new Error('尚未进入工作目录');
  // 当前会话目录在 app:enterWorkDir 时已校验并打开；渲染层传入的 rootDir
  // 只需规范化后比对路径，不再重复任何磁盘/schema 探测，避免每个 db:* IPC 都排队。
  var activeRoot = nodePath.resolve(active);
  if (normalizedPathForCompare(requested) !== normalizedPathForCompare(activeRoot)) {
    throw new Error('工作目录与当前会话不一致');
  }
  return activeRoot;
}

/**
 * AI 配置与密钥都按「当前会话的工作目录」隔离。渲染层不传目录参数，
 * 因此不存在跨工作区读写或会话切换后残留配置的窗口。
 */
export function currentAiWorkDir() {
  var active = LogService.getCurrentWorkDir();
  if (!active) throw new Error('尚未进入工作目录');
  return requireValidWorkDir(active);
}
