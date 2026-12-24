/**
 * IPC 通道契约 —— 单一真源。
 *
 * 三张清单（invoke / send / receive）定义渲染进程与主进程之间允许的全部通道：
 *   - preload 白名单由 `npm run gen:ipc` 生成的 `electron/ipc/channels.generated.js` 提供；
 *   - 主进程 handler 集合、渲染侧调用通道均由 `scripts/verify-ipc-contracts.mts` 与本文对拍；
 *   - 新增 / 删除通道必须改这里，再重跑 `npm run gen:ipc`，否则门禁失败。
 *
 * 本文件只允许出现可擦除的 TS 语法（type / interface / as const），
 * 供 `node --experimental-strip-types` 下的生成器与门禁直接 import。
 */
import type {
  AppConfigPatch,
  AppConfigRecord,
  AttachmentItem,
  DBCardChildren,
  DBDocumentBacklink,
  DBDocumentCandidate,
  DBDocumentRelations,
  DBGraphMeta,
  DBKBInfo,
  DBNodeMoveOptions,
  DBResult,
  DBRoomNodeSummary,
  DBRoomNodeTarget,
  DBTrashItem,
  DBTrashTopoDocumentItem,
  DocumentResolution,
  ImportedDocumentView,
  LearningStatsFlushRequest,
  LearningStatsFlushResult,
  LearningStatsPayload,
  LinkedDocumentRef,
  LocalMarkdownFileSelection,
  MoveTopoDocumentToCardResult,
  MoveTopoNodesToRoomResult,
  ReadLocalMarkdownFilesInput,
  RestoreGlobalTrashItemResult,
  TopoDocumentContent,
  TopoDocumentCreateInput,
  TopoDocumentExportPayload,
  TopoDocumentImportInput,
  TopoDocumentManifestItem,
  TopoDocumentMetaPatch,
  TopoDocumentRepairResult,
  UnifiedTreeLevel,
} from './db-types'
import type {
  AiConfigPatch,
  AiFeedbackFile,
  AiIndexQuery,
  AiIndexResult,
  AiMemoryFile,
  AiPublicConfig,
  AiSessionDeleteResult,
  AiSessionListResult,
  AiSessionRecord,
  AiSessionSummary,
  AiTestResult,
} from './ai-types'
import type { AgentConfigFile, AgentConfigResult } from './agent-types'
import type {
  AiSessionView,
  PiAbortResult,
  PiAgentEvent,
  PiAgentStatus,
  PiContextAssetsResult,
  PiContextCompactPayload,
  PiContextCompactResult,
  PiContextInspectPayload,
  PiContextInspectResult,
  PiContextUserInstructionsResult,
  PiDelegatePayload,
  PiDelegateResult,
  PiForkPayload,
  PiForkPointsPayload,
  PiForkPointsResult,
  PiForkResult,
  PiPatchCommitPayload,
  PiPatchCommitResult,
  PiPatchDecisionPayload,
  PiPatchDecisionResult,
  PiPatchRequest,
  PiPolicyGrantRevokePayload,
  PiPolicyGrantsResult,
  PiProbeResult,
  PiQueueClearResult,
  PiRunEventsAppendPayload,
  PiRunEventsAppendResult,
  PiSessionAppendUserPayload,
  PiSessionCreatePayload,
  PiSessionEntryDetail,
  PiSessionEntryRequest,
  PiSessionTreeSnapshot,
  PiStartPayload,
  PiStartResult,
  PiSteerPayload,
  PiSteerResult,
  PiToolRequest,
  PiToolResponse,
  PiToolResponseResult,
  PiWindowProbeResult,
} from './pi-types'
import type {
  LogEntry,
  LogLevel,
  LogQueryInput,
  LogQueryResult,
  LogWriteResult,
} from '../observability/logContract'

