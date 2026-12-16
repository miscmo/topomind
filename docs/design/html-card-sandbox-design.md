# HTML 卡片沙箱设计（模型自由编写 + 契约通信）

> 状态：方案已确认；**P1（载体与沙箱渲染）、P2（AI 通道）、P3（体验与优化）均已实施**。
> 目标优先级：**卡片自由度第一**，其次才是安全、性能、可维护性。
> 相关文档：`sketch-canvas-card-design.md`（画板容器）、`native-ai-agent-design.md`（AI 工具契约）。

---

## 1. 背景与目标

### 1.1 要解决的问题

希望大模型能够**直接画出整个节点卡片**，并且卡片要能：

1. 引用实时值（子房间节点数量、是否有文档等）；
2. 含可点击图标 / 按钮（打开文档、新建文档等）;
3. 视觉上自由（颜色、排版、图形、动效），明暗主题都要适配;
4. 样式与脚本绝不逃出卡片边界。

### 1.2 为什么不是 canvas / SVG / 声明式组件树

| 方案 | 否掉的原因 |
|---|---|
| canvas（sketch 容器） | 立即模式：画完只剩位图，无保留对象 → 点击、绑定、无障碍、文本搜索全丢；缩放发虚 |
| SVG | 模型必须自己算绝对坐标（AI 生成图形失败率最高的一环）；文本不换行；交互与无障碍要手搓 |
| CardSpec 组件树 | 自由度受限：组件类型、props、binding、action 全部白名单，视觉与交互上限低 |
| 原始 HTML 直出 | 注入面全开、样式污染全局、主题失控、无法门禁 |

### 1.3 结论

**卡片 = 跑在沙箱 iframe 里的函数**。宿主与卡片之间只通过一份固定契约通信；契约固定，卡片内部实现完全自由。

---

## 2. 决策摘要（已确认）

| # | 决策 |
|---|---|
| 1 | 载体走 **iframe + `allow-scripts`**，**不给** `allow-same-origin` / `allow-top-navigation` / `allow-popups` / `allow-forms` |
| 2 | 卡片内容由模型整篇编写（HTML + CSS + JS 一体），**不做人工可视化编辑**；源码面板**只读**（看 + 回滚，不给改，2026-12-15 用户决策，见 §13） |
| 3 | 主题作为**入参**推送（`postMessage`），不重写 `srcdoc`；同时注入 `--tm-*` 设计 token 与 `data-theme` 属性 |
| 4 | 允许模型写死颜色，但提示词要求同时适配明暗；写死时必须提供 `[data-theme="dark"]` 覆盖 |
| 5 | 样式不逃逸：iframe 天然隔离 + 外层 `contain: layout paint style` + `overflow: hidden` + 尺寸由宿主给 |
| 6 | 事件穿透用**交互态蒙版**：**未选中 = 蒙版盖住**（画布手势正常），**选中 = 蒙版撤掉**（卡片完全可交互）；不需要编辑态 |
| 7 | 卡片影响软件的唯一通道是**出参 `action` 白名单**，参数走 schema 校验，写操作由宿主二次确认 |
| 8 | 静态门禁无法覆盖脚本 → 改为**运行时审计 + 熔断**；静态可查项（沙箱属性、CSP、白名单）仍然门禁锁死 |
| 9 | 卡片必须同时产出**纯文本摘要**，用于搜索 / 导出 / 无障碍 |
| 10 | 节点数量与 iframe 性能靠**挂载预算（上限 24）+ 远景 LOD（缩放 < 0.35 只给摘要）**兜底（P3 已实施） |

---

## 3. 术语与边界

- **宿主**：TopoMind 渲染进程（画布节点壳、契约 runtime、action 分发）。
- **卡片 iframe**：`sandbox="allow-scripts"`、opaque origin 的 `srcdoc` iframe，模型代码在其中运行。
- **契约（Card Contract）**：入参 `CardInput` / 出参 `CardOutput` / runtime API `window.tm`。
- **交互态**：节点「未选中 / 选中」两态，决定蒙版开合。

### 3.1 与既有安全决策的关系（重要）

项目里已有两条**不能破坏**的安全决策：

1. **模板化改造 P3**：AI 只能引用已有模板（`node.template` 只写 `templateId`），**不能携带任何样式载荷**。
2. **CardSpec 通道**：`normalizeAgentPatch.readCardSpec` 硬拒 `html` 组件、远程 URL、`data:`、`javascript:`、任意十六进制色值；门禁 `verify-ai-agent-contracts.mts` 的「CardSpec 拒绝 html 组件」断言锁死。

本设计的做法：**不放开、不修改**上述两条，而是**新开一条独立通道**（新载体 + 新 AI 工具 `card.html`）。html 卡片是「显式授权的例外」：它自由，是因为它被 iframe 沙箱关住，而不是因为放宽了校验。

---

## 4. 架构总览

```
画布节点壳（宿主）
├─ 交互态蒙版（未选中盖住 / 选中撤掉 / 只读恒盖）
├─ HtmlCardPreview
│   ├─ srcdoc 组装（token + runtime + 模型 CSS/HTML/JS）
│   ├─ postMessage 收发（入参推送 / 出参校验）
│   ├─ 心跳与熔断
│   └─ 尺寸与 resize 审批
└─ action 分发器（白名单 + schema + 频率限制 + 审计日志）
        ▲                        │
        │ 出参 CardOutput        │ 入参 CardInput
        │                        ▼
卡片 iframe（opaque origin，allow-scripts）
├─ 宿主注入：<style id="tm-tokens">（设计 token + 明暗覆盖）
├─ 宿主注入：<script id="tm-runtime">  → window.tm
├─ 模型：整段 HTML（<style> / 标记 / <script> 顺序任意）原样放在 body 里、runtime 之后
└─ CSP：default-src 'none'; connect-src 'none'
```

