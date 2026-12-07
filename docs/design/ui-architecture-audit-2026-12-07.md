# TopoMind 架构与前端 UI/交互深度体检

> 体检日期：2026-12-07
> 范围：`topomind/` 全量（497 个 TS/TSX 文件，约 83,300 行）
> 方法：静态代码取证 + 门禁脚本实跑 + 契约文档交叉核对。**未做真机 GUI 截图验证**，
> 涉及像素级的判断（节点边框与格线重合、Π 形连体对比度）沿用项目既有结论，未重新取证。

---

## 一、总体判断

这是一个**工程纪律远高于行业平均水平**的项目，但**产品体验层存在若干被"契约洁癖"反噬的缺陷**。

三句话概括：

1. **架构分层是真分层的**，不是写在文档里的。`domain/` 严格无 DOM/store/IPC 依赖，
   能被 esbuild 单独打包真跑，40+ 条 verify 脚本直接落在这一层。这在 Electron + React
   项目里很罕见。
2. **设计系统的"真源"建对了，但没被消费**。`tokens.css` 定义了完整的字号 / 颜色 /
   层级体系，实际代码里约 500 处字号硬编码、16 种魔法 z-index 绕过了它。
   门禁的"只减不增"策略让它不会恶化，但也让它永远停在半迁移状态。
3. **画布交互的契约严苛到伤害可发现性**。hover 零反馈、右栏无手动开关、画布无缩放控件、
   快捷键无 UI 提示——每一条单独看都是"克制"，叠加起来对新用户是"找不到入口"。

---

## 二、架构层：值得保留的部分

### 2.1 分层与依赖方向

```
features (24 域)  →  shared/ui + styles  →  stores + application  →  domain (纯函数)
```

- `domain/` 下 `canvasGrid.ts`（格子唯一真源）、`zoomScale.ts`、`lod.ts`、
  `theme/accentColor.ts`、`persistence/` 全部无副作用。这是 40+ 条 verify 脚本能存在的
  前提，也是"改格子 = 换坐标单位"这类高风险重构能安全落地的原因。
- `stores/` 按职责切分而非按页面：`graphStore` / `tabStore` / `layoutStore` /
  `rightPanelStore` / `nodeTreePanelStore` / `canvasReadOnlyStore` / `graphUiStore`。
  每个 store 的写入口收敛（例：左栏唯一写入口 `setActivePanel`、格子唯一写入口
  `graph.updateRoomGridSize`），"唯一开关"范式贯穿全项目。
- Electron 主进程与渲染进程通过 `electronAPI` 单向桥接，AI 会话正文由主进程原子写，
  localStorage 只存偏好 / id / 短文本。

### 2.2 画布几何契约（这是项目最扎实的部分）

三条互锁的设计决定：

| 决定 | 内容 | 价值 |
| --- | --- | --- |
| 格子是唯一对齐机制 | `canvasGrid.ts` 单一真源，尺寸是房间级可调配置（8–200），智能参考线 / 吸附已下线 | 消除了"多套对齐逻辑互相打架" |
| 浮层不参与 flex | `#app-layout` / `#graph-panel` 恒 `absolute inset-0`，三边栏全是 absolute 浮层 | 画布容器尺寸与 viewport 在任意侧栏状态下恒定 |
| 节点边框 = 格线 | 描边单一真源 `buildCenteredNodeStroke()`，中心线恒落在格点坐标上 | 「完美重合」是几何结果而非适配层 |

第二条尤其值得称道：右栏展开 / 折叠、左栏换页、导航栏显隐**都不改变画布宽度**，
React Flow 的 viewport 与全部 Panel 坐标因此恒定。这直接消除了"控件被挤走"这一类
最难排查的 UI bug。注释里明确写了为什么不能用 `flex` 两栏，说明决策是有代价意识的。

### 2.3 注释即资产

`KnowledgeCard.tsx` 里解释"描边层必须是视觉壳最后一个子节点"用了 15 行，
包含两条独立根因、Chromium 像素对齐行为、真机取证结论（zoom 100/125/172% 全复现）。
`base.css` 里解释全局焦点环的 `:not([contenteditable])` 必须写在选择器自身内部，
给出了特异性 (0,3,0) vs (0,2,0) 的推演和 2026-11-02 的修复日期。

**这类注释的密度是本项目最大的护城河**。它让"为什么不能改回去"变成可检索的事实，
而不是靠某个人的记忆。

### 2.4 验证体系

