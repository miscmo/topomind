# 底层存储真源改为「唯一 SQLite」· 全面改造分析

> 2026-12-12 · 施工前分析（未改代码）
> 基线：TopoMind 5.2.1 / Electron 41.7.2（Node v24.14）/ `docs/design/storage-db-migration-guide.md` v1.0
> 本文回答「要做哪些改造」，不回答「现在就动手」。文末列出必须由用户拍板的 4 个决策点。

## 0. 结论先行

现状不是「没有抽象层」，而是**三套真源并存**：

1. **文件系统目录树**是图结构、文档树、工作区结构的真源（`kbs/…/_graph.json`、`_docs/tree.json`、`*.tdoc.json` …）；
2. **COS** 是附件/容器媒体二进制的真源（`REQUIRED_STORAGE_DRIVER='cos'`，3942 个对象 / 732.14 MB）；
3. **一堆派生索引 JSON** 是查询性能的真源（`doc-relations.json`、`document-tree-index.json`、`ai-index/documents.json`、`tmSummary`、`sessions-index.json` …）。

「可插拔存储层」（`electron/services/storage/`，12 个文件）只包住了第 2 类，**不能拿来直接换成 SQLite 适配器**，否则结构化数据仍在文件系统里，SQLite 只是又一个附件适配器。

因此改造的实质是：

- 把 ① ③ 全部收编进 SQLite，② 视决策点 1 决定「入库」还是「降为 SQLite 指向的字节仓」；
- 用**一个 DB 仓储层替换 `file-service.js` 的 3025 行文件 IO**，而**不是**替换渲染层接口；
- 把 `temp + fsync + rename` 的原子写语义、SaveCoordinator/close-guard 的落盘时序，换成 SQLite 事务与 WAL；
- 78 个门禁脚本里有 43 个引用 `_graph.json`、47 个引用 `_config.json`、58 个引用 `.topomind`，夹具要大改。

**最小爆炸半径路径**：保持 69 个 `fs:*` IPC channel、`StorageBackend` 接口形状、渲染层 44 个 `useStorage()` 文件不变，只换 main 进程 handler 背后的实现。这样画布/编组/节点/AI 等业务契约（工作记忆里的「勿回退契约」）几乎不动，风险集中在主进程数据层、迁移器与门禁夹具。

**两个必须点破的约束**：

- **自举**：库的位置本身不能存在库里。「唯一真源」的边界只能到 `<workDir>/…/topomind.db` 这个文件 + `userData` 里一个「最近工作区」指针；`_config.json` 可以消失，但「库在哪」必须有一个外部入口。
- **与既有交接清单冲突**：`storage-db-migration-guide.md` §3 明确「不要动存储层」「不要把附件二进制塞进数据库」，其阶段二方案是「图/文档进 DB，附件继续 COS」。本文按用户「唯一 SQLite」口径给出两种方案，推荐口径见决策点 1。

## 1. 现状盘点：所有真源与对应模块

