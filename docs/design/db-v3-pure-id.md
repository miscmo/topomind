# SQLite 单一真源 v3：纯 ID 模型设计（path → id）

> 状态：设计定稿，待实施（不改代码，仅设计 + 只读预检）
> 前置阅读：`docs/design/sqlite-single-source-migration-plan.md`（v1 → v2 迁移，已落地）、`docs/design/storage-db-migration-guide.md`（存储层红线）
> 配套工具：`scripts/preflight-db-v3.mjs`（只读预检，迁移前必跑；本文 §7 是实测结果）
> 当前 schema：`SCHEMA_VERSION = 2`（`electron/db/schema.js`），目标 `SCHEMA_VERSION = 3`

---

## 1. 目标与红线

### 1.1 目标

把 v2 里仍然「长得像目录路径」的字符串键全部换成稳定 ID：

| 旧模型（v2） | 新模型（v3） |
| --- | --- |
| `kbs.id` 就是知识库名字（显示名即主键） | `kbs.id = 'kb_' + uuid`，`name` 仅显示 |
| `rooms.room_key` = 派生路径（根 = KB 名，子房间 = `room + '/' + node_id`） | `rooms.id = 'room_' + uuid`，层级靠 `parent_node_id → nodes.id` |
| `nodes.scope` = **创建时冻结的路径**，同时是主键 + 附件命名空间 | `nodes.id = node_id`（沿用现有 `card-…` 值）为主键，`room_id → rooms.id` |
| `nodes.room_id` / `edges.room_id` / `documents.scope` / `attachment_refs.scope` / `doc_fts.scope` 全是路径串 | 全部改 `room_id` / `node_id` 外键（真 FK 约束） |
| 附件 COS key 由 `scope + '/' + ref` 拼出来 | `attachment_refs.blob_key` 直接作为真源；新增 `card_assets` 表 |
| 移动节点要连带迁移子房间路径前缀（`subroom-move.js`） | 移动节点只改 `nodes.room_id`、`nodes.kb_id` 两列 |
| 子树软删/恢复靠 `LIKE 'prefix/%'` 前缀区间扫描 | 递归 CTE 沿 `rooms.parent_node_id` 下行 |

一句话：**节点只认 `node_id`，房间只认 `rooms.id`，文档只认 `documents.id`；路径概念从数据层和 IPC 契约里彻底消失，只剩 UI 的面包屑（运行时递归拼出来，不落库、不做键、不进参数）。**

### 1.2 红线（不可违反）

1. **COS 零物理搬迁**：现有 3,838 条 `attachment_refs` 的 `blob_key`、所有卡片 `assets` / `_docs` 对象**原样保留**，迁移只搬数据库字段，不 copy / rename / delete 任何 COS 对象。旧 key 是 path-v1 形态的字符串，迁移后只当「不透明字符串」用，**任何代码不得再从 key 反推归属**（`attachmentRefFromStorageKey` 删除或只留在一次性迁移脚本里）。
2. **不动存储层边界**（`storage-db-migration-guide.md` §3）：附件二进制不入库；`blob_key` 指向 COS。
3. **文档正文引用不动**：正文内的 `_attach/<name>`、`assets/<name>` 是相对名字引用，解析规则改为「当前 document 的 `node_id` + 名字」，不需要改一行正文。
4. **一步一备份**：迁移前 `VACUUM INTO backups/<时间>-v2-topomind.db`（`schema.js#backupBeforeMigration` 已有机制），失败自动回滚并保留旧库。
5. **一条迁移事务**：DDL + 数据搬迁在 `BEGIN IMMEDIATE` 内完成，`PRAGMA defer_foreign_keys = ON`，提交前 `PRAGMA foreign_key_check` 必须为空。
6. **不做「兼容双写」**：v3 只保留 `legacy_*` 审计列（只写不读，供核对与回滚），不保留任何「按路径查」的读写通道。

### 1.3 非目标

- 不引入多用户 / 同步；`meta.workspace_id` 保持现状。
- 不重做文档模型（`documents` 仍以 `node_id` 归属，节点可挂多篇文档，`primary_document_id` / `linked_documents_json` 保留）。
- 不迁移 AI 运行时事件表（`ai_runs` / `ai_run_events` / `ai_approvals` / `ai_policy_grants` 本来就无路径，原样保留；仅 `ai_patch_proposals.room_path` 与 `patch_json` 内的路径字段按 §5.11 改写）。
- 不清理历史 COS 旧前缀（作为 v4 之后的可选运维项，不在本次范围）。

---

## 2. 现状（v2）关系梳理

### 2.1 一张表看懂「路径串穿了几处」

同一根斜杠拼接字符串同时扮演 6 种角色，这是所有耦合的根源：

```
kbs.id = "人工智能AIGC" ──┐
                          ├─► rooms.room_key = "人工智能AIGC/card-12d3…/card-8225…"
nodes.room_id = "…/card-12d3…" ─┘        （根房间 = KB 名；子房间 = 所在房间 + '/' + node_id）
        │
        ├─► nodes.scope = "人工智能AIGC/card-…/card-8225…"   ← 冻结，节点移动后不变（主键 + 附件命名空间）
        ├─► edges.room_id = "…/card-12d3…"                  ← 边归属房间
        ├─► documents.scope / attachment_refs.scope / doc_fts.scope = 节点所属 scope
        ├─► 回收站 payload.scope / payload.parentRoom / payload.nestEdges[].room / meta.kbsPath / meta.cardPath
        ├─► meta.last_backup_room / meta.unified_tree_index（整棵虚拟文件树缓存）
        └─► COS：blob_key = scope + '/' + ref（path-v1）；card asset key = scope + '/_docs/' + rel
```

### 2.2 实体关系（v2 实际）

```mermaid
erDiagram
  kbs ||--o{ rooms : "room_key 首段 = kbs.id"
  kbs ||--o{ nodes : "nodes.kb_id 冗余"
  rooms ||--o{ nodes : "nodes.room_id = rooms.room_key"
  rooms ||--o{ edges : "edges.room_id = rooms.room_key"
  nodes ||--o{ documents : "documents.scope = nodes.scope（隐式，无 FK）"
  nodes ||--o{ attachment_refs : "attachment_refs.scope = nodes.scope（隐式）"
  nodes ||--o{ edges : "source_id / target_id = nodes.node_id（无 UNIQUE）"
  nodes ||--o{ nodes : "子房间：rooms.room_key 末段 = node_id（靠字符串推导，无列）"
```

要点（均已在 `electron/db/*` 核对）：

- `nodes.node_id` 无 `UNIQUE`，仅靠应用层生成 `card-<uuid>` 唯一（`src/hooks/useGraph/graphBuilder.ts#generateId`）。
- `scope` 是**创建时冻结**的 assetScope（`schema.js` 顶部注释明确写了「为让已上云 COS 对象零搬迁，任何移动不得重算它」）。所以移动过节点的库天然存在 `scope ≠ room_id + '/' + node_id`（真实库 287 条 live）。
- 子房间没有独立实体列，只由「`rooms.room_key` 的末段 = 某个 `node_id`」隐含。节点一移动，原本派生的子房间键立刻变 stale——这正是上一轮「我的简历」子房间变空 bug 的根因，`electron/db/subroom-move.js` 是对这个缺陷打的补丁。
- 软删/恢复/清空回收站/统一文档树/AI 索引视图全部依赖前缀区间扫描（`LIKE 'prefix/%'` 或 `prefixUpper`，见 `unified-tree.js`、`ai-index-view.js`、`repository.js#deleteKbsDir/restoreTrashKB`）。
- `doc_links` 是唯一一张纯 ID 表（`src_doc_id / dst_doc_id`），迁移零改动。
- `unified-document-tree-service.js`（738 行）与 `pi-workspace-port.js`（594 行）把路径再投影一次成虚拟文件系统（`kb:x` / `joinCardPath`），属于「路径的二次放大器」。

### 2.3 路径耦合的代价（量化，供排期参考）

