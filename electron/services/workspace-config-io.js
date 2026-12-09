/**
 * 工作目录 `_config.json` 的唯一写入真源（纯 Node，无 electron / 云 SDK 依赖，可单测）。
 *
 * 背景（`COS 配置每次重启丢失` 事故）：
 *  - 渲染层的 VaultConfig 经 normalizeConfig 白名单归一化，不认识 `storage` 段；
 *  - 旧链路 `storage.writeConfig` 拿 30s 缓存里的旧快照整文件覆盖 `_config.json`，
 *    把主进程存储设置刚写入的 `storage.private.cos.bucket / region` 等抹掉；
 *  - 密钥本身在 userData 凭证库（或工作区凭证包）里没有被删，但界面读不到桶和地域，
 *    表现为「重新打开软件 COS 配置就没了」。
 *
 * 因此这里收口两条规则：
 *  1. 渲染层写自己负责的字段一律走 patchAppConfigFile：主进程内按最新文件读-改-写；
 *  2. 整文件写入若未显式携带 `storage` 键，沿用磁盘上已有的 storage 段（归属保护）。
 *     storage 段只由主进程 `storage:config:save` 显式写入，显式传键仍可覆盖/清空。
 */
import nodeFs from 'fs';
import nodePath from 'path';

export const MAX_APP_CONFIG_BYTES = 256 * 1024;

export function appConfigFilePath(workDir) {
  return nodePath.join(workDir, '_config.json');
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function readAppConfigFile(workDir) {
  const filePath = appConfigFilePath(workDir);
  if (!nodeFs.existsSync(filePath)) return {};
  const parsed = JSON.parse(nodeFs.readFileSync(filePath, 'utf8'));
  return isPlainObject(parsed) ? parsed : {};
}

/** 与 file-service 的其它 JSON 文件同口径：临时文件 + fsync + rename，绝不半写。 */
function writeJsonAtomic(filePath, data) {
  nodeFs.mkdirSync(nodePath.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  let fd = null;
  try {
    fd = nodeFs.openSync(tempPath, 'w');
    nodeFs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf8');
    nodeFs.fsyncSync(fd);
    nodeFs.closeSync(fd);
    fd = null;
    nodeFs.renameSync(tempPath, filePath);
  } catch (error) {
    if (fd !== null) {
      try { nodeFs.closeSync(fd); } catch { /* 清理失败不影响抛错 */ }
    }
    try { nodeFs.unlinkSync(tempPath); } catch { /* 临时文件可能已被清理 */ }
    throw error;
  }
}

function assertWritable(data) {
  if (!isPlainObject(data)) throw new Error('配置内容必须是对象');
  if (Buffer.byteLength(JSON.stringify(data), 'utf-8') > MAX_APP_CONFIG_BYTES) {
    throw new Error('配置内容过大，拒绝写入');
  }
  return data;
}

/** 整文件写入（保留未显式携带的 storage 段）。 */
export function writeAppConfigFile(workDir, content) {
  const current = readAppConfigFile(workDir);
  let data = assertWritable(content);
  if (!('storage' in data) && current.storage !== undefined) {
    data = { ...data, storage: current.storage };
  }
  assertWritable(data);
  writeJsonAtomic(appConfigFilePath(workDir), data);
  return data;
}

/** 按字段合并写入：只覆盖 patch 里的键，其余键（storage / windowState / 未知扩展）原样保留。 */
export function patchAppConfigFile(workDir, patch) {
  const fields = assertWritable(patch);
  const current = readAppConfigFile(workDir);
  const next = assertWritable({ ...current, ...fields });
  writeJsonAtomic(appConfigFilePath(workDir), next);
  return next;
}
