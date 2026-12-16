# 编组容器统一 header 设计（方案 A：组框 = 带统一 header 的覆盖层「节点」）

> 2026-12-16 · 状态：设计已定，待落地
> 需求原文：「我们之前不是做过节点编组吗，当时就纠结如何选中组、移动组这些操作，那能不能统一一下，抽象出一个编组容器，容器也有 header 和 body，body 就是其中容纳的组，这个组本身是一个节点，只不过它的 body 中容纳的是其他节点，其中可以组织任意类型的节点。」

## 0. 结论与范围

### 0.1 结论

方向成立，但**不做「真容器节点」**（成员变子节点、坐标改相对），改为**方案 A**：

> 组框在**视觉与交互**上补齐统一 header（复用 `nodes/shared/nodeHeader.tsx`），
> header 就是组的「选中 / 移动 / 改名 / 菜单」入口；
> body 仍是**透明的覆盖层**，成员依旧是独立的 xyflow 节点。

### 0.2 明确不做（避免把既有硬设定推翻）

| 不做 | 原因 |
|---|---|
| 组不变节点（仍是 `groups` 表 + 覆盖层） | 组一旦变成真节点，成员坐标要改成相对父节点，领域层十来个纯函数全部要改两套坐标 |
| 成员不变子节点（不用 xyflow `parentId` / `extent`） | 成员 DOM 会变成组节点的后代，容器现有的「锚点壳 overflow-visible + 视觉壳 overflow-hidden」会裁掉成员；z 序、Handle、NodeResizer、连线、跨源 iframe 成员命中全部要重验 |
| frame 语义不变（仍是「成员包围盒、零留白、直角、压格线」） | 格子是 30×24，header 28px 不是 24 的整数倍；把 header 纳入 frame 要改 4 个领域函数 + 老档迁移 + row=0 边界 |
| 不新增任何落盘字段 | 组名 `NodeGroup.name` 已有，成员数 / 子组数由显式归属派生 |
| 不改归属判定（`resolveDropTargetGroup` / `planNodeOwnershipAfterDrag`） | header 画在框外，不参与「完全落在框内」的判定 |
| 不改移动事务（`begin/apply/end/cancelGroupMove`） | 一次拖组仍是一条撤销记录，搬运对象仍按显式归属递归展开 |

### 0.3 三个取舍的推荐结论

| 取舍 | 结论 | 理由 |
|---|---|---|
| **header 放哪** | **框外上方**（`top = frame.y - 28`，宽度 = 框宽），不改 frame | 框内顶部必然压住成员第一行（零留白 ⇒ 成员顶到框顶）；框外上方只在浮出时临时压住上方邻居 28px，与容器节点「隐藏 header 后浮出盖住自己 body 顶部」同性质 |
| **常驻还是浮出** | **浮出**：指针进入组矩形 / 组已选中 / 按住 Space 时出现 | 保住「normal 态组不拦截指针、对画布零影响」的既有契约；与容器节点 header 的浮出态完全同构。常驻留作 §7 的可选 P4 |
| **选中后还要蒙版吗** | **保留** | header 解决「选中 + 移动 + 改名」，蒙版解决「组内一切指针接管 / 防误触成员 / 点组内任意位置也能拖整组」。两者分工不冲突 |

## 1. 现状（改动基线）

- **组不是节点**：`_graph.json` 的 `groups: Record<string, NodeGroup>`（`id / name / frame{col,row,columns,rows} / frameStyle / parentGroupId`），由 `normalizeNodeGroups` 归一化（丢脏矩形、清环）。
- **归属是显式落盘真源**：`node.data.groupId` + `group.parentGroupId`；领域层注释已写明「组在归属语义上就是一个节点」。
- **渲染是覆盖层**：`CanvasGroupFrames` → `GroupFrameVisuals`（`ViewportPortal`，`--z-group-frames: 1001` 高于 xyflow 选中节点 1000，整层 `pointer-events: none`）+ `GroupScopeTint`（独立 portal + 负 z-index，落在节点之下）。
- **选中是三级状态机**（`group/scope.ts` 纯函数）：`normal`（组退场）→ 按住 `Space` 的 `scoped`（任意落点解析成最内层组）→ `selected`（浅色蒙版接管组内一切指针，单击退出）。2026-12-11 的修订**明确刻意不要标题条 / 边框热区**。
- **移动已是事务**：`groupOperations.ts` 的 `beginGroupMove / applyGroupMove / endGroupMove / cancelGroupMove`，`temporal.pause()` → 逐帧只改内存 → 松手 `resume` + 提交一条 baseline + 落盘；搬运对象 = `collectMoveTargets`（显式归属递归展开）；越界整条不动。
- **框 = 成员包围盒**：`NODE_GROUP_FRAME_PADDING_CELLS = 0`、`NODE_GROUP_FRAME_RADIUS_PX = 0`；加载 `tightenGroupFramesToMembers` 收紧；resize 用 `planMinimumGroupFrame` + `clampGroupFrameToMinimum` 钳制。
- **门禁**：`scripts/verify-node-groups.mts`（197 条断言）+ `scripts/verify-node-groups-gui.mjs`（约 70 项，端口 9260）。