| 面 | 规模 | 现状 |
| --- | --- | --- |
| 主进程 DB 层 `electron/db/*` | 8 文件 3,088 行 | 约 70–80% 的 SQL 以路径串为键，需重写；`subroom-move.js` 整块删除 |
| IPC 契约 `src/shared/ipc/contract.ts` + `electron/ipc/db.js` | 136 个 `db:*` 通道，`db.js` 258 行 67 处路径参数 | 约一半通道带 `cardPath / roomPath / kbPath`；改完必须 `npm run gen:ipc` |
| 渲染层 | 约 90–110 文件、1,500–2,500 行 | `roomPath` 74 文件 409 处、`cardPath` 59 文件 601 处（`tabs.kbPath / currentRoomPath`、`graphUiStore.roomGrids[roomPath]`、`path-utils.ts` 等） |
| AI 工具 / Patch | `capabilityRegistry.ts` 663 行、`agentPatchTypes.ts` 等十余处 | 工具参数与 patch 都是 `roomPath / cardPath` |
| 门禁脚本 | 97 个脚本中约 21 个含 `roomPath`、18 个含 `cardPath` | 约 25–35 个需重写（2,000–3,000 行）+ 新增「反路径残留」门禁 |

真实库数据量不大、数据本身干净（`node_id` 0 重复 0 空，213 个子房间 owner 全部可解析），**代价几乎全在代码面，不在数据面**。

---

## 3. 目标模型（v3，方案 A：保留 `rooms` 实体表）

### 3.1 关系图

```mermaid
erDiagram
  kbs ||--o{ rooms : "rooms.kb_id FK"
  kbs ||--o{ nodes : "nodes.kb_id FK（冗余，便于按库查询）"
  rooms ||--o{ nodes : "nodes.room_id FK"
  rooms ||--o{ edges : "edges.room_id FK"
  nodes ||--o| rooms : "子房间 rooms.parent_node_id FK UNIQUE（根房间为 NULL）"
  nodes ||--o{ documents : "documents.node_id FK（可空：孤儿/未归属）"
  nodes ||--o{ attachment_refs : "attachment_refs.node_id FK"
  nodes ||--o{ card_assets : "card_assets.node_id FK"
  nodes ||--o{ edges : "edges.source_id / target_id FK"
  documents ||--o{ documents : "parent_id"
  documents ||--o{ doc_links : "doc_links"
  documents ||--|| doc_fts : "doc_fts.doc_id（FTS5 虚表）"
```

### 3.2 不变式

1. `nodes.id` 全局唯一（`UNIQUE` 由主键保证），`kind` 仍为卡片类型；`card-…` 形态保留，不再拼接任何路径。
2. 每个节点属于且仅属于一个房间：`nodes.room_id → rooms.id`（`NOT NULL`）。节点所在的房间与它的「子房间」是两个概念：
   - **所在房间**：`nodes.room_id`，节点画在这个房间的画布里；
   - **子房间**：`rooms.parent_node_id = 节点.id` 的那一行 room（0 或 1 行），点进节点时进入。
3. 每个知识库有且仅有一个根房间：`rooms.kb_id = kb.id AND parent_node_id IS NULL`；子房间的 `rooms.kb_id` 与其 owner 节点的 `nodes.kb_id` 一致（迁移时强制）。
4. 子房间行**按需创建**：进入节点子房间时 `SELECT id FROM rooms WHERE parent_node_id = ?`，无则 `INSERT … ON CONFLICT(parent_node_id) DO NOTHING` 再查一次；空房间行（有行无节点无设置）允许存在，但迁移时清理历史空占位。
5. 文档正文中的 `_attach/<name>` 由 `(documents.id, name)` 定位：查 `attachment_refs` 时用该文档的 `node_id` + `ref = '_attach/' + name`（`node_id` 为空的历史孤儿文档回退到 `legacy_scope` 映射，见 §7.3）；`assets/<name>` 走 `card_assets(node_id, rel)`。
6. `blob_key` 是**不透明唯一字符串**，永不解析。旧对象保持 `<legacyScope>/<ref>`、`<legacyScope>/_docs/<rel>` 形态；新写入用新规则 `v3/<uuid4>`（`card_assets` 用 `v3/card/<uuid4>`）。读写都只走表里的 `blob_key`。
7. 面包屑是**查询结果**，不落库：从当前 room 沿 `parent_node_id → nodes.name` 向上递归到根，再拼 `kbs.name`。
8. 移动节点 = 两个 `UPDATE`（`nodes.room_id`、`nodes.kb_id`）+ 子房间树自动跟随（因为子房间挂在 `parent_node_id` 上，与路径无关）。**不再需要 `subroom-move.js`。**

### 3.3 高频查询形态（替换旧前缀扫描）

```sql
-- 进入某节点的子房间（get-or-create）
INSERT INTO rooms (id, kb_id, parent_node_id, created_at, updated_at)
SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE parent_node_id = ?);
SELECT id FROM rooms WHERE parent_node_id = ?;

-- 面包屑（room → 所属节点名 → 上一级 room → … → kb）
WITH RECURSIVE chain(room_id, depth, node_name, next_room) AS (
  SELECT r.id, 0, n.name, n.room_id
    FROM rooms r LEFT JOIN nodes n ON n.id = r.parent_node_id
   WHERE r.id = ?
  UNION ALL
  SELECT r.id, c.depth + 1, n.name, n.room_id
    FROM chain c
    JOIN rooms r ON r.id = c.next_room
    LEFT JOIN nodes n ON n.id = r.parent_node_id
   WHERE c.next_room IS NOT NULL AND c.depth < 64
)
SELECT c.node_name, c.room_id FROM chain c ORDER BY c.depth;

-- 某房间（含全部后代子房间）的 live 节点数 / 收集节点 id
WITH RECURSIVE sub(room_id) AS (
  SELECT ? UNION ALL
  SELECT r.id FROM rooms r JOIN sub s ON r.parent_node_id IN (SELECT id FROM nodes WHERE room_id = s.room_id)
)
SELECT id FROM nodes WHERE deleted_at IS NULL AND room_id IN (SELECT room_id FROM sub);

-- 整库/整 KB 软删：先收集 room 集合，再 UPDATE nodes/edges/documents/attachment_refs … SET deleted_at = ?
```

---

## 4. v3 完整 DDL