- 最小验证集概念清晰：typecheck → 改动文件 eslint → 相关单项 verify → build → 针对性 GUI 冒烟。
- GUI 回归端口隔离（linked 9236 / AI 9237~41 / dock 9242 / node:body 9243 / canvas:grid 9245），
  避免测试互相污染。
- 反向验证习惯：门禁断言本身做过"改回去必须 exit 1"的原子验证。

---

## 三、P0 缺陷：功能实际不可用

### P0-1 · 删除知识库的确认框被父对话框完全遮住

**证据链**：

| 组件 | z-index | 位置 |
| --- | --- | --- |
| `Toaster` | `z-[100000]` | `shared/ui/Toaster/Toaster.tsx` |
| `ConfirmModal` | `z-[99999]` | `shared/ui/ConfirmModal/ConfirmModal.tsx:79` |
| 9 个业务对话框 | `z-[10000]` | `KBSettingsDialog` / `TrashDialog` / `CreateKBDialog` / `ImportKBDialog` / `LinkDocumentDialog` / `NodeMoveToRoomDialog` / `DocumentMoveToNodeDialog` / `DocumentLinkPicker` / `EditorStylePopover` |
| `PromptModal` | `z-[9999]` | `shared/ui/PromptModal/PromptModal.tsx:77` |

触发路径：

1. 用户打开知识库设置 → `KBSettingsDialog`（z-10000）挂载
2. 点击删除 → `useKBSettingsDialogModel.ts:161` 调 `await prompt({ title: '确认删除知识库', placeholder: '输入 "xxx" 确认删除' })`
3. `PromptModal`（z-**9999**）挂载 —— **低于父对话框的 10000**
4. PromptModal 被 KBSettingsDialog 的半透明遮罩 + 面板整体盖住
5. 用户看不到输入框；且 KBSettingsDialog 的 `onClick` 只在 `e.target === e.currentTarget`
   时关闭，点击被遮罩拦截后也无法关闭

**结果**：删除知识库这条路径在 UI 上走不通。Toaster 的注释里手写了层级清单
（"ConfirmModal 99999 > KB dialogs 10000 > PromptModal 9999"），说明作者知道这个排序，
但把它当成了事实而非缺陷。

**修复**：把 PromptModal 提到 `z-[10001]` 或与 ConfirmModal 统一；同时把四个值
全部换成语义 token。

---

## 四、P1 问题：影响可用性与一致性

### P1-1 · z-index 体系双轨，语义 token 形同虚设

`tokens.css` 定义了完整的层级体系：

```
--z-canvas: 0    --z-toolbar: 10   --z-panel: 20    --z-dropdown: 30
--z-modal: 40    --z-contextmenu: 50  --z-toast: 60   --z-nav-rail: 40
--z-popover: 1200  --z-picker: 1300  --z-titlebar-menu: 3001
--z-debug-hud: 9000  --z-global: 10000
```

实际代码里散落 **16 种魔法值**：`z-[11]` `z-[20]` `z-[22]` `z-[23]` `z-[50]` `z-[60]`
`z-[70]` `z-[100]` `z-[1200]` `z-[1400]` `z-[3000]` `z-[3002]` `z-[9999]`
`z-[10000]` `z-[99999]` `z-[100000]`。

其中 `--z-modal`(40) / `--z-toast`(60) / `--z-contextmenu`(50) 三个语义变量**从未被使用**，
而它们的"精神继承者"是 9999 / 100000 / 50 这种手写值。门禁 `verify:design` 确实会拦
`z-\[\d+\]`，但存量 31 处登记在 baseline 里合法存在。

**代价**：任何新弹窗的层级都要靠"读 Toaster 注释里的清单"来决定，而不是查 token。
P0-1 就是这个代价的具体体现。

### P1-2 · 画布劫持 Tab 键，键盘导航失效

`useGraphCanvasModel.ts:429`：

```ts
useShortcut(['Enter', 'NumpadEnter', 'Tab'], (event) => {
  ...
  if (!selectedNode) return
  ...
  event.preventDefault()   // 有选中节点时无条件阻止
  // Tab → 在右侧创建兄弟节点并连线
}, { scope: 'canvas', preventDefault: false })
```

`scope: 'canvas'` 匹配 `GraphCanvas.tsx:290` 的 `data-shortcut-scope="canvas"`，
该容器 `tabIndex={-1}`。

