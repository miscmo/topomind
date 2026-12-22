/**
 * 统一设计契约门禁。
 *
 * 目标：让后续任何人（包括 AI agent）新增/修改 UI 控件时无法再散落手写视觉值。
 *
 * 三层保护：
 *   1) 契约完整性：controls.css 必须被入口引入、TM_UI 的每个类都必须在 CSS 里有定义、
 *      契约自身不得含硬编码颜色 / !important / 魔法值；
 *   2) 存量基线：所有历史硬编码值登记在 design-system-baseline.json，
 *      **每类违规只允许减少、不允许增加**，新增一处即失败；
 *   3) 新文件强约束：新增的 .tsx 只要含 <button>，就必须使用 tm-* 类或 TM_UI 常量。
 *
 * 用法：
 *   node scripts/verify-design-system.mjs            # 校验
 *   node scripts/verify-design-system.mjs --update  # 迁移完一批后收紧基线（需 review diff）
 *
 * 刻意不做的：ESLint 自定义规则。项目 lint 基线是 0 errors，给存量文件新增一条
 * error 规则会一次性打破几十个文件；静态门禁 + 基线更适合渐进收敛。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = path.join(ROOT, 'src')
const BASELINE_PATH = path.join(ROOT, 'scripts', 'design-system-baseline.json')
const UPDATE = process.argv.includes('--update')

const problems = []
const fail = (message) => problems.push(message)

/** 违规类型：只统计「字面视觉值」，token 变量与布局尺寸不算违规。 */
const PATTERNS = {
  // 硬编码色值：#fff / rgba(15,23,42,.08)。var(--...) 不含这些字面量，天然放行。
  color: /#[0-9a-fA-F]{3,8}\b|rgba?\(\s*\d/g,
  // 魔法层级：z-[100] / z-[3001]；应改用 tokens.css 的 --z-* 变量或统一浮层类。
  zIndex: /\bz-\[\d+\]/g,
  // 魔法圆角：rounded-[3px]；应改用 --radius-* / .tm-*。
  radius: /rounded-\[\d+px\]/g,
  // 手写阴影：shadow-[-4px_0_24px_rgba(...)]；shadow-[var(--shadow-sm)] 放行。
  shadow: /shadow-\[[^\]]*(?:rgba?\(|\d+px)[^\]]*\]/g,
  // 硬编码字号：text-[10px]；应改用 --font-size-* / .tm-*。
  fontSize: /text-\[\d+px\]/g,
  // 【2026-12-07 补盲区】Tailwind 调色板类：bg-black/40、border-black/10、text-white/70 …
  // 原来的 color 规则只认 #hex 与 rgb()/rgba()，这类类名整条逃逸（实测 16 处，
  // 其中 9 处是色板圆点 / 色块描边的 border-black/10）。它们同样是「不随主题变化的
  // 硬编码颜色」，深色主题下观感与浅色不同却无法按主题调整，必须纳入同一套
  // 「只减不增」基线管理。
  // 匹配范围：颜色类前缀 + Tailwind 默认调色板名 + 可选色阶 + 可选不透明度。
  // 放行：text-[var(--color-*)] 这类走 token 的任意值（不含调色板名）。
  palette:
    /\b(?:bg|text|border|ring|outline|fill|stroke|from|via|to|divide|placeholder|caret|accent|shadow)-(?:black|white|slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)(?:-\d{2,3})?(?:\/\d{1,3})?\b/g,
}

/**
 * 【2026-12-07 P0】Tailwind 3 对 `text-[var(--x)]` 的类型推断默认落在 **color**：
 * 实测（tailwindcss 3.4，tailwindcss CLI 最小复现）——
 *   text-[var(--font-size-xs)]      → color: var(--font-size-xs)      字号完全不生效
 *   text-[length:var(--font-size-xs)] → font-size: var(--font-size-xs)  正确
 *   text-[var(--color-text-muted)]  → color: var(--color-text-muted)   碰巧符合意图
 * 项目里曾有 44 处 `text-[var(--font-size-*)]` 因此静默失效：设置的是 `color: 10px`
 * （无效值被浏览器忽略），元素字号回落到继承值。全部集中在 CardSpec 容器渲染器 /
 * 编辑器、ImageContainer 编辑器 / 预览、DocumentStylePanel。
 *
 * 这类写法**不会报错、不会视觉突兀**，只能靠门禁拦住。字号变量必须显式标注
 * `length:` 类型提示；颜色变量同样建议标注 `color:`（当前 759 处靠推断碰巧正确，
 * 不强制迁移，但新增代码一律要求显式）。
 */
