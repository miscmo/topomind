/**
 * Markdown → 智能文档导入 单项门禁（纯 Node，不需要 Electron / DOM）。
 *
 * 锁住两件事：
 *  1) 校验器的行为：致命错误会中止、兼容改写不丢正文、代码块内零改写、
 *     转换结果异常会被判定为致命；
 *  2) 全链路契约：md 不是新的「导入型只读文档类型」，产物必须是 smart 文档，
 *     且顺序恒为「整批校验 → 整批转换 → 才落盘」，主进程与渲染层上限不漂移。
 *
 * 跑法：node --experimental-strip-types --experimental-specifier-resolution=node scripts/verify-markdown-import.mts
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { readMainProcessSource, readPreloadContractSource } from './lib/electron-sources.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (relativePath: string) => readFile(path.join(ROOT, relativePath), 'utf8')

async function loadBundled(relative: string): Promise<Record<string, any>> {
  const bundled = await build({
    entryPoints: [path.join(ROOT, relative)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  return await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`) as Record<string, any>
}

const {
  validateMarkdownSource,
  collectFatalIssues,
  formatMarkdownImportIssues,
  assertConvertedSmartBlocks,
  splitMarkdownTableRow,
  isMarkdownTableSeparator,
  MARKDOWN_IMPORT_LIMITS,
  MarkdownImportError,
} = await loadBundled('src/features/documents/services/markdownImportValidation.ts')

let passed = 0
function check(name: string, ok: boolean, detail = '') {
  assert.ok(ok, `${name}${detail ? ' → ' + detail : ''}`)
  passed += 1
  console.log(`  ok  ${name}${detail ? '  → ' + detail : ''}`)
}

// ===== 1. 致命错误：必须能被拦下来，且带行号 =====
const empty = validateMarkdownSource('   \n\n  ', 'empty.md')
check('空文件判致命', empty.fatal.some((i: any) => i.message.includes('为空')))

const control = validateMarkdownSource('# 标题\n坏字符\u0000结尾\n', 'binary.md')
check('控制字符判致命并给出行号',
  control.fatal.some((i: any) => i.message.includes('控制字符') && i.line === 2),
  JSON.stringify(control.fatal))

const badEncoding = validateMarkdownSource('# 标题\n' + '\uFFFD'.repeat(12), 'gbk.md')
check('疑似非 UTF-8 编码判致命', badEncoding.fatal.some((i: any) => i.message.includes('UTF-8')))

const unclosed = validateMarkdownSource('# 标题\n\n```js\nconst a = 1\n', 'fence.md')
check('未闭合代码围栏判致命并指出起始行',
  unclosed.fatal.some((i: any) => i.message.includes('围栏') && i.line === 3),
  JSON.stringify(unclosed.fatal))
check('闭合围栏不误报',
  validateMarkdownSource('```js\nconst a=1\n```\n\n正文', 'ok.md').fatal.length === 0)
check('波浪围栏不误报',
  validateMarkdownSource('~~~\ncode\n~~~', 'tilde.md').fatal.length === 0)
check('不同围栏字符不能互相闭合（与粘贴解析器一致）',
  validateMarkdownSource('```\ncode\n~~~', 'mixed.md').fatal.length > 0)
check('列表项下的缩进围栏经修正后不误报',
  validateMarkdownSource('1. 步骤\n    ```python\n    print(1)\n    ```\n', 'nested.md').fatal.length === 0)

// ===== 2. 兼容改写：修格式但不丢正文 =====
const compat = validateMarkdownSource('\uFEFF# 标题\r\n算\u3000法\r\n', 'compat.md')
check('BOM / CRLF / 全角空格被归一',
  compat.markdown === '# 标题\n算 法\n' && compat.fatal.length === 0,
  JSON.stringify(compat.markdown))
check('兼容改写给出 warnings',
  compat.warnings.some((i: any) => i.message.includes('BOM'))
  && compat.warnings.some((i: any) => i.message.includes('CRLF'))
  && compat.warnings.some((i: any) => i.message.includes('全角')))

const compact = validateMarkdownSource('#标题\n-项目\n1.第一\n>引用\n####### 太深\n', 'compact.md')
check('紧凑标题/列表/引用/7级标题被兼容',
  compact.markdown.startsWith('# 标题\n- 项目\n1. 第一\n> 引用\n###### # 太深') ,
  JSON.stringify(compact.markdown))
check('水平线不被当成表格或列表',
  isMarkdownTableSeparator('---') === false
  && validateMarkdownSource('---\n', 'hr.md').markdown.trim() === '---')

const inFence = validateMarkdownSource('```\n#标题\n-项目\n\tTab\n```\n', 'code.md')
check('代码块内一个字符都不改',
  inFence.markdown.includes('\n#标题\n-项目\n\tTab\n'),
  JSON.stringify(inFence.markdown))

const blank = validateMarkdownSource('a\n\n\n\n\nb\n', 'blank.md')
check('连续空行被压缩但不丢段落',
  blank.markdown.startsWith('a\n\n\nb'), JSON.stringify(blank.markdown))

check('表格行拆分支持转义管道',
  JSON.stringify(splitMarkdownTableRow('| a\\|b | c |')) === JSON.stringify([' a|b ', ' c ']),
  JSON.stringify(splitMarkdownTableRow('| a\\|b | c |')))

const ragged = validateMarkdownSource('| 名称 | 值 |\n| --- | --- |\n| A | B | C |\n', 'table.md')
const raggedLines = ragged.markdown.split('\n')
check('错列表格按最大列数补齐表头/分隔行/数据行',
  ragged.fatal.length === 0
  && splitMarkdownTableRow(raggedLines[0]).length === 3
  && splitMarkdownTableRow(raggedLines[1]).length === 3
  && splitMarkdownTableRow(raggedLines[2]).length === 3,
  JSON.stringify(raggedLines))
check('错列表格给出兼容提示', ragged.warnings.some((i: any) => i.message.includes('列数')))

const noHeader = validateMarkdownSource('| --- | --- |\n| A | B |\n', 'noheader.md')
const noHeaderLines = noHeader.markdown.trim().split('\n')
check('缺表头的表格自动补空表头',
  noHeader.fatal.length === 0
  && noHeader.warnings.some((i: any) => i.message.includes('表头'))
  && noHeaderLines.length === 3
  && isMarkdownTableSeparator(noHeaderLines[1]),
  JSON.stringify(noHeaderLines))

// ===== 3. 转换结果校验：空 / 残留标记必须报错 =====
const throwsFatal = (blocks: unknown) => {
  try {
    assertConvertedSmartBlocks(blocks, 'probe.md')
    return false
  } catch (e) {
    return e instanceof MarkdownImportError
  }
}
check('转换结果为空判致命', throwsFatal([]))
check('大量块残留 Markdown 标记判致命', throwsFatal([
  { type: 'paragraph', content: '## 标题' },
  { type: 'paragraph', content: '- 项目' },
  { type: 'paragraph', content: '1. 第一项' },
]))
check('正常转换结果不报错', !throwsFatal([
  { type: 'heading', props: { level: 2 }, content: '标题' },
  { type: 'paragraph', content: '正文' },
  { type: 'bulletListItem', content: '项目' },
]))
check('代码块里的 Markdown 标记不算残留', !throwsFatal([
  { type: 'codeBlock', content: '## 标题\n- 项目' },
  { type: 'paragraph', content: '正文' },
]))

// ===== 4. 整批汇总与报错文案 =====
const batch = collectFatalIssues([empty, unclosed, compat])
check('整批致命问题可汇总（任一文件失败即停止）', batch.length >= 2)
const report = formatMarkdownImportIssues(batch)
check('报错文案带文件名与行号',
  report.includes('fence.md') && report.includes('第 3 行') && report.includes('·'),
  JSON.stringify(report))
check('问题过多时汇总其余数量',
  formatMarkdownImportIssues(Array.from({ length: 9 }, (_, i) => ({ fileName: `f${i}.md`, line: 1, message: 'x' })), 3).includes('另有 6'))

// ===== 5. 全链路静态契约 =====
const [
  fileServiceSrc, mainSrc, preloadSrc, fsBackendSrc, serviceSrc, typesSrc,
  registrySrc, menuSrc, sidebarModelSrc, sidebarSrc, workspaceSrc,
  detailDocsSrc, detailPanelSrc, converterSrc, topoTypesSrc, validationSrc,
  packageSrc, verifyAllSrc,
] = await Promise.all([
  read('scripts/legacy-fixtures/electron/file-service.js'), readMainProcessSource(), readPreloadContractSource(),
  read('src/core/db-backend.ts'), read('src/core/storage/service.ts'), read('src/core/storage/types.ts'),
  read('src/features/documents/services/documentImportRegistry.ts'),
  read('src/features/documents/components/DocumentContextMenu.tsx'),
  read('src/features/documents/model/useDocumentSidebarModel.ts'),
  read('src/features/documents/DocumentSidebar.tsx'), read('src/features/documents/DocumentWorkspace.tsx'),
  read('src/features/right-panel/model/useDetailDocuments.ts'),
  read('src/features/right-panel/components/DetailTab/DetailPanel.tsx'),
  read('src/features/documents/services/markdownToSmartBlocks.ts'),
  read('src/core/topoDocumentTypes.ts'),
  read('src/features/documents/services/markdownImportValidation.ts'),
  read('package.json'), read('scripts/verify-all.mjs'),
])

check('md 不注册成新的导入型只读文档类型',
  /TOPO_IMPORTABLE_DOCUMENT_TYPES\s*=\s*\['html'\]/.test(topoTypesSrc)
  && !/TOPO_IMPORT_SPECS\s*=\s*\{[\s\S]{0,200}?markdown:/.test(fileServiceSrc)
  && registrySrc.includes("targetType: 'smart'"))

check('主进程与渲染层规格完全一致', (() => {
  const maxFile = fileServiceSrc.match(/const TOPO_MARKDOWN_IMPORT = \{[\s\S]{0,400}?maxFileBytes:\s*(\d+)\s*\*\s*1024\s*\*\s*1024/)
  const maxFiles = fileServiceSrc.match(/maxFiles:\s*(\d+)/)
  const maxTotal = fileServiceSrc.match(/maxTotalBytes:\s*(\d+)\s*\*\s*1024\s*\*\s*1024/)
  assert.ok(maxFile && maxFiles && maxTotal, '主进程缺少 Markdown 导入规格')
  return Number(maxFile[1]) * 1024 * 1024 === MARKDOWN_IMPORT_LIMITS.maxFileBytes
    && Number(maxFiles[1]) === MARKDOWN_IMPORT_LIMITS.maxFiles
    && Number(maxTotal[1]) * 1024 * 1024 === MARKDOWN_IMPORT_LIMITS.maxTotalBytes
    && fileServiceSrc.includes("extensions: ['.md', '.markdown', '.mdown', '.mkd']")
    && JSON.stringify(MARKDOWN_IMPORT_LIMITS.extensions) === JSON.stringify(['md', 'markdown', 'mdown', 'mkd'])
})())

check('取文件 IPC 全链路登记（不复制字节、不建清单项）',
  preloadSrc.includes("'db:readLocalMarkdownFiles'")
  && mainSrc.includes("ipcMain.handle('db:readLocalMarkdownFiles'")
  && fileServiceSrc.includes('readLocalMarkdownFiles: function')
  && fileServiceSrc.includes("nodeFs.readFileSync(resolved, 'utf8')")
  && fsBackendSrc.includes("_call('db:readLocalMarkdownFiles'")
  && serviceSrc.includes('backend.readLocalMarkdownFiles')
  && typesSrc.includes('LocalMarkdownFileSelection')
  && !/_fs_readLocalMarkdownFiles[\s\S]{0,2500}?copyFileSync/.test(fileServiceSrc))

const readerStart = fileServiceSrc.indexOf('async function _fs_readLocalMarkdownFiles')
const readerEnd = fileServiceSrc.indexOf('async function _fs_importLocalDocuments', readerStart)
const readerBlock = fileServiceSrc.slice(readerStart, readerEnd)
check('取文件函数只返回文本，绝不写盘',
  readerStart > 0 && readerEnd > readerStart
  && /return \{ files: files \}/.test(readerBlock)
  && !/nodeFs\.(writeFileSync|copyFileSync)|_fs_writeJsonFile\(|_fs_writeTopoDocumentManifest\(/.test(readerBlock),
  `start=${readerStart} end=${readerEnd}`)

check('右键导入子菜单新增独立动作项，HTML 项仍由注册表生成',
  menuSrc.includes('getImportableDocumentDefinitions()')
  && menuSrc.includes('getMarkdownSmartImportDefinition()')
  && menuSrc.includes('data-tm-doc-import-item={markdownImport.action}')
  && menuSrc.includes('import:${markdownImport.action}')
  && menuSrc.includes('import:${definition.type}'))

check('回调链从菜单一路通到右栏，且与只读导入分流',
  sidebarModelSrc.includes('MARKDOWN_SMART_IMPORT_ACTION')
  && sidebarModelSrc.includes('onImportMarkdownDocuments(targetId || null)')
  &&   sidebarSrc.includes('onImportMarkdownDocuments?:')
  && sidebarSrc.includes('onImportMarkdownDocuments,')
  && workspaceSrc.includes('onImportMarkdownDocuments={onImportMarkdownDocuments}')
  && detailPanelSrc.includes('onImportMarkdownDocuments={importMarkdownForWorkspace}'))

const flowStart = detailDocsSrc.indexOf('const handleImportMarkdownDocuments')
const flowEnd = detailDocsSrc.indexOf('const handleRenameDocument', flowStart)
const flow = detailDocsSrc.slice(flowStart, flowEnd)
const validateAt = flow.indexOf('collectFatalIssues(validations)')
const convertAt = flow.indexOf('convertMarkdownToSmartBlocks(validation.markdown')
const createAt = flow.indexOf('storage.createTopoDocument(nodePath')
check('顺序恒为：整批校验 → 整批转换 → 才创建文档',
  flowStart > 0 && validateAt > 0 && convertAt > validateAt && createAt > convertAt,
  `validate@${validateAt} convert@${convertAt} create@${createAt}`)
check('致命格式错误中止整批且不写盘',
  /fatalIssues\.length > 0[\s\S]{0,260}?return/.test(flow)
  && flow.includes("formatMarkdownImportIssues(fatalIssues)"))
check('产物是 smart 文档且写入的是智能文档内容',
  flow.includes("type: 'smart'")
  && flow.includes('normalizeSmartDocumentContent({ title, blocks: item.blocks }, title)')
  && flow.includes('storage.writeTopoDocument(nodePath, document.id, content)')
  && !flow.includes('storage.importLocalDocuments'))

check('转换器复用粘贴链路真源，不另写 Markdown 解析器',
  converterSrc.includes('convertMarkdownWithMathToHtml(markdown)')
  && converterSrc.includes('tryParseHTMLToBlocks(html)')
  && converterSrc.includes('smartDocumentSchema')
  && converterSrc.includes('ensureStableBlockIds(blocks)')
  && converterSrc.includes('assertConvertedSmartBlocks(blocks, fileName)')
  && !/markdown-it|marked|remark/.test(converterSrc))
check('围栏判定与粘贴链路共用同一份修正',
  validationSrc.includes("normalizeFenceIndentation(normalized)"))

check('门禁已登记进 package.json 与全量 verify',
  packageSrc.includes('"verify:markdown:import"')
  && verifyAllSrc.includes("'verify:markdown:import'"))

console.log(`\nMARKDOWN_IMPORT_VERIFIED: ${passed} checks passed`)