**影响**：点击选中任一节点后（xyflow `nodesFocusable` 会把焦点移进节点），按 Tab
不再移动焦点，而是创建一个新节点。这条设计对思维导图类用户是合理的效率特性，
但它**完全切断了画布内的键盘焦点导航**——用户无法用 Tab 走到 QuickNodeToolbar、
无法走到 resize 控件、无法走到连线手柄。

**建议**：保留 Tab 创建节点，但改为需要修饰键（`Ctrl+Tab` 已被右栏占用，
可用 `Alt+Tab` 之外的其他组合），或仅在节点处于"标题编辑态"时生效；
同时给画布内的可交互控件补一条 `Esc` 退焦路径。

### P1-3 · Escape 三处全局注册，无"最上层优先"语义

| 注册点 | scope | 行为 |
| --- | --- | --- |
| `CustomTitleBar.tsx:89` | global（window 捕获阶段） | 关闭应用菜单 |
| `TabBar.tsx:246` | global（window 捕获阶段） | 关闭溢出菜单 / 「+」浮窗 |
| `useGraphCanvasModel.ts:388` | canvas（冒泡阶段） | 关格式刷 + 关搜索框 |

`useShortcut` 的实现里，global scope 在捕获阶段注册、canvas scope 在冒泡阶段注册，
两者**都会执行**，没有"被上层消费后停止"的机制。

当前没炸是因为三者的关闭目标互不重叠。但这是巧合而非设计：
一旦出现"在搜索框打开时点开标题栏菜单再按 Esc"，用户会同时看到搜索框和菜单一起消失。

**建议**：引入一个极简的浮层栈（`overlayStack.ts`），`Escape` 只交给栈顶；
或至少让 global scope 的 handler 在 `event.defaultPrevented` 时短路（目前该判断
只对非 global scope 生效）。

### P1-4 · 字号 token 体系空转

`tokens.css` 定义 7 档：`xs:10 / sm:11 / base:12 / md:13 / lg:14 / xl:16 / 2xl:18 / 3xl:24`。

实际使用：

| 写法 | 出现次数 |
| --- | --- |
| `text-[12px]` | 173 |
| `text-[11px]` | 136 |
| `text-[13px]` | 94 |
| `text-[10px]` | 45 |
| `text-[14px]` | 32 |
| 其他 px 值（9/15/16/18/19/20/22/26/32） | 27 |
| **硬编码小计** | **约 507** |
| `text-[var(--font-size-*)]` | **44** |

**token 命中率约 8%**。更值得注意的是：`shared/ui/EmptyState.tsx` 这个共享组件
自己就在用 `text-[13px]` / `text-[12px]` / `text-[14px]` / `text-[18px]` 硬编码——
连"应该最守规矩"的地方都没走 token。

`verify:design` 的 baseline 登记了 541 处 fontSize 违规，规则是"只减不增"。
刚跑的结果显示已收敛 44 处但基线未收紧（`[design] 已收敛 44 处存量视觉值`），
说明基线正在逐步松弛。

### P1-5 · `text-` 前缀同时承载颜色与字号两种语义

Tailwind 的 `text-` 前缀既是 `font-size` 也是 `color`，任意值写法让两者共存：

```
text-[var(--color-text-muted)]   ← 颜色   361 处
text-[var(--color-text-primary)] ← 颜色   229 处
text-[var(--color-text-secondary)] ← 颜色 169 处
text-[var(--font-size-xs)]       ← 字号    24 处
text-[var(--font-size-sm)]       ← 字号    17 处
```

同一个 class 前缀、同一种写法，语义完全不同，靠 Tailwind 对值的类型推断区分。
这对静态分析工具（门禁、codemod、AI 改代码）都是陷阱：无法从字面判断意图。

**建议**：字号统一走 `text-[length:var(--font-size-*)]` 显式标注类型，
或更彻底地加一层 `.tm-text-*` 语义类。

### P1-6 · LOD 死代码仍挂在热路径上

`zoomModes.ts` 三处恒等：

```ts
export function detailTierForMode() { void ...; return 2 }
export function computeCanvasReadOnlyForMode() { void ...; return CANVAS_EDITABLE_STATE }
export function lodModeForZoomMode() { void ...; return 'off' }
```

即语义缩放 LOD、画布只读、细节分档**永不激活**。但相关代码完整保留并仍在运行：

- `domain/graph/lod.ts` 871 行
- `features/graph/GraphCanvas/model/useSemanticLod.ts` 317 行
- 另有 `lodPreferences.ts` / `lodCollapseStore.ts` / `lodPlanSignature.ts` /
  `lodPressure.ts` / `graphProfiles.ts`

