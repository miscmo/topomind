/**
 * HTML 文档导入框架门禁（纯 Node，不需要 Electron / 真实工作区）。
 *
 * 锁住三件事：
 *  1) 数据模型：引用 JSON 不含正文、载荷放在 _docs/_files/ 且不会被清单扫描当成文档；
 *  2) 唯一扩展点：类型 / 导入规格 / 上限 / 阅读器 / 菜单 / IPC / CSP / 事件目录全链路登记；
 *  3) 只读边界：写闸门、session 短路、iframe sandbox 白名单、导出按列表 title 命名。
 *
 * 渲染层与主进程各有一份上限常量（跨层不能互相 import），这里断言两者没有漂移。
 */
import { readGalaxyText } from './lib/source-galaxy.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readdirSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readMainProcessSource, readPreloadContractSource } from './lib/electron-sources.mjs'
import {
  TOPO_DOCUMENT_TYPES,
  TOPO_PANEL_DOCUMENT_TYPES,
  TOPO_IMPORTABLE_DOCUMENT_TYPES,
  isImportableDocumentType,
  isPanelDocumentType,
  isTopoDocumentType,
} from '../src/core/topoDocumentTypes.ts'
import {
  DOCUMENT_IMPORT_REGISTRY,
  getImportableDocumentDefinitions,
  importedDocumentExportFileName,
} from '../src/features/documents/services/documentImportRegistry.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (relativePath: string) => readGalaxyText(path.join(ROOT, relativePath))

let passed = 0
async function check(name: string, fn: () => void | Promise<void>) {
  await fn()
  passed += 1
  console.log(`  ok  ${name}`)
}

// ===== 1. 类型层 =====
await check('html 在落盘类型全集里，但不在新建菜单类型里', () => {
  assert.ok(TOPO_DOCUMENT_TYPES.includes('html'))
  assert.ok(!(TOPO_PANEL_DOCUMENT_TYPES as readonly string[]).includes('html'))
  assert.ok(isTopoDocumentType('html'))
  assert.ok(isImportableDocumentType('html'))
  assert.ok(!isPanelDocumentType('html'))
  assert.ok(!isImportableDocumentType('smart'))
  assert.ok(!isImportableDocumentType('pdf'))
  assert.deepEqual([...TOPO_IMPORTABLE_DOCUMENT_TYPES], ['html'])
})

await check('导入注册项由注册表统一给出，子菜单可直接遍历', () => {
  const definitions = getImportableDocumentDefinitions()
  assert.equal(definitions.length, TOPO_IMPORTABLE_DOCUMENT_TYPES.length)
  assert.deepEqual(DOCUMENT_IMPORT_REGISTRY.html.extensions, ['html', 'htm'])
  assert.equal(DOCUMENT_IMPORT_REGISTRY.html.mimeType, 'text/html')
  assert.equal(DOCUMENT_IMPORT_REGISTRY.html.type, 'html')
})