const FONT_SIZE_VAR_PATTERN = /text-\[var\(--font-size-[a-z0-9-]*\)\]/g
const COLOR_VAR_WITHOUT_HINT = /text-\[var\(--color-[a-z0-9-]*\)\]/g

/**
 * 【2026-12-07 P0】`shadow-<name>` 撞上 colors 键 → 静默无阴影。
 *
 * Tailwind 3 的 `shadow-*` 同时是「阴影尺寸」与「阴影颜色」两个工具族。当 `<name>`
 * 命中 theme.colors 的键时，它被解析为**阴影颜色**而不是尺寸。项目里 `popover`
 * 正是 colors 的键（popover / popover-foreground），于是裸写 `shadow-popover` 生成：
 *
 *   .shadow-popover { --tw-shadow-color: var(--color-surface);
 *                     --tw-shadow: var(--tw-shadow-colored); }
 *
 * `--tw-shadow-colored` 默认是 `0 0 #0000`（透明），最终 box-shadow 完全不可见 ——
 * ConfirmModal / PromptModal / PasteImportDialog 三个对话框因此一直没有阴影，
 * 且不报任何错。
 *
 * 正确写法是 `shadow-[var(--shadow-popover)]`（项目其余 16 处都是这么写的）或
 * `shadow-2xl`（tailwind.config.js 里 2xl 已映射到 var(--shadow-popover)）。
 *
 * 这类「类名撞上另一族工具的键」不限于 popover：凡是 colors 里的键都不能直接
 * 接在 shadow- / text- / border- 后面当尺寸用。下面按 colors 的实际键集合校验。
 *
 * 负向后视 `(?<![\w-])` 是必需的：`var(--shadow-popover)` 与 `--shadow-popover:`
 * 里的 `shadow-popover` 片段不是类名，不能算违规（否则 tokens.css / controls.css
 * 的变量定义与引用会全部误报）。
 */
const SHADOW_COLOR_TRAP = /(?<![\w-])shadow-(?:popover|card|surface|background|foreground|primary|secondary|muted|accent|destructive|border|input|ring)(?![\w-])/g

/** tokens.css 是唯一允许出现字面色值的文件（它就是色值真源）。 */
const LITERAL_COLOR_ALLOWLIST = new Set(['src/styles/tokens.css'])

/**
 * 【2026-12-22】数据层 .ts 字面色值白名单。
 *
 * .ts 的 className 字符串早已纳入 palette 检查，但 PATTERNS.color 只扫 .tsx / .css，
 * 于是 .ts 里散落的裸 hex 完全无人看管。下面这些是真正属于「数据」的常量
 * （节点样式模板 / 色板预设 / Canvas 兜底色 / 落盘默认值），逐个登记并写明原因；
 * 新增 .ts 想写字面色值必须先进这张表，否则门禁失败 —— 渲染层色值只能走 tokens.css。
 */
const TS_COLOR_DATA_ALLOWLIST = new Map([
  ['src/domain/style/groupStyleTemplate.ts', '编组样式模板默认色（用户可编辑的模板数据）'],
  ['src/domain/style/nodeStyleColors.ts', "'theme' 哨兵解析不出来时的静态回退色"],
  ['src/domain/style/nodeStyleTemplate.ts', '节点样式模板预设色（模板库 v2 数据）'],
  ['src/domain/style/styleDefaults.ts', '连线 / 编辑器默认样式与预设色板（EDGE_COLOR_PRESETS）'],
  ['src/domain/theme/accentPresets.ts', '主题色预设色板（色板即数据，运行时再经调和派生）'],
  ['src/domain/theme/themeDefinition.ts', '主题注册表：原生窗口底色（与 tokens.css --color-bg-app 由 verify-critical 68b 双向锁定）'],
  ['src/features/documents/components/documentMeta.ts', '文档类型 / 标记的可选颜色数据'],
  ['src/features/documents/ExcalidrawDocument/excalidrawDocumentTypes.ts', 'Excalidraw 文档默认背景（落盘数据）'],
  ['src/features/documents/SketchDocument/sketchDocumentTypes.ts', 'Sketch 文档默认背景 / 描边哨兵（落盘数据）'],
  ['src/features/graph/GraphCanvas/containers/htmlcard/htmlCardRuntime.ts', 'HTML 卡片 iframe 自带的 --tm-* 默认样式（独立沙箱主题，不读应用 tokens）'],
  ['src/features/graph/GraphCanvas/containers/sketch/sketchCanvasTheme.ts', 'Canvas 2D 主题兜底（样式未注入时的静态默认，正常路径读 tokens 计算值）'],
  ['src/features/graph/GraphCanvas/containers/sketch/sketchPalette.ts', 'Sketch 画笔调色板预设'],
  ['src/features/graph/GraphCanvas/containers/sketch/sketchRenderer.ts', 'Sketch 默认主题与主题哨兵常量'],
  ['src/features/right-panel/model/stylePresets.ts', '连线样式预设'],
  ['src/types/constants.ts', '领域色板兜底（与 tokens.css --domain-color-* 同源）'],
])

