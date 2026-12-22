/** 可插拔存储组件门禁：覆盖 9 条实现要求，纯 Node 运行，不需要真实 COS 凭证。 */
import assert from 'node:assert/strict';
import nodeFs from 'node:fs';
import nodeOs from 'node:os';
import nodePath from 'node:path';
import { STORAGE_CAPABILITIES, assertStorageAdapter } from '../electron/services/storage/storage-adapter.js';
import {
  StorageError, StorageErrorCode, isStorageError, wrapStorageError,
} from '../electron/services/storage/storage-error.js';
import {
  normalizeStorageKey, isStorageKey, storageKeyFromAttachmentRef, attachmentRefFromStorageKey,
  cardAssetStorageKey, assetStorageKey, resolveAssetScope,
  getActiveAssetScopeNamespace, setActiveAssetScopeNamespace,
  ASSET_SCOPE_PATH_V1, DEFAULT_ASSET_SCOPE_NAMESPACE,
} from '../electron/services/storage/storage-key.js';
import {
  resolveStorageConfig, getDriverPrivateOptions, resolveEnvReferences, storageConfigFromAppConfig,
} from '../electron/services/storage/storage-config.js';
import {
  registerStorageDriver, listStorageDrivers, clearStorageDrivers,
  installBuiltinStorageDrivers, createStorageAdapter,
} from '../electron/services/storage/storage-registry.js';
import { createStorageFacade } from '../electron/services/storage/storage-facade.js';
import { createLocalFileAdapter } from '../electron/services/storage/adapters/local-file-adapter.js';
import { sniffBlobMimeType, mimeTypeFromKey } from '../electron/services/blob-mime.js';
import { createCosAdapter } from '../electron/services/storage/adapters/cos-adapter.js';
import { createAttachmentService } from '../scripts/legacy-fixtures/electron/services/attachment-service.js';
import {
  createStorageCache, BLOB_URL_HOST, buildBlobCacheUrl, parseBlobCacheUrl,
} from '../electron/services/storage/storage-cache.js';
import { readMainProcessSource, readPreloadContractSource } from './lib/electron-sources.mjs';

let passed = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    passed += 1;
    console.log(`  ok  ${name}`);
  }, (error) => {
    console.error(`FAIL  ${name}\n      ${error && error.stack || error}`);
    process.exitCode = 1;
  });
}

const tmp = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'tm-storage-verify-'));
process.on('exit', () => nodeFs.rmSync(tmp, { recursive: true, force: true }));

function fakeCosClient(seed = {}) {
  const data = new Map(Object.entries(seed));
  return {
    data,
    putObject: (p, cb) => { data.set(p.Key, p.Body); cb(null, {}); },
    getObject: (p, cb) => data.has(p.Key) ? cb(null, { Body: data.get(p.Key) }) : cb({ statusCode: 404, code: 'NoSuchKey' }),
    deleteObject: (p, cb) => { data.delete(p.Key); cb(null, {}); },
    getObjectUrl: (p, cb) => cb(null, { Url: `https://cos.example/${p.Key}?sign=x` }),
    headObject: (p, cb) => data.has(p.Key) ? cb(null, {}) : cb({ statusCode: 404, code: 'NoSuchKey' }),
    getBucket: (p, cb) => cb(null, {
      Contents: [...data.entries()]
        .filter(([key]) => key.startsWith(p.Prefix || ''))
        .map(([key, value]) => ({ Key: key, Size: String(value.length), LastModified: new Date().toISOString() })),
    }),
  };
}
const cosPrivate = (client) => ({
  cos: { bucket: 'b-1250000000', region: 'ap-guangzhou', secretId: 'id', secretKey: 'key', cosClient: client },
});
function makeAttachmentService(getStorage, extra = {}) {
  const noop = () => {};
  return createAttachmentService({
    attachmentDir: () => '', attachmentRefToPath: () => '', deleteTrashItem: noop,
    ensureDir: noop, extFromMime: (m) => String(m || '').split('/').pop() || 'png',
    listTrashItems: () => [], readJsonFile: () => ({}),
    requireAttachmentSize: (n) => { if (n > 1024) throw new Error('too big'); },
    requirePublicHttpUrl: async (u) => new URL(u), requireSafeOpenAttachment: noop,
    requireValidWorkDir: (d) => d, safeFileName: (n) => String(n || 'image').trim(),
    shell: {}, uniqueFilePath: (d, n) => nodePath.join(d, n),
    validateAbsolutePath: (p) => p, trashPathWithinDir: () => true,
    getStorage, ...extra,
  });
}

