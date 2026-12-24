/**
 * SQLite 唯一真源：schema 总装 + 版本迁移。
 *
 * v3 纯 ID 模型（设计真源 docs/design/db-v3-pure-id.md）：
 *  - kbs.id / rooms.id 为 uuid；nodes.id 沿用旧 node_id；documents.id 沿用 doc_<hex>；
 *  - 房间层级只由 rooms.parent_node_id → nodes.id 表达（NULL = 知识库根房间）；
 *  - 所有跨表关系是真外键；legacy_* 列只作迁移审计，绝不参与业务寻址；
 *  - 附件 / 卡片资源的 COS key 存 blob_key（旧 path-v1 原样保留，新写入 v3/<uuid>），
 *    不再由作用域路径拼接；导入型文档原样字节存 documents.content_bytes BLOB。
 *
 * DDL 真源在 `schema-v3.js`（`SCHEMA_V3_STATEMENTS`），本文件负责：
 *  公共表（meta / app_config / learning_stats）、AI 运行时表、meta 种子、版本迁移编排。
 *  v2 兼容 DDL 只用于「v1 旧库补齐到 v2 结构」这条迁移前置路径。
 *  `meta.workspace_id` 为将来的多设备同步预留稳定库标识，当前不参与任何逻辑。
 */
import nodeFs from 'node:fs'
import nodePath from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { SCHEMA_V3_STATEMENTS } from './schema-v3.js'
import { migrateV2ToV3 } from './migrations/v2-to-v3.js'
import { migrateV3ToV4 } from './migrations/v3-to-v4.js'

export const SCHEMA_VERSION = 4
/** 本程序仍可直接打开并迁移的最低 schema 版本；inspectDatabase 用它放行待迁移旧库。 */
export const MIN_SCHEMA_VERSION = 1

