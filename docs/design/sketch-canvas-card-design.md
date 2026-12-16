# 画布容器节点新类型 `sketch`（卡片内可绘制区域）设计方案

> 状态：设计稿，未实施。
> 关联：`docs/design/embedded-canvas-card-requirements.md`（需求评估，本文是它的落地设计）。
> 结论先行：**不新建渲染引擎范式，按现有 `excalidraw` 容器的同一套契约加一个变体**；真正需要新做的只有三件事——① 自有 JSON 场景格式（AI 友好）、② 按 `documentId` 定向的重绘触发、③ AI 写通道放行 `sketch` 文档。

---

## 0. 为什么不是"从零做一个 canvas 容器"

读码确认，现有体系已经把这条路走通了：

| 能力 | 现有实现 | 新类型可否复用 |
|---|---|---|
| 节点 → 载荷指针 | `ContainerRef { type, documentId }`（`src/types/graph.ts:32`），`normalizeContainerRef` **不做枚举校验**（`src/domain/graph/containerRef.ts:15-16`「type 保持 string 而不做枚举校验：新增容器类型只加注册项，不改这里」） | ✅ 零改动 |
| 领域侧规格 | `ContainerTypeSpec`（`containerTypes.ts:31`）：`createEmpty` / `normalize` / `serialize` / `getSceneVersion` | ✅ 加一个 spec |
| 渲染侧注册 | `ContainerRendererRegistration`（`containerRenderers.tsx:37`），`Editor` 必须 `React.lazy` | ✅ 加一行 |
| 画布态只读预览 | `ContainerCard.tsx`：三层 DOM 壳 + 双击 `activate()` | ✅ 零改动 |
| 独立编辑页 | `ContainerFullscreenEditorHost.tsx`：`#graph-panel` 内 `absolute inset-0`、z-2800、400ms debounce 落盘、`getSceneVersion` 写盘去重 | ✅ 零改动 |
| 块（block） | `createReactBlockSpec` + `smartDocumentSchema.extend({ blockSpecs })`（`smartDocumentSchema.tsx:12`）；`excalidrawBlockSupport.tsx` 已实现**引用模式** | ✅ 照搬引用模式 |
| AI 写盘 + 广播 | `commitAgentPatch` → `applyDocumentWrites` → `onWritten` → `publishDocumentExternalWrite` + `bumpRevision`（`useWorkspaceApi.ts:54-59`） | ⚠️ 需放行 `sketch` 类型 |

**三个必须新建的缺口**（也是本方案的全部增量）：

1. **`AgentDocumentWriteKind` 只有 `'smart' | 'cardspec' | 'cardspec-create'`**（`agentPatchTypes.ts:145`）—— AI 现在**根本写不了** excalidraw/sketch 容器。
2. **`ContainerCard.tsx:57` 订阅的是全局 `revision`**（`activeContainerStore.ts:24`）—— 任何容器写盘会让**所有**容器节点重读磁盘 + 重新 `normalize` + 重建预览。sketch 节点多起来 + AI 频繁写 = 明显性能问题。
3. **excalidraw 场景 JSON 对 AI 不友好**（`versionNonce` / `seed` / `roughness` 等字段冗长），且 `normalizeExcalidrawDocumentContent` 会丢弃 `files`（v1 禁止图片载荷，`excalidrawDocumentTypes.ts:73`）。sketch 需要一份精简、自有、字段收敛的格式。

---

## 1. 数据模型

### 1.1 三层：节点 → 文档 → 块

```
GraphNode (kind='container', container={type:'sketch', documentId:'doc_<32hex>'})
   └─ 指向一份 sketch 类型文档（SQLite documents 表，content_bytes 存 JSON）
        └─ content.blocks = [ { id:'blk_<32hex>', type:'sketch', props:{...} } ]   ← 块 = 最基础构建单位
```

**为什么文档内容是块数组，而不是裸场景对象**

用户要求「整体仍以块为最基础构建单位，编辑器和 AI 都可以引用该节点块」。把内容做成 `blocks` 数组有三个实际收益，不是形式主义：

1. **与智能文档同构**：`readDocumentBlockIds(content)` 读的就是 `content.blocks`（`documentWrite.ts:66-75`），`workspaceApi.describeDocuments` 的 `blockCount` 读的也是 `raw.blocks.length`（`workspaceApi.ts:342`）。零改动就能被 AI 摘要链路识别，AI 的 `document.read` 能看到块 id。
2. **块有稳定 `id`**：编辑器与 AI 都按 `blockId` 寻址，不按数组下标（AI 插入/删除元素不会打乱引用）。
3. **可扩展**：v1 强制 `MAX_BLOCKS = 1`，但格式已经留出「一份文档多张画布」的路。

