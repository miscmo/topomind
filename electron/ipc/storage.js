// @ts-check
/**
 * 可插拔存储 storage:* IPC 通道（5 个）与凭证装配。
 *
 * 明文密钥只在主进程出现：safeStorage 本机加密 / 口令加密的随工作区凭证包，
 * `_config.json` 只保存可同步的非敏感配置，明文凭证绝不写入、绝不回渲染层。
 * 存储配置 / 凭证变更成功后向渲染层广播 storage:config-changed（方案 B 缓存失效信号）。
 */
import { app, ipcMain, safeStorage } from 'electron';
import { configureStorageCredentials } from '../services/storage/storage-runtime.js';
import { createStorageCredentialStore } from '../services/storage/storage-credential-store.js';
import { REQUIRED_STORAGE_DRIVER, resolveStorageConfig } from '../services/storage/storage-config.js';
import { testCosConnection } from '../services/storage/storage-connectivity.js';
import { readAppConfigFile, patchAppConfigFile } from '../services/workspace-config-io.js';
import { currentAiWorkDir } from '../app/workdir.js';
import { getMainWindow } from '../app/windowRef.js';
import { mainLog } from '../main-log.js';

export function registerStorageHandlers() {
  // ----- 可插拔存储 handlers -----
  // 明文密钥只在主进程出现：safeStorage 本机加密 / 口令加密的随工作区凭证包，
  // `_config.json` 只保存可同步的非敏感配置，明文凭证绝不写入、绝不回渲染层。
  const storageCipher = {
    /** @param {string} text @returns {string} */
    encryptString(text) {
      if (!safeStorage.isEncryptionAvailable()) {
        throw new Error('当前系统不支持安全存储，无法保存存储密钥');
      }
      return safeStorage.encryptString(String(text)).toString('base64');
    },
    /** @param {unknown} value @returns {string | null} */
    decryptString(value) {
      if (typeof value !== 'string' || !value) return null;
      try { return safeStorage.decryptString(Buffer.from(value, 'base64')); } catch { return null; }
    },
  };
  const storageCredentialStore = createStorageCredentialStore({
    getWorkDir: currentAiWorkDir,
    getUserDataDir: () => app.getPath('userData'),
    cipher: storageCipher,
  });
  configureStorageCredentials(() => ({
    credentials: storageCredentialStore.resolveCredentials(),
    fingerprint: storageCredentialStore.status().fingerprint,
  }));

  /** 首页也能打开设置页：没有工作目录时只读地展示默认状态，写入一律拒绝。 */
  function storageWorkDir() {
    try { return currentAiWorkDir(); } catch { return null; }
  }

  // storage / windowState 是主进程独占段，真源是 _config.json，绝不经过 app_config 表。
  /** @returns {Record<string, any>} */
  function readStorageSection() {
    const workDir = storageWorkDir();
    if (!workDir) return {};
    const section = readAppConfigFile(workDir).storage;
    return section && typeof section === 'object' && !Array.isArray(section) ? section : {};
  }

  /** @param {Record<string, any>} section */
  function writeStorageSection(section) {
    const workDir = storageWorkDir();
    if (!workDir) throw new Error('请先进入工作目录');
    // 按字段合并写入：只覆盖 storage 段，windowState 与未知扩展原样保留。
    patchAppConfigFile(workDir, { storage: section });
  }

  /** @param {unknown} value @returns {boolean} */
  function envReference(value) {
    return /^(?:\$\{ENV:[A-Za-z_][A-Za-z0-9_]*\}|env:[A-Za-z_][A-Za-z0-9_]*)$/
      .test(String(value || '').trim());
  }

  function publicStorageConfig() {
    const section = readStorageSection();
    const common = section.common && typeof section.common === 'object' ? section.common : {};
    const privateConfig = section.private && typeof section.private === 'object' ? section.private : {};
    const cos = privateConfig.cos && typeof privateConfig.cos === 'object' ? privateConfig.cos : {};
    const credentials = storageCredentialStore.status();
    // 生产策略强制云驱动，老配置里的 driver=local 只在界面上按未就绪处理。
    const driver = REQUIRED_STORAGE_DRIVER;
    const envCredentials = envReference(cos.secretId) && envReference(cos.secretKey);
    return {
      driver,
      bucket: String(cos.bucket || '').trim(),
      region: String(cos.region || '').trim(),
      keyPrefix: String(common.keyPrefix || '').trim(),
      cacheEnabled: common.cache?.enabled !== false,
      stsUrl: String(cos.stsUrl || '').trim(),
      credentials,
      // 环境变量引用是兼容老配置的兜底，不回显值。
      ready: credentials.hasCredentials || envCredentials || Boolean(cos.stsUrl),
      activeDriver: driver,
    };
  }

  /**
   * 存储配置 / 凭证变更后通知渲染层作废图片缓存（方案 B）。
   * 只在成功落盘 / 变更凭证后发：失败分支会提前 throw，不会广播，界面不抖动。
   * 主进程侧 facade 本来就按配置指纹热切换，这里补的是渲染层缓存的失效信号。
   */
  function broadcastStorageConfigChanged() {
    const win = getMainWindow();
    const workDir = storageWorkDir();
    if (!win || win.isDestroyed() || !workDir) return;
    win.webContents.send('storage:config-changed', { workDir, epoch: Date.now() });
  }

  /** @param {unknown} value @param {number} [max] @returns {string} */
  function text(value, max = 300) {
    return String(value ?? '').trim().slice(0, max);
  }

  ipcMain.handle('storage:config:get', function() { return publicStorageConfig(); });

  ipcMain.handle('storage:config:save', function(e, patch) {
    if (!storageWorkDir()) throw new Error('请先进入工作目录');
    const input = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
    const section = { ...readStorageSection() };
    const common = { ...(section.common && typeof section.common === 'object' ? section.common : {}) };
    const privateConfig = { ...(section.private && typeof section.private === 'object' ? section.private : {}) };
    const cos = { ...(privateConfig.cos && typeof privateConfig.cos === 'object' ? privateConfig.cos : {}) };
    // 无论历史配置里残留了什么，都从这里清掉明文凭证。
    delete cos.secretId;
    delete cos.secretKey;
    delete cos.token;
    for (const field of ['bucket', 'region', 'stsUrl', 'domain', 'protocol']) {
      if (field in input) {
        const value = text(input[field]);
        if (value) cos[field] = value;
        else delete cos[field];
      }
    }
    if ('keyPrefix' in input) common.keyPrefix = text(input.keyPrefix, 120);
    if ('cacheEnabled' in input) {
      const cache = { ...(common.cache && typeof common.cache === 'object' ? common.cache : {}) };
      cache.enabled = input.cacheEnabled !== false;
      common.cache = cache;
    }
    const driver = REQUIRED_STORAGE_DRIVER;

    // 有提交新密钥就写凭证库；只改保存位置时把已有凭证重新加密迁移过去。
    let status = storageCredentialStore.status();
    const requestedMode = input.credentialMode === 'portable' ? 'portable' : 'device';
    const submitted = Boolean(text(input.secretId) || text(input.secretKey));
    const existing = status.hasCredentials ? storageCredentialStore.resolveCredentials() : null;
    if (submitted || (existing && requestedMode !== status.mode)) {
      status = storageCredentialStore.saveCredentials({
        mode: requestedMode,
        ...(submitted ? { secretId: text(input.secretId), secretKey: text(input.secretKey) } : existing),
        passphrase: text(input.passphrase, 200),
      });
    }
    // 硬门槛：没有可用密钥就不允许把驱动切到 COS，配置也不落盘。
    const envCredentials = envReference(cos.secretId) && envReference(cos.secretKey);
    if (driver === 'cos' && !(status.hasCredentials || envCredentials || cos.stsUrl)) {
      throw new Error('必须配置 COS 密钥才能启用 COS 存储');
    }
    section.driver = driver;
    section.common = common;
    // 历史配置里可能残留 legacy 旁路段，保存时一并清掉。
    delete section.legacy;
    privateConfig.cos = cos;
    section.private = privateConfig;
    // 落盘前用同一套归一化 + 凭证注入做一次完整校验，避免写出装不上的配置。
    const injected = status.hasCredentials
      ? { ...section, private: { ...privateConfig, cos: { ...cos, ...storageCredentialStore.resolveCredentials() } } }
      : section;
    resolveStorageConfig(injected, { env: process.env, requiredDriver: REQUIRED_STORAGE_DRIVER });
    writeStorageSection(section);
    mainLog.info('app', '附件存储配置已保存', { driver, credentialMode: status.mode }, 'storage.config_save');
    broadcastStorageConfigChanged();
    return publicStorageConfig();
  });

  ipcMain.handle('storage:credentials:unlock', function(e, passphrase) {
    const status = storageCredentialStore.unlock(passphrase);
    mainLog.info('app', '存储凭证包已解锁', { mode: status.mode }, 'storage.credential_unlock');
    broadcastStorageConfigChanged();
    return publicStorageConfig();
  });

  ipcMain.handle('storage:credentials:clear', function() {
    storageCredentialStore.clearCredentials();
    // 强制云策略下不回退本地：清掉密钥只是让存储处于未就绪状态，上传一律被拒绝。
    const section = { ...readStorageSection() };
    section.driver = REQUIRED_STORAGE_DRIVER;
    if (storageWorkDir()) writeStorageSection(section);
    mainLog.info('app', '存储凭证已清除', {}, 'storage.credential_clear');
    broadcastStorageConfigChanged();
    return publicStorageConfig();
  });

  ipcMain.handle('storage:test', async function(e, draft) {
    const input = draft && typeof draft === 'object' && !Array.isArray(draft) ? draft : {};
    const current = publicStorageConfig();
    const stored = storageCredentialStore.resolveCredentials() || {};
    const result = await testCosConnection({
      bucket: text(input.bucket) || current.bucket,
      region: text(input.region) || current.region,
      keyPrefix: 'keyPrefix' in input ? text(input.keyPrefix, 120) : current.keyPrefix,
      secretId: text(input.secretId) || stored.secretId,
      secretKey: text(input.secretKey) || stored.secretKey,
      stsUrl: text(input.stsUrl) || current.stsUrl,
      workDir: storageWorkDir(),
    });
    mainLog.info('app', 'COS 连通性测试通过', { bucket: result.bucket, checks: result.checks.length }, 'storage.test');
    return result;
  });
}