/**
 * 【2026-12-22】token 存在性校验的外部变量白名单。
 *
 * var(--x) 引用必须在 src 内找得到定义处（任意 .css 的 `--x:` 声明，或 .ts/.tsx 运行时
 * 注入的 `'--x':` / setProperty('--x', …)）。只有下面这些由「外部运行时」注入、源码里
 * 找不到声明处的变量可以豁免，每个都要写明来源。
 */
const EXTERNAL_TOKEN_ALLOWLIST = new Map([
  ['--shiki-light', 'shiki 代码高亮运行时注入的行内颜色变量'],
  ['--shiki-light-font-style', 'shiki 运行时注入'],
  ['--shiki-light-font-weight', 'shiki 运行时注入'],
  ['--shiki-light-text-decoration', 'shiki 运行时注入'],
  ['--shiki-dark', 'shiki 运行时注入'],
  ['--shiki-dark-font-style', 'shiki 运行时注入'],
  ['--shiki-dark-font-weight', 'shiki 运行时注入'],
  ['--shiki-dark-text-decoration', 'shiki 运行时注入'],
  ['--tm-bg', 'HTML 卡片 iframe 自有 --tm-* 变量（htmlCardRuntime 注入到卡片文档，不是应用主题）'],
  ['--tm-fg', 'HTML 卡片 iframe 自有 --tm-* 变量'],
  ['--tm-font', 'HTML 卡片 iframe 自有 --tm-* 变量'],
])

function rel(absPath) {
  return path.relative(ROOT, absPath).split(path.sep).join('/')
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    // 【2026-12-07 补盲区】原来只收 .tsx / .css，.ts 里的 className 字符串整条逃逸
    // （实测 src/shared/ui/modal.ts 的 modalOverlayBaseClassName 含 bg-black/40，
    // 而它是 11 个对话框共用的遮罩底板）。
    else if (/\.(tsx|ts|css)$/.test(entry.name)) out.push(full)
  }
  return out
}

/**
 * .ts 文件只查 palette：className 字符串里的 Tailwind 调色板类属于 UI 视觉值，
 * 必须纳管；但 .ts 里同时存在大量**数据常量**里的裸色值
 * （styleDefaults.ts 的 EDGE_COLOR_PRESETS、editorStyleOptions.ts 的纸张预设色），
 * 它们是用户可选的预设 / 落盘默认值，不是「界面外观」，纳入 UI 门禁只会制造噪音。
 * palette 规则只匹配 Tailwind 类名前缀，天然不会误伤这些数据。
 */
const TS_ONLY_KINDS = new Set(['palette'])

/** 去掉注释，避免文档注释里的示例代码被误判为违规。 */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

function countMatches(text, regex) {
  return (text.match(regex) ?? []).length
}

const files = walk(SRC).map(rel).sort()
const current = {}
const tsColorViolations = []
for (const file of files) {
  const text = stripComments(fs.readFileSync(path.join(ROOT, file), 'utf8'))
  const counts = {}
  const isTs = file.endsWith('.ts')
  for (const [kind, pattern] of Object.entries(PATTERNS)) {
    if (kind === 'color' && LITERAL_COLOR_ALLOWLIST.has(file)) continue
    if (isTs && kind === 'color') {
      // 数据层 .ts 色值不进 UI 基线（基线只管界面视觉值），单独按白名单卡口。
      if (!TS_COLOR_DATA_ALLOWLIST.has(file)) {
        const n = countMatches(text, pattern)
        if (n > 0) tsColorViolations.push({ file, count: n })
      }
      continue
    }
    if (isTs && !TS_ONLY_KINDS.has(kind)) continue
    const n = countMatches(text, pattern)
    if (n > 0) counts[kind] = n
  }
  if (Object.keys(counts).length > 0) current[file] = counts
}
for (const v of tsColorViolations) {
  fail(`【数据层色值】${v.file} 出现 ${v.count} 处字面色值，但未登记在 TS_COLOR_DATA_ALLOWLIST：`
    + '渲染层色值必须引用 tokens.css 变量；若确属落盘的预设 / 数据常量，请在白名单登记并写明理由')
}

