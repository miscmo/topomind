/**
 * 存储凭证库与「无密钥不能开 COS」硬门槛门禁。
 *
 * 纯 headless：safeStorage 用注入 cipher 模拟，工作区与 userData 都是临时目录；
 * 不发起任何 COS 网络请求。
 */
import assert from 'node:assert/strict';
import nodeFs from 'node:fs';
import nodeOs from 'node:os';
import nodePath from 'node:path';
import { createStorageCredentialStore } from '../electron/services/storage/storage-credential-store.js';
import { resolveStorageConfig } from '../electron/services/storage/storage-config.js';
import { configureStorageCredentials, configureStorageRuntime, getStorageFacade, resetStorageRuntime } from '../electron/services/storage/storage-runtime.js';
import { StorageErrorCode, isStorageError } from '../electron/services/storage/storage-error.js';

const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'tm-cred-'));
const workDir = nodePath.join(root, 'workspace');
const userDir = nodePath.join(root, 'userdata');
nodeFs.mkdirSync(workDir, { recursive: true });
nodeFs.mkdirSync(userDir, { recursive: true });

const cipher = {
  encryptString: (text) => Buffer.from(text, 'utf8').toString('base64'),
  decryptString: (value) => Buffer.from(value, 'base64').toString('utf8'),
};
const makeStore = () => createStorageCredentialStore({
  getWorkDir: () => workDir,
  getUserDataDir: () => userDir,
  cipher,
  env: {},
});
const SECRET_ID = 'AKID_TEST_CREDENTIAL';
const SECRET_KEY = 'test-secret-key-value';
const deviceFile = nodePath.join(userDir, 'storage-credentials.json');
const portableFile = nodePath.join(workDir, '.topomind/storage/credentials.json');
const passphraseFile = nodePath.join(userDir, 'storage-passphrase.json');
const appConfigFile = nodePath.join(workDir, '_config.json');

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`FAIL  ${name}\n      ${error && error.message || error}`);
    process.exitCode = 1;
    throw error;
  }
}

await check('仅本机：凭证加密落盘且明文不出现在任何文件', async () => {
  const store = makeStore();
  const status = store.saveCredentials({ mode: 'device', secretId: SECRET_ID, secretKey: SECRET_KEY });
  assert.equal(status.hasCredentials, true);
  assert.equal(status.mode, 'device');
  assert.ok(status.fingerprint && !status.fingerprint.includes(SECRET_ID));
  const raw = nodeFs.readFileSync(deviceFile, 'utf8');
  assert.ok(!raw.includes(SECRET_ID) && !raw.includes(SECRET_KEY));
  assert.deepEqual(store.resolveCredentials(), { secretId: SECRET_ID, secretKey: SECRET_KEY });
  assert.equal(store.status().locked, false);
});

await check('仅本机：新进程（新实例）能读到同一份凭证', async () => {
  assert.deepEqual(makeStore().resolveCredentials(), { secretId: SECRET_ID, secretKey: SECRET_KEY });
});

await check('随工作区同步：口令加密包可分发，新机器处于锁定态', async () => {
  makeStore().saveCredentials({
    mode: 'portable', secretId: SECRET_ID, secretKey: SECRET_KEY, passphrase: 'sync-pass-123',
  });
  assert.equal(nodeFs.existsSync(deviceFile), false, '换模式要清掉本机密文');
  const raw = nodeFs.readFileSync(portableFile, 'utf8');
  assert.ok(!raw.includes(SECRET_ID) && !raw.includes(SECRET_KEY) && !raw.includes('sync-pass-123'));
  // 模拟新机器：只同步了工作区，userData 是空的。
  const freshUser = nodePath.join(root, 'fresh-user');
  nodeFs.mkdirSync(freshUser, { recursive: true });
  const fresh = createStorageCredentialStore({
    getWorkDir: () => workDir, getUserDataDir: () => freshUser, cipher, env: {},
  });
  assert.equal(fresh.status().locked, true);
  assert.equal(fresh.status().hasCredentials, false);
  assert.equal(fresh.resolveCredentials(), null);
  assert.throws(() => fresh.unlock('wrong-pass'), /口令不正确/);
  assert.equal(fresh.unlock('sync-pass-123').hasCredentials, true);
  assert.deepEqual(fresh.resolveCredentials(), { secretId: SECRET_ID, secretKey: SECRET_KEY });
  assert.ok(nodeFs.existsSync(nodePath.join(freshUser, 'storage-passphrase.json')));
  // 口令已在本机加密缓存，之后打开自动解锁。
  const reopened = createStorageCredentialStore({
    getWorkDir: () => workDir, getUserDataDir: () => freshUser, cipher, env: {},
  });
  assert.equal(reopened.status().locked, false);
  assert.equal(reopened.resolveCredentials().secretId, SECRET_ID);
});

await check('同步口令绝不写进工作区', async () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of nodeFs.readdirSync(dir, { withFileTypes: true })) {
      const next = nodePath.join(dir, entry.name);
      if (entry.isDirectory()) walk(next);
      else files.push(nodeFs.readFileSync(next, 'utf8'));
    }
  };
  walk(workDir);
  assert.ok(files.every((text) => !text.includes('sync-pass-123') && !text.includes(SECRET_ID)));
});

