/**
 * 左栏「画布设置」页面（2026-11-25）。
 *
 * 目标：把散在全局设置页与画布状态抽屉里的画布配置收口到画布就地可调的一页。
 *
 * 【2026-12-18 重构】顶部固定控制条 + 标签页分组：
 *  - 控制条（面板透明度 / 分组标签 / 折叠入口）是面板根的直接子项、在滚动区之外，
 *    因此滚动内容时恒固定；折叠按钮从首个分区挪进控制条，仍只有一份 collapsed 状态。
 *  - 三个标签页按设置模块分组：画布 / 节点 / 连线。切换只改 display，所有分区 DOM
 *    常驻（稳定语义选择器与 GUI 程序化点击不依赖可见性），单个模块尽量一屏内看完。
 *  - 分区不再各自折叠：标签页已完成分组，避免「标签 + 折叠」两层嵌套；每个分区是
 *    一张紧凑卡片，标题行只做分段标识 + 一句用途提示。
 *
 * 布局契约：
 *  - 页面本体由 NodeTreePanel 外壳承载（标题栏 / 可拖宽度 / 让位变量都在外壳），
 *    三页共用一个宽度，内容全部 w-full / min-w-0 自适应，不碰画布几何；
 *  - 各分区的数据源互不重叠：视图 = roomProfiles，
 *    画布编辑 = 工作区 _config.json 的连线手柄配置，
 *    节点样式模板 / 选中节点 = 全局模板库（P2），
 *    连线样式与关系 = 工作区 _config.json（StyleSection 的连线两个 Tab）。
 *  - 【P4】节点外观不再有任何逐节点 / 批量覆盖入口，统一由模板管理；
 *    连线样式与连线关系保持原位不动。
 */