// ===== 2. 上限真源一致性 =====
let fileServiceSrc = ''
let mainSrc = ''
let preloadSrc = ''
let viteSrc = ''
await check('主进程与渲染层的导入上限 / 扩展名完全一致', async () => {
  fileServiceSrc = await read('scripts/legacy-fixtures/electron/file-service.js')
  mainSrc = readMainProcessSource()
  preloadSrc = readPreloadContractSource()
  viteSrc = await read('vite.config.js')

  const spec = DOCUMENT_IMPORT_REGISTRY.html
  const maxFileMatch = fileServiceSrc.match(/html:\s*\{[\s\S]{0,400}?maxFileBytes:\s*(\d+)\s*\*\s*1024\s*\*\s*1024/)
  const maxFilesMatch = fileServiceSrc.match(/TOPO_IMPORT_MAX_FILES\s*=\s*(\d+)/)
  const maxTotalMatch = fileServiceSrc.match(/TOPO_IMPORT_MAX_TOTAL_BYTES\s*=\s*(\d+)\s*\*\s*1024\s*\*\s*1024/)
  assert.ok(maxFileMatch, '主进程缺少 html.maxFileBytes')
  assert.ok(maxFilesMatch, '主进程缺少 TOPO_IMPORT_MAX_FILES')
  assert.ok(maxTotalMatch, '主进程缺少 TOPO_IMPORT_MAX_TOTAL_BYTES')
  assert.equal(Number(maxFileMatch[1]) * 1024 * 1024, spec.maxFileBytes)
  assert.equal(Number(maxFilesMatch[1]), spec.maxFilesPerImport)
  assert.equal(Number(maxTotalMatch[1]) * 1024 * 1024, spec.maxTotalBytesPerImport)
  assert.match(fileServiceSrc, /extensions:\s*\['\.html',\s*'\.htm'\]/)
})

// ===== 3. 数据模型：引用 JSON 不含正文 + 载荷不进文档列表 =====
await check('引用 JSON 只写元数据，不嵌入 HTML 原文', () => {
  const start = fileServiceSrc.indexOf('var reference = {')
  assert.ok(start > 0, '找不到引用 JSON 构造')
  const end = fileServiceSrc.indexOf('_fs_writeJsonFile(referencePath, reference)', start)
  assert.ok(end > start, '找不到引用 JSON 落盘')
  const block = fileServiceSrc.slice(start, end)
  assert.match(block, /schema:\s*TOPO_DOCUMENT_SCHEMAS\[type\]/)
  assert.match(block, /payload:\s*\{/)
  assert.match(block, /sha256:/)
  assert.doesNotMatch(block, /\bcontent\s*:/)
  assert.doesNotMatch(block, /\bhtml\s*:/)
  assert.doesNotMatch(block, /readFileSync\(entry\.sourcePath/)
  // 导入必须按字节复制，不是读成字符串再写。
  assert.match(fileServiceSrc, /nodeFs\.copyFileSync\(entry\.sourcePath, payloadPath\)/)
})

await check('载荷目录是 _docs 的子目录，不会被清单扫描当成文档', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'tm-html-import-layout-'))
  try {
    const docsDir = path.join(tmp, '_docs')
    mkdirSync(path.join(docsDir, '_files'), { recursive: true })
    writeFileSync(path.join(docsDir, '_files', 'doc_1.html'), '<!doctype html><title>probe</title>')
    writeFileSync(path.join(docsDir, 'doc_1.thtml.json'), '{}')
    writeFileSync(path.join(docsDir, 'tree.json'), '{}')
    const scanned = readdirSync(docsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .filter((name) => name !== 'tree.json')
    assert.deepEqual(scanned.sort(), ['doc_1.thtml.json'])
    assert.match(fileServiceSrc, /TOPO_IMPORT_PAYLOAD_DIR\s*=\s*'_files'/)
    assert.match(fileServiceSrc, /\.filter\(function\(entry\)\s*\{\s*return entry\.isFile\(\);\s*\}\)/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

// ===== 4. 主进程写保护 / 导出 / 回收站 / 跨节点移动 =====
await check('导入型文档禁止被编辑器 / AI 写入正文', async () => {
  assert.match(fileServiceSrc, /导入型文档为只读，不能写入文档正文/)
  assert.doesNotMatch(
    fileServiceSrc.slice(fileServiceSrc.indexOf('const TOPO_CREATABLE_DOCUMENT_TYPES'), fileServiceSrc.indexOf('// ===== 导入型文档')),
    /\bhtml:\s*true/,
  )
  const store = await read('src/core/storage/service.ts')
  assert.match(store, /导入型文档请通过「导入」入口添加/)
})

await check('导出按列表 title 命名并保留原始字节', () => {
  const spec = DOCUMENT_IMPORT_REGISTRY.html
  assert.equal(importedDocumentExportFileName('report', spec), 'report.html')
  assert.equal(importedDocumentExportFileName('report.html', spec), 'report.html')
  assert.equal(importedDocumentExportFileName('report.HTM', spec), 'report.HTM')
  assert.equal(importedDocumentExportFileName('a/b:c', spec), 'a_b_c.html')
  assert.equal(importedDocumentExportFileName('  ', spec), '未命名文档.html')
  assert.match(fileServiceSrc, /_fs_importedDocumentExportFileName\(found\.item\.title, spec\)/)
  assert.match(fileServiceSrc, /contentBase64:\s*buffer\.toString\('base64'\)/)
})

await check('删除 / 恢复 / 清空 / 跨节点移动都成对处理载荷', () => {
  assert.match(fileServiceSrc, /TOPO_IMPORT_PAYLOAD_TRASH_CATEGORY/)
  assert.match(fileServiceSrc, /payloadTrashName/)
  assert.match(fileServiceSrc, /_fs_restoreTrashItem\(/)
  assert.match(fileServiceSrc, /_fs_copyImportedDocumentToCard/)
  assert.match(fileServiceSrc, /trashService\.clearTrashItems\(rootDir, TOPO_IMPORT_PAYLOAD_TRASH_CATEGORY\)/)
})

// ===== 5. IPC / 协议 / CSP / 阅读器 =====
await check('IPC 白名单、handler 与 local-file 协议白名单齐备', () => {
  for (const channel of ['db:importLocalDocuments', 'db:readImportedDocument']) {
    assert.ok(preloadSrc.includes(`'${channel}'`), `preload 缺少 ${channel}`)
    assert.ok(mainSrc.includes(`ipcMain.handle('${channel}'`), `main 缺少 ${channel} handler`)
    assert.ok(fileServiceSrc.includes(`${channel.split(':')[1]}: function`), `fileService 缺少 ${channel.split(':')[1]}`)
  }
  assert.match(mainSrc, /function isImportedPayloadParts\(parts\)/)
  assert.match(mainSrc, /parts\[docsIndex \+ 1\] === '_files'/)
  assert.match(mainSrc, /importedPayloadMimeType\(filePath\)/)
  assert.match(mainSrc, /win\.webContents\.on\('will-frame-navigate'/)
  // frame-src 只放 local-file:（导入型阅读器 + HTML 卡片文档都走它）。
  // 刻意不放 blob: / data:：本地 scheme 的文档会继承宿主 CSP，卡片内联脚本会被整片拦掉。
  assert.match(viteSrc, /frame-src 'self' local-file:;"/)
  assert.ok(!/frame-src[^;"]*\bblob:/.test(viteSrc), 'frame-src 不得放开 blob:（卡片文档改走主进程协议）')
})

await check('阅读器只读隔离：sandbox 只开脚本与表单', async () => {
  const viewer = await read('src/features/documents/HtmlDocument/HtmlDocumentViewer.tsx')
  assert.match(viewer, /sandbox="allow-scripts allow-forms"/)
  for (const forbidden of ['allow-same-origin', 'allow-popups', 'allow-downloads', 'allow-top-navigation']) {
    assert.ok(!viewer.includes(forbidden), `阅读器不应放开 ${forbidden}`)
  }
  assert.match(viewer, /storage\.readImportedDocument\(/)
  assert.match(viewer, /data-tm-html-document-frame/)
  assert.ok(!viewer.includes('onChange'), '阅读器不能接写入回调')
})

await check('右栏 session 短路保存 / 草稿 / 自动保存，状态栏隐藏', async () => {
  const session = await read('src/features/right-panel/model/useDetailDocumentSession.ts')
  assert.match(session, /isReadOnlyDocument/)
  assert.match(session, /if \(isReadOnlyDocument\) return/)
  assert.match(session, /导入型文档连 readTopoDocument 都不调/)
  assert.match(session, /isDocumentDirty: effectiveDirty/)
  const host = await read('src/features/documents/DocumentEditorHost.tsx')
  assert.match(host, /isImportedDocument \? false : isDirty/)
  assert.match(host, /renderStatusBar=\{isImportedDocument \? undefined/)
})

// ===== 6. 框架扩展点 / 菜单 / 事件目录 =====
await check('文档树可见性、专属图标、导入子菜单、编辑器适配器全部登记', async () => {
  const documentTypes = await read('src/features/documents/types/documentTypes.ts')
  assert.match(documentTypes, /isImportableDocumentType\(doc\.type\)/)
  const node = await read('src/features/documents/components/DocumentNode.tsx')
  assert.match(node, /FileCode2/)
  const menu = await read('src/features/documents/components/DocumentContextMenu.tsx')
  assert.match(menu, /getImportableDocumentDefinitions\(\)/)
  assert.match(menu, /data-tm-doc-import-item/)
  assert.match(menu, /import:\$\{definition\.type\}/)
  const registry = await read('src/features/documents/services/documentEditorRegistry.tsx')
  assert.match(registry, /HtmlDocumentViewer/)
  assert.match(registry, /html:\s*\{/)
  const types = await read('src/features/documents/services/documentTypeRegistry.ts')
  assert.match(types, /getImportableDocumentTypes/)
})

await check('document.import 已登记进事件目录与生成产物', async () => {
  const contract = await read('src/shared/observability/logContract.ts')
  assert.match(contract, /'document\.import'/)
  const generated = await read('src/shared/observability/eventTypes.generated.ts')
  assert.match(generated, /"document\.import"/)
})

await check('右键文档行导入为子文档：targetId → parentId → 清单落盘', async () => {
  const sidebarModel = await read('src/features/documents/model/useDocumentSidebarModel.ts')
  assert.match(sidebarModel, /action\.startsWith\('import:'\)/)
  assert.match(sidebarModel, /onImportDocuments\(importType, targetId \|\| null\)/)
  assert.match(sidebarModel, /updateExpandedNodes\(prev => new Set\(prev\)\.add\(targetId\)\)/)
  const detailDocs = await read('src/features/right-panel/model/useDetailDocuments.ts')
  assert.match(detailDocs, /storage\.importLocalDocuments\(nodePath, \{ type, parentId: parentId \|\| null \}\)/)
  const importStart = fileServiceSrc.indexOf('async function _fs_importLocalDocuments')
  const importEnd = fileServiceSrc.indexOf('function _fs_readImportedDocument', importStart)
  assert.ok(importStart > 0 && importEnd > importStart)
  const block = fileServiceSrc.slice(importStart, importEnd)
  assert.match(block, /var parentId = request\.parentId/)
  assert.match(block, /if \(parentId && !manifest\.documents\[parentId\]\) throw new Error\('父文档不存在'\)/)
  assert.match(block, /parentId: parentId/)
})

await check('导入完成后自动展开右栏、切 detail 并选中最后一篇新文档', async () => {
  const detailDocs = await read('src/features/right-panel/model/useDetailDocuments.ts')
  assert.match(detailDocs, /expandRightPanel\(\)/)
  assert.match(detailDocs, /setRightPanelTab\('detail'\)/)
  assert.match(detailDocs, /setActiveDocumentPath\(topoDocumentPath\(last\.id\)\)/)
})

await check('导入链路不碰 COS，附件上传仍是独立通道', () => {
  const importStart = fileServiceSrc.indexOf('async function _fs_importLocalDocuments')
  const importEnd = fileServiceSrc.indexOf('function _fs_readImportedDocument', importStart)
  assert.ok(importStart > 0 && importEnd > importStart)
  const block = fileServiceSrc.slice(importStart, importEnd)
  assert.doesNotMatch(block, /getStorageFacade|storageKeyFromAttachmentRef|importAttachment|cos/i)
})

console.log(`\nHTML_IMPORT_VERIFIED: ${passed} checks passed`)