/** 与版本无关的公共表：meta / app_config / learning_stats（幂等补齐）。 */
const COMMON_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS app_config (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS learning_stats (
    date_key TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
]

/**
 * v1 旧库补齐到 v2 结构：只为让 v2→v3 迁移引擎能读到全套旧表（含空表）。
 * 真实 v1 库本来就带这些表，CREATE TABLE IF NOT EXISTS 不会动已有行。
 */
const V2_COMPAT_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS kbs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    deleted_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS rooms (
    room_key TEXT PRIMARY KEY,
    zoom REAL,
    pan_x REAL,
    pan_y REAL,
    grid_json TEXT,
    groups_json TEXT,
    extra_json TEXT,
    tm_child_count INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS nodes (
    scope TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    kb_id TEXT,
    name TEXT NOT NULL,
    kind TEXT,
    position_x REAL,
    position_y REAL,
    width REAL,
    height REAL,
    width_mode TEXT,
    height_mode TEXT,
    style_json TEXT,
    template_id TEXT,
    emojis_json TEXT,
    tree_order REAL,
    primary_document_id TEXT,
    group_id TEXT,
    container_json TEXT,
    linked_documents_json TEXT,
    extra_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS edges (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    relation TEXT,
    relation_label TEXT,
    weight TEXT,
    styles_json TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    parent_id TEXT,
    sort_order REAL NOT NULL DEFAULT 0,
    icon TEXT,
    color TEXT,
    font_size REAL,
    font_weight TEXT,
    font_style TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    content_json TEXT,
    content_bytes BLOB,
    mime TEXT,
    source_name TEXT,
    original_parent_id TEXT,
    original_document_id TEXT,
    deleted_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS attachment_refs (
    scope TEXT NOT NULL,
    ref TEXT NOT NULL,
    blob_key TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    mime TEXT,
    sha256 TEXT,
    mtime INTEGER NOT NULL DEFAULT 0,
    deleted_at INTEGER,
    PRIMARY KEY (scope, ref)
  )`,
  `CREATE TABLE IF NOT EXISTS trash_items (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    trash_name TEXT NOT NULL UNIQUE,
    original_name TEXT,
    original_path TEXT,
    deleted_at INTEGER NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    is_directory INTEGER NOT NULL DEFAULT 0,
    meta_json TEXT,
    payload_json TEXT,
    restored_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS doc_links (
    src_doc_id TEXT NOT NULL,
    dst_doc_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'inline',
    PRIMARY KEY (src_doc_id, dst_doc_id, kind)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_nodes_room ON nodes(room_id)`,
  `CREATE INDEX IF NOT EXISTS idx_nodes_kb ON nodes(kb_id)`,
  `CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(room_id, tree_order)`,
  `CREATE INDEX IF NOT EXISTS idx_edges_room ON edges(room_id)`,
  `CREATE INDEX IF NOT EXISTS idx_docs_scope ON documents(scope)`,
  `CREATE INDEX IF NOT EXISTS idx_docs_parent ON documents(scope, parent_id)`,
  `CREATE INDEX IF NOT EXISTS idx_attach_scope ON attachment_refs(scope)`,
  `CREATE INDEX IF NOT EXISTS idx_trash_category ON trash_items(category, deleted_at)`,
  `CREATE INDEX IF NOT EXISTS idx_links_dst ON doc_links(dst_doc_id)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(
    doc_id UNINDEXED, scope UNINDEXED, title, body, tokenize = 'unicode61'
  )`,
]

/**
 * AI 运行时事件表（只追加不覆盖，正文与工具结果写入前裁剪长度）。
 *  - ai_runs：一次主会话 run 的生命周期（id 复用 renderer 的 taskId）；
 *  - ai_run_events：应用侧一等事件，LLM transcript 仍归 pi JSONL；
 *  - ai_approvals：变更建议审批记录；
 *  - ai_policy_grants：跨会话生效的工具级授权；
 *  - ai_patch_proposals：未决提案载荷（room_id 是 v3 真源；room_path 仅过渡期兼容列，
 *    供尚未切到 id 的 agent-runtime 生成物重建 runCtx，迭代 2 删除）。
 */
const AI_RUNTIME_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS ai_runs (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    agent_id TEXT,
    model_id TEXT,
    user_text TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    error_code TEXT,
    error_message TEXT,
    usage_json TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS ai_run_events (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    at INTEGER NOT NULL,
    turn_index INTEGER,
    payload_json TEXT NOT NULL,
    UNIQUE(run_id, seq)
  )`,
  `CREATE TABLE IF NOT EXISTS ai_approvals (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'patch',
    status TEXT NOT NULL DEFAULT 'pending',
    request_id TEXT,
    summary_json TEXT,
    selected_op_ids_json TEXT,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS ai_policy_grants (
    key TEXT PRIMARY KEY,
    capability_id TEXT NOT NULL,
    granted_at INTEGER NOT NULL,
    source_session_id TEXT,
    source_run_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS ai_patch_proposals (
    request_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    room_id TEXT,
    room_path TEXT,
    policy_action TEXT,
    policy_mode TEXT,
    approval_keys_json TEXT,
    turn_index INTEGER,
    patch_json TEXT NOT NULL,
    plan_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ai_runs_session ON ai_runs(session_id, started_at)`,
  `CREATE INDEX IF NOT EXISTS idx_ai_run_events_session ON ai_run_events(session_id, at)`,
  `CREATE INDEX IF NOT EXISTS idx_ai_run_events_run ON ai_run_events(run_id, seq)`,
  `CREATE INDEX IF NOT EXISTS idx_ai_approvals_session ON ai_approvals(session_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_ai_policy_grants_time ON ai_policy_grants(granted_at)`,
  `CREATE INDEX IF NOT EXISTS idx_ai_patch_proposals_session ON ai_patch_proposals(session_id, status)`,
]

/** v3 核心表名：建库/迁移后自检，杜绝「版本号到位但表没建全」的半迁移库。 */
const V3_CORE_TABLES = [
  'app_config', 'kbs', 'rooms', 'nodes', 'edges', 'documents', 'attachment_refs',
  'card_assets', 'trash_items', 'doc_links', 'legacy_orphans', 'learning_stats', 'doc_fts',
  'doc_fts_map',
]

function healAiRuntimeTables(database) {
  for (const statement of AI_RUNTIME_STATEMENTS) database.exec(statement)
}

const DOC_FTS_MAP_VERSION = '1'

/**
 * 自愈 doc_fts_map（doc_id ↔ doc_fts.rowid 映射 + 派生索引指纹）。
 * 老 v3 库没有该表：首次打开时按现有 doc_fts 行一次性回填，并写 meta 标记；
 * 之后打开只查一次 meta（微秒级），不再扫描 FTS 虚拟表。
 */
function healDocFtsMap(database) {
  const existed = Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'doc_fts_map'").get())
  const ready = existed
    && database.prepare("SELECT value FROM meta WHERE key = 'doc_fts_map_version'").get()?.value === DOC_FTS_MAP_VERSION
  database.exec(`CREATE TABLE IF NOT EXISTS doc_fts_map (
    doc_id TEXT PRIMARY KEY,
    fts_rowid INTEGER NOT NULL UNIQUE,
    content_hash TEXT,
    fts_hash TEXT,
    links_hash TEXT
  )`)
  if (ready) return
  // 历史库同一 doc_id 若有多条 FTS 行（旧实现按 doc_id 删改，正常不会出现），保留最新一条。
  database.prepare(`DELETE FROM doc_fts WHERE rowid NOT IN (SELECT MAX(rowid) FROM doc_fts GROUP BY doc_id)`).run()
  database.prepare('DELETE FROM doc_fts_map WHERE fts_rowid NOT IN (SELECT rowid FROM doc_fts)').run()
  database.prepare(`INSERT OR IGNORE INTO doc_fts_map(doc_id, fts_rowid)
    SELECT doc_id, rowid FROM doc_fts WHERE doc_id IS NOT NULL AND doc_id <> ''`).run()
  database.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('doc_fts_map_version', ?)").run(DOC_FTS_MAP_VERSION)
}

function assertV3Tables(database) {
  const found = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all()
    .map((row) => String(row.name)))
  for (const table of V3_CORE_TABLES) {
    if (!found.has(table)) throw new Error(`v3 schema 缺少表: ${table}`)
  }
}

function seedMeta(database, options) {
  database.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION))
  const workspaceId = String(options.workspaceId || '').trim() || `ws_${randomUUID().replace(/-/g, '')}`
  database.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('workspace_id', ?)").run(workspaceId)
  database.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('asset_key_namespace', 'path-v1')").run()
}

/** 迁移前用 VACUUM INTO 留一份旧库快照，绝不覆盖已有备份。 */
function backupBeforeMigration(database, backupDir, fromVersion) {
  if (!backupDir) return null
  nodeFs.mkdirSync(backupDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let target = nodePath.join(backupDir, `${stamp}-v${fromVersion}-topomind.db`)
  let seq = 0
  while (nodeFs.existsSync(target)) {
    seq += 1
    target = nodePath.join(backupDir, `${stamp}-v${fromVersion}-${seq}-topomind.db`)
  }
  database.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`)
  return target
}

/**
 * 建表 + 版本迁移。可在空库、已建库上重复调用（幂等）。
 *  - 空库：直接按最新 DDL 建全量表并写 schema_version = 4；
 *  - 旧库（1 / 2）：先备份，再补齐结构并调用 v2→v3、v3→v4 迁移引擎（单事务、失败整体回滚）；
 *  - 旧库（3）：先备份，再重排 documents 元数据列并补 doc_links.ref_count；
 *  - 新库（> 4）：直接抛错，拒绝被旧版本误开破坏数据。
 */
export function createSchema(database, options = {}) {
  for (const statement of COMMON_STATEMENTS) database.exec(statement)
  const originalVersion = Number(database.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value ?? 0)
  if (originalVersion === 0) {
    database.exec('BEGIN IMMEDIATE')
    try {
      for (const statement of SCHEMA_V3_STATEMENTS) database.exec(statement)
      healAiRuntimeTables(database)
      healDocFtsMap(database)
      seedMeta(database, options)
      assertV3Tables(database)
      database.exec('COMMIT')
      return SCHEMA_VERSION
    } catch (error) {
      try { database.exec('ROLLBACK') } catch { /* 回滚失败保留原异常 */ }
      throw error
    }
  }
  if (originalVersion === SCHEMA_VERSION) {
    // 自愈：即使版本号已是最新，也补齐缺失的 AI 运行时表与 FTS 映射（幂等）。
    healAiRuntimeTables(database)
    healDocFtsMap(database)
    return originalVersion
  }
  if (originalVersion > SCHEMA_VERSION) {
    throw new Error(`不支持的 SQLite schema 版本: ${originalVersion}（本程序支持 ${SCHEMA_VERSION}）`)
  }
  // v1 旧库：先把结构补齐到 v2（不动已有行），迁移引擎才能读到全套旧表。
  if (originalVersion === 1) {
    database.exec('BEGIN IMMEDIATE')
    try {
      for (const statement of V2_COMPAT_STATEMENTS) database.exec(statement)
      healAiRuntimeTables(database)
      database.prepare("UPDATE meta SET value = '2' WHERE key = 'schema_version'").run()
      database.exec('COMMIT')
    } catch (error) {
      try { database.exec('ROLLBACK') } catch { /* 回滚失败保留原异常 */ }
      throw error
    }
  }
  backupBeforeMigration(database, options.backupDir, originalVersion)
  if (originalVersion <= 2) {
    // migrateV2ToV3 独占连接、自管 BEGIN/COMMIT 与 foreign_keys 开关，内部失败整体回滚。
    // 它按最新 DDL 建表（documents 元数据列已前置、doc_links 已带 ref_count），
    // 随后的 v3→v4 迁移只负责把 schema_version 推进到 4。
    migrateV2ToV3(database)
  }
  migrateV3ToV4(database)
  // 迁移后补建 AI 运行时表与 FTS 映射（幂等；迁移引擎已在待审提案表里重建 room_id 列）。
  healAiRuntimeTables(database)
  healDocFtsMap(database)
  assertV3Tables(database)
  return SCHEMA_VERSION
}

/** 可进全文索引的纯文本键（每次复用同一集合，避免每个对象分支新建 Set）。 */
export const PLAIN_TEXT_KEYS = new Set(['text', 'content', 'title', 'label', 'name', 'plainText', 'summary'])

const sha256Hex = (text) => createHash('sha256').update(String(text ?? '')).digest('hex')

/** FTS 行指纹：doc_id / node_id / title / body 任一变化都必须重写索引行。 */
function ftsFingerprint(docId, nodeId, title, body) {
  return sha256Hex(JSON.stringify([docId, nodeId, title, body]))
}

/**
 * 增量维护 doc_fts：行指纹未变且索引行仍在时直接跳过；变化时按 rowid 删除旧行再插入
 * （不再用 `WHERE doc_id = ?` 全表扫描 UNINDEXED 列），并同步 doc_fts_map 的 rowid 与指纹。
 * @returns {boolean} 是否重写了 FTS 行
 */
export function syncDocumentFts(database, doc, parsedContent, precomputedBody) {
  const body = precomputedBody !== undefined
    ? precomputedBody
    : (parsedContent === undefined ? extractPlainText(doc.content_json) : collectPlainText(parsedContent))
  const nodeId = doc.node_id ?? ''
  const title = doc.title ?? ''
  const fingerprint = ftsFingerprint(doc.id, nodeId, title, body)
  const map = database.prepare('SELECT fts_rowid, fts_hash FROM doc_fts_map WHERE doc_id = ?').get(doc.id)
  if (map && map.fts_hash === fingerprint
    && database.prepare('SELECT 1 FROM doc_fts WHERE rowid = ?').get(map.fts_rowid)) {
    return false
  }
  // 映射存在：按 rowid 定位（唯一非扫描路径）。映射缺失属冷路径（旧库未回填 / 手工丢失）：
  // 退回按 doc_id 清理，既兼容历史库，也避免遗留旧 FTS 行造成同一 doc_id 重复索引。
  if (map) database.prepare('DELETE FROM doc_fts WHERE rowid = ?').run(map.fts_rowid)
  else database.prepare('DELETE FROM doc_fts WHERE doc_id = ?').run(doc.id)
  const inserted = database.prepare('INSERT INTO doc_fts(doc_id, node_id, title, body) VALUES (?, ?, ?, ?)')
    .run(doc.id, nodeId, title, body)
  database.prepare(`INSERT INTO doc_fts_map(doc_id, fts_rowid, fts_hash) VALUES (?, ?, ?)
    ON CONFLICT(doc_id) DO UPDATE SET fts_rowid = excluded.fts_rowid, fts_hash = excluded.fts_hash`)
    .run(doc.id, Number(inserted.lastInsertRowid), fingerprint)
  return true
}

/** FTS 由正文可随时重建：写入文档时同步维护，不落任何索引文件。 */
export function reindexDocument(database, doc, parsedContent, precomputedBody) {
  return syncDocumentFts(database, doc, parsedContent, precomputedBody)
}

/** 删除文档的 FTS 行与映射：优先按 rowid；映射缺失时退回按 doc_id（兼容未回填的旧库）。 */
export function removeDocumentFts(database, docId) {
  const map = database.prepare('SELECT fts_rowid FROM doc_fts_map WHERE doc_id = ?').get(docId)
  if (map) database.prepare('DELETE FROM doc_fts WHERE rowid = ?').run(map.fts_rowid)
  else database.prepare('DELETE FROM doc_fts WHERE doc_id = ?').run(docId)
  database.prepare('DELETE FROM doc_fts_map WHERE doc_id = ?').run(docId)
}

/**
 * 只收白名单键的纯文本，避免把 id / 颜色 / base64 塞进全文索引。
 *
 * `summary` 是 HTML 卡片（htmlcard）唯一的可搜索文本：卡片本体跑在跨源 iframe 里，
 * 宿主拿不到 DOM，而它的 `html` 字段是 CSS + JS + 标记的混合源码，绝不能进索引
 * （否则搜「div」会命中所有卡片）。因此索引只吃 `summary`，`html` 刻意不在白名单。
 */
export function extractPlainText(contentJson) {
  if (!contentJson) return ''
  let parsed
  try { parsed = typeof contentJson === 'string' ? JSON.parse(contentJson) : contentJson } catch { return '' }
  return collectPlainText(parsed)
}

function collectPlainText(parsed) {
  if (!parsed) return ''
  const parts = []
  const scan = (value, depth) => {
    if (depth > 16 || value == null) return
    if (typeof value === 'string') { parts.push(value); return }
    if (Array.isArray(value)) { value.forEach((item) => scan(item, depth + 1)); return }
    if (typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (typeof child === 'string' && PLAIN_TEXT_KEYS.has(key)) parts.push(child)
        else if (child && typeof child === 'object') scan(child, depth + 1)
      }
    }
  }
  scan(parsed, 0)
  return parts.join(' ').slice(0, 120000)
}
