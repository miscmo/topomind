/**
 * SQLite 唯一真源核心门禁（v3 纯 ID 模型）：真跑仓储层（不用 Electron、不用 COS 凭证）。
 *
 * 覆盖：建库 / schema v3 / 事务 / 图往返 / 文档 / 配置 / 回收站 / FTS /
 * 纯 ID 归属（无路径串列）/ 备份与完整性 / AI 索引派生视图。
 * 过渡期：外部仍传逻辑路径串，门禁断言的是解析后的 id 与派生路径，不再断言路径列。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createRepository } from '../electron/db/repository.js'
import { createDocumentRepository } from '../electron/db/documents.js'
import { createAttachmentRepository } from '../electron/db/attachments.js'
import { createAiIndexVirtualFs } from '../electron/db/ai-index-view.js'
import { createAiIndexService } from '../electron/services/ai-index-service.js'
import { closeAllDatabases, inspectDatabase, backupDatabase } from '../electron/db/connection.js'
import { cardTreeKey } from '../electron/services/unified-document-tree-service.js'
import { graphMetaComparisonKey } from '../electron/services/graph-meta-service.js'
import { SCHEMA_VERSION, extractPlainText } from '../electron/db/schema.js'
import { collectDocumentIndexSignals } from '../electron/db/util.js'
import { collectDocumentLinkTargets } from '../electron/services/document-id-service.js'

// 单次遍历索引信号必须与原先「FTS 纯文本 + 双链目标」两次遍历逐字段一致。
{
  const deepLeaf = { type: 'docLink', props: { docId: ' doc_deep ', title: ' 深层引用 ' } }
  let deep = deepLeaf
  for (let i = 0; i < 18; i += 1) deep = { title: `层${i}`, children: [deep, `arr-${i}`] }
  const signalFixture = {
    title: '根标题',
    content: '根正文',
    blocks: [
      { type: 'paragraph', content: [{ type: 'text', text: '正文片段' }, { type: 'docLink', props: { docId: 'doc_a', title: ' A ' } }] },
      { type: 'columnList', children: [[{ type: 'docLink', props: { docId: 'doc_a' } }, { type: 'docLink', props: { docId: 'doc_b', title: 'B' } }]] },
      deep,
    ],
    extra: { ignoredKey: '不入正文', summary: '摘要' },
  }
  const signals = collectDocumentIndexSignals(signalFixture)
  assert.equal(signals.body, extractPlainText(signalFixture), '合并遍历的 FTS 纯文本必须与 collectPlainText 完全一致')
  assert.deepEqual(signals.targets, collectDocumentLinkTargets(signalFixture), '合并遍历的双链目标计数/标题快照必须与 collectDocumentLinkTargets 完全一致')
  assert.equal(signals.targets.doc_a.count, 2)
  assert.equal(signals.targets.doc_deep.title, '深层引用')
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-db-core-'))
const WORK = path.join(ROOT, 'workdir')
const results = []
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`PASS  ${name}`) }
  catch (error) { results.push({ name, ok: false, error: error.message }); console.log(`FAIL  ${name} → ${error.message}`) }
}

// 内存字节仓替身：COS 接口的 5 项能力，key 逐字节记录以便断言 v3 key 规则。
const blobs = new Map()
const keys = []
const storage = {
  driver: 'cos',
  async upload(key, data) { blobs.set(key, Buffer.from(data)); keys.push(key); return { key, size: Buffer.from(data).length } },
  async download(key) { if (!blobs.has(key)) { const e = new Error('not found'); e.code = 'NOT_FOUND'; throw e } return blobs.get(key) },
  async remove(key) { blobs.delete(key) },
  async exists(key) { return blobs.has(key) },
  async getAccessUrl(key) { return `local-file://cache/${key}` },
  async list(prefix) { return Array.from(blobs.keys()).filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: blobs.get(key).length, lastModified: Date.now() })) },
  invalidate() {},
}

const core = createRepository({
  getStorage: () => storage,
  shell: {},
  showDialog: async () => [],
})
const docs = createDocumentRepository(core)
const attachments = createAttachmentRepository(core)
Object.assign(core, {
  restoreDocument: docs.restoreTrashDocument,
  restoreAttachment: attachments.restoreTrashAttachmentById,
  showDialog: async () => [],
})

/** v3：图写入前确保逻辑路径首段的知识库已建（房间挂在 kb / 节点下）。 */
function ensureKb(work, roomPath) {
  const head = String(roomPath).split('/')[0]
  if (head && head !== '__ROOT__' && !core.listKBs(work).some((kb) => kb.name === head)) {
    core.createKbsDir(work, head)
  }
}
function setMeta(work, roomPath, meta) {
  ensureKb(work, roomPath)
  return core.setGraphMeta(work, roomPath, meta)
}
const roomIdOf = (work, roomPath) => core.resolveRoomId(work, roomPath, false)
const nodeRow = (work, id) => core.db(work).prepare('SELECT * FROM nodes WHERE id = ? AND deleted_at IS NULL').get(id)
const liveNodeCount = (work, roomId) => core.db(work).prepare('SELECT COUNT(*) n FROM nodes WHERE room_id = ? AND deleted_at IS NULL').get(roomId).n

await check('createWorkDir 建立 SQLite v3 知识库且不含 kbs 目录', () => {
  const result = core.createWorkDir(WORK)
  assert.equal(result.valid, true)
  assert.ok(fs.existsSync(path.join(WORK, 'topomind.db')))
  assert.ok(!fs.existsSync(path.join(WORK, 'kbs')), '不允许再建 kbs 目录树')
  assert.equal(inspectDatabase(WORK).valid, true)
  assert.equal(SCHEMA_VERSION, 4)
  assert.equal(core.db(WORK).prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value, '4')
  const tables = core.db(WORK).prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
  for (const t of ['card_assets', 'legacy_orphans']) assert.ok(tables.includes(t), `v3 缺少表 ${t}`)
  const docColumns = core.db(WORK).prepare("PRAGMA table_info('documents')").all().map((row) => row.name)
  assert.ok(docColumns.indexOf('deleted_at') < docColumns.indexOf('content_json'), 'documents 元数据列必须排在正文之前')
  assert.ok(docColumns.indexOf('legacy_scope') < docColumns.indexOf('content_json'), 'legacy_scope 必须排在正文之前')
  assert.ok(!docColumns.includes('content_json') || docColumns.indexOf('content_json') > docColumns.indexOf('original_document_id'))
  assert.ok(core.db(WORK).prepare("PRAGMA table_info('doc_links')").all().some((row) => row.name === 'ref_count'), 'doc_links 必须带物化引用计数列')
})

await check('isValidWorkDir 以 SQLite 为准', () => {
  assert.equal(core.isValidWorkDir(WORK).valid, true)
  assert.equal(core.isValidWorkDir(path.join(ROOT, 'missing')).valid, false)
})

await check('知识库 / 图写入与读取走 SQL，往返无损', () => {
  core.createKbsDir(WORK, '计算机')
  assert.deepEqual(core.listKBs(WORK), [{ name: '计算机' }])
  const kb = core.db(WORK).prepare('SELECT id, legacy_id FROM kbs WHERE name = ?').get('计算机')
  assert.match(kb.id, /^kb_[0-9a-f]{32}$/, 'v3 kbs.id 必须是 uuid')
  assert.equal(kb.legacy_id, null, '新建 KB 无 legacy_id')
  const root = core.db(WORK).prepare('SELECT id, kb_id, parent_node_id FROM rooms WHERE kb_id = ?').get(kb.id)
  assert.match(root.id, /^room_[0-9a-f]{32}$/, 'v3 rooms.id 必须是 uuid')
  assert.equal(root.parent_node_id, null, 'KB 根房间 parent_node_id 为 NULL')
  const meta = {
    children: {
      'card-a': { name: '节点A', kind: 'knowledge', x: 32, y: 64, width: 4, height: 3,
        widthMode: 'manual', templateId: 'tpl-1', groupId: 'grp-1', primaryDocumentId: 'doc_1', treeOrder: 1 },
      'card-b': { name: '节点B', emojis: ['🧠'], container: { kind: 'cardspec' } },
    },
    edges: [{ id: 'e1', source: 'card-a', target: 'card-b', relation: 'subordinate', weight: 'major', lineMode: 'curve', arrow: true }],
    zoom: 1.25, pan: { x: -100, y: -50 }, grid: { width: 32, height: 32 },
    groups: { 'grp-1': { id: 'grp-1', x: 0, y: 0, width: 4, height: 3 } },
  }
  core.setGraphMeta(WORK, '计算机', meta)
  const read = core.getGraphMeta(WORK, '计算机')
  assert.deepEqual(graphMetaComparisonKey(meta), graphMetaComparisonKey(read), '图往返必须逐字段一致')
  assert.deepEqual(core.readCardChildren(WORK, '计算机')['card-a'], meta.children['card-a'])
  const row = core.db(WORK).prepare('SELECT id, room_id, kb_id, template_id, group_id, legacy_scope FROM nodes WHERE id = ?').get('card-a')
  assert.equal(row.id, 'card-a', 'nodes.id 沿用旧 node_id')
  assert.equal(row.room_id, root.id, '节点归属根房间 id')
  assert.equal(row.kb_id, kb.id, '节点 kb_id 是真外键')
  assert.equal(row.legacy_scope, null, 'v3 新节点不写路径串审计列')
  assert.equal(row.template_id, 'tpl-1')
  assert.equal(row.group_id, 'grp-1')
  const edge = core.db(WORK).prepare('SELECT * FROM edges WHERE id = ?').get('e1')
  assert.equal(edge.room_id, root.id)
  assert.equal(edge.source_id, 'card-a')
  assert.equal(edge.target_id, 'card-b')
})

await check('节点摘要 / 房间目标由 SQL 聚合得到', () => {
  const summaries = core.readRoomNodeSummaries(WORK, ['计算机'])
  assert.equal(summaries['计算机'].childCount, 2)
  const targets = core.listRoomNodeTargets(WORK)
  assert.ok(targets.some((t) => t.isRoot && t.path === '计算机'))
  assert.ok(targets.some((t) => t.path === '计算机/card-a'))
})

await check('配置唯一真源是 app_config 表，不混入文件主进程独占段', async () => {
  const patched = await core.patchAppConfig(WORK, { roomZoomModes: { 计算机: 'normal' }, defaultNodeSize: { width: 4 }, storage: { driver: 'cos' } })
  assert.deepEqual(patched.roomZoomModes, { 计算机: 'normal' })
  assert.equal(patched.storage, undefined, 'storage 段不得从 _config.json 混进应用配置')
  assert.equal(core.db(WORK).prepare('SELECT value_json FROM app_config WHERE key = ?').get('defaultNodeSize')?.value_json, '{"width":4}')
  assert.equal(core.db(WORK).prepare('SELECT 1 FROM app_config WHERE key = ?').get('storage'), undefined)
})

