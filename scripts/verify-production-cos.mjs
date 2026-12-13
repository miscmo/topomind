/**
 * 真实工作区的 COS 端到端自检（不需要任何环境变量）。
 *
 * 用法：node scripts/verify-production-cos.mjs --work-dir D:/Document/NoteBook
 *       本地原件外移后追加 --backup-dir D:/Document/NoteBook-Attachments/backup
 *
 * 启动本机默认 profile 的应用、显式剔除 COS 环境变量，进入工作区后验证：
 * 凭证库已解锁、驱动被强制为 cos、真实附件经统一抽象回源成 local-file://、
 * 读回字节与本地原件一致、<img> 真实加载成功、缓存文件落盘。
 * 只读校验，不上传、不删除、不改写任何业务数据。
 */
import puppeteer from 'puppeteer';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assetStorageKey } from '../electron/services/storage/storage-key.js';

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.TOPOMIND_PROD_CDP_PORT || 9256);
const CDP_URL = `http://127.0.0.1:${PORT}`;
const WORKDIR = path.resolve(process.argv[process.argv.indexOf('--work-dir') + 1] || '');
const BACKUP_ARG = process.argv.indexOf('--backup-dir');
const BACKUP_DIR = BACKUP_ARG >= 0 ? path.resolve(process.argv[BACKUP_ARG + 1] || '') : '';
// 原件外移备份后从备份根按同一套目录规则挑选样本；不指定时仍扫工作区 kbs。
const SCAN_ROOT = BACKUP_DIR || path.join(WORKDIR, 'kbs');
if (!WORKDIR || !fs.existsSync(path.join(WORKDIR, 'kbs'))) throw new Error('请用 --work-dir 指向有效工作区');
const KB_NAME = fs.readdirSync(path.join(WORKDIR, 'kbs'), { withFileTypes: true })
  .find((entry) => entry.isDirectory())?.name || '';

/** 从本地原件里挑一个真实附件，反推 cardPath 与 attachmentRef。 */
function pickAttachment() {
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '_attach') {
          const file = fs.readdirSync(abs, { withFileTypes: true }).find((e) => e.isFile());
          if (file) {
            return {
              abs: path.join(abs, file.name),
              cardPath: path.relative(SCAN_ROOT, dir).split(path.sep).join('/'),
              ref: `_attach/${file.name}`,
            };
          }
        }
        const found = walk(abs);
        if (found) return found;
      }
    }
    return null;
  }
  return walk(SCAN_ROOT);
}
const picked = pickAttachment();
if (!picked) throw new Error('工作区找不到附件原件');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function reachable() {
  try { return (await fetch(`${CDP_URL}/json/version`)).ok; } catch { return false; }
}
if (await reachable()) throw new Error(`端口 ${PORT} 已被占用`);
const exe = path.join(PROJECT, 'node_modules', 'electron', 'dist',
  process.platform === 'win32' ? 'electron.exe' : 'electron');
const childEnv = { ...process.env };
delete childEnv.ELECTRON_RUN_AS_NODE;
for (const key of Object.keys(childEnv)) {
  if (/^(TOPOMIND|COS)_COS_|^COS_(SECRET|BUCKET|REGION)/i.test(key)) delete childEnv[key];
}
const spawned = spawn(exe, ['.', `--remote-debugging-port=${PORT}`], {
  cwd: PROJECT, env: childEnv, stdio: 'ignore', detached: false,
});
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
};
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
  check('进入真实工作区', await page.evaluate(() => !!document.querySelector('.react-flow__node')));

  const config = await page.evaluate(async () => window.electronAPI.invoke('storage:config:get'));
  check('凭证库已解锁且强制 COS', config.ready && config.driver === 'cos' && !config.credentials.locked,
    `${config.driver} / ${config.credentials.mode} / ready=${config.ready}`);
  check('存储配置不再暴露 legacy 旁路字段', !('legacyEnabled' in config));
  check('附件反推路径与统一解析层一致',
    assetStorageKey(picked.cardPath, picked.ref) === `${picked.cardPath}/${picked.ref}`);

  const url = await page.evaluate(async (dir, card, ref) =>
    window.electronAPI.invoke('db:getAttachmentAbsoluteUrl', dir, card, ref),
  WORKDIR, picked.cardPath, picked.ref);
  check('真实附件解析为稳定本地地址', /^local-file:\/\//.test(url || ''), String(url).slice(0, 140));
  const canonical = await page.evaluate(async (dir, card, ref) =>
    window.electronAPI.invoke('db:getAttachmentAbsoluteUrl', dir, card, ref, true),
  WORKDIR, picked.cardPath, picked.ref);
  const canonicalText = String(canonical || '');
  check('规范 https 地址可展示且不含签名参数',
    /^https:\/\/[^\s?]+\.myqcloud\.com\//.test(canonicalText)
    && !canonicalText.includes('?') && !canonicalText.includes('q-ak'),
    canonicalText.slice(0, 160));
  const dataUrl = await page.evaluate(async (dir, card, ref) =>
    window.electronAPI.invoke('db:readAttachmentDataUrl', dir, card, ref),
  WORKDIR, picked.cardPath, picked.ref);
  const remote = Buffer.from(String(dataUrl).split(',')[1] || '', 'base64');
  const local = fs.readFileSync(picked.abs);
  check('回源字节与本地原件一致',
    crypto.createHash('sha256').update(remote).digest('hex')
      === crypto.createHash('sha256').update(local).digest('hex'),
    `${picked.cardPath}/${picked.ref}`);
  const loaded = await page.evaluate(async (src) => {
    const img = document.createElement('img');
    img.src = src;
    document.body.appendChild(img);
    await new Promise((resolve) => {
      const end = Date.now() + 15000;
      const tick = () => (img.complete || Date.now() > end) ? resolve() : setTimeout(tick, 100);
      tick();
    });
    const ok = img.naturalWidth > 0;
    img.remove();
    return ok;
  }, url);
  check('图片经 local-file 协议真实加载', loaded);
  const cacheDir = path.join(WORKDIR, '.topomind', 'storage-cache');
  check('回源缓存已落盘', fs.existsSync(cacheDir));
} finally {
  try { await browser?.disconnect(); } catch { /* 已断开 */ }
  spawned.kill();
  for (let i = 0; i < 30 && await reachable(); i += 1) await sleep(300);
}
const failed = results.filter((item) => !item.ok);
console.log(`\n${failed.length ? 'FAILED' : 'PASSED'} ${results.length - failed.length}/${results.length} checks`);
if (failed.length) process.exitCode = 1;
