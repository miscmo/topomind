/**
 * 腾讯云 COS 连通性与最小权限自检。
 *
 * 运行（凭证只从环境变量读，绝不落盘、不打印）：
 *   TOPOMIND_COS_SECRET_ID=xxx TOPOMIND_COS_SECRET_KEY=xxx \
 *   TOPOMIND_COS_BUCKET=topomind-1253409625 TOPOMIND_COS_REGION=ap-beijing \
 *   node scripts/check-cos-connectivity.mjs
 *
 * 可选：TOPOMIND_COS_KEY_PREFIX（默认 topomind）、TOPOMIND_COS_STS_URL（临时密钥）。
 * 只写一个 __connectivity__ 下的临时对象并在结束时删除，不触碰任何已有数据。
 */
import nodeOs from 'node:os';
import { createStorageFacade } from '../electron/services/storage/storage-facade.js';
import { isStorageError } from '../electron/services/storage/storage-error.js';

const env = process.env;
const secretId = env.TOPOMIND_COS_SECRET_ID || env.COS_SECRET_ID || '';
const secretKey = env.TOPOMIND_COS_SECRET_KEY || env.COS_SECRET_KEY || '';
const stsUrl = env.TOPOMIND_COS_STS_URL || '';
const bucket = env.TOPOMIND_COS_BUCKET || env.COS_BUCKET || '';
const region = env.TOPOMIND_COS_REGION || env.COS_REGION || '';
const keyPrefix = env.TOPOMIND_COS_KEY_PREFIX || 'topomind';

if (!bucket || !region || (!(secretId && secretKey) && !stsUrl)) {
  console.error('缺少环境变量：TOPOMIND_COS_BUCKET / TOPOMIND_COS_REGION，'
    + '以及 TOPOMIND_COS_SECRET_ID + TOPOMIND_COS_SECRET_KEY 或 TOPOMIND_COS_STS_URL');
  process.exit(2);
}

let passed = 0;
async function step(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    const code = isStorageError(error) ? error.code : '';
    console.error(`FAIL  ${name}${code ? ` [${code}]` : ''}\n      ${error && error.message || error}`);
    process.exitCode = 1;
    throw error;
  }
}

const config = {
  driver: 'cos',
  common: { keyPrefix, cache: { enabled: false } },
  private: { cos: { bucket, region, ...(stsUrl ? { stsUrl } : { secretId, secretKey }) } },
  legacy: { enabled: false },
};
const probeKey = `__connectivity__/${Date.now()}-${Math.random().toString(36).slice(2)}.txt`;
const body = Buffer.from('topomind-cos-connectivity-probe');
const facade = await createStorageFacade({ config, workDir: nodeOs.tmpdir() });

console.log(`COS 自检：bucket=${bucket} region=${region} prefix=${keyPrefix} auth=${stsUrl ? 'sts' : 'secret'}`);
try {
  await step('PutObject 上传', async () => {
    const result = await facade.upload(probeKey, body);
    if (result.size !== body.length) throw new Error('上传返回的大小不一致');
  });
  await step('HeadObject 存在判断', async () => {
    if (await facade.exists(probeKey) !== true) throw new Error('headObject 未找到刚上传的对象');
  });
  await step('GetBucket 列表', async () => {
    const items = await facade.list('__connectivity__');
    if (!items.some((item) => item.key.endsWith(probeKey.split('/').pop()))) {
      throw new Error('列表中找不到探针对象（需要 cos:GetBucket 权限）');
    }
  });
  await step('GetObject 下载', async () => {
    const downloaded = await facade.download(probeKey);
    if (!downloaded.equals(body)) throw new Error('下载内容不一致');
  });
  await step('私有读签名 URL 可访问', async () => {
    const url = await facade.getAccessUrl(probeKey);
    if (!/^https:\/\//.test(url)) throw new Error(`期望 https 签名 URL，实际 ${url.slice(0, 40)}`);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`签名 URL 返回 HTTP ${response.status}`);
    if (!Buffer.from(await response.arrayBuffer()).equals(body)) throw new Error('签名 URL 内容不一致');
  });
  await step('不带签名时拒绝匿名读取（私有读）', async () => {
    const plain = `https://${bucket}.cos.${region}.myqcloud.com/${keyPrefix}/${probeKey}`;
    const response = await fetch(plain);
    if (response.status !== 403 && response.status !== 404) {
      throw new Error(`期望 403，实际 ${response.status}：存储桶可能不是私有读`);
    }
  });
  await step('DeleteObject 删除', async () => {
    await facade.remove(probeKey);
    if (await facade.exists(probeKey) !== false) throw new Error('删除后 headObject 仍能找到对象');
  });
} finally {
  // 中途失败也要清掉探针，避免留下孤儿对象。
  try { await facade.remove(probeKey); } catch { /* 已删或权限不足时忽略 */ }
  await facade.dispose();
}
console.log(`\nCOS_CONNECTIVITY_PASSED (${passed} checks)`);