### 1.2 块是引用单位，不是数据单位（两层块，别混淆）

| | 位置 | 存什么 | 作用 |
|---|---|---|---|
| **数据块** | sketch 文档 `content.blocks[i]` | `id` / `type:'sketch'` / `props`（完整场景） | 唯一真源 |
| **引用块** | 智能文档正文里的 `sketch` 块（`createReactBlockSpec`） | `props.documentId` + `props.blockId` + `title` 快照 + `displayWidth/Height` | 在编辑器里引用某个数据块 |

**刻意不做"内嵌模式"**。`excalidrawBlockSupport.tsx` 同时支持引用模式（`props.documentId`）与内嵌模式（`props.scene`，旧档兼容），后者是历史包袱。sketch 从第一天**只有引用模式**，块 props 里永远不会出现场景 JSON。

依据（`excalidrawBlockSupport.tsx:90-92` 原文注释）：「刻意不把 cardPath 落进块 props：文档可以被移动到别的节点，docId 才是唯一真源。」

### 1.3 类型登记

```ts
// src/core/topoDocumentTypes.ts
export const TOPO_DOCUMENT_TYPES = ['smart', 'mindmap', 'excalidraw', 'cardspec', 'image', 'html', 'sketch'] as const
// TOPO_PANEL_DOCUMENT_TYPES 刻意不加 sketch：容器载荷不出现在右栏新建菜单与文档树，
// 与 excalidraw / cardspec / image 一致（见该文件 :6-7 的分层注释）。
```

---

## 2. JSON 落盘格式

### 2.1 完整示例

```json
{
  "schema": "topomind.sketch-document",
  "version": 1,
  "title": "接口时序草图",
  "blocks": [
    {
      "id": "blk_3f9a1c2e7b4d4056a1c8e2f9b3d7405a",
      "type": "sketch",
      "props": {
        "width": 960,
        "height": 600,
        "background": "#ffffff",
        "gridSize": 0,
        "elements": [
          {
            "id": "el_a1b2c3d4",
            "type": "rect",
            "rev": 1183726451,
            "x": 120, "y": 80, "w": 240, "h": 96,
            "stroke": "#1f2937", "strokeWidth": 2,
            "fill": "transparent", "opacity": 1
          },
          {
            "id": "el_e5f6a7b8",
            "type": "arrow",
            "rev": 904117332,
            "x": 360, "y": 128, "w": 160, "h": 0,
            "stroke": "#1f2937", "strokeWidth": 2,
            "fill": "transparent", "opacity": 1,
            "points": [[0, 0], [160, 0]]
          },
          {
            "id": "el_c9d0e1f2",
            "type": "text",
            "rev": 552018774,
            "x": 144, "y": 112, "w": 192, "h": 32,
            "stroke": "#111827", "strokeWidth": 0,
            "fill": "transparent", "opacity": 1,
            "text": "网关", "fontSize": 18
          },
          {
            "id": "el_3a4b5c6d",
            "type": "path",
            "rev": 771239005,
            "x": 520, "y": 300, "w": 180, "h": 90,
            "stroke": "#dc2626", "strokeWidth": 3,
            "fill": "transparent", "opacity": 1,
            "points": [[0, 0], [20, 14], [48, 30], [90, 22], [180, 90]]
          }
        ]
      }
    }
  ],
  "metadata": { "createdAt": 1765776000000, "updatedAt": 1765776120000, "editor": "sketch" }
}
```

### 2.2 字段收敛规则（与 excalidraw 的关键差别）

| 约定 | 内容 | 理由 |
|---|---|---|
| **元素类型只有 6 种** | `rect` / `ellipse` / `line` / `arrow` / `text` / `path` | AI 能稳定产出；每种类型字段固定，无自由 JSON |
| **坐标是逻辑坐标** | `width`/`height` 是块的逻辑画布尺寸，元素坐标相对块原点 | 渲染分辨率无关 ⇒ **缩放不需要重绘**（见 §5） |
| **不落盘视口** | 无 `scrollX`/`scrollY`/`zoom`/选中态 | 编辑器平移缩放**根本不调 `onChange`**，比 excalidraw 靠哈希去重更干净 |
| **无图片载荷** | 不含 `files` / base64 / `assets/` 引用 | v1 纯矢量；位图以后按 CardSpec 的 `assets/` 规则单独开 |
| **`rev` 是内容哈希，不是计数器** | 见 §2.3 | 直接决定「AI 改了数据但没通知」时还能不能重绘 |
| **阈值** | `MAX_BLOCKS=1`、`MAX_ELEMENTS=2000`、`MAX_POINTS=4096/元素`、`MAX_TEXT=2000`、`MAX_STRING=512` | 比 excalidraw 的 `MAX_ELEMENTS=20_000` 保守：AI 整篇写入是 token 成本，2000 元素已远超手绘场景 |

