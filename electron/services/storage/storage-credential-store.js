/**
 * 可插拔存储层：敏感凭证库（仅主进程）。
 *
 * 非敏感配置（driver / bucket / region / keyPrefix / cache / legacy）仍在工作目录
 * `_config.json` 的 storage 段，可随工作区同步；SecretId / SecretKey / token 一律
 * 不写入它，也不进入渲染层、日志或环境变量。
 *
 * 两种保存位置：
 *  - device   ：Electron safeStorage（Windows DPAPI / macOS Keychain / Linux libsecret）
 *               加密后放 app userData，只属于这台机器；
 *  - portable ：同步口令经 scrypt 派生密钥 + aes-256-gcm 加密后放
 *               <workDir>/.topomind/storage/credentials.json，随工作区同步；
 *               本机把口令再用 safeStorage 加密缓存，之后打开自动解锁，
 *               新机器首次打开只需输入一次同步口令，无需找原始密钥。
 *
 * `cipher` 由主进程注入（safeStorage 的加密/解密），因此本模块是纯 Node 可测的，
 * 不 import electron，也不 import 任何云 SDK。
 */
import nodeFs from 'fs';
import nodePath from 'path';
import nodeCrypto from 'crypto';

const VERSION = 1;
const DEVICE_FILE = 'storage-credentials.json';
const PASSPHRASE_FILE = 'storage-passphrase.json';
const PORTABLE_DIR = '.topomind/storage';
const PORTABLE_FILE = 'credentials.json';
const KEY_BYTES = 32;

