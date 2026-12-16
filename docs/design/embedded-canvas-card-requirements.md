# 卡片节点内嵌 canvas —— 需求说明（待补全）

> 状态：**需求未定稿**。本文不是实现方案，是给 agent 的**前置约束 + 待答问题 + 风险红线**。
> 结论先行：当前需求**不清晰**，优先级 **P3（暂缓）**；在「内容来源」与「是否只读」两件事定下来之前不应开工。

---

## 1. 需求评估

### 1.1 清晰性：不清晰，存在三处歧义

| 歧义 | 可能含义 | 实现路径差异 |
|---|---|---|
| **"canvas" 指什么** | ① HTML `<canvas>` 位图绘图面<br>② "画布/白板"类应用内嵌（Excalidraw 那类）<br>③ 用 canvas **重绘卡片本身**（分层渲染） | ①是新增富组件；②已有容器体系可复用；③是渲染架构改造。风险与成本差一个数量级 |
| **"卡片节点" 指哪个** | `nodeTypes` 目前只有两个：`knowledgeCard`（普通节点：标题 + 正文只读预览）与 `containerCard`（容器节点：只读预览 + 双击全屏编辑）<br>（`GraphCanvas.tsx:45`） | 挂普通节点会改动 39+ GUI 门禁依赖的节点 DOM 结构；挂容器节点可复用现成管线 |
| **"内嵌"是只读还是可交互** | 只读预览 / 节点内可交互 / 双击进全屏编辑 | 决定是否要动事件仲裁、指针坐标逆变换、全局单例会话 |

**事实基础**：全仓 `src/` 下 `<canvas>` / `getContext(` / `OffscreenCanvas` **零命中**——没有任何先例可参照；`devicePixelRatio` 也**零处理**。

### 1.2 合理性：取决于定位

- **若指 ①/②（卡片里放一块可绘制区域）→ 合理**，但**必须走容器体系**，不要新造节点类型。
  容器层已有：`ContainerTypeSpec`（领域，零 React/IO）+ `ContainerRendererRegistration`（渲染，Editor 强制 `React.lazy`）、只读预览 + 全屏编辑、400ms debounce 落盘 + `bumpRevision` 重读、`svgPreviewQueue`（并发 3 + LRU 128）。新增一种容器 = 一个 spec + 一行注册。
- **若指 ③（用 canvas 重绘卡片内容）→ 不合理，已论证为负优化**：
  - 镜头缩放走 `applyLegalViewport` 贴回 `xyflowStore.transform[2]`，是**合成层 CSS transform**；DOM 缩放由浏览器光栅化，canvas 是位图，被 scale 会**重采样发虚**，要清晰必须按 `DPR × scale` 重分配 backing store 并重绘；
  - xyflow 依赖每节点 DOM 元素（Handle 测端点、NodeResizer、命中区），节点 DOM 只能从约 13 个降到约 4 个；
  - 标题居中/折行是**纯 flex 零 JS 测量**的既有契约，canvas 化要自写 CJK 断行、字体度量、emoji、DPR。

### 1.3 优先级：P3（暂缓）

理由：需求三处歧义未消解 + 零实现先例 + 六类前置条件全缺 + 上一轮刚把"富节点 canvas 化"判为负优化。

**若要提前，只做最小切片**：内容来源单一 + **节点内只读静态预览**（不交互、不动画、不重绘），走容器体系注册。这样风险面最小、可验证。

---

## 2. 缺失的关键信息与前置条件

### 2.1 卡片尺寸与布局

- canvas 占满卡片内区域，还是与标题/正文预览共存？它是"卡片内容的一部分"还是"卡片本身"？
- 现有尺寸契约：**尺寸 = 格数 × 房间格子，无 min/max/auto**；`widthMode/heightMode === 'manual'` 判手动 resize；容器可用 `getPreferredNodeSize(content, limits, intrinsic)` 做内容自适应（图片容器在用）。
- **待答**：canvas 是否需要按内容自适应（固定宽高比？跟随内容？）；格子极小（如 1×1 格）时如何降级（占位图标？）；canvas 内部坐标系与节点格子的换算规则。

### 2.2 canvas 内容来源（**最关键，必须先定**）

| 候选 | 说明 | 已有支撑 |
|---|---|---|
| A 用户手绘 | 节点内可画 | 需新增编辑链路 + 指针逆变换 |
| B 渲染既有文档 | 图表/流程图/公式 | Excalidraw 容器已有 SVG 预览管线，可复用 |
| C 运行时计算 | 可视化/模拟/小游戏 | **无支撑**：插件 `PluginContext` 只有 workspace/views/commands/ui/learning/logs/performance，`API_PERMISSION_MAP` 无画布/网络/存储权限；插件静态编译进 bundle，隔离靠构建期别名黑名单 |
| D 第三方/AI 生成 | 运行时动态产出 | CardSpec 已有 `metadata.generatedBy: 'ai'` + `normalizeCardSpecContent` 单闸 |
| E 远程 URL | 拉取外部内容 | CSP `connect-src 'self'`、`frame-src 'self' local-file:`，无外部来源 |