/** 渲染进程可 invoke 的通道（preload ALLOWED_CHANNELS）。 */
export const IPC_INVOKE_CHANNELS = [
  'db:listKBs',
  'db:listTrashKBs',
  'db:restoreTrashKB',
  'db:clearTrashKBs',
  'db:readCardChildren',
  'db:createKbsDir',
  'db:deleteKbsDir',
  'db:readGraphMeta',
  'db:readRoomNodeSummaries',
  'db:writeGraphMeta',
  'db:backupRoomGraph',
  'db:renameKB',
  'db:listAllTrashItems',
  'db:restoreGlobalTrashItem',
  'db:clearAllTrashItems',
  'db:listTopoDocuments',
  'db:createTopoDocument',
  'db:importLocalDocuments',
  'db:readLocalMarkdownFiles',
  'db:readImportedDocument',
  'db:readTopoDocument',
  'db:writeTopoDocument',
  'db:renameTopoDocument',
  'db:updateTopoDocumentMeta',
  'db:deleteTopoDocument',
  'db:listTrashTopoDocuments',
  'db:restoreTrashTopoDocument',
  'db:clearTrashTopoDocuments',
  'db:repairTopoDocuments',
  'db:exportTopoDocument',
  'db:openTopoDocumentFolder',
  'db:moveTopoDocument',
  'db:moveTopoDocumentToCard',
  'db:moveTopoNodesToRoom',
  'db:listDocumentCandidates',
  'db:resolveDocumentById',
  'db:resolveDocumentsByIds',
  'db:updateNodeLinkedDocuments',
  'db:listDocumentBacklinks',
  'db:listDocumentRelations',
  'db:listRoomNodeTargets',
  'db:resolveCardAssetUrl',
  'db:importCardAsset',
  'db:importImageAsset',
  'db:listUnifiedTreeLevel',
  'db:searchUnifiedDocuments',
  'db:resolveUnifiedDocumentPath',
  'db:writeAttachmentBase64',
  'db:downloadAttachment',
  'db:readAttachmentDataUrl',
  'db:listAttachments',
  'db:importAttachment',
  'db:deleteAttachment',
  'db:listTrashAttachments',
  'db:restoreTrashAttachment',
  'db:clearTrashAttachments',
  'db:openAttachment',
  'db:showAttachmentInFolder',
  'db:getAttachmentAbsoluteUrl',
  'db:readAppConfig',
  'db:writeAppConfig',
  'db:patchAppConfig',
  'db:readLearningStatsData',
  'db:readAllLearningStatsData',
  'db:writeLearningStatsData',
  'db:readLearningStatsSummary',
  'db:flushLearningStats',
  'db:isValidWorkDir',
  'db:selectDirectory',
  'db:createWorkDir',
  'app:openExternal',
  'app:navigateHome',
  'app:enterWorkDir',
  'app:switchWorkDir',
  'app:openFileDialog',
  'app:window:getState',
  'app:window:setBackgroundColor',
  'app:window:minimize',
  'app:window:toggleMaximize',
  'app:window:toggleDevTools',
  'app:window:close',
  'log:write',
  'log:getBuffer',
  'log:query',
  'log:setLevel',
  'log:getLevel',
  'log:clearBuffer',
  'log:getAvailableDates',
  'log:getLogDir',
  'log:export',
  'log:exportBundle',
  'storage:config:get',
  'storage:config:save',
  'storage:credentials:unlock',
  'storage:credentials:clear',
  'storage:test',
  'ai:config:get',
  'ai:config:save',
  'ai:agents:get',
  'ai:agents:set',
  'ai:memory:get',
  'ai:memory:set',
  'ai:feedback:get',
  'ai:feedback:set',
  'ai:index:query',
  'pi:agent:probe',
  'pi:agent:status',
  'pi:agent:test',
  'pi:agent:start',
  'pi:agent:abort',
  'pi:agent:steer',
  'pi:agent:queue:clear',
  'pi:delegate:run',
  'pi:context:inspect',
  'pi:context:compact',
  'pi:context:assets',
  'pi:context:user-instructions:set',
  'pi:model:probe-window',
  'pi:tool:response',
  'pi:patch:decision',
  'pi:patch:commit',
  'pi:policy:grants:list',
  'pi:policy:grants:revoke',
  'pi:sessions:list',
  'pi:sessions:get',
  'pi:sessions:create',
  'pi:sessions:append-user',
  'pi:sessions:delete',
  'pi:session:fork:points',
  'pi:session:fork',
  'pi:session:tree:get',
  'pi:session:entry:get',
  'pi:session:view:get',
  'pi:run:events:append',
] as const

/** 渲染进程可 send 的单向通道（preload ALLOWED_SEND_CHANNELS）。 */
export const IPC_SEND_CHANNELS = [
  'app:close-guard:response',
  'log:subscribe',
  'log:unsubscribe',
  'log:breadcrumbs',
] as const

