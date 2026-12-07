/**
 * 可插拔存储层：统一错误封装。
 *
 * 业务层只会看到 StorageError，不需要感知 cos-nodejs-sdk-v5 的
 * { statusCode, code, error }、Node fs 的 { code: 'ENOENT' } 之类
 * 服务商/平台原生错误差异。适配器内部一律用 wrapStorageError 收口。
 */

export const StorageErrorCode = Object.freeze({
  INVALID_CONFIG: 'INVALID_CONFIG',
  INVALID_KEY: 'INVALID_KEY',
  DRIVER_NOT_FOUND: 'DRIVER_NOT_FOUND',
  NOT_FOUND: 'NOT_FOUND',
  ACCESS_DENIED: 'ACCESS_DENIED',
  CONFLICT: 'CONFLICT',
  SIZE_EXCEEDED: 'SIZE_EXCEEDED',
  NETWORK: 'NETWORK',
  TIMEOUT: 'TIMEOUT',
  UNSUPPORTED: 'UNSUPPORTED',
  UNKNOWN: 'UNKNOWN',
});

const RETRYABLE_CODES = new Set([
  StorageErrorCode.NETWORK,
  StorageErrorCode.TIMEOUT,
]);

/**
 * 统一存储错误。code 是跨驱动稳定的业务语义，driver 仅用于日志定位，
 * cause 保留原始异常供调试，但仍不向业务层泄漏服务商原生结构。
 */
export class StorageError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'StorageError';
    this.code = code;
    this.driver = options.driver || null;
    this.key = options.key || null;
    this.retryable = RETRYABLE_CODES.has(code);
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      driver: this.driver,
      key: this.key,
      retryable: this.retryable,
    };
  }
}

export function isStorageError(value) {
  return value instanceof StorageError;
}

function messageOf(error) {
  if (error && typeof error.message === 'string' && error.message) return error.message;
  if (typeof error === 'string') return error;
  return '未知存储错误';
}

/**
 * 把任意底层异常收敛成 StorageError；已经是 StorageError 时原样返回（幂等）。
 * 适配器可传 classify 做自家映射，未命中的一律落到 UNKNOWN。
 */
export function wrapStorageError(error, context = {}) {
  if (isStorageError(error)) return error;
  const code = typeof context.classify === 'function'
    ? (context.classify(error) || StorageErrorCode.UNKNOWN)
    : (context.code || StorageErrorCode.UNKNOWN);
  return new StorageError(code, context.message || messageOf(error), {
    cause: error,
    driver: context.driver || null,
    key: context.key || null,
  });
}

/** 构造业务语义明确的错误，供适配器在参数校验阶段使用。 */
export function storageError(code, message, context = {}) {
  return new StorageError(code, message, context);
}