| # | 真源类别 | 落盘形态 | 主进程模块 | 渲染层入口 |
| --- | --- | --- | --- | --- |
| 1 | 工作区/知识库结构 | `<workDir>/kbs/<知识库>/<card-…>/` 目录树；`isValidWorkDir` 检查 `_config.json` + `kbs/` | `path-guard.js`、`kb-service.js`、`workspace-service.js`、`file-service.js#_fs_resolveKbsPath` | `store.isValidVault/createWorkDir/listKBs/createKB/renameKB/deleteKB` |
| 2 | 图/布局 | v1 `_graph.json` 单文件；v2 索引 + `_graph/nodes-<i>.json`×16 + `edges-<i>.json`×16；`tmSummary.childCount` 派生 | `graph-meta-service.js`（251 行）、`room-summary-service.js`（232 行）、`file-service.js#backupRoomGraph` | `FSB.readGraphMeta/writeGraphMeta`、`storage.writeLayout/saveLayout` |
| 3 | 文档 | `_docs/tree.json`（manifest v2）+ 7 类正文 `.tdoc/.tmind/.exdraw/.cardspec/.timg/.tflow/.thtml.json`；导入型原样字节在 `_docs/payload/` | `file-service.js` 约 40 个 `_fs_*topoDocument*` / `_fs_*Imported*` 函数、`document-service.js`、`document-id-service.js`（834 行，docId / 双链 / 重映射） | `TopoDocumentStorageBackend`（约 22 个方法）、`SmartDocumentEditor` 等 |
| 4 | 附件/容器媒体 | COS ObjectKey `topomind/<scope>/_attach/<name>` 或 `…/_docs/assets/<name>`；`keyPrefix=topomind`、`keyNamespace=path-v1`、3942 对象 / 732.14 MB | `storage/`（12 文件：facade / registry / runtime / config / key / cache / credential-store / connectivity / error + 2 adapters）、`attachment-service.js`、`card-asset-path.js` | `AttachmentStorageBackend`（12 方法）、`fs:getAttachmentAbsoluteUrl` 等 15 个带 `cardPath` 的 handler |
| 5 | 配置 | `_config.json`：`VaultConfig` + `storage` 段 + `windowState`；`workspace-config-io.js` 是唯一写入真源，`patchAppConfig` 按字段合并 | `workspace-config-io.js`、`main.js#storage:config:get/save`、`storage-config.js` | `normalizeConfig.ts`、`service.ts` 30s config 缓存、`StorageSettingsSection.tsx` |
| 6 | AI / 会话 | `.topomind/ai/config.json`、`keyring.json`（safeStorage 密文）、`agents.json`；`pi-sessions/*.jsonl` + `sessions-index.json` + `.migrated`；`sessions.json` 历史归档 | `ai-key-store.js`、`ai-agent-store.js`、`pi-session-store.js`（704 行）、`pi-agent-host.js`、`main.js` 的 `ai:*` / `pi:*` handler | `pi-backend.ts`、`ai-backend.ts`、`agentDefinitionStore.ts`、`agentSessionListStore` |
| 7 | 派生索引 / 辅助 | `.topomind/doc-relations.json`、`document-tree-index.json`、`.topomind/ai-index/documents.json`、`learning_stats/*.json`、`logs/*.jsonl`、`.trash/` + `.trash.json`、`.topomind/canvas-origin-backups/` | `document-id-service.js`、`unified-document-tree-service.js`（696 行）、`ai-index-service.js`（577 行）、`log-service.js` | `listDocumentCandidates`、`searchUnifiedDocuments`、`ai:index:query`、回收站 UI |

**接口面量化**：`electron/main.js` 共 114 个 `ipcMain.handle`，其中 **69 个 `fs:*`**；`preload.js` 白名单恰好 69 个 `fs:` channel；`src/core/fs-backend.ts` 恰好 69 次 `_call('fs:…')`；`StorageBackend` 由 10 组子接口组成（约 60 个方法）；`src/core/storage/service.ts` 是转发 + 归一化层；44 个文件使用 `useStorage()`，80 处 `FSB.*` 调用集中在 5 个文件（`file.ts` 为主）。

## 2. 目标架构与技术选型

### 2.1 驱动选型

| 方案 | 优点 | 代价 |
| --- | --- | --- |
| **`node:sqlite` DatabaseSync（推荐）** | Electron 41.7.2 = Node v24.14，`node:sqlite` 已稳定、无需 flag；WAL / FTS5 / JSON1 / `VACUUM INTO` 全内置；**零 native 模块**，无 electron-rebuild、无 asarUnpack、无三平台 prebuild；同步 API 与现有同步 fs 代码形状一致 | 仍是 Node 24 的较新 API，需在**打包后的 Electron** 里实机验证（Vite 已把 Node builtins 外置；`docs/design/pi-coding-agent-integration.md` 记录过 undici 的 `node:sqlite` 被浏览器化的坑） |
| `better-sqlite3` | 生态成熟、性能最好、类型与工具齐全 | native addon：需 `@electron/rebuild` 对齐 Electron ABI、`asarUnpack`、Win/mac/Linux 三平台 CI、每次 Electron 升级重编译；与项目「零 native」历史取舍相悖 |
| `libsql` / `sql.js` | 自带二进制 / WASM | 前者引入同步服务概念，后者持久化要手工导出整个 DB，失去事务与崩溃安全 |

**P0 必做 POC**：打包产物里 `import('node:sqlite')` → `DatabaseSync` → WAL + FTS5 + 事务 + `VACUUM INTO` 全跑通，再定方案。