await check('文档 CRUD + FTS + 双链全部在库内', async () => {
  const item = await docs.createTopoDocument(WORK, '计算机/card-a', { type: 'smart', title: '笔记一' })
  assert.match(item.id, /^doc_[0-9a-f]{32}$/)
  // v3 doc_links 是真外键：正文里引用的目标必须先有文档行，才能落进派生表。
  const stamp = Date.now()
  core.db(WORK).prepare(`INSERT INTO documents(id, node_id, legacy_scope, type, title, sort_order, version, created_at, updated_at, content_json)
    VALUES ('doc_target', 'card-b', NULL, 'smart', '链接目标', 99, 1, ?, ?, '{}')`).run(stamp, stamp)
  await docs.writeTopoDocument(WORK, '计算机/card-a', item.id, {
    schema: 'topomind.smart-document', version: 1, title: '笔记一',
    blocks: [{ id: 'b1', type: 'paragraph', content: [{ type: 'text', text: '向量数据库 与 拓扑' }] },
      { id: 'b2', type: 'docLink', props: { docId: 'doc_target' } },
      { id: 'b3', type: 'docLink', props: { docId: 'doc_target' } }],
  })
  const content = await docs.readTopoDocument(WORK, '计算机/card-a', item.id)
  assert.equal(content.blocks.length, 3)
  assert.equal(content.id, item.id)
  const docRow = core.db(WORK).prepare('SELECT node_id, legacy_scope FROM documents WHERE id = ?').get(item.id)
  assert.equal(docRow.node_id, 'card-a', '文档按 node_id 归属，无 scope 列')
  assert.equal(docRow.legacy_scope, null)
  const fts = core.db(WORK).prepare('SELECT doc_id, node_id FROM doc_fts WHERE doc_fts MATCH ?').all('拓扑')
  assert.equal(fts.length, 1)
  assert.equal(fts[0].node_id, 'card-a', 'doc_fts.node_id 是纯 ID')
  assert.equal(core.db(WORK).prepare('SELECT dst_doc_id, ref_count FROM doc_links WHERE src_doc_id = ?').get(item.id)?.dst_doc_id, 'doc_target')
  assert.equal(core.db(WORK).prepare('SELECT ref_count FROM doc_links WHERE src_doc_id = ? AND dst_doc_id = ?').get(item.id, 'doc_target').ref_count, 2, 'doc_links 必须物化引用次数')
  {
    const { createHash } = await import('node:crypto')
    const hashRow = core.db(WORK).prepare(`SELECT m.content_hash, d.content_json
      FROM doc_fts_map m JOIN documents d ON d.id = m.doc_id WHERE m.doc_id = ?`).get(item.id)
    assert.equal(hashRow.content_hash, createHash('sha256').update(hashRow.content_json).digest('hex'),
      'writeTopoDocument 复用的 content_hash 必须与落盘正文一致')
  }
  assert.equal(core.listDocumentBacklinks(WORK, 'doc_target')[0].docId, item.id)
  const backlink = core.listDocumentBacklinks(WORK, 'doc_target')[0]
  assert.equal(backlink.references, 2, '同一来源文档引用两次必须返回 2')
  assert.ok(backlink.breadcrumb && backlink.nodeName)
  // 旧库 NULL 兼容：清空 ref_count 后首次查询按正文回填，返回值与旧 referencesIn 一致。
  core.db(WORK).prepare('UPDATE doc_links SET ref_count = NULL WHERE src_doc_id = ? AND dst_doc_id = ?').run(item.id, 'doc_target')
  const fallbackBacklink = core.listDocumentBacklinks(WORK, 'doc_target')[0]
  assert.equal(fallbackBacklink.references, 2, 'NULL ref_count 必须回退正文解析')
  assert.equal(core.db(WORK).prepare('SELECT ref_count FROM doc_links WHERE src_doc_id = ? AND dst_doc_id = ?').get(item.id, 'doc_target').ref_count, 2, '回退解析后必须回填 ref_count')
  const relations = core.listDocumentRelations(WORK, item.id, true)
  assert.ok(Array.isArray(relations.incoming) && Array.isArray(relations.outgoing))
  assert.equal(relations.outgoing[0].docId, 'doc_target')
  assert.ok(relations.parsed > 0)
  assert.equal(core.listDocumentRelations(WORK, item.id, false).parsed, 0)
  assert.ok((await core.listDocumentCandidates(WORK)).some((c) => c.docId === item.id))
  assert.ok((await core.searchUnifiedDocuments(WORK, '拓扑')).length >= 1)
  assert.ok((await core.listUnifiedTreeLevel(WORK, 'root')).nodes.length >= 1)
  const resolution = core.resolveDocumentById(WORK, item.id)
  assert.equal(resolution.status, 'ok')
  assert.equal(resolution.cardPath, '计算机/card-a')
  assert.ok(resolution.sourceLabel)
  assert.equal(core.resolveDocumentById(WORK, 'doc_missing').status, 'missing')
  {
    const batchIds = [item.id, 'doc_target', 'doc_missing', '', item.id]
    assert.deepEqual(core.resolveDocumentsByIds(WORK, batchIds), batchIds.map((id) => core.resolveDocumentById(WORK, id)),
      '批量 resolveDocumentsByIds 必须与逐条 resolveDocumentById 结果逐字段一致（含缺失/空/重复 id）')
    assert.deepEqual(core.resolveDocumentsByIds(WORK, []), [], '空批量返回空数组')
  }
})

await check('统一树按 SQLite 视图保留房间/从属层级与节点内文档路径', async () => {
  const TREEWORK = path.join(ROOT, 'treework')
  core.createWorkDir(TREEWORK)
  core.createKbsDir(TREEWORK, '树库')
  core.setGraphMeta(TREEWORK, '树库', {
    children: { 'card-parent': { name: '父节点', x: 0, y: 0 }, 'card-child': { name: '子节点', x: 200, y: 0 } },
    edges: [{ id: 'e-sub', source: 'card-parent', target: 'card-child', relation: 'subordinate' }],
  })
  const parent = await docs.createTopoDocument(TREEWORK, '树库/card-child', { type: 'smart', title: '父文档' })
  const child = await docs.createTopoDocument(TREEWORK, '树库/card-child', { type: 'smart', title: '子文档', parentId: parent.id })
  const root = core.listUnifiedTreeLevel(TREEWORK, 'root')
  assert.ok(root.nodes.some((node) => node.cardPath === '树库'))
  const level = core.listUnifiedTreeLevel(TREEWORK, cardTreeKey('树库'))
  assert.ok(level.nodes.some((node) => node.origin === 'subordinate' || node.origin === 'path'),
    JSON.stringify(level.nodes.map((node) => [node.label, node.origin])))
  const nested = core.listUnifiedTreeLevel(TREEWORK, cardTreeKey('树库/card-child'))
  assert.ok(nested.nodes.some((node) => node.kind === 'document' && node.candidate?.docId === parent.id))
  assert.ok(core.listDocumentCandidates(TREEWORK).some((item) => item.docId === child.id && item.documentPathLabel))
  assert.ok(core.resolveUnifiedDocumentPath(TREEWORK, child.id).length >= 2)
  const hit = core.searchUnifiedDocuments(TREEWORK, '子文档')
  assert.ok(hit.some((item) => item.docId === child.id && item.documentPathLabel))
})

await check('文档删除 → 回收站 → 恢复', async () => {
  const item = (await docs.listTopoDocuments(WORK, '计算机/card-a'))[0]
  await docs.deleteTopoDocument(WORK, '计算机/card-a', item.id)
  assert.equal((await docs.listTopoDocuments(WORK, '计算机/card-a')).length, 0)
  const trash = await docs.listTrashTopoDocuments(WORK, '计算机/card-a')
  assert.equal(trash.length, 1)
  const restored = await docs.restoreTrashTopoDocument(WORK, '计算机/card-a', trash[0].trashName)
  assert.equal(restored.id, item.id)
  assert.equal((await docs.listTopoDocuments(WORK, '计算机/card-a')).length, 1)
})

await check('导入型文档：原样字节 + 只读 + 导出字节一致', async () => {
  const source = path.join(ROOT, 'probe.html')
  fs.writeFileSync(source, '<!doctype html><html><body>HTML 导入探针</body></html>', 'utf8')
  const imported = await docs.importLocalDocuments(WORK, '计算机/card-a', { type: 'html', parentId: null, sourcePaths: [source] })
  assert.equal(imported.length, 1)
  assert.equal(imported[0].title, 'probe')
  const view = await docs.readImportedDocument(WORK, '计算机/card-a', imported[0].id)
  assert.equal(view.missing, false)
  assert.ok(view.url.startsWith('local-file://tm-db/'))
  assert.throws(() => docs.writeTopoDocument(WORK, '计算机/card-a', imported[0].id, { blocks: [] }), /只读/)
  const exported = await docs.exportTopoDocument(WORK, '计算机/card-a', imported[0].id)
  assert.equal(Buffer.from(exported.contentBase64, 'base64').toString('utf8'), fs.readFileSync(source, 'utf8'))
  const row = core.db(WORK).prepare('SELECT content_bytes, content_json, node_id FROM documents WHERE id = ?').get(imported[0].id)
  assert.ok(row.content_bytes.length > 0)
  assert.match(row.content_json, /topomind.imported-document/)
  assert.equal(row.node_id, 'card-a')
  const child = await docs.importLocalDocuments(WORK, '计算机/card-a',
    { type: 'html', parentId: imported[0].id, sourcePaths: [source] })
  assert.equal(core.db(WORK).prepare('SELECT parent_id FROM documents WHERE id = ?').get(child[0].id).parent_id, imported[0].id)
  await assert.rejects(() => docs.importLocalDocuments(WORK, '计算机/card-a',
    { type: 'html', parentId: 'doc_not_exist', sourcePaths: [source] }), /父文档不存在/)
})

await check('附件引用进 SQLite、二进制在 COS，新 key 走 v3/<uuid>', async () => {
  const ref = await attachments.writeAttachmentBase64(WORK, '计算机/card-a', 'diagram.png', 'image/png', Buffer.from('PNGDATA').toString('base64'))
  assert.equal(ref, '_attach/diagram.png')
  const row = core.db(WORK).prepare('SELECT node_id, ref, blob_key, size FROM attachment_refs WHERE ref = ?').get(ref)
  assert.equal(row.node_id, 'card-a', '附件按 node_id 归属，无 scope 列')
  assert.match(row.blob_key, /^v3\/[0-9a-f]{32}$/, '新上传必须用 v3/<uuid>')
  assert.equal(row.size, 7)
  assert.ok(blobs.has(row.blob_key))
  const list = await attachments.listAttachments(WORK, '计算机/card-a')
  assert.equal(list.length, 1)
  assert.equal(list[0].isImage, true)
  const url = await attachments.getAttachmentAbsoluteUrl(WORK, '计算机/card-a', ref)
  assert.ok(url.includes(row.blob_key), 'URL 必须由库内 blob_key 签发，不再拼路径')
})

