import { createExtension, getBlockInfoWithManualOffset } from '@blocknote/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { isMathEditing } from './mathEditSession'

/**
 * 块「最后修改时间」——只负责**记录**，不负责展示。
 *
 * 存储：块属性（BlockNote 的 block props 落在块内容节点上），随文档持久化，块删除即消失。
 * 展示：由编辑器底部状态栏读取「当前选中块」的属性来渲染（见 DocumentStatusBar），
 *       因此代码块 / 图片块 / 分栏等任何块类型都能一致地显示，不再依赖块内布局。
 *
 * 值为 epoch 毫秒；0 表示从未记录（本功能上线前创建的块）。
 *
 * ⚠️ 写入时机：绝不能在用户输入过程中同步写入。
 *    写入需要 `setNodeMarkup` 修改块属性，它会用 ReplaceStep 替换块内容节点，并触发
 *    BlockNote 重建该块的 nodeView DOM。若每敲一个字符就重建一次，会偶发打断浏览器的
 *    连续输入状态和光标，导致 markdown 输入规则（如输入 "- " 自动转列表）匹配失败，
 *    表现为「有时候不生效」。Tiptap 的 input rule 在 `view.composing` 为真时也会直接
 *    跳过（见 @tiptap/core 的 run()），二者叠加使问题更隐蔽。
 *
 *    因此这里改为：**打字过程中只把脏块 id 记进 pending 集合，完全不改动文档**；
 *    停止输入 FLUSH_DELAY 毫秒后（或失焦、组件卸载时）再统一批量写入一次。
 */

const blockLastModifiedPluginKey = new PluginKey('topomind-block-last-modified')

/** 停止输入后多久统一写入时间戳（毫秒）。 */
const FLUSH_DELAY = 1000

/** 因「正在编辑公式」/ IME 组合未结束而推迟写入的上限（毫秒）；超过后照常写入。 */
const MAX_POSTPONE_MS = 30_000

/**
 * 单帧最多写入的块数。粘贴/导入大文档后一次 flush 可能命中 500+ 块，
 * 单事务替换全部块实测要 210~240ms 的主线程长任务；按块分批写入，
 * 每批之间让出事件循环，单帧耗时降到 30ms 量级。
 */
const FLUSH_BATCH_SIZE = 64

/**
 * 编辑会话状态一律放在 extension factory 内（见下方 isComposing / composingStartedAt）：
 * 模块级变量会被同时挂载的多个编辑器实例（右栏主编辑器、引用只读预览、
 * 容器全屏编辑器）共享，一个实例的组合输入会阻塞其它实例的时间戳写入。
 */

/** 一个块中承载 props 的节点（时间戳读写的目标） */
type PropsNodeTarget = {
  /** props 节点在文档中的起始位置 */
  pos: number
  node: PMNode
  /** 所属块的 id（blockContainer 属性）。延迟写入时靠它在最新文档里重新定位块。 */
  blockId: string | null
}

/**
 * 解析一个块节点中承载 props 的节点。
 * blockContainer 只有 id，属性在其 blockContent 子节点上；
 * column / columnList 这类容器块没有 lastModified 属性，返回 null 以跳过。
 */
function resolvePropsNode(node: PMNode, pos: number): PropsNodeTarget | null {
  try {
    const info = getBlockInfoWithManualOffset(node, pos)
    const propsNode = info.isBlockContainer ? info.blockContent : info.bnBlock
    if (!propsNode || !('lastModified' in propsNode.node.attrs)) {
      return null
    }
    const rawId = (info.bnBlock.node.attrs as Record<string, unknown>).id
    return {
      pos: propsNode.beforePos,
      node: propsNode.node,
      blockId: typeof rawId === 'string' ? rawId : null,
    }
  } catch {
    // 结构异常的节点直接跳过，不影响编辑
    return null
  }
}

/**
 * 收集与 [from, to] 相交的块。
 * 父子块会同时命中（范围包含子块时），只保留最内层——
 * 编辑子块不该顺带刷新父块的时间戳。
 */
function collectBlocksInRange(doc: PMNode, from: number, to: number): PropsNodeTarget[] {
  const candidates: { start: number; end: number; target: PropsNodeTarget }[] = []

  doc.descendants((node, pos) => {
    if (!node.type.isInGroup('bnBlock')) {
      return true
    }
    const end = pos + node.nodeSize
    if (end >= from && pos <= to) {
      const target = resolvePropsNode(node, pos)
      if (target) {
        candidates.push({ start: pos, end, target })
      }
    }
    return true
  })

  // doc.descendants 是前序遍历：候选区间按 start 升序、祖先先于后代出现。
  // 祖先后面紧跟的第一个候选必然落在它内部（若它包含任何候选），因此只需看下一项
  // 就能判定它是否为最内层——把 O(k²) 的 filter + some 改成一次线性扫描。
  const leaves: PropsNodeTarget[] = []
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]
    const next = candidates[i + 1]
    if (next && next.start >= candidate.start && next.end <= candidate.end) {
      continue
    }
    leaves.push(candidate.target)
  }
  return leaves
}

