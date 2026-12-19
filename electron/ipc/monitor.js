// @ts-check
/**
 * monitor:open 主进程菜单专用通道。
 *
 * 不经 preload invoke 白名单（渲染层不主动调用），只把菜单动作转成 app:menu-action
 * 事件发给主窗口渲染层，由渲染层统一打开系统日志面板。
 */
import { ipcMain } from 'electron';
import { getMainWindow } from '../app/windowRef.js';

export function registerMonitorHandlers() {
  ipcMain.handle('monitor:open', function() {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('app:menu-action', 'monitor.open');
    }
  });
}
