/**
 * SQLite 单一真源 schema v3：纯 ID 模型 DDL（表名即最终名，无临时后缀）。
 *
 * 设计真源：docs/design/db-v3-pure-id.md §4。
 *  - kbs.id / rooms.id 为 uuid；nodes.id 沿用 node_id（card-…）；documents.id 沿用 doc_<hex>。
 *  - 房间层级只由 rooms.parent_node_id → nodes.id 表达（NULL = 知识库根房间）。
 *  - 所有跨表关系由真外键约束；legacy_* 列只作迁移审计，v4 删除。
 *  - 附件 COS key 存 attachment_refs.blob_key（旧 path-v1 原样），不再由代码拼接。
 */

export const SCHEMA_V3_STATEMENTS = [
  `CREATE TABLE kbs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    deleted_at INTEGER,
    legacy_id TEXT
  )`,
  `CREATE UNIQUE INDEX uq_kbs_legacy ON kbs(legacy_id) WHERE legacy_id IS NOT NULL`,

  `CREATE TABLE rooms (
    id TEXT PRIMARY KEY,
    kb_id TEXT NOT NULL REFERENCES kbs(id) ON DELETE RESTRICT,
    parent_node_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
    zoom REAL,
    pan_x REAL,
    pan_y REAL,
    grid_json TEXT,
    groups_json TEXT,
    extra_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    legacy_room_key TEXT,
    UNIQUE (parent_node_id)
  )`,
  `CREATE UNIQUE INDEX uq_rooms_kb_root ON rooms(kb_id) WHERE parent_node_id IS NULL`,
  `CREATE INDEX idx_rooms_kb ON rooms(kb_id)`,
  `CREATE INDEX idx_rooms_legacy_key ON rooms(legacy_room_key)`,

  `CREATE TABLE nodes (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE RESTRICT,
    kb_id TEXT NOT NULL REFERENCES kbs(id) ON DELETE RESTRICT,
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
    deleted_at INTEGER,
    legacy_scope TEXT
  )`,
  `CREATE INDEX idx_nodes_room ON nodes(room_id)`,
  `CREATE INDEX idx_nodes_tree ON nodes(room_id, tree_order)`,
  `CREATE INDEX idx_nodes_kb ON nodes(kb_id)`,
  `CREATE INDEX idx_nodes_legacy_scope ON nodes(legacy_scope)`,

  `CREATE TABLE edges (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    source_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    target_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    relation TEXT,
    relation_label TEXT,
    weight TEXT,
    styles_json TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX idx_edges_room ON edges(room_id)`,
  `CREATE INDEX idx_edges_source ON edges(source_id)`,
  `CREATE INDEX idx_edges_target ON edges(target_id)`,

  // 列顺序是物理布局契约：所有元数据列必须排在 content_json / content_bytes 之前。
  // SQLite 行记录读取「大字段之后」的列需要跨越溢出页；旧布局把 deleted_at /
  // legacy_scope 放在正文之后，导致任何元数据查询都要读整篇正文（200 篇 170KB
  // 文档实测 27–43ms，前置后 0.1–0.3ms）。v4 迁移会把旧库重排到这一顺序。
  `CREATE TABLE documents (
    id TEXT PRIMARY KEY,
    node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
    legacy_scope TEXT,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    parent_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
    sort_order REAL NOT NULL DEFAULT 0,
    icon TEXT,
    color TEXT,
    font_size REAL,
    font_weight TEXT,
    font_style TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    original_parent_id TEXT,
    original_document_id TEXT,
    deleted_at INTEGER,
    content_json TEXT,
    content_bytes BLOB,
    mime TEXT,
    source_name TEXT
  )`,
  `CREATE INDEX idx_docs_node ON documents(node_id)`,
  `CREATE INDEX idx_docs_parent ON documents(node_id, parent_id)`,
  `CREATE INDEX idx_docs_legacy_scope ON documents(legacy_scope)`,
  `CREATE INDEX idx_docs_orphan ON documents(id) WHERE node_id IS NULL`,
  `CREATE INDEX idx_docs_live_node ON documents(node_id) WHERE deleted_at IS NULL`,

  `CREATE TABLE attachment_refs (
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    ref TEXT NOT NULL,
    blob_key TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    mime TEXT,
    sha256 TEXT,
    mtime INTEGER NOT NULL DEFAULT 0,
    deleted_at INTEGER,
    legacy_scope TEXT,
    PRIMARY KEY (node_id, ref)
  )`,
  `CREATE INDEX idx_attach_node ON attachment_refs(node_id)`,
  `CREATE INDEX idx_attach_blob ON attachment_refs(blob_key)`,

  `CREATE TABLE card_assets (
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    rel TEXT NOT NULL,
    blob_key TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    mime TEXT,
    sha256 TEXT,
    mtime INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    deleted_at INTEGER,
    legacy_scope TEXT,
    PRIMARY KEY (node_id, rel)
  )`,
  `CREATE INDEX idx_card_assets_node ON card_assets(node_id)`,

  `CREATE TABLE trash_items (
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
    restored_at INTEGER,
    legacy_scope TEXT
  )`,
  `CREATE INDEX idx_trash_category ON trash_items(category, deleted_at)`,

  `CREATE TABLE doc_links (
    src_doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    dst_doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'inline',
    -- 写侧从正文解析时物化的目标引用次数；旧库为 NULL 时按需从正文回填，
    -- 避免每次打开「引用关系」都重新解析全部来源文档的正文。
    ref_count INTEGER,
    PRIMARY KEY (src_doc_id, dst_doc_id, kind)
  )`,
  `CREATE INDEX idx_links_dst ON doc_links(dst_doc_id)`,

  `CREATE TABLE legacy_orphans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    legacy_scope TEXT NOT NULL,
    ref_id TEXT,
    blob_key TEXT,
    note TEXT,
    src_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX idx_legacy_orphans_kind ON legacy_orphans(kind, legacy_scope)`,

  `CREATE VIRTUAL TABLE doc_fts USING fts5(
    doc_id UNINDEXED, node_id UNINDEXED, title, body, tokenize = 'unicode61'
  )`,
  // 派生索引状态：doc_id ↔ doc_fts.rowid 映射，以及写路径判断是否需要重建的指纹。
  // 映射存在的原因：FTS5 按 UNINDEXED 列 doc_id 删除是全表扫描，按 rowid 删除才是索引定位。
  `CREATE TABLE doc_fts_map (
    doc_id TEXT PRIMARY KEY,
    fts_rowid INTEGER NOT NULL UNIQUE,
    content_hash TEXT,
    fts_hash TEXT,
    links_hash TEXT
  )`,
]
