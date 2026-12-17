/**
 * 浮层「点外部 / Esc」判定的纯函数真源。
 *
 * 【为什么单独拆出来】判定本身与 React、DOM 监听生命周期无关，单独放一个零依赖模块，
 * 门禁脚本可以打包后直接跑用例；hook 只负责把判定挂到事件上，不再让每个浮层各自写一份
 * `contains` / `closest` 逻辑（这正是「点画布不关菜单」这类漏关问题的温床）。
 */

/**
 * 目标是否属于该浮层的交互范围。
 *
 * 两层：
 *  - `root` 的 DOM 子树（菜单本体、菜单内的输入框 / 按钮）；
 *  - `ownedSelectors` 命中的区域：与浮层同属一套交互、但必须 portal 到 body 的子树
 *    （例如菜单里打开的二级表情面板）。
 *
 * 注意：这里刻意不用 `instanceof`。事件目标可能来自 Shadow DOM / 合成事件，
 * 结构判定比原型链判定稳；同时纯函数用例可以在 Node 里用最小桩对象直接验证。
 */
export function isOverlayOwnedTarget(
  target: EventTarget | null,
  root: Element | null,
  ownedSelectors: readonly string[],
): boolean {
  if (!target) return false

  if (root) {
    const node = target as Node
    if (typeof (node as { nodeType?: unknown }).nodeType === 'number' && root.contains(node)) {
      return true
    }
  }

  const element = target as Element
  if (typeof element.closest !== 'function') return false
  return ownedSelectors.some((selector) => element.closest(selector) !== null)
}

/**
 * Esc 是否应让位给浮层内部的编辑控件。
 *
 * 内联改名 / 搜索框里的 Esc 代表「退出本次输入」，不是「关闭整个浮层」；
 * 交给控件自己处理完，第二次在非编辑区按 Esc 才关闭浮层。
 */
export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target) return false
  const element = target as HTMLElement
  if (element.isContentEditable) return true
  if (typeof element.closest === 'function' && element.closest('[contenteditable="true"]') !== null) {
    return true
  }
  return element.tagName === 'INPUT' || element.tagName === 'TEXTAREA' || element.tagName === 'SELECT'
}