### 2.3 `rev`：本方案最关键的一个字段

**问题**：`excalidrawSceneVersion` 哈希的是 `(element.id, element.version)`，而 `version` 是 Excalidraw 编辑器自己维护的**计数器**。AI 整篇写入时，如果产出同样 `id` + 同样 `version` 但**几何不同**的元素，哈希不变 ⇒ 宿主 `handleChange` 直接 return 不写盘、预览命中旧缓存 ⇒ **画面永远不更新**。这正是用户担心的「AI 只改数据不会通知重绘」。

**解法**：`rev` 是**该元素规范化后的内容哈希**（FNV-1a，32 位），不是计数器。

```
rev = fnv1a(canonical(element 去掉 rev 自身))
```

- 编辑器改一个元素 → 只重算**这一个**元素的 `rev`（O(1)），其余不动。
- AI 整篇写入 → `normalize` 给**每个**元素重算 `rev`（O(n)，但 AI 写入是低频事件）。
- **内容变 ⇒ `rev` 必变**，与谁写的、是否通知无关。

### 2.4 纯函数 API（照 `excalidrawDocumentTypes.ts` 的形状）

```ts
// src/features/documents/SketchDocument/sketchDocumentTypes.ts
// 刻意不 import 任何渲染库：门禁脚本 / 主进程侧要能独立编译、独立验证。
export const SKETCH_DOCUMENT_SCHEMA = 'topomind.sketch-document'
export const SKETCH_DOCUMENT_VERSION = 1
export const SKETCH_CONTAINER_TYPE = 'sketch'

export function createEmptySketchDocumentContent(title: string): SketchDocumentContent
export function normalizeSketchDocumentContent(raw: unknown, fallbackTitle: string): SketchDocumentContent
export function serializeSketchDocumentContent(value: SketchDocumentContent): string
export function sketchSceneVersion(value: SketchDocumentContent): number
```

**`normalize` 必须守的三条契约**（全部照抄现有容器的既有意图）：

1. **未知 `version` 抛错且绝不回写**（`excalidrawDocumentTypes.ts:109-111`：「静默降级会把看不懂的数据当空场景覆盖掉」）。
2. **非法元素丢弃、非法值回落，绝不抛错**（脏 `src` / 越界数值 / 重复 `id` 一律剔除，`seen` Set 去重）。
3. **只保留白名单字段**（`excalidrawDocumentTypes.ts:93`：「绝不落完整 AppState」）。

**`sketchSceneVersion` 必须守的两条**：

1. 覆盖**所有**落盘后会改变画面的字段：每个元素的 `(id, rev)` + 块级 `width/height/background/gridSize`。
2. **不含**任何视口瞬态 —— sketch 压根不落盘视口，天然满足。

```ts
export function sketchSceneVersion(value: SketchDocumentContent): number {
  let hash = 0x811c9dc5
  const mix = (part: string) => { for (let i = 0; i < part.length; i += 1) { hash ^= part.charCodeAt(i); hash = Math.imul(hash, 0x01000193) } }
  for (const block of value.blocks) {
    mix(block.id); mix(String(block.props.width)); mix(String(block.props.height))
    mix(block.props.background); mix(String(block.props.gridSize))
    for (const el of block.props.elements) { mix(el.id); mix(String(el.rev)) }
    mix('|')  // 块间分隔符，避免相邻字段拼接相同造成碰撞
  }
  return hash | 0
}
```

---

## 3. 节点结构

### 3.1 画布态 DOM（三层壳，零改动复用 `ContainerCard`）

```
锚点壳  .relative.h-full.w-full.overflow-visible
  ├─ Handle ×2（isConnectable={false} 目标侧；源侧走三开关 handleConnectable）
  ├─ NodeResizer（仅 selected && !canvasReadOnly && !isEditingThis 时挂）
  ├─ 视觉壳  .absolute.inset-0.overflow-hidden.bg-[var(--color-surface)]  borderRadius:0
  │    └─ SketchCanvasPreview  →  <canvas>  只读，pointer-events 由节点壳接管
  └─ 描边层  [data-tm-node-stroke]  pointer-events-none   ← 必须是最后一个子节点
```

