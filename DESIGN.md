---
name: TopoMind
description: 可漫游的拓扑知识大脑 — 本地优先知识画布与 Minimal / Swiss 桌面界面
colors:
  swiss-red: "#c8102e"
  swiss-red-hover: "#970c23"
  swiss-red-soft: "rgba(200, 16, 46, 0.1)"
  ink: "#111111"
  ink-secondary: "#4a4a4a"
  ink-muted: "#666666"
  paper: "#ffffff"
  paper-muted: "#f2f2f2"
  rule: "#d4d4d4"
  rule-strong: "#8a8a8a"
  danger: "#b42318"
  danger-soft: "rgba(180, 35, 24, 0.08)"
  warning: "#8a5a00"
  success: "#1a6b3c"
  dark-bg: "#111111"
  dark-surface: "#181818"
  dark-ink: "#f2f2f2"
  dark-muted: "#242424"
  dark-accent: "#fa758b"
typography:
  display:
    fontFamily: "Inter, Helvetica Neue, Helvetica, Segoe UI, sans-serif"
    fontSize: "32px"
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: "-0.02em"
  headline:
    fontFamily: "Inter, Helvetica Neue, Helvetica, Segoe UI, sans-serif"
    fontSize: "26px"
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: "-0.02em"
  title:
    fontFamily: "Inter, Helvetica Neue, Helvetica, Segoe UI, sans-serif"
    fontSize: "22px"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "-0.02em"
  body:
    fontFamily: "Inter, Helvetica Neue, Helvetica, Segoe UI, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "0em"
  label:
    fontFamily: "Inter, Helvetica Neue, Helvetica, Segoe UI, sans-serif"
    fontSize: "11px"
    fontWeight: 500
    lineHeight: 1.25
    letterSpacing: "0em"
  mono:
    fontFamily: "ui-monospace, SF Mono, SFMono-Regular, Consolas, Liberation Mono, Menlo, monospace"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "0em"
rounded:
  xs: "2px"
  sm: "3px"
  md: "4px"
  lg: "6px"
  xl: "8px"
  "2xl": "12px"
  pill: "999px"
spacing:
  "2xs": "2px"
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
  "2xl": "32px"
  "3xl": "48px"
  "4xl": "64px"
components:
  button-primary:
    backgroundColor: "{colors.swiss-red}"
    textColor: "{colors.paper}"
    rounded: "{rounded.md}"
    padding: "0 16px"
    height: "36px"
  button-primary-hover:
    backgroundColor: "{colors.swiss-red-hover}"
    textColor: "{colors.paper}"
  button-secondary:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink-secondary}"
    rounded: "{rounded.md}"
    padding: "0 8px"
    height: "24px"
  button-danger:
    backgroundColor: "{colors.danger-soft}"
    textColor: "{colors.danger}"
    rounded: "{rounded.md}"
    padding: "0 16px"
    height: "36px"
  input:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "0 8px"
    height: "28px"
  menu:
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
    padding: "4px"
  card:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
    padding: "10px"
  dialog:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
    padding: "24px"
---

# Design System: TopoMind

## Overview

**Creative North Star: "The Cartographer's Table"**

TopoMind 的界面像一张置于瑞士制图工作室里的制图桌：纸白的工作面、墨黑的标注、单一的瑞士红信号，节点与连线像地图上的地点与路线一样清晰可读。界面不争夺知识内容本身，而是用精确的网格、克制的描边和清晰的排印，帮助使用者定位主题、辨认关系、在全局拓扑与局部细节之间自由漫游。

视觉语言是精确理性的 Minimal / Swiss 风格：中性灰阶承担绝大部分界面层级，唯一强调色负责焦点、选中与主操作；层级优先由 1px 描边、4/8px 间距节奏、字号与字重建立，而不是依赖装饰性渐变、玻璃拟态或拟物阴影。编辑器纸张主题、画布节点与容器保持同样的清晰秩序，但允许各自内容语义带来的必要区分。

**Key Characteristics:**
- 纸白工作面 + 墨黑文字 + 单一瑞士红强调色，深浅两套主题共享同一套语义 token。
- 精确理性、低噪音的桌面工具气质；拒绝装饰性渐变、玻璃拟态与营销化动效。
- 细描边 (1px) 与扁平层级为主，阴影只用于浮层、对话框与面板边缘，且保持低对比。
- 锐利小圆角（控件 4px，卡片/菜单 6px，浮层/模态 6–12px），仅圆形图标按钮、状态点与滚动条保留胶囊形。
- 以 `src/styles/tokens.css` 为唯一视觉真源，组件通过 `controls.css` / `TM_UI` 复用状态与几何。