## 2. 目标交互

| 操作 | 现状 | 改后 |
|---|---|---|
| 选中组 | 按住 `Space` → 点组内任意位置 | **指针移进组 → header 浮出 → 单击 header**（Space 层级保留给嵌套导航） |
| 移动组 | Space + 拖，或选中模态里拖 | **按住 header 直接拖**（不必先按 Space、不必先选中） |
| 改名 | 选中 → 右键 → 菜单「重命名」→ 内联输入 | **双击 header 标题**直接改（复用 `NodeHeader` 的 editing 态 → `renameGroup`） |
| 组管理菜单 | 必须先选中组，再在组内右键 | **右键 header** 直接开菜单 |
| 嵌套导航 | Space + 点子组区域 | 不变（header 只属于自己那一层，嵌套仍靠 Space / 菜单「选择上级组」） |

header 上显示：**组名（可编辑）+ 成员数徽章 + 子组数徽章**。
不显示：表情（组表无 `emojis` 字段）、文档图标（组无 `documentId`）、关联文档链环。

## 3. 详细设计

### 3.1 命中分发：`group/pointerTarget.ts`

新增 `via` 维度，**header 分支放在最前**（早于 `isOverControl` 的 passthrough 判定）：

```ts
export type GroupPointerTarget =
  | { kind: 'passthrough' }
  | { kind: 'group'; groupId: string; via: 'point' | 'header' }
  | { kind: 'exit' }
```

1. `target.closest('[data-tm-group-header-control]')` → `PASSTHROUGH`（header 内的按钮自己吃事件）。
2. `target.closest('[data-tm-group-header]')` → `{ kind: 'group', groupId: 该 header 的 group id, via: 'header' }`，**无视当前 scope**（normal 态也接管）。
3. 其余分支（`isOverControl` / scoped / selected / normal）**逐字不变**。

> header 是按组逐个渲染的平铺 DOM（不嵌套），所以「最近祖先的 `data-tm-group-id`」就是最内层组，不存在嵌套歧义。

### 3.2 手势层：`group/useGroupGesture.ts`

`onPointerDown`：

- `hit.via === 'header'` 时跳过 `scopeHeld` 判定，直接进入 `move` 会话（`startGroupFrame` 取该组当前 `frame`）。
- 仍然 `event.stopPropagation() + preventDefault()` 并登记 `suppressClickRef` —— 否则 xyflow 会顺手选中 header 下面的成员节点。
- **不再**在 pointerdown 当场 `dispatch({ kind: 'select' })`；改为交给 `finishMove` 的「未越过阈值」分支决定（见下）。

`finishMove(session, cancelled)` 的 `!session.dragging` 分支按来源分流：

| 来源 | 单击（未越过阈值） |
|---|---|
| `via: 'header'` | `dispatch({ kind: 'select', groupId })` —— 点 header 就是选中组（幂等） |
| `via: 'point'`（现状） | 保持 `dispatch({ kind: 'exit' })` —— 组内单击 = 退出模态 |

`onPointerMove` / `finishSession` / `cancelActiveSession` / Esc / blur **全部不变**（拖动阈值、`beginGroupMove` 推迟到越阈值、拖入高亮、收口）。

`onContextMenu`：新增「右键 header → 直接开组菜单」，不需要 `selectedGroupId`：

```ts
const headerEl = (event.target as Element | null)?.closest?.('[data-tm-group-header]')
if (headerEl) { event.preventDefault(); event.stopPropagation(); setMenu({ groupId, x, y }); return }
```

### 3.3 hover 检测：新增 `group/groupHoverTracker.ts`

复用 `nodes/ContainerCard/nodeHoverTracker.ts` 的同款思路（**单例 window `pointermove` + rAF + 几何命中**），但命中目标是组矩形：

- 用宿主最后一次可见指针位置换算 flow 坐标（`screenToFlowPosition`），对每个组矩形做「完全包含该点」判定，取**面积最小**（最内层）的一个 —— 与 `resolveGroupAtPoint` 同口径。
- 成员是**同源 DOM**（不是跨源 iframe），所以宿主在成员上移动时能正常收到 `pointermove`，不需要 `htmlCardHostGesture` 那套护盾。
- 指针移出窗口 / `blur` 时清空。

### 3.4 渲染层：`group/GroupHeader.tsx`（新增）+ `GroupFrameVisuals.tsx`