- **待答**：选哪一种（或哪几种）？若含 C/D，绘制代码是否可信 → 是否需要沙箱（iframe / Worker）。参考：`html` 组件当前**明确占位永不渲染**（`cardSpecTypes.ts` 注释："沙箱渲染推迟到阶段 8 评估"）。
- **强约束**：卡片组件树**不得引入 `dangerouslySetInnerHTML`**（已由 `verify-critical-regressions.mts` 媒体扩展点门禁锁住）。

### 2.3 交互方式

- 现有约定：卡片/容器交互区挂 `nodrag nowheel`；容器节点是**只读预览**，编辑必须双击进全屏（`activeContainerStore` **全局恰好一个**全屏会话，`ContainerFullscreenEditorHost` 唯一挂载点）。
- 事件现状：`GraphCanvas` 已设 `deleteKeyCode={null}`、`panOnDrag={false}`、`zoomOnScroll={false}`、`panActivationKeyCode={null}`；`onWheelCapture` 在捕获阶段但**只对 `target.closest('.react-flow__pane')` 生效**，节点内部 target 直接放行；`useShortcut` 取**最近**祖先的 `data-shortcut-scope`。
- **待答**：节点内是否可交互？若可交互，与拖拽节点 / 框选 / 连线 / 快捷键如何仲裁？指针坐标必须做 **transform 逆变换**（Excalidraw 当初正是因为 transform 下指针坐标问题才改为全屏编辑）。

### 2.4 缩放 / 拖拽

- **硬约束**：canvas 是位图，CSS transform 缩放下会重采样发虚。要清晰必须按 `DPR × scale` 重分配 backing store 并重绘；全仓目前**无任何 DPR 处理**。
- **待答**：
  - 缩放过程中是否重绘？（建议：**不重绘**，缩放中接受发虚，停手后补一帧清晰——否则每帧重绘 N 个 canvas）
  - 拖拽节点时是否继续渲染/跑动画？
  - 缩放锚点与 `CANVAS_RULER_EPSILONS`、格线重合契约是否受影响（canvas 不透明底色不得盖住居中描边的 inset 半边）。

### 2.5 数据保存与同步

- 落盘真源：SQLite 单源，容器走 `readTopoDocument` / `writeTopoDocument`；全屏宿主 400ms debounce + `bumpRevision` 触发节点重读。
- **待答**：
  - 存**位图**（PNG）还是**场景/绘制指令 JSON**？**强烈建议存场景**（对齐 Excalidraw：`serialize` + `getSceneVersion` 供预览缓存失效），位图无法二次编辑、无法增量同步、体积不可控。
  - 体积闸门：`documents.content_bytes` 是 BLOB 且**当前无大小上限**（`electron/db/schema.js:100`）；若确需存位图必须先设上限。
  - 是否需要撤销/重做？多标签同步？AI 写工具（`PatchPreview` → `commitAgentPatch`）是否要能改 canvas 内容？
  - 版本演进：`normalize` 契约——未知 version 抛错且**绝不回写**；未知类型保留原始数据并标 `degraded`。

### 2.6 兼容性

- **门禁**：`cardspec:gui`(27/27)、`linked:gui`(230/230)、`node:body:gui`(50/50)、`canvas:grid:gui`(39/39) 等已全绿；39+ 脚本依赖节点 DOM 选择器（`data-tm-card-anchor` / `data-tm-node-title` / `react-flow__node`）。新节点形态必须不破坏这些。
- **CSP**：canvas 自身不受限；但绘制内容若加载外部图片受 `img-src` 约束；Worker 受 `worker-src 'self' blob:`；WebGL 着色器编译不受 CSP 限制但需 `'wasm-unsafe-eval'`（已在 `script-src`）。
- **旧档**：`normalize` 必须容忍缺字段；不得抹除未知数据。

---

## 3. 节点卡片样式方案

### 3.1 层级（自下而上，**顺序是硬契约**）

```
① 锚点壳   overflow-visible   Handle ×2（不可见但 xyflow 靠它测端点）
                              NodeResizer（选中后才出现）
                              命中区
② 视觉壳   overflow-hidden    borderRadius: 0
                              ├ 背景（--color-surface）
                              ├ canvas 区域（预览态 pointer-events: none）
                              └ 状态层（空态 / 加载 / 降级 / 交互中）
③ 描边层   pointer-events-none  data-tm-node-stroke
                              buildCenteredNodeStroke(1)，borderRadius: 0
                              【必须是最后一个子节点】
```

**为什么描边层必须最后**：居中描边是 `box-shadow` 内外各半合成，中心线贴格线；inset 那半边画在"背景之上、内容之下"，canvas 的不透明底色会整块盖掉它，只剩外扩 0.5px，接缝处又被邻居盖掉，同一条格线上的竖边会偏 1px。容器预览已踩过这个坑。

**canvas 区域自身的约束**：
- 预览态必须 `pointer-events: none`（否则吞掉节点选中/拖拽）；
- 交互态才放开，并挂 `nodrag nowheel` + `data-shortcut-scope`；
- 不得自带圆角（`borderRadius` 恒 0，与格线重合契约一致）；
- 尺寸由节点格子决定，canvas **不参与** NodeResizer，也不引入新的持久化尺寸字段。