## Colors

中性纸墨灰阶承载结构，唯一瑞士红承担品牌、焦点与选中，危险 / 警告 / 成功作为独立语义色；所有颜色都经由 `--color-*` 语义 token 消费。

### Primary

- **Swiss Red** (`#c8102e`): 品牌主色与交互强调色，用于主按钮、选中态、焦点环、激活导航与强调文字；hover 压暗为 `#970c23`。主题色族（primary / accent / soft / selected / highlight / titlebar-active）由 `src/domain/theme/accentColor.ts` 从一个基色统一派生，运行时注入 `--tm-brand-*`，默认红色只是静态 fallback。
- **Default Accent Soft** (`rgba(200, 16, 46, 0.1)`): 强调色浅底，用于选中行、当前菜单项、聚焦光晕外圈与提示徽章底。

### Neutral

- **Paper** (`#ffffff`): 应用底色、表面、卡片与对话框面板。
- **Muted Paper** (`#f2f2f2`): 弱化底、hover 底、分段控件槽与代码块底；激活底使用更深一档 `#e6e6e6`。
- **Ink** (`#111111`): 主文字、主图标与高对比前景。
- **Secondary Ink** (`#4a4a4a`): 次级文字、说明与默认按钮文字。
- **Muted Ink** (`#666666`): 辅助文字、占位符与弱提示。
- **Rule** (`#d4d4d4`): 常规分隔线与容器边框；弱化为 `#e5e5e5` / `#efefef`，强化为 `#8a8a8a`（控件实际边界与 hover 强调）。
- **Dark Theme Surfaces** (`#111111` / `#181818` / `#242424`): 深色主题以中性炭黑替代偏蓝深色；主文字 `#f2f2f2`、强调色 `#fa758b`，保持单色相与对比度一致。

### Semantic States

- **Danger** (`#b42318` / `rgba(180, 35, 24, 0.08)`): 破坏性操作、错误状态与危险提示；hover 实底使用 `#b42318` 配反色文字。
- **Warning** (`#8a5a00`): 未保存、警告提示与需注意状态。
- **Success** (`#1a6b3c`): 已保存、完成与正向状态。
- 所有语义色在浅/深主题、hover/active 底、soft 底上都按 WCAG AA 4.5:1 校核（`npm run verify:contrast`）。

**The One Hue Rule.** 任何时刻只允许一个品牌色相族；primary、accent、soft、selected、highlight 与标题栏激活态必须一起从同一基色派生，禁止叠加第二品牌色。

**The Paper & Ink Rule.** 层级先靠纸白 / 墨黑对比、1px 描边、留白与字重建立；不要用装饰性色块或阴影替代清晰的结构。

## Typography

**Display / Body / Label-Mono Fonts:** UI 主字体为 `Inter`，回退到 `Helvetica Neue`、`Segoe UI` 与系统中文字体（`PingFang SC` / `Microsoft YaHei`）；等宽字体为 `ui-monospace, SFMono-Regular, Consolas, Menlo`；衬线字体只留给文档纸张手稿主题。Inter 的中性 grotesque 骨架与中文系统无衬线组合，形成瑞士排印的清晰、克制与可读性。

### Hierarchy

- **Display** (`--font-size-hero` 32px / 700 / 1.25 / -0.02em): 首页与设置等少数页面的最高层级标题，强调版面锚点。
- **Headline** (`--font-size-display` 26px / 700 / 1.25 / -0.02em): Setup 与大型页面标题。
- **Title** (`--font-size-heading` 22px / 600 / 1.3 / -0.02em): 页面标题、统计大数字与卡片重点值。
- **Body** (`--font-size-md` 13px / 400 / 1.5): 正文、设置项说明与常规界面文字；密集控件常用 12px (`--font-size-base`)，小标签使用 11px (`--font-size-sm`) 与 10px (`--font-size-xs`)。
- **Label** (11px / 500 / 1.25): 控件文字、菜单项与紧凑标签；按钮主操作使用 600 字重。
- **Mono** (12px / 400 / 1.5): 代码、路径、ID 与数值读数；数据列启用 `tabular-nums`，避免数值跳动。

**The One Family Rule.** 界面文字统一使用 Inter + 系统中文字体回退；等宽仅用于代码、路径与 ID，衬线仅用于纸张手稿主题。

**The Tight Heading Rule.** 大标题使用 -0.02em 收紧字距并保持 1.25 行高；正文保持 1.5 行高，不要收紧或使用过小字号承载关键信息。