---

## 5. 载体：新增 `htmlcard` 容器与文档类型

### 5.1 为什么不用 CardSpec 的 `html` 组件

`CardSpec` 的 `html` 组件目前是「可保存但永不渲染」的占位（`CardComponentView` 渲染成「HTML 组件（默认关闭）」），且 AI 通道明令禁止。复用它会：

- 污染 CardSpec 既有安全语义（AI 禁 html / 禁样式载荷）;
- 组件 props 白名单（`normalizeProps` 只保留声明字段）要扩成 html/css/js 三段，语义别扭;
- 未来卡片专属能力（resize 协议、摘要、审计）会不断渗进 CardSpec。

因此新增独立载体。**若要快速落地**，可先复用 CardSpec `html` 组件（把整段 HTML/CSS/JS 塞进 `props.html`），但需接受上述代价 —— 建议一步到位走新载体。

### 5.2 落盘格式

```json
{
  "schema": "topomind.htmlcard-document",
  "version": 1,
  "title": "项目空间",
  "html": "<style>…</style><div class=\"card\">…</div><script>…</script>",
  "summary": "项目空间：12 个子节点，含 3 篇文档",
  "metadata": {
    "createdAt": 1700000000000,
    "updatedAt": 1700000000000,
    "generatedBy": "ai",
    "history": [
      { "at": 1700000000000, "html": "…", "summary": "…" }
    ]
  }
}
```

- `html`：整篇源码（模型产出），上限 **64 000** 字符（远大于 CardSpec 的 20 000，因为要装 CSS + JS）。
- `summary`：纯文本，≤ 500 字，**必填**（搜索 / 导出 / 无障碍 / 降级占位都用它）。
- `metadata.history`：最近 **5** 份快照（`html` + `summary` + 时间），供回滚与对比。**不参与内容版本哈希**。

### 5.3 需要改动的注册点（均为加法）

| 位置 | 改动 |
|---|---|
| `electron/db/documents.js` | `SCHEMAS.htmlcard`；`CREATABLE` 加 `'htmlcard'`；`initialContent` 加 `case 'htmlcard'`（空 html + 空 summary） |
| `src/core/topoDocumentTypes.ts` | `TOPO_DOCUMENT_TYPES` 加 `'htmlcard'` |
| `src/features/documents/services/documentTypeRegistry.ts` | 新增定义：`surface: 'container-only'`、`createLogName: 'container.create'` |
| `src/features/graph/GraphCanvas/containers/htmlCardContainerType.ts` | 新增 spec：`normalize` / `serialize` / `getSceneVersion`（哈希 `html` + `summary`） |
| `src/features/graph/GraphCanvas/containers/registerContainers.tsx` | 注册 `Preview: HtmlCardPreview`；`Editor` 可选（源码编辑面板） |
| `src/features/graph/GraphPage/model/useNodeActions.ts` | `CONTAINER_VARIANTS` 加一项 |
| `src/application/workspace/workspaceApi.ts` | 创建类型映射加一项 |

---

## 6. 契约（Card Contract）

### 6.1 入参 `CardInput`（宿主 → 卡片）

```ts
interface CardInput {
  theme: 'light' | 'dark'
  size: { width: number; height: number }   // CSS 像素，宿主给定
  locale: string                             // 如 'zh-CN'
  host: { version: 1 }                       // 契约版本，卡片可据此降级
  node: {
    id: string
    title: string
    path: string
    childCount: number      // 子房间 / 子节点数量
    docCount: number        // 关联文档数
    hasDoc: boolean
    updatedAt: number       // epoch ms
    tags: string[]
  }
  room: {
    path: string
    nodeCount: number
    docCount: number
  }
}
```

- 初始化时推一次全量，之后**增量推送**（`postMessage`，不重挂 iframe）。
- 数据来源必须是**按 nodeId 定向订阅**的快照，不得订阅全局 revision（避免一次无关写盘唤醒所有卡片）。

### 6.2 出参 `CardOutput`（卡片 → 宿主）

```ts
type CardOutput =
  | { type: 'boot' }                                   // runtime 启动完成
  | { type: 'ready' }                                  // 卡片自述渲染完成
  | { type: 'pong', at: number }                       // 心跳应答
  | { type: 'action', action: ActionId, args: unknown }
  | { type: 'resize', height: number }                 // 请求，宿主审批
  | { type: 'escape' }                                 // 请求宿主收起交互态
  | { type: 'error', message: string }
  | { type: 'log', level: 'info' | 'warn', message: string }
```

> **实施补记（P1）**：新增 `escape`。交互态下键盘焦点在**跨源 iframe** 里，宿主 window
> 收不到 `keydown`，因此「按 Esc 收起」必须由 runtime 转发，否则验收清单里这一条
> 在卡片内聚焦时永远不成立。

宿主**必须**校验：`event.source === iframe.contentWindow`、消息带 `__tm` 标记、`type` 在白名单内、`action` 在白名单内、`args` 过 schema。iframe 是 opaque origin，`event.origin` 恒为 `"null"`，**不能**用它做来源判断。

> **实施补记（P1）**：action 还额外要求**交互态**（节点已选中且画布非只读）。
> 未选中时卡片仍可能在跑自己的定时器并调 `tm.action` —— 只看「用户点不到」是不够的，
> 一张后台卡片自发把用户导航走是比越权更常见的事故。

