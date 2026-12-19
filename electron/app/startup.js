// @ts-check
/**
 * 主进程启动早期副作用（必须在 app ready 之前、模块加载期按顺序执行）。
 *
 * 执行顺序与拆分前 electron/main.js 顶部逐字一致：
 *   1) 兜底日志服务初始化 + crashReporter（含 crashDumps 目录）
 *   2) 全局 uncaughtException / unhandledRejection 接管
 *   3) 命令行开关与 profile 名称
 * 入口 electron/main.js 必须把本模块放在第一条 import，确保其它模块的顶层副作用
 * 都排在日志初始化之后（与拆分前「先 LogService.init 再注册 handler」的时序一致）。
 */
import { app, crashReporter } from 'electron';
import nodePath from 'path';
import nodeFs from 'fs';
import LogService from '../log-service.js';
import { mainLog } from '../main-log.js';
import { IS_DEV } from './paths.js';

// ----- 日志服务：app 启动即初始化（D1 兜底目录，进入工作目录后切换） -----
// TOPOMIND_LOG_FALLBACK=0 可一键回到「只在 enterWorkDir 初始化」的旧行为。
if (process.env.TOPOMIND_LOG_FALLBACK !== '0') {
  try {
    var fallbackLogDir = nodePath.join(app.getPath('userData'), 'logs');
    var crashDumpDir = nodePath.join(fallbackLogDir, 'crashes');
    var appVersion = null;
    try { appVersion = app.getVersion(); } catch { /* 版本不可读不影响日志 */ }
    try {
      // P3：crashReporter 必须在 app ready 之前 start，setPath 要在 start 之前；
      // uploadToServer:false 保证 minidump 只留本地，绝不远程上报（v3 §1 非目标）。
      nodeFs.mkdirSync(crashDumpDir, { recursive: true });
      app.setPath('crashDumps', crashDumpDir);
      crashReporter.start({
        productName: 'TopoMind',
        companyName: 'TopoMind',
        uploadToServer: false,
        compress: true,
      });
    } catch { /* minidump 不可用时 dumpRef 降级为 available:false，不阻断启动 */ }
    LogService.init({
      logDir: fallbackLogDir,
      level: IS_DEV ? 'DEBUG' : 'INFO',
      crashDumpDir: crashDumpDir,
      appVersion: appVersion,
    });
  } catch {
    // app.getPath 在极早期失败时退回进程工作目录，不让日志拖垮启动。
    LogService.init({ logDir: nodePath.join(process.cwd(), 'logs'), level: IS_DEV ? 'DEBUG' : 'INFO' });
  }
}

// ----- 主进程全局异常接管：记录后仍按原有退出策略处理，避免静默吞掉 -----
process.on('uncaughtException', (error) => {
  // P3：error 类已走同步落盘，这条崩溃日志在 throw 之前必定可读。
  try { mainLog.error('app', '主进程未捕获异常', {}, error, 'app.crash'); } catch { /* 日志不可用时仍要崩溃 */ }
  // 标记异常退出；下次启动据此生成 app.crash_recovered 恢复报告。
  try { LogService.markSessionCrashed(error?.message ?? 'uncaughtException'); } catch { /* 状态写入失败不阻断崩溃路径 */ }
  throw error;
});
process.on('unhandledRejection', (reason) => {
  mainLog.error('app', '主进程未处理的 Promise 拒绝', {}, reason, 'app.error');
});

app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');

if (process.env.TOPOMIND_PROFILE && process.env.TOPOMIND_PROFILE !== 'prod') {
  app.setName('TopoMind-' + process.env.TOPOMIND_PROFILE);
}