在 `GroupFrameVisuals` 的每个组条目里追加一个 header 节点：

```
left   = frame.x
top    = frame.y - GROUP_HEADER_HEIGHT(28)
width  = frame.width
height = 28
```

- **显隐**：`hoveredGroupId === group.id || isSelected || scopeActive`
  → `opacity-100 pointer-events-auto`，否则 `opacity-0 pointer-events-none`（与 `NodeHeader` 的 `floating` / `floatingVisible` 同构）。
- **层级**：与边框同层 `zIndex: 2`（在选中蒙版 `zIndex: 1` 之上），保证选中模态下 header 仍可点。
- **圆角**：`NODE_GROUP_FRAME_RADIUS_PX = 0`（与组框直角一致）。
- **底色与描边**：`bg-[var(--color-surface)]` + `border border-[var(--color-border-light)]`。
  **禁止新增 `shadow-*`**（设计系统门禁会判新增视觉值；浮出层级用 border 表达，与容器节点浮出 header 同一处理）。
- **外层 wrapper** 带 `data-tm-group-header={groupId}` / `data-tm-group-id={groupId}`，内部控件带 `data-tm-group-header-control`。

### 3.5 header 内容与数据源

复用 `NodeHeader`（`nodes/shared/nodeHeader.tsx`），props 映射：

| `NodeHeader` prop | 组 header 取值 |
|---|---|
| `nodeId` | `group.id`（渲染成 `data-tm-node-title="grp-…"`；组 id 前缀 `grp-` 与节点 id 不冲突） |
| `label` | `group.name` |
| `titleLayout` / `titleAlign` | 恒 `'horizontal'` / `'left'` |
| `headerStyle` / `titleFieldStyle` | **自建**（组没有外观模板）：用 token 写死字号 / 颜色 / 居中；徽章尺寸仍走 `getKnowledgeCardStyles({ headerFontSize: 11, borderRadius: 0 }).badgeStyle`（保持 `nodeDecorationScale` 单一真源） |
| `horizontalPadding` | 常量 6（节点 header 用的是 `titleDecorations` 的 2，组 header 是浮层标签条，取略大值；如需统一可导出 `TITLE_HORIZONTAL_PADDING` 复用） |
| `height` | `GROUP_HEADER_HEIGHT = 28`（与 `NODE_TITLE_HEADER_HEIGHT` 同值；**建议直接复用该常量**，保持「header 高度全局唯一」） |
| `editing` / `inputRef` / `draftRef` / `onDraftChange` | 组自己的轻量编辑态（`useState` + `useRef`），**不接** `useKnowledgeCardModel` |
| `onStartEdit` | 双击 → 进入编辑 |
| `onConfirmEdit` | `graph.renameGroup(group.id, draft)`（空串回落 `DEFAULT_NODE_GROUP_NAME`） |
| `onCancelEdit` | 丢弃草稿 |
| `leading` | 无（不传） |
| `trailing` | 成员数徽章 + 子组数徽章（见下） |
| `floating` / `floatingVisible` | `false` / `true`（显隐由外层 wrapper 控制，避免双重 opacity） |

徽章：

- 成员数 = `buildGroupMemberIndex(groups, toGroupNodes(nodes)).get(group.id)?.length ?? 0`
- 子组数 = `collectDirectChildGroupIds(groups, group.id).length`
- 两者都是**显式归属的派生量**，不新增落盘字段；徽章本身 `nodrag nowheel`（同 `NodeHeaderTrailing` 的既有处理），并打 `data-tm-group-header-control`。

### 3.6 必须保持的不变量

1. frame 几何、零留白、直角、压格线 —— header 画在框外，**一像素都不进 frame**。
2. `resolveGroupAtPoint` / `isPointInsideGroup` 的命中面**不含** header（点 header 走独立分支），保证「点框内选组」与「点 header 选组」两条路径并存且互不污染。
3. 归属判定（`resolveDropTargetGroup` / `planNodeOwnershipAfterDrag` / `canAssignGroupParent`）**完全不变**。
4. 拖组事务与历史语义不变：一次拖组 = 一条撤销记录；越界整条不动；`cancelGroupMove` 能在 Esc / blur / 卸载时收口。
5. `normal` 态组**不拦截指针**（整层仍 `pointer-events: none`，只有浮出的 header 例外）。
6. 连线手柄优先（`isOverHandle`）不变；Space 层级与选中蒙版不变。

## 4. 与既有契约的冲突与处理