### 6.3 `action` 白名单（v1）

| action | args | 副作用 | 宿主行为 |
|---|---|---|---|
| `openDocument` | `{ target: 'self' \| documentId }` | 只读 | 直接打开；`self` = 本节点正文文档 |
| `openRoom` | `{ roomPath }` | 只读 | 直接跳转 |
| `focusNode` | `{ nodeId }` | 只读 | 选中 |
| `openUrl` | `{ url }` | 只读（外链） | 仅 `https:`（且拒带 userinfo 的地址），弹确认后走主进程 `shell.openExternal` |
| `createDocument` | `{ docType: 'smart' \| 'mindmap' \| 'sketch' }` | **写** | 必须二次确认 |

**不开放**：`runAgentTool`、任意文件读写、任意导航、任意 DOM 操作。

> **实施补记（P1）**：
> - `openRoom.roomPath` 是**相对当前房间**的路径（典型值 = 子节点 id），宿主走
>   `GraphContext.navigateToChildRoom` —— 由它负责先落盘当前房间再切房间。直接调
>   `tabStore.enterRoomInTab` 会跳过保存，把当前房间的改动丢掉。
> - `openUrl` 走 `app:openExternal`（主进程 `sanitizeExternalUrl` + `shell.openExternal`），
>   与智能文档的外链同一条路；**绝不在当前窗口内导航**。
> - 参数校验会**剥掉多余字段**，不透传未校验输入给宿主实现。

### 6.4 尺寸协议

- 宽度由画布网格决定，卡片**不可请求**改宽。
- 高度可请求：`{ type: 'resize', height }`，宿主钳制到 `[120, 900]` 并限频（每卡片每分钟 ≤ 6 次），超限直接忽略。
- 卡片不得假设自己的尺寸不变；`size` 变化会作为入参推送。

---

## 7. runtime（`window.tm`）与 srcdoc 组装

### 7.1 srcdoc 模板

```html
<!doctype html>
<html data-theme="light">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'">
<style id="tm-tokens">
:root{--tm-bg:#ffffff;--tm-fg:#111827;--tm-muted:#6b7280;--tm-border:#e5e7eb;--tm-accent:#2563eb;--tm-danger:#dc2626;--tm-success:#16a34a;--tm-radius:8px;--tm-font:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
:root[data-theme="dark"]{--tm-bg:#111827;--tm-fg:#f3f4f6;--tm-muted:#9ca3af;--tm-border:#374151;--tm-accent:#60a5fa;--tm-danger:#f87171;--tm-success:#4ade80}
html,body{margin:0;height:100%;overflow:hidden}
body{background:var(--tm-bg);color:var(--tm-fg);font-family:var(--tm-font);contain:layout paint style;box-sizing:border-box}
*,*::before,*::after{box-sizing:inherit}
</style>
</head>
<body>
<script id="tm-runtime">/* 宿主 runtime */</script>
<!-- 模型整段 HTML（可含 <style> / 标记 / <script>，顺序任意）原样插在这里 -->
</body>
</html>
```

要点：

- **CSP 是硬边界**：`default-src 'none'` + `connect-src 'none'` ⇒ 卡片不能发任何网络请求；`img-src data: blob:` ⇒ 不能外链图片。文档里出现多条 CSP 时浏览器取**交集**，因此模型自己再写一条 CSP 只能收紧、绝不可能放宽宿主这一条。
- **不设 `#tm-root` 容器**：模型整段 HTML 直接放在 `body` 里、位于 runtime `<script>` 之后。宿主不需要「把模型节点搬进容器」，也就不会因为搬动而打乱模型自己的脚本执行顺序；`contain: layout paint style` 直接加在 `body` 上。
- **srcdoc 恒为 `data-theme="light"`**：主题由 runtime 收到首个 `input` 后改写 `<html data-theme>`。`buildHtmlCardSrcDoc(modelHtml)` **只接受一个参数**，门禁会锁死这一点 —— 主题一旦拼进 srcdoc，每次切主题都会重挂 iframe、丢光卡片内部状态。
- 模型 HTML 不做 DOMPurify 净化（沙箱 + CSP 已经是边界），但**静态扫描**仍会拒掉明显越界写法（见 §9.2），目的是让模型早失败、少浪费一轮。

### 7.2 runtime 源码骨架

```js
(function () {
  var input = null
  var listeners = []
  var seq = 0

  function post(payload) {
    parent.postMessage({ __tm: 1, seq: ++seq, payload: payload }, '*')
  }
  function reportError(err) {
    post({ type: 'error', message: String((err && err.message) || err) })
  }
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light')
  }

  var api = {
    get input() { return input },
    on: function (type, fn) { if (type === 'input') listeners.push(fn) },
    action: function (action, args) { post({ type: 'action', action: action, args: args || {} }) },
    requestResize: function (height) { post({ type: 'resize', height: height }) },
    ready: function () { post({ type: 'ready' }) },
    log: function (level, message) { post({ type: 'log', level: level, message: String(message) }) },
  }
  Object.defineProperty(window, 'tm', { value: Object.freeze(api), writable: false, configurable: false })

  window.addEventListener('message', function (event) {
    if (event.source !== parent) return
    var data = event.data
    if (!data || data.__tmHost !== 1) return
    if (data.type === 'ping') { post({ type: 'pong', at: data.at }); return }
    if (data.type === 'input') {
      input = data.input
      applyTheme(input.theme)
      for (var i = 0; i < listeners.length; i += 1) {
        try { listeners[i](input) } catch (err) { reportError(err) }
      }
    }
  })
  window.addEventListener('error', function (e) { reportError(e.error || e.message) })
  window.addEventListener('unhandledrejection', function (e) { reportError(e.reason) })

  post({ type: 'boot' })
})()
```

