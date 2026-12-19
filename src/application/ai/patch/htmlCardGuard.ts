/**
 * HTML 卡片源码的**静态扫描**（P2 AI 通道）。
 *
 * 定位必须说清楚：**这不是安全边界，是早失败**。
 * 真正的边界在 iframe 的 `sandbox="allow-scripts"`（opaque origin）+ CSP
 * （`default-src 'none'` / `connect-src 'none'`）—— 卡片就算写了 `fetch`，浏览器
 * 也会直接拒掉。这里存在的唯一理由是：让模型在**预览之前**就知道「这段写法在这个
 * 宿主里跑不起来」，而不是等用户确认写入后看到一张报错卡片。
 *
 * 因此本模块的口径刻意偏严：宁可误杀一次让模型重写，也不要放过去一张必然失败的卡片。
 * 命中一律返回原因文本（进 blocked 预览项 / 工具 error），绝不抛错、绝不修改源码。
 *
 * 纯函数：不 import React / window / storage，门禁可 esbuild 打包后真跑。
 */

/** 命中的越界写法分类；文案里带上「为什么」模型才知道怎么改。 */
export interface HtmlCardScanHit {
  /** 规则 id，进日志 / 门禁断言用，不给模型看。 */
  rule: string
  /** 给模型看的原因。 */
  reason: string
}

/**
 * 标签类越界写法。
 *
 * 大小写不敏感（HTML 标签本身不敏感），`\b` 防止 `<formatting>` 之类误命中 `<form`。
 */
const FORBIDDEN_TAG_RULES: ReadonlyArray<{ rule: string; pattern: RegExp; reason: string }> = [
  {
    rule: 'script-src',
    pattern: /<script\b[^>]*\bsrc\s*=/i,
    reason: '禁止外链脚本（<script src>）：沙箱 CSP 为 default-src \'none\'，外部脚本必然加载失败',
  },
  {
    rule: 'link',
    pattern: /<link\b/i,
    reason: '禁止 <link>（外部样式 / 预加载）：沙箱不允许任何外部资源',
  },
  {
    rule: 'import-css',
    pattern: /@import\b/i,
    reason: '禁止 CSS @import：沙箱不允许任何外部资源',
  },
  {
    rule: 'iframe',
    pattern: /<iframe\b/i,
    reason: '禁止嵌套 <iframe>：卡片不能再开子沙箱',
  },
  {
    rule: 'object',
    pattern: /<object\b/i,
    reason: '禁止 <object>：沙箱不允许插件 / 外部资源',
  },
  {
    rule: 'embed',
    pattern: /<embed\b/i,
    reason: '禁止 <embed>：沙箱不允许插件 / 外部资源',
  },
  {
    rule: 'form',
    pattern: /<form\b/i,
    reason: '禁止 <form>：沙箱未开放 allow-forms，提交必然失败',
  },
]

/**
 * 脚本 / 存储类越界写法。
 *
 * 用词边界 + 大小写敏感：这些是 JS 标识符，`\b` 让 `myLocalStorage` 之类不误命中。
 */