```sql
-- 迁移执行前：PRAGMA foreign_keys = OFF（事务外）；事务内 PRAGMA defer_foreign_keys = ON
-- 备份：VACUUM INTO 'backups/<iso>-v2-topomind.db'
-- 所有新表以 _v3 后缀建，灌完数据 → DROP 旧表 → ALTER TABLE ... RENAME TO 原名

CREATE TABLE kbs_v3 (
  id          TEXT PRIMARY KEY,            -- 'kb_' || uuid
  name        TEXT NOT NULL,               -- 显示名，可重名、可改
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  deleted_at  INTEGER,
  legacy_id   TEXT                         -- v2 的 kbs.id（旧 KB 名），v4 删除
);
CREATE UNIQUE INDEX uq_kbs_v3_legacy ON kbs_v3(legacy_id) WHERE legacy_id IS NOT NULL;

CREATE TABLE rooms_v3 (
  id              TEXT PRIMARY KEY,        -- 'room_' || uuid
  kb_id           TEXT NOT NULL REFERENCES kbs_v3(id) ON DELETE RESTRICT,
  parent_node_id  TEXT REFERENCES nodes_v3(id) ON DELETE CASCADE,  -- NULL = 知识库根房间
  zoom            REAL,
  pan_x           REAL,
  pan_y           REAL,
  grid_json       TEXT,
  groups_json     TEXT,
  extra_json      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  UNIQUE (parent_node_id),                 -- 1 节点 ↔ 最多 1 个子房间（NULL 可重复）
  legacy_room_key TEXT                     -- v2 的 rooms.room_key，v4 删除
);
CREATE UNIQUE INDEX uq_rooms_v3_kb_root ON rooms_v3(kb_id) WHERE parent_node_id IS NULL; -- 每 KB 唯一根房间
CREATE INDEX idx_rooms_v3_kb ON rooms_v3(kb_id);
CREATE INDEX idx_rooms_v3_legacy_key ON rooms_v3(legacy_room_key);

CREATE TABLE nodes_v3 (
  id                    TEXT PRIMARY KEY,  -- 沿用 v2 nodes.node_id（'card-…'）
  room_id               TEXT NOT NULL REFERENCES rooms_v3(id) ON DELETE RESTRICT,
  kb_id                 TEXT NOT NULL REFERENCES kbs_v3(id) ON DELETE RESTRICT,
  name                  TEXT NOT NULL,
  kind                  TEXT,
  position_x            REAL,
  position_y            REAL,
  width                 REAL,
  height                REAL,
  width_mode            TEXT,
  height_mode           TEXT,
  style_json            TEXT,
  template_id           TEXT,
  emojis_json           TEXT,
  tree_order            REAL,
  primary_document_id   TEXT,
  group_id              TEXT,
  container_json        TEXT,
  linked_documents_json TEXT,              -- §5.6 改写：cardRef → refNodeId
  extra_json            TEXT,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  deleted_at            INTEGER,
  legacy_scope          TEXT               -- v2 的 nodes.scope（冻结路径），v4 删除
);
CREATE INDEX idx_nodes_v3_room ON nodes_v3(room_id);
CREATE INDEX idx_nodes_v3_tree ON nodes_v3(room_id, tree_order);
CREATE INDEX idx_nodes_v3_kb ON nodes_v3(kb_id);
CREATE INDEX idx_nodes_v3_legacy_scope ON nodes_v3(legacy_scope);

CREATE TABLE edges_v3 (
  id             TEXT PRIMARY KEY,
  room_id        TEXT NOT NULL REFERENCES rooms_v3(id) ON DELETE CASCADE,
  source_id      TEXT NOT NULL REFERENCES nodes_v3(id) ON DELETE CASCADE,
  target_id      TEXT NOT NULL REFERENCES nodes_v3(id) ON DELETE CASCADE,
  relation       TEXT,
  relation_label TEXT,
  weight         TEXT,
  styles_json    TEXT,
  created_at     INTEGER NOT NULL
);
CREATE INDEX idx_edges_v3_room ON edges_v3(room_id);
CREATE INDEX idx_edges_v3_source ON edges_v3(source_id);
CREATE INDEX idx_edges_v3_target ON edges_v3(target_id);

CREATE TABLE documents_v3 (
  id                   TEXT PRIMARY KEY,   -- 沿用 v2 documents.id（'doc_<32hex>'）
  node_id              TEXT REFERENCES nodes_v3(id) ON DELETE SET NULL,  -- NULL = 孤儿/未归属文档
  type                 TEXT NOT NULL,
  title                TEXT NOT NULL,
  parent_id            TEXT REFERENCES documents_v3(id) ON DELETE SET NULL,
  sort_order           REAL NOT NULL DEFAULT 0,
  icon                 TEXT,
  color                TEXT,
  font_size            REAL,
  font_weight          TEXT,
  font_style           TEXT,
  version              INTEGER NOT NULL DEFAULT 1,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  content_json         TEXT,
  content_bytes        BLOB,
  mime                 TEXT,
  source_name          TEXT,
  original_parent_id   TEXT,
  original_document_id TEXT,
  deleted_at           INTEGER,
  legacy_scope         TEXT                -- v2 documents.scope，v4 删除
);
CREATE INDEX idx_docs_v3_node ON documents_v3(node_id);
CREATE INDEX idx_docs_v3_parent ON documents_v3(node_id, parent_id);
CREATE INDEX idx_docs_v3_legacy_scope ON documents_v3(legacy_scope);
CREATE INDEX idx_docs_v3_orphan ON documents_v3(id) WHERE node_id IS NULL;   -- 未归属文档视图

CREATE TABLE attachment_refs_v3 (
  node_id     TEXT NOT NULL REFERENCES nodes_v3(id) ON DELETE CASCADE,
  ref         TEXT NOT NULL,               -- '_attach/<name>' 或绑定挂载名
  blob_key    TEXT NOT NULL,               -- 真实 COS key（旧 path-v1 原样保留 / 新 'v3/<uuid>'）
  size        INTEGER NOT NULL DEFAULT 0,
  mime        TEXT,
  sha256      TEXT,
  mtime       INTEGER NOT NULL DEFAULT 0,
  deleted_at  INTEGER,
  legacy_scope TEXT,                       -- v2 attachment_refs.scope，v4 删除
  PRIMARY KEY (node_id, ref)
);
CREATE INDEX idx_attach_v3_node ON attachment_refs_v3(node_id);
CREATE INDEX idx_attach_v3_blob ON attachment_refs_v3(blob_key);

-- 新增：容器/卡片资源（替代 cardAssetStorageKey(cardPath, rel) 的拼路径）
CREATE TABLE card_assets_v3 (
  node_id     TEXT NOT NULL REFERENCES nodes_v3(id) ON DELETE CASCADE,
  rel         TEXT NOT NULL,               -- 'assets/<name>' 等规范化相对路径（card-asset-path.js 规则）
  blob_key    TEXT NOT NULL,               -- 旧：'<legacyScope>/_docs/<rel>'；新：'v3/card/<uuid>'
  size        INTEGER NOT NULL DEFAULT 0,
  mime        TEXT,
  sha256      TEXT,
  mtime       INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  deleted_at  INTEGER,
  legacy_scope TEXT,                       -- 懒回填来源，v4 删除
  PRIMARY KEY (node_id, rel)
);
CREATE INDEX idx_card_assets_v3_node ON card_assets_v3(node_id);

CREATE TABLE trash_items_v3 (
  id            TEXT PRIMARY KEY,
  category      TEXT NOT NULL,             -- 'kbs'（整库/节点子树）、'document'、'attachment' …
  trash_name    TEXT NOT NULL UNIQUE,
  original_name TEXT,
  original_path TEXT,                      -- 仅展示用的历史串，不再被任何代码解析
  deleted_at    INTEGER NOT NULL,
  size          INTEGER NOT NULL DEFAULT 0,
  is_directory  INTEGER NOT NULL DEFAULT 0,
  meta_json     TEXT,                      -- §5.9 改写为 id 字段
  payload_json  TEXT,                      -- §5.9 改写为 id 字段
  restored_at   INTEGER,
  legacy_scope  TEXT
);

CREATE TABLE doc_links_v3 (
  src_doc_id TEXT NOT NULL REFERENCES documents_v3(id) ON DELETE CASCADE,
  dst_doc_id TEXT NOT NULL REFERENCES documents_v3(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL DEFAULT 'inline',
  PRIMARY KEY (src_doc_id, dst_doc_id, kind)
);
CREATE INDEX idx_doc_links_v3_dst ON doc_links_v3(dst_doc_id);

-- 降级中转：v2 中被判定为无法归属的文档/附件（真实库：4 篇 live 文档 + 14 条附件引用）
CREATE TABLE legacy_orphans_v3 (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  kind         TEXT NOT NULL,              -- 'document' | 'attachment_ref'
  legacy_scope TEXT NOT NULL,
  ref_id       TEXT,                       -- documents.id 或 attachment ref
  blob_key     TEXT,
  note         TEXT,
  src_json     TEXT NOT NULL,              -- 原行 JSON 快照（含标题等），只读归档
  created_at   INTEGER NOT NULL
);

CREATE VIRTUAL TABLE doc_fts_v3 USING fts5(
  doc_id UNINDEXED, node_id UNINDEXED, title, body, tokenize = 'unicode61'
);
```

设计取舍说明：

