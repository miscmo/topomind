/**
 * SQLite 唯一真源 · 静态架构契约门禁。
 *
 * 目标：锁住「彻底去掉 fs / 目录语义」这条架构红线，防止后来者把
 * 文件系统 JSON 真源或 fs:* 通道悄悄加回来。
 */
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { buildContract, rustCommandName } from './gen-command-contracts.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const results = []
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }); console.log(`PASS  ${name}`) }
  catch (error) { results.push({ name, ok: false, error: error.message }); console.log(`FAIL  ${name} → ${error.message}`) }
}

const main = read('electron/main.js')
const preload = read('electron/preload.js')
const backend = read('src/core/db-backend.ts')
const dbService = read('electron/db-service.js')
const connection = read('electron/db/connection.js')
const schema = read('electron/db/schema.js')
const util = read('electron/db/util.js')
const repository = read('electron/db/repository.js')
const documents = read('electron/db/documents.js')
const attachments = read('electron/db/attachments.js')
const migrate = read('electron/db/migrate-legacy.js')
const bootstrap = read('electron/db/legacy-bootstrap.js')
const unifiedTree = read('electron/db/unified-tree.js')
const pkg = JSON.parse(read('package.json'))

const channels = (text, re) => Array.from(text.matchAll(re)).map((m) => m[1])
const mainChannels = channels(main, /ipcMain\.handle\('(db:[^']+)'/g)
const preloadChannels = channels(preload, /'(db:[^']+)'/g)
const backendChannels = channels(backend, /_call\('(db:[^']+)'/g)

check('69 个 db:* 能力在 main / preload / db-backend 三处一一对应', () => {
  assert.equal(mainChannels.length, 69, `main.js handler 数: ${mainChannels.length}`)
  assert.equal(new Set(mainChannels).size, 69)
  assert.equal(new Set(preloadChannels).size, 69)
  assert.equal(new Set(backendChannels).size, 69)
  for (const channel of mainChannels) {
    assert.ok(preloadChannels.includes(channel), `preload 白名单缺少 ${channel}`)
    assert.ok(backendChannels.includes(channel), `db-backend 缺少 ${channel}`)
  }
})

check('运行时主进程不再装配 file-service / fs:* 通道', () => {
  assert.ok(!main.includes("from './file-service.js'"))
  assert.ok(main.includes("from './db-service.js'"))
  const electronFiles = []
  const walkElectron = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name)
      if (entry.isDirectory()) walkElectron(p)
      else if (entry.name.endsWith('.js')) electronFiles.push(p)
    }
  }
  walkElectron(path.join(ROOT, 'electron'))
  for (const file of electronFiles) {
    assert.ok(!/from ['"][^'"]*file-service\.js['"]/.test(fs.readFileSync(file, 'utf8')),
      `${path.relative(ROOT, file)} 仍装配旧目录服务`)
  }
  assert.ok(!main.includes("ipcMain.handle('fs:"))
  assert.ok(!preload.includes("'fs:"))
  assert.ok(!backend.includes("'fs:"))
})

check('渲染层不再有 fs-backend / storage/file.ts', () => {
  assert.ok(!fs.existsSync(path.join(ROOT, 'src/core/fs-backend.ts')))
  assert.ok(!fs.existsSync(path.join(ROOT, 'src/core/storage/file.ts')))
  assert.ok(fs.existsSync(path.join(ROOT, 'src/core/db-backend.ts')))
  assert.ok(fs.existsSync(path.join(ROOT, 'src/core/storage/db.ts')))
  const srcFiles = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(p)
      else if (/\.(ts|tsx)$/.test(entry.name)) srcFiles.push(p)
    }
  }
  walk(path.join(ROOT, 'src'))
  for (const file of srcFiles) {
    const source = fs.readFileSync(file, 'utf8')
    assert.ok(!/from ['"][^'"]*fs-backend/.test(source), `${file} 仍引用 fs-backend`)
    assert.ok(!/from ['"][^'"]*storage\/file['"]/.test(source), `${file} 仍引用 storage/file`)
  }
})

check('node:sqlite 是唯一数据库驱动，无 native sqlite 依赖', () => {
  assert.ok(connection.includes("from 'node:sqlite'"))
  for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
    assert.ok(!/^(better-sqlite3|sqlite3|libsql|sql\.js|@libsql)/.test(dep), `不允许 native/wasm sqlite 依赖: ${dep}`)
  }
})

check('连接：WAL / 事务 / checkpoint / schema 版本 / 备份', () => {
  assert.ok(connection.includes('PRAGMA journal_mode = WAL'))
  assert.ok(connection.includes('PRAGMA foreign_keys = ON'))
  assert.ok(connection.includes('BEGIN IMMEDIATE'))
  assert.ok(connection.includes('wal_checkpoint(TRUNCATE)'))
  assert.ok(connection.includes('VACUUM INTO'))
  assert.ok(schema.includes('SCHEMA_VERSION'))
  assert.ok(schema.includes('USING fts5'))
  assert.ok(schema.includes('workspace_id'))
})

