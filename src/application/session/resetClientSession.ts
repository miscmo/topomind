/**
 * 客户端会话重置（工作目录切换 / 退出时清空各 store 的内存镜像）。
 *
 * 位置说明：这是「组合层用例」—— 需要同时认识 stores / features / plugins 的 store，
 * 因此归 `application`（组合层），不得放回 `core`（基础设施层禁止反向依赖上层）。
 */
import { tabStore } from '@/stores/tabs/tabStore'
import { useMonitorStore } from '@/plugins/public/monitorStore'
import { useGraphUiStore } from '@/stores/graphUiStore'
import { useRightPanelStore } from '@/stores/rightPanelStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useAgentSessionListStore } from '@/features/ai-agent/model/agentSessionListStore'
import { useAiModelStore } from '@/features/ai-agent/model/aiModelStore'
import { useAgentMemoryStore } from '@/features/ai-agent/model/agentMemoryStore'
import { useAgentFeedbackStore } from '@/features/ai-agent/model/agentFeedbackStore'

export function resetClientSession() {
  useMonitorStore.getState().reset()
  tabStore.getState().reset()
  tabStore.getState().initHomeTab()
  useWorkspaceStore.getState().resetWorkspace()
  useRightPanelStore.getState().resetRightPanel()
  useGraphUiStore.getState().resetGraphUi()
  // P4-S：历史会话按工作目录隔离，切换 / 退出时清空内存镜像与在途写盘。
  useAgentSessionListStore.getState().resetForWorkspace()
  // P5：模型列表 / 默认 id 也按工作目录隔离，切换后由各视图的 loaded 依赖自动重拉。
  useAiModelStore.getState().resetForWorkspace()
  // P1-5：跨会话记忆同样按工作目录隔离，切换后必须重读，否则会把上一份记忆带进新工作区。
  useAgentMemoryStore.getState().resetForWorkspace()
  // P2-1：回答反馈同样按工作目录隔离，切换后必须重读。
  useAgentFeedbackStore.getState().resetForWorkspace()
}