`useSemanticLod` 在 `GraphCanvas.tsx` 里被真实调用，**没有 early return**。
拖动节点时 `nodes` 数组每帧变化 → `signature` 的 useMemo 依赖 `nodes` →
`buildLodHierarchyKey(nodes, edges)` 每帧执行一次 O(N+E) 的哈希遍历
（`lod.ts:357`，逐节点 `String(node.id)` + FNV 哈希）。

signature 命中缓存后能跳过 `computeLodVisibility`，所以不会每帧重算整张 LOD 计划，
但每帧 O(N+E) 的字符串遍历是纯浪费——因为结果恒为"全部可见"。

**建议**：在 `useSemanticLod` 顶部按 `effectiveLodMode === 'off'` 短路，
返回常量 plan。改动小、收益直接，且不影响任何现有断言。

### P1-7 · 焦点环完全依赖全局 `!important` 兜底

统计：

- `outline-none` 出现 **46 处**，分布在 **27 个文件**
- `focus-visible` 在 `.tsx` 里出现 **0 处**

`base.css` 用一条 `!important` 规则统一兜底：

```css
button:focus-visible, [role='button']:focus-visible, a[href]:focus-visible,
[tabindex]:not([tabindex='-1']):not([contenteditable]):focus-visible {
  outline: 2px solid var(--color-accent) !important;
  outline-offset: 2px !important;
}
```

作者在注释里坦承这是"45 处 outline-none 只有 10 个自己补了 focus-visible"的补救。
方案本身是务实的（`:focus-visible` 不污染鼠标操作），但：

1. **`.tm-*` 控件走的是另一套**：`controls.css` 里 `.tm-btn:focus-visible` 用
   `box-shadow` 而非 `outline`，两套焦点指示并存，视觉不一致
2. **`!important` 是一把双刃剑**：它能压住 Tailwind 的 `.outline-none`（特异性 0,2,0），
   但也让任何组件无法按需覆盖焦点样式
3. **新增组件不需要做任何事就能拿到焦点环**——这是好事，但也意味着没人会主动
   考虑焦点态设计

---

## 五、P2 问题：可发现性与打磨

### P2-1 · hover 零反馈契约的代价

契约（`KnowledgeCard.tsx` 注释 + 记忆）：悬停时描边 / 控件 / 层级 / 连线手柄一律不变，
只有点击选中才出现高亮框 + QuickNodeToolbar + 8 个 resize 控件 + 「+」手柄。

**合理之处**：画布上几十上百个节点，hover 反馈会造成大量重渲染和视觉噪音。

**代价**：以下可交互元素在未选中时**没有任何视觉提示**：

- 节点可双击编辑标题（`title="双击编辑标题"` 只在 hover 时由浏览器 tooltip 给出，
  但 hover 零反馈意味着用户不会想到去 hover）
- `childCount` 徽标可点击下钻到子画布（外观是普通数字，无 hover 态、无 cursor 提示
  差异——实际有 `cursor-pointer`，但没有 `hover:` 样式变化）
- 关联文档图标 / 自身文档图标可点击打开右栏

**建议**：保留"节点本体 hover 零反馈"，但给**可点击的子元素**（徽标、文档图标、
emoji）单独加轻量 hover 反馈。理由是这些元素的点击后果（跳转到另一个画布 / 打开右栏）
比"选中一个节点"重得多，需要 affordance。

### P2-2 · 右栏无手动开关 + 画布无缩放控件

- 右栏：标题栏的折叠按钮与分段控件都已删除，只能靠"点节点文档图标 / 新建文档"展开、
  "点画布空白 / 失焦"收起。`rightPanel.toggle` 命令存在（`commandRegistry.ts:144`），
  快捷键 `Ctrl+Tab` 存在，但**界面无任何入口，菜单里也没暴露**。
- 画布：缩放条 / `CanvasZoomSlider` / `LodControl` / `CanvasStatusSection` 全部删除，
  只剩滚轮缩放 + 静止隐藏的瞬时比例浮层（900ms 后消失）。30%–200% 的边界无任何提示。

这两条都是"删除冗余入口"的产物，方向正确，但**新用户没有任何主动控制手段**。

**建议**：至少把 `rightPanel.toggle` 放进应用菜单「视图」组（带快捷键标注），
这是零成本的可发现性提升。

### P2-3 · 应用菜单三处指向同一目的地

`CustomTitleBar.tsx:142`：

