# 附件存储 · 笔记数据库化改造交接清单

> 版本 v1.0 · 2026-12-07 · 状态：**阶段一（作用域解析层）已落地并验证；本文是阶段二的施工前清单，现在不需要动代码**
> 适用：把笔记的图结构 / 文档正文从「文件系统目录树」迁到数据库时，所有涉及附件与容器媒体存储的改动。
> 目标：**COS 对象零搬迁、文档引用零转换、存储层零改动**。本文列出必须改的点、绝对不能碰的红线、验收口径和已知坑。

## 0. 一句话结论

数据库化改的是「节点怎么寻址、文档怎么持久化」，**不是附件存哪里**。附件二进制继续留在腾讯云 COS。
阶段一已经把 key 的拼装收口到 `resolveAssetScope` / `assetStorageKey`，所以阶段二只需要做一件事：
**把当前 `cardPath` 字符串当作不可变标识冻结进数据库的 `assetScope` 字段**，其余按本清单逐项切数据源。

## 1. 当前状态快照（改动前的基线，用于验收比对）

| 项 | 值 |
| --- | --- |
| 驱动 / 强制策略 | `cos`，`REQUIRED_STORAGE_DRIVER='cos'`，`legacy.enabled=false` |
| Bucket / Region | `topomind-1253409625` / `ap-beijing`，私有读 |
| 公共前缀 | `keyPrefix='topomind'`（由 facade 统一加） |
| 键空间 | `keyNamespace='path-v1'`；`workspaceId` 已留字段但**不参与 key 计算** |
| 已上云对象 | **3942 个 / 732.14 MB**，迁移 0 失败，`--verify` 3942/3942 |
| ObjectKey 形状 | `topomind/<知识库名>/card-…/card-…/_attach/<name>` 或 `…/_docs/assets/<name>` |
| 文档里的引用 | 仅相对引用 `_attach/<name>` / `assets/<name>`，**不含 bucket / region / URL / 绝对路径** |
| `cardPath` 语义 | 相对 `kbs/` 的稳定 card-id 目录层级（**不是节点标题**），`__ROOT__` 是特例 |
| 本地原件 | 2026-12-07 已全部外移到 `D:/Document/NoteBook-Attachments/`（笔记目录内 0 个附件）；`backup/` 是校验过的正式备份，`_removed-from-notes/` 是移出的原件，两份各 3942 个 |
| 关键门禁 | `verify:storage` 25 组、`verify:storage:production` 8/8、`verify:storage:credentials` 10/10、`cos-gui` 13/13、`settings-gui` 25/25、`verify:contracts` 149 |

### 现在的 key 解析链

```
文档相对引用 _attach/foo.png
  → assetStorageKey(scope, relativePath)          ← 唯一拼装入口
      → resolveAssetScope(scope, 'path-v1')      ← 唯一耦合点
  → facade.withPrefix() 加 keyPrefix
  → cos-adapter.objectKeyOf() → COS ObjectKey
```

`storageKeyFromAttachmentRef(cardPath, ref)` 与 `cardAssetStorageKey(cardPath, relPath)` 都只是 `assetStorageKey` 的薄封装。
namespace 由 `storage-runtime.js#getStorageFacade` 从配置装配时注入，业务调用点不传参。

## 2. 必须改的地方（阶段二施工清单）

### 2.1 数据库 schema：新增 `assetScope`（第一件事，先做）

- [ ] 节点表加一列 `assetScope TEXT NOT NULL`。**不要叫 `assetPath` / `nodePath`**，避免后来者按目录语义去改它。
- [ ] 导入时把该节点**当前的 `cardPath` 字符串原样写入**（含知识库名首段、含 `/` 层级、`__ROOT__` 照写），之后**永不更新**。
- [ ] 节点移动、改名、改层级、知识库改名、跨库导出导入，都**不得**重算 `assetScope`。
- [ ] 为 `assetScope` 建唯一索引；同一 `assetScope` 下 `attachmentRef` 唯一性由业务保证。
- [ ] 在 schema 注释里写明：该字段是「不可变的附件命名空间标识」，值恰好长得像旧目录路径。

> **这是整个方案成立的前提。** 一旦按新 DB 结构重新生成路径，3942 个对象会瞬间全部失配。

### 2.2 `cardPath` 参数的数据源切换

参数**形状与名字都可以保留**，只换取值来源：从「解析本地目录」换成「查 `nodes.assetScope`」。

