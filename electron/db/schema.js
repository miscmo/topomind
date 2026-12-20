/**
 * SQLite 唯一真源：schema 单一定义 + 版本迁移。
 *
 * 语义说明（彻底去掉目录语义）：
 *  - `nodes.scope` 是节点的**不可变逻辑作用域标识**，同时是主键与附件命名空间
 *    （assetScope）。它的值恰好长得像旧目录路径，是为了让已上云的 3942 个 COS
 *    对象零搬迁；任何改名/移动/层级调整都不得重算它。
 *  - `rooms.room_key` 是房间的逻辑键，不是文件系统路径；子节点通过
 *    `nodes.room_id` 外键式引用（显式关系代替目录嵌套）。
 *  - `documents.id` = doc_<32hex> 是全库主键；正文存 content_json，
 *    导入型文档的原样字节存 content_bytes，不再有 `_docs/*.json` 文件。
 *  - 附件二进制不入库：`attachment_refs.blob_key` 指向 COS 对象 key。
 *  - `meta.workspace_id` 为将来的多设备同步预留稳定库标识，当前不参与任何逻辑。
 */
import nodeFs from 'node:fs'
import nodePath from 'node:path'
import { randomUUID } from 'node:crypto'

export const SCHEMA_VERSION = 2
/** 本程序仍可直接打开并迁移的最低 schema 版本；inspectDatabase 用它放行待迁移旧库。 */
export const MIN_SCHEMA_VERSION = 1

const BASE_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS app_config (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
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
  `CREATE TABLE IF NOT EXISTS learning_stats (
    date_key TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_nodes_room ON nodes(room_id)`,
  `CREATE INDEX IF NOT EXISTS idx_nodes_kb ON nodes(kb_id)`,
  `CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(room_id, tree_order)`,
  `CREATE INDEX IF NOT EXISTS idx_edges_room ON edges(room_id)`,
  `CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id)`,
  `CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id)`,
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
 * AI 运行时事件表（schema v2，Phase 0）：
 *  - `ai_runs`：一次主会话 run 的生命周期（id 复用 renderer 的 taskId）；
 *  - `ai_run_events`：应用侧一等事件（过程时间线 / 工具 / 审批 / 计划 / 通知），
 *    LLM transcript 仍归 pi JSONL，二者按 `session_id` 关联、由 SessionViewModel 投影；
 *  - `ai_approvals`：变更建议（Patch）审批记录，事件表驱动状态、此表便于按会话查待办。
 * 只追加不覆盖；正文与工具结果在写入前做长度裁剪，避免把整篇文档塞进事件表。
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
  // Phase 2：审批记忆（工具级授权键 tool:<capabilityId>）。与 ai_approvals 分开存：
  // 审批行是「每次提案的一条历史」，这里是「用户显式记住、跨会话生效的授权」，
  // 由 PolicyEngine 的 grantedKeys 消费，可在设置页撤销。仍属 schema v2 增量表
  // （CREATE TABLE IF NOT EXISTS 幂等，v2 自愈与 v1→v2 迁移都会补建）。
  `CREATE TABLE IF NOT EXISTS ai_policy_grants (
    key TEXT PRIMARY KEY,
    capability_id TEXT NOT NULL,
    granted_at INTEGER NOT NULL,
    source_session_id TEXT,
    source_run_id TEXT
  )`,
  // Phase 2（②）：Patch 提案持久化（requestId → patch / plan / 策略快照）。
  // 让未决提案跨 run dispose 与进程重启保留：重启后仍可人工审批提交，不再随内存
  // pendingPatches 一起丢失；与 ai_approvals 通过 request_id 关联（审批行记状态，
  // 本表存可提交载荷）。仍属 schema v2 增量表（CREATE TABLE IF NOT EXISTS 幂等，
  // v2 自愈与 v1→v2 迁移都会补建）。
  `CREATE TABLE IF NOT EXISTS ai_patch_proposals (
    request_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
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

const MIGRATIONS = [
  { from: 1, to: 2, apply: (database) => { for (const statement of AI_RUNTIME_STATEMENTS) database.exec(statement) } },
]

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
 *  - 空库：直接按最新版建全量表并把 schema_version 记为 SCHEMA_VERSION；
 *  - 旧库（1）：先备份再顺序执行迁移（幂等：全部 CREATE TABLE IF NOT EXISTS），成功后更新版本；
 *  - 新库（> SCHEMA_VERSION）：直接抛错，拒绝被旧版本误开破坏数据。
 */
export function createSchema(database, options = {}) {
  for (const statement of BASE_STATEMENTS) database.exec(statement)
  const version = Number(database.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value ?? 0)
  if (version === 0) {
    database.exec('BEGIN IMMEDIATE')
    try {
      for (const statement of AI_RUNTIME_STATEMENTS) database.exec(statement)
      database.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION))
      const workspaceId = String(options.workspaceId || '').trim() || `ws_${randomUUID().replace(/-/g, '')}`
      database.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('workspace_id', ?)").run(workspaceId)
      database.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('asset_key_namespace', 'path-v1')").run()
      database.exec('COMMIT')
      return SCHEMA_VERSION
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }
  }
  if (version === SCHEMA_VERSION) {
    // 自愈：即使版本号已是最新，也补齐缺失的 AI 运行时表（幂等）。
    for (const statement of AI_RUNTIME_STATEMENTS) database.exec(statement)
    return version
  }
  if (version > SCHEMA_VERSION) {
    throw new Error(`不支持的 SQLite schema 版本: ${version}（本程序支持 ${SCHEMA_VERSION}）`)
  }
  backupBeforeMigration(database, options.backupDir, version)
  database.exec('BEGIN IMMEDIATE')
  try {
    let current = version
    for (const migration of MIGRATIONS) {
      if (current !== migration.from) continue
      migration.apply(database)
      current = migration.to
    }
    if (current !== SCHEMA_VERSION) {
      throw new Error(`缺少 SQLite schema 迁移路径: ${version} → ${SCHEMA_VERSION}`)
    }
    database.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION))
    database.exec('COMMIT')
    return SCHEMA_VERSION
  } catch (error) {
    try { database.exec('ROLLBACK') } catch { /* 回滚失败保留原异常 */ }
    throw error
  }
}

/** 可进全文索引的纯文本键（每次复用同一集合，避免每个对象分支新建 Set）。 */
const PLAIN_TEXT_KEYS = new Set(['text', 'content', 'title', 'label', 'name', 'plainText', 'summary'])

/** FTS 由正文可随时重建：写入文档时同步维护，不落任何索引文件。 */
export function reindexDocument(database, doc, parsedContent) {
  database.prepare('DELETE FROM doc_fts WHERE doc_id = ?').run(doc.id)
  const body = parsedContent === undefined ? extractPlainText(doc.content_json) : collectPlainText(parsedContent)
  database.prepare('INSERT INTO doc_fts(doc_id, scope, title, body) VALUES (?, ?, ?, ?)')
    .run(doc.id, doc.scope ?? '', doc.title ?? '', body)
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
