/**
 * 腾讯云 COS 适配器。
 *
 * 唯一允许引入云厂商 SDK 的文件。内部自行处理：SDK 装载与实例化、
 * key → ObjectKey、大小限制、签名访问地址生成、SDK 错误到 StorageError 的映射。
 * 业务层不知道 bucket / region / 签名规则的存在。
 */
import { normalizeStorageKey } from '../storage-key.js';
import { StorageErrorCode, storageError, wrapStorageError } from '../storage-error.js';
import { DEFAULT_MAX_FILE_BYTES } from '../storage-config.js';

const STS_TIMEOUT_MS = 10_000;
let sdkPromise = null;

/**
 * 官方文档推荐用临时密钥：SDK 的 getAuthorization 回调返回
 * { TmpSecretId, TmpSecretKey, SecurityToken, StartTime, ExpiredTime }，
 * SDK 内部有 _StsCache，剩余有效期 >60s 时不会重复调用本函数。
 */
async function readStsCredentials(stsUrl) {
  if (typeof fetch !== 'function') {
    throw storageError(StorageErrorCode.UNSUPPORTED, '当前运行时不支持 fetch，无法获取 STS 临时密钥', { driver: 'cos' });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STS_TIMEOUT_MS);
  try {
    const response = await fetch(stsUrl, { signal: controller.signal });
    if (!response.ok) {
      throw storageError(StorageErrorCode.ACCESS_DENIED, `STS 服务返回 HTTP ${response.status}`, { driver: 'cos' });
    }
    const payload = await response.json();
    const data = (payload && (payload.credentials || payload.Credentials)) || payload || {};
    let expiredTime = Number(payload.expiredTime || payload.ExpiredTime || data.expiredTime || 0);
    if (expiredTime > 1e12) expiredTime = Math.floor(expiredTime / 1000);
    let startTime = Number(payload.startTime || payload.StartTime || data.startTime || 0);
    if (startTime > 1e12) startTime = Math.floor(startTime / 1000);
    const credentials = {
      TmpSecretId: data.tmpSecretId || data.TmpSecretId || data.secretId,
      TmpSecretKey: data.tmpSecretKey || data.TmpSecretKey || data.secretKey,
      SecurityToken: data.sessionToken || data.SecurityToken || data.token,
      StartTime: startTime || Math.floor(Date.now() / 1000),
      ExpiredTime: expiredTime,
    };
    if (!credentials.TmpSecretId || !credentials.TmpSecretKey ||
        !credentials.SecurityToken || !credentials.ExpiredTime) {
      throw storageError(StorageErrorCode.INVALID_CONFIG, 'STS 服务返回的临时凭据字段不完整', { driver: 'cos' });
    }
    return credentials;
  } catch (error) {
    throw wrapStorageError(error, { code: StorageErrorCode.NETWORK, driver: 'cos' });
  } finally {
    clearTimeout(timer);
  }
}

function stsAuthorization(stsUrl, onError, onSuccess) {
  // SDK 的 getAuthorization 回调没有 err 参数，失败时回传空对象让请求立即失败，
  // 原始错误由 onError 暂存并在 guard 里还原成统一 StorageError。
  return (_options, callback) => {
    void readStsCredentials(stsUrl).then(
      (credentials) => { onSuccess(); callback(credentials); },
      (error) => { onError(error); callback({}); }
    );
  };
}

/** 延迟装载 SDK：只有真正选用 cos 驱动时才加载，且加载失败也是统一错误。 */
async function loadCosSdk(sdkLoader) {
  if (typeof sdkLoader === 'function') return sdkLoader();
  if (!sdkPromise) {
    sdkPromise = import('cos-nodejs-sdk-v5')
      .then((module) => module.default || module)
      .catch((error) => {
        sdkPromise = null;
        throw wrapStorageError(error, {
          code: StorageErrorCode.INVALID_CONFIG,
          message: '无法加载 cos-nodejs-sdk-v5，请确认已安装依赖',
          driver: 'cos',
        });
      });
  }
  return sdkPromise;
}

function classifyCosError(error) {
  const status = Number(error && (error.statusCode || error.status));
  const code = String((error && (error.code || error.errorCode)) || '');
  if (status === 404 || /NoSuchKey|NoSuchResource|NotFound/i.test(code)) return StorageErrorCode.NOT_FOUND;
  if (status === 403 || status === 401 || /AccessDenied|SignatureDoesNotMatch|InvalidAccessKeyId/i.test(code)) {
    return StorageErrorCode.ACCESS_DENIED;
  }
  if (status === 409 || /AlreadyExists/i.test(code)) return StorageErrorCode.CONFLICT;
  if (status === 413 || /EntityTooLarge|TooLarge/i.test(code)) return StorageErrorCode.SIZE_EXCEEDED;
  if (/getAuthorization callback params/i.test(String((error && error.message) || ''))) {
    return StorageErrorCode.ACCESS_DENIED;
  }
  if (/ETIMEDOUT|Timeout|ESOCKETTIMEDOUT/i.test(code)) return StorageErrorCode.TIMEOUT;
  if (/ECONN|ENOTFOUND|EAI_AGAIN|Network|Socket|Abort/i.test(code) || status >= 500) {
    return StorageErrorCode.NETWORK;
  }
  return StorageErrorCode.UNKNOWN;
}

