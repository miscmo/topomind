/**
 * 可插拔存储层：设置页「测试连接」用的最小连通性探针（仅主进程）。
 *
 * 不读取任何环境变量，凭证由调用方（凭证库或草稿表单）显式传入；
 * 只写一个 `__connectivity__/` 临时对象再删掉，不触碰已有数据；
 * 返回值只有结构化状态，绝不回显密钥。
 */
import { createStorageFacade } from './storage-facade.js';
import { StorageErrorCode, storageError } from './storage-error.js';

function requireText(value, label) {
  const text = String(value || '').trim();
  if (!text) throw storageError(StorageErrorCode.INVALID_CONFIG, `${label} 不能为空`);
  return text;
}

/**
 * @param {{ bucket?: any, region?: any, secretId?: any, secretKey?: any, token?: any, stsUrl?: any,
 *           keyPrefix?: any, workDir?: any }} [options]
 * @returns {Promise<{ok: true, bucket: string, region: string, checks: string[]}>}
 */
export async function testCosConnection(options = {}) {
  const bucket = requireText(options.bucket, 'Bucket');
  const region = requireText(options.region, 'Region');
  const credentials = {
    ...(options.stsUrl ? { stsUrl: String(options.stsUrl).trim() } : {}),
    ...(options.secretId && options.secretKey
      ? { secretId: String(options.secretId).trim(), secretKey: String(options.secretKey).trim() }
      : {}),
    ...(options.token ? { token: String(options.token).trim() } : {}),
  };
  if (!credentials.stsUrl && !(credentials.secretId && credentials.secretKey)) {
    throw storageError(StorageErrorCode.INVALID_CONFIG, '请先配置 COS 密钥');
  }
  const keyPrefix = String(options.keyPrefix || '').trim();
  const config = {
    driver: 'cos',
    common: { keyPrefix, cache: { enabled: false } },
    private: { cos: { bucket, region, ...credentials } },
  };
  const probeKey = `__connectivity__/${Date.now()}-${Math.random().toString(36).slice(2)}.txt`;
  const body = Buffer.from('topomind-storage-connectivity-probe');
  const facade = await createStorageFacade({ config, workDir: options.workDir || null });
  const checks = [];
  try {
    await facade.upload(probeKey, body);
    checks.push('PutObject');
    if (await facade.exists(probeKey) !== true) throw new Error('上传后 headObject 未找到对象');
    checks.push('HeadObject');
    const downloaded = await facade.download(probeKey);
    if (!downloaded.equals(body)) throw new Error('下载内容不一致');
    checks.push('GetObject');
    const url = await facade.getAccessUrl(probeKey);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`访问地址返回 HTTP ${response.status}`);
    checks.push('getAccessUrl');
  } finally {
    try { await facade.remove(probeKey); } catch { /* 探针清理失败不掩盖主错误 */ }
    await facade.dispose();
  }
  return { ok: true, bucket, region, checks };
}

export default testCosConnection;
