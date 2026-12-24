/**
 * AgentPanel 的单行标题栏（从 AgentPanel.tsx 拆出的伴生模块）。
 *
 * 历史入口（最左固定）+ 可横向滚动的会话 tab 栏（中段）+ 新建 / 设置 / 折叠（最右固定）；
 * 历史列表浮窗挂在本行下方，由本组件按 showHistory 渲染，开关状态归 AgentPanel 持有。
 */
import type { RefObject } from 'react'
import { History, Plus, Settings2 } from 'lucide-react'
import type { AiSessionSummary } from '@/core/ai-types'
import { LeftDockCollapseButton, LeftDockLockButton } from '@/features/layout/public'
import { TM_UI, tmUI } from '@/shared/ui/controlStyles'
import AgentSessionTabs from '../components/AgentSessionTabs'
import SessionHistory from '../components/SessionHistory'

export interface AgentPanelHeaderProps {
  showHistory: boolean
  onToggleHistory: () => void
  historyTriggerRef: RefObject<HTMLButtonElement | null>
  summaries: AiSessionSummary[]
  tabIds: string[]
  activeSessionId: string | null
  onSelectTab: (id: string) => void
  onCloseTab: (id: string) => void
  onNewSession: () => void
  settingsOpen: boolean
  onToggleSettings: () => void
  onCloseHistory: () => void
}

export default function AgentPanelHeader({
  showHistory,
  onToggleHistory,
  historyTriggerRef,
  summaries,
  tabIds,
  activeSessionId,
  onSelectTab,
  onCloseTab,
  onNewSession,
  settingsOpen,
  onToggleSettings,
  onCloseHistory,
}: AgentPanelHeaderProps) {
  return (
    <div
      className="relative flex h-9 shrink-0 items-center gap-1 border-b border-[var(--color-border-light)] px-1.5"
      data-tm-ai-session-header=""
    >
      <button
        ref={historyTriggerRef}
        type="button"
        title="历史会话记录"
        aria-label="历史会话记录"
        aria-pressed={showHistory}
        onClick={onToggleHistory}
        className={tmUI(TM_UI.iconButton, 'relative')}
        data-tm-ai-session-toggle=""
      >
        <History className="h-4 w-4" />
        <span className={TM_UI.aiSessionCount} data-tm-ai-session-count="">{summaries.length}</span>
      </button>

      <AgentSessionTabs
        tabIds={tabIds}
        activeId={activeSessionId}
        summaries={summaries}
        onSelect={onSelectTab}
        onClose={onCloseTab}
      />

      <div className="flex shrink-0 items-center gap-0.5">
        <button type="button" title="新建会话" aria-label="新建会话" onClick={onNewSession} className={TM_UI.iconButton}>
          <Plus className="h-4 w-4" />
        </button>
        <button
          type="button"
          title={settingsOpen ? '关闭 AI 设置' : '打开 AI 设置'}
          aria-label="打开 AI 设置"
          aria-pressed={settingsOpen}
          onClick={onToggleSettings}
          className={TM_UI.iconButton}
          data-tm-ai-settings-toggle=""
        >
          <Settings2 className="h-4 w-4" />
        </button>
        {/* 删掉外壳冗余标题行后，本行就是左栏的新标题栏：锁定在左、折叠固定在最右边。 */}
        <LeftDockLockButton />
        <LeftDockCollapseButton />
      </div>

      {showHistory && <SessionHistory triggerRef={historyTriggerRef} onClose={onCloseHistory} />}
    </div>
  )
}
