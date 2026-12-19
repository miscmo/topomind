/**
 * 日志契约 —— 全应用唯一真源（v3）。
 *
 * 分层：本文件只定义「结构、枚举、注册表、分类规则、脱敏规则」，不含 IPC、
 * 落盘或 UI 逻辑。采集层（src/core/logger.ts）、桥接层（log-backend.ts）、
 * 消费层（plugins/public/api.ts、monitorStore.ts）一律从这里 re-export / 引用，
 * 禁止在别处再声明 LogEntry、LogLevel 或抄一份 action id 列表。
 *
 * v3 新增一级分类 `category`（user / internal / performance / error）与关联键
 * `sessionId / seq / spanId / parentId / workspaceId`；分类规则集中在 CATEGORY_RULES，
 * 由 scripts/gen-event-types.mts 生成主进程可用的 JS 产物，禁止手写副本。
 *
 * 主进程 electron/log-service.js 是独立进程，无法 import TS；它只消费生成产物
 * 与数值常量（LOG_LIMITS / LEVEL_ORDER），由 scripts/verify-logging.mts 做一致性门禁。
 * 行为逻辑（等级、补全、写文件）仍只存在于主进程一侧。
 *
 * 兼容性：v1 日志没有 `v` 字段、action 是中文自由文本；v2 没有 category / seq。
 * 老日志一律走 categoryFromLegacy() 读时归类，不重写历史文件。
 */

/**
 * 实现按语义拆在同目录的伴生模块 `logContract.parts/`（01 版本等级 → 07 构造入口）。
 * 本文件保留全部既有导出：调用方 import 路径与门禁口径（source-galaxy 拼接入口 + parts）不变。
 */
export * from './logContract.parts/01-schema.ts'
export * from './logContract.parts/02-category.ts'
export * from './logContract.parts/03-actions.ts'
export * from './logContract.parts/04-fields.ts'
export * from './logContract.parts/05-collect.ts'
export * from './logContract.parts/06-trace.ts'
export * from './logContract.parts/07-build.ts'
