/**
 * v3 → v4：文档表物理布局重排（元数据列前置）+ doc_links.ref_count 物化列。
 *
 * 为什么需要：SQLite 行记录读取「大字段（content_json / content_bytes）之后」的列
 * 需要跨越溢出页。旧 v3 把 deleted_at / legacy_scope 放在正文之后，导致任何元数据
 * 查询（反链、清单、搜索目录、摘要）都要触碰整篇正文——200 篇 170KB 文档实测
 * 元数据查询 27–43ms，前置后 0.1–0.3ms（约 100 倍）。本迁移只重排物理列顺序，
 * 不改任何逻辑字段、不改正文、不删除数据；写侧同时新增 doc_links.ref_count
 * （旧行保持 NULL，查询时按需从正文回填，保证与旧实现逐字段一致）。
 *
 * 安全约束：单事务、迁移前后校验行数与正文长度、PRAGMA foreign_key_check；
 * 失败整体回滚，schema_version 保持 3。调用方（createSchema）负责迁移前 VACUUM INTO 备份。
 */

const DOCUMENTS_V4_DDL = `CREATE TABLE documents_v4 (
  id TEXT PRIMARY KEY,
  node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
  legacy_scope TEXT,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  parent_id TEXT REFERENCES documents_v4(id) ON DELETE SET NULL,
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
)`

const DOCUMENTS_V4_COLUMNS = [
  'id', 'node_id', 'legacy_scope', 'type', 'title', 'parent_id', 'sort_order',
  'icon', 'color', 'font_size', 'font_weight', 'font_style', 'version',
  'created_at', 'updated_at', 'original_parent_id', 'original_document_id',
  'deleted_at', 'content_json', 'content_bytes', 'mime', 'source_name',
]

const DOCUMENTS_V4_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_docs_node ON documents(node_id)',
  'CREATE INDEX IF NOT EXISTS idx_docs_parent ON documents(node_id, parent_id)',
  'CREATE INDEX IF NOT EXISTS idx_docs_legacy_scope ON documents(legacy_scope)',
  'CREATE INDEX IF NOT EXISTS idx_docs_orphan ON documents(id) WHERE node_id IS NULL',
  'CREATE INDEX IF NOT EXISTS idx_docs_live_node ON documents(node_id) WHERE deleted_at IS NULL',
]

/**
 * @param {any} database node:sqlite DatabaseSync
 * @returns {{ reordered: boolean, documents: number, refCountColumnAdded: boolean }}
 */
export function migrateV3ToV4(database) {
  if (database.isTransaction) throw new Error('migrateV3ToV4 不能在已有事务中调用')
  /** @type {(sql: string, ...params: any[]) => any} */
  const get = (sql, ...params) => database.prepare(sql).get(...params)
  const version = Number(get("SELECT value FROM meta WHERE key = 'schema_version'")?.value ?? 0)
  if (version !== 3) throw new Error(`migrateV3ToV4 需要 schema_version = 3（当前 ${version}）`)

  const docColumns = database.prepare("PRAGMA table_info('documents')").all().map((/** @type {any} */ row) => String(row.name))
  if (!docColumns.length) throw new Error('migrateV3ToV4：documents 表不存在')
  for (const column of DOCUMENTS_V4_COLUMNS) {
    if (!docColumns.includes(column)) throw new Error(`migrateV3ToV4：documents 缺少列 ${column}`)
  }
  const contentIndex = docColumns.indexOf('content_json')
  const deletedIndex = docColumns.indexOf('deleted_at')
  const legacyIndex = docColumns.indexOf('legacy_scope')
  const layoutOk = deletedIndex >= 0 && legacyIndex >= 0 && deletedIndex < contentIndex && legacyIndex < contentIndex

  const linkColumns = database.prepare("PRAGMA table_info('doc_links')").all().map((/** @type {any} */ row) => String(row.name))
  if (!linkColumns.length) throw new Error('migrateV3ToV4：doc_links 表不存在')
  const refCountColumnAdded = !linkColumns.includes('ref_count')

  const fkWasOn = Number(get('PRAGMA foreign_keys')?.foreign_keys ?? 0) === 1
  database.exec('PRAGMA foreign_keys = OFF')
  database.exec('BEGIN IMMEDIATE')
  let documents
  try {
    if (refCountColumnAdded) {
      database.exec('ALTER TABLE doc_links ADD COLUMN ref_count INTEGER')
    }
    if (!layoutOk) {
      const before = get('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(content_json)), 0) AS bytes FROM documents')
      database.exec(DOCUMENTS_V4_DDL)
      const columnList = DOCUMENTS_V4_COLUMNS.join(', ')
      database.exec(`INSERT INTO documents_v4 (${columnList}) SELECT ${columnList} FROM documents`)
      database.exec('DROP TABLE documents')
      database.exec('ALTER TABLE documents_v4 RENAME TO documents')
      for (const statement of DOCUMENTS_V4_INDEXES) database.exec(statement)
      const after = get('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(content_json)), 0) AS bytes FROM documents')
      if (Number(after?.n ?? -1) !== Number(before?.n ?? -2)
        || Number(after?.bytes ?? -1) !== Number(before?.bytes ?? -2)) {
        throw new Error('migrateV3ToV4：重排后 documents 行数或正文长度不一致')
      }
    } else {
      // 新建库（或已按 v4 列顺序建表的库）：补齐索引即可。
      for (const statement of DOCUMENTS_V4_INDEXES) database.exec(statement)
    }
    documents = Number(get('SELECT COUNT(*) AS n FROM documents')?.n ?? 0)
    const fkErrors = database.prepare('PRAGMA foreign_key_check').all()
    if (fkErrors.length) {
      throw new Error(`migrateV3ToV4 外键校验失败（${fkErrors.length} 条）: ${JSON.stringify(fkErrors.slice(0, 3))}`)
    }
    database.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '4')").run()
    database.exec('COMMIT')
    return { reordered: !layoutOk, documents, refCountColumnAdded }
  } catch (error) {
    try { database.exec('ROLLBACK') } catch { /* 保留原始异常 */ }
    throw error
  } finally {
    if (fkWasOn) database.exec('PRAGMA foreign_keys = ON')
  }
}