### 2.2 分层

```
渲染层（44 个 useStorage 文件，形状不变）
   ↓ 69 个 fs:* IPC（preload 白名单不变）
main.js handlers（形状不变，只换实现）
   ↓
electron/db/  ← 新增：connection.ts/js、schema + user_version 迁移、repositories/*
   ↓  DatabaseSync（仅主进程持有；utilityProcess 可选）
<workDir>/topomind.db（+ -wal / -shm，或 DELETE 日志模式）
   ↓ blob_key（若保留 COS）
COS / 本地字节仓（不再是任何结构化数据的真源）
```

- 连接生命周期：跟随 `app:enterWorkDir` / `app:switchWorkDir`；切工作区先 `checkpoint` + `close`，避免 WAL 残留在旧目录。
- `PRAGMA journal_mode=WAL; synchronous=NORMAL; busy_timeout=…; foreign_keys=ON;`，`user_version` + `schema_migrations` 表管理版本；启动 `PRAGMA integrity_check`。
- 若工作区靠云盘/文件同步：WAL 模式下同步 `-wal` 极易产生「半个库」，要么退出时强制 `TRUNCATE` checkpoint，要么改 `journal_mode=DELETE`。这属于决策点 3，必须在 schema 定稿前定。

## 3. Schema 草案（表 + 关键约束）

| 表 | 主要列 | 替代物 / 备注 |
| --- | --- | --- |
| `schema_migrations` | version, applied_at | `user_version` 双保险 |
| `app_config` | key, value_json | `_config.json` 的 VaultConfig / storage / windowState；保留 `patchAppConfig` 语义 |
| `knowledge_bases` | id, name, sort_order, cover, cover_offset | `kbs/` 顶层目录、`kbOrder/kbCovers` |
| `nodes` | id, kb_id, room_id, parent_id, **asset_scope UNIQUE**, name, kind, container_json, x, y, width, height, width_mode, height_mode, style_json, template_id, emojis_json, tree_order, primary_document_id, group_id | `_graph.json.children`；`asset_scope` 冻结旧 `cardPath`（见红线 1） |
| `rooms` | id/node_id, zoom, pan_x, pan_y, grid, viewport_json, profile_id, zoom_mode, ruler, pan_mode, new_node_size, tm_child_count | `_graph.json` 顶层（zoom/pan/grid/groups）+ `roomProfiles` / `roomZoomModes` / `roomCanvasRulers` / `roomNewNodeSizes` |
| `edges` | id, room_id, source_node_id, target_node_id, relation, relation_label, weight, styles_json, anchors_json, curve_json | `_graph/edges-*.json` |
| `groups` | id, room_id, parent_group_id, rect_x/y/w/h | `_graph.json.groups`；零留白 / 直角常量不变 |
| `documents` | **id = doc_<32hex> PK**, node_id, type, title, parent_doc_id, sort_order, icon, color, font_size/weight/style, version, created_at, updated_at, **content_json**, **content_bytes BLOB**, mime | `tree.json` + 各 `*.tdoc.json` … + 导入型原样字节（`html`） |
| `attachment_refs` | id, asset_scope, ref, blob_key, size, mime, sha256, deleted_at | 文档里的 `_attach/<name>` / `assets/<name>` 相对引用保持原样 |
| `blobs`（可选） | blob_key PK, bytes BLOB, size, sha256 | 仅决策点 1 选「字节入库」时启用，732 MB 量级 |
| `trash_items` | id, category, payload_json, original_refs_json, created_at | `.trash/` + `.trash.json` 四类回收站 → 软删表 |
| `doc_links` | src_doc_id, dst_doc_id, kind | `doc-relations.json`；由正文写入时维护或查询语句现算 |
| `doc_search` / `ai_chunks` | FTS5 虚表（title, body, doc_id, …） | `document-tree-index.json`、`ai-index/documents.json` |
| `ai_models` / `ai_credentials` / `ai_agents` | 模型配置、safeStorage 密文 BLOB、Agent 定义 | `config.json` / `keyring.json` / `agents.json` |
| `ai_sessions` / `ai_session_entries` | session_id, title, entry 树（parent_entry_id, type, role, content, ts） | `pi-sessions/*.jsonl` + `sessions-index.json` |
| `learning_stats` | date, payload_json | `learning_stats/*.json` |