await check('跨节点移动文档：引用行复用同一 blob_key，零上传零下载且支持往返/共享/冲突', async () => {
  const MOVE = path.join(ROOT, 'movework')
  core.createWorkDir(MOVE)
  core.createKbsDir(MOVE, '迁移库')
  setMeta(MOVE, '迁移库', {
    children: {
      'src-node': { name: '存储' }, 'dst-node': { name: 'Mysql' }, 'shared-node': { name: '共享' },
      'conflict-src': { name: '冲突源' }, 'conflict-dst': { name: '冲突目标' },
    },
    edges: [],
  })
  const attachRowOf = (nodeId, ref) => core.db(MOVE).prepare(
    'SELECT blob_key, size, mime, sha256, deleted_at FROM attachment_refs WHERE node_id = ? AND ref = ?').get(nodeId, ref)
  const docNodeOf = (docId) => core.db(MOVE).prepare('SELECT node_id FROM documents WHERE id = ?').get(docId).node_id

  const srcDoc = await docs.createTopoDocument(MOVE, '迁移库/src-node', { type: 'smart', title: 'MySQL' })
  const srcChild = await docs.createTopoDocument(MOVE, '迁移库/src-node',
    { type: 'smart', title: 'MySQL 子文档', parentId: srcDoc.id })
  const imgRef = await attachments.writeAttachmentBase64(MOVE, '迁移库/src-node', 'mysql-er.png', 'image/png',
    Buffer.from('PNGDATA').toString('base64'))
  const mediaRef = await attachments.writeAttachmentBase64(MOVE, '迁移库/src-node', 'demo.mp4', 'video/mp4',
    Buffer.from('MP4DATA').toString('base64'))
  assert.equal(imgRef, '_attach/mysql-er.png')
  assert.equal(mediaRef, '_attach/demo.mp4')
  // 图片块持久化 url，媒体块只持久化 attachmentRef —— 两种引用写法都必须被移动逻辑收集。
  await docs.writeTopoDocument(MOVE, '迁移库/src-node', srcDoc.id, {
    schema: 'topomind.smart-document', version: 1, title: 'MySQL',
    blocks: [
      { type: 'image', props: { name: 'mysql-er.png', url: imgRef } },
      { type: 'file', props: { name: 'demo.mp4', attachmentRef: mediaRef } },
    ],
  })
  const srcImgRow = attachRowOf('src-node', imgRef)
  const srcMediaRow = attachRowOf('src-node', mediaRef)
  assert.match(srcImgRow.blob_key, /^v3\/[0-9a-f]{32}$/)

  let downloads = 0
  const originalDownload = storage.download
  storage.download = async (key) => { downloads += 1; return originalDownload(key) }
  try {
    // 1) 整体迁移：整棵子文档树随迁；引用行复制到目标并复用同一个 blob_key，零 IO。
    const uploadsBefore = keys.length
    const moved = await docs.moveTopoDocumentToCard(MOVE, '迁移库/src-node', srcDoc.id, '迁移库/dst-node')
    assert.equal(moved.movedCount, 2, '父文档与子文档一起移动')
    assert.equal(moved.attachmentCount, 2, 'url 与 attachmentRef 两种引用写法都要迁移')
    assert.equal(moved.attachmentCleaned, 2, '源节点已无活动文档引用 → 清理两条源引用行')
    assert.equal(keys.length, uploadsBefore, '移动不得上传新 blob')
    assert.equal(downloads, 0, '移动不得下载附件二进制')
    assert.equal(docNodeOf(srcDoc.id), 'dst-node')
    assert.equal(docNodeOf(srcChild.id), 'dst-node')
    assert.equal(attachRowOf('dst-node', imgRef)?.blob_key, srcImgRow.blob_key, '目标引用行复用同一个 blob_key')
    assert.equal(attachRowOf('dst-node', mediaRef)?.blob_key, srcMediaRow.blob_key)
    assert.equal(attachRowOf('dst-node', imgRef).sha256, srcImgRow.sha256, 'sha256 等元数据随行迁移')
    assert.equal(attachRowOf('src-node', imgRef), undefined, '源节点孤儿引用行已清理')
    assert.ok((await attachments.getAttachmentAbsoluteUrl(MOVE, '迁移库/dst-node', imgRef)).includes(srcImgRow.blob_key),
      '移动后附件地址仍解析到原 blob_key')

    // 2) 原路迁回：blob_key 保持不变（历史实现每次都重写为全新 v3 key）。
    const movedBack = await docs.moveTopoDocumentToCard(MOVE, '迁移库/dst-node', srcDoc.id, '迁移库/src-node')
    assert.equal(movedBack.attachmentCount, 2)
    assert.equal(movedBack.attachmentCleaned, 2)
    assert.equal(attachRowOf('src-node', imgRef)?.blob_key, srcImgRow.blob_key, '迁回后仍复用原 blob_key')
    assert.equal(attachRowOf('dst-node', imgRef), undefined)
    assert.equal(keys.length, uploadsBefore, '迁回同样零上传')
    assert.equal(downloads, 0, '迁回同样零下载')

    // 3) 同一 ref 仍被源节点其他活动文档引用：保留源行，与目标共享同一 blob_key。
    const sharedRef = await attachments.writeAttachmentBase64(MOVE, '迁移库/shared-node', 'diagram.png', 'image/png',
      Buffer.from('SHARED').toString('base64'))
    const uploadsBeforeShare = keys.length
    const sharedKey = attachRowOf('shared-node', sharedRef).blob_key
    const docA = await docs.createTopoDocument(MOVE, '迁移库/shared-node', { type: 'smart', title: 'A' })
    const docB = await docs.createTopoDocument(MOVE, '迁移库/shared-node', { type: 'smart', title: 'B' })
    for (const doc of [docA, docB]) {
      await docs.writeTopoDocument(MOVE, '迁移库/shared-node', doc.id, {
        schema: 'topomind.smart-document', version: 1, title: doc.title,
        blocks: [{ type: 'image', props: { url: sharedRef } }],
      })
    }
    const shareOnce = await docs.moveTopoDocumentToCard(MOVE, '迁移库/shared-node', docA.id, '迁移库/dst-node')
    assert.equal(shareOnce.attachmentCount, 1)
    assert.equal(shareOnce.attachmentCleaned, 0, '源节点仍有活动文档引用 → 不得清理源行')
    assert.equal(attachRowOf('shared-node', sharedRef).blob_key, sharedKey)
    assert.equal(attachRowOf('dst-node', sharedRef).blob_key, sharedKey, '两个节点共享同一 blob_key')
    const shareTwice = await docs.moveTopoDocumentToCard(MOVE, '迁移库/shared-node', docB.id, '迁移库/dst-node')
    assert.equal(shareTwice.attachmentCleaned, 1, '源节点最后一个活动文档迁走后清理源行')
    assert.equal(attachRowOf('shared-node', sharedRef), undefined)
    assert.equal(attachRowOf('dst-node', sharedRef).blob_key, sharedKey, '目标已有同对象行 → 复用不覆盖')
    assert.equal(keys.length, uploadsBeforeShare, '共享场景同样零上传')

    // 4) 目标节点同名附件内容不同：预检报错，文档与引用都不动。
    const conflictSrcRef = await attachments.writeAttachmentBase64(MOVE, '迁移库/conflict-src', 'logo.png', 'image/png',
      Buffer.from('SRC-LOGO').toString('base64'))
    const conflictDstRef = await attachments.writeAttachmentBase64(MOVE, '迁移库/conflict-dst', 'logo.png', 'image/png',
      Buffer.from('DST-LOGO').toString('base64'))
    assert.equal(conflictSrcRef, '_attach/logo.png')
    assert.equal(conflictDstRef, '_attach/logo.png')
    const dstLogoKey = attachRowOf('conflict-dst', conflictDstRef).blob_key
    const conflictDoc = await docs.createTopoDocument(MOVE, '迁移库/conflict-src', { type: 'smart', title: '冲突' })
    await docs.writeTopoDocument(MOVE, '迁移库/conflict-src', conflictDoc.id, {
      schema: 'topomind.smart-document', version: 1, title: '冲突',
      blocks: [{ type: 'image', props: { url: conflictSrcRef } }],
    })
    await assert.rejects(
      () => docs.moveTopoDocumentToCard(MOVE, '迁移库/conflict-src', conflictDoc.id, '迁移库/conflict-dst'),
      /同名附件/)
    assert.equal(docNodeOf(conflictDoc.id), 'conflict-src', '冲突时文档不得移动')
    assert.equal(attachRowOf('conflict-dst', conflictDstRef).blob_key, dstLogoKey, '目标已有附件不得被覆盖')
    assert.ok(attachRowOf('conflict-src', conflictSrcRef), '源引用行保持原样')
  } finally {
    storage.download = originalDownload
  }
})

await check('renameKB 只改显示名，不改任何 id / 归属', () => {
  const before = core.db(WORK).prepare('SELECT id FROM kbs WHERE name = ?').get('计算机').id
  const roomBefore = nodeRow(WORK, 'card-a').room_id
  core.renameKB(WORK, '计算机', '计算机科学')
  const row = core.db(WORK).prepare('SELECT id, name FROM kbs WHERE id = ?').get(before)
  assert.equal(row.name, '计算机科学')
  assert.equal(nodeRow(WORK, 'card-a').room_id, roomBefore, '房间 id 不随改名重算')
  assert.equal(nodeRow(WORK, 'card-a').kb_id, before)
  assert.ok(core.listRoomNodeTargets(WORK).some((t) => t.path === '计算机科学/card-a'), '逻辑路径按当前显示名实时合成')
})

await check('跨房间移动节点只改 room_id，连线按 SQL 重分配', async () => {
  setMeta(WORK, '目标房间', { children: {}, edges: [] })
  const beforeKb = nodeRow(WORK, 'card-a').kb_id
  const result = await docs.moveTopoNodesToRoom(WORK, '计算机科学', ['card-a'], '目标房间')
  assert.equal(result.moved[0], 'card-a')
  const after = nodeRow(WORK, 'card-a')
  assert.equal(after.id, 'card-a')
  assert.equal(after.room_id, roomIdOf(WORK, '目标房间'), 'room_id 指向目标房间纯 id')
  assert.notEqual(after.kb_id, beforeKb, '跨 KB 移动同步 kb_id')
  assert.equal(after.kb_id, core.db(WORK).prepare('SELECT kb_id FROM rooms WHERE id = ?').get(after.room_id).kb_id)
})

