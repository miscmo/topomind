/**
 * 日志契约 · 03 action 注册表 / 元数据 / 旧 action 兼容映射
 * 伴生模块约定见 logContract.ts 头部与 scripts/lib/source-galaxy.mjs。
 */
import { PERFORMANCE_ACTION } from '../performanceContract.ts'
import type { LogLevel } from './01-schema.ts'
import {
  categoryFromLegacy,
  inferFactKind,
  type FactCardinality,
  type FactOwner,
  type LogFactKind,
  type LogModuleId,
} from './02-category.ts'

// ============================================================
// 2. action 注册表
// ============================================================

/**
 * 规范 id 采用 `<domain>.<verb>` 全小写英文；中文只在 label 里出现。
 * `性能:记录` 是保留 action：performanceMetrics.ts / 回归脚本依赖其字面量，禁止改名。
 */
export const LOG_ACTIONS = {
  appStartup: 'app.startup',
  appCrash: 'app.crash',
  appError: 'app.error',
  /** P3：上次会话异常退出后，下次启动生成的恢复报告。 */
  appCrashRecovered: 'app.crash_recovered',
  /** P3：一键诊断包导出（只记导出行为，不含包内容）。 */
  appDiagnosticExport: 'app.diagnostic_export',
  workspaceSelect: 'workspace.select',
  workspaceCreateFailed: 'workspace.create_failed',
  workspaceOpenFailed: 'workspace.open_failed',
  workspaceEnter: 'workspace.enter',
  workspaceLeave: 'workspace.leave',
  kbListLoad: 'kb.list_load',
  kbListLoadFailed: 'kb.list_load_failed',
  kbNodeCountLoad: 'kb.node_count_load',
  kbOpen: 'kb.open',
  kbCreate: 'kb.create',
  kbCreateDialog: 'kb.create_dialog',
  kbImport: 'kb.import',
  kbImportDialog: 'kb.import_dialog',
  kbSort: 'kb.sort',
  kbSettingsSave: 'kb.settings_save',
  kbSettingsSaveFailed: 'kb.settings_save_failed',
  kbDelete: 'kb.delete',
  kbDeleteFailed: 'kb.delete_failed',
  trashRestore: 'kb.trash_restore',
  trashClear: 'kb.trash_clear',
  nodeCreate: 'node.create',
  nodeCreateFailed: 'node.create_failed',
  nodeDelete: 'node.delete',
  nodeRename: 'node.rename',
  nodeSelect: 'node.select',
  nodeEnter: 'node.enter',
  nodeMove: 'node.move',
  nodeStyleUpdate: 'node.style_update',
  containerCreate: 'container.create',
  containerCreateFailed: 'container.create_failed',
  edgeCreate: 'edge.create',
  edgeDelete: 'edge.delete',
  edgeUpdate: 'edge.update',
  edgeValidationReject: 'edge.validation_reject',
  roomLoad: 'room.load',
  roomLoadDiscard: 'room.load_discard',
  /** 世界原点硬边界：老房间负坐标带备份整体平移归位 / 备份失败中止。 */
  roomCanvasOriginMigrate: 'room.canvas_origin_migrate',
  roomCanvasOriginMigrateAborted: 'room.canvas_origin_migrate_aborted',
  /** 节点样式模板化：老档散装 nodeStyle 去重转模板 / 备份或写盘失败中止。 */
  roomNodeTemplateMigrate: 'room.node_template_migrate',
  roomNodeTemplateMigrateAborted: 'room.node_template_migrate_aborted',
  roomNavigate: 'room.navigate',
  graphPageEnter: 'graph.page_enter',
  uiContextMenu: 'ui.context_menu',
  uiShortcut: 'ui.shortcut',
  uiView: 'ui.view',
  uiTab: 'ui.tab',
  documentCreate: 'document.create',
  documentImport: 'document.import',
  documentSave: 'document.save',
  documentSaveFailed: 'document.save_failed',
  documentRename: 'document.rename',
  documentDelete: 'document.delete',
  documentMove: 'document.move',
  documentStyleUpdate: 'document.style_update',
  documentExport: 'document.export',
  attachmentUpload: 'attachment.upload',
  attachmentDelete: 'attachment.delete',
  attachmentOpen: 'attachment.open',
  pluginLog: 'plugin.log',
  performanceRecord: PERFORMANCE_ACTION,
  // ---- P2 单点拦截：内部事件（category = internal） ----
  ipcInvoke: 'ipc.invoke',
  ipcAudit: 'ipc.audit',
  storeCall: 'store.call',
  pluginState: 'plugin.state',
  pluginActivate: 'plugin.activate',
  pluginDeactivate: 'plugin.deactivate',
  appLifecycle: 'app.lifecycle',
  appQuit: 'app.quit',
  timerAggregate: 'timer.aggregate',
  // ---- P2 单点拦截：语义化用户事件（category = user） ----
  userCommand: 'user.command',
  userDocumentOpen: 'user.document_open',
  userNodeClick: 'user.node_click',
  userTabClose: 'user.tab_close',
  userTabSwitch: 'user.tab_switch',
  userViewOpen: 'user.view_open',
  userRoomEnter: 'user.room_enter',
  // ---- AI Agent（P0）：只记录「发生了什么」，绝不记录 Key 或对话正文 ----
  aiChat: 'ai.chat',
  aiChatFailed: 'ai.chat_failed',
  aiConfigSave: 'ai.config_save',
  // S1：智能体配置 / 选择；只记录「发生了什么」，不记录 prompt 正文。
  aiAgentSave: 'ai.agent_save',
  aiAgentSelect: 'ai.agent_select',
  // P1：AgentPatch 预览 / 提交 / 放弃；只记 taskId 与数量，不记节点内容与 prompt 正文。
  aiPatchPreview: 'ai.patch_preview',
  aiPatchCommit: 'ai.patch_commit',
  aiPatchReject: 'ai.patch_reject',
  // P2：一次任务结束聚合记 1 条工具调用摘要；逐次明细走内存，不逐条落盘（C10 / C15）。
  aiTool: 'ai.tool',
  // ---- HTML 卡片沙箱（htmlcard）：卡片是任意 JS，静态门禁管不到，只能运行时审计 ----
  /** 卡片在交互态触发了一个白名单 action。 */
  htmlcardAction: 'htmlcard.action',
  /** action 被拒（画布只读 / 非交互态 / 频率超限 / 目标不可用 / 白名单未实现）。 */
  htmlcardActionRejected: 'htmlcard.action_rejected',
  /** action 分发过程中抛错。 */
  htmlcardActionFailed: 'htmlcard.action_failed',
  /** 卡片自身抛错或未处理 Promise 拒绝（回传宿主）。 */
  htmlcardError: 'htmlcard.error',
  /** 熔断降级为摘要占位（连续 error / 心跳超时且重载预算用尽）。 */
  htmlcardDegraded: 'htmlcard.degraded',
  /** 心跳超时后重载 iframe。 */
  htmlcardReload: 'htmlcard.reload',
  /** resize 请求被拒（画布只读 / 频率超限）。 */
  htmlcardResizeRejected: 'htmlcard.resize_rejected',
  /** 出参没通过 parseCardOutput（形状 / 标记 / 白名单）。 */
  htmlcardOutputRejected: 'htmlcard.output_rejected',
  /** 卡片主动调 tm.log 上报的调试信息。 */
  htmlcardLog: 'htmlcard.log',
  /**
   * 用户在源码面板里把卡片回滚到某个历史快照。
   *
   * 回滚 = 再写一版（当前内容同样压进 history），因此它是一次**内容写盘**而不是
   * 撤销，必须留下与 AI 写通道同等级别的痕迹，否则「卡片为什么变了」查不出来。
   */
  htmlcardRollback: 'htmlcard.rollback',
  /** 回滚写盘失败（面板会提示卡片保持原状）。 */
  htmlcardRollbackFailed: 'htmlcard.rollback_failed',
} as const