| 冲突 | 处理 | 需要改的门禁 / 注释 |
|---|---|---|
| 「normal 态组对画布零影响」 | 收窄为「normal 态组**不拦截指针**，但指针进入组矩形时浮出 header（纯视觉 + 一个可命中控件）」 | `verify-node-groups.mts` 中「常态零视觉占用」类断言；`nodeGroups.ts` / `CanvasGroupFrames.tsx` / `pointerTarget.ts` 头部注释 |
| GUI 夹具 `normal：无淡色面（组不占空间、不影响内容展示）` | 断言语义不变（淡色面仍只在 scoped 出现）；**新增**「指针不在任何组内时无 header」断言 | `verify-node-groups-gui.mjs` |
| GUI 夹具 `normal 下贴边节点内部点击不会误选中组` | 保持成立（header 在框外，点成员不受影响）；**新增**「header 浮出后点成员仍选中成员」断言 | 同上 |
| 「组不靠瞄准几何部位选中」 | header 是**新增的显式入口**，不是唯一入口；Space + 落点解析全部保留，两条路径并存 | `scope.ts` / `useGroupScopeKey.ts` 注释补一句「header 是第三种入口」 |
| 设计系统：新增 `.tsx` | 必须用 `tm-*` / `TM_UI` 或登记进 `scripts/design-system-baseline.json`；`--update` 后**手工收紧 `uiFiles`**（否则会顺带放宽其它文件的强约束） | `verify:design` |
| 新增 `shadow-*` | 禁止；浮出层级用 `border` | `verify:design` + 本设计的静态断言 |

## 5. 分步实施

### P1：header 渲染 + 选中 / 移动入口（核心）
1. 新增 `group/groupHoverTracker.ts`（几何 hover，取最内层组）。
2. 新增 `group/GroupHeader.tsx`（复用 `NodeHeader`，先只渲染标题 + 两个徽章，**不可编辑**）。
3. `GroupFrameVisuals.tsx` 挂 header（位置 / 显隐 / z / 直角 / 无 shadow）。
4. `pointerTarget.ts` 加 `via: 'header'` 分支 + header 内控件 passthrough。
5. `useGroupGesture.ts`：header 会话（normal 态也接管）+ 单击 = `select` + click 抑制。
6. `CanvasGroupFrames.tsx` 串起 hover 状态。

**验收**：指针移进组 → header 浮出；按住 header 拖 → 整组移动并落盘（成员 + 后代组同向同量、一条撤销记录）；单击 header → 进入选中模态；点成员仍选中成员；Space 层级与蒙版行为零变化。

### P2：改名 + 右键菜单入口
1. header 标题双击进入编辑 → `graph.renameGroup`（与 `GroupContextMenu` 的重命名共用写入口，不新增落盘字段）。
2. 右键 header 直接开 `GroupContextMenu`（不必先选中）。
3. 菜单项去重：header 已有改名入口后，菜单里的「重命名」保留（两条入口并存，不删）。

**验收**：双击改名落盘；右键 header 出菜单且不改变选中态；编辑态下 Space 不切层级（`isTypingTarget` 已覆盖 `INPUT`）。

### P3：门禁 + 回归
1. `verify-node-groups.mts` 增补静态断言（见 §6）。
2. `verify-node-groups-gui.mjs` 增补运行时断言（见 §6）。
3. 全量回归：`verify:node:groups`、`verify:node:groups:gui`、`verify:canvas:grid:gui`、`verify:container:gui`、`verify:critical`、`verify:design`。

### P4（可选，不在本轮）：常驻 header
若浮出式体验不够（用户希望组名常驻可见），再把 frame 语义升级为「成员包围盒 + 顶部 1 行 header 行」：

- 改 `planGroupFrameFromNodeRects` / `tightenGroupFramesToMembers` / `planMinimumGroupFrame`（保留顶部 1 行）、`createGroup`；
- 老档迁移（组表加版本位或加载时补一行）；
- `row = 0` 边界（`normalizeGroupCellRect` 会把负 row 钳到 0 —— 需要决定是拒绝建组、还是把成员整体下移一格、还是回退成浮出式）；
- 改完后 header 即可常驻且**不遮挡任何节点**（那一格属于组框内部）。

**本轮不做**：它会同时动几何、归属判定面与老档迁移，风险与「真容器节点」只差一个量级。

## 6. 门禁清单

### 静态（`scripts/verify-node-groups.mts`）
- `GroupHeader.tsx` 存在且 `import { NodeHeader } from '../shared/nodeHeader'`（禁止再写第二份 header）。
- header 位置 `frame.y - GROUP_HEADER_HEIGHT`、宽度 = 框宽、圆角取 `NODE_GROUP_FRAME_RADIUS_PX`。
- header 显隐三条件（hover / selected / scopeActive）齐备，且隐藏态必须 `pointer-events-none`。
- `pointerTarget.ts` 存在 `via: 'header'` 分支且排在 `isOverControl` 之前；header 内控件有 `data-tm-group-header-control`。
- `useGroupGesture.ts`：header 会话登记 `suppressClickRef`；header 单击 → `select`，point 单击 → `exit`。
- 负向断言（剥注释后）：header 不得带 `shadow-`；不得新增 `groups` 表字段（`NodeGroup` 接口字段集合不变）；不得出现 `parentId` / `extent`（禁止滑向真容器节点）。
- `GroupHeader` 不得调用 `useKnowledgeCardModel` / `useNodeHeaderEmoji`（组没有那些落盘字段）。