要点：

- `window.tm` 用 `defineProperty` 冻结，模型不能覆盖。
- runtime 捕获 `error` / `unhandledrejection` 并回传宿主日志（跨源 iframe 的报错宿主默认看不到）。
- 主题切换只改 `data-theme` + 推新 `input`，**不重写 srcdoc**，卡片内部状态不丢。

---

## 8. 宿主侧渲染：`HtmlCardPreview`

### 8.1 生命周期

| 事件 | 行为 |
|---|---|
| 挂载（视口内） | 组装 srcdoc → 建 iframe → 等 `boot` → 推全量 `CardInput` |
| 主题切换 | `postMessage({ __tmHost: 1, type: 'input', input })` |
| 数据变化 | 同上（定向订阅，按 nodeId） |
| 内容变化（`getSceneVersion` 变） | 重写 srcdoc 重挂 |
| 尺寸变化（节点 resize） | 推 `size` 入参，不重挂 |
| 卸载（视口外 / 节点删除） | 移除 iframe，清定时器与监听 |
| 心跳超时 | 重载；连续 2 次失败 → 降级为摘要占位 |

### 8.2 交互态蒙版状态机

```
        单击节点
 idle ──────────► selected
  ▲  蒙版 on       蒙版 off
  │  画布手势正常   卡片完全可交互
  └────────────────┘
   Esc / 点画布空白 / 节点失焦

 readOnly（画布只读）：恒为 idle，且宿主拒绝一切 action
```

- 蒙版是一层透明 `div`（`pointer-events: auto`），覆盖卡片区域，保证拖拽 / 框选 / 连线 / 单击选中不被卡片打断。
- 选中后蒙版撤掉，iframe 拿到全部指针与键盘事件。
- 不需要编辑态：卡片本身即最终形态。

### 8.3 降级

- 心跳失败 / 连续 error / action 熔断 → 卸载 iframe，显示 `summary` 文本 + 「卡片运行异常」提示，原始 `html` 保留不抹除。
- 画布只读或远景 LOD → 只显示 `summary` 或标题占位。

---

## 9. AI 通道 ✅ 已实施（P2）

### 9.1 新增工具 `card.html`（写）

```
card.html({
  roomPath,     // 新建时必填
  title,        // 新建时必填
  html,         // 整篇 HTML + CSS + JS（必填）
  summary,      // 纯文本摘要（必填）
  nodeId,       // 绑定已有节点
  documentId    // 给了走 update（整篇覆盖），不给走 create
})
```

工具四真源同步：`config/toolCatalog.ts`、`tools/toolSchemas.ts`、`tools/toolHandlers.ts`、`tools/toolRegistry.ts`、`electron/services/ai-agent-store.js`；并同步设计文档 `native-ai-agent-design.md` §6.1 表格（`verify-ai-agent-contracts.mts` 以该表格为 id 真源双向比对）。

计数变化：docIds 21 → **22**、wired 18 → **19**、schemas 18 → **19**。

### 9.2 normalize 规则（`readHtmlCard`）

硬失败（`htmlcard_invalid`）：

- `html` 非字符串、空白，或超过 64 000 字符（**空源码等同清空卡片，属破坏性 op，不开放**）;
- `summary` 缺失 / 非字符串 / 空白 / 超过 500 字（摘要是搜索、导出、无障碍与熔断降级的唯一来源）;
- `version` 与 `HTMLCARD_DOCUMENT_VERSION` 不符;
- 静态扫描命中越界写法（**不是安全边界，是早失败**）：
  - `<script src=`、`<link`、`@import`、`<iframe`、`<object`、`<embed`、`<form`
  - `url(` 且非 `data:` / `blob:`
  - `fetch(`、`XMLHttpRequest`、`WebSocket`、`import(`、`navigator.sendBeacon`
  - `localStorage`、`sessionStorage`、`document.cookie`、`indexedDB`
  - `window.parent`、`window.top`、`parent.`、`top.`
  - `alert(`、`confirm(`、`prompt(`

扫描器 `htmlCardGuard.ts` 是零 import 的纯函数，只返回**第一处**命中（一次改一处更容易收敛），绝不修改源码、绝不抛错。

### 9.3 提示词规范（写入工具 description 与系统提示词）