export type LogActionId = (typeof LOG_ACTIONS)[keyof typeof LOG_ACTIONS]
export const LOG_ACTION_IDS = Object.values(LOG_ACTIONS) as LogActionId[]
/** 兼容期允许业务代码继续传旧中文字符串。 */
export type LogActionInput = LogActionId | (string & {})
export const UNKNOWN_ACTION_ID = 'unknown.unknown'

export interface LogActionSpec {
  id: LogActionId
  label: string
  module: LogModuleId
  level: LogLevel
  description: string
  /** P7 M2：事实类型 / 基数 / 归属层，由事件目录单一真源生成。 */
  kind: LogFactKind
  cardinality: FactCardinality
  factOwner: FactOwner
}

/** 注册表手写部分只声明人读元数据；P7 的 kind / cardinality / factOwner 由生成器补齐。 */
type ActionMeta = Pick<LogActionSpec, 'label' | 'module' | 'level'>

export const LOG_ACTION_META: Record<LogActionId, ActionMeta> = {
  'app.startup': { label: '应用启动', module: 'app', level: 'INFO' },
  'app.crash': { label: '进程崩溃', module: 'app', level: 'ERROR' },
  'app.error': { label: '未处理异常', module: 'app', level: 'ERROR' },
  'app.crash_recovered': { label: '异常退出恢复报告', module: 'app', level: 'ERROR' },
  'app.diagnostic_export': { label: '导出诊断包', module: 'app', level: 'INFO' },
  'workspace.select': { label: '选择工作目录', module: 'workspace', level: 'INFO' },
  'workspace.create_failed': { label: '创建工作目录失败', module: 'workspace', level: 'ERROR' },
  'workspace.open_failed': { label: '打开工作目录失败', module: 'workspace', level: 'ERROR' },
  'workspace.enter': { label: '进入工作目录', module: 'workspace', level: 'INFO' },
  'workspace.leave': { label: '离开工作目录', module: 'workspace', level: 'INFO' },
  'kb.list_load': { label: '知识库列表加载', module: 'kb', level: 'INFO' },
  'kb.list_load_failed': { label: '知识库列表加载失败', module: 'kb', level: 'ERROR' },
  'kb.node_count_load': { label: '子节点数量加载', module: 'kb', level: 'INFO' },
  'kb.open': { label: '打开知识库', module: 'kb', level: 'INFO' },
  'kb.create': { label: '创建知识库', module: 'kb', level: 'INFO' },
  'kb.create_dialog': { label: '新建知识库弹窗', module: 'kb', level: 'INFO' },
  'kb.import': { label: '导入知识库', module: 'kb', level: 'INFO' },
  'kb.import_dialog': { label: '导入知识库弹窗', module: 'kb', level: 'INFO' },
  'kb.sort': { label: '知识库排序', module: 'kb', level: 'INFO' },
  'kb.settings_save': { label: '保存知识库设置', module: 'kb', level: 'INFO' },
  'kb.settings_save_failed': { label: '保存知识库设置失败', module: 'kb', level: 'ERROR' },
  'kb.delete': { label: '删除知识库', module: 'kb', level: 'INFO' },
  'kb.delete_failed': { label: '删除知识库失败', module: 'kb', level: 'ERROR' },
  'kb.trash_restore': { label: '回收站恢复', module: 'kb', level: 'INFO' },
  'kb.trash_clear': { label: '回收站清空', module: 'kb', level: 'INFO' },
  'node.create': { label: '创建节点', module: 'graph', level: 'INFO' },
  'node.create_failed': { label: '创建节点失败', module: 'graph', level: 'WARN' },
  'node.delete': { label: '删除节点', module: 'graph', level: 'INFO' },
  'node.rename': { label: '重命名节点', module: 'graph', level: 'INFO' },
  'node.select': { label: '选中节点', module: 'graph', level: 'INFO' },
  'node.enter': { label: '进入节点', module: 'graph', level: 'INFO' },
  'node.move': { label: '跨房间移动节点', module: 'graph', level: 'INFO' },
  'node.style_update': { label: '更新节点样式', module: 'graph', level: 'INFO' },
  'container.create': { label: '创建容器', module: 'graph', level: 'INFO' },
  'container.create_failed': { label: '创建容器失败', module: 'graph', level: 'WARN' },
  'edge.create': { label: '创建连线', module: 'graph', level: 'INFO' },
  'edge.delete': { label: '删除连线', module: 'graph', level: 'INFO' },
  'edge.update': { label: '更新连线', module: 'graph', level: 'INFO' },
  'edge.validation_reject': { label: '连线校验拒绝', module: 'graph', level: 'WARN' },
  'room.load': { label: '加载房间', module: 'graph', level: 'INFO' },
  'room.load_discard': { label: '房间加载丢弃', module: 'graph', level: 'DEBUG' },
  'room.canvas_origin_migrate': { label: '画布坐标归位', module: 'graph', level: 'INFO' },
  'room.canvas_origin_migrate_aborted': { label: '画布坐标归位中止', module: 'graph', level: 'ERROR' },
  'room.node_template_migrate': { label: '节点样式模板迁移', module: 'graph', level: 'INFO' },
  'room.node_template_migrate_aborted': { label: '节点样式模板迁移中止', module: 'graph', level: 'ERROR' },
  'room.navigate': { label: '房间导航', module: 'graph', level: 'INFO' },
  'graph.page_enter': { label: '进入图谱页', module: 'graph', level: 'INFO' },
  'ui.context_menu': { label: '右键菜单', module: 'ui', level: 'DEBUG' },
  'ui.shortcut': { label: '快捷键', module: 'ui', level: 'DEBUG' },
  'ui.view': { label: '视图操作', module: 'ui', level: 'DEBUG' },
  'ui.tab': { label: '标签页切换', module: 'ui', level: 'DEBUG' },
  'document.create': { label: '创建文档', module: 'document', level: 'INFO' },
  'document.import': { label: '导入文档', module: 'document', level: 'INFO' },
  'document.save': { label: '保存文档', module: 'document', level: 'INFO' },
  'document.save_failed': { label: '保存文档失败', module: 'document', level: 'ERROR' },
  'document.rename': { label: '重命名文档', module: 'document', level: 'INFO' },
  'document.delete': { label: '删除文档', module: 'document', level: 'INFO' },
  'document.move': { label: '移动文档', module: 'document', level: 'INFO' },
  'document.style_update': { label: '修改文档样式', module: 'document', level: 'INFO' },
  'document.export': { label: '导出文档', module: 'document', level: 'INFO' },
  'attachment.upload': { label: '上传附件', module: 'attachment', level: 'INFO' },
  'attachment.delete': { label: '删除附件', module: 'attachment', level: 'INFO' },
  'attachment.open': { label: '打开附件', module: 'attachment', level: 'INFO' },
  'plugin.log': { label: '插件日志', module: 'plugin', level: 'INFO' },
  [PERFORMANCE_ACTION]: { label: '性能记录', module: 'performance', level: 'INFO' },
  // P2 内部事件：由单点拦截层自动产生，业务代码不得手写这些 id。
  'ipc.invoke': { label: 'IPC 调用明细', module: 'app', level: 'INFO' },
  'ipc.audit': { label: 'IPC 调用汇总', module: 'app', level: 'INFO' },
  'store.call': { label: '存储层调用', module: 'store', level: 'INFO' },
  'plugin.state': { label: '插件状态迁移', module: 'plugin', level: 'INFO' },
  'plugin.activate': { label: '插件激活', module: 'plugin', level: 'INFO' },
  'plugin.deactivate': { label: '插件停用', module: 'plugin', level: 'INFO' },
  'app.lifecycle': { label: '应用生命周期', module: 'app', level: 'INFO' },
  'app.quit': { label: '应用退出', module: 'app', level: 'INFO' },
  'timer.aggregate': { label: '定时任务汇总', module: 'app', level: 'INFO' },
  // P2 语义化用户事件：target / result / trace 由 observe.ts 统一补齐。
  'user.command': { label: '执行命令', module: 'ui', level: 'INFO' },
  'user.document_open': { label: '打开文档', module: 'document', level: 'INFO' },
  'user.node_click': { label: '点击节点', module: 'graph', level: 'INFO' },
  'user.tab_close': { label: '关闭标签页', module: 'ui', level: 'INFO' },
  'user.tab_switch': { label: '切换标签页', module: 'ui', level: 'INFO' },
  'user.view_open': { label: '打开视图', module: 'ui', level: 'INFO' },
  'user.room_enter': { label: '进入房间', module: 'graph', level: 'INFO' },
  'ai.chat': { label: 'AI 会话', module: 'app', level: 'INFO' },
  'ai.chat_failed': { label: 'AI 会话失败', module: 'app', level: 'WARN' },
  'ai.config_save': { label: 'AI 配置保存', module: 'app', level: 'INFO' },
  'ai.agent_save': { label: 'AI 智能体配置保存', module: 'app', level: 'INFO' },
  'ai.agent_select': { label: 'AI 智能体切换', module: 'app', level: 'INFO' },
  'ai.patch_preview': { label: 'AI 变更预览', module: 'app', level: 'INFO' },
  'ai.patch_commit': { label: 'AI 变更提交', module: 'app', level: 'INFO' },
  'ai.patch_reject': { label: 'AI 变更放弃', module: 'app', level: 'INFO' },
  'ai.tool': { label: 'AI 工具调用摘要', module: 'app', level: 'INFO' },
  // ---- HTML 卡片沙箱审计：卡片是任意 JS，静态门禁管不到，只能靠运行时观测 ----
  'htmlcard.action': { label: '卡片触发动作', module: 'graph', level: 'INFO' },
  'htmlcard.action_rejected': { label: '卡片动作被拒', module: 'graph', level: 'WARN' },
  'htmlcard.action_failed': { label: '卡片动作失败', module: 'graph', level: 'ERROR' },
  'htmlcard.error': { label: '卡片运行报错', module: 'graph', level: 'ERROR' },
  'htmlcard.degraded': { label: '卡片熔断降级', module: 'graph', level: 'WARN' },
  'htmlcard.reload': { label: '卡片心跳重载', module: 'graph', level: 'WARN' },
  'htmlcard.resize_rejected': { label: '卡片尺寸请求被拒', module: 'graph', level: 'WARN' },
  'htmlcard.output_rejected': { label: '卡片出参被拒', module: 'graph', level: 'WARN' },
  'htmlcard.log': { label: '卡片调试日志', module: 'graph', level: 'DEBUG' },
  'htmlcard.rollback': { label: '卡片版本回滚', module: 'graph', level: 'INFO' },
  'htmlcard.rollback_failed': { label: '卡片回滚失败', module: 'graph', level: 'ERROR' },
}