## Layout

桌面应用采用固定 chrome 与浮层工作区：顶部标题栏 32px、Tab 高 26px、全局导航栏常驻 48px、右栏默认 320px（范围 180–600px）；画布铺满剩余区域并可自由平移缩放。左栏 / 右栏作为画布浮层不改变画布坐标，只有全局导航栏展开时统一挤压内容区；工作区最小窗口为 900×600。

- **间距标尺**：2 / 4 / 8 / 12 / 16 / 24 / 32 / 48 / 64px（`--space-2xs` 至 `--space-4xl`），控件内部常用 4/8/12px，页面级留白用 24/32/48px。
- **响应式断点**：Tailwind 默认 `sm 640px / md 768px / lg 1024px / xl 1280px / 2xl 1536px`；首页知识库网格从 3 列逐步扩展到 8 列，设置页使用 `max-width: 720px` 的居中内容列。
- **页面栅格**：首页使用 `max-width: 1280px` 居中容器 + 响应式网格；画布 / 编辑器 / 面板使用 flex 与绝对定位组合，容器尺寸由 token 与运行时几何变量驱动。
- **密度**：桌面工具密度偏高，但通过 4/8px 节奏、分组描边与稳定行高保持可扫读性；不以大面积留白牺牲操作效率。

**The Fixed Chrome, Floating Work Rule.** 标题栏与导航栏是固定 chrome；左右栏是画布上的浮层，不得改变画布节点坐标或 React Flow 视口；只有导航栏展开时挤压内容区。

**The 4/8 Rhythm Rule.** 界面间距只使用 2/4/8/12/16/24/32/48/64 标尺；1px 只用于发丝线与边框，不得用随意像素值填补布局。

## Elevation & Depth

整体扁平：绝大多数层级由纸白表面、弱化底与 1px 描边表达；阴影只做极轻的浮起提示，不模拟物理光照。浮层 / 模态使用 `--shadow-popover`，面板边缘使用 `--shadow-panel-left`，卡片默认无外阴影，hover 以描边加深表达可交互性。

**Shadow Vocabulary**
- `--shadow-sm` (`0 1px 2px rgba(17, 17, 17, 0.05)`): 轻微表面浮起、input/checkbox 等小控件。
- `--shadow-md` (`0 2px 6px rgba(17, 17, 17, 0.07)`): 轻微提示条、悬浮小面板。
- `--shadow-panel` (`0 1px 2px rgba(17, 17, 17, 0.04)`): 侧栏 / 状态栏边缘与内嵌卡片。
- `--shadow-popover` (`0 10px 28px rgba(17, 17, 17, 0.12), 0 1px 3px rgba(17, 17, 17, 0.08)`): 菜单、Popover、Tooltip 与对话框。
- `--shadow-focus-ring` (`0 0 0 2px var(--color-focus-ring), 0 0 0 4px var(--color-focus-ring-soft)`): 键盘焦点环。
- `--shadow-inset-border` / `--shadow-inset-border-focus`: 节点标题编辑态的 1px 内描边与 focus 内描边。
- 模态遮罩使用 `--color-overlay` (`rgba(17, 17, 17, 0.45)`，深色 `rgba(0, 0, 0, 0.65)`)。

**The Rule Before Shadow Rule.** 先用 1px 描边、表面色与留白分离层级；只有浮层、对话框与面板边缘允许低对比阴影，不要用阴影替代结构。

**The Flat Control Rule.** 主按钮 hover 只压暗底色，不抬升、不投影；按钮 / 输入 / 菜单的状态变化只通过底色、描边、文字与焦点环表达。

## Shapes

控件以锐利小圆角为主：基础控件统一 4px (`--control-radius`)，标签 / 小卡 / 菜单 6px，浮层与模态 6–12px；只有圆形图标按钮、状态圆点、滚动条与时间轴刻度保留 999px 胶囊形。边框统一 1px 实线：控件边界使用 `--color-control-border`（浅色 `#8a8a8a` / 深色 `#6a6a6a`），容器与分隔线使用 `--color-border` / `--color-border-light`。

- 节点卡片边框保持直角（`border-radius: 0`），确保与画布格线精确重合；内部内容容器可按模板裁切圆角。
- 圆角标尺：`--radius-xs 2px` / `sm 3px` / `md 4px` / `lg 6px` / `xl 8px` / `2xl 12px`；`--control-radius` 指向 `md 4px`。
- 文档编辑器内部允许 `em` 相对圆角用于行内代码等排版细节；外部 UI 不再出现像素圆角字面量（由 `verify:design` 门禁约束）。