> 你在编写一张**沙箱卡片**：一段完整的 HTML（可含 `<style>` 与 `<script>`），运行在隔离的 iframe 中。
>
> **可用能力**：任意 HTML / CSS / SVG / Canvas / JS；CSS 变量 `--tm-bg --tm-fg --tm-muted --tm-border --tm-accent --tm-danger --tm-success --tm-radius --tm-font`；明暗主题通过 `<html data-theme="light|dark">` 切换。
>
> **与宿主通信（唯一方式）**：`window.tm`
> - 读入参：`tm.input`（`theme` / `size` / `node` / `room` / `locale`），变化时 `tm.on('input', fn)` 回调。**`tm.input` 在首个入参到达前为 `null`**，必须用 `tm.on('input', fn)` 订阅，不能假设它已就绪。
> - 触发动作：`tm.action('openDocument', { target: 'self' })`，动作白名单：`openDocument` / `openRoom` / `focusNode` / `openUrl` / `createDocument`。动作只在卡片被选中（交互态）时才生效。
> - 请求高度：`tm.requestResize(420)`（宽度不可请求）
> - 声明完成：`tm.ready()`
>
> **必须遵守**：
> 1. 同时适配 light 与 dark：优先用 `var(--tm-*)`；写死颜色时必须提供 `:root[data-theme="dark"]` 覆盖。
> 2. 内容只能画在卡片范围内，不得假设能弹出卡片边界（tooltip / 下拉会被裁掉；需要弹层请走 `tm.action('openUrl' | 'openDocument')`）。
> 3. 不得使用网络请求、`localStorage` / `cookie`、访问 `parent` / `top`、`alert` / `confirm` / `prompt`（沙箱内均不可用）。
> 4. 不得阻塞主线程（无无限循环、无高频 `setInterval`、无大面积 `filter: blur`）。
> 5. 不得伪装成系统界面（系统弹窗、登录框、权限提示等）。
> 6. 尺寸自适应：按 `tm.input.size` 布局，内容超出时自行滚动或收敛，不依赖固定像素。
> 7. `<script>` 写在整段 HTML 的**最后**：脚本执行时 `window.tm` 已可用，但你自己前面的标记必须已经存在。
>
> **必须同时产出 `summary`**：一句话纯文本，≤ 500 字，概括卡片内容（用于搜索、导出与无障碍）。

---

## 10. 安全

### 10.1 沙箱边界（真正的安全边界）

| 层 | 措施 |
|---|---|
| iframe sandbox | `sandbox="allow-scripts"`，**不给** `allow-same-origin`（opaque origin，读不到宿主 DOM / storage / cookie）、`allow-top-navigation`、`allow-popups`、`allow-forms` |
| CSP | `default-src 'none'`、`connect-src 'none'`、`img-src data: blob:`、`form-action 'none'`、`base-uri 'none'` |
| 样式 / DOM | iframe 天然隔离；外层 `contain: layout paint style` + `overflow: hidden` |
| 尺寸 | 宽由网格定、高由宿主钳制，卡片只能「请求」 |
| 通信 | 唯一通道 `postMessage`；宿主校验 `event.source` + `__tm` 标记 + type/action 白名单 + args schema |
| 副作用 | 只允许 §6.3 五个动作；写操作二次确认；画布只读时全部拒绝 |

iframe 内的 `position: fixed` 相对 iframe 视口 = 卡片自身，**不会逃到应用层**，因此无需禁用。

### 10.2 静态可查项（门禁锁死）

- sandbox 属性字符串必须**逐字**等于 `allow-scripts`；不得出现 `allow-same-origin` 等。
- srcdoc 模板必须包含 `default-src 'none'` 与 `connect-src 'none'`。
- 宿主 message 校验必须包含 `event.source === iframe.contentWindow`、`__tm` 标记、action 白名单、频率限制。
- 蒙版：未选中必须 `pointer-events: auto`；画布只读必须拒绝 action。
- 主题切换必须走 `postMessage`，**不得**把 `theme` 拼进 srcdoc（否则每次切主题都丢状态）。
- `readCardSpec` 的 html 禁令与 `node.template` 的样式载荷禁令**保持不变**（回归断言）。

### 10.3 运行时审计与熔断（替代静态门禁）

| 项 | 规则 |
|---|---|
| action 频率 | 每卡片每分钟 ≤ 30 次、每会话 ≤ 200 次，超限忽略并记日志 |
| error 计数 | 连续 error ≥ 5 → 卸载并降级为摘要占位 |
| 心跳 | 宿主每 5s `ping`，连续 3 次无 `pong` → 重载；重载 2 次仍失败 → 降级 |
| 审计日志 | 所有 action / error / 熔断事件写统一日志（含 nodeId、documentId、detail 摘要）。**P2 起走已登记的 `htmlcard.*` 事件（9 个 action id），`detail` 进日志前截断到 200 字。** |
| 钓鱼防护 | 卡片外框由宿主绘制固定视觉标识（模型不可改）；提示词禁止伪装系统 UI |

---

## 11. 性能与观测

### 11.1 本期做

- **iframe 挂载预算**：同时挂载上限 24，超出按「距视口中心距离」淘汰最远者（卸载，保留摘要）。**→ P3 已实施**（`htmlCardFrameBudget`）。
- **远景 LOD 降级**：缩放 < 0.35 不挂 iframe，只给摘要。**→ P3 已实施**。
- **视口外不挂载**：沿用 `onlyRenderVisibleElements`。
- **srcdoc 组装缓存**：按 `docId + version` 缓存字符串，避免重复拼接。
- **不重挂原则**：主题 / 数据 / 尺寸变化一律走 `postMessage`。

### 11.2 后续优化（不在本期）

- 远景 LOD 降级为静态快照；
- 选中态才挂 iframe（未选中显示宿主渲染的摘要视图）；
- iframe 池化复用。

### 11.3 观测指标

新增两个指标（`PERFORMANCE_METRICS` 22 → **24**）✅ P2 已实施：

| 指标 | 类型 | 说明 |
|---|---|---|
| `htmlcard_mount_total` | counter | iframe 挂载次数（含重载）；`params.total` 为会话累计，`params.reason` 区分 `mount` / `version` / `reload` |
| `htmlcard_active_frames` | gauge | 当前存活 iframe 数 + 淘汰次数（`params.activeFrames` / `params.evicted`） |

已同步 `scripts/verify-critical-regressions.mts` 中 6 处指标计数断言（22 → 24），并重跑 `gen:events` / `gen:coverage`。