### 运行时（`scripts/verify-node-groups-gui.mjs`，端口 9260）
新增约 10 项：

1. 指针不在任何组内 → 无 header（`[data-tm-group-header]` 数量为 0）。
2. 指针移入外层组 → 外层 header 浮出（`opacity: 1` + `pointer-events: auto`），内层不浮出（最内层优先）。
3. header 位于框外上方：`header.bottom <= frame.top` 且 `header.width === frame.width`。
4. header 是直角（`border-radius: 0px`），无 `box-shadow`。
5. 单击 header → 进入选中模态（`selectedGroupId === 'grp-outer'`），且**不**顺带选中下面的成员节点。
6. 按住 header 拖动 → 成员 a / b / e 与子组边框一起移动并落盘；组外 c / d 不动；一条撤销记录（`Ctrl+Z` 一次回到原位）。
7. 拖动途中 Esc → 回到原位、不产生历史。
8. header 浮出时点成员 → 仍选中成员（不误选组）。
9. 双击 header 标题 → 输入框出现，回车后组名落盘。
10. 右键 header → 组管理菜单出现，且不改变选中态。

## 7. 风险与回滚

| 风险 | 缓解 |
|---|---|
| header 浮出时临时压住上方紧邻节点 28px | 只在 hover / 选中 / scoped 时出现；P4 可彻底消除 |
| 指针在成员上移动时 hover 判定抖动 | 单例 `pointermove` + rAF，与 `nodeHoverTracker` 同款；状态只在「最内层组 id 变化」时写 |
| header 挡住连线手柄 | header 在框外上方，连线手柄在节点两侧、落在框内，二者不重叠；且 header 分支在 `isOverControl` **之前**单独判定（header 内的按钮另有 `data-tm-group-header-control` 放行），不会吞掉手柄 |
| 破坏「normal 态零影响」契约 | header 默认 `pointer-events-none`；显隐由 hover 驱动，且静态门禁加负向断言 |
| 回归既有 70 项组 GUI 断言 | P1 完成后先跑 `verify:node:groups:gui`，逐项对照；只允许「新增断言」，既有断言除 §4 列出的两条语义收窄外不改 |

回滚：header 是**纯增量**（新增 2 个文件 + 3 处分支），删掉 `GroupHeader` 渲染与 `via: 'header'` 分支即可完全回到现状，不涉及数据迁移。

## 8. 与「真容器节点」（方案 B）的边界

本设计**刻意停在**方案 A。若未来确实需要「把节点拖进/拖出容器、容器 resize 不影响成员、容器可跨房间引用」这类真容器语义，再单独立项评估方案 B，届时需要一并解决：坐标系两套化、零留白 vs header 高度、框语义二选一（派生 vs 自有尺寸）、选择层级状态机、z 序与 DOM 嵌套、归属真源第三份、`kind=container` 语义污染（组无文档载荷）。**不要在方案 A 的基础上「顺手」往方案 B 漂。**

## 9. 落地记录（2026-12-16）

### 9.1 实际实现与本设计的差异

| 项 | 设计 | 实际落地 | 原因 |
|---|---|---|---|
| 运行时门禁 | 在 `verify-node-groups-gui.mjs` 里加 10 项 | **新开** `scripts/verify-node-groups-header-gui.mjs`（端口 9261，38 项） | 既有 90 项断言有大量「组被移动 / 解散」的前后依赖，插进去会互相污染；独立门禁零风险 |
| 隐藏态 | `pointer-events: none` | `visibility: hidden` + `pointer-events: none` | `NodeHeader` 内部带 `pointer-events-auto` 段，父级 `none` 挡不住 |
| 落点分发顺序 | header 先于 `isOverControl` | **角手柄先于 header**，header 分支内再按几何放行可见的连线手柄 | 见 9.2 |
| hover 命中 | 订阅方给命中面 | 同设计：订阅方用 `resolveGroupAtPoint`（落点下移 28px = 命中面上扩），tracker 只做单例 + rAF | 避免几何真源出现第二份 |

### 9.2 GUI 实测推翻的两处假设（已修）

