/**
 * HTML 卡片的文档模板与 runtime（`window.tm`）源码。
 *
 * 本模块是**纯字符串 + 纯 TS**，不 import React：门禁要能逐字断言沙箱属性、CSP
 * 与 runtime 的来源校验，**渲染层、门禁与主进程**必须共用同一份真源
 * （主进程 `electron/main.js` 用 `buildHtmlCardSrcDoc` + `HTMLCARD_CSP` 产出卡片文档响应，
 * 见 `HTMLCARD_DOC_URL_HOST` 上方关于「为什么不能走 srcdoc / blob: / data:」的说明）。
 *
 * 三条不可动摇的边界（改任何一条都要同步 scripts/verify-critical-regressions.mts）：
 *   1. `sandbox` 逐字等于 `allow-scripts` —— **不给** `allow-same-origin`（opaque origin，
 *      卡片读不到宿主 DOM / storage / cookie）、`allow-top-navigation`、`allow-popups`、`allow-forms`。
 *   2. CSP `default-src 'none'` + `connect-src 'none'` —— 卡片发不出任何网络请求，
 *      也不能外链图片 / 字体 / 脚本。
 *   3. 主题**不拼进文档**：文档恒为 `data-theme="light"`，真实主题由 runtime 收到
 *      首个 `input` 后改写 `<html data-theme>`。把主题拼进文档意味着每次切主题都要
 *      换 URL / 重写文档 ⇒ iframe 重挂 ⇒ 卡片内部状态全丢。
 *
 * 关于 CSP meta 的一个重要事实：文档里出现**多条** CSP 时浏览器取**交集**，
 * 因此模型在自己的 HTML 里再写一条 CSP 只能收紧、绝不可能放宽宿主这一条。
 */
// 显式 .ts 后缀：门禁脚本用 Node 直接 import 本模块（strip-types），Node 不认
// 无扩展名的**值**导入（type-only 导入会被擦除所以无感）。Vite 侧两种写法都行。
import { HTMLCARD_CARD_MARK, HTMLCARD_CONTRACT_VERSION, HTMLCARD_HOST_MARK } from './htmlCardContract.ts'

/** iframe sandbox 属性值。逐字锁定，门禁会断言它不含 `allow-same-origin` 等。 */
export const HTMLCARD_SANDBOX = 'allow-scripts'

/** 宿主 CSP。`script-src` / `style-src` 必须带 `'unsafe-inline'`：卡片文档里的脚本与样式都是内联的。 */
export const HTMLCARD_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ')

/**
 * 设计 token：卡片优先用 `var(--tm-*)`，这样明暗两套都自动适配。
 *
 * 模型**允许写死颜色**（自由度优先），但提示词要求写死时必须给
 * `:root[data-theme="dark"]` 覆盖 —— 覆盖能力由这里注入的 token 块提供。
 */
const TOKEN_CSS = [
  ':root{--tm-bg:#ffffff;--tm-fg:#111827;--tm-muted:#6b7280;--tm-border:#e5e7eb;'
  + '--tm-accent:#2563eb;--tm-danger:#dc2626;--tm-success:#16a34a;--tm-radius:8px;'
  + '--tm-font:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}',
  ':root[data-theme="dark"]{--tm-bg:#111827;--tm-fg:#f3f4f6;--tm-muted:#9ca3af;'
  + '--tm-border:#374151;--tm-accent:#60a5fa;--tm-danger:#f87171;--tm-success:#4ade80}',
  // body 即卡片的画布：不设 `#tm-root` 容器 —— 模型的整段 HTML（可能含 style / 标记 /
  // script，顺序任意）直接放在 body 里，宿主不需要「把模型节点搬进容器」，也就不会
  // 因为搬动而打乱模型自己的脚本执行顺序。
  'html,body{margin:0;height:100%;overflow:hidden}',
  'body{background:var(--tm-bg);color:var(--tm-fg);font-family:var(--tm-font);'
  + 'contain:layout paint style;box-sizing:border-box}',
  '*,*::before,*::after{box-sizing:inherit}',
].join('\n')

/**
 * runtime 源码（注入到卡片文档的第一个 `<script>`，**先于**模型脚本执行）。
 *
 * 刻意不用模板字符串 / 反引号：整段源码被包在 TS 的模板字面量里，
 * 出现反引号或 `${` 会让拼装逻辑变得脆弱。消息标记走计算属性，
 * 保证 runtime 与契约常量永远是同一份真源（门禁会两边都断言）。
 *
 * 运行时把 `window.tm` 用 `defineProperty` 冻结（`writable:false` + `configurable:false`），
 * 模型无法覆盖、也无法 `delete`。模型绕过 `tm` 直接 `parent.postMessage` 没有意义：
 * 宿主同样要校验 `__tm` 标记 + action 白名单 + 参数 schema，伪造拿不到额外能力。
 */