- [ ] `electron/main.js` — 15 个附件/资源 IPC handler 全部带 `cardPath`：
  `fs:resolveCardAssetUrl`、`fs:importCardAsset`、`fs:importImageAsset`、
  `fs:listAttachments`、`fs:importAttachment`、`fs:deleteAttachment`、
  `fs:listTrashAttachments`、`fs:restoreTrashAttachment`、`fs:clearTrashAttachments`、
  `fs:getAttachmentAbsoluteUrl`、`fs:showAttachmentInFolder`、`fs:openAttachment`、
  `fs:writeAttachmentBase64`、`fs:downloadAttachment`、`fs:readAttachmentDataUrl`。
  另加 `fs:moveTopoDocumentToCard`（跨节点移动）。
  其中 `fs:getAttachmentAbsoluteUrl` 直接调 `storageKeyFromAttachmentRef(cardPath, ref)`，
  **保持调用形式不变**，只保证传入的是 `assetScope`。
- [ ] `electron/file-service.js` — `_fs_cardAssetStorageKey`、`_fs_importCardAsset` / `_fs_importImageAsset`、
  `_fs_attachmentDir`、`_fs_attachmentRefToPath`、`_fs_resolveKbsPath` 相关调用点。
- [ ] `src/core/fs-backend.ts` + `src/core/storage/file.ts` — 附件类接口签名（约 15 个方法）
  及 `service.ts` 的转发层；参数名可保留 `cardPath`，但注释必须改成「节点作用域标识」。
- [ ] 渲染层任何自己拼 `_attach/...` 路径或按目录反推 `cardPath` 的地方，改为取节点上的 `assetScope`。

### 2.3 本地文件系统残留（最容易改出问题的地方，重点看）

现在这些代码**仍然完全按本地目录语义工作**，DB 化后必然失效，必须单独决策：

| 位置 | 现状 | 阶段二处理 |
| --- | --- | --- |
| `attachment-service.js#listTrashAttachments` | `attachmentDir(rootDir, cardPath)` + `.trash/attachments` + `originalPath` 过滤 | 迁到 DB 软删表 |
| `attachment-service.js#restoreTrashAttachment` | 从 `.trash/attachments/<name>` 读文件与 `.trash.json`，用 `originalPath` 反推 cardPath | 改为按软删记录里的 `assetScope` + `attachmentRef` 走 `uploadUnique` |
| `attachment-service.js#clearTrashAttachments` | 本地 `deleteTrashItem` 逐个删 | 软删表批量标记 + COS 延迟清理 |
| `attachment-service.js#deleteAttachment` | 先试 `callExtension('trash','moveToTrash')`，`UNSUPPORTED` 时退化为 `storage.remove` | COS 下已是真删；建议统一走软删表，**不要**再依赖本地 trash 扩展 |
| `attachment-service.js#openAttachment` / `showAttachmentInFolder` | 非 local 驱动直接抛 `UNSUPPORTED` | 已知限制，DB 化时仍保持 `UNSUPPORTED`，或改为「下载到临时目录再打开」的新能力 |
| `createAttachmentService` 的 deps | `attachmentDir` / `attachmentRefToPath` / `listTrashItems` / `deleteTrashItem` / `trashPathWithinDir` | 随回收站重构一起删或替换，别留下半套 FS 语义 |

- [ ] 明确决策：回收站要么整体 DB 化（推荐），要么在 UI 上标注为不可用；**不要保留「看起来能用但实际读本地目录」的半实现**。

### 2.4 跨节点移动文档

- [ ] `_fs_copyDocumentAttachmentsToCard` / `_fs_moveTopoDocumentToCard`（`file-service.js`）与
  `attachment-service.js#copyAttachmentToCard`：source/target 参数由目录路径改为 `assetScope`。
- [ ] 语义仍是**复制**（COS 无原子 rename），`deleteAttachment` 的孤儿清理只在源子树删除成功后执行。
- [ ] 注意：由于 `assetScope` 冻结，节点移动后新节点应拿到**自己的** `assetScope`，附件复制到新 key；旧 scope 的对象不要因「节点搬走了」而被误删。

### 2.5 脚本与测试夹具（必须跟着换数据源）

- [ ] `scripts/migrate-attachments-to-cos.mjs#collect()` — 现在遍历 `kbs/**/_attach`、`kbs/**/_docs/assets`、
  `<workDir>/_attach` 反推 `cardPath`。DB 化后改成从 DB 读 `assetScope` + 文档引用清单，
  **仍然调 `assetStorageKey(scope, rel)` 生成 key**。
- [ ] `scripts/verify-production-cos.mjs#pickAttachment()` — 同样遍历本地目录反推 `cardPath` / `ref`，
  改成 DB 查询；保留「反推路径 == 统一解析层输出」这条断言。
- [ ] `scripts/verify-storage-cos-gui.mjs` / `verify-storage-settings-gui.mjs` / 其它按
  `kbs/<NODE_ID>/_attach` 造夹具的 GUI 脚本 — 按新实现的建库方式调整夹具。