**The Crisp Corner Rule.** 控件统一 4px 圆角，卡片 / 菜单 6px，浮层 / 模态 6–12px；除非是圆形图标按钮、状态点或滚动条，否则不要使用胶囊形。

## Components

TopoMind 的控件视觉与交互状态唯一真源是 `src/styles/controls.css`，TS 侧通过 `TM_UI` / `tmUI()` 引用；组件只负责布局类，不自行编写视觉字面量。

### Buttons

**Character:** 精确、克制、边界清晰的桌面工具按钮；主操作单一红色，次要操作纸白底 + 1px 深灰描边。

- **Base (`.tm-btn`)**：高 24px，水平内边距 8px，gap 4px，1px `--color-control-border` 描边，圆角 4px，纸白底，文字 `--color-text-secondary`（11px / 1.25 行高）；hover 描边加深为 `--color-text-muted`、底色 `#f2f2f2`、文字墨黑；active 底色 `#e6e6e6` 且文字强调色；focus-visible 边框变强调色并叠加 `--shadow-focus-ring`；disabled 透明度 0.45 + `not-allowed`。
- **Primary (`.tm-btn--primary`)**：`#c8102e` 实底 + 白色文字（600 字重），无边框；hover 压暗为 `#970c23`，不抬升不投影。
- **Danger (`.tm-btn--danger`)**：危险色描边 + `rgba(180, 35, 24, 0.08)` 浅底 + `#b42318` 文字；hover 变为 `#b42318` 实底 + 反色文字。
- **Ghost / Active / 尺寸**：ghost 透明底仅 hover 浅底；active 使用 accent-soft 浅底 + 强调色描边/文字（仅 primary 保留实底红）；尺寸档 `--sm 28px` / 默认 `24px` / `--lg 32px` / `--xl 36px` / `--2xl 40px`，图标按钮 `--icon 36×36px`。

### Icon Buttons

**Character:** 紧凑方形命中区、透明底，hover 只用底色与强调色反馈。

- 默认 24×24px，`--md 28×28px`，`--lg 36×36px`，`--round` 使用 999px 胶囊圆角；hover 底色 `--color-hover-bg`、图标/文字强调色；active 底色 `--color-active-bg`；outlined 变体使用 `--color-control-border` 描边；disabled 0.45 透明度。
- 纯图标按钮必须提供 `aria-label`（可同时保留 `title` 作为 tooltip）。

### Inputs & Selects

**Character:** 纸白输入面、强边界、无光晕的清晰焦点。

- `.tm-input` / `.tm-select`：高 28px，水平内边距 8px，1px `--color-border-strong` 描边，圆角 4px，纸白底，文字墨黑，12px 字号；聚焦只把描边改为 `--color-accent`，不显示 outline 或 box-shadow；placeholder 使用 `--color-text-muted`。对话框表单使用 `.tm-input--lg`（高 40px、水平内边距 12px）保持舒展的输入触达面积。
- Composer（`.tm-composer`）：1px `--color-border-strong` 描边、圆角 4px、内部 textarea 无边框，`focus-within` 时外框描边变强调色。
- 禁止用移除焦点反馈代替 `outline: none`：文本输入控件的焦点唯一真源是边框色。

### Menus & Popovers

**Character:** 纸面浮层、极轻投影、紧凑行高；不使用玻璃拟态或模糊背景。

- `.tm-popover` / `.tm-menu`：1px `--color-border` 描边、圆角 6px、背景 `--titlebar-menu-bg` (`rgba(255, 255, 255, 0.98)`，深色 `rgba(24, 24, 24, 0.98)`)、阴影 `--shadow-popover`；菜单内边距 4px。
- `.tm-menu-item`：内边距 8px、圆角 4px、gap 8px、12px 字号；hover 底色 `#f2f2f2`；active 底色 `#e6e6e6` 且文字强调色；当前项使用 `--color-accent-soft` 浅底 + 强调色文字；disabled 0.45 透明度。

### Dialog

**Character:** 纸白面板、清晰边界、单一浮层投影；遮罩负责隔离背景，面板不依赖强阴影。

- `.tm-dialog`：内边距 24px，gap 16px，1px `--color-border` 描边，圆角 6px，纸白底、墨黑文字，`--shadow-popover`；下方遮罩使用 `--color-overlay`。
- 头部 / 底部操作区保持紧凑，主操作在右；确认类弹窗使用 `Button` 的 primary / destructive / outline 变体。

### Cards & Knowledge Nodes