/** 渲染进程可 on/off 的接收通道（preload ALLOWED_RECEIVE_CHANNELS）。 */
export const IPC_RECEIVE_CHANNELS = [
  'app:close-guard:request',
  // 主进程 IPC handler 自报耗时：仅用于渲染侧 node_select 分段归因（不承载业务数据）。
  'app:ipc-handler-timing',
  'app:menu-action',
  'app:reset-session',
  'app:window-state-change',
  'log:entry',
  'log:level',
  'storage:config-changed',
  'pi:agent:event',
  'pi:tool:request',
  'pi:patch:request',
] as const

/**
 * 主进程内部 / 菜单专用的 invoke 通道：不进入 preload 白名单（渲染层不可直接调用）。
 * 主进程 handler 总数 = IPC_INVOKE_CHANNELS ∪ MAIN_ONLY_INVOKE_CHANNELS。
 */
export const MAIN_ONLY_INVOKE_CHANNELS = ['monitor:open'] as const

export type IpcInvokeChannel = (typeof IPC_INVOKE_CHANNELS)[number]
export type IpcSendChannel = (typeof IPC_SEND_CHANNELS)[number]
export type IpcReceiveChannel = (typeof IPC_RECEIVE_CHANNELS)[number]
export type IpcMainOnlyChannel = (typeof MAIN_ONLY_INVOKE_CHANNELS)[number]

// ---------------------------------------------------------------------------
// 载荷类型：131 个渲染侧 invoke 通道已全部声明精确签名（db 70 + app/storage 15 +
// log 10 + ai 9 + pi 27）；DTO 分布在 ./db-types、./ai-types、./agent-types、./pi-types
// 与 ../observability/logContract，本文件只做类型引用与签名表。
// Signatures 未列出的通道（未来新增）仍受通道名约束，载荷类型回退 unknown。
// ---------------------------------------------------------------------------

export interface WindowControlsState {
  isMaximized: boolean
  isFocused: boolean
}

export interface CloseGuardRequestMessage {
  requestId: string
  type: 'get-dirty-state' | 'flush-all-tabs' | 'flush-dirty-tabs'
}

export interface CloseGuardResponsePayload {
  requestId: string
  type: CloseGuardRequestMessage['type']
  result: unknown
}

/**
 * 主进程 IPC handler 自报 computeMs（performance.now 差，不含 IPC 传输与序列化）。
 * 渲染侧用 invoke RTT − computeMs 估算 IPC 排队 / 传输开销；cardPath + documentId
 * 用于把一次读取与其 handler 耗时一一对应（仅 db:readTopoDocument 会上报）。
 */
export interface IpcHandlerTimingPayload {
  channel: string
  computeMs: number
  cardPath?: string
  documentId?: string
}

export interface StorageCredentialStatus {
  mode: 'device' | 'portable'
  hasCredentials: boolean
  locked: boolean
  portableAvailable: boolean
  source: string
  envFallback: boolean
}

/** `storage:config:get/save/...` 返回的非敏感配置快照（主进程 publicStorageConfig）。 */
export interface StorageConfigView {
  driver: string
  bucket: string
  region: string
  keyPrefix: string
  cacheEnabled: boolean
  stsUrl: string
  credentials: StorageCredentialStatus
  ready: boolean
  activeDriver: string
}

export interface StorageConfigSavePatch {
  driver?: string
  bucket?: string
  region?: string
  keyPrefix?: string
  cacheEnabled?: boolean
  stsUrl?: string
  domain?: string
  protocol?: string
  credentialMode?: 'device' | 'portable'
  secretId?: string
  secretKey?: string
  passphrase?: string
}

export interface StorageTestDraft {
  bucket?: string
  region?: string
  keyPrefix?: string
  secretId?: string
  secretKey?: string
  stsUrl?: string
}

export interface StorageTestResult {
  bucket: string
  checks: string[]
}

export interface StorageConfigChangedPayload {
  workDir: string
  epoch: number
}

