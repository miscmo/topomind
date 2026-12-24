import { createExtension } from '@blocknote/core'
import { EditorView } from '@tiptap/pm/view'

/**
 * 编辑器卸载加速：跳过 ProseMirror 销毁时无用的整篇 DOM 重绘。
 *
 * `EditorView.destroy()` 在视图处于 mounted 状态时会先执行
 * `this.docView.update(this.state.doc, [], viewDecorations(this), this)`：
 * 以「空 outerDeco」把整篇文档每个节点的装饰属性/类名逐个撤销（`removeAttribute` /
 * `classList.remove`），紧接着下一行 `this.dom.textContent = ""` 又把 DOM 全部清空——
 * 前一步的结果完全被丢弃。116KB / 550 块的文档实测这段重绘单次 90~100ms，
 * 每次切换文档、收起右栏或离开房间都会触发，是最常见的卸载长任务。
 *
 * 这里在原型上套一层 `destroy`：检查运行时是否真的存在布尔型 `mounted` 字段与
 * `docView.update`，存在时仅在 `destroy` 期间把 `docView.update` 临时替换为一个
 * 返回 `true` 的空操作，让原生 `destroy()` 照常执行 `this.dom.textContent = ""`
 * 与 `docView.destroy()`，结束后在 `finally` 里恢复 `docView.update`。
 * 返回值必须为 `true`：`EditorView.updateStateInner` 用 `!this.docView.update(...)`
 * 判定更新失败，返回 undefined 会触发整棵 docView 销毁重建；销毁期间若有插件
 * view.destroy 派发事务（如块时间戳落盘），就会在销毁流程中重建 node view。
 *
 * 注意：不能通过把 `mounted` 置为 false 来走 `removeChild(this.dom)` 分支——
 * ProseMirror 挂载时 tiptap 传入 `{ mount: el }`，`this.dom` 就是 React 渲染并持有的
 * `ContentEditableElement` div。把它从父节点摘除后，React 19 StrictMode 开发态模拟
 * 卸载/重挂时只会以同一个已游离节点重调 ref，新 EditorView 会把 docView 建在游离
 * 节点里，`.bn-container` 永久为空、编辑器整体空白。
 * 补丁只在加载时安装一次、不向实例加任何新属性（避免改变 EditorView 的隐藏类影响
 * 挂载性能）；若版本升级移除 `mounted` 字段则自动退回原生行为，不影响功能。
 */
let installed = false

interface DestroyableView {
  mounted?: unknown
  docView?: { update?: (...args: unknown[]) => unknown } | null
}

function installFastDestroyPatch(): void {
  if (installed) return
  installed = true
  const proto = EditorView.prototype as unknown as { destroy?: () => void }
  if (typeof proto.destroy !== 'function') return
  const originalDestroy = proto.destroy
  proto.destroy = function destroyWithoutRedecorate(this: DestroyableView) {
    const docView = this.docView
    if (
      typeof this.mounted === 'boolean' &&
      this.mounted &&
      docView &&
      typeof docView.update === 'function'
    ) {
      const hadOwnUpdate = Object.prototype.hasOwnProperty.call(docView, 'update')
      const originalUpdate = docView.update
      // 必须返回 true：updateStateInner 把 falsy 当成更新失败并销毁重建 docView。
      docView.update = () => true
      try {
        return originalDestroy.call(this)
      } finally {
        if (hadOwnUpdate) {
          docView.update = originalUpdate
        } else {
          delete docView.update
        }
      }
    }
    return originalDestroy.call(this)
  }
}

installFastDestroyPatch()

export const editorDestroyFastPathExtension = createExtension(() => ({
  key: 'topomind-editor-destroy-fast-path',
  prosemirrorPlugins: [],
}))