> **P2 落地时的收窄**：`evicted` 恒为 0 —— 挂载预算与淘汰按 §14 排在 P3。字段从一开始就在上报，
> 是为了让 P3 接入预算时不需要改上报点的形状。**→ P3 已接入，两个数现在都来自 `htmlCardFrameBudget`。**

---

## 12. 搜索 / 导出 / 复制

卡片内容在跨源 iframe 内，宿主**拿不到 DOM**，因此：

- **搜索**：用 `summary`（DB 全文索引白名单只收 `summary`，`html` 绝不进索引 —— 否则搜 `div` 会命中所有卡片）。
- **导出 PDF / 打印**：卡片降级为 `summary` 文本块 + 标题。
- **复制富文本**：同上，复制为纯文本。
- 导出时在文档中标注「该卡片为交互卡片，导出为摘要」。

**P3 落地**：以上三条共用一个纯函数 `htmlCardPlainText(content)`（标题 + `HTMLCARD_EXPORT_NOTICE` + 摘要），
面板提供「复制摘要」按钮。**当前应用还没有全局搜索 / 导出宿主**（DB 侧索引已就绪），因此这里交付的是
「唯一文本表示 + 复制入口」，宿主接入时直接调这个纯函数即可，不会出现两处口径漂移。

---

## 13. 源码面板与版本快照（P3 已实施，**只读**）

> **2026-12-15 用户决策**：源码面板 = **只读查看 + 回滚，不给改**。用户不能手写卡片源码，
> 内容只能由模型产出。这比本文档初稿（§13 原写「查看 / 编辑源码」+ textarea）更严格。

- 面板（`HtmlCardSourcePanel`）只有四件事：看 `summary`、看 `html`、看历史快照、点回滚。
  源码用 `<pre>` 展示 —— **刻意不用 `<textarea>`**，后者即使加了 `readOnly` 也会让人以为能改。
- 面板按 `documentId` 订阅外部写：AI 改完卡片后自动刷新，不需要关掉重开。
- 入口：节点右键「查看卡片源码…」（仅 htmlcard 容器节点显示）。
- **版本快照在写盘侧**（`applyDocumentWrites` → `withHtmlCardHistory`），不在 `buildDocumentWrite`
  —— 后者必须是纯函数（AI 写通道靠 `stableContentDigest` 比对预览与落盘内容）。
- **回滚 = 再写一版**：当前内容同样压进 `metadata.history`，因此回滚本身也能被回滚，历史永远只追加。
  index 越界或快照为空时 `rollbackHtmlCardContent` 返回 `null`，调用方**必须放弃写入**。
- 回滚留痕：`htmlcard.rollback` / `htmlcard.rollback_failed` 两个已登记事件。

---

## 14. 实施分期

### P1 — 载体与沙箱渲染（无 AI）✅ 已实施

1. ✅ 文档类型 + 容器类型注册（§5.3）
2. ✅ `htmlCardDocumentTypes.ts`：`normalize` / `serialize` / `getSceneVersion` / 历史快照
3. ✅ `htmlCardContract.ts`（契约 + 参数 schema + 熔断计数器）与 `htmlCardRuntime.ts`（srcdoc + runtime）
4. ✅ `HtmlCardPreview`：srcdoc 组装、CSP、sandbox、postMessage 收发、心跳、降级
5. ✅ 交互态蒙版状态机（未选中 / 选中 / 只读）+ Esc 转发
6. ✅ action 分发器（白名单 + schema + 频率限制 + 二次确认）
7. ✅ 门禁：`verify-critical-regressions.mts` 新增 htmlcard 段（沙箱属性、CSP、出参解析、熔断、蒙版、主题不重写、注册链路）

**P1 落地时的三处收窄（与本文档初稿不同）**：

- **不做菜单入口**：`CONTAINER_VARIANTS` 已登记 `htmlcard`，但右键菜单项与源码编辑面板一起放到 P3 —— 先放一个「建了就没法填」的死路菜单项比不放更糟。**P3 已补上「新建 HTML 卡片容器」与「查看卡片源码…」两个入口。**
- **审计暂用内存 trace**：`logAction` 的 action id 必须登记在事件目录里（`verify:logging` C9 会逐个校验），P1 先用 `recordStep` 记录。**P2 已换成已登记的 `htmlcard.*` 统一日志事件。**
- **性能指标留在 P2**：`htmlcard_mount_total` / `htmlcard_active_frames` 按 §11.3 排在 P2，避免同一批计数断言改两次。**P2 已实施。**

### P2 — AI 通道 ✅ 已实施

1. ✅ `card.html` 工具四真源（目录 / schema / handler / 注册表）+ `native-ai-agent-design.md` §6.1 同步 + 计数更新（docIds 21→22、wired 18→19、schemas 18→19）
2. ✅ `readHtmlCard` normalize（超长 / 空源码 / 缺摘要 / 摘要超长 / 版本不符一律硬失败）+ 静态扫描 `htmlCardGuard.ts`（24 条越界写法）
3. ✅ 提示词规范落地（工具 description + 默认 orchestrator 的 `systemPrompt`）
4. ✅ `htmlcard.*` 审计事件登记进事件目录（9 个 action id，替换 P1 的 `recordStep`）
5. ✅ `verify:contracts` 新增 htmlcard 门禁（11 组 / 173 checks）
6. ✅ 新增 2 个性能指标 + 同步计数断言 + 重跑 `gen:events` / `gen:coverage`

**P2 落地时的三处收窄（与本文档初稿不同）**：