1. **角手柄会被 header 盖住**：`nw` / `ne` 手柄是 10×10、跨在框角上（`cornerStyle` 里 `±HANDLE_SIZE/2`），其上半格正好落在 header 带内；header 与手柄同为 `zIndex: 2` 且 DOM 顺序在后 ⇒ 「拉边框」被降级成「拖整组」（GUI 实测：拖 nw 后组矩形整体平移 6 格，尺寸不变）。
   修复：① `pointerTarget` 把 `[data-tm-group-resize-handle]` 提到 header 分支**之前**放行；② `GroupFrameVisuals` 手柄 `zIndex: 3`（高于 header 的 2）。
2. **header 会盖住上方邻居的连线手柄**：header 画在框外上方 28px，紧贴上方的节点其底部手柄会落进 header 带 ⇒ 「点手柄连线」会变成「拖整组」。
   修复：header 分支内追加 `isOverHandle(clientX, clientY)` 几何放行（与 scoped 分支同一口径）。

### 9.3 双击改名

设计时担心的风险（「手势层在 window 捕获阶段 `stopPropagation + preventDefault` 会吃掉 `dblclick`」）**实测不成立**：`preventDefault()` 作用在 pointerdown 上不抑制 `click` / `dblclick` 派发，捕获阶段的 click 抑制也只 `stopPropagation`、不阻止 `dblclick` 这一独立事件。`NodeHeader` 标题区的 `onDoubleClick` 正常触发，无需手工双击判定。

### 9.4 门禁现状

- `npm run verify:node:groups` —— 新增 §8「组 header 统一两段式」约 25 条静态断言（含 7 条剥注释的反向断言）。
- `npm run verify:node:groups:gui` —— 既有 90 项**全绿**（header 落地零回归）。
- `npm run verify:node:groups:header:gui` —— 新增 38 项**全绿**。

## 10. 常驻 header + 可配置隐藏（2026-12-16 追加，取代 §9.1 的「零新增落盘字段」）

用户要求：组的 header **缺省常驻**，并且「和其他特殊节点一样可以配置 header 隐藏」。
本节取代 §9.1 中「header 显隐是浮出式的、不新增落盘字段」的结论。

### 10.1 落盘模型

| 项 | 结论 |
|---|---|
| 字段 | `NodeGroup.showHeader?: boolean`，语义与节点 `data.nodeStyle.showNodeTitle` **完全一致**：缺省 / `true` = 常驻，**只有显式 `false` 才隐藏** |
| 归一化 | `normalizeNodeGroups` 只在 `record.showHeader === false` 时写字段；`true` / 脏值 / 缺省一律**不写字段**（不留 `showHeader: true` 噪声，也不给老档凭空加字段） |
| 唯一口径 | `isGroupHeaderPinned(group) = group.showHeader !== false`（纯函数，渲染 / 手势 / undo 比较共用） |
| 落盘链路 | 组表本来就是整体 `Record<string, NodeGroup>` 落盘（`db.ts` 读 `normalizeNodeGroups(raw.groups)`、写 `meta.groups`），**不需要新增列 / 白名单**，改一处归一化即全链路生效 |
| undo | `areGroupsEqual` 增加 `isGroupHeaderPinned(ga) === isGroupHeaderPinned(gb)`，否则「隐藏标题栏」会被判成无变化、根本不进历史 |
| 写回 | `groupOperations.setGroupHeaderVisible(groupId, visible)`：走既有 `commitOwnership` 事务（pause → setGroups → resume → 一条历史 → saveLater），重新常驻时**删字段**而不是写 `true` |

### 10.2 交互

- **缺省常驻**：header 一直在（不依赖 hover），单击选中、按住拖整组、双击改名、右键开菜单。
- **隐藏后**：回到 §3.3 的浮出态 —— 指针进组 / 已选中 / 按住 Space 才出现（几何 hover 仍按最内层组命中）。
- **开关入口**：组右键菜单「隐藏标题栏 / 显示标题栏」（与节点右键菜单同一措辞），`data-tm-group-menu-header` + `data-tm-group-header-pinned`。
- **不借用节点通道**：组的显隐**不**走 `data.nodeStyle`（组不是节点、没有 `data`），避免出现第二份「标题栏显隐」真源。

### 10.3 常驻的已知代价（明确接受）

组框是成员包围盒（零留白），header 画在**框外上方 28px**：常驻后这条带会**永久**盖住紧贴上方的邻居
（含其底部连线手柄）。已做的缓解：

- header 分支按几何放行看得见的连线手柄（`isOverHandle`），「点手柄连线」不会被降级成「拖整组」；
- 角手柄优先于 header（§9.2 铁律 1），拉框不受影响；
- 需要让出这条带的用户可以右键「隐藏标题栏」，退回浮出态。

### 10.4 门禁现状