**描边层必须最后**（`ContainerCard.tsx:260-264` 原文）：`box-shadow` 的 inset 半边画在「背景之上、内容之下」，预览的不透明底色会整块盖掉它，接缝处竖边偏 1px。**sketch 预览必须遵守同一条**：`<canvas>` 只能放在视觉壳里，绝不能作为锚点壳的直接兄弟。

**`<canvas>` 在节点内的三条硬约束**：

- `pointer-events: none` —— 节点拖拽 / 框选 / 连线全部由外层壳接管，canvas 不参与命中。
- 不设 `width`/`height` 属性由 CSS 决定，backing store 由 `ResizeObserver` 按 `CSS 尺寸 × devicePixelRatio` 分配（**不乘画布 scale**）。
- 卸载时 `canvas.width = canvas.height = 0` 显式释放（Chromium 下 GC 不保证及时回收 backing store）。

### 3.2 节点数据（落进 `_graph.json`，零新字段）

```ts
{
  kind: 'container',
  container: { type: 'sketch', documentId: 'doc_<32hex>' },   // normalizeContainerRef 原样放行
  // 尺寸仍由格子决定：默认 12 列 × 10 行（DEFAULT_CONTAINER_NODE_CELLS），不写死像素
}
```

`graphBuilder.ts:255` 的 `type: roomNode.kind === 'container' ? 'containerCard' : 'knowledgeCard'` 已经把渲染路由做完了 —— **不需要新增 `nodeTypes` 条目**，`GraphCanvas.tsx:45` 保持 `{ knowledgeCard, containerCard }`。

### 3.3 注册清单（新增一个容器类型的全部改动）

| 文件 | 改动 |
|---|---|
| `src/features/documents/SketchDocument/sketchDocumentTypes.ts` | 新增（纯函数 + 类型） |
| `src/features/graph/GraphCanvas/containers/sketchContainerType.ts` | 新增（`registerContainerType`，照 `excalidrawContainerType.ts` 30 行） |
| `src/features/graph/GraphCanvas/containers/sketch/SketchCanvasPreview.tsx` | 新增（画布态只读 `<canvas>`） |
| `src/features/graph/GraphCanvas/containers/sketch/SketchContainerEditor.tsx` | 新增（编辑页，**必须被 lazy**） |
| `src/features/graph/GraphCanvas/containers/registerContainers.tsx` | 加 3 行（import + lazy + `registerContainerRenderer`） |
| `src/features/graph/GraphPage/model/useNodeActions.ts` | `CONTAINER_VARIANTS` 加 `sketch` 一项 |
| `src/core/topoDocumentTypes.ts` | `TOPO_DOCUMENT_TYPES` 加 `'sketch'` |
| `src/features/documents/SmartDocumentEditor/sketchBlockSupport.tsx` | 新增（引用模式块） |
| `src/features/documents/SmartDocumentEditor/smartDocumentSchema.tsx` | `blockSpecs` 加 `sketch: SketchBlock()` |

**不需要改**：节点类型（`nodeTypes`）、图谱映射、选中、保存链路、编组、`normalizeContainerRef`、房间/关系树 —— `containerTypes.ts` 的设计契约（「新增一种容器 = 一个 spec + 一个渲染注册项」）对**外层链路**成立。

**但「任何格式白名单都不用改」是错的**（实施时实测纠正）。新增一个文档类型必须同步 6 处类型白名单，漏一处就是运行时静默失败：

| 文件 | 位置 | 漏掉的后果 |
|---|---|---|
| `src/core/topoDocumentTypes.ts` | `TOPO_DOCUMENT_TYPES` 加 `'sketch'`（`TOPO_PANEL_DOCUMENT_TYPES` 刻意不加） | 类型层面根本表达不了 |
| `src/features/documents/services/documentTypeRegistry.ts` | `TOPO_DOCUMENT_TYPE_DEFINITIONS` 加 `sketch`（`Record<TopoDocumentType, …>` 强制补全，**typecheck 直接报错**，不会漏） | — |
| `electron/db/documents.js` | `SCHEMAS` / `CREATABLE` / `initialContent` 三处 | `createTopoDocument` 抛「未知类型」，节点退化为普通节点 |
| `electron/services/document-id-service.js` | `DOCUMENT_EXTENSIONS` + `rewriteDocumentIdReferences` 正则 | 文档 id 引用重写漏改，复制/移动后引用指向旧 id |

此外 `ContainerTypeSpec` 为 sketch 新增了一个可选字段 `ownsDataRead`（见 §5），`ContainerCard.tsx` 与 `containerRenderers.tsx`（`Editor` 改可选）各有一处配套改动。

