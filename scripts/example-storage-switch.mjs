/**
 * 可插拔存储组件使用示例。
 *
 * 运行：node scripts/example-storage-switch.mjs
 *
 * 要点：below 的 businessWorkflow 只依赖统一抽象的 5 项能力，
 * 切换存储**只改配置**，业务调用逻辑一行都不用动。
 */
import nodeFs from 'node:fs';
import nodeOs from 'node:os';
import nodePath from 'node:path';
import { createStorageFacade } from '../electron/services/storage/storage-facade.js';
import { registerStorageDriver } from '../electron/services/storage/storage-registry.js';

async function businessWorkflow(storage) {
  const key = '计算机/深度学习/_attach/diagram.png';
  await storage.upload(key, Buffer.from('same-business-code'));
  const url = await storage.getAccessUrl(key);
  const exists = await storage.exists(key);
  const body = (await storage.download(key)).toString('utf8');
  await storage.remove(key);
  return { url, exists, body, stillExists: await storage.exists(key) };
}

// 一个虚构的第三个驱动：证明扩展只需新增适配器实现，无需改业务或注册表核心。
registerStorageDriver('memory', () => {
  const files = new Map();
  return {
    driver: 'memory',
    extensions: {},
    async upload(key, data) { files.set(key, Buffer.from(data)); return { key, size: files.get(key).length }; },
    async download(key) { return files.get(key) || Buffer.alloc(0); },
    async remove(key) { files.delete(key); },
    async getAccessUrl(key) { return `memory://${key}`; },
    async exists(key) { return files.has(key); },
  };
});

const workDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'tm-storage-example-'));

// 仅此处的配置不同；COS 用注入的假客户端，示例不需要真实凭证或网络。
const fakeCosClient = {
  putObject: (p, cb) => { fakeCosClient.data.set(p.Key, p.Body); cb(null, {}); },
  getObject: (p, cb) => cb(null, { Body: fakeCosClient.data.get(p.Key) }),
  deleteObject: (p, cb) => { fakeCosClient.data.delete(p.Key); cb(null, {}); },
  getObjectUrl: (p, cb) => cb(null, { Url: `https://example.cos.ap-guangzhou.myqcloud.com/${p.Key}?sign=demo` }),
  headObject: (p, cb) => fakeCosClient.data.has(p.Key) ? cb(null, {}) : cb({ statusCode: 404 }),
  data: new Map(),
};

const configs = {
  local: {
    driver: 'local',
    common: { keyPrefix: '', maxFileBytes: 20 * 1024 * 1024, accessUrlTtlSeconds: 3600 },
    private: { local: { rootDir: workDir } },
    legacy: { enabled: true, driver: 'local', probe: true },
  },
  cos: {
    driver: 'cos',
    common: { keyPrefix: '', maxFileBytes: 20 * 1024 * 1024, accessUrlTtlSeconds: 3600 },
    private: {
      cos: { bucket: 'demo-1250000000', region: 'ap-guangzhou', secretId: 'demo', secretKey: 'demo', cosClient: fakeCosClient },
    },
    legacy: { enabled: false },
  },
  // 同一个 cos 驱动，只是关掉公共的本地回源缓存：地址变成签名 URL，业务代码仍不变。
  'cos-signed': {
    driver: 'cos',
    common: {
      keyPrefix: '', maxFileBytes: 20 * 1024 * 1024, accessUrlTtlSeconds: 3600,
      cache: { enabled: false },
    },
    private: {
      cos: { bucket: 'demo-1250000000', region: 'ap-guangzhou', secretId: 'demo', secretKey: 'demo', cosClient: fakeCosClient },
    },
    legacy: { enabled: false },
  },
  memory: {
    driver: 'memory',
    common: { keyPrefix: '', maxFileBytes: 20 * 1024 * 1024, accessUrlTtlSeconds: 3600 },
    private: {},
    legacy: { enabled: false },
  },
};

for (const [driver, config] of Object.entries(configs)) {
  const storage = await createStorageFacade({ config, workDir });
  const result = await businessWorkflow(storage);
  const shownUrl = result.url.includes('?') ? `${result.url.split('?')[0]}?…` : result.url;
  console.log(`[${driver}] url=${shownUrl} exists=${result.exists} body=${result.body} removed=${!result.stillExists}`);
  await storage.dispose();
}
nodeFs.rmSync(workDir, { recursive: true, force: true });
console.log('\n切换存储只改了 config，businessWorkflow 完全没动。');
console.log('远程驱动默认开启 common.cache 本地回源缓存，所以地址仍是稳定的 local-file://；关掉后才是会过期的签名 URL。');
