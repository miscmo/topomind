/**
 * HTML 卡片源码面板的状态源（全局单例，面板组件挂在 App.tsx）。
 *
 * 面板是**只读**的：能看 `html` / `summary` / 历史快照，能点回滚，但**没有任何可编辑
 * 控件**。卡片源码只能由模型整篇写入 —— 用户手改会让「模型产出」这件事失去意义，
 * 也会让 AI 通道的摘要、审计与回滚基线全部失真（见设计文档 §2 决策 #2，以及
 * 2026-12-15 的用户决策「只读查看 + 回滚，不给改」）。
 *
 * 做成独立 store 而不是挂在 GraphPage 上，理由与 contextMenuStore 相同：面板开关
 * 不该让整页参与 reconciliation。
 */
import { create } from 'zustand'

export interface HtmlCardSourcePanelTarget {
  nodeId: string
  documentId: string
  cardPath: string
  title: string
}

interface HtmlCardSourcePanelState {
  target: HtmlCardSourcePanelTarget | null
  open: (target: HtmlCardSourcePanelTarget) => void
  close: () => void
}

export const useHtmlCardSourcePanelStore = create<HtmlCardSourcePanelState>((set) => ({
  target: null,
  open: (target) => set({ target }),
  close: () => set({ target: null }),
}))