const baseConfig = (driver, privateConfig, extra = {}) => ({
  driver,
  common: { keyPrefix: '', maxFileBytes: 1024, accessUrlTtlSeconds: 600 },
  private: privateConfig,
  ...extra,
});

async function main() {
  console.log('可插拔存储组件门禁');

  // 要求 1：依赖倒置 + 统一契约
  await check('契约固定 5 项能力', () => {
    assert.deepEqual([...STORAGE_CAPABILITIES], ['upload', 'download', 'remove', 'getAccessUrl', 'exists']);
    assert.throws(() => assertStorageAdapter({ driver: 'x', upload() {} }), /缺少能力 download/);
    assert.throws(() => assertStorageAdapter({ upload() {}, download() {}, remove() {}, getAccessUrl() {}, exists() {} }), /driver/);
  });
  await check('业务源码不引入云存储 SDK', () => {
    const roots = ['electron/main.js', 'electron/app', 'electron/ipc', 'scripts/legacy-fixtures/electron/services/attachment-service.js', 'scripts/legacy-fixtures/electron/file-service.js', 'src'];
    const files = [];
    const walk = (p) => {
      const full = nodePath.join(process.cwd(), p);
      if (nodeFs.statSync(full).isFile()) {
        if (/\.(ts|tsx|js|jsx)$/.test(p)) files.push(p);
        return;
      }
      for (const entry of nodeFs.readdirSync(full, { withFileTypes: true })) {
        const next = nodePath.join(p, entry.name);
        if (entry.isDirectory()) walk(next);
        else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) files.push(next);
      }
    };
    roots.forEach(walk);
    const offenders = files.filter((f) => /cos-nodejs-sdk-v5|ali-oss|@aws-sdk\/client-s3/.test(nodeFs.readFileSync(nodePath.join(process.cwd(), f), 'utf8')));
    assert.deepEqual(offenders, []);
  });

  // 要求 2：平台无关 key
  await check('key 规范化与非法输入拒绝', () => {
    assert.equal(normalizeStorageKey('a\\b/_attach/c.png'), 'a/b/_attach/c.png');
    for (const bad of ['', '/a/b', '../a', 'a/../b', 'https://cos.example/a.png', 'cos://bucket/a', 'a?x=1']) {
      assert.equal(isStorageKey(bad), false, `应拒绝 ${bad}`);
      assert.throws(() => normalizeStorageKey(bad), /INVALID_KEY|key/);
    }
  });
  await check('附件引用与存储 key 互转', () => {
    const key = storageKeyFromAttachmentRef('计算机/深度学习', '_attach/diagram.png');
    assert.equal(key, '计算机/深度学习/_attach/diagram.png');
    assert.equal(attachmentRefFromStorageKey(key), '_attach/diagram.png');
    assert.equal(storageKeyFromAttachmentRef('__ROOT__', '_attach/cover.png', 'topomind'),
      'topomind/__ROOT__/_attach/cover.png');
  });
  await check('作用域解析层是所有 key 的唯一拼装入口', () => {
    assert.equal(ASSET_SCOPE_PATH_V1, DEFAULT_ASSET_SCOPE_NAMESPACE);
    assert.equal(getActiveAssetScopeNamespace(), ASSET_SCOPE_PATH_V1);
    assert.equal(resolveAssetScope('计算机/深度学习'), '计算机/深度学习');
    assert.equal(resolveAssetScope(''), '__ROOT__');
    assert.equal(resolveAssetScope('  '), '__ROOT__');
    assert.equal(assetStorageKey('计算机/深度学习', '_attach/a.png'),
      storageKeyFromAttachmentRef('计算机/深度学习', '_attach/a.png'));
    assert.equal(assetStorageKey('计算机/深度学习', '_docs/assets/b.png'),
      cardAssetStorageKey('计算机/深度学习', 'assets/b.png'));
    assert.equal(assetStorageKey('', '_attach/c.png'), '__ROOT__/_attach/c.png');
    assert.throws(() => resolveAssetScope('a', 'id-v2'),
      (e) => isStorageError(e) && e.code === StorageErrorCode.INVALID_CONFIG);
    assert.throws(() => setActiveAssetScopeNamespace('id-v2'),
      (e) => isStorageError(e) && e.code === StorageErrorCode.INVALID_CONFIG);
    assert.equal(getActiveAssetScopeNamespace(), ASSET_SCOPE_PATH_V1);
  });
  await check('配置固化键空间版本与工作区身份', () => {
    const defaults = resolveStorageConfig({}, { requiredDriver: null });
    assert.equal(defaults.common.keyNamespace, ASSET_SCOPE_PATH_V1);
    assert.equal(defaults.common.workspaceId, '');
    const custom = resolveStorageConfig(
      { common: { keyNamespace: 'path-v1', workspaceId: 'ws-1' } }, { requiredDriver: null }
    );
    assert.equal(custom.common.workspaceId, 'ws-1');
    assert.throws(
      () => resolveStorageConfig({ common: { keyNamespace: 'id-v2' } }, { requiredDriver: null }),
      (e) => isStorageError(e) && e.code === StorageErrorCode.INVALID_CONFIG
    );
  });

  // 要求 3 + 6：两类适配器与扩展点
  await check('本地适配器完整实现契约', async () => {
    const adapter = assertStorageAdapter(createLocalFileAdapter({ rootDir: tmp, maxFileBytes: 1024 }));
    const key = 'x/_attach/a.png';
    assert.equal(await adapter.exists(key), false);
    await adapter.upload(key, Buffer.from('abc'));
    assert.equal(await adapter.exists(key), true);
    assert.equal((await adapter.download(key)).toString(), 'abc');
    assert.match(await adapter.getAccessUrl(key), /^local-file:\/\//);
    await adapter.remove(key);
    assert.equal(await adapter.exists(key), false);
  });
  await check('COS 适配器 SDK 错误统一映射', async () => {
    const adapter = assertStorageAdapter(await createCosAdapter({
      bucket: 'b', region: 'r', secretId: 'i', secretKey: 'k', cosClient: fakeCosClient(),
    }));
    assert.equal(await adapter.exists('x/_attach/a.png'), false);
    await assert.rejects(adapter.download('x/_attach/a.png'), (e) =>
      isStorageError(e) && e.code === StorageErrorCode.NOT_FOUND && e.driver === 'cos');
    assert.ok(adapter.extensions.imageProcess && adapter.extensions.listObjects);
  });
  await check('COS 规范地址只用于展示且不含签名参数', async () => {
    const config = {
      driver: 'cos',
      common: { keyPrefix: 'topomind', cache: { enabled: false } },
      private: { cos: { bucket: 'b-1250000000', region: 'ap-beijing', secretId: 'i', secretKey: 'k' } },
    };
    const facade = await createStorageFacade({ config, adapterExtras: { cosClient: fakeCosClient() } });
    const url = await facade.callExtension('objectUrl', 'getCanonicalUrl', '计算机/card-1/_attach/图 1.png');
    assert.equal(url,
      'https://b-1250000000.cos.ap-beijing.myqcloud.com/topomind/%E8%AE%A1%E7%AE%97%E6%9C%BA/card-1/_attach/%E5%9B%BE%201.png');
    assert.ok(!url.includes('?') && !url.includes('q-ak') && !url.includes('q-sign'));
    await facade.dispose();
  });
  await check('新增驱动只需注册一个适配器实现', async () => {
    registerStorageDriver('third', () => createLocalFileAdapter({ rootDir: nodePath.join(tmp, 'third') }));
    assert.ok(listStorageDrivers().includes('third'));
    assert.equal((await createStorageAdapter('third')).driver, 'local');
    await assert.rejects(createStorageAdapter('nonexistent'), (e) =>
      isStorageError(e) && e.code === StorageErrorCode.DRIVER_NOT_FOUND);
    clearStorageDrivers();
    installBuiltinStorageDrivers();
  });

  // 要求 4：配置驱动
  await check('配置区分公共/私有且无历史旁路段', () => {
    assert.equal(storageConfigFromAppConfig({}).driver, 'local');
    assert.equal('legacy' in storageConfigFromAppConfig({}), false);
    const config = resolveStorageConfig(baseConfig('cos', cosPrivate(fakeCosClient())));
    assert.equal(config.driver, 'cos');
    assert.equal(config.common.maxFileBytes, 1024);
    assert.equal(getDriverPrivateOptions(config, 'cos').bucket, 'b-1250000000');
    assert.deepEqual(getDriverPrivateOptions(config, 'local'), {});
  });
  await check('私有参数支持环境变量引用', () => {
    const env = { TOPOMIND_TEST_SECRET: 'resolved-key' };
    assert.equal(resolveEnvReferences('${ENV:TOPOMIND_TEST_SECRET}', env), 'resolved-key');
    assert.equal(resolveEnvReferences('env:TOPOMIND_TEST_SECRET', env), 'resolved-key');
    assert.throws(() => resolveEnvReferences('env:MISSING', env),
      (e) => isStorageError(e) && e.code === StorageErrorCode.INVALID_CONFIG);
    const config = resolveStorageConfig({ private: { cos: { secretKey: 'env:TOPOMIND_TEST_SECRET' } } }, { env });
    assert.equal(getDriverPrivateOptions(config, 'cos').secretKey, 'resolved-key');
  });
  await check('启动时按配置自动加载对应适配器', async () => {
    const local = await createStorageFacade({ config: baseConfig('local', { local: { rootDir: tmp } }), workDir: tmp });
    const cos = await createStorageFacade({ config: baseConfig('cos', cosPrivate(fakeCosClient())), workDir: tmp });
    assert.equal(local.driver, 'local');
    assert.equal(cos.driver, 'cos');
    await local.dispose(); await cos.dispose();
  });

  // 要求 5：统一错误
  await check('统一错误封装幂等且码稳定', () => {
    const original = new StorageError(StorageErrorCode.SIZE_EXCEEDED, 'too big', { driver: 'cos' });
    assert.equal(wrapStorageError(original), original);
    const wrapped = wrapStorageError(Object.assign(new Error('boom'), { statusCode: 403 }), {
      classify: (e) => e.statusCode === 403 ? StorageErrorCode.ACCESS_DENIED : StorageErrorCode.UNKNOWN,
      driver: 'cos', key: 'k',
    });
    assert.ok(isStorageError(wrapped));
    assert.equal(wrapped.code, StorageErrorCode.ACCESS_DENIED);
    assert.equal(wrapped.driver, 'cos');
    assert.equal(wrapped.key, 'k');
    assert.equal(wrapped.retryable, false);
    assert.ok(wrapped.cause instanceof Error);
  });

  // 离线能力：远程驱动的本地回源缓存 + 签名 URL 刷新
  await check('回源缓存：稳定地址、write-through、断网可读', async () => {
    const client = fakeCosClient();
    const original = client.getObject;
    let gets = 0;
    client.getObject = (p, cb) => { gets += 1; return original(p, cb); };
    const facade = await createStorageFacade({ config: baseConfig('cos', cosPrivate(client)), workDir: tmp });
    await facade.upload('缓存测试/_attach/a.png', Buffer.from('cached-bytes'));
    const url = await facade.getAccessUrl('缓存测试/_attach/a.png');
    assert.match(url, /^local-file:\/\//);
    assert.match(url, /^local-file:\/\/tm-blob\//, '缓存地址必须走 tm-blob 授权模型，不暴露缓存真实路径');
    const parsedUrl = parseBlobCacheUrl(url);
    assert.equal(parsedUrl?.key, '缓存测试/_attach/a.png', 'tm-blob 地址可还原业务 key');
    const cachedBlobPath = facade.resolveCachedBlobPath(parsedUrl.storeId, parsedUrl.key);
    assert.ok(cachedBlobPath && nodeFs.statSync(cachedBlobPath).isFile(),
      '门面可按 (storeId, key) 授权解析出缓存根内普通文件');
    assert.equal(gets, 0, 'write-through 后首次取地址不应回源');
    assert.equal(await facade.getAccessUrl('缓存测试/_attach/a.png'), url);
    assert.equal((await facade.download('缓存测试/_attach/a.png')).toString(), 'cached-bytes');
    assert.equal(gets, 0);
    client.getObject = (p, cb) => cb({ statusCode: 500, code: 'NetworkError' });
    assert.equal((await facade.download('缓存测试/_attach/a.png')).toString(), 'cached-bytes');
    assert.match(await facade.getAccessUrl('缓存测试/_attach/a.png'), /^local-file:\/\//);
    await facade.dispose();
  });
  await check('回源缓存：并发只回源一次、按存储实例隔离、删除同步清理', async () => {
    const client = fakeCosClient();
    const other = fakeCosClient();
    let gets = 0;
    const original = client.getObject;
    client.getObject = (p, cb) => { gets += 1; return original(p, cb); };
    const config = baseConfig('cos', cosPrivate(client));
    const facade = await createStorageFacade({ config, workDir: tmp });
    const key = '并发测试/_attach/a.png';
    client.data.set(key, Buffer.from('remote-bytes'));
    other.data.set(key, Buffer.from('other-bytes'));
    const urls = await Promise.all([facade.getAccessUrl(key), facade.getAccessUrl(key)]);
    assert.equal(urls[0], urls[1]);
    assert.equal(gets, 1, '同一 key 并发回源必须合并');
    const cachedPathOf = (facade, url) => {
      const parsed = parseBlobCacheUrl(url);
      assert.ok(parsed, `URL 必须是合法的 tm-blob 缓存地址: ${url}`);
      const resolved = facade.resolveCachedBlobPath(parsed.storeId, parsed.key);
      assert.ok(resolved, 'tm-blob 授权解析必须命中缓存根内的普通文件');
      return resolved;
    };
    const localPath = cachedPathOf(facade, urls[0]);
    assert.equal(nodeFs.readFileSync(localPath).toString(), 'remote-bytes');
    // 换桶/换配置后是另一个存储实例，缓存目录必须不同
    const freshConfig = baseConfig('cos', cosPrivate(other));
    freshConfig.private.cos.bucket = 'another-1250000000';
    await facade.reload(freshConfig);
    const otherUrl = await facade.getAccessUrl(key);
    assert.notEqual(otherUrl, urls[0]);
    const otherLocalPath = cachedPathOf(facade, otherUrl);
    assert.equal(nodeFs.readFileSync(otherLocalPath).toString(), 'other-bytes');
    await facade.remove(key);
    assert.equal(nodeFs.existsSync(otherLocalPath), false);
    assert.equal(other.data.has(key), false);
    await facade.dispose();
  });
  await check('缓存可关闭：签名 URL 与渲染层 TTL 刷新契约', async () => {
    const config = baseConfig('cos', cosPrivate(fakeCosClient()));
    config.common.cache = { enabled: false };
    const facade = await createStorageFacade({ config, workDir: tmp });
    await facade.upload('无缓存/_attach/a.png', Buffer.from('a'));
    assert.match(await facade.getAccessUrl('无缓存/_attach/a.png'), /^https:\/\//);
    const registry = nodeFs.readFileSync(
      nodePath.join(process.cwd(), 'src/features/documents/services/documentEditorRegistry.tsx'), 'utf8'
    );
    assert.match(registry, /SIGNED_URL_REFRESH_MS/);
    assert.match(registry, /pruneExpiredAttachmentUrls/);
    await facade.dispose();
  });
  await check('tm-blob 授权模型：地址编解码、拒绝越界/符号链接/非缓存路径', async () => {
    assert.equal(BLOB_URL_HOST, 'tm-blob');
    assert.equal(buildBlobCacheUrl('cos-abc', 'v3/abc123'), 'local-file://tm-blob/cos-abc/v3/abc123');
    assert.deepEqual(
      parseBlobCacheUrl(buildBlobCacheUrl('cos-abc', '计算机/_attach/图 1.png')),
      { storeId: 'cos-abc', key: '计算机/_attach/图 1.png' },
      'tm-blob 地址编解码可往返（含中文与空格段）'
    );
    for (const bad of [
      'local-file://tm-card/doc_x/a.html',
      'local-file://tm-blob/cos-abc',
      'local-file://tm-blob/Bad%20Store/a.png',
      'local-file://tm-blob/cos-abc/a.png/',
      'local-file://tm-blob/cos-abc/a//b',
      'local-file://tm-blob/cos-abc/a%5Cb',
      'local-file://tm-blob/cos-abc/a.png?x=1',
      'local-file://tm-blob/cos-abc/a.png#frag',
    ]) {
      assert.equal(parseBlobCacheUrl(bad), null, `非法 tm-blob 地址必须拒绝: ${bad}`);
    }

    const facade = await createStorageFacade({ config: baseConfig('cos', cosPrivate(fakeCosClient())), workDir: tmp });
    await facade.upload('授权测试/_attach/a.png', Buffer.from('auth-bytes'));
    const blobUrl = await facade.getAccessUrl('授权测试/_attach/a.png');
    const parsed = parseBlobCacheUrl(blobUrl);
    assert.ok(parsed, 'getAccessUrl 必须产出 tm-blob 地址');
    const resolved = facade.resolveCachedBlobPath(parsed.storeId, parsed.key);
    assert.equal(nodeFs.readFileSync(resolved).toString(), 'auth-bytes');
    // 缓存缺失 / 跨 store / 越界 key 一律 null（协议层据此回 404 或 403）。
    assert.equal(facade.resolveCachedBlobPath(parsed.storeId, '授权测试/_attach/missing.png'), null);
    assert.equal(facade.resolveCachedBlobPath('cross-store', parsed.key), null);
    assert.equal(facade.resolveCachedBlobPath(parsed.storeId, '../outside.txt'), null);
    assert.equal(facade.resolveCachedBlobPath('../escape', parsed.key), null);
    await facade.dispose();

    const cache = createStorageCache({ workDir: tmp, dir: 'cache-symlink' });
    const storeDir = nodePath.join(cache.rootDir, 's1');
    nodeFs.mkdirSync(nodePath.join(storeDir, 'sub'), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(storeDir, 'ok.png'), 'ok');
    assert.ok(cache.resolveBlobPath('s1', 'ok.png'), '缓存根内普通文件必须可解析');
    assert.equal(cache.resolveBlobPath('s1', 'sub'), null, '目录不得当文件读取');
    const outside = nodePath.join(tmp, 'outside-secret.txt');
    nodeFs.writeFileSync(outside, 'secret');
    let linkMade = true;
    try {
      nodeFs.symlinkSync(outside, nodePath.join(storeDir, 'link.png'));
    } catch {
      linkMade = false; // Windows 无创建符号链接权限时跳过该子断言
    }
    if (linkMade) {
      assert.equal(cache.resolveBlobPath('s1', 'link.png'), null, '符号链接不得经 tm-blob 读取');
    }

    // Content-Type 判定：v3 key 无扩展名，必须魔数优先、key 扩展名兜底。
    const pngHead = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    assert.equal(sniffBlobMimeType(pngHead, 'v3/abcdef0123456789'), 'image/png');
    assert.equal(sniffBlobMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'v3/abcdef0123456789'), 'image/jpeg');
    assert.equal(sniffBlobMimeType(Buffer.from([1, 2, 3, 4]), 'v3/abcdef0123456789'), 'application/octet-stream');
    assert.equal(sniffBlobMimeType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'v3/x'), 'image/svg+xml');
    assert.equal(sniffBlobMimeType(Buffer.from([1, 2, 3, 4]), '_attach/a.jpg'), 'image/jpeg');
    assert.equal(mimeTypeFromKey('v3/abcdef0123456789'), null);

    // 协议层接线：tm-blob 分支经存储门面授权解析，不把缓存目录放进工作目录白名单。
    const protocolsSource = nodeFs.readFileSync(nodePath.join(process.cwd(), 'electron/app/protocols.js'), 'utf8');
    assert.match(protocolsSource, /parsedUrl\.hostname === BLOB_URL_HOST/, 'local-file 协议必须处理 tm-blob host');
    assert.match(protocolsSource, /resolveCachedBlobPath/, 'tm-blob 授权必须收口在存储门面 resolveCachedBlobPath');
    assert.match(protocolsSource, /sniffBlobMimeType\(/, 'tm-blob 必须调用魔数 Content-Type 判定');
    const securitySource = nodeFs.readFileSync(nodePath.join(process.cwd(), 'electron/app/security.js'), 'utf8');
    assert.ok(!securitySource.includes('.topomind'), '回源缓存目录不得进入工作目录白名单');
  });
  await check('缓存容量淘汰与原子写无残留', async () => {
    const cache = createStorageCache({ workDir: tmp, dir: 'cache-evict', maxBytes: 3, maxFileBytes: 1024 });
    await cache.put('cos', 'a', Buffer.from('aa'));
    await cache.put('cos', 'b', Buffer.from('bb'));
    await cache.put('cos', 'c', Buffer.from('cc'));
    const stats = await cache.stats();
    assert.ok(stats.bytes <= 3 && stats.count >= 1);
    const leftovers = nodeFs.readdirSync(nodePath.join(tmp, 'cache-evict', 'cos'), { recursive: true })
      .filter((name) => String(name).endsWith('.tmp'));
    assert.equal(leftovers.length, 0);
  });

  // 要求 7：单驱动路由，历史旁路已下线
  await check('所有 key 只走当前驱动，本地遗留文件不再被路由命中', async () => {
    const newKey = '计算机/_attach/new.png';
    nodeFs.mkdirSync(nodePath.join(tmp, '计算机/_attach'), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(tmp, '计算机/_attach/old.png'), 'local-only');
    const client = fakeCosClient();
    const config = baseConfig('cos', cosPrivate(client));
    config.private.local = { rootDir: tmp };
    const facade = await createStorageFacade({ config, workDir: tmp });
    assert.equal((await facade.describeKey('计算机/_attach/old.png')).driver, 'cos');
    await facade.upload(newKey, Buffer.from('fresh'));
    assert.equal((await facade.describeKey(newKey)).driver, 'cos');
    assert.equal(client.data.size, 1);
    await facade.dispose();
  });
  await check('路由缓存失效与 reload 热切换', async () => {
    const facade = await createStorageFacade({ config: baseConfig('local', { local: { rootDir: tmp } }), workDir: tmp });
    await facade.upload('a/_attach/a.png', Buffer.from('a'));
    assert.equal(facade.driver, 'local');
    await facade.reload(baseConfig('cos', cosPrivate(fakeCosClient())));
    assert.equal(facade.driver, 'cos');
    await facade.upload('a/_attach/b.png', Buffer.from('b'));
    assert.match(await facade.getAccessUrl('a/_attach/b.png'), /^local-file:\/\//);
    facade.invalidate();
    await facade.dispose();
  });
  await check('getExtension 隔离厂商专属能力', async () => {
    const facade = await createStorageFacade({ config: baseConfig('cos', cosPrivate(fakeCosClient())), workDir: tmp });
    assert.equal(typeof facade.getExtension('listObjects'), 'function');
    assert.throws(() => facade.getExtension('nope'),
      (e) => isStorageError(e) && e.code === StorageErrorCode.UNSUPPORTED);
    await facade.dispose();
  });
  await check('附件服务核心链路只经统一抽象', async () => {
    const facade = await createStorageFacade({
      config: baseConfig('local', { local: { rootDir: tmp } }), workDir: tmp,
    });
    const service = makeAttachmentService(async () => facade);
    const card = '接入测试';
    const ref = await service.writeAttachmentBase64(tmp, card, 'a.png', 'image/png', Buffer.from('pic').toString('base64'));
    assert.equal(ref, '_attach/a.png');
    const list = await service.listAttachments(tmp, card);
    assert.equal(list.length, 1);
    assert.equal(list[0].name, 'a.png');
    assert.equal(list[0].isImage, true);
    assert.equal(await service.readAttachmentDataUrl(tmp, card, ref), 'data:image/png;base64,cGlj');
    const again = await service.writeAttachmentBase64(tmp, card, 'a.png', 'image/png', Buffer.from('x').toString('base64'));
    assert.equal(again, '_attach/a-1.png');
    await service.deleteAttachment(tmp, card, ref);
    assert.equal(await facade.exists('接入测试/_attach/a.png'), false);
    await facade.dispose();
  });
  await check('COS 临时密钥：stsUrl 驱动真实 SDK 完成读写', async () => {
    const http = await import('node:http');
    const objects = new Map();
    let stsCalls = 0;
    const server = http.createServer((req, res) => {
      const pathname = decodeURIComponent(req.url.split('?')[0]);
      if (pathname === '/sts') {
        stsCalls += 1;
        const now = Math.floor(Date.now() / 1000);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          credentials: { tmpSecretId: 'tmp-id', tmpSecretKey: 'tmp-key', sessionToken: 'session' },
          startTime: now, expiredTime: now + 1800,
        }));
        return;
      }
      const key = pathname.slice(1);
      if (req.method === 'PUT') {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => { objects.set(key, Buffer.concat(chunks)); res.end(); });
      } else if (req.method === 'HEAD') {
        res.statusCode = objects.has(key) ? 200 : 404;
        res.end();
      } else if (req.method === 'GET') {
        if (!objects.has(key)) { res.statusCode = 404; res.end(); return; }
        res.end(objects.get(key));
      } else if (req.method === 'DELETE') {
        objects.delete(key);
        res.end();
      } else {
        res.statusCode = 405;
        res.end();
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = server.address().port;
      const config = baseConfig('cos', {
        cos: {
          bucket: 'b-1250000000', region: 'ap-guangzhou',
          stsUrl: `http://127.0.0.1:${port}/sts`,
          domain: `127.0.0.1:${port}`, protocol: 'http:',
        },
      });
      config.common.cache = { enabled: false };
      const facade = await createStorageFacade({ config, workDir: tmp });
      await facade.upload('sts测试/_attach/a.png', Buffer.from('sts-bytes'));
      assert.equal(await facade.exists('sts测试/_attach/a.png'), true);
      assert.equal((await facade.download('sts测试/_attach/a.png')).toString(), 'sts-bytes');
      assert.match(await facade.getAccessUrl('sts测试/_attach/a.png'), /^http:\/\//);
      assert.equal(stsCalls, 1, 'SDK 应缓存临时密钥，不应每请求都申请');
      await facade.remove('sts测试/_attach/a.png');
      assert.equal(objects.size, 0);
      await facade.dispose();
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  await check('公共 keyPrefix 统一加在门面层', async () => {
    const client = fakeCosClient();
    const config = baseConfig('cos', cosPrivate(client));
    config.common.keyPrefix = 'topomind';
    const facade = await createStorageFacade({ config, workDir: tmp });
    await facade.upload('a/_attach/a.png', Buffer.from('a'));
    assert.ok(client.data.has('topomind/a/_attach/a.png'));
    assert.equal(await facade.exists('a/_attach/a.png'), true);
    await facade.dispose();
  });

  await check('配置界面契约：设置页挂载 + IPC 白名单 + 主进程 handler + 明文单向', () => {
    const read = (p) => nodeFs.readFileSync(nodePath.join(process.cwd(), p), 'utf8');
    const settings = read('src/features/settings/SettingsPage.tsx');
    const section = read('src/features/settings/StorageSettingsSection.tsx');
    const preload = readPreloadContractSource();
    const main = readMainProcessSource();
    assert.match(settings, /<StorageSettingsSection\s*\/>/, '设置页必须挂载附件存储分区');
    assert.match(section, /data-tm-storage-settings/);
    for (const id of ['storage-bucket', 'storage-region', 'storage-secret-id', 'storage-secret-key']) {
      assert.match(section, new RegExp(`id="${id}"`));
    }
    const channels = ['storage:config:get', 'storage:config:save', 'storage:credentials:unlock',
      'storage:credentials:clear', 'storage:test'];
    for (const channel of channels) {
      assert.ok(preload.includes(`'${channel}'`), `preload 白名单缺少 ${channel}`);
      assert.ok(main.includes(`ipcMain.handle('${channel}'`), `主进程缺少 ${channel}`);
    }
    const storageConfig = read('electron/services/storage/storage-config.js');
    const runtime = read('electron/services/storage/storage-runtime.js');
    assert.match(storageConfig, /REQUIRED_STORAGE_DRIVER = 'cos'/, '生产策略必须有单一强制驱动开关');
    assert.match(runtime, /REQUIRED_STORAGE_DRIVER/, '运行时装配必须应用强制驱动');
    assert.match(main, /const driver = REQUIRED_STORAGE_DRIVER/, '配置写入口必须忽略驱动切换请求');
    assert.match(section, /腾讯云 COS（必需）/);
    assert.ok(!/data-tm-storage-driver="local"/.test(section), '界面不得再提供本地文件驱动入口');
    assert.match(main, /delete cos\.secretId/, '保存配置必须清理 _config.json 里的明文凭证');
    assert.match(main, /必须配置 COS 密钥才能启用 COS 存储/, '无密钥切 COS 必须被拒绝');
    assert.match(main, /configureStorageCredentials\(/, '凭证库必须接入运行时装配');
    assert.ok(!/getPublicConfig\(\)|resolveCredentials\(\)/.test(section), '渲染层不得直接读明文凭证');
  });
}

main().then(() => console.log(`\n通过 ${passed} 组断言`));
