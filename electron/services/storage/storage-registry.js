/**
 * 可插拔存储层：驱动注册表与工厂。
 *
 * 新增一个存储服务只需：写一个实现 StorageAdapter 契约的适配器，
 * 再调用 registerStorageDriver('<name>', factory)。业务代码零改动。
 */
import { assertStorageAdapter } from './storage-adapter.js';
import { StorageErrorCode, storageError, wrapStorageError } from './storage-error.js';
import { createLocalFileAdapter } from './adapters/local-file-adapter.js';
import { createCosAdapter } from './adapters/cos-adapter.js';

const factories = new Map();

export function registerStorageDriver(driver, factory) {
  const name = String(driver || '').trim();
  if (!name) throw storageError(StorageErrorCode.INVALID_CONFIG, '驱动名不能为空');
  if (typeof factory !== 'function') {
    throw storageError(StorageErrorCode.INVALID_CONFIG, `驱动 ${name} 的 factory 必须是函数`);
  }
  factories.set(name, factory);
}

export function unregisterStorageDriver(driver) {
  factories.delete(String(driver || '').trim());
}

export function listStorageDrivers() {
  return Array.from(factories.keys()).sort();
}

export function clearStorageDrivers() {
  factories.clear();
}

/** 幂等安装内置驱动；外部可在测试里 clear 后注册自定义驱动。 */
export function installBuiltinStorageDrivers() {
  registerStorageDriver('local', createLocalFileAdapter);
  registerStorageDriver('cos', createCosAdapter);
}

/** 按驱动名加载适配器。同步/异步 factory 都支持。 */
export async function createStorageAdapter(driver, options = {}) {
  const name = String(driver || '').trim();
  const factory = factories.get(name);
  if (!factory) {
    throw storageError(
      StorageErrorCode.DRIVER_NOT_FOUND,
      `未注册的存储驱动: ${name || '(空)'}（已注册: ${listStorageDrivers().join(', ') || '无'}）`
    );
  }
  try {
    return assertStorageAdapter(await factory(options));
  } catch (error) {
    throw wrapStorageError(error, { code: StorageErrorCode.INVALID_CONFIG, driver: name });
  }
}

installBuiltinStorageDrivers();
