/**
 * 左栏「画布设置」页面（2026-11-25）。
 *
 * 目标：把散在全局设置页与画布状态抽屉里的画布配置收口到画布就地可调的一页，
 * 后续画布状态里的其余配置项也按同一套「可折叠分区」继续往里搬。
 *
 * 布局契约：
 *  - 页面本体由 NodeTreePanel 外壳承载（标题栏 / 可拖宽度 / 让位变量都在外壳），
 *    三页共用一个宽度，内容全部 w-full / min-w-0 自适应，不碰画布几何；
 *  - 每个分区独立折叠、DOM 常驻（折叠只改 max-height / opacity），
 *    新增配置项只需再加一个 SettingsSection，不必改外壳或导航；
 *  - 各分区的数据源互不重叠：视图 = roomProfiles，
 *    画布编辑 = 工作区 _config.json 的连线手柄配置，
 *    节点样式模板 / 选中节点 = 全局模板库（P2），
 *    连线样式与关系 = 工作区 _config.json（StyleSection 的连线两个 Tab）。
 *  - 【P4】节点外观不再有任何逐节点 / 批量覆盖入口，统一由模板管理；
 *    连线样式与连线关系保持原位不动。
 */
import { memo, useState, type ReactNode } from 'react'
import { ChevronRight, Crosshair, Eye, LayoutGrid, Move, Palette, Square, SquarePlus, type LucideIcon } from 'lucide-react'
import { useGraphUiStore } from '@/stores/graphUiStore'
import { useStorage } from '@/core/storage'
import { TM_UI } from '@/shared/ui/controlStyles'
import LeftDockCollapseButton from '@/features/layout/LeftDockCollapseButton'
import StyleSection from '@/features/right-panel/components/StyleTab/StyleSection'
import CanvasViewSettings from './CanvasViewSettings'
import CanvasNodeTemplateSettings from './CanvasNodeTemplateSettings'
import CanvasGroupStyleSettings from './CanvasGroupStyleSettings'
import CanvasSelectedNodeSettings from './CanvasSelectedNodeSettings'
import CanvasGridSettings from './CanvasGridSettings'
import CanvasCellShiftSettings from './CanvasCellShiftSettings'
import CanvasNewNodeSizeSettings from './CanvasNewNodeSizeSettings'

type SectionId = 'view' | 'templates' | 'groupStyle' | 'selectedNodes' | 'editing' | 'grid' | 'cellShift' | 'newNode' | 'style'

interface SettingsSectionProps {
  id: SectionId
  title: string
  icon: LucideIcon
  open: boolean
  onToggle: () => void
  children: ReactNode
  /** 只给首个分区用：删掉外壳冗余标题行后，左栏折叠按钮落在这一行的最右边。 */
  trailing?: ReactNode
}

/** 组标题：非交互的纯视觉分段，与 SettingsSection 平级（不能包住 section，
 *  否则会改掉 [data-tm-canvas-settings-section] 的祖先链）。无图标 / 无 chevron / 不可点。 */
function SettingsGroupTitle({ children }: { children: ReactNode }) {
  return (
    <div aria-hidden="true" className="px-3 pt-4 pb-1 tm-hint" style={{ letterSpacing: '0.06em' }}>
      {children}
    </div>
  )
}

/** 统一分区壳：标题行即折叠开关，内容 DOM 常驻，收起后仍可被回归脚本读取。
 *  trailing 与折叠开关是兄弟节点（不是 button 套 button），保证点击互不误触。 */
