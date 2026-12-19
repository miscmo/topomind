// @ts-check
/**
 * 应用菜单与会话内窗口动作（系统日志 / 学习统计）。
 *
 * 菜单项只向主窗口渲染层发 app:menu-action，由渲染层统一决定打开对应面板/页面，
 * 主进程不直接创建日志监控或学习统计窗口。
 */
import { app, Menu } from 'electron';
import { getMainWindow } from './windowRef.js';

function toggleMonitorWindow() {
  const win = getMainWindow();
  if (win && !win.isDestroyed()) {
    win.webContents.send('app:menu-action', 'monitor.open');
  }
}

function openLearningStatisticsWindow() {
  const win = getMainWindow();
  if (win && !win.isDestroyed()) {
    win.webContents.send('app:menu-action', 'learning.open');
  }
}

/** @param {boolean} isSetupView */
export function buildMenu(isSetupView) {
  if (isSetupView) {
    Menu.setApplicationMenu(null);
    return;
  }

  /** @type {Electron.MenuItemConstructorOptions[]} */
  var tpl = [
    { label: '文件', submenu: [{ role: 'quit', label: '退出' }] },
    { label: '编辑', submenu: [
      { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
    ]},
    { label: '视图', submenu: [
      { role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' },
      { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' },
      { type: 'separator' }, { role: 'togglefullscreen' },
      { type: 'separator' },
      { label: '系统日志', click: function() { toggleMonitorWindow(); } },
      { label: '学习统计', click: function() { openLearningStatisticsWindow(); } },
    ]},
  ];
  if (process.platform === 'darwin') {
    tpl.unshift({ label: app.getName(), submenu: [
      { role: 'about' }, { type: 'separator' }, { role: 'hide' },
      { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' },
    ]});
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate(tpl));
}