- **`UNIQUE(parent_node_id)` 列约束 + 根房间部分唯一索引**：`UNIQUE` 列约束允许多个 NULL（多个知识库各有根房间），同时可直接作为 `ON CONFLICT(parent_node_id) DO NOTHING` 的冲突目标（部分索引不能作 conflict target）。
- **循环外键**（`nodes.room_id → rooms.id` 且 `rooms.parent_node_id → nodes.id`）：SQLite 允许。迁移时 `PRAGMA defer_foreign_keys = ON` 把校验推迟到 COMMIT；运行时先插节点所在房间（已存在），再按需插子房间，不会互相阻塞。
- **`nodes.kb_id` 保留冗余**：按知识库枚举（AI 索引、统一文档树根、GC）不用先 join rooms；由单一写入口 `nodeCrudOperations` 保证与 `rooms.kb_id` 一致，门禁脚本补一条一致性断言。
- **删除策略**：所有业务删除走软删（`deleted_at`）。硬删只发生在「清空回收站 / 彻底清除」这一条显式路径，按「documents → attachment_refs/card_assets → edges → 子房间 rooms → nodes → rooms」自底向上事务删除，不依赖 `ON DELETE CASCADE` 的隐式级联（`CASCADE` 只作兜底，避免误删）；`kbs` 硬删前必须先删光其 rooms（`RESTRICT`）。
- **`doc_fts` 保留 `node_id` 冗余列**：检索结果按节点过滤时不必 join，且 FTS5 表不能带外键。

---

## 5. 字段级映射表（v2 → v3）

> 通用规则：未列出的列同名原样复制；`created_at/updated_at` 原样；`deleted_at` 原样；所有 `*_json` 除注明外原样。

### 5.1 `kbs` → `kbs_v3`

| v2 | v3 | 规则 |
| --- | --- | --- |
| `id`（KB 名） | `id` | 生成 `'kb_' + randomUUID()` |
| `id` | `legacy_id` | 旧名写入，供映射 |
| `name` | `name` | 原样（此后可改可重名） |
| `sort_order`, `created_at`, `deleted_at` | 同名列 | 原样 |

### 5.2 `rooms` → `rooms_v3`

| v2 | v3 | 规则 |
| --- | --- | --- |
| `room_key` | `id` | 生成 `'room_' + randomUUID()`；`legacy_room_key` 保留旧值 |
| `room_key` 无斜杠（根） | `kb_id`, `parent_node_id = NULL` | `kb_id` = 映射后的 KB id |
| `room_key` 有斜杠（子房间） | `parent_node_id` | `= 末段 owner 的 node_id`；`kb_id` = owner 节点的 `kb_id` |
| `room_key` 末段 owner | — | 多行同 owner 按 §6.3 归并成 1 行 |
| `zoom, pan_x, pan_y, grid_json, groups_json, extra_json, updated_at` | 同名列 | 胜出行原样；`NULL` 字段用败出行按 `updated_at DESC` 回填；`created_at` 取 `updated_at` |
| `tm_child_count` | — | **删除**（派生计数，改为按 `room_id` 实时 `COUNT(*)`） |

### 5.3 `nodes` → `nodes_v3`

| v2 | v3 | 规则 |
| --- | --- | --- |
| `node_id` | `id` | 原样（主键）；预检保证无重复/空/非法字符 |
| `scope` | `legacy_scope` | 原值保留，只写不读（仅 v3 一版） |
| `room_id` | `room_id` | 经 §5.2 的 `old room_key → new room id` 映射（含已删节点的房间） |
| `kb_id` | `kb_id` | 经 KB 映射；为空/不一致时按 `room_id` 首段兜底（真实库 0 条不一致） |
| `linked_documents_json` | 同名列 | §5.6 重写 `cardRef` → `refNodeId` |
| 其余列 | 同名列 | 原样（`id` 即 `node_id`，不再等于 `room_id + '/' + node_id`） |

### 5.4 `edges` → `edges_v3`

| v2 | v3 | 规则 |
| --- | --- | --- |
| `id` | `id` | 原样 |
| `room_id` | `room_id` | 经 room 映射（真实库 0 条无法映射） |
| `source_id`, `target_id` | 同名 | 原样（`nodes_v3(id)` 外键；预检确认 0 条悬空端点） |
| 其余列 | 同名 | 原样 |

### 5.5 `documents` → `documents_v3`

| v2 | v3 | 规则 |
| --- | --- | --- |
| `id` | `id` | 原样 |
| `scope` | `legacy_scope` | 原值保留 |
| `scope` | `node_id` | `= nodes_v3.id WHERE nodes_v3.legacy_scope = documents.scope`（同 scope 可能多行已删节点？取 `deleted_at IS NULL` 优先，其次任意一条）；匹配不到 → `NULL`（孤儿，§7.3） |
| `parent_id` | `parent_id` | 原样（外键 `documents(id)`） |
| `title`, `type`, 样式/版本/时间/正文/`mime`/`source_name`/`original_*`/`deleted_at` | 同名列 | 原样 |

### 5.6 `nodes.linked_documents_json`（22 个节点带缓存）

旧：`[{ "docId": "doc_…", "cardRef": "人工智能AIGC/card-…", "title": "…" }]`（`document-id-service.parts/identity.js#normalizeLinkedDocuments` 白名单三项）。
新：`[{ "docId": "doc_…", "refNodeId": "card-…", "title": "…" }]`。

- `cardRef` 本质是「文档所在节点的旧 scope」，迁移时按 `legacy_scope → nodes.id` 映射为 `refNodeId`；映射不到则丢弃该字段（保留 `docId`，打开时走全库按 id 定位的慢路径）。
- `identity.js` 的白名单同步加 `refNodeId`、去 `cardRef`；旧的 `cardRef` 若出现一律丢弃。
- 这 22 个节点的 `linked_documents_json` 是旧路径缓存的最后残留，改写后 v3 内不再出现任何路径串。

### 5.7 `attachment_refs` → `attachment_refs_v3`

| v2 | v3 | 规则 |
| --- | --- | --- |
| `scope` | `node_id` | 按 `legacy_scope` 映射；匹配不到 → 迁入 `legacy_orphans_v3`（`kind='attachment_ref'`，14 条） |
| `scope` | `legacy_scope` | 原值保留 |
| `ref` | `ref` | 原样（含 `_attach/<name>`、`_files/…`） |
| `blob_key` | `blob_key` | **原样，一个字节都不改**（真实库 3,838/3,838 条为 `<scope>/<ref>` 形态，路径结构就此冻结为不透明字符串） |
| `size, mime, sha256, mtime, deleted_at` | 同名 | 原样 |
| PK `(scope, ref)` | PK `(node_id, ref)` | 新主键 |

### 5.8 卡片资源（无旧表 → `card_assets_v3`）

v2 没有卡片资源表，key 由 `cardAssetStorageKey(cardPath, rel) = assetStorageKey(cardPath, '_docs/' + rel)` 即时拼出（`storage-key.js:119`、`repository.js:41`、`db-service.js:55`），上传只写 COS 不登记。v3 改为显式登记：

- **读优先查表**：`resolveCardAssetUrl(workDir, nodeId, rel)` 查 `card_assets_v3(node_id, rel)`，命中直接用其 `blob_key` 签 URL。
- **懒回填（未命中时）**：对历史对象，用 `nodes_v3.legacy_scope` 计算一次 `'<legacy_scope>/_docs/' + rel`，探测 COS 存在则写入 `card_assets_v3`（`blob_key` = 该旧 key，`legacy_scope` 同填）后正常返回；不存在则返回空。**这条路径只在 `blob_key` 缺失时走一次**，写入后即纯 ID 查表。
- **新上传**：`importCardAsset(nodeId, src)` 直接写 `v3/card/<uuid4>`，同事务插 `card_assets_v3` 行。
- 可选（有 COS 凭证时）：迁移脚本 `scripts/preflight-db-v3.mjs --list-card-assets` 之外再提供一次性清单导出，把 `<legacyScope>/_docs/` 对象预灌进 `card_assets_v3`，彻底消除懒回填分支。无凭证不阻塞迁移。

### 5.9 `trash_items` → `trash_items_v3`