### 3.2 状态展示（建议 5 态）

| 状态 | 表现 | 要点 |
|---|---|---|
| 空态 | 占位文案，不创建 canvas 元素 | 避免空转与无谓 backing store |
| 加载中 | 骨架/占位 | **不创建 canvas**，等数据到位 |
| 就绪（静态预览） | 最后一帧位图 | 节点内默认态；只读 |
| 降级 | 占位 + 原因（版本不支持 / 渲染失败 / 资源缺失） | **原始数据必须保留**，对齐 CardSpec `degraded` 语义（`unknown-type` / `invalid-src`） |
| 交互中（若允许） | active surface 标记（如 `data-tm-container-active="true"`） | 与 `activeContainerStore` 单例会话配套 |

### 3.3 交互反馈

- **hover 不产生任何反馈**（既有契约：只有点击选中后才出现四角 resize 控件）。
- **选中**：描边色切 `--color-accent`，**只改色不动中心线**。
- **双击**：进全屏编辑（复用 `activeContainerStore` 单例 + `ContainerFullscreenEditorHost`）。
- **滚轮**：canvas 区域挂 `nowheel`；注意 `GraphCanvas` 的 `onWheelCapture` 只对 `.react-flow__pane` 生效，节点内 target 是**直接放行**，canvas 若要自己消费滚轮必须显式 `stopPropagation`。
- **只读闸门**：`useActiveCanvasReadOnly()` 只管**画布结构写操作**（拖节点/连线/resize），**不得**用作 canvas 内容编辑的前置条件（容器体系已定案解耦，否则大房间永远不可编辑）。

---

## 4. 性能风险与约束

### 4.1 多节点同时渲染

- `onlyRenderVisibleElements` 已开（`GraphCanvas.tsx:283`），但视口内仍可能有几十个节点。
- **backing store 内存 = 宽 × 高 × 4 字节 × DPR²**。例：800×600 的节点在 DPR 2 下 = 3200×2400×4 ≈ **30 MB/个**；10 个可见节点就是 **300 MB**。
- **红线**：必须设**单节点像素预算上限**（超出则降级为低分辨率位图 + CSS 放大，或直接静态占位）。

### 4.2 频繁重绘

- canvas 2D 重绘在**主线程**；节点内多实例每帧 rAF 重绘会直接掉帧。
- **红线**：节点内 canvas **默认静态**——渲染一次 + 脏标记触发重绘；**动画只允许在全屏单例会话里跑**。
- 缩放期间**不重绘**（见 2.4）。

### 4.3 资源占用

- **WebGL context 数量有硬上限**（Chromium 约 16 个），超出会被静默丢弃 → 必须有降级路径（2D / 静态图）。
- Worker 数量同理；`worker-src` 当前是 `'self' blob:`。
- 外部资源（图片/字体）受 CSP `img-src` / `font-src` 约束。

### 4.4 内存回收

- canvas 元素被移除后 backing store **不一定立即释放**，需显式置 `width = height = 0`。
- **视口边界进出可达 1600+ 次 mount/unmount**（缩放时实测），不主动释放会累积。
- 产物缓存必须有闸门：`svgPreviewQueue` 是正面先例（并发 3 + LRU 128）；`useCardAssetUrl` 的模块级 Map **无上限**是反面先例（当时因"签名 URL 尚未产生"未改）。

### 4.5 观测

`PERFORMANCE_METRICS` 现有 20 项，**无任何 canvas 维度**（重绘耗时 / 活跃实例数 / backing store 字节）。接了 canvas 之后性能回归无法归因。

### 4.6 开工前必须先答的 6 条

1. 单节点 canvas 的**像素预算上限**是多少？超限如何降级？
2. 视口内**同时活跃 canvas 上限**？超限如何处理（不创建 / 静态图 / 排队）？
3. 缩放期间**是否重绘**？（建议否）
4. 节点内**是否允许动画**？（建议否，只在全屏会话）
5. 缓存与回收策略（LRU 上限、显式释放、卸载时机）？
6. 降级路径（WebGL 不可用 / context 丢失 / 渲染抛错）？

---

## 5. 建议的推进顺序

1. **先定两件事**：canvas 内容来源（§2.2）+ 节点内是否只读（§2.3）。
2. **若"只读 + 内容来自既有文档"** → 走容器体系，复用现有 SVG 预览管线，**不引入 `<canvas>`**（成本最低、风险最小）。
3. **只有"必须位图 / WebGL / 高频重绘"时才真需要 `<canvas>`**，此时按 §4.6 的 6 条先定红线，再做最小切片（单一内容来源 + 静态只读预览）。
4. 补 `PERFORMANCE_METRICS` 维度后再放量。

**明确不做**：为 canvas 新造节点类型；把 canvas 用于重绘卡片既有内容（负优化）；在节点内跑动画；为第三方 canvas 内容放开 CSP 或插件画布权限（另一议题）。