function cardinalityFor(kind: LogFactKind): FactCardinality {
  if (kind === 'intent') return 'per-interaction'
  if (kind === 'state') return 'per-state-change'
  return 'per-event'
}

function ownerFor(kind: LogFactKind): FactOwner {
  if (kind === 'intent') return 'interaction'
  if (kind === 'state') return 'state'
  if (kind === 'process') return 'process'
  if (kind === 'failure') return 'failure'
  if (kind === 'metric') return 'metric'
  return 'periodic'
}

export const LOG_ACTION_SPECS: readonly LogActionSpec[] = LOG_ACTION_IDS.map((id) => {
  const meta = LOG_ACTION_META[id]
  const category = categoryFromLegacy({ level: meta.level, action: id, module: meta.module })
  const kind = inferFactKind(id, meta.level, category)
  return {
    id,
    ...meta,
    description: `${meta.label}（由日志契约注册表生成）`,
    kind,
    cardinality: cardinalityFor(kind),
    factOwner: ownerFor(kind),
  }
})

const ACTION_SPEC_BY_ID = new Map<LogActionId, LogActionSpec>(LOG_ACTION_SPECS.map((s) => [s.id, s]))

export function getActionSpec(id: string): LogActionSpec | undefined {
  return ACTION_SPEC_BY_ID.get(id as LogActionId)
}