- **静态扫描不是安全边界，是「早失败」**：真边界在 `sandbox="allow-scripts"`（opaque origin）+ CSP（`default-src 'none'` + `connect-src 'none'`）。扫描只为了让模型在预览前就知道「这段写法跑不起来」，因此只返回**第一处**命中（一次改一处更容易收敛），绝不修改源码、绝不抛错。
- **`buildDocumentWrite` 刻意不压 `metadata.history`**：它必须是纯函数（AI 写通道靠 `stableContentDigest` 比对预览与落盘内容，压历史需要「现在」这个时间戳，会让同一 patch 两次预览产出不同载荷 → 误判 revision 不匹配）。版本快照与回滚排 P3。
- **`htmlcard.update` 的标题以磁盘为准**：title 不参与内容版本哈希，改它不会引起 iframe 重挂；让模型顺手改标题只会制造「内容没变却重挂」的假象。

### P3 — 体验与优化 ✅ 已实施

1. ✅ 右键菜单「新建 HTML 卡片容器」+ 节点右键「查看卡片源码…」+ 只读源码面板 + 版本快照 / 回滚
2. ✅ iframe 挂载预算与淘汰（`htmlCardFrameBudget`：上限 24，按「距视口中心距离」淘汰最远者，选中 / 交互中的卡片 priority=0 永不淘汰）
3. ✅ 搜索 / 导出 / 复制的摘要链路（`htmlCardPlainText` 纯函数 + 面板「复制摘要」；DB 全文索引白名单只收 `summary`）
4. ✅ 远景 LOD 降级（缩放 < 0.35 只给摘要；订阅布尔值而非 zoom 数值，拖动画布不会让 N 张卡片逐帧重渲染）
5. ✅ `room.docCount` 实时刷新（`htmlCardRoomDocCount` 跨实例共享缓存 + 在途去重 + 1s 去抖失效）
6. ✅ P3 门禁（`verify-critical-regressions.mts` 门禁 10：面板只读 / 写盘侧压历史 / 回滚语义真跑 / 预算淘汰真跑 / 房间文档数去重真跑 / 菜单入口）

**P3 落地时的三处收窄（与本文档初稿不同）**：

- **源码面板只读**：按 2026-12-15 用户决策，不提供源码级编辑（见 §13）。
- **淘汰后不自动重试**：被预算淘汰的卡片只留摘要 + 一个手动「重新加载卡片」。自动重试会和正在挂载的卡片互相淘汰，房间一大就变成「谁都在挂、谁都被踢」的抖动。
- **淘汰优先级只在挂载与选中态变化时计算**，不订阅 viewport：万级房间里每张卡片订阅一次视口变换，等于每次拖动画布都让 N 个组件重渲染。距离用窗口尺寸近似，只用于排序。

### 验收清单

- [ ] 模型产出的卡片能显示实时值（子节点数、是否有文档）并在数据变化时更新，**不重挂 iframe**
- [ ] 切换明暗主题，卡片跟随且内部状态不丢
- [ ] 未选中可拖拽 / 框选 / 连线；选中后按钮可点；Esc 收起
- [ ] 画布只读时卡片不可交互、action 全部被拒
- [ ] 卡片内 `position: fixed` / 巨型 `z-index` / 溢出内容都不会跑出节点
- [ ] 卡片内 `fetch` / `localStorage` / `parent.document` 全部失败且报错回传宿主日志
- [ ] 写操作（`createDocument`）有二次确认；`openUrl` 仅 https 且有确认
- [ ] action 频率超限被熔断；连续 error / 心跳超时降级为摘要占位，原始 html 不丢
- [ ] `cardspec.generate` 仍拒绝 html 组件；`node.template` 仍拒绝样式载荷
- [ ] typecheck / eslint / `verify:contracts` / `verify:critical` / `verify:design` / `verify:logging` / `build` 全绿

---

## 15. 未决问题

1. ~~**载体**：新 `htmlcard` 容器还是先复用 CardSpec `html` 组件过渡？~~ → **已定：走新载体 `htmlcard`**（P1 已实施；CardSpec 的两条既有禁令原样保留）。
2. ~~**`openUrl` 是否 v1 开放**？~~ → **已定：开放**，但只放行 `https:`、拒带 userinfo 的地址、弹确认，并走主进程 `shell.openExternal`（绝不在当前窗口内导航）。
3. ~~**是否允许卡片请求 resize**？~~ → **已定：只允许高度**，宿主钳制到 `[120, 900]`、吸附整格、每卡片每分钟 ≤ 6 次；画布只读时拒绝。
4. **是否允许模型写 `<canvas>` / WebGL**（沙箱内技术上可行，但 GPU 与内存预算需要单独约束）？—— **仍待定**，P1 不做限制。
5. **暗色可读性自动检测**：本期不做，靠提示词 + 人工确认；后续可做对比度抽检。—— **仍待定**。
6. ~~**日志类别**：`htmlcard.*` 审计事件是否进 `eventCatalog`？~~ → **已定并已实施：进**。9 个 action id 已登记进 `LOG_ACTIONS` / `LOG_ACTION_META` / `FACT_KIND_GROUPS` / `CATEGORY_RULES`，P1 的 `recordStep` 内存 trace 已全部替换为 `logAction`；门禁双向锁死（未登记的 id 与无调用点的死事件都会让 `verify:critical` 失败）。
7. **（P1 新增）Esc 在卡片内聚焦时的收起**已通过 `escape` 出参解决；**「点画布空白收起」**由 React Flow 的 `onPaneClick` 承担，无需额外实现。