import { memo, useCallback, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { Crosshair, Eye, GitBranch, LayoutGrid, Move, Palette, Square, SquarePlus, type LucideIcon } from 'lucide-react'
import { useGraphUiStore } from '@/stores/graphUiStore'
import { useStorage } from '@/core/storage'
import { TM_UI, tmUI } from '@/shared/ui/controlStyles'
import { LeftDockCollapseButton, LeftDockLockButton } from '@/features/layout/public'
import { LEFT_DOCK_MIN_OPACITY, useNodeTreePanelStore } from '@/stores/nodeTreePanelStore'
import StyleSection from '@/features/right-panel/components/StyleTab/StyleSection'
import CanvasViewSettings from './CanvasViewSettings'
import CanvasNodeTemplateSettings from './CanvasNodeTemplateSettings'
import CanvasGroupStyleSettings from './CanvasGroupStyleSettings'
import CanvasSelectedNodeSettings from './CanvasSelectedNodeSettings'
import CanvasGridSettings from './CanvasGridSettings'
import CanvasCellShiftSettings from './CanvasCellShiftSettings'
import CanvasNewNodeSizeSettings from './CanvasNewNodeSizeSettings'

type SectionId = 'view' | 'templates' | 'groupStyle' | 'selectedNodes' | 'editing' | 'grid' | 'cellShift' | 'newNode' | 'style'
type SettingsTabId = 'canvas' | 'nodes' | 'edges'

const TAB_DEFS: ReadonlyArray<{ id: SettingsTabId; label: string; icon: LucideIcon }> = [
  { id: 'canvas', label: '画布', icon: LayoutGrid },
  { id: 'nodes', label: '节点', icon: Square },
  { id: 'edges', label: '连线', icon: GitBranch },
]
const OPACITY_STEP = 5

interface SettingsSectionProps {
  id: SectionId
  title: string
  icon: LucideIcon
  /** 标题行右侧的一句用途提示，帮助快速定位设置项。 */
  hint?: string
  children: ReactNode
}

/** 扁平分区卡片：标题只做分段标识，内容恒渲染，不再有第二层折叠交互。 */
function SettingsSection({ id, title, icon: Icon, hint, children }: SettingsSectionProps) {
  return (
    <section
      data-tm-canvas-settings-section={id}
      className={TM_UI.settingsSection}
    >
      <div className="flex items-center gap-1.5 px-3 pt-2 pb-1">
        <Icon className={`${TM_UI.iconSm} text-[color:var(--color-accent)]`} aria-hidden="true" />
        <span className="shrink-0 font-medium text-[color:var(--color-text-primary)]" style={{ fontSize: 'var(--font-size-base)' }}>{title}</span>
        {hint && <span className={tmUI(TM_UI.hint, 'ml-auto min-w-0 truncate')}>{hint}</span>}
      </div>
      <div className="px-3 pb-3 pt-0.5">{children}</div>
    </section>
  )
}

interface ControlPanelProps {
  opacity: number
  onOpacityChange: (next: number) => void
  activeTab: SettingsTabId
  onTabChange: (next: SettingsTabId) => void
  /** 左栏唯一折叠入口，落在控制条首行最右。 */
  trailing: ReactNode
}

/** 固定控制条：位于滚动区之外，滚动设置内容时不会移出屏幕。 */
function CanvasSettingsControlPanel({ opacity, onOpacityChange, activeTab, onTabChange, trailing }: ControlPanelProps) {
  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    const ids = TAB_DEFS.map((tab) => tab.id)
    const current = ids.indexOf(activeTab)
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? ids.length - 1
        : (current + (event.key === 'ArrowRight' ? 1 : -1) + ids.length) % ids.length
    event.preventDefault()
    onTabChange(ids[next])
    event.currentTarget.querySelector<HTMLElement>(`[data-tm-canvas-settings-tab="${ids[next]}"]`)?.focus()
  }

  return (
    <div data-tm-canvas-settings-control="" className="shrink-0 border-b border-[var(--color-border-light)]">
      <div className="flex items-center gap-2 px-3 py-1.5">
        <span className={tmUI(TM_UI.label, 'shrink-0')}>面板</span>
        <input
          type="range"
          min={LEFT_DOCK_MIN_OPACITY}
          max={100}
          step={OPACITY_STEP}
          value={opacity}
          onChange={(event) => onOpacityChange(Number(event.target.value))}
          data-tm-canvas-settings-opacity=""
          data-tm-canvas-settings-opacity-value={opacity}
          aria-label="面板透明度"
          title="调整面板背板透明度"
          className={tmUI(TM_UI.settingsSlider, 'min-w-0 flex-1')}
        />
        <span className={tmUI(TM_UI.hint, 'w-9 shrink-0 text-right')}>{opacity}%</span>
        <div className="flex shrink-0 items-center gap-0.5">
          <LeftDockLockButton />
          {trailing}
        </div>
      </div>
      <div
        role="tablist"
        aria-label="画布设置分组"
        className={tmUI(TM_UI.settingsTabs, 'px-2 pb-1.5')}
        onKeyDown={handleTabKeyDown}
      >
        {TAB_DEFS.map((tab) => {
          const Icon = tab.icon
          const active = tab.id === activeTab
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              data-tm-canvas-settings-tab={tab.id}
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              onClick={() => onTabChange(tab.id)}
              className={active ? TM_UI.settingsTabActive : TM_UI.settingsTab}
            >
              <Icon className={TM_UI.settingsTabIcon} aria-hidden="true" />
              <span>{tab.label}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

/** 画布编辑：节点连线手柄写工作区 _config.json（与图型 / 关系标签同源），缺省开启。 */
function CanvasEditingSettings() {
  const connectHandlesEnabled = useGraphUiStore((s) => s.nodeConnectHandlesEnabled !== false)
  const setConnectHandlesEnabled = useGraphUiStore((s) => s.setNodeConnectHandlesEnabled)
  const storage = useStorage()
  const [connectHandlesError, setConnectHandlesError] = useState('')

  const toggleConnectHandles = (next: boolean) => {
    setConnectHandlesEnabled(next)
    setConnectHandlesError('')
    void storage.writeConfig({ nodeConnectHandlesEnabled: next }).catch((error) => {
      // 写盘失败就回滚运行时，避免「界面关了、刷新又开回来」。
      setConnectHandlesEnabled(!next)
      setConnectHandlesError(error instanceof Error ? error.message : String(error))
    })
  }

  return (
    <div className="flex flex-col gap-2">
      <div
        data-tm-canvas-connect-handles=""
        data-tm-canvas-connect-handles-state={connectHandlesEnabled ? 'on' : 'off'}
        className="flex items-center justify-between gap-3"
      >
        <div className="min-w-0 tm-label">节点连线手柄</div>
        <div className="flex shrink-0 gap-1">
          <button
            type="button"
            data-tm-canvas-connect-handles-on=""
            aria-pressed={connectHandlesEnabled}
            onClick={() => toggleConnectHandles(true)}
            className={connectHandlesEnabled ? TM_UI.buttonActive : TM_UI.button}
          >开启</button>
          <button
            type="button"
            data-tm-canvas-connect-handles-off=""
            aria-pressed={!connectHandlesEnabled}
            onClick={() => toggleConnectHandles(false)}
            className={!connectHandlesEnabled ? TM_UI.buttonActive : TM_UI.button}
          >关闭</button>
        </div>
      </div>
      {connectHandlesError && (
        <div data-tm-canvas-connect-handles-error="" className="tm-hint text-[color:var(--color-danger)]">
          连线手柄设置保存失败：{connectHandlesError}
        </div>
      )}
    </div>
  )
}

export default memo(function CanvasSettingsPanel({ tabId }: { tabId: string }) {
  // 分组状态只在本页生命周期内有效，不落盘；背板透明度落在左栏偏好 store。
  const [activeTab, setActiveTab] = useState<SettingsTabId>('canvas')
  const opacity = useNodeTreePanelStore((s) => s.leftDockOpacity)
  const setOpacity = useNodeTreePanelStore((s) => s.setLeftDockOpacity)
  const handleOpacityChange = useCallback((next: number) => setOpacity(next), [setOpacity])
  const handleTabChange = useCallback((next: SettingsTabId) => setActiveTab(next), [])

  return (
    <div data-tm-canvas-settings-panel="" className="flex min-h-0 flex-1 flex-col">
      <CanvasSettingsControlPanel
        opacity={opacity}
        onOpacityChange={handleOpacityChange}
        activeTab={activeTab}
        onTabChange={handleTabChange}
        trailing={<LeftDockCollapseButton />}
      />

      <div className="min-h-0 flex-1 overflow-y-auto [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-[var(--color-border)]">
        {/* 切换只改 display：所有分区 DOM 常驻，语义选择器与程序化点击始终可用。 */}
        <div
          data-tm-canvas-settings-page="canvas"
          style={{ display: activeTab === 'canvas' ? undefined : 'none' }}
          className="flex flex-col gap-2 px-2 py-2"
        >
          <SettingsSection id="view" title="视图" icon={Eye} hint="标头 / 图型">
            <CanvasViewSettings tabId={tabId} />
          </SettingsSection>

          <SettingsSection id="grid" title="格子" icon={LayoutGrid} hint="尺寸 / 格线">
            <CanvasGridSettings />
          </SettingsSection>

          <SettingsSection id="cellShift" title="区域平移" icon={Move} hint="批量移动">
            <CanvasCellShiftSettings tabId={tabId} />
          </SettingsSection>

          <SettingsSection id="newNode" title="新建节点" icon={SquarePlus} hint="默认尺寸">
            <CanvasNewNodeSizeSettings tabId={tabId} />
          </SettingsSection>
        </div>

        <div
          data-tm-canvas-settings-page="nodes"
          style={{ display: activeTab === 'nodes' ? undefined : 'none' }}
          className="flex flex-col gap-2 px-2 py-2"
        >
          <SettingsSection id="templates" title="节点样式模板" icon={Palette} hint="全局外观">
            <CanvasNodeTemplateSettings />
          </SettingsSection>

          <SettingsSection id="groupStyle" title="编组样式" icon={Palette} hint="边框 / 标题">
            <CanvasGroupStyleSettings />
          </SettingsSection>

          <SettingsSection id="selectedNodes" title="选中节点" icon={Square} hint="尺寸 / 排版">
            <CanvasSelectedNodeSettings />
          </SettingsSection>
        </div>

        <div
          data-tm-canvas-settings-page="edges"
          style={{ display: activeTab === 'edges' ? undefined : 'none' }}
          className="flex flex-col gap-2 px-2 py-2"
        >
          <SettingsSection id="editing" title="画布编辑" icon={Crosshair} hint="连线手柄">
            <CanvasEditingSettings />
          </SettingsSection>

          <SettingsSection id="style" title="连线样式与关系" icon={Palette} hint="默认值">
            <div
              data-tm-canvas-settings-style=""
              className="h-[440px] overflow-hidden rounded-lg border border-[var(--color-border-light)]"
            >
              {/* active=false：只编辑工作区全局默认连线样式，不跟随画布选中态。 */}
              <StyleSection active={false} showReadOnlyHint={false} />
            </div>
          </SettingsSection>
        </div>
      </div>
    </div>
  )
})