function cosErrorMessage(error) {
  const raw = error && error.error;
  if (typeof raw === 'string' && raw) return raw;
  if (raw && typeof raw === 'object') {
    return String(raw.Message || raw.Code || raw.message || '');
  }
  return undefined;
}

function makeGuard(getAuthError) {
  return (error, key) => {
    const authError = getAuthError();
    if (authError && /getAuthorization callback params/i.test(String((error && error.message) || ''))) {
      return wrapStorageError(authError, { code: StorageErrorCode.ACCESS_DENIED, driver: 'cos', key });
    }
    return wrapStorageError(error, {
      classify: classifyCosError,
      message: cosErrorMessage(error),
      driver: 'cos',
      key,
    });
  };
}

/** SDK 的 callback API 统一包成 Promise，适配器外看不到回调风格。 */
function invoke(method, params) {
  return new Promise((resolve, reject) => {
    method(params, (error, data) => (error ? reject(error) : resolve(data)));
  });
}

function objectKeyOf(key, keyPrefix) {
  const normalized = normalizeStorageKey(key);
  if (!keyPrefix) return normalized;
  return `${String(keyPrefix).replace(/^\/+|\/+$/g, '')}/${normalized}`;
}

/**
 * @param {object} options
 *  driver 私有参数：bucket / region / secretId / secretKey / stsUrl / token / domain / protocol
 *  公共参数：maxFileBytes / accessUrlTtlSeconds / keyPrefix
 *  注入点：sdkLoader（测试或自定义 SDK 版本）、cosClient（已有实例）、getAuthorization
 *
 * 身份二选一：secretId+secretKey（永久密钥）或 stsUrl（官方推荐的临时密钥服务）。
 * 也可用 token 直接传静态临时凭据。
 */