/** 已声明精确签名的 invoke 通道。 */
export interface IpcInvokeSignatures {
  // ===== db:*（70 个，SQLite 唯一真源能力出口；DTO 见 ./db-types） =====
  'db:listKBs': { args: [rootDir: string]; result: DBKBInfo[] }
  'db:listTrashKBs': { args: [rootDir: string]; result: DBTrashItem[] }
  'db:restoreTrashKB': { args: [rootDir: string, trashName: string]; result: string }
  'db:clearTrashKBs': { args: [rootDir: string]; result: void }
  'db:readCardChildren': { args: [rootDir: string, cardPath: string]; result: DBCardChildren }
  'db:createKbsDir': { args: [rootDir: string, kbName: string]; result: void }
  'db:deleteKbsDir': { args: [rootDir: string, dirPath: string, options?: { label?: string }]; result: void }
  'db:readGraphMeta': { args: [rootDir: string, roomPath: string]; result: DBGraphMeta }
  'db:readRoomNodeSummaries': { args: [rootDir: string, roomPaths: string[]]; result: Record<string, DBRoomNodeSummary> }
  'db:writeGraphMeta': { args: [rootDir: string, roomPath: string, meta: DBGraphMeta]; result: void }
  'db:backupRoomGraph': { args: [rootDir: string, roomPath: string]; result: string }
  'db:renameKB': { args: [rootDir: string, kbPath: string, newName: string]; result: string }
  'db:listAllTrashItems': { args: [rootDir: string]; result: DBTrashItem[] }
  'db:restoreGlobalTrashItem': { args: [rootDir: string, category: string, trashName: string]; result: RestoreGlobalTrashItemResult }
  'db:clearAllTrashItems': { args: [rootDir: string]; result: void }
  'db:listTopoDocuments': { args: [rootDir: string, cardPath: string]; result: TopoDocumentManifestItem[] }
  'db:createTopoDocument': { args: [rootDir: string, cardPath: string, input: TopoDocumentCreateInput]; result: TopoDocumentManifestItem }
  'db:importLocalDocuments': { args: [rootDir: string, cardPath: string, input: TopoDocumentImportInput]; result: TopoDocumentManifestItem[] }
  'db:readLocalMarkdownFiles': { args: [rootDir: string, cardPath: string, input: ReadLocalMarkdownFilesInput]; result: LocalMarkdownFileSelection }
  'db:readImportedDocument': { args: [rootDir: string, cardPath: string, documentId: string]; result: ImportedDocumentView }
  'db:readTopoDocument': { args: [rootDir: string, cardPath: string, documentId: string]; result: TopoDocumentContent }
  'db:writeTopoDocument': { args: [rootDir: string, cardPath: string, documentId: string, content: TopoDocumentContent]; result: void }
  'db:renameTopoDocument': { args: [rootDir: string, cardPath: string, documentId: string, title: string]; result: TopoDocumentManifestItem }
  'db:updateTopoDocumentMeta': { args: [rootDir: string, cardPath: string, documentId: string, patch: TopoDocumentMetaPatch]; result: TopoDocumentManifestItem }
  'db:deleteTopoDocument': { args: [rootDir: string, cardPath: string, documentId: string]; result: void }
  'db:listTrashTopoDocuments': { args: [rootDir: string, cardPath: string]; result: DBTrashTopoDocumentItem[] }
  'db:restoreTrashTopoDocument': { args: [rootDir: string, cardPath: string, trashName: string]; result: TopoDocumentManifestItem | null }
  'db:clearTrashTopoDocuments': { args: [rootDir: string, cardPath: string]; result: void }
  'db:repairTopoDocuments': { args: [rootDir: string, cardPath: string]; result: TopoDocumentRepairResult }
  'db:exportTopoDocument': { args: [rootDir: string, cardPath: string, documentId: string]; result: TopoDocumentExportPayload }
  'db:openTopoDocumentFolder': { args: [rootDir: string, cardPath: string, documentId: string]; result: boolean }
  'db:moveTopoDocument': { args: [rootDir: string, cardPath: string, documentId: string, newParentId: string | null, newSortOrder: number]; result: TopoDocumentManifestItem }
  'db:moveTopoDocumentToCard': { args: [rootDir: string, sourceCardPath: string, documentId: string, targetCardPath: string]; result: MoveTopoDocumentToCardResult }
  'db:moveTopoNodesToRoom': { args: [rootDir: string, sourceRoomPath: string, nodeIds: string[], targetRoomPath: string, options?: DBNodeMoveOptions]; result: MoveTopoNodesToRoomResult }
  'db:listDocumentCandidates': { args: [rootDir: string]; result: DBDocumentCandidate[] }
  'db:resolveDocumentById': { args: [rootDir: string, docId: string, cardRef?: string]; result: DocumentResolution }
  'db:resolveDocumentsByIds': { args: [rootDir: string, docIds: string[]]; result: DocumentResolution[] }
  'db:updateNodeLinkedDocuments': { args: [rootDir: string, nodePath: string, links: LinkedDocumentRef[]]; result: LinkedDocumentRef[] }
  'db:listDocumentBacklinks': { args: [rootDir: string, docId: string]; result: DBDocumentBacklink[] }
  'db:listDocumentRelations': { args: [rootDir: string, docId: string, force?: boolean]; result: DBDocumentRelations }
  'db:listRoomNodeTargets': { args: [rootDir: string]; result: DBRoomNodeTarget[] }
  'db:resolveCardAssetUrl': { args: [rootDir: string, cardPath: string, relPath: string]; result: string | null }
  'db:importCardAsset': { args: [rootDir: string, cardPath: string]; result: { src: string } | null }
  'db:importImageAsset': { args: [rootDir: string, cardPath: string]; result: { src: string } | null }
  'db:listUnifiedTreeLevel': { args: [rootDir: string, parentKey: string]; result: UnifiedTreeLevel }
  'db:searchUnifiedDocuments': { args: [rootDir: string, query: string, options?: { limit?: number; force?: boolean }]; result: DBDocumentCandidate[] }
  'db:resolveUnifiedDocumentPath': { args: [rootDir: string, docId: string]; result: string[] }
  'db:writeAttachmentBase64': { args: [rootDir: string, cardPath: string, fileName: string, mimeType: string, base64: string]; result: string }
  'db:downloadAttachment': { args: [rootDir: string, cardPath: string, url: string, targetFileName?: string]; result: string }
  'db:readAttachmentDataUrl': { args: [rootDir: string, cardPath: string, attachmentRef: string]; result: string }
  'db:listAttachments': { args: [rootDir: string, cardPath: string]; result: AttachmentItem[] }
  'db:importAttachment': { args: [rootDir: string, cardPath: string, sourceFilePath: string, targetFileName?: string]; result: string }
  'db:deleteAttachment': { args: [rootDir: string, cardPath: string, attachmentName: string]; result: void }
  'db:listTrashAttachments': { args: [rootDir: string, cardPath: string]; result: DBTrashItem[] }
  'db:restoreTrashAttachment': { args: [rootDir: string, cardPath: string, trashName: string]; result: string }
  'db:clearTrashAttachments': { args: [rootDir: string, cardPath: string]; result: void }
  'db:openAttachment': { args: [rootDir: string, cardPath: string, attachmentRef: string]; result: boolean }
  'db:showAttachmentInFolder': { args: [rootDir: string, cardPath: string, attachmentRef: string]; result: boolean }
  'db:getAttachmentAbsoluteUrl': { args: [rootDir: string, cardPath: string, attachmentRef: string, canonical?: boolean]; result: string | null }
  'db:readAppConfig': { args: [rootDir: string]; result: AppConfigRecord }
  'db:writeAppConfig': { args: [rootDir: string, content: AppConfigRecord]; result: AppConfigRecord }
  'db:patchAppConfig': { args: [rootDir: string, patch: AppConfigPatch]; result: AppConfigRecord }
  'db:readLearningStatsData': { args: [rootDir: string, dateStr?: string]; result: LearningStatsPayload }
  'db:readAllLearningStatsData': { args: [rootDir: string]; result: Record<string, LearningStatsPayload> }
  'db:writeLearningStatsData': { args: [rootDir: string, dateStr: string | null | undefined, content: LearningStatsPayload]; result: void }
  'db:readLearningStatsSummary': { args: [rootDir: string, days: number]; result: Record<string, number> }
  'db:flushLearningStats': { args: [rootDir: string, request: LearningStatsFlushRequest]; result: LearningStatsFlushResult }
  'db:isValidWorkDir': { args: [dirPath: string]; result: DBResult }
  'db:selectDirectory': { args: []; result: DBResult }
  'db:createWorkDir': { args: [dirPath: string]; result: DBResult }

