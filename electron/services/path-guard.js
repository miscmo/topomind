import nodePath from 'path';
import nodeFs from 'fs';

export function kbsDir(dir) {
  return nodePath.join(dir, 'kbs');
}

export function logsDir(dir) {
  return nodePath.join(dir, 'logs');
}

export function appConfigPath(dir) {
  return nodePath.join(dir, '_config.json');
}

export function validateAbsolutePath(dir) {
  // eslint-disable-next-line no-control-regex -- 安全校验：有意拒绝含控制字符的绝对路径
  if (typeof dir !== 'string' || !dir.trim() || /[\x00-\x1F\x7F]/.test(dir)) {
    throw new Error('路径无效');
  }
  if (!nodePath.isAbsolute(dir)) {
    throw new Error('路径必须是绝对路径');
  }
  return nodePath.resolve(dir);
}

export function isValidWorkDir(dirPath) {
  try {
    if (!dirPath) return { valid: false, error: '工作目录路径为空' };
    if (!nodeFs.existsSync(dirPath)) return { valid: false, error: '工作目录不存在' };
    if (!nodeFs.statSync(dirPath).isDirectory()) return { valid: false, error: '工作目录路径不是文件夹' };
    if (!nodeFs.existsSync(appConfigPath(dirPath))) return { valid: false, error: '缺少工作目录配置文件 _config.json' };
    if (!nodeFs.existsSync(kbsDir(dirPath))) return { valid: false, error: '缺少知识库目录 kbs' };
    // logs 是可再生的辅助目录：被 .gitignore 排除，跨系统迁移 / git clone 后必然缺失。
    // 它不属于工作区的「身份结构」，缺失不得判无效；也不在这里创建——
    // requireValidWorkDir 会被每一次文件 IPC 调用，fs:isValidWorkDir 只是探测目录，
    // 校验函数必须保持只读。创建职责在 LogService.enterWorkDir 的 _ensureLogDir
    // （自建 logs + 不可写时降级兜底，见 log-service.js:169-176 / 262-264）。
    return { valid: true };
  } catch (e) {
    return { valid: false, error: e && e.message ? e.message : '工作目录校验失败' };
  }
}

export function requireValidWorkDir(rootDir) {
  var dir = validateAbsolutePath(rootDir);
  var validation = isValidWorkDir(dir);
  if (!validation.valid) {
    throw new Error(validation.error || '不是有效的工作目录');
  }
  return dir;
}
