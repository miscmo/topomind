/**
 * 存量附件全量迁移到腾讯云 COS。
 *
 * 用法：
 *   node scripts/migrate-attachments-to-cos.mjs --work-dir D:/Document/NoteBook [--dry-run | --verify]
 *   node scripts/migrate-attachments-to-cos.mjs --work-dir ... --limit 20 --concurrency 4
 *   本地原件已外移备份时：追加 --backup-dir D:/Document/NoteBook-Attachments/backup
 *
 * 凭证：TOPOMIND_COS_SECRET_ID / TOPOMIND_COS_SECRET_KEY（只在本进程内存里）。
 * bucket / region / keyPrefix 从 <workDir>/_config.json 的 storage 段读取，
 * 可用 TOPOMIND_COS_BUCKET / TOPOMIND_COS_REGION 覆盖，保证与运行时同一套地址规则。
 *
 * 契约：
 *  - key 一律经 assetStorageKey(scope, 相对引用) 生成，与运行时同一套解析层；
 *    keyPrefix 由 facade 统一加，这里产出的始终是业务 key；
 *  - __ROOT__ 的附件在 <workDir>/_attach，key 为 __ROOT__/_attach/<name>；
 *  - 只上传 + 校验，绝不删除、移动或改写任何本地原件；
 *  - 已存在且大小一致的对象直接跳过，可随时中断续跑。
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { createStorageFacade } from '../electron/services/storage/storage-facade.js';
import { assetStorageKey, setActiveAssetScopeNamespace } from '../electron/services/storage/storage-key.js';

function arg(name, fallback = '') {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')
    ? process.argv[i + 1] : fallback;
}
const has = (name) => process.argv.includes(name);
const WORK_DIR = path.resolve(arg('--work-dir', process.cwd()));
const KBS_DIR = path.join(WORK_DIR, 'kbs');
// 原件外移备份后，按同一套目录规则从备份根扫描；不指定时仍扫工作区。
const BACKUP_DIR = String(arg('--backup-dir', '')).trim();
const SCAN_ROOT = BACKUP_DIR ? path.resolve(BACKUP_DIR) : KBS_DIR;
const DRY_RUN = has('--dry-run');
const VERIFY_ONLY = has('--verify');
const LIMIT = Number(arg('--limit', '0')) || 0;
const CONCURRENCY = Math.max(1, Math.min(16, Number(arg('--concurrency', '4')) || 4));

const configRaw = JSON.parse(fs.readFileSync(path.join(WORK_DIR, '_config.json'), 'utf8'));
const section = configRaw.storage || {};
const common = section.common || {};
const cosPrivate = section.private?.cos || {};
const bucket = process.env.TOPOMIND_COS_BUCKET || cosPrivate.bucket;
const region = process.env.TOPOMIND_COS_REGION || cosPrivate.region;
const keyPrefix = String(common.keyPrefix || '').trim();
// 与运行时同一套键空间解析层，避免脚本自己拼出第二套地址规则。
setActiveAssetScopeNamespace(common.keyNamespace);
const secretId = process.env.TOPOMIND_COS_SECRET_ID || '';
const secretKey = process.env.TOPOMIND_COS_SECRET_KEY || '';
if (!fs.existsSync(KBS_DIR)) throw new Error(`kbs 目录不存在: ${KBS_DIR}`);
if (!bucket || !region) throw new Error('缺少 bucket / region：请在设置页保存配置或用 TOPOMIND_COS_BUCKET / TOPOMIND_COS_REGION 指定');
if (!DRY_RUN && !secretId && !secretKey) {
  throw new Error('缺少 TOPOMIND_COS_SECRET_ID / TOPOMIND_COS_SECRET_KEY');
}

/** 递归收集 `_attach` 与 `_docs/assets` 下的普通文件（不跟随符号链接）。 */
function collect() {
  const found = [];
  const skipped = [];
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const name = path.basename(dir);
    const parent = path.basename(path.dirname(dir));
    const isAttach = name === '_attach';
    const isCardAsset = name === 'assets' && parent === '_docs';
    if (isAttach || isCardAsset) {
      // 反推节点作用域与节点内相对引用，再交给统一解析层拼 key。
      const scopeBase = isAttach ? path.dirname(dir) : path.dirname(path.dirname(dir));
      const cardPath = path.relative(SCAN_ROOT, scopeBase).split(path.sep).join('/');
      const relDir = isAttach ? '_attach' : '_docs/assets';
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const abs = path.join(dir, entry.name);
        let key;
        try { key = assetStorageKey(cardPath, `${relDir}/${entry.name}`); }
        catch (error) { skipped.push({ abs, reason: error.message }); continue; }
        found.push({ abs, key, size: fs.statSync(abs).size });
      }
      return; // 这两类目录不允许子目录承载业务引用
    }
    for (const entry of entries) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name));
    }
  }
  walk(SCAN_ROOT);
  // 备份根里 __ROOT__/_attach 已被普通遍历覆盖，不再额外扫工作区根目录。
  const rootAttach = path.join(WORK_DIR, '_attach');
  if (!BACKUP_DIR && fs.existsSync(rootAttach)) {
    for (const entry of fs.readdirSync(rootAttach, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const abs = path.join(rootAttach, entry.name);
      let key;
      try { key = assetStorageKey('__ROOT__', `_attach/${entry.name}`); }
      catch (error) { skipped.push({ abs, reason: error.message }); continue; }
      found.push({ abs, key, size: fs.statSync(abs).size });
    }
  }
  return { found, skipped };
}