await check('清除凭证：三处文件全清且状态回落', async () => {
  const store = makeStore();
  store.clearCredentials();
  assert.equal(nodeFs.existsSync(deviceFile), false);
  assert.equal(nodeFs.existsSync(portableFile), false);
  assert.equal(nodeFs.existsSync(passphraseFile), false);
  assert.equal(store.status().hasCredentials, false);
});

await check('硬门槛：driver=cos 无密钥抛统一错误', async () => {
  assert.throws(
    () => resolveStorageConfig({ driver: 'cos', private: { cos: { bucket: 'b', region: 'r' } } }),
    (error) => isStorageError(error) && error.code === StorageErrorCode.INVALID_CONFIG
      && /设置 → 附件存储/.test(error.message)
  );
});

await check('硬门槛：有密钥或 STS 时可装配', async () => {
  assert.equal(resolveStorageConfig({
    driver: 'cos', private: { cos: { bucket: 'b', region: 'r', secretId: 'i', secretKey: 'k' } },
  }).driver, 'cos');
  assert.equal(resolveStorageConfig({
    driver: 'cos', private: { cos: { bucket: 'b', region: 'r', stsUrl: 'https://sts.example' } },
  }).driver, 'cos');
  assert.equal(resolveStorageConfig({
    driver: 'cos', private: { cos: { bucket: 'b', region: 'r', secretId: 'i', secretKey: 'k' } },
    legacy: { enabled: false },
  }).driver, 'cos');
});

await check('运行时注入：_config.json 不含明文，凭证变化触发重新装配', async () => {
  const section = {
    driver: 'cos',
    private: { cos: { bucket: 'b-1250000000', region: 'ap-beijing' } },
    legacy: { enabled: false },
  };
  nodeFs.writeFileSync(appConfigFile, `${JSON.stringify({ storage: section }, null, 2)}\n`);
  configureStorageRuntime({ readAppConfig: () => JSON.parse(nodeFs.readFileSync(appConfigFile, 'utf8')) });
  const store = makeStore();
  configureStorageCredentials(() => ({
    credentials: store.resolveCredentials(),
    fingerprint: store.status().fingerprint,
  }));
  await assert.rejects(() => getStorageFacade(workDir), (error) => isStorageError(error) && /COS 密钥/.test(error.message));
  store.saveCredentials({ mode: 'device', secretId: SECRET_ID, secretKey: SECRET_KEY });
  const first = await getStorageFacade(workDir);
  assert.equal(first.driver, 'cos');
  assert.equal(await getStorageFacade(workDir), first, '凭证未变时复用同一门面');
  const raw = nodeFs.readFileSync(appConfigFile, 'utf8');
  assert.ok(!raw.includes(SECRET_ID) && !raw.includes(SECRET_KEY));
  store.saveCredentials({ mode: 'device', secretId: 'AKID_OTHER', secretKey: 'other-key' });
  const second = await getStorageFacade(workDir);
  assert.equal(second, first, '热切换复用同一门面，业务调用点不变');
  assert.equal(first.config.private.cos.secretId, 'AKID_OTHER', '凭证变化必须触发 reload');
  await first.dispose();
  configureStorageCredentials(null);
  resetStorageRuntime();
});

await check('生产强制 COS：忽略 driver=local 与 legacy 请求', async () => {
  const cfg = resolveStorageConfig({
    driver: 'local',
    private: { cos: { bucket: 'b-1250000000', region: 'ap-beijing', secretId: 'id', secretKey: 'key' } },
    legacy: { enabled: true, driver: 'local', probe: true },
  }, { requiredDriver: 'cos' });
  assert.equal(cfg.driver, 'cos');
  assert.equal(cfg.legacy.enabled, false, '全量上云后不得再有本地旁路');
  const unrestricted = resolveStorageConfig({ driver: 'local' }, { requiredDriver: null });
  assert.equal(unrestricted.driver, 'local', '显式关闭强制时仍能装配本地驱动（代码保留）');
});

await check('运行时默认按强制策略装配，老配置无需改盘', async () => {
  nodeFs.writeFileSync(appConfigFile, `${JSON.stringify({ storage: {
    driver: 'local', private: { cos: { bucket: 'b-1250000000', region: 'ap-beijing' } },
    legacy: { enabled: true, driver: 'local' },
  } }, null, 2)}\n`);
  configureStorageRuntime({ readAppConfig: () => JSON.parse(nodeFs.readFileSync(appConfigFile, 'utf8')) });
  const store = makeStore();
  store.saveCredentials({ mode: 'device', secretId: SECRET_ID, secretKey: SECRET_KEY });
  configureStorageCredentials(() => ({
    credentials: store.resolveCredentials(),
    fingerprint: store.status().fingerprint,
  }));
  const facade = await getStorageFacade(workDir);
  assert.equal(facade.driver, 'cos');
  assert.equal(facade.config.legacy.enabled, false);
  assert.equal(facade.config.private.cos.secretId, SECRET_ID, '凭证必须注入强制后的驱动');
  await facade.dispose();
  configureStorageCredentials(null);
  resetStorageRuntime();
});

nodeFs.rmSync(root, { recursive: true, force: true });
console.log(`\nSTORAGE_CREDENTIALS_PASSED (${passed} checks)`);