// ---- 1) 契约完整性 ----
const controlsCssPath = path.join(SRC, 'styles', 'controls.css')
const tokensCssPath = path.join(SRC, 'styles', 'tokens.css')
const contractPath = path.join(SRC, 'shared', 'ui', 'controlStyles.ts')
const mainPath = path.join(SRC, 'main.tsx')
const pkgPath = path.join(ROOT, 'package.json')

for (const p of [controlsCssPath, tokensCssPath, contractPath, mainPath]) {
  if (!fs.existsSync(p)) fail(`缺少设计契约文件：${rel(p)}`)
}
if (problems.length === 0) {
  const controlsCss = fs.readFileSync(controlsCssPath, 'utf8')
  const controlsClean = stripComments(controlsCss)
  const tokensCss = fs.readFileSync(tokensCssPath, 'utf8')
  const contract = fs.readFileSync(contractPath, 'utf8')
  const mainSrc = fs.readFileSync(mainPath, 'utf8')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))

  if (!mainSrc.includes("import './styles/controls.css'")) {
    fail('src/main.tsx 必须引入 styles/controls.css，否则所有 .tm-* 类都不会生效')
  }
  if (/#[0-9a-fA-F]{3,8}\b|rgba?\(\s*\d/.test(controlsClean)) {
    fail('controls.css 不得出现字面色值，必须引用 tokens.css 变量')
  }
  if (controlsClean.includes('!important')) {
    fail('controls.css 不得使用 !important：会覆盖被 verify-critical 精确断言的 className')
  }
  for (const token of ['--control-radius', '--control-height-sm', '--control-icon', '--z-popover']) {
    if (!tokensCss.includes(`${token}:`)) fail(`tokens.css 缺少控件级语义 token ${token}`)
  }
  if (/#[0-9a-fA-F]{3,8}\b|rounded-\[|text-\[\d+px\]/.test(contract)) {
    fail('controlStyles.ts 只能引用 .tm-* 类名，不得内联 Tailwind 视觉值（会形成第二份真源）')
  }

  // TM_UI 的每个类都必须在 controls.css 里有定义，避免常量与样式漂移。
  const defined = new Set([...controlsCss.matchAll(/\.([a-z][a-z0-9-]*)/g)].map((m) => m[1]))
  const declared = [...contract.matchAll(/'([^']*\btm-[^']*)'/g)].map((m) => m[1])
  if (declared.length < 15) fail('controlStyles.ts 的 TM_UI 常量疑似被清空，请检查')
  for (const value of declared) {
    for (const cls of value.split(/\s+/)) {
      if (cls.startsWith('tm-') && !defined.has(cls)) {
        fail(`TM_UI 引用了未定义的类 .${cls}（请补进 controls.css）`)
      }
    }
  }
  if (!pkg.scripts?.['verify:design']) fail('package.json 必须提供 verify:design 脚本')
  if (!pkg.scripts?.prebuild) fail('package.json 必须提供 prebuild 挂钩，保证构建前自动检查')

  // ---- 主题令牌结构不变量（2026-12-22）----
  // 令牌真源只有两块：:root（浅色基准 + 静态默认）与挂 data-theme-base='dark' 的深色覆盖块。
  //   · 深色块只允许覆盖 :root 已定义过的令牌（孤儿覆盖 = 拼错 / 死令牌）；
  //   · 禁止再出现完整的 html[data-theme='github-light'] 副本（与 :root 同值，必然漂移）；
  //   · 暗色纸张块同样要挂 data-theme-base='dark'，未来深色系主题才能直接继承。
  const rootStart = tokensCss.indexOf(':root {')
  const darkStart = tokensCss.indexOf("\nhtml[data-theme='dark'], html[data-theme-base='dark'], html.dark {")
  const paperStart = tokensCss.indexOf('/* 纸张主题的暗色变体')
  if (rootStart < 0 || darkStart < 0 || paperStart < darkStart) {
    fail("tokens.css 结构异常：必须保留 :root 浅色基准块、带 data-theme-base='dark' 的深色覆盖块，且暗色纸张块紧随其后")
  } else {
    const rootDecls = new Set(
      [...tokensCss.slice(rootStart, darkStart).matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)].map((m) => m[1]))
    const darkDecls = [...tokensCss.slice(darkStart, paperStart).matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)]
      .map((m) => m[1])
    const orphanDecls = [...new Set(darkDecls.filter((name) => !rootDecls.has(name)))]
    if (orphanDecls.length > 0) {
      fail(`tokens.css 深色覆盖块声明了 :root 不存在的令牌（拼错或已成死令牌）：${orphanDecls.join('、')}`)
    }
    if (/html\[data-theme='github-light'\]\s*\{/.test(tokensCss)) {
      fail("tokens.css 不得再出现 html[data-theme='github-light'] 完整副本：浅色基准就是 :root，两份真源必然漂移")
    }
    if (!tokensCss.includes("html[data-theme='dark'], html[data-theme-base='dark'], .dark {")) {
      fail("tokens.css 的暗色纸张块必须挂 html[data-theme-base='dark']")
    }
  }
}

