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
import { randomUUID } from 'node:crypto'

export const SCHEMA_VERSION = 1

const STATEMENTS = [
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

/** 建表 + 版本登记。可在空库、已建库上重复调用（幂等）。 */
export function createSchema(database, options = {}) {
  for (const statement of STATEMENTS) database.exec(statement)
  const version = Number(database.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value ?? 0)
  if (version === 0) {
    database.exec('BEGIN IMMEDIATE')
    try {
      database.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION))
      const workspaceId = String(options.workspaceId || '').trim() || `ws_${randomUUID().replace(/-/g, '')}`
      database.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('workspace_id', ?)").run(workspaceId)
      database.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('asset_key_namespace', 'path-v1')").run()
      database.exec('COMMIT')
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }
  } else if (version !== SCHEMA_VERSION) {
    throw new Error(`不支持的 SQLite schema 版本: ${version}（本程序支持 ${SCHEMA_VERSION}）`)
  }
  return version || SCHEMA_VERSION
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
