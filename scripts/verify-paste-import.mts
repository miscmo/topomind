/**
 * 粘贴文本导入 单项验证：解析纯函数 esbuild 真跑 + 用真实复制样本回显格位。
 *
 * 跑法：node --experimental-strip-types --experimental-specifier-resolution=node scripts/verify-paste-import.mts
 *
 * 重点守住三件事：列位推断只作用于「结构可信度低」的延续行、Tab 空位可信时
 * 绝不改写、预览与导入共用同一份格位换算。末尾会打印样本的解析结果，便于人工核对。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

async function loadBundled(relative: string): Promise<Record<string, any>> {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL(relative, import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  return await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`) as Record<string, any>
}

const {
  parsePastedTable,
  planToGridPlacements,
  PASTE_IMPORT_CELL_COLUMNS,
  PASTE_IMPORT_CELL_ROWS,
} = await loadBundled('../src/features/graph/GraphPage/model/pasteImportParser.ts')

let passed = 0
function check(name: string, ok: boolean, detail = '') {
  assert.ok(ok, `${name}${detail ? ' → ' + detail : ''}`)
  passed += 1
  console.log(`PASS  ${name}${detail ? '  → ' + detail : ''}`)
}

const find = (plan: any, text: string) => plan.cells.find((c: any) => c.text === text)

// --- 基础：Tab 分隔、空单元格、空行占行号 ---
const basic = parsePastedTable('A\tB\tC\n\nD\t\tF', { padCategoryColumns: false })
check('保留 Tab 空单元格', find(basic, 'F').col === 2, `col=${find(basic, 'F').col}`)
check('空行仍占行号', find(basic, 'D').row === 2, `row=${find(basic, 'D').row}`)
check('尾部空行被裁掉', basic.rows === 3, `rows=${basic.rows}`)
check('空白格不生成节点', basic.cells.length === 5, `cells=${basic.cells.length}`)

// --- 全角空格与普通空白归一化 ---
const cleaned = parsePastedTable('算\u3000法\t  冒泡 排序  ', { padCategoryColumns: false })
check('全角空格归一', cleaned.cells[0].text === '算 法', cleaned.cells[0].text)
check('单元格内多空格合并', cleaned.cells[1].text === '冒泡 排序', cleaned.cells[1].text)

// --- 长文本标记 / 纯文本降级 ---
const longText = parsePastedTable('CPU\t1.CPU读取PC值并把指令送进指令寄存器', { padCategoryColumns: false })
check('长文本被标记', longText.cells[1].longText === true)
const plain = parsePastedTable('第一行\n第二行', { padCategoryColumns: false })
check('无 Tab 时每行一个节点', plain.cells.length === 2 && find(plain, '第二行').row === 1)
check('无 Tab 时给出提示', plain.warnings.some((w: string) => w.includes('每行一个节点')))

// --- 结构推断：延续行补前导分类列，Tab 空位可信的行不补 ---
const sample = [
  '复杂度\tO表达法\t时间\t空间',
  '排序\t比较\t冒泡排序\t插入排序\t选择排序\t快速排序',
  '堆排序\t归并排序\t希尔排序',
  '非比较\t计数排序\t桶排序\t基数排序',
  '查找\t顺序查找\t二分查找\t插值查找\t树表查找',
  '分块查找\t哈希查找',
  '动态规划',
  '贪心算法\t\t\t飞啊飞埃菲尔啊顺丰阿肥发',
  '回溯',
  '全排列\t回溯法\t非递归\t字典序法\t邻位对换法',
  '插入法\t递增进位制法\t\t递减进位制法\t\t ',
].join('\n')

const plan = parsePastedTable(sample)
check('表头保持第 0 列', find(plan, '复杂度').col === 0)
check('分类行不推断', find(plan, '排序').inferred === false)
check('延续行「堆排序」补到 C 列', find(plan, '堆排序').col === 2, `col=${find(plan, '堆排序').col}`)
check('延续行「分块查找」补到 C 列', find(plan, '分块查找').col === 2, `col=${find(plan, '分块查找').col}`)
check('带 Tab 空位的行不推断', find(plan, '飞啊飞埃菲尔啊顺丰阿肥发').inferred === false)
check('带 Tab 空位的行保持原始列', find(plan, '飞啊飞埃菲尔啊顺丰阿肥发').col === 3, `col=${find(plan, '飞啊飞埃菲尔啊顺丰阿肥发').col}`)
check('独占一行的分类词不推断', find(plan, '动态规划').col === 0)
check('推断行有提示', plan.warnings.some((w: string) => w.includes('推断补齐')))

const noPad = parsePastedTable(sample, { padCategoryColumns: false })
check('关闭推断后「堆排序」回到第 0 列', find(noPad, '堆排序').col === 0)
check('关闭推断后无推断提示', !noPad.warnings.some((w: string) => w.includes('推断补齐')))

// --- 预览 / 导入共用格位，且互不重叠 ---
const placements = planToGridPlacements(plan)
check('格位换算数量一致', placements.length === plan.cells.length)
check('每个单元格尺寸固定为整数格', placements.every((p: any) => (
  p.widthSteps === PASTE_IMPORT_CELL_COLUMNS && p.heightSteps === PASTE_IMPORT_CELL_ROWS
)))
const keys = placements.map((p: any) => `${p.colSteps}:${p.rowSteps}`)
check('格位互不重叠', new Set(keys).size === keys.length)
const first = placements.find((p: any) => p.text === '堆排序')
check('格位 = 列号 × 每单元格列数', first.colSteps === 2 * PASTE_IMPORT_CELL_COLUMNS, `colSteps=${first.colSteps}`)

// --- 2026-12-10：全局默认占格（预览面板可设置，写 _config.json） ---
const sizeMod = await loadBundled('../src/domain/graph/pasteImportNodeSize.ts')
check('全局默认占格仍是历史 4×2',
  sizeMod.PASTE_IMPORT_DEFAULT_CELLS.columns === 4 && sizeMod.PASTE_IMPORT_DEFAULT_CELLS.rows === 2)
check('缺字段 / 非法类型回落默认，数值越界 clamp 到 1..32',
  sizeMod.resolvePasteImportNodeSize(null).columns === 4
  && sizeMod.resolvePasteImportNodeSize(null).rows === 2
  && sizeMod.resolvePasteImportNodeSize(undefined).rows === 2
  && sizeMod.resolvePasteImportNodeSize({ columns: 'x', rows: 2 }).columns === 4
  && sizeMod.resolvePasteImportNodeSize({ columns: 0, rows: 999 }).columns === 1
  && sizeMod.resolvePasteImportNodeSize({ columns: 0, rows: 999 }).rows === 32,
  JSON.stringify(sizeMod.resolvePasteImportNodeSize({ columns: 0, rows: 999 })))
check('合法自定义占格被保留', sizeMod.normalizePasteImportNodeSize({ columns: 6, rows: 3 }).columns === 6)

const custom = parsePastedTable('A\tB\nC\tD', {
  padCategoryColumns: false, cellColumns: 6, cellRows: 3,
})
check('自定义占格写入 plan', custom.cellColumns === 6 && custom.cellRows === 3,
  `${custom.cellColumns}x${custom.cellRows}`)
const customPlacements = planToGridPlacements(custom)
check('自定义占格同时影响列步长 / 行步长 / 节点尺寸',
  customPlacements.find((p: any) => p.text === 'B')?.colSteps === 6
  && customPlacements.find((p: any) => p.text === 'C')?.rowSteps === 3
  && customPlacements.every((p: any) => p.widthSteps === 6 && p.heightSteps === 3),
  JSON.stringify(customPlacements.slice(0, 3)))
check('自定义占格下格位仍互不重叠',
  new Set(customPlacements.map((p: any) => `${p.colSteps}:${p.rowSteps}`)).size === customPlacements.length)
const dirtyCells = parsePastedTable('A', { cellColumns: 0, cellRows: 999 })
check('越界占格被 clamp 到合法区间（绝不产生 0 格节点）',
  dirtyCells.cellColumns >= 1 && dirtyCells.cellRows >= 1
  && dirtyCells.cellColumns <= 32 && dirtyCells.cellRows <= 32,
  `${dirtyCells.cellColumns}x${dirtyCells.cellRows}`)
check('未传占格时保持历史 4×2', plan.cellColumns === 4 && plan.cellRows === 2)

// --- 静态接线：_config.json 全链路白名单，漏一处就「保存了刷新即丢」 ---
for (const [file, needle] of [
  ['../src/core/storage/types.ts', 'pasteImportNodeSize?:'],
  ['../src/core/storage/normalizeConfig.ts', 'normalizePasteImportNodeSize(c.pasteImportNodeSize)'],
  ['../src/core/storage/service.ts', 'nextConfig.pasteImportNodeSize = config.pasteImportNodeSize'],
  ['../src/application/config/configService.ts', 'setPasteImportNodeSize(config.pasteImportNodeSize'],
  ['../src/stores/graphUiStore.ts', 'setPasteImportNodeSize: (cells) => set({'],
  ['../src/features/graph/GraphPage/components/PasteImportDialog.tsx', 'storage.writeConfig({ pasteImportNodeSize: next })'],
] as Array<[string, string]>) {
  const source = await readFile(new URL(file, import.meta.url), 'utf-8')
  check(`配置链路接线：${file.split('/').pop()}`, source.includes(needle), needle)
}

console.log(`\n样本解析结果（共 ${plan.cells.length} 个节点，${plan.rows} 行 × ${plan.cols} 列）`)
for (const cell of plan.cells) {
  const flags = [cell.inferred ? '推断' : '', cell.longText ? '长文本' : ''].filter(Boolean).join('/')
  console.log(`  r${String(cell.row).padStart(2)} c${cell.col}  ${cell.text}${flags ? '  [' + flags + ']' : ''}`)
}
console.log(`\n${passed}/${passed} 通过`)
