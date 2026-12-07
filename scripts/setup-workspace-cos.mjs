/**
 * 给真实工作区一次性写入 COS 凭证（不落明文到 _config.json）。
 *
 * 用法：
 *   TOPOMIND_COS_SECRET_ID=xxx TOPOMIND_COS_SECRET_KEY=xxx \
 *   node scripts/setup-workspace-cos.mjs --work-dir D:/Document/NoteBook
 *
 * 与配置界面完全同一条链路：启动本机默认 profile 的 Electron，进入目标工作区，
 * 通过渲染层 IPC 调 storage:config:save，让主进程把密钥写进 safeStorage 凭证库。
 * 脚本不接触凭证库文件、不写环境变量、不改业务数据；用完关闭应用。
 */
import puppeteer from 'puppeteer';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.TOPOMIND_SETUP_CDP_PORT || 9255);
const CDP_URL = `http://127.0.0.1:${PORT}`;
function arg(name, fallback = '') {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const WORKDIR = path.resolve(arg('--work-dir', ''));
const secretId = process.env.TOPOMIND_COS_SECRET_ID || '';
const secretKey = process.env.TOPOMIND_COS_SECRET_KEY || '';
if (!WORKDIR || !fs.existsSync(path.join(WORKDIR, '_config.json'))) throw new Error('请用 --work-dir 指向有效工作区');
if (!secretId || !secretKey) throw new Error('缺少 TOPOMIND_COS_SECRET_ID / TOPOMIND_COS_SECRET_KEY');
const config = JSON.parse(fs.readFileSync(path.join(WORKDIR, '_config.json'), 'utf8'));
const section = config.storage || {};
const bucket = section.private?.cos?.bucket || process.env.TOPOMIND_COS_BUCKET || '';
const region = section.private?.cos?.region || process.env.TOPOMIND_COS_REGION || '';
if (!bucket || !region) throw new Error('_config.json 缺少 storage.private.cos.bucket / region');
const KB_NAME = fs.readdirSync(path.join(WORKDIR, 'kbs'), { withFileTypes: true })
  .find((entry) => entry.isDirectory())?.name || '';
if (!KB_NAME) throw new Error('工作区没有知识库');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function reachable() {
  try { const res = await fetch(`${CDP_URL}/json/version`); return res.ok; } catch { return false; }
}
const exe = path.join(PROJECT, 'node_modules', 'electron', 'dist',
  process.platform === 'win32' ? 'electron.exe' : 'electron');
const childEnv = { ...process.env };
delete childEnv.ELECTRON_RUN_AS_NODE;
for (const key of Object.keys(childEnv)) {
  if (/^(TOPOMIND|COS)_COS_|^COS_(SECRET|BUCKET|REGION)/i.test(key)) delete childEnv[key];
}
if (await reachable()) throw new Error(`端口 ${PORT} 已被占用`);
const spawned = spawn(exe, ['.', `--remote-debugging-port=${PORT}`,
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding'], {
  cwd: PROJECT, env: childEnv, stdio: 'ignore', detached: false,
});
let browser;
try {
  for (let i = 0; i < 60 && !await reachable(); i += 1) await sleep(500);
  if (!await reachable()) throw new Error('Electron 调试端口未就绪');
  browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 });
  let page;
  for (let i = 0; i < 40; i += 1) {
    const pages = await browser.pages().catch(() => []);
    page = pages.find((candidate) => candidate.url().includes('index.html'));
    if (page) break;
    await sleep(300);
  }
  if (!page) throw new Error('找不到 renderer 页面');

  await page.evaluate((dir) => {
    localStorage.setItem('topomind_last_workspace', dir);
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]));
  }, WORKDIR);
  await page.reload({ waitUntil: 'networkidle2' });
  await sleep(1600);
  await page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name));
    if (els.length) els[0].parentElement?.click();
  }, KB_NAME);
  for (let i = 0; i < 40; i += 1) {
    if (await page.evaluate(() => !!document.querySelector('.react-flow__node'))) break;
    await sleep(300);
  }
  if (!await page.evaluate(() => !!document.querySelector('.react-flow__node'))) {
    throw new Error('未能进入工作区');
  }

  const saved = await page.evaluate(async (payload) =>
    window.electronAPI.invoke('storage:config:save', payload), {
    driver: 'cos', bucket, region,
    keyPrefix: String(section.common?.keyPrefix || ''),
    cacheEnabled: section.common?.cache?.enabled !== false,
    legacyEnabled: false, credentialMode: 'device',
    secretId, secretKey, passphrase: '',
  });
  if (!saved.ready || !saved.credentials?.hasCredentials || saved.driver !== 'cos') {
    throw new Error(`凭证保存失败: ${JSON.stringify({ driver: saved.driver, ready: saved.ready })}`);
  }
  const test = await page.evaluate(async () => window.electronAPI.invoke('storage:test', {}));
  console.log(`工作区 ${WORKDIR} 已配置 COS：${bucket}/${region}`);
  console.log(`凭证位置 ${saved.credentials.mode}，连通性检查：${test.checks.join(' / ')}`);
  await page.evaluate(() => document.querySelector('[data-tm-nav-item="settings"]')?.click()).catch(() => {});
} finally {
  try { await browser?.disconnect(); } catch { /* 已断开 */ }
  spawned.kill();
  for (let i = 0; i < 30 && await reachable(); i += 1) await sleep(300);
}