---

## 4. 画布态与编辑态交互

### 4.1 状态机

```
              双击节点（ContainerCard.onDoubleClick）
   ┌────────┐ ─────────────────────────────────────────┐
   │ 画布态 │  activate({ nodeId, tabId, cardPath,       │
   │ 只读   │           documentId, containerType,       │
   │ <canvas>│          title })  → activeContainerStore │
   └────────┘                                            ▼
       ▲                                          ┌──────────────┐
       │ deactivate(nodeId)                       │  编辑态      │
       │ ← Esc / 退出按钮 / 切标签 / 切房间       │  全屏覆盖层  │
       │   （requestClose: 先 flush 再 deactivate） │  z-2800      │
       │                                          │  #graph-panel│
       └──────────────────────────────────────────┤  内 inset-0  │
                                                  └──────────────┘
```

**全部由 `ContainerFullscreenEditorHost.tsx` 承载，sketch 零改动**：

- 全局恰好一个会话（`activeContainerStore.ts:1-2`：「全局恰好一个，且只属于打开它的那个标签页」）。
- 覆盖层是 `#graph-panel` 内的 `absolute inset-0`，**不是** `.react-flow__viewport` 的后代 ⇒ 没有 CSS transform 祖先 ⇒ 指针坐标不偏移（这正是 v1.4 把编辑从节点内嵌改成覆盖层的根因）。
- 400ms debounce 落盘；`registerTabSaver(tabId, flush, …)` 保证关窗/切标签不丢笔画。
- `handleChange` 用 `spec.getSceneVersion(next)` 去重：version 没变直接 return，不写盘。

### 4.2 sketch 编辑器的 `onChange` 纪律（比 excalidraw 严格）

| 事件 | 是否调 `onChange` |
|---|---|
| 画笔/图形/文本/颜色/删除/撤销重做 | ✅ 调，`next` 是完整 `SketchDocumentContent` |
| 平移画布、缩放画布、选中、hover、工具切换 | ❌ **绝不调** |

excalidraw 只能靠 `excalidrawSceneVersion` 把视口瞬态过滤掉（`excalidrawDocumentTypes.ts:165-166`：「把视口瞬态纳入哈希会导致每次镜头操作都写盘并重导出预览」）。sketch 因为**视口压根不落盘**，可以直接不调 —— 少一层哈希开销，也不会因为哈希漏字段出现「只改背景色没生效」那类 bug。

### 4.3 编辑页内容（与其他容器不同的地方）

`ContainerFullscreenEditorHost` 已经提供了顶栏（标题 + 保存态 + 退出按钮）、Esc 兜底、读盘、debounce 落盘。`SketchContainerEditor` 只负责**编辑区本身**：

```
┌─────────────────────────────────────────────────────────┐
│ 标题 · 全屏编辑 · 按 Esc 返回画布      保存中… [退出编辑] │ ← 宿主提供，零改动
├──────┬──────────────────────────────────────────────────┤
│ 工具 │                                                  │
│ 选择 │                                                  │
│ 矩形 │              <canvas>  可绘制区域                 │
│ 椭圆 │         backing store = CSS 尺寸 × DPR            │
│ 直线 │                                                  │
│ 箭头 │                                                  │
│ 文本 │                                                  │
│ 画笔 │                                                  │
│ ───  │                                                  │
│ 颜色 │                                                  │
│ 线宽 │                                                  │
│ 撤销 │                                                  │
└──────┴──────────────────────────────────────────────────┘
```

编辑器内部持有 `SketchDocumentContent` 草稿，每次 mutation：改元素 → **重算该元素 `rev`** → 调 `onChange(next)`。宿主 400ms 后落盘，落盘成功后 `bumpRevision()` + `publishDocumentExternalWrite()`。

---

## 5. 依据 JSON 重绘的机制（本方案核心）

### 5.1 唯一原则：**重绘由内容版本驱动，不由通知驱动**

```
数据变 ⇒ rev 变 ⇒ sketchSceneVersion 变 ⇒ 重绘
```

画布态预览的渲染副作用依赖数组**只有** `[version, cssSize, dpr]`：

```ts
useEffect(() => {
  // version 不变 ⇒ 这个 effect 根本不跑 ⇒ 零重绘
  drawAll(canvas, normalized, cssSize, dpr)
}, [version, cssSize, dpr])
```

这一条同时满足用户的两个要求：