await check('移动后文档与附件按新逻辑路径仍可访问（按 node_id 定位）', async () => {
  const byOld = await docs.listTopoDocuments(WORK, '计算机科学/card-a')
  const byNew = await docs.listTopoDocuments(WORK, '目标房间/card-a')
  assert.ok(byOld.length >= 3, '同一 node_id 下的文档仍在')
  assert.deepEqual(byNew.map((item) => item.id), byOld.map((item) => item.id),
    '新逻辑路径解析回同一 node_id，读到同一批文档')
  assert.equal(core.db(WORK).prepare('SELECT node_id FROM documents WHERE id = ?').get(byNew[0].id).node_id, 'card-a',
    '文档 node_id 不得随移动重写')
  const movedAttachments = await attachments.listAttachments(WORK, '目标房间/card-a')
  assert.equal(movedAttachments.length, 1, '附件列表按新逻辑路径可读')
  const key = core.db(WORK).prepare('SELECT blob_key FROM attachment_refs WHERE node_id = ? AND ref = ?').get('card-a', movedAttachments[0].path).blob_key
  const movedUrl = await attachments.getAttachmentAbsoluteUrl(WORK, '目标房间/card-a', movedAttachments[0].path)
  assert.ok(movedUrl.includes(key), 'blob_key 与节点位置无关，path-v1 规则不漂移')
  const createdAfterMove = await docs.createTopoDocument(WORK, '目标房间/card-a', { type: 'smart', title: '移动后新建' })
  assert.equal(core.db(WORK).prepare('SELECT node_id FROM documents WHERE id = ?').get(createdAfterMove.id).node_id, 'card-a',
    '移动后新建文档落回同一 node_id，不与旧文档分裂')
  const summary = core.readRoomNodeSummaries(WORK, ['目标房间/card-a'])['目标房间/card-a']
  assert.equal(summary.hasDetail, true, '节点摘要 hasDetail 按 node_id 命中文档')
})

await check('跨房间移动携带整棵子房间子树：节点/连线/房间设置/文档/附件随迁且可撤销', async () => {
  core.createKbsDir(WORK, '子树库')
  setMeta(WORK, '子树库', { children: { n1: { name: '我的简历' } }, edges: [] })
  setMeta(WORK, '子树库/n1', {
    children: { c1: { name: '条目一', x: 10, y: 20 }, c2: { name: '条目二', x: 40, y: 60 } },
    edges: [{ id: 'sub-e1', source: 'c1', target: 'c2', relation: 'related' }],
    zoom: 0.65, pan: { x: 12, y: -30 }, grid: { width: 16, height: 16 },
    groups: { 'sub-g': { id: 'sub-g', name: '子房间组', frame: { col: 0, row: 0, columns: 2, rows: 2 } } },
  })
  setMeta(WORK, '子树库/n1/c1', { children: { g1: { name: '孙节点' } }, edges: [] })
  const subDoc = await docs.createTopoDocument(WORK, '子树库/n1/c1', { type: 'smart', title: '条目一正文' })
  const subRef = await attachments.writeAttachmentBase64(WORK, '子树库/n1/c1', 'resume.png', 'image/png',
    Buffer.from('RESUME').toString('base64'))
  setMeta(WORK, '子树目标', { children: {}, edges: [] })
  // v3 子房间由 parent_node_id 唯一决定，没有「目标子房间空占位行」这一概念；
  // 节点移动时子房间自动跟随，无需预先物化目标子房间。

  const subRoomC1 = roomIdOf(WORK, '子树库/n1/c1')
  const movedSub = await docs.moveTopoNodesToRoom(WORK, '子树库', ['n1'], '子树目标')
  assert.equal(movedSub.movedSubroomNodes, 3, '子房间 + 嵌套子房间的 3 个节点全部随迁')
  assert.equal(movedSub.movedSubroomRooms, 2, '两层子房间房间行全部随迁')

  assert.equal(nodeRow(WORK, 'n1').room_id, roomIdOf(WORK, '子树目标'), 'n1 移到目标根房间')
  assert.equal(nodeRow(WORK, 'c1').room_id, roomIdOf(WORK, '子树目标/n1'), '子房间由 parent_node_id 表达，自动跟随')
  assert.equal(nodeRow(WORK, 'g1').room_id, roomIdOf(WORK, '子树目标/n1/c1'))
  assert.equal(roomIdOf(WORK, '子树目标/n1/c1'), subRoomC1, '子房间 id 不因移动重建')
  const targetKbId = core.db(WORK).prepare('SELECT kb_id FROM rooms WHERE id = ?').get(roomIdOf(WORK, '子树目标')).kb_id
  for (const id of ['n1', 'c1', 'c2', 'g1']) assert.equal(nodeRow(WORK, id).kb_id, targetKbId, `${id} 的 kb_id 同步到目标 KB`)
  for (const p of ['子树目标/n1', '子树目标/n1/c1']) {
    assert.equal(core.db(WORK).prepare('SELECT kb_id FROM rooms WHERE id = ?').get(roomIdOf(WORK, p)).kb_id, targetKbId, `${p} 房间 kb_id 同步`)
  }

  const newSub = core.getGraphMeta(WORK, '子树目标/n1')
  assert.deepEqual(Object.keys(newSub.children).sort(), ['c1', 'c2'], '新子房间立即可见原内容')
  assert.deepEqual(newSub.edges.map((edge) => edge.id), ['sub-e1'], '子房间连线随房间 id 保留')
  assert.equal(newSub.zoom, 0.65, '房间视口不随节点移动重建')
  assert.equal(newSub.pan.x, 12)
  assert.equal(newSub.groups['sub-g'].name, '子房间组', '子房间组定义不丢')
  assert.deepEqual(Object.keys(core.getGraphMeta(WORK, '子树目标/n1/c1').children), ['g1'], '嵌套子房间内容完整')

  const newDocs = await docs.listTopoDocuments(WORK, '子树目标/n1/c1')
  assert.deepEqual(newDocs.map((item) => item.id), [subDoc.id], '子房间节点的文档按新逻辑路径可读')
  assert.equal(core.db(WORK).prepare('SELECT node_id FROM documents WHERE id = ?').get(subDoc.id).node_id, 'c1')
  const newAttachments = await attachments.listAttachments(WORK, '子树目标/n1/c1')
  assert.deepEqual(newAttachments.map((item) => item.path), [subRef], '子房间节点的附件按新逻辑路径可读')
  const subKey = core.db(WORK).prepare('SELECT blob_key FROM attachment_refs WHERE node_id = ? AND ref = ?').get('c1', subRef).blob_key
  const subUrl = await attachments.getAttachmentAbsoluteUrl(WORK, '子树目标/n1/c1', subRef)
  assert.ok(subUrl.includes(subKey), '附件 COS key 与节点位置无关')
  const summaries = core.readRoomNodeSummaries(WORK, ['子树目标/n1', '子树目标/n1/c1'])
  assert.equal(summaries['子树目标/n1'].childCount, 2)
  assert.equal(summaries['子树目标/n1/c1'].hasDetail, true)
  const ownDoc = await docs.createTopoDocument(WORK, '子树目标/n1', { type: 'smart', title: '简历自述' })
  assert.equal(core.db(WORK).prepare('SELECT node_id FROM documents WHERE id = ?').get(ownDoc.id).node_id, 'n1')
  assert.equal(core.readRoomNodeSummaries(WORK, ['子树目标/n1'])['子树目标/n1'].hasDetail, true)

  const targets = core.listRoomNodeTargets(WORK)
  const targetN1 = targets.find((item) => item.path === '子树目标/n1')
  assert.equal(targetN1?.name, '我的简历', '移动目标清单使用节点当前逻辑路径')
  assert.ok(!targets.some((item) => item.path === '子树库/n1'), '旧逻辑路径不得继续作为可选目标')
  assert.ok(targets.find((item) => item.path === '子树目标/n1/c1').breadcrumb.includes('我的简历'),
    '子节点面包屑按当前房间层级重建')

  // 撤销：整棵子树回到原位，房间设置 / 连线 / 文档 / 附件全部可逆。
  const undoneSub = await docs.moveTopoNodesToRoom(WORK, '子树目标', ['n1'], '子树库')
  assert.equal(undoneSub.movedSubroomNodes, 3)
  assert.equal(nodeRow(WORK, 'c1').room_id, roomIdOf(WORK, '子树库/n1'))
  assert.equal(nodeRow(WORK, 'g1').room_id, roomIdOf(WORK, '子树库/n1/c1'))
  assert.equal(core.getGraphMeta(WORK, '子树库/n1').zoom, 0.65, '撤销后房间视口不变')
  assert.deepEqual(core.getGraphMeta(WORK, '子树库/n1').edges.map((edge) => edge.id), ['sub-e1'])
  assert.equal((await docs.listTopoDocuments(WORK, '子树库/n1/c1')).length, 1, '撤销后文档回到原逻辑路径可读')
  assert.equal((await attachments.listAttachments(WORK, '子树库/n1/c1')).length, 1)
})

await check('子房间合并：目标子房间已有内容时保留目标视图并与来迁组定义合并', async () => {
  core.createKbsDir(WORK, '占位库')
  setMeta(WORK, '占位库', { children: { p1: { name: 'P1' } }, edges: [] })
  setMeta(WORK, '占位库/p1', { children: { k1: { name: 'K1' } }, edges: [], groups: { 'src-g': { id: 'src-g', name: '来源组' } } })
  setMeta(WORK, '占位目标', { children: {}, edges: [] })
  // v3：同一 owner 只有一个子房间，两次写入落在同一 rooms.id 上（组定义合并）。
  setMeta(WORK, '占位目标/p1', {
    children: { k1: { name: 'K1' }, old1: { name: '原住民' } }, edges: [],
    zoom: 2, pan: { x: 99, y: 88 },
    groups: { 'dest-g': { id: 'dest-g', name: '目标组' }, 'src-g': { id: 'src-g', name: '来源组' } },
  })
  const p1Room = roomIdOf(WORK, '占位库/p1')
  assert.equal(p1Room, roomIdOf(WORK, '占位目标/p1'), 'v3 子房间由 parent_node_id 唯一决定')
  await docs.moveTopoNodesToRoom(WORK, '占位库', ['p1'], '占位目标')
  const merged = core.getGraphMeta(WORK, '占位目标/p1')
  assert.deepEqual(Object.keys(merged.children).sort(), ['k1', 'old1'], '已有内容与来迁内容合并')
  assert.equal(merged.zoom, 2, '已占用的目标子房间保留自己的视口')
  assert.deepEqual(Object.keys(merged.groups).sort(), ['dest-g', 'src-g'], '两侧组定义合并')
  assert.equal(nodeRow(WORK, 'k1').room_id, p1Room)
  assert.equal(liveNodeCount(WORK, p1Room), 2, '合并后真实节点数 = 2')
})

await check('跨房间移动只处理相关边：与移动无关的边必须原地保留', async () => {
  setMeta(WORK, '边库', {
    children: { a: { name: 'A' }, b: { name: 'B' }, c: { name: 'C' }, d: { name: 'D' } },
    edges: [
      { id: 'e-ab', source: 'a', target: 'b' },
      { id: 'e-ac', source: 'a', target: 'c' },
      { id: 'e-cd', source: 'c', target: 'd' },
    ],
  })
  setMeta(WORK, '边库目标', { children: {}, edges: [] })
  const result = await docs.moveTopoNodesToRoom(WORK, '边库', ['a', 'b'], '边库目标')
  assert.equal(result.keptEdges, 1, '两端都在集合内的边随节点迁走')
  assert.equal(result.droppedEdges, 1, '只有恰好一端在集合内的边算丢弃')
  const source = core.getGraphMeta(WORK, '边库')
  assert.deepEqual(source.edges.map((e) => e.id), ['e-cd'],
    '与移动无关的边必须原地保留（旧实现用 `OR 1` 把源房间的边整片删掉）')
  const target = core.getGraphMeta(WORK, '边库目标')
  assert.deepEqual(target.edges.map((e) => e.id), ['e-ab'])
})