- [ ] `scripts/verify-storage-pluggable.mjs` 里的 `计算机/深度学习` 等样例作用域保持不变（纯契约测试，不依赖真实目录）。

### 2.6 配置（默认什么都不用改）

- [ ] `_config.json` 的 `storage.common.keyNamespace` 保持 `path-v1` —— 这就保证了 key 不变。
- [ ] `workspaceId` 可开始填写稳定值，但**只有当它参与 `keyPrefix` 时才会改变 key**，见 §4。
- [ ] 设置页 / 凭证库 / `storage-runtime` 装配流程不用动；`getStorageFacade` 会自动注入 namespace。

## 3. 绝对不要改的红线

改动前先读一遍，任何一条被破坏都会导致 3942 个对象失配：

1. **不要重算 `assetScope`**（见 §2.1）。节点改名 / 移动 / 层级调整都不许触发。
2. **不要改 `resolveAssetScope` 的 `path-v1` 分支输出**，也不要改 `ROOT_ASSET_SCOPE='__ROOT__'`。
3. **不要改 `assetStorageKey(scope, relativePath)` 的拼接规则**，也不要绕过它自己拼 `/`。
4. **不要改文档里持久化的相对引用格式** `_attach/<name>` / `assets/<name>`；DB 存正文时原样搬。
5. **不要改 `normalizeStorageKey` 的校验**（POSIX 分隔、拒 `? #` 与控制字符、拒绝对路径与越界段）。
   DB 若允许新字符，先在这里过滤，别让非法 key 落到 COS。
6. **不要改 `cardAssetStorageKey` 的 `_docs` 中间段**，也不要改 `attachmentRefFromStorageKey`
   按 `lastIndexOf('_attach')` 反解的行为。
7. **`keyPrefix` 只由 facade 加**；业务与脚本永远只产业务 key。`facade.list()` 返回的是已去前缀的业务 key。
8. **不要动存储层**：`storage-facade.js`、`adapters/*`、`storage-registry.js`、
   `storage-credential-store.js`、`storage-cache.js`、`storage-config.js` 的驱动装配、
   `preload.js` 白名单、设置页 `StorageSettingsSection.tsx` —— 全部零改动。
9. **不要搬、删、重命名 3942 个已有 COS 对象**，也不要整篇覆盖式重写迁移数据。
10. **不要把附件二进制塞进数据库**（BLOB 会拖垮同步、备份与查询）。

## 4. 可选：切到干净的 `id-v2` 键空间（不属于阶段二，别顺手做）

只有当确实想去掉历史路径形态时才做，且必须独立立项：

- [ ] `ASSET_SCOPE_NAMESPACES` 加 `id-v2`；在 `resolveAssetScope` 加对应分派分支。
- [ ] 配置 `keyNamespace='id-v2'`，让 `workspaceId` 参与 `keyPrefix`。
- [ ] 实现**双读单写**：新写走 v2；读时先 v2、不存在再 probe v1（可复用 `legacy.probe` / `describeKey` 思路，
  但作用在同驱动内的键空间，不是跨驱动）。
- [ ] 搬迁脚本基于 `facade.list()` + Copy/Delete，沿用 `migrate-attachments-to-cos.mjs` 的
  断点续传、sha256 校验、`--verify` 全量比对；分批跑完再关 probe、删旧对象。
- [ ] 注意：`storage-cache` 的 identity 是 `driver + keyPrefix + 私有参数` 的短哈希
  （**不含 keyNamespace**）。让 `workspaceId` 参与 `keyPrefix` 会换缓存目录；
  即便只改 `keyNamespace`，新 key 也全部不命中旧缓存。两种情况都是**全量重新回源**，
  首次加载会有 732 MB 量级的回源峰值，请安排在低峰期。

## 5. 建议施工顺序

1. DB schema 加 `assetScope`，双写期先回填，**此时不动任何存储代码**。
2. 导入时按旧 `cardPath` 逐节点写入并冻结；导出一份 `assetScope → 旧 cardPath` 清单核对。
3. 用 §6 的 golden 口径验证「旧 key 集合 == 新 scope 生成的 key 集合」，**不一致立刻停**。
4. 一次切一个 IPC 的数据源，每切一组跑对应 GUI 验证，别批量替换。
5. 单独处理 §2.3 的回收站 / 本地 FS 残留。
6. 改脚本与夹具（§2.5），跑全套门禁。
7. 观察期结束后再考虑 §4（可永远不做）。

## 6. 验收清单

- [ ] **key golden 比对**：以当前 3942 个 key 为基准，新实现生成的集合逐字节一致、数量一致。
  可直接复用阶段一用过的做法：旧算法与新算法各跑一遍 `collect()`，按 `abs => key` 排序后全量比对。