const FORBIDDEN_API_RULES: ReadonlyArray<{ rule: string; pattern: RegExp; reason: string }> = [
  {
    rule: 'fetch',
    pattern: /\bfetch\s*\(/,
    reason: '禁止 fetch()：沙箱 CSP 为 connect-src \'none\'，网络请求必然失败',
  },
  {
    rule: 'xhr',
    pattern: /\bXMLHttpRequest\b/,
    reason: '禁止 XMLHttpRequest：沙箱 CSP 为 connect-src \'none\'，网络请求必然失败',
  },
  {
    rule: 'websocket',
    pattern: /\bWebSocket\b/,
    reason: '禁止 WebSocket：沙箱 CSP 为 connect-src \'none\'，网络请求必然失败',
  },
  {
    rule: 'dynamic-import',
    pattern: /\bimport\s*\(/,
    reason: '禁止动态 import()：沙箱不允许加载任何外部模块',
  },
  {
    rule: 'send-beacon',
    pattern: /\bnavigator\s*\.\s*sendBeacon\b/,
    reason: '禁止 navigator.sendBeacon：沙箱不允许外发数据',
  },
  {
    rule: 'local-storage',
    pattern: /\blocalStorage\b/,
    reason: '禁止 localStorage：iframe 为 opaque origin，存储 API 必然抛错',
  },
  {
    rule: 'session-storage',
    pattern: /\bsessionStorage\b/,
    reason: '禁止 sessionStorage：iframe 为 opaque origin，存储 API 必然抛错',
  },
  {
    rule: 'cookie',
    pattern: /\bdocument\s*\.\s*cookie\b/,
    reason: '禁止 document.cookie：iframe 为 opaque origin，读不到也写不了 cookie',
  },
  {
    rule: 'indexed-db',
    pattern: /\bindexedDB\b/,
    reason: '禁止 indexedDB：iframe 为 opaque origin，存储 API 必然抛错',
  },
  {
    rule: 'window-parent',
    pattern: /\bwindow\s*\.\s*parent\b/,
    reason: '禁止访问 window.parent：卡片不得触达宿主窗口',
  },
  {
    rule: 'window-top',
    pattern: /\bwindow\s*\.\s*top\b/,
    reason: '禁止访问 window.top：卡片不得触达宿主窗口',
  },
  {
    rule: 'parent',
    pattern: /(?<![\w$.])parent\s*\./,
    reason: '禁止访问 parent.：卡片不得触达宿主窗口',
  },
  {
    rule: 'top',
    pattern: /(?<![\w$.])top\s*\./,
    reason: '禁止访问 top.：卡片不得触达宿主窗口',
  },
  {
    rule: 'alert',
    pattern: /\balert\s*\(/,
    reason: '禁止 alert()：沙箱未开放 allow-modals，调用必然失败',
  },
  {
    rule: 'confirm',
    pattern: /\bconfirm\s*\(/,
    reason: '禁止 confirm()：沙箱未开放 allow-modals，调用必然失败',
  },
  {
    rule: 'prompt',
    pattern: /\bprompt\s*\(/,
    reason: '禁止 prompt()：沙箱未开放 allow-modals，调用必然失败',
  },
]

/** `url(...)` 只放行 data: / blob:；其余一律视为外部资源引用。 */
const URL_FUNCTION_PATTERN = /\burl\s*\(\s*(['"]?)([^)'"]*)\1\s*\)/gi

function scanUrlFunctions(html: string): HtmlCardScanHit | null {
  URL_FUNCTION_PATTERN.lastIndex = 0
  let match = URL_FUNCTION_PATTERN.exec(html)
  while (match) {
    const value = (match[2] ?? '').trim()
    if (!/^(?:data:|blob:)/i.test(value)) {
      return {
        rule: 'url-external',
        reason: `禁止 url(${value.slice(0, 64)})：只允许 data: / blob: 内联资源，沙箱不允许任何外部资源`,
      }
    }
    match = URL_FUNCTION_PATTERN.exec(html)
  }
  return null
}

/**
 * 扫描整篇源码，返回**第一处**命中；没有命中返回 null。
 *
 * 只返回第一处：模型一次改一处比一次收到 17 条同源错误更容易收敛，
 * 而且这些规则彼此独立，第一处修掉后下一轮自然会暴露下一处。
 */
export function scanHtmlCardSource(html: string): HtmlCardScanHit | null {
  if (typeof html !== 'string' || html === '') return null
  for (const item of FORBIDDEN_TAG_RULES) {
    if (item.pattern.test(html)) return { rule: item.rule, reason: item.reason }
  }
  for (const item of FORBIDDEN_API_RULES) {
    if (item.pattern.test(html)) return { rule: item.rule, reason: item.reason }
  }
  return scanUrlFunctions(html)
}

/** 规则 id 全集，供门禁断言「设计文档列的越界写法一条不漏」。 */
export const HTMLCARD_SCAN_RULE_IDS: readonly string[] = [
  ...FORBIDDEN_TAG_RULES.map((item) => item.rule),
  ...FORBIDDEN_API_RULES.map((item) => item.rule),
  'url-external',
]