const { found, skipped } = collect();
if (found.length === 0) {
  const hint = '未扫描到任何附件原件；若已外移备份，请追加 --backup-dir <备份目录>/backup';
  // --verify 遇到空集合会误报「全部一致」，必须直接拒绝。
  if (VERIFY_ONLY) throw new Error(hint);
  console.warn(`警告：${hint}`);
}
const totalBytes = found.reduce((sum, item) => sum + item.size, 0);
console.log(`工作区: ${WORK_DIR}`);
console.log(`桶: ${bucket} / ${region} / 前缀: ${keyPrefix || '(无)'}`);
console.log(`待迁移: ${found.length} 个文件, ${(totalBytes / 1048576).toFixed(2)} MB`);
if (skipped.length) {
  console.log(`跳过 ${skipped.length} 个不符合 key 契约的文件名:`);
  for (const item of skipped.slice(0, 20)) console.log(`  ${item.abs} → ${item.reason}`);
}
if (DRY_RUN) {
  console.log('\n样例 key:');
  for (const item of found.slice(0, 8)) console.log(`  ${keyPrefix ? keyPrefix + '/' : ''}${item.key}  (${item.size} B)`);
  console.log('\n--dry-run 未上传任何对象。');
  process.exit(skipped.length ? 0 : 0);
}

const storage = await createStorageFacade({
  config: {
    driver: 'cos',
    common: { ...common, cache: { ...(common.cache || {}), enabled: false } },
    private: { cos: { ...cosPrivate, bucket, region, secretId, secretKey } },
    legacy: { enabled: false },
  },
  workDir: WORK_DIR,
});

/** 已上传对象清单，用于断点续传与最终核对（facade.list 返回的是已去掉前缀的业务 key）。 */
const remote = new Map((await storage.list('')).map((item) => [item.key, item.size]));
console.log(`远端已有对象: ${remote.size}`);

const pending = found.filter((item) => remote.get(item.key) !== item.size);
console.log(`需要上传: ${pending.length}，已一致跳过: ${found.length - pending.length}`);
const targets = LIMIT ? pending.slice(0, LIMIT) : pending;
if (VERIFY_ONLY) {
  console.log(`--verify：${targets.length} 个对象尚未一致。`);
  await storage.dispose();
  process.exit(targets.length ? 1 : 0);
}

let uploaded = 0;
let uploadedBytes = 0;
let failed = 0;
let cursor = 0;
const started = Date.now();
async function worker() {
  while (true) {
    const index = cursor++;
    if (index >= targets.length) return;
    const item = targets[index];
    try {
      const buffer = fs.readFileSync(item.abs);
      if (buffer.length > 200 * 1024 * 1024) throw new Error('超出存储层上限 200MB');
      await storage.upload(item.key, buffer);
      const check = await storage.download(item.key);
      if (crypto.createHash('sha256').update(buffer).digest('hex')
        !== crypto.createHash('sha256').update(check).digest('hex')) {
        throw new Error('上传后校验不一致');
      }
      uploaded += 1;
      uploadedBytes += buffer.length;
      if (uploaded % 100 === 0) {
        console.log(`  进度 ${uploaded}/${targets.length}，${(uploadedBytes / 1048576).toFixed(1)} MB`);
      }
    } catch (error) {
      failed += 1;
      console.error(`  失败 ${item.key}: ${error.message}`);
    }
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

const finalRemote = new Map((await storage.list('')).map((item) => [item.key, item.size]));
const missing = found.filter((item) => finalRemote.get(item.key) !== item.size);
console.log(`\n上传 ${uploaded} 个 (${(uploadedBytes / 1048576).toFixed(2)} MB)，失败 ${failed}，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
console.log(`最终核对：${found.length - missing.length}/${found.length} 个对象大小一致，远端对象总数 ${finalRemote.size}`);
if (missing.length) {
  for (const item of missing.slice(0, 20)) console.log(`  缺失/不一致: ${item.key}`);
}
await storage.dispose();
process.exit(failed || missing.length ? 1 : 0);