---

## 16. 启动性能：blob URL + 串行挂载队列（2026-12-16 已实施）

### 16.1 问题与实测

上一轮修完「切换标签页重建画布」之后，用户继续反馈「HTML 卡片渲染慢」。先做了基准实测
（`scripts/bench-htmlcard-boot.mjs`，端口 9239，用 Electron 直接打开临时页量测，**不依赖业务代码**）：

| 方案 | 单张启动 | 备注 |
| --- | --- | --- |
| `srcdoc` | ~79–85ms | **几乎全是固定管线成本**（极简卡也要 70–85ms） |
| blob URL | p50 **11ms** / max 15ms | 约 7 倍差距 |
| 24 张一次性并发（srcdoc） | 113–166ms | 并发本身**不是**瓶颈 |
| 24 张一次性并发（blob） | 185–198ms | |
| 分批（每批 4 张 + rAF） | **2286–3068ms** | ≈16× 反优化 |

其余三条结论（都写进了代码注释，避免以后有人「优化」回去）：

- **宿主侧纯计算搬进 Worker 收益为负**：JSON.parse + FNV 哈希 + srcDoc 拼接合计只有 0.2–0.3ms，
  而跨线程搬运本身更贵。
- **`appendChild` 搬运 iframe 必重载，`moveBefore`（Chromium 133+）无损**（boots 仍为 1、contentWindow 保持）。
- **srcdoc 与 blob URL 的安全边界完全等价**：实测 cookie / `parent.document` / localStorage 全部
  SecurityError、`origin` 恒 `"null"`、`fetch` 被 CSP 拦掉。边界来自 `sandbox="allow-scripts"`
  的 opaque origin + 文档内 CSP meta，**与 src 方案无关**。

### 16.2 做法

1. **载体换 blob URL**（`htmlCardRuntime.ts`）：

   ```ts
   export const HTMLCARD_BLOB_REVOKE_DELAY_MS = 1000
   export function createHtmlCardBlobUrl(srcDoc: string): string {
     return URL.createObjectURL(new Blob([srcDoc], { type: 'text/html' }))
   }
   ```

   `HtmlCardPreview` 用 `useMemo` **派生** `frameSrc`（`wantFrame && mountGranted` 时才生成），
   回收交给一个只做延后 `revokeObjectURL` 的 effect —— 刻意**不**在 effect 里 setState
   （多渲染一轮 + eslint `react-hooks/set-state-in-effect` 报警）。
   **延后 revoke 是硬要求**：boot 后立刻 revoke 会和加载收尾竞争，24 次里出现过 2.5–3.0s 异常值。

2. **串行挂载队列**（`htmlCardMountQueue.ts`，**纯 TS**，门禁可在 Node 里真跑）：

   - 同一 scope（= 一个标签页的 graph store api）同一时刻只有 **1 张**卡片在启动；
   - 排序：`urgent`（已选中 / 持有焦点）→ `inView`（与视口相交）→ `y` → `x` → 登记序号（保证确定性）；
   - 放行是**粘性**的：启动完就不再占名额，之后的版本变化 / 心跳重载原地重挂，**不重新排队**
     （否则用户正在看的卡片会被排到最后）；
   - 三道归还名额的路径：卡片回传 `boot`、`iframe` 的 `onLoad`（脚本抛错时的兜底）、
     `HTMLCARD_MOUNT_TIMEOUT_MS = 1500` 超时；组件卸载时 `cancel` 也要还名额；
   - `schedule()` 用 `setTimeout(0)` 延到下一个宏任务：让同一次 commit 的登记先到齐，
     否则「谁先跑 effect 谁先挂」会盖掉视口 / 位置排序；
   - 排队中的卡片渲染摘要占位 `data-tm-htmlcard-pending="true"`（否则「一张一张来」= 一片空白）。

3. **排序不订阅 viewport**：flow 坐标 + 当前 viewport 算一次即可。万级房间里每张卡片订阅一次
   视口变换 = 每次拖动画布都让 N 个组件重渲染。

### 16.3 明确**不做**的事

- 不分批 + rAF（实测 16× 反优化）；
- 不把宿主侧纯计算搬进 Worker（收益为负）；
- 不做 `moveBefore` 停放池（可省内存，但复杂度高；当前选择画布常驻）。

### 16.4 门禁现状

- 静态 `verify:critical` 10.5b：必须 `createHtmlCardBlobUrl(` + `src={frameSrc}`、不得 `srcDoc={`、
  必须用 `HTMLCARD_BLOB_REVOKE_DELAY_MS` 延后回收（正则锁 `URL.revokeObjectURL(frameSrc)`）、
  blob URL 必须由 `useMemo` 派生、仍须 `sandbox={HTMLCARD_SANDBOX}`、必须真的接队列
  （`requestCardMount(` / `releaseCardMount(` / `data-tm-htmlcard-pending`）+ **队列语义真跑**
  （乱序登记 → 期望放行顺序、视口内优先、urgent 插队、cancel 还名额、pending 归零）
  + 队列模块必须是纯 TS。
- 运行时 `verify:htmlcard:tabswitch:gui`（端口 9238，**13/13**）：iframe 全用 blob、
  挂载顺序 = 从上到下从左到右、启动期间出现排队占位、挂载时刻单调递增（一张一张来）、
  启动后无残留占位。
- 回归：`verify:htmlcard:gesture:gui` 22/22、`verify:node:groups:gui` 90/90、
  `verify:node:groups:header:gui` 56/56、`verify:design` 全绿、tsc 0 error、eslint 0 error。
