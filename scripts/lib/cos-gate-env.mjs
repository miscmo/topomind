/**
 * COS 凭证依赖型门禁的环境前置门控（共享工具）。
 *
 * 背景：`verify-storage:cos:gui` / `verify-storage:settings:gui` 需要真实 COS 桶的
 * 读写权限；无凭证的本机跑出来全是红，会被误当成回归。这里统一「显式 skip」口径：
 *  - 四个 `TOPOMIND_COS_*` 凭证环境变量缺任意一个 → 打印 `SKIPPED <gate>: 缺少 ...`
 *    并以退出码 0 结束（显式跳过，不是通过）；
 *  - 需要强制真机校验的环境（CI / 发布）设置 `TOPOMIND_REQUIRE_COS_GATES=1`，
 *    缺凭证时保持硬失败 exit 2。
 */
const COS_ENV_KEYS = [
  'TOPOMIND_COS_SECRET_ID',
  'TOPOMIND_COS_SECRET_KEY',
  'TOPOMIND_COS_BUCKET',
  'TOPOMIND_COS_REGION',
];

/** @param {Record<string, string | undefined>} [env] */
export function cosGateEnvStatus(env = process.env) {
  const missing = COS_ENV_KEYS.filter((key) => !String(env[key] || '').trim());
  return {
    ready: missing.length === 0,
    missing,
    strict: env.TOPOMIND_REQUIRE_COS_GATES === '1',
  };
}

/**
 * 在门禁脚本顶部调用：凭证齐全返回四元组，否则按约定 exit(0) 显式跳过或 exit(2) 硬失败。
 * @param {{ gateName: string, env?: Record<string, string | undefined>, log?: Pick<Console, 'log' | 'error'>, exit?: (code: number) => void }} options
 */
export function requireCosGateEnv({
  gateName,
  env = process.env,
  log = console,
  exit = (code) => process.exit(code),
}) {
  const status = cosGateEnvStatus(env);
  if (status.ready) {
    return {
      bucket: env.TOPOMIND_COS_BUCKET || '',
      region: env.TOPOMIND_COS_REGION || '',
      secretId: env.TOPOMIND_COS_SECRET_ID || '',
      secretKey: env.TOPOMIND_COS_SECRET_KEY || '',
    };
  }
  const reason = `缺少 ${status.missing.join(' / ')}`;
  if (status.strict) {
    log.error(`FAILED ${gateName}: ${reason}（TOPOMIND_REQUIRE_COS_GATES=1 已开启，要求真机校验）`);
    exit(2);
    throw new Error(`COS 凭证缺失: ${reason}`);
  }
  log.log(`SKIPPED ${gateName}: ${reason}；无凭证环境已显式跳过（需要真机校验请提供四个 TOPOMIND_COS_* 环境变量，或设置 TOPOMIND_REQUIRE_COS_GATES=1 强制失败）`);
  exit(0);
  throw new Error(`SKIPPED ${gateName}`);
}