**索引**：`nodes(room_id)`, `nodes(parent_id)`, `nodes(asset_scope UNIQUE)`, `edges(room_id, source_node_id, target_node_id)`, `documents(node_id, parent_doc_id)`, `attachment_refs(asset_scope, ref)`, `trash_items(category, created_at)`, `ai_session_entries(session_id, parent_entry_id)`；FTS5 用外部内容表 + 触发器或写入时维护。

**字段白名单契约必须移植**：`normalizeGraphMeta` / `types.ts` / `normalizeGraphMeta.ts` / `graphMapper` / `graphBuilder` / `core/storage/file.ts` 的六处白名单（groupId、templateId、primaryDocumentId、container 等）历史上「缺一即刷新丢」。DB 化后写入仓储层也要同一份白名单，建议抽到 `electron/db/nodeColumns.js` 并与渲染层白名单做静态门禁双向校验（照 `verify:contracts` 的做法）。

## 4. 逐模块改造清单

### A. 主进程数据层（最大头）

- 新增 `electron/db/`：`connection.js`、`schema.js`（含 `user_version` 迁移）、`repositories/{workspace,graph,documents,attachments,config,ai,trash,search}.js`，IO 全部注入以便门禁内存库真跑。
- **`electron/file-service.js`（3025 行）**：约 70 个导出方法从「拼路径 + readJsonFile/writeJsonFile + readdir + moveToTrash」改为仓储调用。可保留文件名作为**适配层外壳**，内部逐步替换，避免 `main.js` 一次性改 69 行。
- **`electron/main.js` 的 69 个 `fs:*` handler**：形状不变；`requireActiveWorkDir` 从「校验 `_config.json` + `kbs/`」改成「校验 db 文件 + 已装配连接」，并保留 `isPathWithinDir` 一类安全校验（针对 `openAttachment` / 文件对话框 / `local-file://` URL）。
- `path-guard.js` / `workspace-service.js`：`isValidWorkDir` → 检查 `topomind.db` 可打开 + schema 版本匹配；`createWorkDir` → `CREATE DATABASE` + 初始化 schema，不再 `mkdir kbs`。
- 删除或冻结：`_fs_readJsonFile` / `_fs_writeJsonFile` / `_fs_safeSegment` / `_fs_uniqueFolderName` / `_fs_moveToTrash` / `_fs_relativeToKbs` 等目录语义工具；`_fs_requireSafeKbsTextFile` 一类路径越界校验要换成参数化查询 + URL 白名单，但**不能整段删掉**（`verify:critical` 有安全断言）。

### B. 图 / 布局 / 落盘时序

- `graph-meta-service.js` 的 v1/v2 分片、16 桶 hash、`graphMetaComparisonKey` 全部退役；`readGraphMeta` → 组装 SQL 结果成同一份 `GraphMeta` 形状，`writeGraphMeta` → 单事务 Upsert 房间设置 + 节点/边/组的差异。
- `room-summary-service.js` 的「tmSummary 惰性回填 / 16 分片探测」删除，改一条聚合查询（`childCount`、`hasDetail` 用 `EXISTS` 子查询）。
- `backupRoomGraph`（`.topomind/canvas-origin-backups/` + 分片复制）改为 `VACUUM INTO` 或事务内快照表；原点硬边界 `clampCanvasOriginPosition` 迁移前的备份闸门语义保留。
- **落盘时序契约**：`captureSaveSnapshot` 在 `saveLater` 调用瞬间从 `store.nodesMap` 构建 meta（历史踩过「先 await 再 setNodes」导致拖入不落盘）；换成事务后仍要保证「先改内存 → 再提交事务」顺序，`SaveCoordinator`（300ms debounce）、`close-guard`（`flush-all-tabs` / `flush-dirty-tabs`）与文档会话 flush 的 dirty 状态要改为以「事务未提交」判定。
- 原子性收益：现在「改节点 + 建文档 + 写附件引用」是多次独立文件写，DB 后可一个事务提交；相应地撤销栈（zundo，内存）与「落盘失败不回滚内存事务」（`commitAgentPatch`）的既定语义要重新对齐。

### C. 文档链路