export async function createCosAdapter(options = {}) {
  const bucket = String(options.bucket || '').trim();
  const region = String(options.region || '').trim();
  const secretId = String(options.secretId || '').trim();
  const secretKey = String(options.secretKey || '').trim();
  const stsUrl = String(options.stsUrl || '').trim();
  const injectedAuth = typeof options.getAuthorization === 'function' ? options.getAuthorization : null;
  if (!bucket || !region) {
    throw storageError(StorageErrorCode.INVALID_CONFIG, 'COS 私有参数不完整：需要 bucket / region', { driver: 'cos' });
  }
  if (!(secretId && secretKey) && !stsUrl && !injectedAuth) {
    throw storageError(
      StorageErrorCode.INVALID_CONFIG,
      'COS 私有参数不完整：需要 secretId+secretKey，或 stsUrl（临时密钥服务）',
      { driver: 'cos' }
    );
  }
  const maxFileBytes = Number(options.maxFileBytes || DEFAULT_MAX_FILE_BYTES);
  const accessUrlTtlSeconds = Number(options.accessUrlTtlSeconds || 3600);
  const keyPrefix = String(options.keyPrefix || '').trim();
  let lastAuthError = null;
  const guard = makeGuard(() => lastAuthError);
  const auth = injectedAuth || (stsUrl
    ? stsAuthorization(stsUrl, (error) => { lastAuthError = error; }, () => { lastAuthError = null; })
    : null);
  const cos = options.cosClient || new (await loadCosSdk(options.sdkLoader))({
    ...(auth ? { getAuthorization: auth } : { SecretId: secretId, SecretKey: secretKey }),
    ...(options.token ? { SecurityToken: options.token, XCosSecurityToken: options.token } : {}),
    ...(options.domain ? { Domain: options.domain } : {}),
    ...(options.protocol ? { Protocol: options.protocol } : {}),
  });

  function paramsFor(key, extra = {}) {
    const normalized = normalizeStorageKey(key);
    return { Bucket: bucket, Region: region, Key: objectKeyOf(normalized, keyPrefix), ...extra };
  }

  return {
    driver: 'cos',

    /** 厂商专属高级能力：主流程从不引用，通过 facade.getExtension 单独取用。 */
    extensions: Object.freeze({
      /**
       * 对象的规范 https 地址（不带签名参数）。
       * 只用于纯展示：私有读桶下该地址不能直接访问，但不含 q-ak 等密钥标识，
       * 可以安全地显示在 UI / 日志里。可访问的临时地址一律走 getAccessUrl。
       */
      objectUrl: Object.freeze({
        getCanonicalUrl(key) {
          const objectKey = objectKeyOf(normalizeStorageKey(key), keyPrefix);
          const rawDomain = String(options.domain || '').trim();
          const host = (rawDomain
            ? rawDomain.replace(/\{Bucket\}/g, bucket).replace(/\{Region\}/g, region)
            : `${bucket}.cos.${region}.myqcloud.com`)
            .replace(/^https?:\/\//i, '').replace(/\/+$/, '');
          const protocol = String(options.protocol || 'https:').trim().replace(/:+$/, '') || 'https';
          const encoded = objectKey.split('/').map(encodeURIComponent).join('/');
          return `${protocol}://${host}/${encoded}`;
        },
      }),
      imageProcess(key, rules) {
        return invoke(cos.getObjectUrl.bind(cos), paramsFor(key, {
          Sign: true,
          Expires: accessUrlTtlSeconds,
          ...(rules ? { Query: rules } : {}),
        })).then((data) => data && data.Url).catch((error) => { throw guard(error, key); });
      },
      listObjects(prefix) {
        return invoke(cos.getBucket.bind(cos), {
          Bucket: bucket, Region: region, Prefix: String(prefix || ''),
        }).catch((error) => { throw guard(error, prefix || ''); });
      },
    }),

    async upload(key, data) {
      const normalized = normalizeStorageKey(key);
      const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (body.length > maxFileBytes) {
        throw storageError(StorageErrorCode.SIZE_EXCEEDED, '文件超过大小上限', {
          driver: 'cos', key: normalized,
        });
      }
      try {
        await invoke(cos.putObject.bind(cos), paramsFor(normalized, {
          Body: body,
          ContentLength: body.length,
        }));
        return { key: normalized, size: body.length };
      } catch (error) {
        throw guard(error, normalized);
      }
    },

    async download(key) {
      const normalized = normalizeStorageKey(key);
      try {
        const data = await invoke(cos.getObject.bind(cos), paramsFor(normalized));
        const body = data && data.Body;
        const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
        if (buffer.length > maxFileBytes) {
          throw storageError(StorageErrorCode.SIZE_EXCEEDED, '文件超过大小上限', {
            driver: 'cos', key: normalized,
          });
        }
        return buffer;
      } catch (error) {
        throw guard(error, normalized);
      }
    },

    async remove(key) {
      const normalized = normalizeStorageKey(key);
      try {
        await invoke(cos.deleteObject.bind(cos), paramsFor(normalized));
      } catch (error) {
        throw guard(error, normalized);
      }
    },

    async getAccessUrl(key, urlOptions = {}) {
      const normalized = normalizeStorageKey(key);
      const expires = Number(urlOptions.expiresIn || accessUrlTtlSeconds);
      try {
        const data = await invoke(cos.getObjectUrl.bind(cos), paramsFor(normalized, {
          Sign: urlOptions.public !== true,
          Expires: expires,
          ...(urlOptions.method ? { Method: urlOptions.method } : {}),
        }));
        if (!data || !data.Url) {
          throw storageError(StorageErrorCode.UNKNOWN, 'COS 未返回访问地址', {
            driver: 'cos', key: normalized,
          });
        }
        return data.Url;
      } catch (error) {
        throw guard(error, normalized);
      }
    },

    async exists(key) {
      const normalized = normalizeStorageKey(key);
      try {
        await invoke(cos.headObject.bind(cos), paramsFor(normalized));
        return true;
      } catch (error) {
        if (classifyCosError(error) === StorageErrorCode.NOT_FOUND) return false;
        throw guard(error, normalized);
      }
    },

    /** 通用可选能力：列出 ObjectKey 元数据，分页由适配器内部处理。 */
    async list(prefix) {
      const normalized = prefix ? normalizeStorageKey(prefix) : '';
      const out = [];
      let marker = '';
      try {
        do {
          const data = await invoke(cos.getBucket.bind(cos), {
            Bucket: bucket, Region: region, Prefix: normalized, Marker: marker, MaxKeys: 1000,
          });
          for (const item of (data && data.Contents) || []) {
            out.push({
              key: item.Key,
              size: Number(item.Size || 0),
              lastModified: Date.parse(item.LastModified) || 0,
            });
          }
          const truncated = data && (data.IsTruncated === 'true' || data.IsTruncated === true);
          marker = truncated ? String((data && data.NextMarker) || out[out.length - 1]?.key || '') : '';
        } while (marker);
        return out;
      } catch (error) {
        throw guard(error, normalized);
      }
    },
  };
}
