/**
 * 回归门禁：工作区 `_config.json` 的多所有者写入。
 *
 * 事故背景：渲染层 `storage.writeConfig` 曾拿 normalizeConfig 白名单后的旧快照
 * 整文件覆盖 `_config.json`，把主进程存储设置刚写入的 `storage` 段（COS
 * bucket / region / keyPrefix）抹掉，表现为「每次重开软件 COS 配置丢失」。
 *
 * 本门禁同时验证：
 *  - 行为：合并写入 / 整文件写入都不丢 storage 段，且基于最新文件；
 *  - 契约：渲染层确实走 db:patchAppConfig，主进程与 preload 都已接通。
 *
 * 运行：node scripts/verify-storage-config-persistence.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readAppConfigFile,
  writeAppConfigFile,
  patchAppConfigFile,
  appConfigFilePath,
} from '../electron/services/workspace-config-io.js';
import { readMainProcessSource, readPreloadContractSource } from './lib/electron-sources.mjs';

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.join(os.tmpdir(), 'tm-verify-storage-config-persistence');
const WORKDIR = path.join(ROOT, 'workdir');
const CONFIG_FILE = appConfigFilePath(WORKDIR);

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
}
function readRaw() {
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
}
function source(relative) {
  return fs.readFileSync(path.join(PROJECT, relative), 'utf8');
}
function freshStorage() {
  return {
    driver: 'cos',
    common: { keyPrefix: 'topomind', cache: { enabled: true } },
    private: { cos: { bucket: 'topomind-1253409625', region: 'ap-beijing' } },
  };
}
function setup() {
  if (!ROOT.includes('tm-verify-storage-config-persistence')) throw new Error('拒绝重建非测试目录: ' + ROOT);
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(WORKDIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({
    version: 1,
    storage: freshStorage(),
    windowState: { x: 10, y: 20, width: 1200, height: 800 },
    kbOrder: ['知识库A'],
  }, null, 2), 'utf8');
}

setup();
try {
  // ---- 行为：渲染层按字段写自己的配置，主进程独占段必须原样保留 ----
  const patchResult = patchAppConfigFile(WORKDIR, { nodeStyleTemplates: [{ id: 'preset-clean' }], kbOrder: ['知识库B'] });
  let raw = readRaw();
  check('合并写入后 storage 段仍在', JSON.stringify(raw.storage) === JSON.stringify(freshStorage()));
  check('合并写入后 windowState 段仍在', raw.windowState?.width === 1200);
  check('合并写入的新字段已生效', raw.kbOrder?.[0] === '知识库B' && raw.nodeStyleTemplates?.[0]?.id === 'preset-clean');
  check('合并写入返回值与落盘一致', JSON.stringify(patchResult) === JSON.stringify(raw));

  // ---- 行为：整文件覆盖的双保险（未显式带 storage 键时沿用磁盘值）----
  writeAppConfigFile(WORKDIR, { defaultNodeStyle: { borderWidth: 1 } });
  raw = readRaw();
  check('整文件写入未带 storage 时保留磁盘值', JSON.stringify(raw.storage) === JSON.stringify(freshStorage()));
  check('整文件写入仍覆盖自己负责的字段', raw.defaultNodeStyle?.borderWidth === 1 && raw.nodeStyleTemplates === undefined);

  // ---- 行为：主进程存储设置链路必须能显式改写 storage 段 ----
  const nextStorage = { ...freshStorage(), private: { cos: { bucket: 'another-1253409625', region: 'ap-shanghai' } } };
  writeAppConfigFile(WORKDIR, { ...readRaw(), storage: nextStorage });
  check('显式携带 storage 键可覆盖配置', readRaw().storage.private.cos.bucket === 'another-1253409625');

  // ---- 行为：合并写入基于最新文件，不回写陈旧快照 ----
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ ...readRaw(), windowState: { width: 1440 } }), 'utf8');
  patchAppConfigFile(WORKDIR, { kbOrder: ['知识库C'] });
  raw = readRaw();
  check('合并写入读取最新文件（不回写旧 windowState）', raw.windowState?.width === 1440);
  check('合并写入读取最新文件（不回写旧 storage）', raw.storage.private.cos.bucket === 'another-1253409625');

  // ---- 行为：非法输入仍被拒绝 ----
  let rejected = false;
  try { patchAppConfigFile(WORKDIR, 'not-an-object'); } catch { rejected = true; }
  check('非法补丁被拒绝', rejected);
  let sizeRejected = false;
  try { patchAppConfigFile(WORKDIR, { oversize: 'x'.repeat(300 * 1024) }); } catch { sizeRejected = true; }
  check('超大配置被拒绝', sizeRejected && readRaw().oversize === undefined);
  check('空工作目录读取返回空对象', JSON.stringify(readAppConfigFile(path.join(ROOT, 'missing'))) === '{}');

  // ---- 静态契约：渲染层 / 主进程 / preload 三处必须接通 ----
  const fileBackend = source('src/core/storage/db.ts');
  const fsBackend = source('src/core/db-backend.ts');
  const preload = readPreloadContractSource(PROJECT);
  const main = readMainProcessSource();
  const service = source('scripts/legacy-fixtures/electron/file-service.js');
  const normalize = source('src/core/storage/normalizeConfig.ts');
  check('渲染层 writeConfig 走合并写入', /writeConfig:[\s\S]{0,400}DB\.patchAppConfig\(/.test(fileBackend));
  check('db-backend 暴露 patchAppConfig', /patchAppConfig:[\s\S]{0,120}db:patchAppConfig/.test(fsBackend));
  check('preload 白名单放行 db:patchAppConfig', preload.includes("'db:patchAppConfig'"));
  check('主进程注册 db:patchAppConfig', /ipcMain\.handle\('db:patchAppConfig'/.test(main));
  check('file-service 委托配置写入真源', service.includes('patchAppConfigFile') && service.includes('writeAppConfigFile'));
  check('主进程存储配置保存显式携带 storage 段', /writeStorageSection\(section\)/.test(main) && /storage: section/.test(main));
  check('渲染层白名单不拥有 storage 段', !/\bstorage\b/.test(normalize));

  // ---- 静态契约：方案 B（配置变更后图片/封面自动刷新）整条链路不许回退 ----
  // 事故背景：主进程 facade 保存即热切换，但渲染层把解析失败永久记成 null、
  // <img onError> 直接隐藏节点、首页常驻挂载不重跑，用户必须重启软件才看到图片。
  const handlerBlock = (channel) => {
    const start = main.indexOf(`ipcMain.handle('${channel}'`);
    if (start < 0) return '';
    const end = main.indexOf('ipcMain.handle(', start + 10);
    return end < 0 ? main.slice(start) : main.slice(start, end);
  };
  const contract = source('src/shared/ipc/contract.ts');
  const receiveStart = contract.indexOf('export const IPC_RECEIVE_CHANNELS');
  const receiveBlock = receiveStart < 0
    ? ''
    : contract.slice(receiveStart, contract.indexOf('] as const', receiveStart));
  const epochModule = source('src/core/storage/storageConfigEpoch.ts');
  const cardAsset = source('src/features/graph/GraphCanvas/containers/cardspec/useCardAssetUrl.ts');
  const homeKB = source('src/features/kb/model/useHomeKnowledgeBases.ts');
  const kbGrid = source('src/features/kb/components/KnowledgeBaseGrid.tsx');
  const viteConfig = source('vite.config.js');
  check('方案 B：主进程广播 storage:config-changed',
    /function broadcastStorageConfigChanged\(\)/.test(main)
    && main.includes("win.webContents.send('storage:config-changed'"));
  for (const channel of ['storage:config:save', 'storage:credentials:unlock', 'storage:credentials:clear']) {
    check(`方案 B：${channel} 成功后广播`, handlerBlock(channel).includes('broadcastStorageConfigChanged();'));
  }
  check('方案 B：preload RECEIVE 白名单放行广播', receiveBlock.includes("'storage:config-changed'"));
  check('方案 B：渲染层单点订阅且失效先于 epoch 推进',
    epochModule.includes('useSyncExternalStore')
    && (epochModule.match(/onIpc\('storage:config-changed'/g) || []).length === 1
    && epochModule.indexOf('invalidate()') < epochModule.indexOf('epoch += 1'));
  check('方案 B：卡片资源缓存可失效并按 epoch 重解析',
    cardAsset.includes('invalidateCardAssetUrlCache')
    && cardAsset.includes('registerAssetEpochInvalidation')
    && cardAsset.includes('useAssetEpoch()')
    && cardAsset.includes('requestedGeneration === generation')
    && /\[storage, cardPath, src, enabled, key, stateKey, epoch\]/.test(cardAsset));
  check('方案 B：首页列表与封面消费 epoch',
    homeKB.includes('useAssetEpoch()') && homeKB.includes('${epoch}:') && kbGrid.includes('key={epoch}'));
  check('dev 启动不再关闭 Chromium 沙箱', !viteConfig.includes("'--no-sandbox'"));
  // monitor:open 由主进程菜单反向发 app:menu-action，不需要 invoke 白名单；
  // 把「有意例外」写成断言，避免未来 68 个 db:* 对拍之外的漏配被当成惯例。
  check('monitor:open 是主进程菜单专用通道',
    /ipcMain\.handle\('monitor:open'/.test(main) && !preload.includes("'monitor:open'"));
} finally {
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true });
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${failed.length ? 'FAILED' : 'PASSED'}  ${results.length - failed.length}/${results.length}`);
if (failed.length) process.exit(1);