check('schema 覆盖全部知识库实体，附件字节不入库', () => {
  for (const table of ['app_config', 'kbs', 'rooms', 'nodes', 'edges', 'documents', 'attachment_refs', 'trash_items', 'doc_links', 'learning_stats', 'doc_fts']) {
    assert.ok(schema.includes(table), `缺少表 ${table}`)
  }
  assert.ok(schema.includes('content_bytes BLOB'), '导入型文档原样字节须入库')
  assert.ok(!/CREATE TABLE IF NOT EXISTS blobs/.test(schema), '附件二进制不入库（仍在 COS）')
  assert.ok(attachments.includes('storage.upload('), '附件字节写入 COS')
})

check('assetScope 冻结：写图复用已有 scope，path-v1 规则不漂移', () => {
  assert.ok(util.includes('assetScope 冻结'))
  assert.ok(util.includes('existing?.scope') || util.includes('existing.scope'))
  assert.ok(dbService.includes('cardAssetKey'))
  assert.ok(attachments.includes('storageKeyFor'))
  assert.ok(read('electron/services/storage/storage-key.js').includes("ASSET_SCOPE_PATH_V1 = 'path-v1'"))
  assert.ok(read('electron/services/storage/storage-key.js').includes("ROOT_ASSET_SCOPE = '__ROOT__'"))
})