function SettingsSection({ id, title, icon: Icon, open, onToggle, children, trailing }: SettingsSectionProps) {
  return (
    <section
      data-tm-canvas-settings-section={id}
      data-tm-canvas-settings-section-open={open ? 'true' : 'false'}
    >
      <div className="flex items-center">
        <button
          type="button"
          data-tm-canvas-settings-section-toggle={id}
          aria-expanded={open}
          title={open ? `折叠${title}` : `展开${title}`}
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center gap-1.5 px-3 py-2 text-left hover:bg-[var(--color-hover-bg)]"
        >
          <ChevronRight
            className={`h-3.5 w-3.5 shrink-0 text-[var(--color-text-muted)] transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
            aria-hidden="true"
          />
          <Icon className={`${TM_UI.iconSm} text-[var(--color-accent)]`} aria-hidden="true" />
          <span className="shrink-0 font-medium text-[var(--color-text-primary)]" style={{ fontSize: 'var(--font-size-base)' }}>{title}</span>
        </button>
        {trailing && <div className="shrink-0 pr-1.5">{trailing}</div>}
      </div>
      <div
        aria-hidden={!open}
        className={`overflow-hidden transition-[max-height,opacity] duration-200 ease-out ${
          open ? 'max-h-[900px] opacity-100' : 'max-h-0 opacity-0 pointer-events-none'
        }`}
      >
        <div className="px-3 pb-3 pt-1">{children}</div>
      </div>
    </section>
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
        <div className="min-w-0">
          <div className="text-[var(--color-text-primary)]" style={{ fontSize: 'var(--font-size-base)' }}>节点连线手柄</div>
        </div>
        <div className="flex shrink-0 gap-1">
          <button
            type="button"
            data-tm-canvas-connect-handles-on=""
            aria-pressed={connectHandlesEnabled}
            onClick={() => toggleConnectHandles(true)}
            className={connectHandlesEnabled ? 'tm-btn tm-btn--active' : 'tm-btn'}
          >开启</button>
          <button
            type="button"
            data-tm-canvas-connect-handles-off=""
            aria-pressed={!connectHandlesEnabled}
            onClick={() => toggleConnectHandles(false)}
            className={!connectHandlesEnabled ? 'tm-btn tm-btn--active' : 'tm-btn'}
          >关闭</button>
        </div>
      </div>
      {connectHandlesError && (
        <div data-tm-canvas-connect-handles-error="" className="tm-hint text-[var(--color-danger)]">
          连线手柄设置保存失败：{connectHandlesError}
        </div>
      )}
    </div>
  )
}

export default memo(function CanvasSettingsPanel({ tabId }: { tabId: string }) {
  // 默认展开：画布 / 节点外观 / 连线编辑一屏可见；连线样式与关系体量大，默认收起。
  // 分区状态只在本页生命周期内有效，不落盘。
  const [openSections, setOpenSections] = useState<Record<SectionId, boolean>>({
    view: true,
    templates: true,
    groupStyle: true,
    selectedNodes: true,
    editing: true,
    grid: true,
    cellShift: true,
    newNode: true,
    style: false,
  })
  const toggle = (id: SectionId) => () => setOpenSections((prev) => ({ ...prev, [id]: !prev[id] }))

  return (
    <div data-tm-canvas-settings-panel="" className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-[var(--color-border)]">
        <SettingsGroupTitle>画布</SettingsGroupTitle>
        <SettingsSection
          id="view"
          title="视图"
          icon={Eye}
          open={openSections.view}
          onToggle={toggle('view')}
          trailing={<LeftDockCollapseButton />}
        >
          <CanvasViewSettings tabId={tabId} />
        </SettingsSection>

        <SettingsSection
          id="grid"
          title="格子"
          icon={LayoutGrid}
          open={openSections.grid}
          onToggle={toggle('grid')}
        >
          <CanvasGridSettings />
        </SettingsSection>

        <SettingsSection
          id="cellShift"
          title="区域平移"
          icon={Move}
          open={openSections.cellShift}
          onToggle={toggle('cellShift')}
        >
          <CanvasCellShiftSettings tabId={tabId} />
        </SettingsSection>

        <SettingsSection
          id="newNode"
          title="新建节点"
          icon={SquarePlus}
          open={openSections.newNode}
          onToggle={toggle('newNode')}
        >
          <CanvasNewNodeSizeSettings tabId={tabId} />
        </SettingsSection>

        <SettingsGroupTitle>节点外观</SettingsGroupTitle>
        <SettingsSection
          id="templates"
          title="节点样式模板"
          icon={Palette}
          open={openSections.templates}
          onToggle={toggle('templates')}
        >
          <CanvasNodeTemplateSettings />
        </SettingsSection>

        <SettingsSection
          id="groupStyle"
          title="编组样式"
          icon={Palette}
          open={openSections.groupStyle}
          onToggle={toggle('groupStyle')}
        >
          <CanvasGroupStyleSettings />
        </SettingsSection>

        <SettingsSection
          id="selectedNodes"
          title="选中节点"
          icon={Square}
          open={openSections.selectedNodes}
          onToggle={toggle('selectedNodes')}
        >
          <CanvasSelectedNodeSettings />
        </SettingsSection>

        <SettingsGroupTitle>连线</SettingsGroupTitle>
        <SettingsSection
          id="editing"
          title="画布编辑"
          icon={Crosshair}
          open={openSections.editing}
          onToggle={toggle('editing')}
        >
          <CanvasEditingSettings />
        </SettingsSection>

        <SettingsSection
          id="style"
          title="连线样式与关系"
          icon={Palette}
          open={openSections.style}
          onToggle={toggle('style')}
        >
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
  )
})
