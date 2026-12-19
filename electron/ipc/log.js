// @ts-check
/**
 * log:* IPC 通道（10 个）——日志读写 / 查询 / 等级 / 导出。
 *
 * 参数与日期校验统一在 log-service.js 内，本文件只做通道注册与转发。
 */
import { ipcMain } from 'electron';
import LogService from '../log-service.js';

export function registerLogHandlers() {
  // ----- Log handlers -----（参数与日期校验统一在 log-service.js 内）
  ipcMain.handle('log:write', function(e, entry) { return LogService.write(entry); });
  ipcMain.handle('log:getBuffer', function() { return LogService.getBuffer(); });
  ipcMain.handle('log:query', function(e, opts) { return LogService.query(opts || {}); });
  ipcMain.handle('log:setLevel', function(e, level) { return LogService.setLevel(level); });
  ipcMain.handle('log:getLevel', function() { return LogService.getLevel(); });
  ipcMain.handle('log:clearBuffer', function() { return LogService.clearBuffer(); });
  ipcMain.handle('log:getAvailableDates', function() { return LogService.getAvailableDates(); });
  ipcMain.handle('log:getLogDir', function() { return LogService.getLogDir(); });
  ipcMain.handle('log:export', function(e, date) { return LogService.exportJsonl(date); });
  // P3：一键诊断包（主进程已完成二次脱敏与双目录汇总，返回 JSON 字符串）。
  ipcMain.handle('log:exportBundle', function() { return LogService.exportDiagnosticBundle(); });
}
