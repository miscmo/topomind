/**
 * 画布删除快捷键（Backspace / Delete）：选中连线直接删、选中节点走既有确认弹窗。
 *
 * 【为什么不在 GraphCanvas 里注册】删除节点需要二次确认与批量确认 + toast，
 * 那是页面层 useNodeActions 的职责（confirmAndStore / recordStep 都在那里）；
 * 画布模型只负责手势与节点变更，拿不到这些页面动作。注册位置放在这里仍用
 * scope:'canvas'，所以「焦点必须在画布内」由 useShortcut 的 scope 判定兜住。
 *
 * 【为什么菜单上写着 Backspace 却一直没反应】GraphCanvas 显式 deleteKeyCode={null}
 * 关掉了 xyflow 内置键盘删除，手写的 onEdgesChange 也没接线，这条快捷键整个缺席。
 */
import { useShortcut } from '../../../../hooks/useShortcut'
import { isEditableEventTarget } from '../../../../shared/ui/overlayDismissTarget'
import { getOverlayStack } from '../../../../shared/ui/overlayStack'
import { useConfirmStore } from '../../../../shared/ui/ConfirmModal/confirmStore'
import { isActiveCanvasReadOnly } from '../../../../stores/canvasReadOnlyStore'
import { useGraphStoreApi } from '../../../../stores/graphStore'
import { useGraphUiStore } from '../../../../stores/graphUiStore'
import { tabStore } from '../../../../stores/tabs/tabStore'
import {
  resolveCanvasDeleteTarget,
  shouldBlockCanvasDeleteShortcut,
} from './deleteShortcutGuards'

export interface CanvasDeleteShortcutActions {
  /** 与右键菜单「删除连线」、连线工具栏删除按钮同一条链路（graph.deleteEdge） */
  handleEdgeDelete: (edgeId: string) => void | Promise<unknown>
  /** 单节点删除：弹「删除节点」确认框后走 deleteChildNode */
  handleDelete: (nodeId: string) => void | Promise<unknown>
  /** 多选批量删除：一次确认 + 批量回收站 */
  handleDeleteSelection: (nodeIds: readonly string[]) => void | Promise<unknown>
}

export function useCanvasDeleteShortcut(
  tabId: string,
  actions: CanvasDeleteShortcutActions,
): void {
  const graphStoreApi = useGraphStoreApi()
  const { handleEdgeDelete, handleDelete, handleDeleteSelection } = actions

  useShortcut(['Backspace', 'Delete'], (event) => {
    // 所有知识库标签页常驻挂载：只让当前活跃标签页响应，避免切页后误删。
    if (tabStore.getState().activeTabId !== tabId) return
    // 只读期不弹注定失败的确认框（写闸门也会拦，这里省掉交互噪音）。
    if (isActiveCanvasReadOnly()) return

    // 焦点守卫：输入类控件 / 画布外 / 活跃白板容器 / 浮层栈 / 确认框任一命中即让位。
    // useShortcut 已默认跳过可编辑目标，这里显式再判一次并覆盖浮层等场景，
    // 保证「在输入框按退格」「菜单开着按退格」不会删掉画布对象。
    if (shouldBlockCanvasDeleteShortcut({
      editableTarget: isEditableEventTarget(event.target),
      outsideCanvasScope: !(event.target instanceof Element
        && event.target.closest('[data-shortcut-scope="canvas"]') !== null),
      activeContainerSurface: document.querySelector('[data-tm-container-surface="active"]') !== null,
      overlayOpen: getOverlayStack().length > 0,
      confirmDialogOpen: useConfirmStore.getState().visible,
    })) return

    const store = graphStoreApi.getState()
    const target = resolveCanvasDeleteTarget({
      selectedEdgeId: useGraphUiStore.getState().selectedEdgeId,
      edgeExists: (edgeId) => store.edgesMap.has(edgeId),
      selectedNodeIds: store.selectedNodeIds,
    })
    if (target.kind === 'none') return

    // 只有真正要执行时才 preventDefault：没选中任何东西时不抢退格键。
    event.preventDefault()
    if (target.kind === 'edge') {
      // 删边后同步清掉 UI 层的选中 id，右栏样式面板不会停留在已不存在的连线上。
      useGraphUiStore.getState().setSelectedEdgeId(null)
      void handleEdgeDelete(target.edgeId)
      return
    }
    if (target.nodeIds.length === 1) {
      void handleDelete(target.nodeIds[0])
      return
    }
    void handleDeleteSelection(target.nodeIds)
  }, { scope: 'canvas', preventDefault: false })
}