- `verify:node:groups`：新增 §8b（showHeader 声明 / 归一化 / undo 比较 / 写回动作 / 菜单项 / 接线）+ 真跑断言（归一化四种输入、`commitGraphHistorySnapshot` 只改 showHeader 必须产生历史、显式 `true` 不得产生历史）。
- `verify:node:groups:gui`：既有 **90 项全绿**（常驻 header 零回归）。
- `verify:node:groups:header:gui`：**45 项全绿**（常驻几何 / 成员仍可点 / 选中 / 拖动 / Esc / 改名 / 隐藏→落盘→不可命中→浮出→Space→显示→字段消失→恢复常驻）。

## 11. header 描边与组框同源（2026-12-16 追加）

用户要求：header 的边框与组边框样式一致，header 与组内容之间的分界也与组边框一致 ——
「一眼能看到这是整个组、header 也是组的一部分，但又能看出 header 和组内容之间的边界」。

### 11.1 做法

`GroupHeader` 不再自带任何边框（原先是 `border: 1px solid var(--color-border-light)`，
与组框不同源、看不出归属）。改为**由编排层把组框的同一份判定传进来**：

| 传入项 | 来源（`GroupFrameVisuals`） | 说明 |
|---|---|---|
| `stroke` | 组框描边色（含 scoped / 拖入高亮的 accent） | header 不做状态判断 |
| `lineWidth` | `scopeActive \|\| isDropTarget ? outerWidth + 1 : outerWidth` | 组框外线与 header 外线**共用同一个数**，不各算各的 |
| `frameStyle` | `group.frameStyle` | 决定 header 是否画内线 |

header 内画两条独立描边层（`pointer-events: none`）：

- `data-tm-group-header-frame` —— 上 / 左 / 右三边，`${lineWidth}px solid ${stroke}`，
  **`borderBottom: 'none'`**：底边不画，**组框外线的顶边就是「header | 内容」的分界线**，
  所以分界线与组框必然同色同宽，不会出现第二条不同款的线。
- `data-tm-group-header-frame-inner` —— 仅 `frameStyle === 'double'`，与组框内线同宽
  （`NODE_GROUP_FRAME_INNER_WIDTH`）、同 gap（`NODE_GROUP_FRAME_DOUBLE_GAP`），
  `bottom: -NODE_GROUP_FRAME_DOUBLE_GAP` **向下溢出一个 gap** 与组框内线的顶边相接。

### 11.2 约束（门禁强制）

- header 描边层**不得**自带任何 `--color-*` token（会与组框脱钩）；
- **不得**写死线宽或色值（必须来自 `lineWidth` / `stroke`）；
- 圆角与组框同源（`NODE_GROUP_FRAME_RADIUS_PX`），消费点由 7 处增至 **9 处**（header 外线 / 内线各一处）。

### 11.3 门禁现状（本轮全部重跑）

- `verify:node:groups`：新增 §8a 描边同源静态断言；圆角计数 7 → 9。**全绿**。
- `verify:node:groups:gui`：既有 **90/90**（边框改造零回归）。
- `verify:node:groups:header:gui`：扩到 **56/56**（新增 `headerLines` 探针 + 11 项描边断言：
  外线同色同宽 / 底边 `0px` / header 底边 = 组框顶边 / 左右完全对齐 / 内线同色同宽且与组框内线相接 /
  选中态跟随 accent / solid 下内线消失且外线仍同款 / 切回 double 内线恢复）。
- `verify:design`、`verify:critical`：**全绿**。

---

## 12. 整组移动到房间（2026-12-16 追加）

### 12.1 需求与入口

组右键菜单新增「移动到房间…」，把整组（含后代子组与它们的成员节点）搬到另一个房间。
入口链路：`GroupContextMenu`（`data-tm-group-menu-move-room`）→ `CanvasGroupFrames`（注入回调）
→ `GraphCanvas` props `onGroupMoveToRoom` → `GraphPage` 的 `useGraphPageActions.canvasProps`
→ `useNodeMoveToRoom.openGroupMoveToRoom` → 复用既有 `NodeMoveToRoomDialog`。

### 12.2 两份真源必须同事务迁移

| 真源 | 落盘位置 | 迁移方式 |
| --- | --- | --- |
| 节点归属 | `nodes.group_id` | 节点行只改 `room_id`，`group_id` 原样保留 |
| 组定义 | `rooms.groups_json` | 后端 `moveTopoNodesToRoom` 新增 `options.groupIds`，同事务改两个房间行 |

只搬节点不搬组定义 → 目标房间出现「节点归属指向不存在的组」（成员凭空消失）；
只搬组定义不搬节点 → 源房间留下空组。**两者必须一起走**。

### 12.3 搬运对象与边界

- 搬运对象由**显式归属**递归展开（`collectMoveTargets`，与拖整组同一真源），绝不用矩形几何现算 ——
  否则框里恰好有别的节点会被顺手带走。