await check('整组移动：组定义随成员迁移，悬空父指针摘掉、撤销时恢复', async () => {
  const innerDefinition = {
    id: 'grp-inner', name: '内层组',
    frame: { col: 1, row: 1, columns: 2, rows: 2 },
    parentGroupId: 'grp-outer', showHeader: false,
  }
  setMeta(WORK, '组库', {
    children: {
      n1: { name: '内层成员', groupId: 'grp-inner' },
      n2: { name: '外层成员', groupId: 'grp-outer' },
      n3: { name: '无组成员' },
    },
    edges: [],
    groups: {
      'grp-outer': { id: 'grp-outer', name: '外层组', frame: { col: 0, row: 0, columns: 4, rows: 4 }, frameStyle: 'double' },
      'grp-inner': innerDefinition,
    },
  })
  setMeta(WORK, '组库目标', { children: {}, edges: [] })

  // 移动内层组：成员 n1 一起走，父组留在源房间。
  const moved = await docs.moveTopoNodesToRoom(WORK, '组库', ['n1'], '组库目标', { groupIds: ['grp-inner'] })
  assert.deepEqual(moved.movedGroups, ['grp-inner'])
  const source = core.getGraphMeta(WORK, '组库')
  assert.deepEqual(Object.keys(source.groups ?? {}), ['grp-outer'], '源房间只剩外层组')
  assert.equal(source.children.n1, undefined, '成员节点已离开源房间')
  const target = core.getGraphMeta(WORK, '组库目标')
  assert.equal(target.groups['grp-inner'].name, '内层组')
  assert.equal(target.groups['grp-inner'].showHeader, false, 'header 显隐等字段原样迁移')
  assert.equal(target.groups['grp-inner'].parentGroupId, undefined,
    '父组留在源房间 → 目标房间不存在它，悬空父指针必须摘掉')
  assert.equal(target.children.n1.groupId, 'grp-inner', '节点归属（nodes.group_id）随节点迁移')

  // 撤销：带冻结快照搬回去，parentGroupId 必须恢复成移动前的样子。
  const undone = await docs.moveTopoNodesToRoom(WORK, '组库目标', ['n1'], '组库', {
    groupIds: ['grp-inner'],
    groupSnapshots: { 'grp-inner': innerDefinition },
  })
  assert.deepEqual(undone.movedGroups, ['grp-inner'])
  const restored = core.getGraphMeta(WORK, '组库')
  assert.equal(restored.groups['grp-inner'].parentGroupId, 'grp-outer', '撤销必须恢复原父指针')
  assert.equal(restored.children.n1.groupId, 'grp-inner')
  assert.deepEqual(Object.keys(core.getGraphMeta(WORK, '组库目标').groups ?? {}), [],
    '目标房间不留任何组定义（空组表 `{}` 与缺省等价）')
})

await check('空组（无成员）移动：只迁组定义，节点与连线一律不动', async () => {
  setMeta(WORK, '空组库', {
    children: { m1: { name: 'M1' }, m2: { name: 'M2' } },
    edges: [{ id: 'e-m1-m2', source: 'm1', target: 'm2' }],
    groups: { 'grp-empty': { id: 'grp-empty', name: '空组', frame: { col: 0, row: 0, columns: 2, rows: 2 } } },
  })
  setMeta(WORK, '空组库目标', { children: {}, edges: [] })
  const result = await docs.moveTopoNodesToRoom(WORK, '空组库', [], '空组库目标', { groupIds: ['grp-empty'] })
  assert.deepEqual(result.moved, [])
  assert.deepEqual(result.movedGroups, ['grp-empty'])
  assert.equal(result.keptEdges, 0)
  assert.equal(result.droppedEdges, 0, '没有节点被移动 → 没有任何边该被丢弃')
  const source = core.getGraphMeta(WORK, '空组库')
  assert.equal(source.groups?.['grp-empty'], undefined, '组定义已离开源房间')
  assert.ok(source.children.m1 && source.children.m2, '节点一个都不能动')
  assert.deepEqual(source.edges.map((e) => e.id), ['e-m1-m2'], '连线必须原地保留')
  assert.equal(core.getGraphMeta(WORK, '空组库目标').groups['grp-empty'].name, '空组')
})

await check('嵌套子组随父组一起移动：层级关系保留，成员与内部连线一并迁走', async () => {
  const childDefinition = {
    id: 'nest-child', name: '子组',
    frame: { col: 4, row: 4, columns: 2, rows: 2 },
    parentGroupId: 'nest-parent', showHeader: false,
  }
  const grandDefinition = {
    id: 'nest-grand', name: '孙组',
    frame: { col: 5, row: 5, columns: 1, rows: 1 },
    parentGroupId: 'nest-child',
  }
  const parentDefinition = {
    id: 'nest-parent', name: '父组',
    frame: { col: 0, row: 0, columns: 8, rows: 8 }, frameStyle: 'double',
  }
  setMeta(WORK, '嵌套库', {
    children: {
      p1: { name: '父组成员', groupId: 'nest-parent' },
      c1: { name: '子组成员', groupId: 'nest-child' },
      g1: { name: '孙组成员', groupId: 'nest-grand' },
      o1: { name: '组外节点' },
    },
    edges: [
      { id: 'ne-p1-c1', source: 'p1', target: 'c1' },
      { id: 'ne-c1-g1', source: 'c1', target: 'g1' },
      { id: 'ne-o1-p1', source: 'o1', target: 'p1' },
    ],
    groups: {
      'nest-parent': parentDefinition,
      'nest-child': childDefinition,
      'nest-grand': grandDefinition,
    },
  })
  setMeta(WORK, '嵌套库目标', { children: {}, edges: [] })

  // 移动父组：递归展开的后代组（子组 / 孙组）与它们的成员必须一起走。
  const moved = await docs.moveTopoNodesToRoom(WORK, '嵌套库', ['p1', 'c1', 'g1'], '嵌套库目标', {
    groupIds: ['nest-parent', 'nest-child', 'nest-grand'],
  })
  assert.deepEqual([...moved.movedGroups].sort(), ['nest-child', 'nest-grand', 'nest-parent'],
    '三层组定义全部迁移')
  assert.equal(moved.keptEdges, 2, '组内连线（父-子、子-孙）随节点迁走')
  assert.equal(moved.droppedEdges, 1, '跨边界连线（组外 → 组内）丢弃')

  const source = core.getGraphMeta(WORK, '嵌套库')
  assert.deepEqual(Object.keys(source.groups ?? {}), [], '源房间不留任何组定义')
  assert.deepEqual(Object.keys(source.children), ['o1'], '组外节点原地不动')
  assert.deepEqual(source.edges.map((e) => e.id), [], '跨边界边已随迁移清掉')

  const target = core.getGraphMeta(WORK, '嵌套库目标')
  assert.deepEqual(Object.keys(target.groups).sort(), ['nest-child', 'nest-grand', 'nest-parent'])
  assert.equal(target.groups['nest-child'].parentGroupId, 'nest-parent',
    '父子组一起移动 → 层级指针必须保留（不能当悬空指针摘掉）')
  assert.equal(target.groups['nest-grand'].parentGroupId, 'nest-child', '孙组的父指针同样保留')
  assert.equal(target.groups['nest-child'].showHeader, false, 'header 显隐等字段原样迁移')
  assert.equal(target.groups['nest-parent'].frameStyle, 'double', '边框样式原样迁移')
  assert.equal(target.children.c1.groupId, 'nest-child', '节点归属随节点迁移')
  assert.equal(target.children.g1.groupId, 'nest-grand')
  assert.deepEqual(target.edges.map((e) => e.id).sort(), ['ne-c1-g1', 'ne-p1-c1'])

  // 撤销：三层组定义按冻结快照原样写回，层级与样式都不能丢。
  const undone = await docs.moveTopoNodesToRoom(WORK, '嵌套库目标', ['p1', 'c1', 'g1'], '嵌套库', {
    groupIds: ['nest-parent', 'nest-child', 'nest-grand'],
    groupSnapshots: {
      'nest-parent': parentDefinition,
      'nest-child': childDefinition,
      'nest-grand': grandDefinition,
    },
  })
  assert.equal(undone.movedGroups.length, 3)
  const restored = core.getGraphMeta(WORK, '嵌套库')
  assert.equal(restored.groups['nest-child'].parentGroupId, 'nest-parent', '撤销后层级指针恢复')
  assert.equal(restored.groups['nest-grand'].parentGroupId, 'nest-child')
  assert.equal(restored.groups['nest-child'].showHeader, false)
  assert.deepEqual(Object.keys(core.getGraphMeta(WORK, '嵌套库目标').groups ?? {}), [],
    '目标房间不留任何组定义')
  assert.equal(restored.children.g1.groupId, 'nest-grand')
})

await check('关联 cardRef / 删节点裁边 / 回收站恢复保持渲染层契约', () => {
  setMeta(WORK, '契约库', {
    children: { 'n-a': { name: 'A' }, 'n-b': { name: 'B' }, 'n-c': { name: 'C' } },
    edges: [
      { id: 'ce-1', source: 'n-a', target: 'n-b', relation: 'related' },
      { id: 'ce-2', source: 'n-b', target: 'n-c', relation: 'subordinate' },
      { id: 'ce-3', source: 'n-a', target: 'n-c', relation: 'related' },
    ],
  })
  const links = core.updateNodeLinkedDocuments(WORK, '契约库/n-a', [
    { docId: 'doc_x', cardRef: '契约库\\n-b', title: 'X', type: 'ignored' },
  ])
  assert.deepEqual(links, [{ docId: 'doc_x', cardRef: '契约库/n-b', title: 'X' }])
  assert.equal(core.getGraphMeta(WORK, '契约库').children['n-a'].linkedDocuments[0].cardRef, '契约库/n-b')
  const stored = core.db(WORK).prepare('SELECT linked_documents_json FROM nodes WHERE id = ?').get('n-a').linked_documents_json
  assert.match(stored, /"refNodeId":"n-b"/, '库内只存 refNodeId，不存 cardRef 路径串')
  assert.ok(!stored.includes('cardRef'))
  core.updateNodeLinkedDocuments(WORK, '契约库/n-a', [])
  assert.equal(core.getGraphMeta(WORK, '契约库').children['n-a'].linkedDocuments, undefined,
    '空关联的旧档语义是字段不存在')

  // 删节点目录要裁掉父房间里指向它的边，无关边必须保留。
  core.deleteKbsDir(WORK, '契约库/n-b', { label: 'B' })
  const cut = core.getGraphMeta(WORK, '契约库').edges.map((edge) => edge.id)
  assert.deepEqual(cut, ['ce-3'])
  assert.equal(nodeRow(WORK, 'n-b'), undefined, '节点软删后从逻辑图消失')
  const item = core.listTrashKBs(WORK).find((entry) => entry.originalPath === '契约库/n-b')
  assert.ok(item?.trashName)
  const payload = JSON.parse(core.db(WORK).prepare('SELECT payload_json FROM trash_items WHERE trash_name = ?').get(item.trashName).payload_json)
  assert.equal(payload.nodeId, 'n-b', '回收站载荷用纯 ID')
  assert.match(payload.parentRoomId, /^room_/)
  assert.ok(Array.isArray(payload.softDeletedNodeIds))
  core.restoreTrashKB(WORK, item.trashName)
  assert.deepEqual(core.getGraphMeta(WORK, '契约库').edges.map((edge) => edge.id).sort(),
    ['ce-1', 'ce-2', 'ce-3'], '恢复时连线原样插回')
  assert.ok(nodeRow(WORK, 'n-b'), '恢复后节点复活')
})