- **缩放不重绘**：画布缩放改的是 `.react-flow__viewport` 的 CSS transform，**不改变节点 CSS 尺寸**，`ResizeObserver` 不触发，`version` 不变 ⇒ 零重绘。位图被浏览器合成层拉伸（会发虚），用户已明确接受。
- **数据变更必重绘**：`rev` 是内容哈希，AI 改几何/样式 ⇒ `rev` 必变 ⇒ `version` 必变。**与是否收到通知无关**。

### 5.2 "及时"的三层保障

用户担心「AI 可能只是改数据，不会通知重绘」。按可靠性从高到低：

| 层 | 机制 | 触发时机 | 现状 |
|---|---|---|---|
| **① 推送（主路径）** | AI 写盘 → `applyDocumentWrites` → `documentBridge.onWritten` → `publishDocumentExternalWrite({documentId, cardPath, content})` | AI 提交 Patch 成功后**立即** | ✅ 已有（`useWorkspaceApi.ts:54-59`），sketch 接入即得 |
| **② 定向订阅（防串扰）** | sketch 预览订阅 `useDocumentExternalRevision(containerRef.documentId)` | 别的文档写盘时**不触发** | ⚠️ 需改：现状 `ContainerCard.tsx:57` 订阅的是**全局** `revision` |
| **③ 兜底（防丢通知）** | 节点重挂载 / 窗口重新可见 / 全屏会话退出 ⇒ 重读磁盘 | 任何"重新看一眼"的时刻 | ✅ 已有（`revision` 与 `isEditingThis` 在 deps 里） |

### 5.3 定向订阅：必须改的一处（性能）

**现状问题**（`ContainerCard.tsx:57` + `:171`）：

```ts
const revision = useActiveContainerStore((state) => state.revision)   // 全局
useEffect(() => { … storage.readTopoDocument(…) … }, [docKey, …, revision, isEditingThis])
```

`bumpRevision()` 是全局的 ⇒ **任何一个**容器落盘，房间内**所有**容器节点同时：读盘 IPC + `spec.normalize` + 重建预览。N 个 sketch 节点 + AI 频繁写 = N 倍无效 IO + N 次 canvas 重绘。

**sketch 的做法**：预览组件内部改用按 `documentId` 的 revision，**不动 `activeContainerStore`**（避免影响 excalidraw / cardspec / image 的既有行为）：

```ts
// SketchCanvasPreview 内部
const revision = useDocumentExternalRevision(documentId)   // 按 docId，别的文档写盘不触发
// 读盘 effect 的 deps 用 revision，而不是全局 revision
```

`publishDocumentExternalWrite` 本来就是按 `documentId` 记账的（`documentExternalWriteBus.ts:31` `entries = new Map<string, ExternalWriteEntry>()`），所以这一改是**用既有能力绕开全局扇出**，不是新造机制。

> 已知边界：`publishDocumentSaved`（右栏 autosave）**不递增 revision**（`documentExternalWriteBus.ts:106-113`）。但 sketch 是容器载荷，**不进右栏**（`TOPO_PANEL_DOCUMENT_TYPES` 不含它），所以这条路径对 sketch 不存在。

### 5.4 重绘调度（避免明显性能问题）

照 `svgPreviewQueue.ts` 的成熟模式（并发闸门 + 有界 LRU），新建 `sketchRenderQueue.ts`：

```ts
export const SKETCH_RENDER_MAX_CONCURRENCY = 2   // canvas 重绘是同步阻塞主线程，比 SVG 导出更贵
export const SKETCH_RENDER_CACHE_LIMIT = 128
```

| 手段 | 作用 |
|---|---|
| **并发闸门 2** | 首帧进房间时 N 个节点不会同时把主线程打满 |
| **指令缓存（不是位图）** | key = `${documentId}:${blockId}:${version}` → 缓存 `Path2D[]` + 样式。同一 version 再次渲染（节点 resize / 重新进入视口）直接回放指令，不重新解析 JSON、不重新构造路径 |
| **rAF 合并** | 同一帧内多次 version / size 变化合并成一次 `drawAll` |
| **离屏卸载** | `onlyRenderVisibleElements`（`GraphCanvas.tsx:283`）下视口进出可达 1600+ 次 mount/unmount，卸载时 `canvas.width = canvas.height = 0` |
| **缩放期间不重绘** | 见 §5.1 |
| **WebGL 禁用** | 只用 Canvas 2D。WebGL context 上限约 16，多节点必然耗尽 |

### 5.5 内存测算（必须写进验收标准）

```
backing store = cssW × cssH × 4 bytes × dpr²
```