- **悬空父指针必须摘掉**：移动子组时父组留在源房间，目标房间不存在它，
  后端会 `delete next.parentGroupId`；撤销时用**冻结快照**（`groupSnapshots`）原样重建，父指针才能恢复。
- **空组**（没有成员节点）也能移动：判定条件是「有节点 **或** 有组」，只迁组定义。
- 目标房间可能尚未物化（轻量节点），写组定义用 `INSERT … ON CONFLICT DO UPDATE`，源房间只 `UPDATE`。
- 撤销 / 重做走既有 `nodeMoveHistoryStore`（条目新增 `groupIds` / `groupSnapshots` / `origin` / `groupName`）。

### 12.4 顺带修掉的既有 bug：源房间连线被整片删除

旧实现的删边语句是：

```sql
DELETE FROM edges WHERE room_id = ? AND (source_id NOT IN (SELECT node_id FROM nodes WHERE room_id = ?) OR 1)
```

条件里的 `OR 1` **恒真** ⇒ 移动一个节点就会把源房间**所有**连线删掉，
`droppedEdges` 也把「与移动无关的边」算成了丢弃（与 `MoveTopoNodesToRoomResult` 的注释矛盾）。
整组移动一次搬多个节点，会把这个 bug 放大成「移动一个组，源房间连线全清空」。

现在按「与被移动集合是否相关」三分：

- 两端都在集合内 → 随节点迁到目标房间（`keptEdges`）；
- 恰好一端在集合内 → 跨边界丢弃（`droppedEdges`）；
- 两端都与集合无关 → **原地保留**（旧实现会误删）。

`edges.id` 是全局主键，所以必须**先删后插**，迁过去的边才不会被 `INSERT OR IGNORE` 吞掉。

### 12.5 门禁现状（本轮全部重跑）

- `verify:db:core`：**18/18**（新增 3 条：无关边必须原地保留 / 组定义随成员迁移 + 悬空父指针摘掉 + 撤销恢复 /
  空组只迁组定义且节点连线不动）。
- `verify:node:groups`：新增「整组移动到房间」静态断言（菜单入口 / 回调透传 / 显式归属展开 /
  快照冻结 / 后端 `groupIds` / 禁止 `OR 1`）。**全绿**。
- `verify:node:groups:gui`：**103/103**（原 90 + 新增 13：菜单项 / 菜单收起 / 对话框按「组」措辞 /
  选中目标房间 / 成员离开源房间 / 源房间无该组 / 目标房间拿到成员且归属保留 / 目标房间拿到组定义 /
  画布上边框与成员消失 / toast 撤销入口 / 撤销后组定义与成员归属恢复 / 目标房间不留残留）。
- `verify:node:groups:header:gui` **56/56**、`verify:critical`、`verify:logging`（5008 checks）、
  `verify:design`、`verify:fixture:contracts`：全绿；`tsc --noEmit` 0 error、eslint 0 error。

### 12.6 嵌套子组随父组一起移动（2026-12-16 追加）

移动父组时，**全部后代子组与它们的成员必须一起走**，层级指针原样保留。

- 搬运对象由 `collectMoveTargets` → `collectGroupLineage`（后代 BFS）展开：
  父组 + 全部后代组（子组 / 孙组…）+ 归属在这些组下的全部节点。
  只搬一层会出现「父组过去了、子组留在原地、成员归属指向不存在的组」。
- 后端按 `options.groupIds` 逐个迁移组定义：
  - 父组也在迁移集合里 → `parentGroupId` **保留**（不能当悬空指针摘掉）；
  - 父组留在源房间 → 悬空指针**摘掉**，撤销时靠冻结快照 `groupSnapshots` 原样恢复。
- 组内连线（两端都在搬运集合内）随节点迁到目标房间；跨边界连线丢弃；与移动无关的边原地保留。
- 移动子组只带它自己的后代，父组留在源房间。

**门禁**：
- `verify:db:core` 新增「嵌套子组随父组一起移动」（三层：父 / 子 / 孙；断言 `movedGroups` 三条、
  层级指针保留、header 显隐与边框样式原样、成员归属保留、内部边 kept=2 / 边界边 dropped=1、撤销后全部恢复）→ **19/19**。
- `verify:node:groups` 新增真跑断言：`collectMoveTargets` 对三层嵌套返回全部后代组与全部后代成员、
  组外节点不带；移动子组只带自己的后代；并锁死 `collectGroupLineage` 与后端逐个写组定义的写法。
- `verify:node:groups:gui` 新增第 9c 步（父组整组移动 → 目标房间拿到父组 + 子组定义且 `parentGroupId` 保留 →
  嵌套成员归属保留 → 撤销后层级与成员全部恢复、目标房间零残留）→ **116/116**。