- `_docs/tree.json` 的 `scanTopoDocumentFiles` / `reconcileTopoDocumentManifest` / 坏档自愈 → 数据库约束 + 迁移期一次性校验；`repairTopoDocuments` 退化成一致性检查接口。
- 7 种类型与扩展名白名单保留（`html` 原样字节 → `content_bytes BLOB`，`smart` → `content_json`）；`ensureStableBlockIds()` 仍需跑，避免块 id 漂移。
- `createTopoDocument` / `moveTopoDocument` / `moveTopoDocumentToCard` / `_fs_copyDocumentAttachmentsToCard` / `restoreTrashTopoDocument` 原先是「读改写多个 JSON + 复制文件 + 重分配 docId」的组合，改为事务 + `documents.id` 直接作全库主键（跨节点移动不再需要重映射 id，但 `originalParentId/originalDocumentId` 兼容字段仍要保留一轮）。
- 导入/导出：`readLocalMarkdownFiles`、`importLocalDocuments`、`exportTopoDocument` 保留弹框与字节级保真，出口从文件路径改成 DB 行；Markdown 导入仍走 `convertMarkdownWithMathToHtml` + `tryParseHTMLToBlocks`，不要重写解析器。
- `openTopoDocumentFolder` / `showAttachmentInFolder` / `openAttachment`：目录已不存在，需重定义为「导出到临时目录并打开」或明确返回 `UNSUPPORTED`（现在 COS 下本就 `UNSUPPORTED`）。

### D. 附件与可插拔存储层（决策点 1 决定范围）

**推荐口径（COS 降为字节仓）**：

- SQLite 存 `attachment_refs(asset_scope, ref, blob_key, size, sha256)`；字节仍由 COS 提供，SQLite 是**唯一元数据和引用真源**。
- **必须冻结 `assetScope`**：按 `storage-db-migration-guide.md` §2.1，导入时把旧 `cardPath` 原样写入 `nodes.asset_scope` 并永不更新；`resolveAssetScope('path-v1')`、`ROOT_ASSET_SCOPE='__ROOT__'`、`assetStorageKey()`、`cardAssetStorageKey()` 的 `_docs` 中间段、`normalizeStorageKey()` 校验、文档里 `_attach/<name>` 相对引用格式一律不动 —— 否则 3942 个对象集体失配。
- 可删除：`storage-facade.js` 的 legacy 路由/前缀/缓存、`storage-registry.js`、两个 adapter 中至少一个、`storage-cache.js`、`storage-credential-store.js`、`storage-connectivity.js`、`storage-config.js` 的驱动装配、`storage-runtime.js` 的热切换，`main.js` 的 `storage:config:get/save`、`storage:credentials:*`、`storage:test`，以及 `StorageSettingsSection.tsx`；`preload.js` 白名单同步收缩。**注意**：`storage-key.js` 的 key 计算要保留（或整体搬进 `electron/db/blobKey.js` 且逐字节一致）。
- 回收站：4 类 `.trash/` 物理 rename + `.trash.json` → `trash_items` 软删表；`attachment-service.js` 的 `attachmentDir` / `attachmentRefToPath` / `listTrashItems` / `deleteTrashItem` / `trashPathWithinDir` 依赖随之下线，别留半套 FS 语义（清单 §2.3 的重点警告）。
- `REQUIRED_STORAGE_DRIVER='cos'` / `enforceRequiredStorageDriver` / `keyPrefix` / `workspaceId` 若仍要走 COS，则保留最小配置；若不再需要驱动概念，则连 `storage` 段一起从 `app_config` 清掉。

**字面「唯一」口径（字节也入库）**追加工作：

- 迁移 3942 个对象 / 732.14 MB 到 `blobs`，必须幂等、断点续传、sha256 逐项校验（可直接复用 `scripts/migrate-attachments-to-cos.mjs` 的 manifest 套路，方向反过来，备份目录 `D:/Document/NoteBook-Attachments/backup` 作源）。
- `getAttachmentAbsoluteUrl` / `readAttachmentDataUrl` / `resolveCardAssetUrl` 从「签名 URL / local-file:// / fileCache 稳定地址」改成**自建协议或 IPC 流式读取**（如 `tm-blob://<blob_key>` + `protocol.handle`，或 `fs:readBlob` 返回 data URL），渲染层 `<img src>`、`local-file://` 相关 GUI 断言要重写。
- 代价：DB 体积 + WAL + FTS 索引、`VACUUM` 与备份耗时、单文件同步/多设备冲突、200MB 级音视频的 BLOB 读写阻塞主进程。既有交接清单明确反对这条路，需要用户显式推翻。

