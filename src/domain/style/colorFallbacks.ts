/**
 * 色值字面量的数据层唯一入口。
 *
 * 与 `verify-critical-regressions.mts` 的「色值字面量下沉到数据层」契约、
 * `src/styles/tokens.css` 的「唯一视觉色值真源」契约配套：
 *
 * - 界面**外观色**一律写 var(--color-*)，由 tokens.css 定义、随主题变化；
 * - 但原生 `<input type="color">` 与 Excalidraw 的 `appState.viewBackgroundColor`
 *   要求**真实 hex 字符串**，CSS 变量在这里不可用；
 * - 这类例外因此集中到本文件，UI 组件只引用常量，不再各写一份 hex。
 *
 * 本文件是 domain 层纯数据，无副作用、可被渲染层与主进程侧共享。
 */

/** 取色器 / 色值输入框的默认白色（与 documentMeta.ts 的文档取色器 fallback 同源）。 */
export const HEX_COLOR_INPUT_FALLBACK = '#ffffff'

/** 取色器占位提示使用大写，与输入框的 uppercase 展示一致。 */
export const HEX_COLOR_INPUT_PLACEHOLDER = HEX_COLOR_INPUT_FALLBACK.toUpperCase()

/** 颜色输入示例用的红色，与 EDGE_COLOR_PRESETS 中的红色预设一致。 */
export const HEX_COLOR_HINT_RED = '#e74c3c'

/** Excalidraw 场景缺省背景：必须是 hex，不能传 var()。 */
export const EXCALIDRAW_VIEW_BACKGROUND_FALLBACK = HEX_COLOR_INPUT_FALLBACK