export const HTMLCARD_RUNTIME_SOURCE = `(function () {
  var CONTRACT_VERSION = ${HTMLCARD_CONTRACT_VERSION}
  var CARD_MARK = '${HTMLCARD_CARD_MARK}'
  var HOST_MARK = '${HTMLCARD_HOST_MARK}'
  var input = null
  var listeners = []
  var seq = 0

  function post(payload) {
    try { parent.postMessage({ [CARD_MARK]: 1, seq: ++seq, payload: payload }, '*') } catch (err) { /* 宿主已卸载 */ }
  }
  function reportError(err) {
    var message = 'unknown'
    try { message = String((err && err.message) || err) } catch (e) { /* 恶意 toString */ }
    post({ type: 'error', message: message })
  }
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light')
  }
  function notifyListeners() {
    for (var i = 0; i < listeners.length; i += 1) {
      try { listeners[i](input) } catch (err) { reportError(err) }
    }
  }

  var api = {
    version: CONTRACT_VERSION,
    /** 首个 input 到达前为 null；卡片必须用 tm.on('input', fn) 订阅，不能假设它已就绪。 */
    get input() { return input },
    /** 只支持 'input'。注册时若 input 已到达会立即同步回调一次。 */
    on: function (type, fn) {
      if (type !== 'input' || typeof fn !== 'function') return
      listeners.push(fn)
      if (input) { try { fn(input) } catch (err) { reportError(err) } }
    },
    action: function (action, args) { post({ type: 'action', action: action, args: args || {} }) },
    /** 保留仅为兼容存量卡片：宿主一律忽略，节点尺寸恒由用户手动调整。 */
    requestResize: function (height) { post({ type: 'resize', height: height }) },
    ready: function () { post({ type: 'ready' }) },
    log: function (level, message) { post({ type: 'log', level: level, message: String(message) }) },
  }
  Object.defineProperty(window, 'tm', { value: Object.freeze(api), writable: false, configurable: false })

  window.addEventListener('message', function (event) {
    // 来源只认 parent：iframe 是 opaque origin，event.origin 恒为 "null"，不能用来鉴权。
    if (event.source !== parent) return
    var data = event.data
    if (!data || data[HOST_MARK] !== 1) return
    if (data.type === 'ping') { post({ type: 'pong', at: data.at }); return }
    if (data.type === 'input') {
      input = data.input
      applyTheme(input && input.theme)
      notifyListeners()
    }
  })
  // 跨源 iframe 的报错宿主默认看不到，必须自己回传，否则卡片静默白屏。
  window.addEventListener('error', function (e) { reportError((e && (e.error || e.message)) || 'error') })
  window.addEventListener('unhandledrejection', function (e) { reportError(e && e.reason) })
  // 交互态下键盘焦点在本 iframe 里，宿主 window 收不到 keydown：
  // 「按 Esc 收起交互态」必须由这里转发，否则用户在卡片里按 Esc 没有任何反应。
  window.addEventListener('keydown', function (e) {
    if (e && e.key === 'Escape') post({ type: 'escape' })
  })

  post({ type: 'boot' })
})()`

/**
 * 卡片文档的 URL 主机名（`local-file://tm-card/<documentId>`）。
 *
 * 【为什么必须是协议而不是 srcdoc / blob: / data:】
 * 这三类都是**本地 scheme**，浏览器会让文档**继承父文档（宿主）的 CSP**。宿主的
 * `script-src 'self' 'wasm-unsafe-eval'` 没有 `'unsafe-inline'`，于是卡片文档里
 * **所有内联脚本**（宿主注入的 runtime + 模型自己写的）一律被拦：
 * 实测 `window.tm === undefined`、宿主收不到任何 message、卡片交互全死，
 * 而静态 HTML/CSS 因为 `style-src` 放行 inline 看起来「正常」。
 * 只有走**真实响应**（自定义协议）才不继承父 CSP，卡片自己的 CSP（meta + 响应头）才生效。
 *
 * 与导入型 HTML 阅读器同一条路（`local-file://tm-db/<docId>/<name>`），主进程侧
 * 由 `electron/main.js` 的 `local-file` handler 分支提供，响应头带本模块的 `HTMLCARD_CSP`。
 */
export const HTMLCARD_DOC_URL_HOST = 'tm-card'

/**
 * 卡片 iframe 的 `src`。
 *
 * `v` 只是缓存穿透用：内容版本变了就必须拿到新文档（主进程同时发 `cache-control: no-store`，
 * 这里再叠一层版本号，避免任何中间缓存把旧源码喂给新 iframe）。
 */
export function createHtmlCardDocumentUrl(documentId: string, version: number): string {
  return `local-file://${HTMLCARD_DOC_URL_HOST}/${encodeURIComponent(documentId)}?v=${version}`
}

/**
 * 组装卡片文档（主进程用它产出 `local-file://tm-card/<docId>` 的响应体）。
 *
 * `modelHtml` 原样插入、不做净化：沙箱 + CSP 已经是边界，净化反而会破坏模型写的
 * SVG / 自定义元素 / 模板结构（自由度是这个方案的第一优先级）。
 * 明显越界的写法由 AI 通道的静态扫描**早失败**（见设计文档 §9.2），那是提示不是边界。
 */
export function buildHtmlCardSrcDoc(modelHtml: string): string {
  return [
    '<!doctype html>',
    '<html data-theme="light">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${HTMLCARD_CSP}">`,
    '<style id="tm-tokens">',
    TOKEN_CSS,
    '</style>',
    '</head>',
    '<body>',
    '<script id="tm-runtime">',
    HTMLCARD_RUNTIME_SOURCE,
    '</script>',
    // 模型整段 HTML 放在 runtime 之后：模型脚本执行时 window.tm 一定已经存在。
    modelHtml,
    '</body>',
    '</html>',
  ].join('\n')
}
