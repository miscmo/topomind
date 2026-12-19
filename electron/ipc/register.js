// @ts-check
/**
 * IPC 注册总装（electron/main.js 在 app ready 之后调用一次）。
 *
 * 注册顺序与拆分前 registerIPC() 一致：
 *   关闭守卫响应 → db:* → app:* → log:* → storage:* → ai:*（初始化 pi 宿主）→ pi:* → monitor:open
 */
import { registerCloseGuardIpc } from '../app/close-guard.js';
import { registerDbHandlers } from './db.js';
import { registerAppHandlers } from './app.js';
import { registerLogHandlers } from './log.js';
import { registerStorageHandlers } from './storage.js';
import { registerAiHandlers } from './ai.js';
import { registerPiHandlers } from './pi.js';
import { registerMonitorHandlers } from './monitor.js';

export function registerIPC() {
  registerCloseGuardIpc();
  registerDbHandlers();
  registerAppHandlers();
  registerLogHandlers();
  registerStorageHandlers();
  const { piSessionStore } = registerAiHandlers();
  registerPiHandlers(piSessionStore);
  registerMonitorHandlers();
}