| 节点 CSS 尺寸 | DPR 1 | DPR 2 |
|---|---|---|
| 360 × 240（默认 12×10 格 @ `DEFAULT_CANVAS_GRID_SIZE` 30×24） | 0.35 MB | 1.4 MB |
| 960 × 640 | 2.4 MB | 9.8 MB |
| 1600 × 1200（`CONTAINER_FIT_MAX_*` 上限） | 7.7 MB | 30.7 MB |

**红线**：单房间同时可见的 sketch 节点 backing store 总量 **< 128 MB**。`PERFORMANCE_METRICS`（现 20 项）需新增 `sketch_active_canvases` / `sketch_redraw_total` 两个维度，否则出问题无从观测。

---

## 6. AI 设计通道与人工编辑入口

### 6.1 AI 通道（写盘零新增代码）

```
AI 产出 AgentPatch
  └─ 新增 op: sketch.update / sketch.create
       └─ dryRunAgentPatch → PatchPreview（用户勾选）
            └─ commitAgentPatch → api.applyDocumentWrites(writes)
                 ├─ 预校验：重读磁盘比对 baseDigest（预览后被改过 → document_revision_mismatch）
                 ├─ 预校验：isDocumentDirty → 有未保存草稿 → document_dirty 拒绝
                 ├─ storage.writeTopoDocument(cardPath, documentId, content)
                 └─ documentBridge.onWritten → publishDocumentExternalWrite + bumpRevision
                                                     └─ sketch 预览按 docId 收到 revision ⇒ 重读 ⇒ version 变 ⇒ 重绘
```

**要改的只有类型白名单**：

```ts
// agentPatchTypes.ts
export const AGENT_PATCH_OPS = [ …, 'sketch.update', 'sketch.create' ] as const
export type AgentDocumentWriteKind = 'smart' | 'cardspec' | 'cardspec-create' | 'sketch' | 'sketch-create'
```

`applyDocumentWrites`（`workspaceApi.ts:362-444`）的预校验 / 零写入 / 广播逻辑对 `kind` 是**泛型**的（只特判 `cardspec-create` 走创建分支），所以放行 `sketch` 后整条链路自动可用。

### 6.2 三个必须点明的 AI 侧约束

1. **AI 写的是整篇，不是增量 diff**。`AgentDocumentWrite.content` 是「完整规范化载荷，不是增量 diff」（`agentPatchTypes.ts:147`）。AI 改一个元素也要产出整篇 JSON ⇒ 这是 token 成本，也是 `MAX_ELEMENTS=2000` 收敛的直接理由。**v1 不做增量 op**（`sketch.patch_element` 留到真出现 token 瓶颈再说）。

2. **AI 不能通过 `document.insert_blocks` 插 sketch 块**。`DOCUMENT_BLOCK_TYPES` 是 7 类固定白名单（`agentPatchTypes.ts:76-78`），不含自定义块。**建议 v1 刻意不扩**：AI 插块会绕过「引用模式必须先创建独立 sketch 文档」的链路，产生指向不存在文档的悬空块。AI 只能 `sketch.create` 建容器节点，人工在编辑器里插引用块。

3. **AI 产出的 JSON 必须过 `normalizeSketchDocumentContent`** —— 与 CardSpec 的 `normalizeCardSpecContent` 同款「生成→校验→落盘」唯一闸。非法元素静默丢弃、未知 `version` 抛错不写。

### 6.3 人工编辑入口

| 入口 | 路径 | 改动 |
|---|---|---|
| 画布右键新建 | `CONTAINER_VARIANTS` 加 `sketch`（`useNodeActions.ts:39`）→ `createContainerChild` 既有链路（建普通节点 → 建载荷文档 → 只改这一个节点的 `kind`/`container` → flush + 刷新） | 加一个变体 |
| 画布双击全屏编辑 | `ContainerCard.onDoubleClick` → `activate()` | 零改动 |
| 智能文档插入 sketch 块 | `SketchBlock`（`createReactBlockSpec`，`content:'none'`）→ 创建独立 sketch 文档 + 块只存 `documentId`/`blockId` | 照 `excalidrawBlockSupport.tsx` 引用模式 |
| 右栏 | **不提供**。sketch 是容器载荷，不进 `TOPO_PANEL_DOCUMENT_TYPES` | — |

### 6.4 既有隐患（顺手必须修，否则 `sketch-create` 走不通）

`useWorkspaceApi.ts:47`：

```ts
createTopoDocument: (cardPath, input) =>
  storage.createTopoDocument(cardPath, { type: input.type as 'cardspec', title: input.title }),
```