- [ ] `node scripts/migrate-attachments-to-cos.mjs --work-dir <工作区> --dry-run` → 3942 个 / 732.14 MB，样例 key 不变。
- [ ] `migrate --verify`（需凭证）→ 3942/3942 一致。
- [ ] `npm run verify:storage` → 25 组全过。
- [ ] `npm run verify:storage:production -- --work-dir <工作区>` → 8/8，
  含真实附件回源 sha256 一致、`<img>` 真加载、缓存落盘。
- [ ] `verify:storage:credentials` 10/10、`verify:storage:cos:gui` 13/13、
  `verify:storage:settings:gui` 25/25、`verify:design`、`verify:contracts` 149、`verify:critical`、
  typecheck、改动文件 eslint、`build`、`gen:coverage`。
- [ ] 边界用例：空 scope / `__ROOT__` / 中文知识库名 / 深层嵌套 / 文件名含空格与 Unicode。
- [ ] 行为用例：节点改名、移动、改层级后，附件仍可读且 `assetScope` 未变。
- [ ] 多设备：同一 `assetScope` 在不同设备解析到同一 COS 对象；离线时本地回源缓存命中。
- [ ] 删除/恢复用例：云端删除是真删，回收站按 §2.3 的决策表现一致。

## 7. 已知坑速查

| 坑 | 后果 / 处理 |
| --- | --- |
| 按新 DB 结构重新生成 `assetScope` | 全部附件失配，**最严重**；必须冻结旧字符串 |
| `cardPath` 这个名字诱导按目录语义使用 | 在类型/注释里改名或明确标注为「不可变作用域标识」 |
| 知识库名（中文）是 key 首段 | 改名曾会改 key；冻结后不再影响，但别在导入时做 Unicode 归一化 |
| COS 没有原子 rename | 搬迁只能 Copy + Delete，必须幂等、可断点续传、带校验 |
| `normalizeStorageKey` 拒 `? #` / 控制字符 / 绝对路径 | DB 里若放开字符，先过滤再落 key |
| 相对引用是「作用域内相对」 | 同一个 `_attach/a.png` 在不同 scope 下是不同对象，scope 必须稳定 |
| `__ROOT__` 特例 | 根级附件在 `<workDir>/_attach`，key 为 `__ROOT__/_attach/<name>` |
| 回收站链路仍是本地 FS 语义 | 别误以为已经云端化；见 §2.3 |
| `listAttachments` 的 prefix = `<scope>/_attach` | scope 一变，列举结果就变，`list()` 按字典序分页 |
| 缓存 identity 随 keyPrefix / namespace 变 | 全量回源峰值，见 §4 |
| 迁移脚本与运行时曾有两套地址规则 | 阶段一已收敛到 `assetStorageKey`；**新增脚本必须复用它** |

## 8. 回滚路径

- 本地附件原件**已不在笔记目录内**：2026-12-07 全量外移到 `D:/Document/NoteBook-Attachments/`，其中 `backup/` 是逐文件 sha256 校验过的正式备份（按 COS key 的相对路径组织），`_removed-from-notes/` 是从笔记目录移出的同一批原件（未删除，确认无误后可自行清理）。`manifest.json` 记录每个文件的原路径 `src`、备份路径 `dest`、`key`、`size`、`sha256`，据此可精确还原。`_config.json.bak-before-cos` 是切云前的配置备份。
- 迁移脚本 `migrate-attachments-to-cos.mjs` 与自检脚本 `verify-production-cos.mjs` 现在**必须带 `--backup-dir D:/Document/NoteBook-Attachments/backup`** 才能找到原件；不带时 `--verify` 会直接拒绝，避免空集合误报「全部一致」。
- 需要退回本地驱动时：把 `REQUIRED_STORAGE_DRIVER` 置 `null`、恢复 `legacy.enabled`、
  `storage.driver='local'`，适配器代码完整保留（见 `storage-config.js` 注释）。
- 阶段二若中途失败，只要 `assetScope` 没被重算，随时可以退回旧目录实现，COS 数据无需回滚。

## 9. 决策记录

- **为什么冻结路径而不是换成稳定 ID**：换 ID 需要搬迁 3942 个对象、引入双读单写与引用映射，
  而 DB 化本身已经是一次大改造；冻结让「存储」这部分的额外成本降到 0。
- **为什么不做内容寻址（sha256）**：会引入一份必须多设备同步的元数据表，与当前
  「纯文件同步 + 业务代码尽量不改」的取舍冲突。
- **为什么附件不进数据库**：二进制体积、同步与备份成本，且对象存储已完成投入。
- **阶段一做了什么**：抽出 `resolveAssetScope` / `assetStorageKey` 单一真源、配置固化
  `keyNamespace` / `workspaceId`、脚本收敛到共享入口；经验证 3942 个 key 逐字节一致。