```ts
help: [
  { label: '快捷键',       action: () => runCommand('nav.openSettings') },
  { label: '开发者工具',   shortcut: 'F12', ... },
  { label: 'Debug 模式',   shortcut: 'Ctrl+Shift+D', ... },
  { label: '关于 TopoMind', action: () => runCommand('nav.openSettings') },
]
view: [
  ...
  { label: '命令中心', shortcut: 'Ctrl+Shift+P', disabled: true },
]
```

「快捷键」和「关于 TopoMind」都跳设置页；「命令中心」是 disabled 占位。
用户点「快捷键」期望看到快捷键列表，实际落到设置页。

**全项目快捷键盘点**（无一处有 UI 提示）：

| 快捷键 | 功能 | 界面提示 |
| --- | --- | --- |
| `Ctrl+Shift+D` | Debug HUD | 菜单里有标注 |
| `Ctrl+Shift+A` | 打开 AI Agent | 无 |
| `Ctrl+Shift+P` | 命令中心 | 菜单里 disabled |
| `Ctrl+1..9` | 全局导航 | 无 |
| `Alt+1..9` | 切换知识库 tab | 无 |
| `Ctrl+PageUp/PageDown` | 前后切 tab | 无 |
| `Ctrl+Tab` | 右栏显隐 | 无 |
| `Ctrl+F` | 画布节点搜索 | 无 |
| `Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z` | 撤销 / 重做 | 无 |
| `Enter` / `Tab` | 画布新建节点（下方 / 右侧兄弟） | 无 |
| `Shift+拖拽` | 框选多选 | 有画布顶部提示条（仅 Shift 按下时） |
| `F12` | 开发者工具 | 菜单里有标注 |

`Shift+拖拽` 是唯一做了提示的快捷键，恰好也是最难猜的那个——说明作者知道
提示的价值，只是没有系统化。

### P2-4 · 门禁正则有盲区

`verify-design-system.mjs` 的颜色规则：

```js
color: /#[0-9a-fA-F]{3,8}\b|rgba?\(\s*\d/g
```

只拦字面 hex 与 rgb/rgba。Tailwind 调色板类完全逃逸，共 16 处：

```
bg-black/40 (modal.ts 遮罩)   bg-black/30 (KBSettingsDialog)
bg-black / bg-white           text-white/70
border-black/10 × 9 (色板圆点、色块边框)
```

`border-black/10` 尤其值得注意：它在 9 处被用作"色板圆点的描边"，
这是硬编码颜色，但门禁看不见。

**建议**：把 `\b(bg|text|border|ring|from|to|via)-(black|white|slate|gray|...)(-\d+)?(/\d+)?\b`
加进 PATTERNS，登记进 baseline 后同样按"只减不增"管理。

### P2-5 · 全局 focusin/focusout 监听只为一条提示条

`useGraphCanvasModel.ts:104`：

```ts
const checkFocus = () => { ...; setIsInputFocused(!!isInput) }
window.addEventListener('focusin', handleFocusIn)
window.addEventListener('focusout', handleFocusOut)
```

`isInputFocused` 的唯一用途是决定是否显示 Shift 多选提示条。
但每次焦点变化（点击输入框、切换 tab、编辑器光标移动）都会 `setState` →
触发整个 `useGraphCanvasModel` 重渲染 → 连带 `GraphCanvas` 重渲染。

**建议**：用 ref 或 `useSyncExternalStore` 存这个值，或直接用 CSS `:focus-within`
在提示条上做条件显示。

### P2-6 · 遮罩颜色未走 token

`shared/ui/modal.ts`：

```ts
export const modalOverlayBaseClassName = 'fixed inset-0 flex items-center justify-center bg-black/40'
```

所有对话框共用的遮罩用 `bg-black/40` 而非 token。深色主题下 `black/40` 的观感
与浅色主题不同（深色下几乎不可见），但因为是同一个类，无法按主题调整。

---

## 六、设计系统评价

### 6.1 三层真源的结构是对的

```
tokens.css（值）→ controls.css（.tm-* 组合）→ controlStyles.ts（TM_UI 引用）
```

门禁校验四件事：TM_UI 的每个类在 CSS 里有定义、controls.css 不含字面色值 /
不含 `!important`、controlStyles.ts 不含 Tailwind 视觉串、main.tsx 按序引入。
新增 `.tm-*` 类必须 CSS + TS 两处同步，机械可校验。

`TM_UI` 现有约 150 个键，覆盖 surface / popover / menu / button / iconButton /
pill / crumb / input / composer / chip / select / badge / divider / sectionHeader /
scroll / icon / tab / leftDock / aiSettings / aiQuestion / sessionTree 十余个族。