await check('增量保存补丁：变化节点/软删/边整表或增量，基线校验与审计列冻结', () => {
  setMeta(WORK, '增量库', {
    children: { 'iv-a': { name: 'A', x: 1 }, 'iv-b': { name: 'B', x: 2 }, 'iv-c': { name: 'C', x: 3 } },
    edges: [
      { id: 'ie-1', source: 'iv-a', target: 'iv-b', relation: 'related' },
      { id: 'ie-2', source: 'iv-b', target: 'iv-c', relation: 'subordinate' },
    ],
    zoom: 1, pan: { x: 0, y: 0 }, grid: { width: 32, height: 32 }, groups: {},
  })
  const roomId = roomIdOf(WORK, '增量库')
  const roomRow = () => core.db(WORK).prepare('SELECT extra_json FROM rooms WHERE id = ?').get(roomId)

  // 1) 只改一个节点位置、不传 edges：其余节点/边/组原样保留，视口同步更新
  core.setGraphMeta(WORK, '增量库', {
    patch: true, zoom: 1.5, pan: { x: 10, y: 20 }, grid: { width: 32, height: 32 }, groups: {},
    children: { 'iv-a': { name: 'A', x: 99 } },
    baseChildCount: 3, baseEdgeCount: 2, childCount: 3,
  })
  const patched = core.getGraphMeta(WORK, '增量库')
  assert.equal(patched.children['iv-a'].x, 99, '变化节点已落盘')
  assert.equal(patched.children['iv-b'].name, 'B', '未传节点保持原样')
  assert.equal(patched.edges.length, 2, '未传 edges 保持边表不动')
  assert.equal(patched.edges[1].id, 'ie-2', '边顺序不变')
  assert.equal(patched.zoom, 1.5)
  assert.equal(patched.pan.x, 10)
  assert.equal(patched.patch, undefined, 'patch 标记不得写入 extra_json')
  assert.equal(liveNodeCount(WORK, roomId), 3)
  assert.ok(!String(roomRow().extra_json ?? '').includes('baseChildCount'), '补丁协议字段不得泄漏进 extra')

  // 2) 删除节点（软删）+ 整段替换边
  core.setGraphMeta(WORK, '增量库', {
    patch: true, zoom: 1.5, pan: { x: 10, y: 20 }, grid: { width: 32, height: 32 }, groups: {},
    removedChildren: ['iv-b'], edges: [{ id: 'ie-3', source: 'iv-a', target: 'iv-c', relation: 'related' }],
    baseChildCount: 3, baseEdgeCount: 2, childCount: 2,
  })
  const removed = core.getGraphMeta(WORK, '增量库')
  assert.equal(removed.children['iv-b'], undefined, '删除节点从逻辑图消失')
  assert.deepEqual(Object.keys(removed.children).sort(), ['iv-a', 'iv-c'])
  assert.deepEqual(removed.edges.map((edge) => edge.id), ['ie-3'], '边表整段替换')
  const deleted = core.db(WORK).prepare('SELECT deleted_at FROM nodes WHERE id = ?').get('iv-b')
  assert.ok(deleted?.deleted_at != null, '删除必须是软删（保留回收站语义）')
  assert.equal(liveNodeCount(WORK, roomId), 2)

  // 3) 同 id 重新加入应恢复软删行；新增节点加入；总数回正
  core.setGraphMeta(WORK, '增量库', {
    patch: true, zoom: 1.5, pan: { x: 10, y: 20 }, grid: { width: 32, height: 32 }, groups: {},
    children: { 'iv-b': { name: 'B2', x: 7 }, 'iv-d': { name: 'D', x: 4 } },
    baseChildCount: 2, baseEdgeCount: 1, childCount: 4,
  })
  const revived = core.getGraphMeta(WORK, '增量库')
  assert.equal(revived.children['iv-b'].name, 'B2', '同 id 重新加入恢复并按新值更新')
  assert.equal(revived.children['iv-d'].name, 'D')
  assert.equal(core.db(WORK).prepare('SELECT legacy_scope FROM nodes WHERE id = ? AND room_id = ?').get('iv-b', roomId).legacy_scope, null,
    'v3 新节点审计列保持 NULL')

  // 4) 基线不一致：抛出并整体回滚（不半写）
  assert.throws(() => core.setGraphMeta(WORK, '增量库', {
    patch: true, zoom: 9, pan: { x: 0, y: 0 }, grid: { width: 32, height: 32 }, groups: {},
    children: { 'iv-a': { name: 'A', x: 12345 } },
    baseChildCount: 99, baseEdgeCount: 1, childCount: 4,
  }), /基线不一致/)
  const rolledBack = core.getGraphMeta(WORK, '增量库')
  assert.equal(rolledBack.children['iv-a'].x, 99, '节点数基线不符必须整体回滚')
  assert.equal(rolledBack.zoom, 1.5, '视口也不得被写脏')
  assert.throws(() => core.setGraphMeta(WORK, '增量库', {
    patch: true, zoom: 1.5, pan: { x: 10, y: 20 }, grid: { width: 32, height: 32 }, groups: {},
    children: { 'iv-a': { name: 'A', x: 12345 } },
    baseChildCount: 4, baseEdgeCount: 99, childCount: 4,
  }), /边数已变化/)

  // 5) 审计列冻结：已有 legacy_scope 的行被补丁更新时必须沿用旧值
  core.db(WORK).prepare('UPDATE nodes SET legacy_scope = ? WHERE id = ? AND room_id = ?').run('legacy-room/iv-c', 'iv-c', roomId)
  core.setGraphMeta(WORK, '增量库', {
    patch: true, zoom: 1.5, pan: { x: 10, y: 20 }, grid: { width: 32, height: 32 }, groups: {},
    children: { 'iv-c': { name: 'C2', x: 55 } },
    baseChildCount: 4, baseEdgeCount: 1, childCount: 4,
  })
  assert.equal(core.db(WORK).prepare('SELECT legacy_scope FROM nodes WHERE id = ? AND room_id = ?').get('iv-c', roomId).legacy_scope,
    'legacy-room/iv-c', 'legacy_scope 审计列不可重算')
  assert.equal(core.getGraphMeta(WORK, '增量库').children['iv-c'].name, 'C2')

  // 6) 纯视口保存（不传 patch）仍走轻量路径
  core.setGraphMeta(WORK, '增量库', { zoom: 2.25, pan: { x: 7, y: 8 } })
  assert.equal(core.getGraphMeta(WORK, '增量库').zoom, 2.25)
  assert.equal(core.getGraphMeta(WORK, '增量库').children['iv-c'].x, 55)

  // 7) 边增量：尾部追加（不传整表）
  const patchTpl = { patch: true, zoom: 2.25, pan: { x: 7, y: 8 }, grid: { width: 32, height: 32 }, groups: {} }
  core.setGraphMeta(WORK, '增量库', {
    ...patchTpl, changedEdges: [{ id: 'ie-4', source: 'iv-a', target: 'iv-b', relation: 'related' }],
    baseChildCount: 4, baseEdgeCount: 1, childCount: 4,
  })
  assert.deepEqual(core.getGraphMeta(WORK, '增量库').edges.map((edge) => edge.id), ['ie-3', 'ie-4'],
    '新边追加到末尾，原边顺序不变')

  // 8) 边增量：修改非末尾边必须原地更新，不得因 INSERT OR REPLACE 被挪到末尾；created_at 保留
  const createdBefore = core.db(WORK).prepare('SELECT created_at FROM edges WHERE id = ?').get('ie-3').created_at
  core.setGraphMeta(WORK, '增量库', {
    ...patchTpl, changedEdges: [{ id: 'ie-3', source: 'iv-a', target: 'iv-c', relation: 'related', relationLabel: '修改后的关系' }],
    baseChildCount: 4, baseEdgeCount: 2, childCount: 4,
  })
  const updatedEdges = core.getGraphMeta(WORK, '增量库').edges
  assert.deepEqual(updatedEdges.map((edge) => edge.id), ['ie-3', 'ie-4'], '原地更新后 rowid 顺序不漂移')
  assert.equal(updatedEdges[0].relationLabel, '修改后的关系')
  assert.equal(core.db(WORK).prepare('SELECT created_at FROM edges WHERE id = ?').get('ie-3').created_at, createdBefore,
    '增量更新不得重写 created_at')

  // 9) 边增量：删除一条 + 尾部追加一条（同一个补丁内）
  core.setGraphMeta(WORK, '增量库', {
    ...patchTpl, removedEdgeIds: ['ie-4'], changedEdges: [{ id: 'ie-5', source: 'iv-b', target: 'iv-d', relation: 'related' }],
    baseChildCount: 4, baseEdgeCount: 2, childCount: 4,
  })
  assert.deepEqual(core.getGraphMeta(WORK, '增量库').edges.map((edge) => edge.id), ['ie-3', 'ie-5'],
    '删除 + 尾部追加后顺序仍与快照数组一致')

  // 10) 边增量基线不符：抛错并整体回滚（边与节点均不得被写脏）
  assert.throws(() => core.setGraphMeta(WORK, '增量库', {
    ...patchTpl, changedEdges: [{ id: 'ie-3', source: 'iv-a', target: 'iv-c', relation: 'related', relationLabel: '不应落盘' }],
    removedEdgeIds: ['ie-5'],
    baseChildCount: 4, baseEdgeCount: 99, childCount: 4,
  }), /边数已变化/)
  const afterMismatch = core.getGraphMeta(WORK, '增量库')
  assert.equal(afterMismatch.edges.length, 2)
  assert.equal(afterMismatch.edges[0].relationLabel, '修改后的关系', '基线失败必须整体回滚')
  assert.deepEqual(afterMismatch.edges.map((edge) => edge.id), ['ie-3', 'ie-5'])

  // 11) 整表替换路径仍可用（edges 给出时以完整数组为准，忽略增量字段）
  core.setGraphMeta(WORK, '增量库', {
    ...patchTpl, edges: [{ id: 'ie-6', source: 'iv-a', target: 'iv-d', relation: 'related' }],
    baseChildCount: 4, baseEdgeCount: 2, childCount: 4,
  })
  assert.deepEqual(core.getGraphMeta(WORK, '增量库').edges.map((edge) => edge.id), ['ie-6'])
})