export interface ResolvedAction {
  /** 规范 id；未注册时为 unknown.unknown。 */
  id: string
  label: string
  module: LogModuleId
  level: LogLevel
  /** true 表示来自旧中文字符串映射，需要后续分批迁移到 LOG_ACTIONS。 */
  legacy: boolean
  registered: boolean
}

/**
 * 兼容期入口：把 107 处历史中文 action 统一收敛成规范 id。
 * 业务调用点无需改动即可输出规范化日志；未命中不丢日志，原文本进 params.rawAction。
 */
const LEGACY_GROUPS: ReadonlyArray<readonly [LogActionId, readonly string[]]> = [
  [LOG_ACTIONS.workspaceSelect, ['工作目录选择对话框关闭', '已选择工作目录', 'SetupPage:文件对话框关闭', 'SetupPage:选择工作目录']],
  [LOG_ACTIONS.workspaceCreateFailed, ['SetupPage:创建工作目录失败', 'SetupPage:创建工作目录异常']],
  [LOG_ACTIONS.workspaceOpenFailed, ['打开工作目录异常']],
  [LOG_ACTIONS.kbListLoad, ['HomePage:知识库列表加载成功']],
  [LOG_ACTIONS.kbListLoadFailed, ['HomePage:加载知识库列表异常', 'HomePage:统计子节点异常']],
  [LOG_ACTIONS.kbNodeCountLoad, ['HomePage:子节点数量加载完成']],
  [LOG_ACTIONS.kbOpen, ['打开知识库成功', 'HomePage:点击知识库卡片', 'HomePage:键盘打开知识库卡片']],
  [LOG_ACTIONS.kbCreate, ['知识库:创建', '点击新建知识库']],
  [LOG_ACTIONS.kbCreateDialog, ['HomePage:新建知识库弹窗:打开', 'HomePage:新建知识库弹窗:关闭']],
  [LOG_ACTIONS.kbImport, ['知识库:导入', '点击导入知识库', 'HomePage:点击选择导入文件夹', 'HomePage:选择导入文件夹完成', 'HomePage:选择导入文件夹取消']],
  [LOG_ACTIONS.kbImportDialog, ['HomePage:导入知识库弹窗:打开', 'HomePage:导入知识库弹窗:关闭']],
  [LOG_ACTIONS.kbSort, ['HomePage:知识库排序']],
  [LOG_ACTIONS.kbSettingsSave, ['HomePage:知识库设置已保存']],
  [LOG_ACTIONS.kbSettingsSaveFailed, ['HomePage:保存知识库设置失败']],
  [LOG_ACTIONS.kbDelete, ['HomePage:成功删除知识库']],
  [LOG_ACTIONS.kbDeleteFailed, ['HomePage:删除知识库失败']],
  [LOG_ACTIONS.trashRestore, ['回收站:恢复项目']],
  [LOG_ACTIONS.trashClear, ['回收站:清空全部']],
  [LOG_ACTIONS.nodeCreate, ['节点:创建', '节点:快捷键创建', '节点:双击']],
  [LOG_ACTIONS.nodeCreateFailed, ['节点:创建失败']],
  [LOG_ACTIONS.nodeDelete, ['节点:删除']],
  [LOG_ACTIONS.nodeRename, ['节点:重命名']],
  [LOG_ACTIONS.nodeSelect, ['节点:选中', '节点:选中子树', '节点:点击']],
  [LOG_ACTIONS.nodeEnter, ['节点:进入']],
  [LOG_ACTIONS.nodeMove, ['节点:跨房间移动', '节点:跨房间移动-前进', '节点:跨房间移动-撤销']],
  [LOG_ACTIONS.nodeStyleUpdate, ['节点:更新尺寸模式', '节点:更新样式(批量)', '节点:更新表情', '节点:清除自有样式(批量)']],
  [LOG_ACTIONS.containerCreate, ['容器:创建']],
  [LOG_ACTIONS.containerCreateFailed, ['容器:创建失败']],
  [LOG_ACTIONS.edgeCreate, ['连线:创建']],
  [LOG_ACTIONS.edgeDelete, ['连线:删除']],
  [LOG_ACTIONS.edgeUpdate, ['连线:更新关系', '连线:更新关系名', '连线:更新样式', '连线:更新锚点', '连线:样式(设置页)']],
  [LOG_ACTIONS.edgeValidationReject, ['连线:强校验拒绝', '连线:从属校验拒绝', '连线:关系切换被从属校验拒绝']],
  [LOG_ACTIONS.roomLoad, ['房间:加载', '房间:加载完成', '房间:加载触发']],
  [LOG_ACTIONS.roomLoadDiscard, ['房间:加载丢弃']],
  [LOG_ACTIONS.roomNavigate, ['房间:导航', '房间:钻入', '房间:返回根级', '房间历史:快捷导航']],
  [LOG_ACTIONS.graphPageEnter, ['页面:进入图谱']],
  [LOG_ACTIONS.uiContextMenu, ['右键菜单:关闭', '右键菜单:显示']],
  [LOG_ACTIONS.uiShortcut, ['快捷键:搜索节点', '快捷键:撤销', '快捷键:重做']],
  [LOG_ACTIONS.uiView, ['视图:缩略图尺寸调整', '视图:缩略图拖拽平移', '视图:缩略图点击定位', '视图:缩略图节点定位']],
  [LOG_ACTIONS.uiTab, ['Tab:关闭', '切换Tab']],
  [LOG_ACTIONS.documentSave, ['内容:保存', 'Document:保存成功']],
  [LOG_ACTIONS.documentSaveFailed, ['Document:保存失败', 'SaveCoordinator:保存失败']],
  [LOG_ACTIONS.documentRename, ['文档:重命名']],
  [LOG_ACTIONS.documentDelete, ['文档:删除']],
  [LOG_ACTIONS.documentMove, ['文档:移动', '文档:跨节点移动', '文档:跨节点移动-撤销']],
  [LOG_ACTIONS.documentStyleUpdate, ['文档:修改样式']],
  [LOG_ACTIONS.documentExport, ['多类型文档:导出']],
  [LOG_ACTIONS.attachmentUpload, ['附件管理:上传']],
  [LOG_ACTIONS.attachmentDelete, ['附件管理:删除']],
  [LOG_ACTIONS.attachmentOpen, ['附件管理:系统打开', '附件管理:资源管理器打开']],
]