| 字段 | 改写 |
| --- | --- |
| `id, category, trash_name, original_name, deleted_at, size, is_directory, restored_at` | 原样 |
| `original_path` | 原样字符串，**仅展示**，不再被任何恢复逻辑解析（`readGalaxyText` 级别的路径解析全部删除） |
| `payload.scope` | → `payload.nodeId`（经 `scope → node_id` 映射；映射不到则 `nodeId: null` 并保留 `legacyScope`） |
| `payload.parentRoom` | → `payload.parentRoomId`（经 room 映射） |
| `payload.nestEdges[].room` | → `payload.nestEdges[].roomId`（经 room 映射；无法映射的条目丢弃该 edge） |
| `payload.cutEdges` 等节点列表 | 原样（本来就是 node_id 数组） |
| `meta.kbsPath` / `meta.cardPath` | → `meta.kbId` / `meta.nodeId`；`meta.kind` / `meta.label` 原样 |
| 其余键 | 原样透传 |

真实库 546 条（全部 `category='kbs'`）都带 `payload.scope`、`meta` 路径、`original_path`，其中 4 条 `payload.scope` 无法映射（与孤儿文档同源，对应 `nodeId: null`）。恢复逻辑重写为：节点软删不删行，直接按 `payload.nodeId` 查 `nodes_v3` 行并把 `deleted_at` 置空即可；若 `payload.nodeId` 为 null（孤儿文档），走「未归属文档」恢复入口。不再需要按 scope 前缀批量匹配，也不再解析 `meta` 路径。

> 注意：节点软删不删行，所以回收站恢复实际上只需要 `payload.nodeId` 直接 `UPDATE nodes SET deleted_at = NULL`，不再需要按 scope 前缀批量匹配。

### 5.10 `doc_fts` → `doc_fts_v3`

| v2 | v3 |
| --- | --- |
| `doc_id` | `doc_id` |
| `scope` | 删除；改 `node_id`（由 `documents_v3.node_id` join） |
| `title`, `body` | 原样（旧库直接 `INSERT INTO doc_fts_v3 SELECT doc_id, (SELECT node_id FROM documents_v3 d WHERE d.id = f.doc_id), title, body FROM doc_fts f`） |

### 5.11 `meta` 与 AI 表

| 键/表 | 处理 |
| --- | --- |
| `meta.schema_version` | `2` → `3`（迁移事务末尾写） |
| `meta.asset_key_namespace` | 保留 `'path-v1'`（表示存量对象命名空间；新 key 前缀 `v3/` 不再靠此键判别） |
| `meta.unified_tree_index` | **删除**（752.7 KB 路径键缓存；统一文档树改为按 id 现算或重建缓存，键结构改 `node_id/room_id`） |
| `meta.legacy_rooms`, `meta.legacy_migrated_at` | **删除**（v1→v2 的遗留标记） |
| `meta.last_backup_room` | 值为旧路径（真实库 `人工智能AIGC/card-017249da-…` 可解析）→ 改 `meta.last_backup_room_id` + `last_backup_node_id`（room 映射 + 末段节点） |
| `meta.workspace_id` 等其余键 | 原样 |
| `meta.v3_migrated_at` | 新增，迁移时间戳 |
| `ai_patch_proposals.room_path` | 可映射 → `room_id` 新列（`ALTER TABLE ADD COLUMN room_id TEXT`）；不可映射 → `NULL` 且 `status='expired'`；旧列 `room_path` 直接删除会更干净：v3 重建表 `ai_patch_proposals_v3` 把 `room_path` 换成 `room_id`。真实库 0 行 |
| `ai_patch_proposals.patch_json` / `plan_json` | `roomPath/cardPath` 字段改写为 `roomId/nodeId`；无法改写且 `status='pending'` 的提案置 `expired`（0 行）。实施时要顺带升级 `agentPatchTypes.ts` 的 op 形状 |
| `ai_runs / ai_run_events / ai_approvals / ai_policy_grants` | 原样不动（无路径）；但 `ai_run_events.payload_json` 里若含 `roomPath` 仅作历史日志展示，不改写 |
| `app_config`, `learning_stats` | 原样 |

---

## 6. v2 → v3 迁移算法

入口：`schema.js#MIGRATIONS` 新增 `{ from: 2, to: 3, apply: migrateV2ToV3 }`，文件 `electron/db/migrations/v2-to-v3.js`（纯函数，输入 db 句柄，可被 CLI 复用）。
`createSchema()` 已有流程：旧库 → `backupBeforeMigration()`（`VACUUM INTO backups/`）→ 顺序执行 `MIGRATIONS` → 成功写版本号；失败抛错并关闭连接，旧库完好。

### 6.1 总体步骤

```text
migrateV2ToV3(db):
  0. 断言 meta.schema_version == 2；断言新表尚未存在
  1. PRAGMA foreign_keys = OFF                  （事务外；createSchema 外层在 openDatabase 前设过 ON）
  2. BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON
  3. 建 _v3 新表、索引、FTS（§4 DDL，顺序：kbs → rooms 建表但无 FK 校验 → nodes → …）
  4. 读全量旧数据到 Map（数据量万级，内存足够）：
       kbMap: oldName → { id: 'kb_'+uuid }
       oldRooms: [{ roomKey, kbOld, parentOld, ownerId, settings…, stats }]
       oldNodes: [{ scope, nodeId, roomKey, kbOld, … }]
       nodeByScope: old scope → nodeId（重复 scope 不存在，PK 保证）
       ownerCurrentRoom: nodeId → node 的 room_id（旧值）
  5. §6.2 建立房间映射 roomKey → newRoomId：
       - 根房间：每个 kb 一行；old rooms 里 room_key == kbOld 的行取其设置；缺失则新建默认
       - 子房间：按 owner 分组，§6.3 选胜出、归并多行、映射所有候选旧键 → 同一 newRoomId
       - 丢弃：owner 无法解析（预检阻塞项，正常应为 0）；无 live 节点、无设置、
         且不被任何节点（含已删）/ 边 / 回收站 payload 引用的纯空占位行（真实库 159 条候选）
       - 缺失行兜底（`ensureRoomId`）：节点/边/回收站引用的旧键没有对应 rooms 行（典型是已删节点
         指向从未落盘过的子房间键）：末段 owner 仍是有效节点 → 按需合成一个该 owner 的规范子房间
         （`legacy_room_key` 记旧键，计入 synthesized）；owner 已不存在 → 归入所属 KB 的根房间
         （计入 fallbackRoot）。真实库 1 个按需合成、0 个根兜底。
  6. 写入 kbs_v3、rooms_v3（先不写 parent_node_id 外键值也行，deferred 校验）
  7. 写入 nodes_v3：id = node_id；scope → legacy_scope；room_id = roomMap[node.room_id]；kb_id = kbMap[…]
       linked_documents_json 按 §5.6 改写
  8. 写入 edges_v3：room_id = roomMap[edge.room_id]；source/target 原样
  9. 写入 documents_v3：node_id = nodeByScope.get(scope) ?? NULL；legacy_scope = scope
  10. 写入 attachment_refs_v3：node_id 命中则入表；未命中写 legacy_orphans_v3（14 条）
  11. 写 card_assets_v3：见 §5.8（默认空表 + 运行期懒回填；有 COS 清单时预灌）
  12. 重写 trash_items payload_json / meta_json（§5.9），写 trash_items_v3
  13. 写 doc_links_v3（原样）、重建 doc_fts_v3（join documents_v3 取 node_id）
  14. 重建 ai_patch_proposals（§5.11）
  15. 写 meta：schema_version='3'，v3_migrated_at，last_backup_room_id，删除 unified_tree_index /
      legacy_rooms / legacy_migrated_at；保留 asset_key_namespace
  16. DROP 旧表（doc_fts, doc_links, attachment_refs, documents, edges, nodes, rooms, kbs,
      trash_items, ai_patch_proposals 如有）；ALTER TABLE *_v3 RENAME TO 原名
      （重命名后重建依赖旧表名的触发器/视图；本库无触发器/视图）
  17. 断言 PRAGMA foreign_key_check 返回 0 行；断言关键计数与旧库一致（§6.4）
  18. COMMIT; PRAGMA foreign_keys = ON
  19. 失败：ROLLBACK，向上抛错；连接关闭；旧库与 backups/ 快照不变
```