  // ===== app / storage（16 个） =====
  'app:navigateHome': { args: []; result: void }
  'app:enterWorkDir': { args: [workDir: string]; result: { ok?: boolean; error?: string } | undefined }
  'app:switchWorkDir': { args: []; result: { ok: boolean; cancelled?: boolean } }
  'app:openFileDialog': { args: [options?: unknown]; result: string[] | undefined }
  'app:openExternal': { args: [url: string]; result: boolean }
  'app:window:getState': { args: []; result: WindowControlsState }
  // 渲染层切换明暗主题时同步原生窗口底色（6 位 hex），减少深色模式下窗口重绘 / 重载的白底闪烁。
  'app:window:setBackgroundColor': { args: [color: string]; result: void }
  'app:window:minimize': { args: []; result: WindowControlsState }
  'app:window:toggleMaximize': { args: []; result: WindowControlsState }
  'app:window:toggleDevTools': { args: []; result: void }
  'app:window:close': { args: []; result: WindowControlsState }
  'storage:config:get': { args: []; result: StorageConfigView }
  'storage:config:save': { args: [patch: StorageConfigSavePatch]; result: StorageConfigView }
  'storage:credentials:unlock': { args: [passphrase: string]; result: StorageConfigView }
  'storage:credentials:clear': { args: []; result: StorageConfigView }
  'storage:test': { args: [draft: StorageTestDraft]; result: StorageTestResult }