export const LEGACY_ACTION_MAP: Readonly<Record<string, LogActionId>> = Object.freeze(
  Object.fromEntries(
    LEGACY_GROUPS.flatMap(([id, raws]) => raws.map((raw) => [raw, id] as const)),
  ) as Record<string, LogActionId>,
)

export function resolveAction(raw: LogActionInput | undefined): ResolvedAction {
  if (!raw) {
    return { id: UNKNOWN_ACTION_ID, label: '未分类动作', module: 'app', level: 'INFO', legacy: false, registered: false }
  }
  if (typeof raw !== 'string') {
    return { id: UNKNOWN_ACTION_ID, label: '未分类动作', module: 'app', level: 'INFO', legacy: false, registered: false }
  }
  const direct = getActionSpec(raw)
  if (direct) {
    return { id: direct.id, label: direct.label, module: direct.module, level: direct.level, legacy: false, registered: true }
  }
  const mapped = LEGACY_ACTION_MAP[raw]
  if (mapped) {
    const spec = getActionSpec(mapped)!
    return { id: spec.id, label: spec.label, module: spec.module, level: spec.level, legacy: true, registered: true }
  }
  return { id: UNKNOWN_ACTION_ID, label: raw, module: 'app', level: 'INFO', legacy: true, registered: false }
}
