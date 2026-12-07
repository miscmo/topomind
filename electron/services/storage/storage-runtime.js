/**
 * 可插拔存储层：主进程运行时装配点。
 *
 * Electron 在 import 阶段还不知道当前工作目录，而配置在 <workDir>/_config.json。
 * 这里按 (workDir + storage 配置) 惰性装配 facade，工作区切换或配置变更时
 * 自动重新加载适配器；业务侧统一通过 getStorageFacade() 取门面。
 */
import nodeFs from 'fs';
import nodePath from 'path';
import { createStorageFacade } from './storage-facade.js';
import { REQUIRED_STORAGE_DRIVER, enforceRequiredStorageDriver, resolveStorageConfig } from './storage-config.js';
import { DEFAULT_ASSET_SCOPE_NAMESPACE, setActiveAssetScopeNamespace } from './storage-key.js';

let reader = null;
let extrasFactory = null;
let credentialProvider = null;
let active = null;
let pending = null;

/** 可注入配置读取器与适配器附加依赖（如本地回收站服务）。 */
export function configureStorageRuntime(options = {}) {
  reader = typeof options.readAppConfig === 'function' ? options.readAppConfig : null;
  extrasFactory = typeof options.adapterExtras === 'function' ? options.adapterExtras : null;
  active = null;
  pending = null;
}

/**
 * 单独注入主进程凭证库：返回 { credentials, fingerprint }。
 * 明文凭证只在这里合进内存中的配置，不写回 `_config.json`。
 */
export function configureStorageCredentials(provider) {
  credentialProvider = typeof provider === 'function' ? provider : null;
  // 凭证变化等同于配置变化：丢弃已装配门面，下次调用按新凭证重建。
  active = null;
  pending = null;
}

function withCredentials(section, providerState) {
  const credentials = providerState?.credentials;
  if (!credentials) return section;
  const base = section && typeof section === 'object' && !Array.isArray(section) ? section : {};
  if (String(base.driver || 'local') !== 'cos') return section;
  const privateConfig = base.private && typeof base.private === 'object' ? base.private : {};
  return {
    ...base,
    private: {
      ...privateConfig,
      cos: {
        ...(privateConfig.cos && typeof privateConfig.cos === 'object' ? privateConfig.cos : {}),
        ...credentials,
      },
    },
  };
}

function readStorageSection(workDir) {
  if (reader) {
    const config = reader(workDir);
    return config && typeof config === 'object' ? config.storage : undefined;
  }
  const configPath = nodePath.join(workDir, '_config.json');
  if (!nodeFs.existsSync(configPath)) return undefined;
  try {
    const parsed = JSON.parse(nodeFs.readFileSync(configPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed.storage : undefined;
  } catch {
    return undefined;
  }
}

function configSignature(config, fingerprint) {
  return JSON.stringify([config || {}, fingerprint || '']);
}

/** 获取当前工作目录的存储门面；同一工作区 + 同一配置 + 同一凭证复用实例。 */
export async function getStorageFacade(workDir, options = {}) {
  const root = nodePath.resolve(String(workDir || '').trim() || process.cwd());
  // 生产装配点强制云驱动并关闭 legacy；测试可显式传 requiredDriver:null 保留可插拔语义。
  const requiredDriver = options.requiredDriver === undefined ? REQUIRED_STORAGE_DRIVER : options.requiredDriver;
  const providerState = credentialProvider ? credentialProvider(root) : null;
  // 先定驱动再注入凭证：否则老配置 driver=local 会让凭证注入被跳过。
  const raw = options.config ?? withCredentials(
    enforceRequiredStorageDriver(readStorageSection(root), requiredDriver), providerState
  );
  const section = enforceRequiredStorageDriver(raw, requiredDriver);
  // 键空间版本由配置驱动，解析层同步生效；业务调用点无需传参。
  setActiveAssetScopeNamespace(section?.common?.keyNamespace);
  const signature = configSignature(section, providerState?.fingerprint);
  if (active && active.workDir === root && active.signature === signature) return active.facade;
  if (pending && pending.workDir === root && pending.signature === signature) return pending.promise;

  const task = (async () => {
    // 已装配但配置变了：复用同一门面做热切换，业务调用点不变。
    if (active && active.workDir === root && typeof active.facade.reload === 'function') {
      await active.facade.reload(section, extrasFactory ? extrasFactory(root) : {});
      active.signature = signature;
      return active.facade;
    }
    const facade = await createStorageFacade({
      config: resolveStorageConfig(section, { env: options.env, requiredDriver }),
      workDir: root,
      env: options.env,
      adapterExtras: extrasFactory ? extrasFactory(root) : {},
    });
    active = { workDir: root, signature, facade };
    return facade;
  })();
  pending = { workDir: root, signature, promise: task };
  try {
    return await task;
  } finally {
    if (pending && pending.promise === task) pending = null;
  }
}

/** 已装配的门面（同步取，未装配时返回 null），供诊断与日志用。 */
export function getCachedStorageFacade() {
  return active ? active.facade : null;
}

export function resetStorageRuntime() {
  active = null;
  pending = null;
  setActiveAssetScopeNamespace(DEFAULT_ASSET_SCOPE_NAMESPACE);
}