  // ===== log:*（10 个，日志读写 / 查询 / 等级 / 导出；DTO 见 ../observability/logContract.ts） =====
  // P0-6：兼容单条与批量数组（渲染侧按 200ms 窗口合并发送）。
  'log:write': { args: [entry: Partial<LogEntry> | Array<Partial<LogEntry>>]; result: LogWriteResult }
  'log:getBuffer': { args: []; result: LogEntry[] }
  'log:query': { args: [opts: LogQueryInput]; result: LogQueryResult }
  'log:setLevel': { args: [level: LogLevel | number]; result: LogLevel }
  'log:getLevel': { args: []; result: LogLevel }
  'log:clearBuffer': { args: []; result: boolean }
  'log:getAvailableDates': { args: []; result: string[] }
  'log:getLogDir': { args: []; result: string | null }
  'log:export': { args: [date: string | null]; result: string }
  'log:exportBundle': { args: []; result: string }

  // ===== ai:*（9 个，AI 配置 / Agent 定义 / 记忆 / 反馈 / 本地索引；DTO 见 ./ai-types、./agent-types） =====
  'ai:config:get': { args: []; result: AiPublicConfig }
  'ai:config:save': { args: [patch: AiConfigPatch]; result: AiPublicConfig }
  'ai:agents:get': { args: []; result: AgentConfigResult }
  'ai:agents:set': { args: [config: AgentConfigFile]; result: AgentConfigFile }
  'ai:memory:get': { args: []; result: AiMemoryFile }
  'ai:memory:set': { args: [memory: AiMemoryFile]; result: AiMemoryFile }
  'ai:feedback:get': { args: []; result: AiFeedbackFile }
  'ai:feedback:set': { args: [feedback: AiFeedbackFile]; result: AiFeedbackFile }
  'ai:index:query': { args: [request: AiIndexQuery]; result: AiIndexResult }

