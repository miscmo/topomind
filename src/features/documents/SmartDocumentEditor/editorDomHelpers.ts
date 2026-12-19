/**
 * 代码块 DOM 事件的块定位辅助：容器 / 块 id / 当前语言 / 代码文本读取。
 *
 * 全部是纯 DOM 查询（不碰 ProseMirror 状态），供 SmartDocumentEditor 的代码块
 * 悬停工具条事件回调使用；选择器与属性名与 BlockNote 渲染的 DOM 结构一一对应。
 */
import { customCodeBlockOptions } from './components/CustomCodeBlock'

export function getCodeBlockContainer(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null
  return target.closest('.bn-block-content[data-content-type="codeBlock"]')
}

export function getCodeBlockId(element: HTMLElement): string | null {
  return element.closest('[data-node-type="blockContainer"][data-id], [data-node-type="blockOuter"][data-id]')?.getAttribute('data-id') ?? null
}

export function getCodeBlockLanguage(element: HTMLElement): string {
  const select = element.querySelector('select')
  return select instanceof HTMLSelectElement ? select.value : (customCodeBlockOptions.defaultLanguage ?? 'text')
}

export function getCodeBlockText(element: HTMLElement): string {
  const code = element.querySelector('code')
  return code?.textContent ?? ''
}