// ---- 2) 契约文件本身必须零违规 ----
for (const file of ['src/styles/controls.css', 'src/shared/ui/controlStyles.ts']) {
  if (current[file]) {
    fail(`设计契约文件自身出现违规值：${file} ${JSON.stringify(current[file])}`)
    delete current[file]
  }
}

// ---- 3) baseline 比较 ----
if (UPDATE) {
  if (problems.length > 0) {
    console.error('DESIGN_CONTRACT_INVALID')
    for (const p of problems) console.error(`  - ${p}`)
    process.exit(1)
  }
  fs.writeFileSync(BASELINE_PATH, `${JSON.stringify({
    schemaVersion: 1,
    note: '存量视觉值登记。只允许减少，不允许增加；迁移一批后用 --update 收紧。',
    uiFiles: files.filter((f) => f.endsWith('.tsx')),
    violations: current,
  }, null, 2)}\n`, 'utf8')
  console.log(`Design baseline updated: ${Object.keys(current).length} files with legacy values`)
  process.exit(0)
}

if (!fs.existsSync(BASELINE_PATH)) {
  fail('缺少 scripts/design-system-baseline.json，请先运行 --update 生成基线')
} else {
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'))
  const known = new Set(baseline.uiFiles ?? [])
  let increased = 0
  let reduced = 0
  for (const [file, counts] of Object.entries(current)) {
    const before = baseline.violations?.[file] ?? {}
    for (const [kind, n] of Object.entries(counts)) {
      const old = before[kind] ?? 0
      if (n > old) {
        increased += n - old
        fail(`新增视觉值违规 ${file} [${kind}] ${old} → ${n}`)
      } else if (n < old) {
        reduced += old - n
      }
    }
  }
  for (const [file, counts] of Object.entries(baseline.violations ?? {})) {
    for (const kind of Object.keys(counts)) {
      if (!current[file]?.[kind]) reduced += counts[kind]
    }
  }
  if (reduced > 0) {
    console.log(`[design] 已收敛 ${reduced} 处存量视觉值，可运行 --update 收紧基线`)
  }

  // ---- 4) 新增 UI 文件强约束 ----
  for (const file of files.filter((f) => f.endsWith('.tsx'))) {
    if (known.has(file)) continue
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8')
    if (/<button\b/.test(text) && !/\btm-[a-z]/.test(text) && !text.includes('TM_UI')) {
      fail(`新增 UI 文件 ${file} 含 <button> 但未使用 tm-* 类 / TM_UI 常量，请按 docs/design/ui-control-system.md 套用统一控件`)
    }
  }
  if (increased > 0) fail(`共新增 ${increased} 处视觉值违规，禁止合入`)
}

