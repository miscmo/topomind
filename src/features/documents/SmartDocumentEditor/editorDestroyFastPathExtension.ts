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
 * 这里在原型上套一层 `destroy`：先看运行时是否真的存在布尔型 `mounted` 字段，
 * 是则把它置为 false，让 `destroy()` 走「直接从父节点摘除 DOM」的分支，再照常执行
 * `docView.destroy()` 释放全部 node view。补丁只在加载时安装一次、不向实例加任何
 * 新属性（避免改变 EditorView 的隐藏类影响挂载性能）；若版本升级移除 `mounted`
 * 字段则自动退回原生行为，不影响功能。
 */
let installed = false

function installFastDestroyPatch(): void {
  if (installed) return
  installed = true
  const proto = EditorView.prototype as unknown as { destroy?: () => void }
  if (typeof proto.destroy !== 'function') return
  const originalDestroy = proto.destroy
  proto.destroy = function destroyWithoutRedecorate(this: { mounted?: unknown }) {
    if (typeof this.mounted === 'boolean' && this.mounted) {
      this.mounted = false
    }
    return originalDestroy.call(this)
  }
}

installFastDestroyPatch()

export const editorDestroyFastPathExtension = createExtension(() => ({
  key: 'topomind-editor-destroy-fast-path',
  prosemirrorPlugins: [],
}))