check('旧目录语义只允许存在于迁移器 / legacy 文件', () => {
  const runtime = [dbService, connection, schema, util, repository, documents, attachments]
  for (const [index, source] of runtime.entries()) {
    assert.ok(!/readdirSync\([^)]*'kbs'|_graph\.json|tree\.json/.test(source.replace(/\*[^*]*\*\//g, '')),
      `运行时 DB 模块 ${index} 仍含目录语义`)
  }
  assert.ok(migrate.includes('唯一'), '迁移器必须显式声明迁移期专用')
})

check('旧档升级引导是唯一运行时迁移入口，且只迁移一次', () => {
  assert.ok(dbService.includes('ensureLegacyWorkspaceMigrated'))
  assert.ok(dbService.includes('ensureLegacy: (root)'))
  assert.ok(repository.includes('ensureLegacy(root)'), 'isValidWorkDir 必须先跑升级引导')
  assert.ok(bootstrap.includes('legacy_migrated_at') && bootstrap.includes('importLegacyWorkspace'))
  assert.ok(bootstrap.includes('checked.has(root)') && bootstrap.includes('storageKeyFromAttachmentRef'))
  assert.ok(migrate.includes('markMigrated !== false'), '导入外部 KB 不得盖本库迁移戳')
  const runtime = [dbService, connection, schema, util, repository, documents, attachments]
  for (const [index, source] of runtime.entries()) {
    assert.ok(!/importLegacyWorkspace\(|legacy_migrated_at/.test(source),
      `运行时 DB 模块 ${index} 不得自行触发迁移（只能经升级引导）`)
  }
})

check('能力门面按 SQLite 仓储装配，AI/pi/日志仍走既有通道', () => {
  assert.ok(dbService.includes('createRepository'))
  assert.ok(dbService.includes('createDocumentRepository'))
  assert.ok(dbService.includes('createAttachmentRepository'))
  assert.ok(main.includes("ipcMain.handle('pi:sessions:list'"))
  assert.ok(main.includes("ipcMain.handle('log:write'"))
  assert.ok(main.includes("ipcMain.handle('ai:config:get'"))
  assert.ok(main.includes("ipcMain.handle('storage:config:get'"))
  assert.ok(main.includes("protocol.handle('local-file'"))
  assert.ok(main.includes("parsedUrl.hostname === 'tm-db'"), '导入型文档字节须由 SQLite 协议流出')
})

check('AI 倒排索引由 SQLite 派生视图供源，不再按业务目录建索引', () => {
  assert.ok(main.includes('createAiIndexVirtualFs'), 'main 必须给 AI 索引服务注入 SQLite 视图')
  assert.ok(main.includes('fs: createAiIndexVirtualFs(currentAiWorkDir)'))
  const aiView = read('electron/db/ai-index-view.js')
  assert.ok(aiView.includes('readGraphMeta') && aiView.includes('rowToDocItem'))
  assert.ok(aiView.includes('getActiveDatabase') && aiView.includes('openDatabase'))
  assert.ok(!/writeFileSync\(|mkdirSync\(|rmSync\(/.test(aiView), '业务派生视图只读，不得写回目录')
})

check('统一文档树与双链保持渲染层契约，且只经 SQL 视图运行', () => {
  assert.ok(unifiedTree.includes('createUnifiedDocumentTreeService'))
  assert.ok(unifiedTree.includes('virtualFs') && unifiedTree.includes('INSERT OR REPLACE INTO meta'))
  assert.ok(!unifiedTree.includes('readdirSync(path.join(root'), '不得按真实目录树扫描')
  assert.ok(repository.includes('unifiedTree(workDir).listTreeLevel'))
  assert.ok(repository.includes('searchDocuments(workDir, q'))
  assert.ok(repository.includes('countDocumentLinks'), '反向链接必须给出引用次数')
  assert.ok(repository.includes('incoming, outgoing,') && repository.includes('status:'), '双链返回形状须与 DocumentRelations 对齐')
})

check('GUI 夹具经只读 SQLite 视图读旧档，绝不写回目录', () => {
  const shim = read('scripts/lib/db-gui-fs.mjs')
  assert.ok(shim.includes("from 'node:sqlite'") && shim.includes('readGraphMeta'))
  assert.ok(shim.includes('readOnly: true'), '适配层必须只读打开数据库做断言')
  assert.ok(!/mkdirSync|rmSync/.test(shim.replace(/\*[^*]*\*\//g, '')), '适配层不得建/删目录')
  assert.ok(shim.includes('UPDATE documents SET content_json'), '夹具直接改盘须翻译成 SQL，不得写回目录')
  const guiScripts = fs.readdirSync(path.join(ROOT, 'scripts')).filter((f) => f.includes('gui') && f.endsWith('.mjs'))
  // verify-db-gui 是纯 SQLite 夹具，必须能用真实 fs 断言「没有 kbs/ 目录」。
  const legacyReaders = guiScripts.filter((f) => {
    if (f === 'verify-db-gui.mjs') return false
    const source = fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8')
    return /_graph\.json|tree\.json|\.trash/.test(source)
  })
  assert.ok(legacyReaders.length > 10, `应覆盖历史 GUI 夹具，实际 ${legacyReaders.length}`)
  for (const file of legacyReaders) {
    const source = fs.readFileSync(path.join(ROOT, 'scripts', file), 'utf8')
    assert.ok(source.includes("from './lib/db-gui-fs.mjs'"), `${file} 仍按目录真源断言`)
  }
})

check('工作区引导与退出都管理 DB 连接生命周期', () => {
  assert.ok(main.includes('openDatabase(normalizedWorkDir)'))
  assert.ok((main.match(/closeAllDatabases\(\)/g) || []).length >= 3)
  assert.ok(dbService.includes('requireValidWorkDir'))
})

check('门禁入口登记新 db 验证项', () => {
  const all = read('scripts/verify-all.mjs')
  assert.ok(all.includes('verify:db:core'))
  assert.ok(all.includes('verify:db:contracts'))
  assert.ok(pkg.scripts['verify:db:core'])
  assert.ok(pkg.scripts['verify:db:contracts'])
  assert.ok(all.includes('verify:rust:parity'), 'Rust 黄金对拍须进入全量门禁')
  assert.ok(pkg.scripts['verify:rust:parity'])
})

check('Rust 宿主化能力契约由源码机器生成，无手写白名单漂移', () => {
  const generator = read('scripts/gen-command-contracts.mjs')
  const contract = JSON.parse(read('rust/contracts/commands.json'))
  assert.ok(generator.includes('const ALLOWED_CHANNELS'), '生成器必须读取 preload 白名单')
  assert.ok(generator.includes('ipcMain\\.handle'), '生成器必须读取 main handler')
  assert.deepEqual(contract.generatedFrom, ['electron/main.js', 'electron/preload.js', 'src/core/db-backend.ts'])
  assert.equal(contract.counts.handlers, 114)
  assert.equal(contract.counts.whitelist, 113)
  assert.equal(contract.counts.dbChannels, 69)
  assert.equal(contract.counts.dbBackendCalls, 69)
  assert.equal(contract.commands.length, 114)
  const names = contract.commands.map((c) => c.rustCommand)
  assert.equal(new Set(names).size, names.length, 'rustCommand 命名冲突')
  for (const command of contract.commands) {
    assert.ok(/^[a-z0-9_]+$/.test(command.rustCommand), `${command.channel} 命名非法`)
    assert.equal(command.rustCommand, rustCommandName(command.channel), `${command.channel} 与命名规则不一致`)
    if (command.channel.startsWith('db:')) {
      assert.ok(command.inDbBackend, `${command.channel} 未出现在 db-backend.ts`)
      assert.ok(command.rendererCallable, `${command.channel} 未在 preload 放行`)
    }
  }
  const monitor = contract.commands.find((c) => c.channel === 'monitor:open')
  assert.ok(monitor && monitor.rendererCallable === false, '仅主进程 handler 不得隐式放行给渲染层')
  assert.equal(contract.commands.filter((c) => c.rendererCallable).length, 113)
  // 产物必须与源码实时一致；生成器可 import，无副作用。
  assert.equal(JSON.stringify(buildContract()), JSON.stringify(contract), '契约产物已过期，请运行 npm run gen:command-contracts')
  assert.ok(pkg.scripts['gen:command-contracts'] && pkg.scripts['verify:command:contracts'])
})

const failed = results.filter((r) => !r.ok)
console.log(`\nDB_CONTRACTS: ${results.length - failed.length}/${results.length} passed`)
if (failed.length) process.exit(1)
