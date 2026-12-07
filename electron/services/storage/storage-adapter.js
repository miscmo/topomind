/**
 * 可插拔存储层：统一存储能力抽象（依赖倒置的契约层）。
 *
 * 业务层只依赖这里的 5 项能力，禁止 import 任何云存储 SDK 或适配器实现。
 * 适配器是唯一允许接触底层 SDK / fs 的地方。
 *
 * StorageAdapter 契约（所有方法返回 Promise）：
 *   upload(key, data, options?) -> { key, size }
 *   download(key, options?)     -> Buffer
 *   remove(key, options?)       -> void
 *   getAccessUrl(key, options?) -> string
 *   exists(key, options?)       -> boolean
 *
 * 可选成员：
 *   driver         {string}  驱动标识，日志与 legacy 路由使用
 *   local          {boolean} 可选，声明适配器本身就是本地文件（门面据此跳过回源缓存）
 *   extensions     {object}  厂商专属高级能力，主流程不感知
 *   dispose()      {function} 释放连接/定时器等资源
 *
 * key 一律是 storage-key.js 规范化后的平台无关相对路径。
 * 所有异常必须是 StorageError（见 storage-error.js）。
 */

export const STORAGE_CAPABILITIES = Object.freeze([
  'upload',
  'download',
  'remove',
  'getAccessUrl',
  'exists',
]);

/**
 * 可选的通用能力（非厂商专属）：适配器按需实现，门面统一降级。
 * 与 5 项必需能力分开，避免把列表这类组合能力塞进最小契约。
 */
export const STORAGE_OPTIONAL_CAPABILITIES = Object.freeze(['list']);

/** 启动装配时校验适配器实现，缺能力立刻失败，别等到运行时才炸。 */
export function assertStorageAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new TypeError('存储适配器必须是对象');
  }
  for (const capability of STORAGE_CAPABILITIES) {
    if (typeof adapter[capability] !== 'function') {
      throw new TypeError(`存储适配器缺少能力 ${capability}`);
    }
  }
  if (typeof adapter.driver !== 'string' || !adapter.driver) {
    throw new TypeError('存储适配器必须声明 driver 标识');
  }
  if (adapter.extensions !== undefined &&
      (typeof adapter.extensions !== 'object' || adapter.extensions === null)) {
    throw new TypeError('存储适配器的 extensions 必须是对象');
  }
  return adapter;
}

/** 能力探测：主流程可据此判断可选能力，但不因此引入厂商概念。 */
export function hasExtension(adapter, name) {
  return Boolean(adapter && adapter.extensions && typeof adapter.extensions[name] !== 'undefined');
}