### E. AI / 会话 / 配置

- `ai-key-store.js`：safeStorage 密文（`keyring.json`）搬进 `ai_credentials` 表，**明文 Key 仍不进渲染层/日志/IPC**；`normalizeAiConfig` 白名单与 version 回退语义保留。
- `ai-agent-store.js` → `ai_agents` 表；`ALLOWED_TOOL_IDS` 与 `toolCatalog.ts` 的双向门禁（`verify:contracts`）继续有效。
- **`pi-session-store.js`（最高风险）**：pi 的 JSONL 是 append-only 树，含 `model_change`/`compaction`/`usage`/`toolResult` 条目，供 pi 还原上下文与分支。改 SQLite 要么给 `SessionManager` 写一层仓储适配（保留 pi 的分支语义），要么把「JSONL 导出/回放」做成派生视图。同时 `sessions.json` 一次性导入与 `.migrated` 标记、`sessions-index.json` 都要重新设计；无 Key 降级路径里「只补 user 消息」这条特例必须保留，否则追问丢失。
- `service.ts` 的 30s `cachedConfig` 缓存：DB 化后仍可用，但 `patchAppConfig` 写入必须触发失效（现在靠 `_config.json` 读改写的即时性），否则「设置保存后界面读旧值」。

### F. 查询层与派生索引

- `document-id-service.js` 的双链索引 + stat 签名自愈、`unified-document-tree-service.js` 的 `document-tree-index.json` 增量重建、`ai-index-service.js` 的 `documents.json` 倒排表 → 全部换成 SQL / FTS5；「索引丢了自动重建」变成「FTS 表可随时由正文重建」。
- `listUnifiedTreeLevel` / `searchUnifiedDocuments` / `resolveUnifiedDocumentPath` / `resolveDocumentById` / `listDocumentBacklinks` / `listDocumentRelations` / `listRoomNodeSummaries` / `listRoomNodeTargets` 的「每层最多 2 份 meta + 1 次 readdir」性能契约改成 SQL 查询计划契约（需要 `EXPLAIN QUERY PLAN` 类门禁防止 N+1 回归）。
- `.topomind/` 目录整体退役（除可选的日志/备份），`SKIP_DIRS` / `collectDocsDirs` 一类目录遍历工具下线。

### G. 渲染层契约与构建

- **兼容策略**：`src/core/storage/types.ts`、`service.ts`、`fs-backend.ts`、`preload.js` 的 69 个 channel 形状保持不变，避免 44 个业务文件返工；只把参数名注释里的「目录路径」改成「节点作用域/ID」（`cardPath`→`assetScope` 的语义，名字可不改）。
- `normalizeConfig.ts` / `normalizeGraphMeta.ts` / `convertFSBToGraph` / `convertGraphToFSB` 继续做「DB 行 ↔ 业务模型」的归一化边界，不做二次落盘。
- 构建：`vite.config.js` main 的 `rollupOptions.external` 已外置 Node builtins 与 `@earendil-works/*`；若选 `node:sqlite` 无需新增 external，若选 native 模块必须加 external + `asarUnpack` + `@electron/rebuild` 步骤（`scripts/build-win.mjs` / `build.mjs` / electron-builder `files` 配置）。
- 关闭流程：退出前 `checkpoint` + `close`，`app:close-guard` 的 flush 结果要包含「DB 事务已提交」，避免 WAL 未落盘即退出。

## 5. 迁移与回滚方案

1. **导入器**（新脚本，纯 Node + `node:sqlite`，可 `--dry-run` / `--apply` / `--verify`）：遍历旧目录树 → 事务写库；分批、幂等、断点续传，manifest 记录 `src → 表行` 映射 + sha256。顺序：知识库 → 节点/房间 → 图（v1/v2 都能读）→ 文档（含导入型字节）→ 附件引用 → 配置/AI/会话 → 回收站。
2. **Golden 比对**（复刻 `storage-db-migration-guide.md` §6）：
   - 图：用 `graphMetaComparisonKey(meta)` 对「旧读法」与「新 SQL 组装」逐房间严格比对（边顺序无关）；
   - 附件：3942 个 COS key 集合与「`assetScope` + 文档相对引用」生成的集合逐字节一致；
   - 文档：docId 集合、正文 JSON / 字节 sha256、`tree.json` 元数据逐字段一致；
   - 配置 / AI 会话：字段级比对。
   任何不一致立刻停。