### 6.2 房间归并细则（核心）

对每条旧 `rooms.room_key`：

- **无 `/`**：根房间。`kbOld = room_key`。若 `kbs` 里存在同名 KB → 该 KB 的根房间设置取此行；不存在（孤儿根房间行）→ 丢弃（预检仅告警）。
- **含 `/`**：子房间。`owner = 末段`。若 `owner ∉ nodes.node_id` → 阻塞（预检保证 0）。`kbOld = owner 节点的 kb_id`（与 `room_key` 首段不一致时以节点为准）。
- 归一后的身份 = **owner 节点 id**：同一 owner 的所有旧行合并为 1 个 `rooms_v3` 行（`parent_node_id = owner`），因 v3 不再用路径定位房间，旧键是否 stale 不再影响正确性——这正是 v3 消灭「stale 房间」概念的地方。
- **缺失 rooms 行的旧键**：`nodes.room_id / edges.room_id / trash payload` 引用的旧键可能根本没有对应的 `rooms` 行（历史迁移/删除留下的孤立键，常见于已删节点）。这类键不进归并表，由 `ensureRoomId(oldKey)` 按需兜底：末段 owner 在 `nodes` 中存在 → 合成该 owner 的规范子房间（若该 owner 已有胜出子房间则复用其 id）；owner 不存在 → 映射到旧键首段 KB 的根房间。迁移统计分别记 `rooms.synthesized` 与 `rooms.fallbackRoot`。

### 6.3 同一 owner 多行合并规则

按以下字典序打分选唯一胜出行（与 `preflight-db-v3.mjs#pickRoomWinner` 完全一致）：

1. 有 live 节点（`nodes.deleted_at IS NULL AND room_id = 该行 room_key`）优先（1/0）；
2. live 节点数多者优先；
3. 有视图设置（`zoom/pan_x/pan_y` 非空，或 `grid_json` 解析非 null，或 `groups_json` / `extra_json` 非空对象）优先；
4. `updated_at` 大者优先。

败出行的处理：

- live 节点：`nodes_v3.room_id` 统一指向胜出房间（这些节点原本就属于该 owner 的子房间，视图合并后落入同一房间）；
- 视图字段：胜出行中为 `NULL` 的 `zoom/pan_x/pan_y/grid_json/groups_json/extra_json`，按 `updated_at DESC` 依次用败出行回填；非空字段以胜出行为准，不覆盖（这是确定性规则，避免「更新的空画布覆盖有内容的画布」）；
- 败出行删除；其旧 `room_key` 仍写入映射表，指向胜出房间 id，保证引用它的 `nodes/edges/trash` 都能正确映射。

真实库实测（§7）：1 组，owner `card-p7aguq`——胜出 `个人成长/card-p7aguq`（46 live、有设置），并入 `计算机/card-2re756/card-p7aguq`（0 live、默认设置）。上一个 bug 的遗留与空占位从此合并为一个房间，不再需要 `subroom-move.js`。

### 6.4 计数与一致性断言（迁移末尾，任一失败回滚）

| 断言 | 旧库口径 | 新库口径 |
| --- | --- | --- |
| KB 数不变 | `COUNT(kbs)` | `COUNT(kbs_v3)`；且 `legacy_id` 双射 |
| 节点数不变 | `COUNT(nodes)` | `COUNT(nodes_v3)`；`nodes_v3.id` 集合 == `nodes.node_id` 集合 |
| 边数不变 | `COUNT(edges)` | `COUNT(edges_v3)` |
| 文档数不变 | `COUNT(documents)` | `COUNT(documents_v3) + COUNT(legacy_orphans_v3 WHERE kind='document')` |
| 附件引用数不变 | `COUNT(attachment_refs)` | `COUNT(attachment_refs_v3) + COUNT(legacy_orphans_v3 WHERE kind='attachment_ref')` |
| 房间数 | `COUNT(rooms)` | `COUNT(rooms_v3) ≤ 旧数`，差值 == 被丢弃空占位 + 被合并行数（写入迁移日志） |
| 文档正文零丢失 | `SUM(LENGTH(content_json))`（忽略长度差异？不改正文，应严格相等） | 严格相等 |
| 外键 | — | `PRAGMA foreign_key_check` 0 行 |

### 6.5 回滚

- 迁移失败（事务内任何异常）：自动 `ROLLBACK`，`schema_version` 仍为 2，旧库不变；`backups/` 留下迁移前快照。
- 迁移成功后需要回滚：程序支持的最低版本改回 `MIN_SCHEMA_VERSION = 2` 并恢复旧版代码，用 `backups/*-v2-topomind.db` 覆盖回 `topomind.db`（备份是同线程 `VACUUM INTO`，一致快照）。**不提供 v3 → v2 的反向 SQL 迁移**（legacy 列不足以还原被归并/丢弃的占位房间行，也没必要）。
- `legacy_scope` / `legacy_room_key` / `legacy_id` 保留一个版本（v3 期间只写不读），用于迁移后核对与「孤儿文档/懒回填」兜底；v4 删除并加门禁禁止引用。

---

## 7. 只读预检脚本与真实库实测

### 7.1 脚本

`scripts/preflight-db-v3.mjs`（约 460 行，只读）：

```bash
node scripts/preflight-db-v3.mjs --work-dir "<工作区目录>"     # 读 <workDir>/topomind.db
node scripts/preflight-db-v3.mjs --db "<topomind.db 路径>" [--json]
```

- 退出码：`0` PASS / `1` BLOCKED（存在阻塞项）/ `2` 参数、文件或版本不符（含已是 v3）。
- 强制只读打开（`DatabaseSync(file, { readOnly: true })`）；WAL 直开失败时自动复制 `db/-wal/-shm` 到系统临时目录再读，并清理临时目录，**绝不改原库**。建议关闭 TopoMind 或对副本运行。
- 检查项：
  - 阻塞项：`node_id` 重复 / 为空 / 含 `/`、`\` 或首尾空白；子房间 owner 无法解析；live 节点所在房间缺失 rooms 行；KB 缺根房间；节点 `kb_id` 与房间首段不一致或指向不存在 KB；`documents.scope` 为空；附件挂根/空/无斜杠 scope；`edges.room_id` 无法映射。
  - 需兜底（告警）：同一 owner 多子房间行（给出胜出行与逐行明细）；stale 子房间键；空占位房间；**已删节点所在房间缺失 rooms 行**（owner 可解析 → 迁移按需合成该子房间；owner 已不存在 → 兜底到所属 KB 根房间）；孤儿文档（列 id/scope/title）；孤儿附件引用（按 scope 聚合）；回收站路径字段与无法映射的 scope/房间；`meta.last_backup_room` 不可解析；`unified_tree_index` 大小；遗留 meta 键；`ai_patch_proposals.room_path` 无法映射。
  - 另输出：`scope ≠ 当前位置` 的历史移动节点数、带 `cardRef` 缓存的节点数、`node_id` 挂 `linked_documents` 统计、`blob_key = scope/ref` 形态匹配数与不匹配样例。

### 7.2 真实库实测结论（副本：78.52 MB，`schema_version = 2`，`asset_key_namespace = path-v1`）

```text
规模：kbs 7（live 7）· rooms 220（根 7 / 子 213）· nodes 5,399（live 4,848）· edges 560
     documents 2,284（live 2,266）· attachment_refs 3,838（live 3,838）· trash_items 546
     doc_links 5 · doc_fts 2,284

节点：node_id 重复 0 / 为空 0 / 非法 0；scope 与当前位置不一致（历史移动过的 live 节点）287 条
     kb_id 与房间不一致 0；kb_id 指向不存在 KB 0；含非空 cardRef 缓存节点 22 个