export const blockLastModifiedExtension = createExtension(({ editor }) => {
  /** 等待写入时间戳的块 id */
  const pendingBlockIds = new Set<string>()
  let pmView: EditorView | null = null
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  /** 分批写入时尚未处理的块 id（在下一帧用最新文档重新定位，防止期间编辑导致位置漂移） */
  let queuedBlockIds: Set<string> | null = null
  let chunkTimer: ReturnType<typeof setTimeout> | null = null
  /** 首次因「正在编辑公式」而推迟的时刻；超过上限后强制写入，避免时间戳永久不落盘 */
  let postponeStartedAt: number | null = null
  /** IME 组合态：每个 editor 实例独立，组合中不写时间戳，避免改动块 DOM 打断中文输入。 */
  let isComposing = false
  /** 首次因组合态推迟写入的时刻；compositionend 丢失时给 flush 一个兜底出口。 */
  let composingStartedAt: number | null = null

  function clearTimer() {
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
  }

  function clearChunkTimer() {
    if (chunkTimer !== null) {
      clearTimeout(chunkTimer)
      chunkTimer = null
    }
  }

  function scheduleFlush(delay: number = FLUSH_DELAY) {
    clearTimer()
    flushTimer = setTimeout(() => {
      flushTimer = null
      flush()
    }, delay)
  }

  /** 把给定 id 集合中仍在当前文档里的块写入时间戳；返回本批之后剩余的待写目标。 */
  function writeBlocksByIds(view: EditorView, ids: Set<string>, limit: number): PropsNodeTarget[] {
    const now = Date.now()
    const targets = collectBlocksInRange(view.state.doc, 0, view.state.doc.content.size)
      .filter((target) => target.blockId !== null && ids.has(target.blockId))
      .sort((a, b) => b.pos - a.pos)
    if (targets.length === 0) {
      return []
    }
    const batch = targets.slice(0, limit)
    const tr = view.state.tr
    let changed = false
    const blockSpecs = editor.schema.blockSpecs as unknown as Record<string, { config?: { propSchema?: Record<string, unknown> } }>
    for (const target of batch) {
      const node = tr.doc.nodeAt(target.pos)
      if (!node) {
        continue
      }
      // 防御：仅当该节点类型在编辑器 schema 的 propSchema 中确实含 lastModified 时才写入，
      // 避免把 lastModified 写进 propSchema 不含它的节点（如 column/columnList），导致渲染时
      // props 与 propSchema 不一致而崩编辑器。
      const spec = blockSpecs?.[node.type.name]
      if (!spec?.config?.propSchema?.lastModified) {
        continue
      }
      if (node.attrs.lastModified === now) {
        continue
      }
      tr.setNodeMarkup(target.pos, undefined, { ...node.attrs, lastModified: now })
      changed = true
    }

    if (changed) {
      // 时间戳属于元数据：不进撤销栈，否则撤销时会被单独回滚、打断内容撤销
      tr.setMeta('addToHistory', false)
      // 标记为自己产生的事务，appendTransaction 不再重复收集，避免无限循环
      tr.setMeta(blockLastModifiedPluginKey, { skip: true })
      view.dispatch(tr)
    }
    return targets.slice(limit)
  }

  /** 继续处理上一批剩下的块；期间若进入组合/公式编辑或只读，把剩余 id 退回 pending。 */
  function drainQueuedBlocks() {
    chunkTimer = null
    const ids = queuedBlockIds
    queuedBlockIds = null
    if (!ids || ids.size === 0 || !pmView) {
      return
    }
    if (isComposing || isMathEditing() || !editor.isEditable) {
      for (const id of ids) pendingBlockIds.add(id)
      scheduleFlush()
      return
    }
    const rest = writeBlocksByIds(pmView, ids, FLUSH_BATCH_SIZE)
    if (rest.length === 0) {
      return
    }
    queuedBlockIds = new Set<string>()
    for (const target of rest) {
      if (target.blockId) queuedBlockIds.add(target.blockId)
    }
    chunkTimer = setTimeout(drainQueuedBlocks, 0)
  }

  /** 把 pending 的块统一写入当前时间戳；sync=true 时必须一次写完（如编辑器卸载前）。 */
  function flush(sync = false) {
    clearTimer()
    clearChunkTimer()
    const mergedIds = new Set<string>(pendingBlockIds)
    if (queuedBlockIds) {
      for (const id of queuedBlockIds) mergedIds.add(id)
      queuedBlockIds = null
    }
    if (mergedIds.size === 0 || !pmView) {
      pendingBlockIds.clear()
      return
    }
    // 推迟写入时把本轮合并后的 id 全部放回 pending，等下次调度窗口再写
    const postpone = () => {
      pendingBlockIds.clear()
      for (const id of mergedIds) pendingBlockIds.add(id)
      scheduleFlush()
    }
    // 组合输入进行中：推迟到组合结束后再写，避免打断中文输入。
    // compositionend 在切窗口 / 切标签 / 焦点被抢时可能不派发，若这里无条件
    // scheduleFlush，flush 会每秒重试且时间戳永不落盘；超时后照常写入。
    // sync（卸载前同步落盘）必须跳过所有推迟分支：编辑器即将销毁，没有下次调度窗口。
    if (!sync) {
      if (isComposing) {
        const startedAt = composingStartedAt ?? Date.now()
        composingStartedAt = startedAt
        if (Date.now() - startedAt < MAX_POSTPONE_MS) {
          postpone()
          return
        }
        isComposing = false
      }
      composingStartedAt = null
      // 正在编辑公式：写入会让行内/块级公式的节点视图重建，输入框连同草稿一起
      // 消失（焦点也会掉回正文，后续输入会写进错误的位置）。推迟到编辑结束后。
      if (isMathEditing()) {
        const startedAt = postponeStartedAt ?? Date.now()
        postponeStartedAt = startedAt
        // 编辑会话异常没有结束时（极端情况）不能一直不写，超过上限就照常写入
        if (Date.now() - startedAt < MAX_POSTPONE_MS) {
          postpone()
          return
        }
      }
      postponeStartedAt = null
      // 变为只读时丢弃待写入项，避免反复重试
      if (!editor.isEditable) {
        pendingBlockIds.clear()
        return
      }
    }

    pendingBlockIds.clear()
    const view = pmView
    if (sync) {
      // 卸载等必须立即落盘的路径：不分批，一次写完
      writeBlocksByIds(view, mergedIds, Number.POSITIVE_INFINITY)
      return
    }
    const rest = writeBlocksByIds(view, mergedIds, FLUSH_BATCH_SIZE)
    if (rest.length === 0) {
      return
    }
    queuedBlockIds = new Set<string>()
    for (const target of rest) {
      if (target.blockId) queuedBlockIds.add(target.blockId)
    }
    chunkTimer = setTimeout(drainQueuedBlocks, 0)
  }

  return {
    key: 'topomind-block-last-modified',
    prosemirrorPlugins: [
      new Plugin({
        key: blockLastModifiedPluginKey,
        view(editorView) {
          pmView = editorView
          return {
            destroy() {
              try {
                // 卸载前尽力把待写入的时间戳落盘（剩余项已无法分帧，同步一次写完）
                flush(true)
              } catch {
                // 视图正在销毁，忽略
              }
              clearTimer()
              clearChunkTimer()
              queuedBlockIds = null
              pmView = null
            },
          }
        },
        props: {
          handleDOMEvents: {
            // 输入法组合开始/结束：标记实例级 isComposing，供 flush 推迟时间戳写入
            compositionstart: () => {
              isComposing = true
              composingStartedAt = Date.now()
              return false
            },
            compositionend: () => {
              isComposing = false
              composingStartedAt = null
              scheduleFlush()
              return false
            },
            // 失焦时立刻写入，避免用户直接切走/关闭导致时间戳丢失
            blur: () => {
              scheduleFlush(0)
              return false
            },
          },
        },
        appendTransaction(transactions, _oldState, newState) {
          if (!editor.isEditable) {
            return null
          }
          // 自己产生的时间戳事务不再处理，避免无限递归
          if (transactions.some((tr) => tr.getMeta(blockLastModifiedPluginKey))) {
            return null
          }
          if (!transactions.some((tr) => tr.docChanged)) {
            return null
          }

          // 用户又有新编辑：暂停分帧写入，把剩余块退回 pending，等再次空闲后统一写，
          // 避免 setNodeMarkup 重建块 DOM 打断连续输入或 markdown 输入规则。
          if (queuedBlockIds) {
            clearChunkTimer()
            for (const id of queuedBlockIds) pendingBlockIds.add(id)
            queuedBlockIds = null
          }

          const targets = new Map<number, PropsNodeTarget>()
          for (const tr of transactions) {
            if (!tr.docChanged) {
              continue
            }
            tr.steps.forEach((step, index) => {
              // 后续 step 会再次改变位置，需要把范围映射到最终文档
              const rest = tr.mapping.slice(index + 1)
              step.getMap().forEach((_oldStart, _oldEnd, newStart, newEnd) => {
                const from = rest.map(newStart, -1)
                const to = rest.map(newEnd, 1)
                collectBlocksInRange(newState.doc, from, to).forEach((target) => {
                  targets.set(target.pos, target)
                })
              })
            })
          }

          let hasPending = false
          for (const target of targets.values()) {
            if (target.blockId) {
              pendingBlockIds.add(target.blockId)
              hasPending = true
            }
          }

          if (hasPending) {
            scheduleFlush()
          }

          // 关键：输入过程中绝不改动文档，交给 flush 在停止输入后统一写入，
          // 避免 setNodeMarkup 重建块 DOM 打断连续输入与 markdown 输入规则。
          return null
        },
      }),
    ],
  }
})