`as 'cardspec'` 是**类型谎报**：运行时 `input.type` 原样透传所以能建别的类型，但 TS 层面锁死成 `cardspec`。加 `sketch-create` 时必须把它改成 `TopoDocumentType`，否则新 kind 在类型上不可达。

---

## 7. 实施顺序与验收

### 7.1 分期

| 期 | 内容 | 可独立验证 |
|---|---|---|
| **P0** | `sketchDocumentTypes.ts` 纯函数 + 门禁（normalize 契约 / `rev` 内容寻址 / `sketchSceneVersion` 不含视口） | 纯函数单测，零 UI |
| **P1** | 领域 spec + 渲染注册 + `SketchCanvasPreview`（只读 `<canvas>`，定向 revision） | 画布上能新建、能看、resize 跟随、缩放不重绘 |
| **P2** | `SketchContainerEditor`（全屏编辑页 + 工具栏 + `onChange` 纪律） | 双击能画、Esc 退出、400ms 落盘、退出后预览更新 |
| **P3** | `SketchBlock`（智能文档引用块，只做引用模式） | 编辑器里能插、能预览、双击进编辑、外部写同步 |
| **P4** | AI 通道（`sketch.update` / `sketch.create` + `AgentDocumentWriteKind` + 修 `as 'cardspec'`） | AI 改数据 ⇒ 画布自动重绘；脏草稿时拒绝 |
| **P5** | `sketchRenderQueue` 调度 + 内存红线 + `PERFORMANCE_METRICS` 两项 | 30 节点房间首帧不卡；backing store 总量 < 128MB |

### 7.2 门禁（照 `verify-critical-regressions.mts` 既有风格）

1. `sketchDocumentTypes.ts` 不得 import React / 渲染库 / storage（纯函数可被 esbuild 打包真跑）。
2. `registerContainers.tsx` 里 `SketchContainerEditor` 必须是 `lazy`（主 chunk 不含编辑器实现）。
3. `SketchCanvasPreview` 不得订阅全局 `activeContainerStore.revision`（必须 `useDocumentExternalRevision`）。
4. `SketchContainerEditor` 不得对平移/缩放/选中调 `onChange`（可用反向测试验证：只平移后 version 不变、不写盘）。
5. `sketchDocumentTypes.ts` 与 `topoDocumentTypes.ts` 的 `SKETCH_CONTAINER_TYPE` 必须一致；`TOPO_PANEL_DOCUMENT_TYPES` **不得**含 `sketch`。
6. `agentPatchTypes.ts` 的 `AgentDocumentWriteKind` 必须含 `sketch`；`useWorkspaceApi.ts` 不得残留 `as 'cardspec'`。
7. 元素类型白名单 6 种，出现在 `normalize` / 渲染器 / AI schema 三处必须同步（漏一处 = AI 产出的元素被静默丢弃且不报错）。

### 7.3 明确不做（v1）

- 不做内嵌模式（块 props 永远不存场景 JSON）
- 不做位图/图片元素（`files` / `assets/`）
- 不做增量 AI op（`sketch.patch_element`）
- 不做 WebGL
- 不做多块文档（`MAX_BLOCKS = 1`，格式留路）
- 不做视口落盘
- 不做缩放时按 `DPR × scale` 重分配 backing store（用户已明确不要求）
- 不改 `activeContainerStore` 的全局 `revision`（只让 sketch 绕开它）

---

## 8. 与既有契约的兼容性核对

| 既有契约 | 本方案是否触碰 |
|---|---|
| 附件字节恒在 COS；`documents.content_bytes` 存文档字节 | ✅ 遵守：sketch JSON 走 `writeTopoDocument`，无二进制 |
| 裸 `graphStore.updateNode` 不落盘，必须走 `nodeCrudOperations` | ✅ 遵守：节点创建仍走 `createContainerChild` 既有链路 |
| 容器节点只读预览，双击进全屏；全局恰好一个会话 | ✅ 零改动复用 |
| 未知 `version` 抛错不回写 | ✅ 遵守（§2.4） |
| `#graph-panel` 恒 `absolute inset-0 isolate`，面板纯浮层 | ✅ 遵守：全屏覆盖层在其内部，z-2800 不外溢 |
| 描边层必须是最后一个子节点 | ✅ 遵守（§3.1） |
| 容器载荷不进右栏新建菜单 | ✅ 遵守（§1.3） |
| `PERFORMANCE_METRICS` 由 `gen:events` + `gen:coverage` 重生成 | ⚠️ P5 新增两项时必须重跑生成器 |
| `patchBlockSpecs` 必须在 `main.tsx` 顶层 | ✅ 不涉及（sketch 是自定义块，走 `schema.extend`） |