**Character:** 知识卡片是画布上的地图标记：直角几何、语义边框、低噪音内容。

- 首页知识库卡片：圆角 6px、1px `--color-border` 描边、纸白底；hover 只加深描边为 `--color-border-strong`，不位移、不放大、不投影；拖拽悬停使用强调色描边 + `--color-accent-soft` 环形反馈。
- `.tm-surface`：1px `--color-border` 描边、圆角 4px、纸白底 + `--shadow-sm`。
- 画布节点：边框直角并与网格对齐；标题/主体使用语义 token；选中态使用强调色/选中浅底；容器节点内嵌白板、流程图、HTML 卡片等沙箱保持独立的主题语义。

### Tabs & Breadcrumbs

**Character:** 精确的顶栏 / 局部导航层，以底色和细描边而非重阴影区分当前项。

- 顶栏 Tab：高 26px、顶部圆角 4px、宽度弹性 88–180px；激活态底色与下方内容区一致形成「从 tab 长出页面」的连续面；hover / focus 使用浅底与焦点环。
- 面包屑（`.tm-crumb`）与画布提示条（`.tm-pill`）：高 28px / 紧凑内边距，1px `--color-border-strong` 描边，圆角 4px，纸白底 + `--shadow-popover`（提示条）；仅展示路径与轻量操作。

### Controlled Exceptions
- monitor 的等级 / 分类 / 样本彩色筛选 chip（`--level-color` 数据驱动）保留局部样式与自绘选中态，不套 `.tm-btn`；颜色与间距仍使用语义 token。
- AI Agent 的会话标签、菜单项、composer 输入历史 / 模型选项等承担 `role="tab"` / `role="menuitem"` 的专用控件继续使用 `.tm-ai-*` 专用类与 `TM_UI` 布局组合，不再重复通用按钮契约。
- `src/shared/ui/input.tsx` 为透传型基础输入，可访问名称由调用方通过 `aria-label` 或关联 `<label>` 提供。

**The Focus Never Vanishes Rule.** 所有可交互控件必须保留可见键盘焦点：按钮、菜单、Tab 使用 2px 强调色 outline（offset 2px）或 2px 实心 ring + soft 外晕；文本输入控件不画 outline，改由 1px 边框变强调色指示焦点。

## Do's and Don'ts

### Do:
- **Do** 使用 `src/styles/tokens.css` 的语义 token（`--color-*` / `--space-*` / `--radius-*` / `--shadow-*` / `--font-*`），通过 `TM_UI` 或 `.tm-*` 契约类复用控件视觉。
- **Do** 保持单一品牌色相族：更换主题色时让 primary / accent / soft / selected / highlight / titlebar-active 一起派生，默认瑞士红为 `#c8102e`。
- **Do** 用 4/8px 间距节奏、1px 描边、字号/字重与留白建立层级；控件圆角保持 4px，卡片/菜单 6px，浮层/模态 6–12px。
- **Do** 所有交互控件提供清晰 hover / focus-visible / active / disabled 状态；纯图标按钮提供 `aria-label`，点击目标不小于 24×24px。
- **Do** 文本颜色任意值写成显式 `text-[color:var(--color-*)]`，字号任意值写成 `text-[length:var(--font-size-*)]`，CSS 圆角/字号/间距只使用 token。
- **Do** 同时验证浅色与深色主题；新增/修改关键前景背景对必须通过 `npm run verify:contrast` 的 WCAG AA 检查。

### Don't:
- **Don't** 在组件中写裸 hex / rgba / Tailwind 调色板类（`bg-black/40`、`text-white/70` 等）或 token 颜色 + `/opacity` 修饰（如 `bg-primary/90` 在 Tailwind 3 下会静默失效）。
- **Don't** 使用装饰性渐变、玻璃拟态、`backdrop-blur`、拟物阴影或营销式动效；层级别用阴影替代 1px 描边与留白。
- **Don't** 给主按钮 hover 加抬升/投影，或给卡片 hover 加位移/缩放；交互反馈只改底色、描边、文字与焦点环。
- **Don't** 引入第二套并行主题系统或复制一份完整浅色主题覆盖块；主题结构只允许 `:root` 浅色基准 + `data-theme-base='dark'` 深色覆盖块。
- **Don't** 用移除 outline 的方式隐藏文本输入焦点；焦点反馈必须是边框变色，且不叠加外扩光晕。
- **Don't** 使用小于 24×24px 的可点击目标、仅靠颜色传达语义状态，或忽略 `prefers-reduced-motion` / 强制颜色模式。