3. **双写/影子期**：先让新 DB 作只读镜像（业务仍读文件），再一组一组切 IPC 数据源，每切一组跑对应 GUI 验证（照清单 §5 的「一次切一个 IPC」）。
4. **回滚**：旧目录树只读保留至少一个观察期；`storage-db-migration-guide.md` §8 已给出 `_config.json.bak-before-cos`、COS 备份目录与 manifest 的精确还原路径。DB 侧提供 `VACUUM INTO <backup>` 与 `user_version` 降级脚本；禁止「整篇覆盖式重写迁移数据」。
5. **崩溃一致性**：现有 `temp + fsync + rename` 与「v1→v2 索引最后写」的经验要换成事务测试：随机 kill 点、WAL 恢复、`integrity_check`、迁移中途失败重跑幂等。

## 6. 门禁 / 脚本影响

`scripts/` 下 78 个 `verify*` 脚本，全量入口 `verify-all.mjs` 38 步。按关键字统计：

| 关键字 | 引用脚本数 |
| --- | --- |
| `.topomind` | 58 |
| `_config.json` | 47 |
| `_graph.json` | 43 |
| `tree.json` | 19 |
| `_attach` | 12 |
| `kbs/` | 5 |

- **静态契约类**（`verify:critical`、`verify:node:groups`、`verify:canvas:*`、`verify:contracts`、`verify:design`、`verify:plugins`）：多数读源码字符串或跑纯函数，改文件路径/白名单后要同步改断言；注意「同名字符串可能是负向断言，勿误删」。
- **内存 fs 真跑类**（`verify:room:summary`、`verify:graph-store`、`verify:html:import`、`verify:markdown:import`、`verify:ai:sessions`、`verify:document:session:flush`）：注入的 `fs` 要换成内存 SQLite 或 `:memory:` 库，服务层继续保持「IO 由 deps 注入」。
- **GUI 类**（`*:gui` 加载 `dist/`，端口 9236~9272 独立）：夹具造 `kbs/<NODE_ID>/_attach`、`_graph.json` 的方式要改成造 DB 行；先 build 且先备份 `dist` 到 `/tmp/tm-dist-backup-*` 的约定不变。
- **存储类**：`verify:storage`(25 组)、`verify:storage:credentials`(10/10)、`verify:storage:config:persistence`、`verify:storage:*:gui`、`verify:production-cos`、`check-cos-connectivity`、`migrate-attachments-to-cos` 随决策点 1 决定「删除 / 改造成 blob_key 契约门禁」。
- **新增门禁建议**：`verify:db:schema`（表/索引/外键/字段白名单）、`verify:db:transaction`（原子性、快照时序）、`verify:db:migration`（golden 往返、幂等、崩溃恢复）、`verify:db:contracts`（禁止业务层出现 `nodeFs.write*`/新增 JSON 真源）、`verify:db:query`（EXPLAIN 防 N+1）、`verify:db:gui`（退出/切库/离线）。
- 存量已知失败（与新改动无关）：`verify:cardspec:gui` 远景 <60% LOD、`verify:image:container:gui` 图片解码/尺寸自适应；不要当成回归。

## 7. 风险清单（按严重度）