// ---- 5) Tailwind 任意值类型提示：绝对禁止，不设存量基线 ----
// 这一类不是「风格不统一」，而是**代码静默失效**（见 FONT_SIZE_VAR_PATTERN 注释），
// 因此不按「只减不增」管理：出现一处即失败，历史上 44 处已全部修复。
for (const file of files) {
  const text = stripComments(fs.readFileSync(path.join(ROOT, file), 'utf8'))
  const bad = text.match(FONT_SIZE_VAR_PATTERN)
  if (bad) {
    fail(`【P0】${file} 有 ${bad.length} 处 text-[var(--font-size-*)]：Tailwind 3 会把它推断成 color，`
      + `字号完全不生效（设置的是 color: <长度>，被浏览器忽略）。`
      + `必须写成 text-[length:var(--font-size-*)]。命中：${[...new Set(bad)].slice(0, 3).join(' / ')}`)
  }
}

// ---- 6) shadow-<colors 键> 陷阱：绝对禁止，不设存量基线 ----
// 同上，属于静默失效（生成的是阴影颜色而非阴影尺寸，最终 box-shadow 透明）。
for (const file of files) {
  const text = stripComments(fs.readFileSync(path.join(ROOT, file), 'utf8'))
  const bad = text.match(SHADOW_COLOR_TRAP)
  if (bad) {
    fail(`【P0】${file} 有 ${bad.length} 处 shadow-<colors 键>：Tailwind 3 会把它解析成「阴影颜色」`
      + `而非「阴影尺寸」，最终 box-shadow 完全不可见。`
      + `必须写成 shadow-[var(--shadow-*)] 或 tailwind.config.js 里已映射的命名阴影。`
      + `命中：${[...new Set(bad)].slice(0, 3).join(' / ')}`)
  }
}

// 颜色变量靠推断碰巧正确（759 处），不强制迁移存量；但这是隐式契约，
// 提示一次让后续改动者知道写法有讲究。真正该改的是新增代码。
{
  let untyped = 0
  for (const file of files) {
    const text = stripComments(fs.readFileSync(path.join(ROOT, file), 'utf8'))
    untyped += countMatches(text, COLOR_VAR_WITHOUT_HINT)
  }
  if (untyped > 0) {
    console.log(`[design] 提示：${untyped} 处 text-[var(--color-*)] 依赖 Tailwind 的隐式 color 推断`
      + `（当前恰好正确）。新增代码建议写 text-[color:var(--color-*)] 显式标注类型。`)
  }
}

// ---- 7) token 存在性：var(--x) 引用的每个自定义属性都必须有定义处 ----
// 【2026-12-22 补盲区】此前从未校验变量名是否真实存在：--color-background-primary、
// --color-muted 这类拼错的变量在 CSS 里静默失效（回退初始值 / 透明），界面只是「有点怪」，
// 门禁完全看不见。定义处从源码里真实收集：
//   · .css：任意 `--x:` 声明（tokens.css / controls.css / motion.css / 各 feature css）；
//   · .ts/.tsx：运行时注入的自定义属性（style 对象键 '--x': 或 setProperty('--x', …)）。
// 仍找不到定义处的只能是外部运行时注入（shiki / 卡片 iframe），逐个登记在外部白名单。
{
  const tokenDefined = new Set()
  const tokenRefs = new Map()
  for (const file of files) {
    const text = stripComments(fs.readFileSync(path.join(ROOT, file), 'utf8'))
    if (file.endsWith('.css')) {
      for (const m of text.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) tokenDefined.add(m[1])
    } else {
      for (const m of text.matchAll(/['"](--[a-zA-Z0-9-]+)['"]\s*:/g)) tokenDefined.add(m[1])
      for (const m of text.matchAll(/setProperty\(\s*['"](--[a-zA-Z0-9-]+)['"]/g)) tokenDefined.add(m[1])
    }
    for (const m of text.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)\s*(?:,|\))/g)) {
      if (!tokenRefs.has(m[1])) tokenRefs.set(m[1], new Set())
      tokenRefs.get(m[1]).add(file)
    }
  }
  for (const [name, usedBy] of tokenRefs) {
    if (tokenDefined.has(name) || EXTERNAL_TOKEN_ALLOWLIST.has(name)) continue
    fail(`【token 存在性】${[...usedBy].sort().join('、')} 引用了未定义的 ${name}：`
      + 'var() 会静默失效。请在 tokens.css / 对应样式表定义它；若由外部运行时注入，登记到 EXTERNAL_TOKEN_ALLOWLIST 并写明来源')
  }
}

if (problems.length > 0) {
  console.error('DESIGN_SYSTEM_FAILED')
  for (const p of problems) console.error(`  - ${p}`)
  process.exitCode = 1
} else {
  console.log('Design system verified')
}