  // ===== pi:*（29 个，pi-coding-agent 宿主 / 上下文 / 历史会话 / 运行事件投影；DTO 见 ./pi-types、./ai-types） =====
  'pi:agent:probe': { args: []; result: PiProbeResult }
  'pi:agent:status': { args: []; result: PiAgentStatus }
  'pi:agent:test': { args: [modelId: string]; result: AiTestResult }
  'pi:agent:start': { args: [payload: PiStartPayload]; result: PiStartResult }
  'pi:agent:abort': { args: [taskId: string]; result: PiAbortResult }
  'pi:context:inspect': { args: [payload: PiContextInspectPayload]; result: PiContextInspectResult }
  'pi:context:compact': { args: [payload: PiContextCompactPayload]; result: PiContextCompactResult }
  // Phase 3 §5.6：本轮上下文资产（Instructions / Skills 索引 / 压缩摘要）与用户级全局指令保存。
  'pi:context:assets': { args: [sessionId?: string]; result: PiContextAssetsResult }
  'pi:context:user-instructions:set': { args: [text: string]; result: PiContextUserInstructionsResult }
  'pi:model:probe-window': { args: [modelId?: string]; result: PiWindowProbeResult }
  'pi:agent:steer': { args: [payload: PiSteerPayload]; result: PiSteerResult }
  'pi:agent:queue:clear': { args: [taskId: string]; result: PiQueueClearResult }
  'pi:session:fork:points': { args: [payload: PiForkPointsPayload]; result: PiForkPointsResult }
  'pi:session:fork': { args: [payload: PiForkPayload]; result: PiForkResult }
  'pi:delegate:run': { args: [payload: PiDelegatePayload]; result: PiDelegateResult }
  'pi:tool:response': { args: [payload: PiToolResponse]; result: PiToolResponseResult }
  'pi:patch:decision': { args: [payload: PiPatchDecisionPayload]; result: PiPatchDecisionResult }
  'pi:patch:commit': { args: [payload: PiPatchCommitPayload]; result: PiPatchCommitResult }
  // Phase 2：审批记忆（SQLite ai_policy_grants）列表与撤销。
  'pi:policy:grants:list': { args: []; result: PiPolicyGrantsResult }
  'pi:policy:grants:revoke': { args: [payload: PiPolicyGrantRevokePayload]; result: PiPolicyGrantsResult }
  'pi:sessions:list': { args: []; result: AiSessionListResult }
  'pi:sessions:get': { args: [id: string]; result: AiSessionRecord | null }
  'pi:sessions:create': { args: [payload: PiSessionCreatePayload]; result: AiSessionSummary }
  'pi:sessions:append-user': { args: [payload: PiSessionAppendUserPayload]; result: AiSessionSummary }
  'pi:sessions:delete': { args: [id: string]; result: AiSessionDeleteResult }
  'pi:session:tree:get': { args: [sessionId: string]; result: PiSessionTreeSnapshot }
  'pi:session:entry:get': { args: [payload: PiSessionEntryRequest]; result: PiSessionEntryDetail }
  // Phase 0：会话可 hydrate 投影（JSONL 消息 + 事件表时间线 / 审批 / 活跃运行）与 renderer 过程事件上报。
  'pi:session:view:get': { args: [sessionId: string]; result: AiSessionView | null }
  'pi:run:events:append': { args: [payload: PiRunEventsAppendPayload]; result: PiRunEventsAppendResult }
}

/** 已声明精确签名的 send 通道（值为 handler 的可变参数元组）。 */
export interface IpcSendSignatures {
  'app:close-guard:response': [payload: CloseGuardResponsePayload]
  'log:subscribe': []
  'log:unsubscribe': []
  'log:breadcrumbs': [batch: readonly unknown[]]
}

/** 已声明精确签名的 receive 通道（值为监听回调的参数元组）。 */
export interface IpcReceiveSignatures {
  'app:close-guard:request': [message: CloseGuardRequestMessage]
  'app:ipc-handler-timing': [payload: IpcHandlerTimingPayload]
  'app:menu-action': [action: string]
  'app:reset-session': []
  'app:window-state-change': [state: WindowControlsState]
  'log:entry': [entry: LogEntry]
  'log:level': [level: LogLevel]
  'storage:config-changed': [payload: StorageConfigChangedPayload]
  'pi:agent:event': [event: PiAgentEvent]
  'pi:tool:request': [request: PiToolRequest]
  'pi:patch:request': [request: PiPatchRequest]
}

export type IpcInvokeArgs<C extends IpcInvokeChannel> = C extends keyof IpcInvokeSignatures
  ? IpcInvokeSignatures[C]['args']
  : unknown[]

export type IpcInvokeResult<C extends IpcInvokeChannel> = C extends keyof IpcInvokeSignatures
  ? IpcInvokeSignatures[C]['result']
  : unknown

export type IpcSendArgs<C extends IpcSendChannel> = C extends keyof IpcSendSignatures
  ? IpcSendSignatures[C]
  : unknown[]

export type IpcReceiveArgs<C extends IpcReceiveChannel> = C extends keyof IpcReceiveSignatures
  ? IpcReceiveSignatures[C]
  : unknown[]

export type IpcReceiveHandler<C extends IpcReceiveChannel> = (...args: IpcReceiveArgs<C>) => void
