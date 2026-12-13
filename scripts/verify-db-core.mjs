/**
 * SQLite 唯一真源核心门禁：真跑仓储层（不用 Electron、不用 COS 凭证）。
 *
 * 覆盖：建库 / schema / 事务 / 图往返 / 文档 / 配置 / 回收站 / FTS /
 * 冻结 assetScope / 旧目录迁移 golden 比对 / 备份与完整性。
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
import { importLegacyWorkspace, importLegacyKB } from '../electron/db/migrate-legacy.js'
import { ensureLegacyWorkspaceMigrated, resetLegacyBootstrapCache } from '../electron/db/legacy-bootstrap.js'
import { closeAllDatabases, inspectDatabase, backupDatabase } from '../electron/db/connection.js'
import { storageKeyFromAttachmentRef } from '../electron/services/storage/storage-key.js'
import { cardTreeKey } from '../electron/services/unified-document-tree-service.js'
import { graphMetaComparisonKey, GRAPH_SHARD_COUNT } from '../electron/services/graph-meta-service.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-db-core-'))
const WORK = path.join(ROOT, 'workdir')
const results = []
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`PASS  ${name}`) }
  catch (error) { results.push({ name, ok: false, error: error.message }); console.log(`FAIL  ${name} → ${error.message}`) }
}

// 内存字节仓替身：COS 接口的 5 项能力，key 逐字节记录以便断言 path-v1 不漂移。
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
  readLegacyConfig: () => ({ version: 1, storage: { driver: 'cos' } }),
  writeLegacyConfig: () => {},
  ensureLegacy: (root) => ensureLegacyWorkspaceMigrated(root),
})
const docs = createDocumentRepository(core)
const attachments = createAttachmentRepository(core)
Object.assign(core, {
  restoreDocument: docs.restoreTrashDocument,
  restoreAttachment: attachments.restoreTrashAttachmentById,
  showDialog: async () => [],
})

await check('createWorkDir 建立 SQLite 知识库且不含 kbs 目录', () => {
  const result = core.createWorkDir(WORK)
  assert.equal(result.valid, true)
  assert.ok(fs.existsSync(path.join(WORK, 'topomind.db')))
  assert.ok(!fs.existsSync(path.join(WORK, 'kbs')), '不允许再建 kbs 目录树')
  assert.equal(inspectDatabase(WORK).valid, true)
})

await check('isValidWorkDir 以 SQLite 为准', () => {
  assert.equal(core.isValidWorkDir(WORK).valid, true)
  assert.equal(core.isValidWorkDir(path.join(ROOT, 'missing')).valid, false)
})

await check('知识库 / 图写入与读取走 SQL，往返无损', () => {
  core.createKbsDir(WORK, '计算机')
  assert.deepEqual(core.listKBs(WORK), [{ name: '计算机' }])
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
  const rows = core.db(WORK).prepare('SELECT scope, template_id, group_id FROM nodes WHERE node_id = ?').all('card-a')
  assert.equal(rows[0].scope, '计算机/card-a', 'assetScope 必须是冻结的旧 cardPath')
  assert.equal(rows[0].template_id, 'tpl-1')
  assert.equal(rows[0].group_id, 'grp-1')
})

await check('节点摘要 / 房间目标由 SQL 聚合得到', () => {
  const summaries = core.readRoomNodeSummaries(WORK, ['计算机'])
  assert.equal(summaries['计算机'].childCount, 2)
  const targets = core.listRoomNodeTargets(WORK)
  assert.ok(targets.some((t) => t.isRoot && t.path === '计算机'))
  assert.ok(targets.some((t) => t.path === '计算机/card-a'))
})

await check('配置写 SQLite，主进程独占段保留在 _config.json', async () => {
  const patched = await core.patchAppConfig(WORK, { roomZoomModes: { 计算机: 'normal' }, defaultNodeSize: { width: 4 } })
  assert.deepEqual(patched.roomZoomModes, { 计算机: 'normal' })
  assert.equal(patched.storage.driver, 'cos')
  assert.equal(core.db(WORK).prepare('SELECT value_json FROM app_config WHERE key = ?').get('defaultNodeSize')?.value_json, '{"width":4}')
})

await check('文档 CRUD + FTS + 双链全部在库内', async () => {
  const item = await docs.createTopoDocument(WORK, '计算机/card-a', { type: 'smart', title: '笔记一' })
  assert.match(item.id, /^doc_[0-9a-f]{32}$/)
  await docs.writeTopoDocument(WORK, '计算机/card-a', item.id, {
    schema: 'topomind.smart-document', version: 1, title: '笔记一',
    blocks: [{ id: 'b1', type: 'paragraph', content: [{ type: 'text', text: '向量数据库 与 拓扑' }] },
      { id: 'b2', type: 'docLink', props: { docId: 'doc_target' } }],
  })
  const content = await docs.readTopoDocument(WORK, '计算机/card-a', item.id)
  assert.equal(content.blocks.length, 2)
  assert.equal(content.id, item.id)
  const fts = core.db(WORK).prepare('SELECT doc_id FROM doc_fts WHERE doc_fts MATCH ?').all('拓扑')
  assert.equal(fts.length, 1)
  assert.equal(core.db(WORK).prepare('SELECT dst_doc_id FROM doc_links WHERE src_doc_id = ?').get(item.id)?.dst_doc_id, 'doc_target')
  assert.equal(core.listDocumentBacklinks(WORK, 'doc_target')[0].docId, item.id)
  const backlink = core.listDocumentBacklinks(WORK, 'doc_target')[0]
  assert.ok(backlink.references >= 1 && backlink.breadcrumb && backlink.nodeName)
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
  assert.ok(resolution.cardPath && resolution.sourceLabel)
  assert.equal(core.resolveDocumentById(WORK, 'doc_missing').status, 'missing')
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
  const row = core.db(WORK).prepare('SELECT content_bytes, content_json FROM documents WHERE id = ?').get(imported[0].id)
  assert.ok(row.content_bytes.length > 0)
  assert.match(row.content_json, /topomind.imported-document/)
  const child = await docs.importLocalDocuments(WORK, '计算机/card-a',
    { type: 'html', parentId: imported[0].id, sourcePaths: [source] })
  assert.equal(core.db(WORK).prepare('SELECT parent_id FROM documents WHERE id = ?').get(child[0].id).parent_id, imported[0].id)
  await assert.rejects(() => docs.importLocalDocuments(WORK, '计算机/card-a',
    { type: 'html', parentId: 'doc_not_exist', sourcePaths: [source] }), /父文档不存在/)
})

await check('附件引用进 SQLite、二进制在 COS，key 保持 path-v1', async () => {
  const ref = await attachments.writeAttachmentBase64(WORK, '计算机/card-a', 'diagram.png', 'image/png', Buffer.from('PNGDATA').toString('base64'))
  assert.equal(ref, '_attach/diagram.png')
  assert.ok(blobs.has('计算机/card-a/_attach/diagram.png'))
  assert.equal(core.db(WORK).prepare('SELECT blob_key FROM attachment_refs WHERE ref = ?').get(ref).blob_key, '计算机/card-a/_attach/diagram.png')
  const list = await attachments.listAttachments(WORK, '计算机/card-a')
  assert.equal(list.length, 1)
  assert.equal(list[0].isImage, true)
  const url = await attachments.getAttachmentAbsoluteUrl(WORK, '计算机/card-a', ref)
  assert.ok(url.includes('计算机/card-a/_attach/diagram.png'))
})

await check('renameKB 不重算 assetScope', () => {
  core.renameKB(WORK, '计算机', '计算机科学')
  const row = core.db(WORK).prepare("SELECT scope FROM nodes WHERE node_id = 'card-a'").get()
  assert.equal(row.scope, '计算机/card-a')
})

await check('跨房间移动节点冻结 scope 且连线按 SQL 重分配', async () => {
  core.setGraphMeta(WORK, '目标房间', { children: {}, edges: [] })
  const before = core.db(WORK).prepare("SELECT scope FROM nodes WHERE node_id = 'card-a'").get().scope
  const result = await docs.moveTopoNodesToRoom(WORK, '计算机', ['card-a'], '目标房间')
  assert.equal(result.moved[0], 'card-a')
  const after = core.db(WORK).prepare("SELECT scope, room_id FROM nodes WHERE node_id = 'card-a'").get()
  assert.equal(after.scope, before, 'assetScope 冻结')
  assert.equal(after.room_id, '目标房间')
})

await check('关联 cardRef / 删节点裁边 / 回收站恢复保持渲染层契约', () => {
  core.setGraphMeta(WORK, '契约库', {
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
  core.updateNodeLinkedDocuments(WORK, '契约库/n-a', [])
  assert.equal(core.getGraphMeta(WORK, '契约库').children['n-a'].linkedDocuments, undefined,
    '空关联的旧档语义是字段不存在')

  // 删节点目录要裁掉父房间里指向它的边，无关边必须保留。
  core.deleteKbsDir(WORK, '契约库/n-b', { label: 'B' })
  const cut = core.getGraphMeta(WORK, '契约库').edges.map((edge) => edge.id)
  assert.deepEqual(cut, ['ce-3'])
  const item = core.listTrashKBs(WORK).find((entry) => entry.originalPath === '契约库/n-b')
  assert.ok(item?.trashName)
  core.restoreTrashKB(WORK, item.trashName)
  assert.deepEqual(core.getGraphMeta(WORK, '契约库').edges.map((edge) => edge.id).sort(),
    ['ce-1', 'ce-2', 'ce-3'], '恢复时连线原样插回')
})

await check('备份 / 完整性 / 关闭', () => {
  const target = backupDatabase(WORK, { dir: path.join(ROOT, 'backups') })
  assert.ok(fs.existsSync(target))
  assert.equal(inspectDatabase(WORK).valid, true)
  closeAllDatabases()
})

// ---- 旧目录迁移 golden ----
await check('旧目录一次性迁移：图/文档/附件 key 往返一致', () => {
  const LEGACY = path.join(ROOT, 'legacy')
  const kb = path.join(LEGACY, 'kbs', '旧库')
  fs.mkdirSync(path.join(kb, '_docs'), { recursive: true })
  fs.writeFileSync(path.join(LEGACY, '_config.json'), JSON.stringify({ version: 1, roomZoomModes: { 旧库: 'far' } }), 'utf8')
  const meta = {
    children: { 'card-x': { name: 'X', x: 1, y: 2, templateId: 'tpl', groupId: 'g' } },
    edges: [{ id: 'edge-1', source: 'card-x', target: 'card-y', relation: 'subordinate', weight: 'minor' }],
    zoom: 1, pan: { x: 0, y: 0 }, grid: { width: 32, height: 32 },
  }
  fs.writeFileSync(path.join(kb, '_graph.json'), JSON.stringify(meta), 'utf8')
  const docId = 'doc_' + 'a'.repeat(32)
  fs.writeFileSync(path.join(kb, '_docs', `${docId}.tdoc.json`),
    JSON.stringify({ schema: 'topomind.smart-document', version: 1, title: '旧文档', blocks: [] }), 'utf8')
  fs.writeFileSync(path.join(kb, '_docs', 'tree.json'), JSON.stringify({
    version: 2, documents: { [docId]: { id: docId, type: 'smart', title: '旧文档', path: `${docId}.tdoc.json`, parentId: null, sortOrder: 0, createdAt: 1, updatedAt: 1, version: 1 } },
  }), 'utf8')
  const stats = importLegacyWorkspace(LEGACY, { verify: true, keyFor: (scope, ref) => `${scope}/${ref}` })
  assert.equal(stats.mismatches.length, 0)
  assert.ok(stats.nodes >= 1 && stats.edges >= 1 && stats.documents >= 1)
  const database = core.conn(LEGACY).db
  assert.equal(database.prepare('SELECT scope FROM nodes WHERE node_id = ?').get('card-x').scope, '旧库/card-x')
  assert.equal(database.prepare('SELECT value_json FROM app_config WHERE key = ?').get('roomZoomModes')?.value_json, '{"旧库":"far"}')
  assert.ok(database.prepare('SELECT 1 FROM documents WHERE id = ?').get(docId))
  void GRAPH_SHARD_COUNT
  closeAllDatabases()
})

// ---- 升级引导 / 外部知识库导入 ----
await check('旧档进入工作区自动迁移且幂等（isValidWorkDir → SQLite）', () => {
  const AUTO = path.join(ROOT, 'auto')
  const kb = path.join(AUTO, 'kbs', '自动库')
  fs.mkdirSync(path.join(kb, '_docs'), { recursive: true })
  fs.writeFileSync(path.join(AUTO, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.writeFileSync(path.join(kb, '_graph.json'), JSON.stringify({
    children: { 'card-z': { name: 'Z', x: 3, y: 4 } }, edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }), 'utf8')
  const docId = 'doc_' + 'b'.repeat(32)
  fs.writeFileSync(path.join(kb, '_docs', `${docId}.tdoc.json`),
    JSON.stringify({ schema: 'topomind.smart-document', version: 1, blocks: [{ url: '_attach/pic.png' }] }), 'utf8')
  fs.writeFileSync(path.join(kb, '_docs', 'tree.json'), JSON.stringify({
    version: 2,
    documents: { [docId]: { id: docId, type: 'smart', title: '自动迁移文档', path: `${docId}.tdoc.json`, parentId: null, sortOrder: 0, updatedAt: 1 } },
  }), 'utf8')
  assert.equal(fs.existsSync(path.join(AUTO, 'topomind.db')), false, '旧档夹具不应预先建库')
  assert.equal(core.isValidWorkDir(AUTO).valid, true, 'isValidWorkDir 应触发自动迁移并放行')
  const database = core.conn(AUTO).db
  assert.ok(database.prepare("SELECT value FROM meta WHERE key = 'legacy_migrated_at'").get()?.value)
  assert.equal(database.prepare('SELECT scope FROM nodes WHERE node_id = ?').get('card-z').scope, '自动库/card-z')
  assert.equal(database.prepare('SELECT blob_key FROM attachment_refs WHERE ref = ?').get('_attach/pic.png').blob_key,
    '自动库/_attach/pic.png', 'COS key 必须保持 path-v1 不变')
  assert.equal(ensureLegacyWorkspaceMigrated(AUTO), null, '有迁移戳时不得重复迁移')
  resetLegacyBootstrapCache()
  assert.equal(ensureLegacyWorkspaceMigrated(AUTO), null, '清缓存后仍由迁移戳保证幂等')
  assert.equal(database.prepare('SELECT COUNT(*) n FROM nodes').get().n, 1, '不得重复插入节点')
  closeAllDatabases()
})

await check('节点目录 _docs 无 _graph.json / 物理 _attach 也完整迁移', () => {
  const NODEONLY = path.join(ROOT, 'node-docs')
  const kb = path.join(NODEONLY, 'kbs', '节点库')
  const docs = path.join(kb, 'plain-a', '_docs')
  const attach = path.join(kb, 'plain-a', '_attach')
  fs.mkdirSync(docs, { recursive: true })
  fs.mkdirSync(attach, { recursive: true })
  fs.writeFileSync(path.join(NODEONLY, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.writeFileSync(path.join(kb, '_graph.json'), JSON.stringify({ children: {}, edges: [] }), 'utf8')
  fs.writeFileSync(path.join(attach, 'pic.svg'), '<svg/>', 'utf8')
  const docId = 'doc_' + 'c'.repeat(32)
  fs.writeFileSync(path.join(docs, `${docId}.tdoc.json`),
    JSON.stringify({ schema: 'topomind.smart-document', version: 1, blocks: [{ props: { url: '_attach/pic.svg' } }] }), 'utf8')
  fs.writeFileSync(path.join(docs, 'tree.json'), JSON.stringify({
    version: 2, documents: { [docId]: { id: docId, type: 'smart', title: '节点文档', path: `${docId}.tdoc.json`, parentId: null, sortOrder: 0, updatedAt: 1 } },
  }), 'utf8')
  const stats = importLegacyWorkspace(NODEONLY, { verify: true, keyFor: (scope, ref) => storageKeyFromAttachmentRef(scope, ref) })
  assert.equal(stats.mismatches.length, 0)
  const database = core.conn(NODEONLY).db
  assert.equal(database.prepare('SELECT scope FROM documents WHERE id = ?').get(docId).scope, '节点库/plain-a')
  assert.equal(database.prepare('SELECT blob_key FROM attachment_refs WHERE ref = ?').get('_attach/pic.svg').blob_key,
    '节点库/plain-a/_attach/pic.svg')
  assert.ok(stats.attachments >= 1, '物理附件目录必须登记引用')
  closeAllDatabases()
})

await check('导入外部旧 KB 走 SQLite 且不盖本库迁移戳', () => {
  const SRC = path.join(ROOT, 'external-kb')
  fs.mkdirSync(SRC, { recursive: true })
  fs.writeFileSync(path.join(SRC, '_graph.json'), JSON.stringify({
    children: { 'card-e': { name: 'E', x: 5, y: 6 } }, edges: [],
  }), 'utf8')
  const target = path.join(ROOT, 'import-target')
  core.createWorkDir(target)
  const dest = importLegacyKB(target, SRC, core)
  const database = core.conn(target).db
  assert.equal(dest, 'external-kb')
  assert.ok(database.prepare('SELECT 1 FROM kbs WHERE id = ?').get(dest))
  assert.equal(database.prepare('SELECT scope FROM nodes WHERE node_id = ?').get('card-e').scope, `${dest}/card-e`)
  assert.equal(database.prepare("SELECT 1 FROM meta WHERE key = 'legacy_migrated_at'").get(), undefined,
    '导入外部 KB 不等于本工作区旧档迁移完成')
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

const failed = results.filter((r) => !r.ok)
console.log(`\nDB_CORE: ${results.length - failed.length}/${results.length} passed`)
if (failed.length) {
  for (const f of failed) console.error(` - ${f.name}: ${f.error}`)
  process.exit(1)
}