function readJsonSafe(filePath) {
  try {
    if (!nodeFs.existsSync(filePath)) return null;
    const parsed = JSON.parse(nodeFs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, value) {
  nodeFs.mkdirSync(nodePath.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  nodeFs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  nodeFs.renameSync(tempPath, filePath);
}

function removeFile(filePath) {
  try { nodeFs.unlinkSync(filePath); } catch { /* 不存在即可 */ }
}

function shortHash(text) {
  return nodeCrypto.createHash('sha256').update(text).digest('hex').slice(0, 12);
}

function credentialFields(credentials) {
  const secretId = String(credentials?.secretId || '').trim();
  const secretKey = String(credentials?.secretKey || '').trim();
  const token = String(credentials?.token || '').trim();
  if (!secretId || !secretKey) return null;
  return { secretId, secretKey, ...(token ? { token } : {}) };
}

function deriveKey(passphrase, salt) {
  return nodeCrypto.scryptSync(String(passphrase), salt, KEY_BYTES);
}

function encryptPortable(credentials, passphrase) {
  const salt = nodeCrypto.randomBytes(16);
  const iv = nodeCrypto.randomBytes(12);
  const cipher = nodeCrypto.createCipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv);
  const payload = Buffer.concat([cipher.update(JSON.stringify(credentials), 'utf8'), cipher.final()]);
  return {
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    cipher: payload.toString('base64'),
  };
}

function decryptPortable(record, passphrase) {
  const decipher = nodeCrypto.createDecipheriv(
    'aes-256-gcm',
    deriveKey(passphrase, Buffer.from(record.salt, 'base64')),
    Buffer.from(record.iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(record.cipher, 'base64')),
    decipher.final(),
  ]).toString('utf8');
  const parsed = JSON.parse(plain);
  return credentialFields(parsed);
}

/**
 * @param {{ getWorkDir: () => string, getUserDataDir?: () => string,
 *           cipher?: { encryptString: (s:string)=>string, decryptString:(s:string)=>string|null },
 *           env?: object }} options
 */
export function createStorageCredentialStore(options = {}) {
  const getWorkDir = typeof options.getWorkDir === 'function' ? options.getWorkDir : () => process.cwd();
  const getUserDataDir = typeof options.getUserDataDir === 'function' ? options.getUserDataDir : () => getWorkDir();
  const cipher = options.cipher || null;
  const env = options.env || process.env;
  /** 本次进程内已解出的口令，避免每次装配都解 safeStorage。 */
  let unlockedPassphrase = null;
  /** 凭证解析缓存：按三个文件的时间戳+大小失效，避免每次附件操作都跑 scrypt。 */
  let credentialCache = null;

  const devicePath = () => nodePath.join(getUserDataDir(), DEVICE_FILE);
  const passphrasePath = () => nodePath.join(getUserDataDir(), PASSPHRASE_FILE);
  // 未进入工作目录时（例如首页打开设置页）返回 null，读路径一律按「不存在」处理。
  function portablePath() {
    let root;
    try { root = getWorkDir(); } catch { return null; }
    return root ? nodePath.join(root, PORTABLE_DIR, PORTABLE_FILE) : null;
  }

  function seal(text) {
    if (!cipher || typeof cipher.encryptString !== 'function') return null;
    return cipher.encryptString(text);
  }

  function open(value) {
    if (!value || typeof value !== 'string' || !cipher || typeof cipher.decryptString !== 'function') return null;
    try { return cipher.decryptString(value); } catch { return null; }
  }

  function readDevice() {
    const data = readJsonSafe(devicePath());
    if (!data || data.version !== VERSION || data.algorithm !== 'safeStorage') return null;
    const plain = open(data.cipher);
    if (!plain) return null;
    try { return credentialFields(JSON.parse(plain)); } catch { return null; }
  }

  function readPortableRecord() {
    const data = readJsonSafe(portablePath());
    if (!data || data.version !== VERSION || data.algorithm !== 'aes-256-gcm+scrypt') return null;
    return data;
  }

  function cachedPassphrase() {
    if (unlockedPassphrase) return unlockedPassphrase;
    const data = readJsonSafe(passphrasePath());
    if (!data || data.version !== VERSION || data.algorithm !== 'safeStorage') return null;
    const plain = open(data.cipher);
    if (!plain) return null;
    unlockedPassphrase = plain;
    return plain;
  }

  function readPortable() {
    const record = readPortableRecord();
    if (!record) return null;
    const passphrase = cachedPassphrase();
    if (!passphrase) return null;
    try {
      const parsed = decryptPortable(record, passphrase);
      if (!parsed) unlockedPassphrase = null;
      return parsed;
    } catch {
      // 口令换了或密文损坏：清掉本机缓存，让 UI 明确显示「需解锁」。
      unlockedPassphrase = null;
      return null;
    }
  }

  function currentMode() {
    const data = readPortableRecord();
    if (data) return 'portable';
    const device = readJsonSafe(devicePath());
    return device && device.version === VERSION ? 'device' : 'device';
  }

  function fileStamp(filePath) {
    try {
      const stat = nodeFs.statSync(filePath);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return '-';
    }
  }

  function cacheStamp() {
    return [devicePath(), portablePath(), passphrasePath()].map(fileStamp).join('|');
  }

  function invalidateCache() {
    credentialCache = null;
  }

  /** 主进程内部唯一明文出口；没有任何 IPC 直接返回它。 */
  function resolveCredentials() {
    const stamp = cacheStamp();
    if (credentialCache && credentialCache.stamp === stamp) return credentialCache.credentials;
    const credentials = readDevice() ?? readPortable();
    credentialCache = { stamp, credentials };
    return credentials;
  }

  function status() {
    const mode = currentMode();
    const hasDevice = Boolean(readDevice());
    const portableAvailable = Boolean(readPortableRecord());
    const credentials = resolveCredentials();
    return {
      mode,
      hasCredentials: Boolean(credentials),
      locked: !hasDevice && portableAvailable && !credentials,
      portableAvailable,
      // 只给短指纹，运行时据此判断凭证变化，不含任何可用明文。
      fingerprint: credentials ? shortHash(`${credentials.secretId}:${credentials.secretKey}`) : '',
      source: hasDevice ? 'device' : credentials ? 'portable' : 'none',
      // 环境变量引用仍作为老配置的兜底，界面只提示存在，不回显值。
      envFallback: Boolean(env.COS_SECRET_ID && env.COS_SECRET_KEY),
    };
  }

  /**
   * 保存凭证。明文只在主进程内存里出现一次，落盘前一律加密。
   * portable 模式必须给同步口令（新建时）；已有凭证包可省略口令沿用缓存。
   */
  function saveCredentials(input = {}) {
    const mode = input.mode === 'portable' ? 'portable' : 'device';
    const credentials = credentialFields(input);
    if (!credentials) {
      throw new Error('SecretId 与 SecretKey 都不能为空');
    }
    const fingerprint = shortHash(`${credentials.secretId}:${credentials.secretKey}`);
    if (mode === 'portable') {
      const passphrase = String(input.passphrase || '').trim() || cachedPassphrase();
      if (!passphrase) throw new Error('随工作区同步需要设置同步口令');
      const sealed = encryptPortable(credentials, passphrase);
      writeJsonAtomic(portablePath(), {
        version: VERSION,
        algorithm: 'aes-256-gcm+scrypt',
        ...sealed,
        fingerprint,
      });
      unlockedPassphrase = passphrase;
      if (cipher) writeJsonAtomic(passphrasePath(), { version: VERSION, algorithm: 'safeStorage', cipher: seal(passphrase) });
      // 换模式时清掉另一处，避免两份明文来源混淆。
      removeFile(devicePath());
    } else {
      if (!cipher) throw new Error('当前环境不支持本机加密存储');
      writeJsonAtomic(devicePath(), {
        version: VERSION,
        algorithm: 'safeStorage',
        cipher: seal(JSON.stringify(credentials)),
        fingerprint,
      });
      removeFile(portablePath());
      removeFile(passphrasePath());
      unlockedPassphrase = null;
    }
    invalidateCache();
    return status();
  }

  /** 用同步口令解锁可移植凭证包；成功后本机记住，后续打开自动解锁。 */
  function unlock(passphrase) {
    const record = readPortableRecord();
    if (!record) throw new Error('当前工作区没有随工作区同步的凭证包');
    const value = String(passphrase || '').trim();
    if (!value) throw new Error('同步口令不能为空');
    let credentials;
    try {
      credentials = decryptPortable(record, value);
    } catch {
      throw new Error('同步口令不正确');
    }
    if (!credentials) throw new Error('凭证包内容无效');
    unlockedPassphrase = value;
    if (cipher) writeJsonAtomic(passphrasePath(), { version: VERSION, algorithm: 'safeStorage', cipher: seal(value) });
    invalidateCache();
    return status();
  }

  function clearCredentials() {
    removeFile(devicePath());
    removeFile(portablePath());
    removeFile(passphrasePath());
    unlockedPassphrase = null;
    invalidateCache();
    return status();
  }

  return { status, resolveCredentials, saveCredentials, unlock, clearCredentials };
}

export default createStorageCredentialStore;