await check('备份 / 完整性 / 关闭', () => {
  const target = backupDatabase(WORK, { dir: path.join(ROOT, 'backups') })
  assert.ok(fs.existsSync(target))
  assert.equal(inspectDatabase(WORK).valid, true)
  const fk = core.db(WORK).prepare('PRAGMA foreign_key_check').all()
  assert.deepEqual(fk, [], 'v3 真外键零违例')
  closeAllDatabases()
})

await check('AI 倒排索引经 SQLite 派生视图读图与正文，改名即时反映', () => {
  const aiWork = path.join(ROOT, 'ai-workdir')
  core.createWorkDir(aiWork)
  core.createKbsDir(aiWork, '索引库')
  core.setGraphMeta(aiWork, '索引库', { children: { 'plain-a': { name: '普通节点 A' } }, edges: [] })
  const doc = docs.createTopoDocument(aiWork, '索引库/plain-a', { title: '量子纠缠检索笔记', type: 'smart' })
  docs.writeTopoDocument(aiWork, '索引库/plain-a', doc.id, {
    schema: 'topomind.smart-document', version: 1, title: '量子纠缠检索笔记',
    blocks: [{ type: 'paragraph', content: [{ type: 'text', text: '量子纠缠是 RAGHIT9527 的核心概念' }] }],
  })
  const index = createAiIndexService({ getWorkDir: () => aiWork, fs: createAiIndexVirtualFs(() => aiWork) })
  const before = index.query({ question: '量子纠缠 RAGHIT9527' })
  assert.equal(before.hits.length, 1, '索引必须能从 SQLite 枚举出文档')
  assert.equal(before.hits[0].nodeName, '普通节点 A')
  assert.ok(before.hits[0].text.includes('RAGHIT9527'), '正文必须来自 content_json')
  core.setGraphMeta(aiWork, '索引库', { children: { 'plain-a': { name: 'AI 改名节点' } }, edges: [] })
  const after = index.query({ question: '量子纠缠 RAGHIT9527' })
  assert.equal(after.hits[0].nodeName, 'AI 改名节点', '图元信息每次查询按 SQL 重算')
  assert.equal(after.hits[0].breadcrumb, '索引库 / AI 改名节点')
  closeAllDatabases()
})

// ---------- P0-7 学习统计单一事务刷新（db:flushLearningStats） ----------
const pad2 = (value) => String(value).padStart(2, '0')
const dateKeyOffset = (offsetDays) => {
  const d = new Date()
  d.setDate(d.getDate() + offsetDays)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}
const timestampOf = (dateKey, hour = 9, minute = 0) => {
  const [year, month, day] = dateKey.split('-').map(Number)
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime()
}
const baseLearningMeta = () => ({
  version: '1.0',
  settings: { idleThreshold: 180, dailyGoal: 7200 },
  summary: { totalDuration: 0, currentStreak: 0, longestStreak: 0, lastActiveDate: '' },
})
const learningRows = (workDir) => Object.fromEntries(
  core.db(workDir).prepare('SELECT date_key, payload_json FROM learning_stats ORDER BY date_key').all()
    .map((row) => [row.date_key, JSON.parse(row.payload_json)]),
)
const seedLearningDay = (workDir, dateKey, totalDuration, sessionId) => {
  core.writeLearningStatsData(workDir, dateKey, {
    date: dateKey,
    totalDuration,
    sessions: sessionId
      ? [{ id: sessionId, startTime: timestampOf(dateKey, 9), endTime: timestampOf(dateKey, 9, 1), duration: totalDuration, date: dateKey }]
      : [],
  })
}
/** 旧渲染侧 doFlush 的参考实现（读日期 → 合并片段 → 写日期 → 读时长索引派生摘要 → 写 meta）。 */
const parseLocalDateKey = (dateStr) => {
  const [year, month, day] = dateStr.split('-').map(Number)
  return new Date(year, (month || 1) - 1, day || 1)
}
const referenceSummary = (durationByDate) => {
  const activeDates = Object.entries(durationByDate)
    .filter(([, duration]) => Number.isFinite(duration) && duration > 0)
    .map(([date]) => date)
    .sort()
  let totalDuration = 0
  Object.values(durationByDate).forEach((duration) => { if (Number.isFinite(duration)) totalDuration += duration })
  let longestStreak = 0
  let currentLongestRun = 0
  activeDates.forEach((date, index) => {
    if (index === 0) {
      currentLongestRun = 1
    } else {
      const previous = parseLocalDateKey(activeDates[index - 1])
      const current = parseLocalDateKey(date)
      const diffDays = Math.floor((current.getTime() - previous.getTime()) / (1000 * 3600 * 24))
      currentLongestRun = diffDays === 1 ? currentLongestRun + 1 : 1
    }
    if (currentLongestRun > longestStreak) longestStreak = currentLongestRun
  })
  let currentStreak = 0
  let lastActiveDate = ''
  if (activeDates.length > 0) {
    lastActiveDate = activeDates[activeDates.length - 1]
    currentStreak = 1
    for (let index = activeDates.length - 1; index > 0; index -= 1) {
      const current = parseLocalDateKey(activeDates[index])
      const previous = parseLocalDateKey(activeDates[index - 1])
      const diffDays = Math.floor((current.getTime() - previous.getTime()) / (1000 * 3600 * 24))
      if (diffDays !== 1) break
      currentStreak += 1
    }
  }
  return { totalDuration, currentStreak, longestStreak, lastActiveDate }
}
const legacyFlushLearningStats = (workDir, request) => {
  const affected = new Set([request.currentDate, ...request.segments.map((segment) => segment.date)])
  const dayRecords = new Map()
  for (const dateStr of affected) {
    let dayData = core.readLearningStatsData(workDir, dateStr)
    if (!dayData || !dayData.date) dayData = { date: dateStr, totalDuration: 0, sessions: [] }
    else if (!Array.isArray(dayData.sessions)) dayData.sessions = []
    dayRecords.set(dateStr, dayData)
  }
  for (const segment of request.segments) {
    const dayData = dayRecords.get(segment.date)
    if (!dayData) continue
    const previousTotal = dayData.totalDuration || 0
    const existingIdx = dayData.sessions.findIndex((session) => session.id === segment.id)
    const previousDuration = existingIdx >= 0 ? Math.max(0, dayData.sessions[existingIdx].duration || 0) : 0
    if (existingIdx >= 0) dayData.sessions[existingIdx] = segment
    else dayData.sessions.push(segment)
    dayData.totalDuration = Math.max(0, previousTotal + (segment.duration - previousDuration))
    dayData.sessions.sort((a, b) => a.startTime - b.startTime)
  }
  for (const [dateStr, dayData] of dayRecords.entries()) {
    core.writeLearningStatsData(workDir, dateStr, dayData)
  }
  const nextMeta = JSON.parse(JSON.stringify(request.meta))
  nextMeta.summary = referenceSummary(core.readLearningStatsSummary(workDir, 1000))
  core.writeLearningStatsData(workDir, null, nextMeta)
}

await check('P0-7 学习统计单事务刷新与旧链路逐字段一致（跨日 rollover / 长时长累加）', () => {
  const flushWork = path.join(ROOT, 'learning-flush-work')
  const legacyWork = path.join(ROOT, 'learning-legacy-work')
  core.createWorkDir(flushWork)
  core.createWorkDir(legacyWork)
  for (const work of [flushWork, legacyWork]) {
    seedLearningDay(work, dateKeyOffset(-5), 100, 'h5')
    seedLearningDay(work, dateKeyOffset(-4), 120, 'h4')
    seedLearningDay(work, dateKeyOffset(-3), 130, 'h3')
    seedLearningDay(work, dateKeyOffset(-2), 0, null)
    seedLearningDay(work, dateKeyOffset(-1), 300, 'h1')
  }
  const today = dateKeyOffset(0)
  const yesterday = dateKeyOffset(-1)
  const runBoth = (request) => {
    const result = core.flushLearningStats(flushWork, request)
    legacyFlushLearningStats(legacyWork, request)
    assert.deepEqual(
      learningRows(flushWork),
      learningRows(legacyWork),
      `flushLearningStats 与旧链路结果必须逐字段一致（currentDate=${request.currentDate}）`,
    )
    return result
  }

  // A) 首次刷新：写入当日 50s，摘要形状与旧链路一致
  const stepA = runBoth({
    currentDate: today,
    segments: [{
      id: 's1', startTime: timestampOf(today, 9), endTime: timestampOf(today, 9, 1), duration: 50, date: today,
      context: { pageType: 'document', kbPath: 'KB', documentId: 'doc-1', documentTitle: '性能笔记' },
    }],
    meta: baseLearningMeta(),
  })
  assert.equal(stepA.changed, true)
  assert.equal(stepA.totals[today], 50)
  assert.deepEqual(stepA.meta.summary, {
    totalDuration: 700, currentStreak: 2, longestStreak: 3, lastActiveDate: today,
  })
  const todayRowA = learningRows(flushWork)[today]
  assert.equal(todayRowA.totalDuration, 50)
  assert.equal(todayRowA.sessions.length, 1)
  assert.equal(todayRowA.sessions[0].context.documentTitle, '性能笔记')
  assert.equal(learningRows(flushWork).meta.compactedAt, today)

  // B) 长时长累加：同一 session id duration 50 → 120（delta +70）
  const stepB = runBoth({
    currentDate: today,
    segments: [{
      id: 's1', startTime: timestampOf(today, 9), endTime: timestampOf(today, 10), duration: 120, date: today,
      context: { pageType: 'document', kbPath: 'KB' },
    }],
    meta: { ...stepA.meta },
  })
  assert.equal(stepB.changed, true)
  assert.equal(stepB.totals[today], 120)
  assert.equal(stepB.meta.summary.totalDuration, 770)
  assert.equal(learningRows(flushWork)[today].sessions.length, 1, '同 id 会话替换而不是重复追加')

  // C) 跨日 rollover：旧的一天 30s + 新的一天 10s
  const rollOld = { id: 'roll', startTime: timestampOf(yesterday, 23, 30), endTime: timestampOf(today, 0, 0), duration: 30, date: yesterday, context: { pageType: 'document' } }
  const rollNew = { id: 'roll', startTime: timestampOf(today, 0, 0), endTime: timestampOf(today, 0, 10), duration: 10, date: today, context: { pageType: 'document' } }
  const stepC = runBoth({ currentDate: yesterday, segments: [rollOld, rollNew], meta: { ...stepB.meta } })
  assert.equal(stepC.changed, true)
  assert.equal(stepC.totals[yesterday], 330)
  assert.equal(stepC.totals[today], 130)
  assert.equal(stepC.meta.summary.totalDuration, 810)
  const todaySessions = learningRows(flushWork)[today].sessions
  assert.deepEqual(todaySessions.map((s) => s.id), ['roll', 's1'], '按 startTime 升序')
  assert.equal(todaySessions[0].duration, 10)

  // D) 旧日期快照补记（已切到新日期后回写昨天 30 → 45）
  const stepD = runBoth({
    currentDate: yesterday,
    segments: [{ ...rollOld, duration: 45 }],
    meta: { ...stepC.meta },
  })
  assert.equal(stepD.totals[yesterday], 345)
  assert.deepEqual(Object.keys(stepD.totals), [yesterday], 'totals 只含本次涉及日期')
  assert.equal(learningRows(flushWork)[today].totalDuration, 130, '未涉及的今日记录保持不变')
  assert.equal(stepD.meta.summary.totalDuration, 825)

  // D2) 同日多个 session 乱序写入后按 startTime 排序
  const stepE = runBoth({
    currentDate: today,
    segments: [
      { id: 'late', startTime: timestampOf(today, 15), endTime: timestampOf(today, 15, 10), duration: 5, date: today },
      { id: 'early', startTime: timestampOf(today, 7), endTime: timestampOf(today, 7, 10), duration: 7, date: today },
    ],
    meta: { ...stepD.meta },
  })
  assert.deepEqual(learningRows(flushWork)[today].sessions.map((s) => s.id), ['roll', 'early', 's1', 'late'])
  assert.equal(stepE.totals[today], 142)
})