房间：子房间 owner 可解析 213 / 213；stale 3 条；同一 owner 多行 1 组（自动合并，见下）
     节点房间缺失 rooms 行 0；已删节点缺失房间行 1 个（owner 可解析 1，按需合成子房间）；缺失根房间 0；空占位 159 条；有设置无节点 15 条；含设置行合计 61
     tm_child_count 与实际不一致 0
边：  room_id 无法映射 0；端点 node_id 不存在 0
文档：孤儿 live 4 篇（已删孤儿 0）；scope 为空 0
附件：孤儿引用 14 条 / 4 个 scope；根/空 scope 0；blob_key = scope/ref 形态 3,838 / 3,838 全匹配
回收站：546 条全为 category=kbs；payload.scope 546、meta 路径 546、original_path 546；
       无法映射 scope 4 条（与孤儿文档同 4 个 scope）；无法映射房间 0
meta：last_backup_room 可解析；unified_tree_index 752.7 KB；遗留键 legacy_rooms、legacy_migrated_at
AI：  ai_patch_proposals 0 行

结论：阻塞项 0 · 需兜底项 9 → PASS（可按 §6 执行迁移）
```

- 唯一多行组：owner `card-p7aguq`（当前在 `计算机/card-2re756`，名为「我的简历」）→ 两行归一：
  - ✓ 保留 `个人成长/card-p7aguq`（live 46，有设置）
  - ✗ 并入 `计算机/card-2re756/card-p7aguq`（live 0，默认设置）
- 3 条 stale 中另 2 条（`人工智能AIGC/card-3x1imn`、`人工智能AIGC/card-cxtvnd`）为 0 节点、无设置的旧占位，随空房间清理一起丢弃。
- 关于「`scope` 与当前位置不一致 287 条」：v3 不再使用 scope 定位，`legacy_scope` 仅审计，**无需也不应**修正这些值（修正会破坏 `legacy_scope → nodeId` 映射与旧 COS key 对应关系）。

### 7.3 孤儿数据的明确去向

| 数据 | 实例 | 处理 | UI 表现 |
| --- | --- | --- | --- |
| 孤儿 live 文档 4 篇 | `doc_20d9354b…`《向量数据库Vector Database》`doc_63f2232d…`《MCP》`doc_abbfab17…`《RAG工作流程》`doc_f25deb51…`《SKILL》 | `documents_v3.node_id = NULL`，`legacy_scope` 保留原文路径 | 新增「未归属文档」入口（设置/文档总览），可删除或手工改挂到某节点（写 `node_id`）；不参与节点级文档列表 |
| 孤儿附件引用 14 条 | 同上 4 个 scope（8/4/1/1 条） | 迁入 `legacy_orphans_v3`（`blob_key` 保留），不删 COS 对象 | 不展示；后续可随孤儿文档清理；`legacy_orphans_v3` v4 再评估删除 |
| 回收站 4 条无法映射 scope | 与上同源 | `payload.nodeId = null`、`meta.nodeId = null`，保留 `legacyScope` | 回收站条目可正常显示/删除，恢复时提示「原归属节点已不存在」或随孤儿文档恢复 |

> 为什么孤儿文档不顺手归到“最近的祖先节点”：这 4 篇文档的 scope 末段节点 `card-82252360…`、`card-5mvm33`、`card-f286b5f9…`、`card-be998e34…` 在 `nodes` 里已不存在（节点被删/从未成功落库），强行猜归属会造出错误知识归属；`node_id = NULL` + 用户显式处理更诚实。

---

## 8. 分阶段施工清单

三迭代，每迭代结束必须 `typecheck → 改文件 eslint → 对应 verify → build`，不混提交。

### 迭代 1：数据层（主进程 + schema + IPC 契约）

| 项 | 文件（路径相对 `topomind/`） | 工作 |
| --- | --- | --- |
| 1.1 schema v3 | `electron/db/schema.js`、新增 `electron/db/migrations/v2-to-v3.js` | 令 `SCHEMA_VERSION = 3`；`BASE_STATEMENTS` 换 v3 DDL（新库直接建 v3）；`MIGRATIONS` 加 2→3；`inspectDatabase` 版本校验放行 2 待迁 |
| 1.2 room/id 解析 helper | `electron/db/room-ids.js`（新）、`electron/db/util.js` | 删 `scopeOf / roomIdFromScope / nodeIdFromScope / normalizeRoomKey`；新增 `rootRoomId(db, kbId)`、`childRoomId(db, nodeId)`、`ensureChildRoom`、`breadcrumbOfRoom`（递归 CTE）、`subtreeRoomIds(roomId)`、`subtreeNodeIds(roomId)` |
| 1.3 图读写 | `electron/db/util.js`、`docs.js`（如存在）、`repository.js` | `readGraphMeta(database, roomId)` 按 `room_id`；`writeGraphMeta(…, roomId)` 去 `tm_child_count`、去 `kbId = room.split('/')[0]`；节点 upsert 冲突键 `ON CONFLICT(id)`；`listRoomNodeTargets` 改 `SELECT id, room_id, kb_id FROM nodes` + 递归 CTE |
| 1.4 删除/恢复/回收站 | `repository.js`、`documents.js` | `deleteKbsDir` / `restoreTrashKB` / `clearTrash` / `purgeTrash` 全部改为 id 遍历 + 子树 CTE；`moveTopoNodesToRoom(workDir, nodeIds, targetRoomId)` 删整段子房间前缀迁移逻辑，删除 `electron/db/subroom-move.js` 与其引用；`moveTopoDocumentToCard` 改 `nodeId` |
| 1.5 文档/附件 | `documents.js`、`attachments.js`、`db-service.js` | 所有 `(workDir, scope, …)` 签名换 `(workDir, nodeId, …)`；`uploadUnique(nodeId, …)` 新 key `v3/<uuid>` 入库 `blob_key`；`resolveCardAssetUrl / importCardAsset` 走 `card_assets` 表（含懒回填）；`resolveNodeScope` 等上一轮热修的 helper 一并删除（v3 不再需要） |
| 1.6 统一树 / AI 索引视图 | `electron/db/unified-tree.js`、`electron/db/ai-index-view.js`、`electron/services/unified-document-tree-service.js`、`electron/services/pi-workspace-port.js` | 虚拟 fs 投影从路径改 id：`dirNames` 按 `rooms.kb_id / parent_node_id / nodes.room_id` 拼装；`cardTreeKey`、`joinCardPath`、`presence.prefixes` 删除；对外结果里凡是“路径”字段改为 `{ kbId, nodeId, namePath }` 结构（详见迭代 2 契约） |
| 1.7 回收站/元数据/AI 提案 | `repository.js`、`electron/services/ai-patch*` | §5.9、§5.11 改写 |
| 1.8 契约 | `src/shared/ipc/contract.ts`、`electron/ipc/db.js`、`src/core/db-backend.ts` | 67 处路径参数改 id；136 处 `db:` 通道定义中带路径的一半改签名；`npm run gen:ipc` 重生 `electron/ipc/*` 生成物 |
| 1.9 迁移脚本入口 | 新增 `scripts/migrate-db-v3.mjs`（CLI：`--db`/`--work-dir`，先跑预检、备份、事务迁移、断言、打印报告） | 与 `schema.js` 复用同一 `migrateV2ToV3`；`--dry-run` 只预检 |

### 迭代 2：渲染层、状态与 AI 工具

| 项 | 文件（热点） | 工作 |
| --- | --- | --- |
| 2.1 导航状态 | `src/stores/tabs/tabActions.ts`、`tabNavigation.ts`、`src/stores/graphUiStore.ts` | `tabs.kbPath → kbId`、`tabs.currentRoomPath → currentRoomId`；面包屑改为 `tabs.breadcrumb: [{ kind:'kb'|'room', id, name }]`（由主进程/Tab 激活时一次查询返回）；`roomGrids[roomPath] → roomGrids[roomId]`；持久化的 session 状态加 v3 迁移/丢弃逻辑（旧路径键无法还原 → 直接清空恢复默认，不猜） |
| 2.2 路径工具 | `src/domain/graph/path-utils.ts` 及 74 文件 409 处 `roomPath`、59 文件 601 处 `cardPath` | 全部替换：组件 props 收 `nodeId / roomId`；`resolveRoomChildRef` 删除；名字展示用「节点名数组 / 面包屑」，不再从路径串 split |
| 2.3 面包屑与头部 | `src/features/layout/Breadcrumb/Breadcrumb.tsx`、`nodeHeader.tsx` | 从 `tabs.breadcrumb` 渲染；点击面包屑项导航到 `roomId`（根项为 `kbId`） |
| 2.4 API 客户端 | `src/application/workspace/workspaceApi.ts`（43 处）、`src/storage/db.ts`、`src/storage/service.ts`、`src/storage/types.ts` | 签名换 id；`cardPath` 出参全部删除 |
| 2.5 文档 / 附件 UI | 文档列表、附件区、跨节点移动、拖拽 | 以 `nodeId` 为单位；`linked_documents_json.refNodeId` 读取 |
| 2.6 AI 工具与 Patch | `src/features/ai-agent/tools/capabilityRegistry.ts`、`src/application/ai/patch/agentPatchTypes.ts`、`electron/services/pi-workspace-port.js`、AI 索引工具 | 见 §9 参数建议：提案/存储/IPC 一律 id；工具入参可保留 `kbName + nodeNames` 解析入口但立即固化为 id |
| 2.7 测试夹具 | `src/**/__tests__`、`scripts/verify-*` 中的 fixture 构造 | 夹具造库改 v3 schema；造 `kbs/` 必须 `importLegacyWorkspace` + `closeAllDatabases` 的约定仍适用（legacy 导入路径改从 v3 建表） |

### 迭代 3：门禁、演练、清理

| 项 | 工作 |
| --- | --- |
| 3.1 重写受影响 verify | 约 25–35 个脚本（含 `roomPath` 21 个、`cardPath` 18 个，2,000–3,000 行）：断言从「路径串相等」改为「id 相等 / 面包屑名字序列相等」 |
| 3.2 新增「反路径残留」门禁 | `scripts/verify-db-v3-no-legacy-path.mjs`：① 静态：除 `legacy_*` 列名、迁移脚本、预检脚本、`node_modules`、生成物外，`electron/**` 与 `src/**` 不允许出现 `room_key`、`scopeOf`、`roomIdFromScope`、`cardAssetStorageKey`、`storageKeyFromAttachmentRef`、`substring`+`split('/')` 形式的房间键解析；② 运行时：迁移后真实库副本 `PRAGMA foreign_key_check` 为空、`kbs.id` 全 `kb_` 前缀、`rooms.id` 全 `room_` 前缀、`UNIQUE(parent_node_id)` 无重复、`legacy_scope` 不被任何业务 SQL 引用（允许迁移/核对脚本） |
| 3.3 副本库演练 | 用真实库副本跑 `scripts/migrate-db-v3.mjs` → 全量断言 → `verify:*` 相关门禁 → 启动 GUI 冒烟（进入子房间、移动「我的简历」看 46 个节点跟随、打开带附件文档、回收站恢复、AI 上下文） |
| 3.4 生成物与记录 | `npm run gen:ipc` / `gen:agent-runtime`（若 workspaceApi 形状变化）/ `gen:coverage` 刷新；`verify-all.mjs` 登记新门禁；更新 `docs/design/event-coverage.md` |
| 3.5 收尾（可放到 v4 前） | 删 `legacy_*` 列与 `legacy_orphans_v3` 的读取代码；可选 COS 旧前缀清理（需单独脚本 + 人工确认，不在本次） |

---

## 9. AI 工具参数建议

**结论：存储、Patch、IPC、事件一律只用 id；AI 工具的「面向模型的入参」允许保留人类可读的名称，但只作为查询入口，解析后立刻固化成 id。**

- **为什么不能让模型直接传 `roomId`**：模型不知道当前画面的 `roomId`，每步都要先调一次「列出房间」才能操作，多一轮工具往返且容易编造 uuid。真实库 7 个知识库、数百节点，名字基本唯一但**不保证**（v3 起 KB 名可重复）。
- **两层契约**：
  1. **工具入参（LLM 可见）**：`{ kbName?: string, nodeNames?: string[] }` 表示「某知识库下从根到目标节点的名称链」或直接 `{ nodeId?: string }`（已在上下文里给出 id 时优先）；
  2. **解析层（服务端只读）**：`resolveTargetToIds(workDir, { kbName, nodeNames, nodeId })` → `{ kbId, nodeId, roomId, displayPath }`；名字链有歧义（同名兄弟）时报错并返回候选 id 列表让模型重选；解析结果一次性写入工具输出的 `resolved` 字段，**不进任何持久化结构**；
  3. **Patch / 事件 / 落库**：`node.create / node.move / edge.create / card.create / canvas.layout / document.*` 全部使用 `roomId / nodeId / kbId`；`agentPatchTypes.ts` 与 `capabilityRegistry.ts` 里 `roomPath/cardPath` 字段名删除，旧字段出现即校验失败。
- **上下文注入**：`contextAssembler` 的 manifest 里把 `currentRoom` 从路径改 `{ kbId, roomId, displayPath }`，`displayPath` 仅作提示文本，不参与寻址。
- **多步操作**：工具解析出的 id 在同一 run 内复用，避免同名消歧反复。

---

## 10. 风险、遗留与待办

| 项 | 影响 | 处理 |
| --- | --- | --- |
| 懒回填卡片资源需访问 COS | 无凭证时历史 `assets/*` 首次打开才登记 | 首版接受懒回填（单选探一次 COS）；有凭证时跑清单导出预灌 |
| 回收站 `original_path` 保留旧路径串 | 「彻底去路径」不彻底（但仅展示） | 首版保留；可改为 UI 现拼名字路径。门禁只禁止「解析」不禁止「展示」 |
| 会话持久化里的 `kbPath / currentRoomPath` | 升级后旧会话无法映射到 id | v3 首次启动清空旧布局状态并写 `ui_state_version = 3`，不猜 |
| `unified-document-tree-service.js` 与 `pi-workspace-port.js` 的「虚拟 fs 路径」 | AI 工具按文件路径操作文档（`view`/`read` 等）的入参是 `kbs/知识库/节点/文档` 形式 | 保留「虚拟路径」作为**工具层协议**，服务端解析成 `(nodeId/docId)` 后全部走 id API；虚拟路径不落库、不回写。这是与 §1.2 唯一不冲突的「展示型路径」 |
| `document-id-service` 的 `cardRef` 缓存 | 22 个节点 | 迁 `refNodeId`，改白名单 |
| `ai_run_events.payload_json` 里历史 `roomPath` | 历史日志 | 不改写，仅展示 |
| `kbs` 改名/重名 | v3 允许 | 任何按名字的查询（含 AI 工具解析）必须处理 0/多结果 |
| `nodes.kb_id` 冗余 | 可能与 `rooms.kb_id` 不一致 | 写入口统一；门禁加断言 `COUNT(*) = 0` |
| v3 副本演练如果暴露新阻塞 | — | 回到 `preflight-db-v3.mjs` 增补检查项后再改设计；当前真实库已 PASS |

---

## 11. 交付物清单

| 文件 | 状态 |
| --- | --- |
| `docs/design/db-v3-pure-id.md`（本文） | 已交付（设计定稿，未改业务代码） |
| `scripts/preflight-db-v3.mjs` | 已交付（只读预检，真实库副本实测 PASS） |
| `electron/db/migrations/v2-to-v3.js` 等 | 待迭代 1 实施 |
| `scripts/migrate-db-v3.mjs` | 待迭代 1 实施 |
| `scripts/verify-db-v3-no-legacy-path.mjs` | 待迭代 3 实施 |