1. **附件 key 失配**：重算 `assetScope` 或切 `id-v2` 会让 3942 个对象 / 732.14 MB 全部失配。冻结字符串 + 禁用 `keyNamespace=id-v2`（清单 §4 属于独立立项，别顺手做）。
2. **「唯一」口径与既有设计冲突**：交接清单要求「附件不进库、存储层零改动」；若按字面把字节入库，会引入 732 MB BLOB、自建 blob 协议、`<img>` 渲染链路重写与同步/备份成本，且推翻已投入的 COS 方案。
3. **落盘语义切换**：全量 meta 覆写 → 增量事务；`captureSaveSnapshot` / `SaveCoordinator` / `close-guard` / 文档会话 flush 的时序契约是历史高频 bug 源，事务化后必须重新验证「先改内存再提交」以及失败不回滚内存语义。
4. **pi JSONL 分支语义**：append-only 树与 compaction/model_change/toolResult 用关系表重建极易丢上下文，建议最后切、且保留 JSONL 导出能力。
5. **单写者与同步**：SQLite 单写者，多窗口/多设备/云盘同步下 WAL 文件不同步会损坏；工作区切换必须 close + checkpoint；`synchronous=NORMAL` 下崩溃可能丢最后一组事务（可接受但要写进契约）。
6. **门禁夹具返工面**：58 + 47 + 43 个脚本引用旧文件形态，GUI 夹具尤其成本大；须先用兼容适配层争取「一次切一组」的节奏。
7. **主进程阻塞**：`DatabaseSync` 同步 API 与当前同步 fs 同源，但 FTS 重建、732 MB BLOB 读写、全库导入会明显阻塞；大操作应分批或放 utilityProcess。
8. **安全边界**：`path-guard` 的越界/控制字符校验、`normalizeStorageKey`、`card-asset-path.js` 的 `assets/` 白名单、safeStorage 密文不进日志/IPC —— DB 化后参数化查询能防注入，但 `local-file://` / `tm-blob://` / 文件对话框这些出口仍需同等校验。
9. **性能收益的反面**：分片与派生索引当初都是为了省 IO（如 `readRoomNodeSummaries` 从 1.5 万次 IO 降到 1 次索引读）；SQL 若写成 N+1 会把这些优化全部退回去，必须有查询计划门禁。

## 8. 建议施工顺序

| 阶段 | 内容 | 可验收产物 |
| --- | --- | --- |
| P0 决策 + POC | 拍板 4 个决策点；`node:sqlite` 打包实机验证；schema 草案；golden 比对脚本雏形 | POC 报告 + schema v0 |
| P1 影子库 | 导入器 + 双写/只读镜像，业务不改；`db/` 骨架 | `--verify` 全量 golden 一致 |
| P2 图/布局 + 配置 | 切 69 handler 中最核心的 `readGraphMeta`/`writeGraphMeta`/`readRoomNodeSummaries`/`*AppConfig`，保持 channel 形状 | `verify:critical` / `verify:canvas:*` / `verify:layout:settlement:gui` |
| P3 文档 + 附件/回收站 | 文档表、blob_key、软删表；按决策点 1 决定 COS 去留 | `verify:html:import` / `verify:markdown:import(:gui)` / `verify:batch:delete*` |
| P4 查询 + AI/会话 | FTS5 替换三份派生索引；AI 配置/Agent/会话 | `verify:contracts` / `verify:ai:sessions` / `verify:ai:gui` |
| P5 下线文件真源 | 删除 `storage/` 可插拔层与目录语义工具、重写门禁夹具、全量 `npm run verify` + build + 针对性 GUI + 回滚演练 | `ALL_VERIFY_PASSED` + 发布包实机 |

## 9. 需要用户拍板的 4 个决策点

1. **附件二进制是否也进 SQLite？** 推荐：不进，SQLite 是唯一结构化真源，COS 降为 `blob_key` 指向的字节仓（保留 3942 个对象零搬迁，符合既有交接清单）。若字面「唯一」要求连字节入库，追加 §4-D 的 732 MB 迁移与渲染链路重写。
2. **pi 会话 JSONL 是否必须下线？** 推荐：结构化真源进 SQLite，但保留 JSONL 作为导出/回放格式；若「唯一」要求连它也不存在，需自研 `SessionManager` 适配，单独评估。
3. **工作区形态与多设备同步**：仍是「一个目录 + 一个 db 文件」吗？是否靠云盘同步该文件？决定 WAL vs DELETE 日志模式、checkpoint 策略与备份格式。
4. **渲染层接口是否允许变更？** 推荐：69 个 `fs:*` channel 与 `StorageBackend` 形状保持不变（最小爆炸半径）；若要求彻底去掉 `fs:` 命名与 `cardPath` 目录语义，则 44 个文件 + 78 个门禁夹具都要返工，工期与风险显著上升。