await check('P0-7 学习统计刷新同内容 no-op 不写库，外部写入后按 updated_at 重读', () => {
  const work = path.join(ROOT, 'learning-noop-work')
  core.createWorkDir(work)
  const today = dateKeyOffset(0)
  const request = {
    currentDate: today,
    segments: [{ id: 's-noop', startTime: timestampOf(today, 8), endTime: timestampOf(today, 8, 5), duration: 60, date: today }],
    meta: baseLearningMeta(),
  }
  const first = core.flushLearningStats(work, request)
  assert.equal(first.changed, true)
  assert.equal(first.totals[today], 60)
  assert.deepEqual(first.meta.summary, { totalDuration: 60, currentStreak: 1, longestStreak: 1, lastActiveDate: today })
  const stampsBefore = core.db(work).prepare('SELECT date_key, updated_at FROM learning_stats ORDER BY date_key').all()

  // 渲染侧下一轮 meta 已去掉主进程独占的 compactedAt
  const rendererMeta = { version: first.meta.version, settings: first.meta.settings, summary: first.meta.summary }
  const second = core.flushLearningStats(work, { ...request, meta: rendererMeta })
  assert.equal(second.changed, false, '相同内容必须 no-op')
  assert.equal(second.totals[today], 60)
  assert.deepEqual(second.meta, first.meta)
  assert.deepEqual(
    core.db(work).prepare('SELECT date_key, updated_at FROM learning_stats ORDER BY date_key').all(),
    stampsBefore,
    'no-op 不得刷新 updated_at',
  )

  // 外部写入同一行（updated_at 变化）：缓存必须失效，不能拿旧内存记录继续合并
  core.db(work).prepare('UPDATE learning_stats SET payload_json = ?, updated_at = updated_at + 7 WHERE date_key = ?')
    .run(JSON.stringify({
      date: today,
      totalDuration: 100,
      sessions: [{ id: 'external', startTime: timestampOf(today, 7), endTime: timestampOf(today, 7, 10), duration: 100, date: today }],
    }), today)
  const third = core.flushLearningStats(work, {
    currentDate: today,
    segments: [{ id: 's-later', startTime: timestampOf(today, 9), endTime: timestampOf(today, 9, 5), duration: 20, date: today }],
    meta: rendererMeta,
  })
  assert.equal(third.changed, true)
  assert.equal(third.totals[today], 120, '读取必须包含外部写入的 100s，而非缓存中的 60s')
  const row = core.readLearningStatsData(work, today)
  assert.deepEqual(row.sessions.map((s) => s.id), ['external', 's-later'])
  assert.equal(row.totalDuration, 120)
  assert.deepEqual(third.meta.summary, { totalDuration: 120, currentStreak: 1, longestStreak: 1, lastActiveDate: today })

  // 退出重启：关闭连接后重新打开，meta / 当日记录完整恢复，后续计时继续累加
  closeAllDatabases()
  const reopenedToday = core.readLearningStatsData(work, today)
  const reopenedMeta = core.readLearningStatsData(work)
  assert.equal(reopenedToday.totalDuration, 120)
  assert.deepEqual(reopenedToday.sessions.map((s) => s.id), ['external', 's-later'])
  assert.deepEqual(reopenedMeta.summary, third.meta.summary)
  const resumed = core.flushLearningStats(work, {
    currentDate: today,
    segments: [{ id: 's-resume', startTime: timestampOf(today, 10), endTime: timestampOf(today, 10, 10), duration: 10, date: today }],
    meta: { version: '1.0', settings: { idleThreshold: 180, dailyGoal: 7200 }, summary: reopenedMeta.summary },
  })
  assert.equal(resumed.changed, true)
  assert.equal(resumed.totals[today], 130)
  assert.deepEqual(resumed.meta.summary, { totalDuration: 130, currentStreak: 1, longestStreak: 1, lastActiveDate: today })
})

await check('P0-7 学习统计刷新：每日一次压缩、事务失败不污染 meta / 缓存 / 日期行', () => {
  // 1) 每日一次压缩
  const compactWork = path.join(ROOT, 'learning-compact-work')
  core.createWorkDir(compactWork)
  const today = dateKeyOffset(0)
  const expired = dateKeyOffset(-120)
  const recent = dateKeyOffset(-1)
  // 直接写 meta（不走 writeLearningStatsData 的压缩挂点），模拟旧库尚未压缩的状态
  core.db(compactWork).prepare('INSERT INTO learning_stats(date_key, payload_json, updated_at) VALUES (?, ?, ?)')
    .run('meta', JSON.stringify(baseLearningMeta()), 1000)
  seedLearningDay(compactWork, expired, 100, 'old')
  seedLearningDay(compactWork, recent, 200, 'recent')
  const first = core.flushLearningStats(compactWork, {
    currentDate: today,
    segments: [{ id: 's', startTime: timestampOf(today, 9), endTime: timestampOf(today, 9, 5), duration: 30, date: today }],
    meta: baseLearningMeta(),
  })
  assert.equal(first.compactedCount, 1)
  const afterFirst = learningRows(compactWork)
  assert.deepEqual(afterFirst[expired].sessions, [], '过期明细压缩为 []')
  assert.equal(afterFirst[expired].totalDuration, 100, '每日统计结果保留')
  assert.equal(afterFirst[recent].sessions.length, 1, '保留期内明细不得压缩')
  assert.equal(afterFirst.meta.compactedAt, today)

  // 同一天再次写入旧日期明细也不得二次压缩（每日一次）
  core.db(compactWork).prepare("UPDATE learning_stats SET payload_json = json_set(payload_json, '$.sessions', json('[{\"id\":\"back\"}]')) WHERE date_key = ?")
    .run(expired)
  const second = core.flushLearningStats(compactWork, {
    currentDate: today,
    segments: [{ id: 's', startTime: timestampOf(today, 9), endTime: timestampOf(today, 9, 10), duration: 40, date: today }],
    meta: { version: '1.0', settings: { idleThreshold: 180, dailyGoal: 7200 }, summary: first.meta.summary },
  })
  assert.equal(second.compactedCount, 0, '每日只压缩一次')
  assert.equal(learningRows(compactWork)[expired].sessions.length, 1, '同日不重复压缩')
  assert.equal(learningRows(compactWork).meta.compactedAt, today)
  assert.equal(second.totals[today], 40)

  // 2) 事务失败回滚且不污染 meta / 缓存
  const failWork = path.join(ROOT, 'learning-fail-work')
  core.createWorkDir(failWork)
  core.db(failWork).prepare('INSERT INTO learning_stats(date_key, payload_json, updated_at) VALUES (?, ?, ?)')
    .run('meta', JSON.stringify(baseLearningMeta()), 222)
  core.db(failWork).prepare('INSERT INTO learning_stats(date_key, payload_json, updated_at) VALUES (?, ?, ?)')
    .run(today, JSON.stringify({
      date: today,
      totalDuration: 10,
      sessions: [{ id: 'a', startTime: timestampOf(today, 8), endTime: timestampOf(today, 8, 1), duration: 10, date: today }],
    }), 111)
  seedLearningDay(failWork, expired, 100, 'old-expired')
  core.db(failWork).exec("CREATE TRIGGER tm_fail_meta BEFORE UPDATE ON learning_stats WHEN NEW.date_key = 'meta' BEGIN SELECT RAISE(ABORT, 'injected meta failure'); END")
  const failingMeta = { version: '1.0', settings: { idleThreshold: 180, dailyGoal: 9999 }, summary: { totalDuration: 0, currentStreak: 0, longestStreak: 0, lastActiveDate: '' } }
  assert.throws(() => core.flushLearningStats(failWork, {
    currentDate: today,
    segments: [{ id: 'b', startTime: timestampOf(today, 9), endTime: timestampOf(today, 9, 2), duration: 20, date: today }],
    meta: failingMeta,
  }), /injected meta failure/)

  const afterFail = learningRows(failWork)
  assert.equal(afterFail[today].totalDuration, 10, '失败回滚后日期总时长不变')
  assert.deepEqual(afterFail[today].sessions.map((s) => s.id), ['a'])
  assert.deepEqual(afterFail.meta, baseLearningMeta(), '失败回滚后 meta 不变（settings/summary/compactedAt 均不得写脏）')
  assert.equal(afterFail[expired].sessions.length, 1, '同事务内的压缩也必须回滚')
  assert.equal(core.db(failWork).prepare('SELECT updated_at FROM learning_stats WHERE date_key = ?').get(today).updated_at, 111)
  assert.equal(core.db(failWork).prepare('SELECT updated_at FROM learning_stats WHERE date_key = ?').get('meta').updated_at, 222)

  // 用不同 session 重试：若失败请求的合并结果污染了缓存，这里会得到 35 而非 15
  core.db(failWork).exec('DROP TRIGGER tm_fail_meta')
  const retry = core.flushLearningStats(failWork, {
    currentDate: today,
    segments: [{ id: 'c', startTime: timestampOf(today, 9), endTime: timestampOf(today, 9, 2), duration: 5, date: today }],
    meta: failingMeta,
  })
  assert.equal(retry.changed, true)
  assert.equal(retry.compactedCount, 1, '失败时本应执行的压缩在重试事务内完成')
  assert.equal(retry.totals[today], 15, '失败请求的合并结果不得留在缓存里')
  assert.deepEqual(retry.meta.summary, { totalDuration: 115, currentStreak: 1, longestStreak: 1, lastActiveDate: today })
  assert.deepEqual(learningRows(failWork)[today].sessions.map((s) => s.id), ['a', 'c'])
  assert.deepEqual(learningRows(failWork)[expired].sessions, [])
  assert.throws(
    () => core.flushLearningStats(failWork, { currentDate: 'not-a-date', segments: [], meta: {} }),
    /currentDate/,
  )
  closeAllDatabases()
})

const failed = results.filter((r) => !r.ok)
console.log(`\nDB_CORE: ${results.length - failed.length}/${results.length} passed`)
if (failed.length) {
  for (const f of failed) console.error(` - ${f.name}: ${f.error}`)
  process.exit(1)
}