### 6.2 但覆盖不完整

`controls.css` 1964 行里，后半部分（约 700 行）是 **AI Agent 与 SessionTree 专属类**
（`tm-ai-*` 60+ 个、`tm-session-tree-*` 40+ 个）。这说明控件契约是在业务推进中
被追着补的，而不是先建立通用控件库。

真正高频的通用控件（button / input / badge / icon）定义扎实，
但"对话框""抽屉""表格""表单行""空态"这些更高层的模式没有 `.tm-*` 契约——
`ConfirmModal` / `PromptModal` / 9 个业务对话框各自手写 `max-w-[480px]` /
`rounded-xl` / `p-6` / `gap-4`，这就是 P0-1 层级失控的土壤。

### 6.3 主题系统

`tokens.css` 三套主题块（`:root` 浅色默认 / `html[data-theme='dark']` /
`html[data-theme='github-light']`），运行时实际只有 dark 与 github-light 两套生效。

主题色族（primary / accent / soft / selected / highlight / titlebar-active）
统一引用 `--tm-brand-*`，由 `domain/theme/accentColor.ts` 从用户选的一个基色派生
整套色阶并按 WCAG 对比度校亮度。这个设计很好——换主题色时选中态 / 焦点环 /
标题栏激活态一起变，不会残留旧品牌蓝。

`tokens.css` 顶部明确要求 `:root` 的字面 fallback 必须与 `buildAccentTokens(DEFAULT,'light')`
逐字一致，并由 `verify-critical-regressions.mts` 锁死。这是为了避免"恢复默认色时色阶跳变"，
细节考虑到位。

---

## 七、建议的修复优先级

| 优先级 | 项目 | 改动量 | 收益 |
| --- | --- | --- | --- |
| **P0** | PromptModal z-index 提到 10001 或与 ConfirmModal 统一 | 1 行 | 修复"删除知识库"不可用 |
| **P0** | 4 个弹窗 z-index 改用语义 token，删除 Toaster 里手写的层级清单注释 | ~10 行 | 防止同类问题复发 |
| **P1** | `useSemanticLod` 按 `effectiveLodMode === 'off'` 短路 | ~15 行 | 消除每帧 O(N+E) 无用遍历 |
| **P1** | 画布 Tab 创建节点改为需修饰键，或仅标题编辑态生效 | ~10 行 | 恢复画布键盘导航 |
| **P1** | Escape 引入浮层栈或 global handler 加 `defaultPrevented` 短路 | ~30 行 | 消除多层浮层同时关闭 |
| **P1** | 门禁 PATTERNS 补 Tailwind 调色板类正则 | ~5 行 | 堵住颜色逃逸盲区 |
| **P1** | `rightPanel.toggle` 加进应用菜单「视图」组 | ~3 行 | 右栏可发现性 |
| **P2** | `isInputFocused` 改 ref / CSS `:focus-within` | ~15 行 | 减少画布无谓重渲染 |
| **P2** | 可点击子元素（徽标 / 文档图标）单独加 hover 反馈 | ~20 行 | 不破坏节点本体零反馈契约的前提下补 affordance |
| **P2** | 字号硬编码批量迁移到 token + `--update` 收紧基线 | 507 处 / 分批 | 设计系统真正落地 |
| **P2** | 应用菜单「快捷键」指向真实快捷键面板 | 新增组件 | 补齐 11 条无提示快捷键 |
| **P3** | 抽出 `.tm-dialog` / `.tm-dialog-overlay` 契约，收敛 11 个对话框 | 新增类 + 迁移 | 消除层级/尺寸/圆角漂移的土壤 |

---

## 八、需要真机验证才能确认的项

以下判断基于代码静态分析，本次未做 GUI 实测，建议在动手修改前先取证：

1. P0-1 的遮挡是否在所有窗口尺寸下都成立（z-index 与 DOM 顺序共同决定，
   若 PromptModal 挂在 body 而 KBSettingsDialog 挂在更深的容器，结论可能变化）
2. P1-2 的 Tab 劫持是否真的让焦点无法到达 QuickNodeToolbar（需实测 xyflow 的
   `nodesFocusable` 是否真的把焦点移进节点）
3. P2-1 的可点击子元素 hover 反馈是否会被现有 GUI 断言拦截
4. 节点边框与格线重合、Π 形连体对比度等像素级契约——沿用项目既有结论，未重新取证
