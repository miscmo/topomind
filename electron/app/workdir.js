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
  var requested = requireValidWorkDir(rootDir);
  var active = LogService.getCurrentWorkDir();
  if (!active) throw new Error('尚未进入工作目录');
  // 当前会话目录在 app:enterWorkDir / currentAiWorkDir 时已做过完整校验，且它不是
  // 渲染层传入的用户输入；这里只需规范化后比对路径，不再重复一次全库 integrity_check。
  // 配合 connection.js 的探测缓存，单次启动每个 db:* 通道不再反复整库扫描。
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
