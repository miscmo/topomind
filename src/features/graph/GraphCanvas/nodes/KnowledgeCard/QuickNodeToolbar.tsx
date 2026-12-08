import { memo, useState, useRef, useEffect } from 'react'
import { Bold, Italic, ChevronDown, Type, PaintBucket, PaintRoller, Heading1, Baseline, RotateCcw, ArrowLeftRight, ArrowUpDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { EDGE_COLOR_PRESETS, STYLE_CONFIG_DEFAULTS } from '@/domain/style/styleDefaults'
import { TM_UI, tmUI } from '@/shared/ui/controlStyles'

interface QuickNodeToolbarProps {
  fontSize: number
  backgroundColor: string
  /** 标题字体颜色；undefined = 未自定义（跟随主题默认文字色） */
  fontColor: string | undefined
  bold: boolean
  italic: boolean
  isFormatPainterActive: boolean
  /** 只有带节点正文的文档节点才需要「显示标题」这一项 */
  hasNodeBody: boolean
  showNodeTitle: boolean
  /** 标题栏三段的主轴；只由用户在这里手动指定，不做任何自动判定 */
  titleLayout: 'horizontal' | 'vertical'
  onToggleNodeTitle: () => void
  onToggleTitleLayout: () => void
  onBackgroundColorChange: (value: string) => void
  onFontColorChange: (value: string) => void
  onFontColorReset: () => void
  onFontSizeChange: (value: number) => void
  onToggleBold: () => void
  onToggleItalic: () => void
  onToggleFormatPainter: () => void
}

function stopEvent(event: React.SyntheticEvent) {
  event.stopPropagation()
}

function QuickNodeToolbar({
  fontSize,
  backgroundColor,
  fontColor,
  bold,
  italic,
  isFormatPainterActive,
  hasNodeBody,
  showNodeTitle,
  titleLayout,
  onToggleNodeTitle,
  onToggleTitleLayout,
  onBackgroundColorChange,
  onFontColorChange,
  onFontColorReset,
  onFontSizeChange,
  onToggleBold,
  onToggleItalic,
  onToggleFormatPainter,
}: QuickNodeToolbarProps) {
  const [isFontSizeMenuOpen, setIsFontSizeMenuOpen] = useState(false)
  const fontSizeMenuRef = useRef<HTMLDivElement>(null)
  const [isFontColorMenuOpen, setIsFontColorMenuOpen] = useState(false)
  const fontColorMenuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!isFontSizeMenuOpen) return
    const handleClickOutside = (e: MouseEvent) => {
      if (fontSizeMenuRef.current && !fontSizeMenuRef.current.contains(e.target as Node)) {
        setIsFontSizeMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [isFontSizeMenuOpen])

  useEffect(() => {
    if (!isFontColorMenuOpen) return
    const handleClickOutside = (e: MouseEvent) => {
      if (fontColorMenuRef.current && !fontColorMenuRef.current.contains(e.target as Node)) {
        setIsFontColorMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [isFontColorMenuOpen])

  // 原生取色器只认 hex；未自定义时落到默认节点样式色（真源在 styleDefaults，不另写一份）。
  const pickerFallback = STYLE_CONFIG_DEFAULTS.defaultNodeStyle.headerColor ?? EDGE_COLOR_PRESETS[0]
  const fontColorIconStyle = { color: fontColor ?? 'var(--color-text-primary)' }

  return (
    <div
      className="tm-fade-enter absolute left-1/2 -top-[60px] z-[60] flex -translate-x-1/2 items-center gap-1 rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface)] px-1.5 py-1.5 shadow-[var(--shadow-popover)] pointer-events-auto nodrag nowheel transition-all"
      onPointerDown={stopEvent}
      onMouseDown={stopEvent}
      onDoubleClick={stopEvent}
    >
      <div 
        className="relative flex h-7 w-7 items-center justify-center rounded-xl text-[var(--color-text-secondary)] hover:bg-[var(--color-hover-bg)] hover:text-[var(--color-text)] transition-all duration-200 cursor-pointer"
        title="更改背景色"
      >
        <PaintBucket className="h-[15px] w-[15px] absolute opacity-40" strokeWidth={2} />
        <div 
          className="h-3.5 w-3.5 rounded-full border-[1.5px] border-[var(--color-surface)] shadow-sm z-10"
          style={{ backgroundColor: backgroundColor || 'var(--color-surface)' }}
        />
        <input
          type="color"
          className="absolute inset-0 h-full w-full opacity-0 cursor-pointer z-20"
          value={backgroundColor || 'var(--color-surface)'}
          onChange={(event) => onBackgroundColorChange(event.target.value)}
        />
      </div>

      <div className="mx-0.5 h-4 w-[1px] bg-[var(--color-border-light)]" />

      <div
        className={cn(
          "relative flex h-7 w-7 items-center justify-center rounded-xl transition-all duration-200 cursor-pointer",
          isFontColorMenuOpen
            ? "bg-[var(--color-accent-soft)]"
            : "hover:bg-[var(--color-hover-bg)]"
        )}
        title="字体颜色"
        ref={fontColorMenuRef}
        onClick={() => {
          setIsFontSizeMenuOpen(false)
          setIsFontColorMenuOpen(!isFontColorMenuOpen)
        }}
      >
        <button
          type="button"
          data-tm-node-font-color=""
          data-tm-node-font-color-value={fontColor ?? 'default'}
          aria-label="字体颜色"
          aria-expanded={isFontColorMenuOpen}
          className="flex h-full w-full items-center justify-center border-none bg-transparent cursor-pointer p-0"
        >
          <Baseline className="h-4 w-4" strokeWidth={2.5} style={fontColorIconStyle} />
        </button>
        {isFontColorMenuOpen && (
          <div
            data-tm-node-font-color-popover=""
            role="dialog"
            aria-label="字体颜色配置"
            className={tmUI(
              'absolute top-[calc(100%+6px)] left-1/2 -translate-x-1/2 z-[var(--z-popover)] flex w-44 flex-col gap-2 p-2 tm-fade-enter',
              TM_UI.popover,
            )}
            onClick={stopEvent}
          >
            <div className="grid grid-cols-6 gap-1">
              {EDGE_COLOR_PRESETS.map((c) => (
                <button
                  key={c}
                  type="button"
                  title={c}
                  aria-label={`字体颜色 ${c}`}
                  aria-pressed={fontColor === c}
                  className={cn(
                    "h-5 w-5 cursor-pointer rounded-md border p-0 transition-transform duration-75 hover:scale-110",
                    fontColor === c
                      ? "border-[var(--color-accent)] ring-1 ring-[var(--color-accent)]"
                      : "border-[var(--color-border-strong)]"
                  )}
                  style={{ backgroundColor: c }}
                  onClick={(e) => {
                    e.stopPropagation()
                    onFontColorChange(c)
                    setIsFontColorMenuOpen(false)
                  }}
                />
              ))}
            </div>
            <label className={tmUI('flex cursor-pointer items-center justify-between gap-2', TM_UI.label)}>
              <span>自定义颜色</span>
              <span
                className="relative h-5 w-8 overflow-hidden rounded-md border border-[var(--color-border-strong)]"
                style={{ backgroundColor: fontColor ?? pickerFallback }}
              >
                <input
                  type="color"
                  aria-label="自定义字体颜色"
                  data-tm-node-font-color-custom=""
                  className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                  value={fontColor ?? pickerFallback}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => onFontColorChange(e.target.value)}
                />
              </span>
            </label>
            <div className={TM_UI.divider} aria-hidden="true" />
            <button
              type="button"
              data-tm-node-font-color-reset=""
              className={TM_UI.menuItem}
              onClick={(e) => {
                e.stopPropagation()
                onFontColorReset()
                setIsFontColorMenuOpen(false)
              }}
            >
              <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="flex-1">恢复默认</span>
              {fontColor === undefined && <span className="text-[var(--color-accent)]">✓</span>}
            </button>
          </div>
        )}
      </div>

      <div className="mx-0.5 h-4 w-[1px] bg-[var(--color-border-light)]" />

      <div 
        className="relative flex h-7 items-center justify-center rounded-xl px-1.5 text-[var(--color-text-secondary)] hover:bg-[var(--color-hover-bg)] hover:text-[var(--color-text)] transition-all duration-200 cursor-pointer"
        title="更改字号"
        ref={fontSizeMenuRef}
        onClick={() => {
          setIsFontColorMenuOpen(false)
          setIsFontSizeMenuOpen(!isFontSizeMenuOpen)
        }}
      >
        <Type className="mr-1 h-3.5 w-3.5" strokeWidth={2.5} />
        <span className="text-[length:var(--font-size-md)] font-medium min-w-[16px] text-center tracking-tight">{fontSize}</span>
        <ChevronDown className="ml-1 h-3.5 w-3.5 opacity-50" strokeWidth={2.5} />
        {isFontSizeMenuOpen && (
          <div className="absolute top-[calc(100%+6px)] left-1/2 -translate-x-1/2 min-w-[90px] p-1.5 bg-[var(--color-surface)] border border-[var(--color-border)] rounded-xl shadow-[var(--shadow-popover)] z-[70] flex flex-col gap-0.5 tm-fade-enter">
            {[10, 11, 12, 13, 14, 16, 18, 20, 24, 28, 32].map((size) => (
              <button
                key={size}
                type="button"
                className={cn(
                  "flex items-center justify-between w-full h-7 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium transition-colors outline-none",
                  fontSize === size 
                    ? "bg-[var(--color-accent-soft)] text-[var(--color-accent)]" 
                    : "bg-transparent hover:bg-[var(--color-hover-bg)] text-[var(--color-text-primary)]"
                )}
                onClick={(e) => {
                  e.stopPropagation()
                  onFontSizeChange(size)
                  setIsFontSizeMenuOpen(false)
                }}
              >
                <span>{size}px</span>
                {fontSize === size && <span className="text-[var(--color-accent)] text-[length:var(--font-size-sm)]">✓</span>}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="mx-0.5 h-4 w-[1px] bg-[var(--color-border-light)]" />

      <div className="flex items-center gap-0.5">
        <button
          type="button"
          className={cn(
            "flex h-7 w-7 items-center justify-center rounded-xl transition-all duration-200",
            bold
              ? "bg-[var(--color-accent-soft)] text-[var(--color-accent)] shadow-sm"
              : "text-[var(--color-text-secondary)] hover:bg-[var(--color-hover-bg)] hover:text-[var(--color-text)]"
          )}
          onClick={onToggleBold}
          title="粗体"
        >
          <Bold className="h-4 w-4" strokeWidth={bold ? 3 : 2} />
        </button>

        <button
          type="button"
          className={cn(
            "flex h-7 w-7 items-center justify-center rounded-xl transition-all duration-200",
            italic
              ? "bg-[var(--color-accent-soft)] text-[var(--color-accent)] shadow-sm"
              : "text-[var(--color-text-secondary)] hover:bg-[var(--color-hover-bg)] hover:text-[var(--color-text)]"
          )}
          onClick={onToggleItalic}
          title="斜体"
        >
          <Italic className="h-4 w-4" strokeWidth={italic ? 2.5 : 2} />
        </button>
      </div>

      <div className="mx-0.5 h-4 w-[1px] bg-[var(--color-border-light)]" />

      <button
        type="button"
        className={cn(
          "flex h-7 w-7 items-center justify-center rounded-xl transition-all duration-200",
          isFormatPainterActive
            ? "bg-[var(--color-accent-soft)] text-[var(--color-accent)] shadow-sm"
            : "text-[var(--color-text-secondary)] hover:bg-[var(--color-hover-bg)] hover:text-[var(--color-text)]"
        )}
        onClick={onToggleFormatPainter}
        title={isFormatPainterActive ? "取消格式刷 (Esc)" : "格式刷"}
      >
        <PaintRoller className="h-4 w-4" strokeWidth={isFormatPainterActive ? 2.5 : 2} />
      </button>

      <div className="mx-0.5 h-4 w-[1px] bg-[var(--color-border-light)]" />

      <button
        type="button"
        data-tm-node-layout-toggle=""
        data-tm-node-layout={titleLayout}
        aria-label="切换标题栏排布方向"
        className={cn(
          "flex h-7 w-7 items-center justify-center rounded-xl transition-all duration-200",
          titleLayout === 'vertical'
            ? "bg-[var(--color-accent-soft)] text-[var(--color-accent)] shadow-sm"
            : "text-[var(--color-text-secondary)] hover:bg-[var(--color-hover-bg)] hover:text-[var(--color-text)]"
        )}
        onClick={onToggleTitleLayout}
        title={titleLayout === 'vertical' ? '当前竖向排布 · 点击切换为横向' : '当前横向排布 · 点击切换为竖向'}
      >
        {titleLayout === 'vertical'
          ? <ArrowUpDown className="h-4 w-4" strokeWidth={2} />
          : <ArrowLeftRight className="h-4 w-4" strokeWidth={2} />}
      </button>

      {hasNodeBody && (
        <>
          <div className="mx-0.5 h-4 w-[1px] bg-[var(--color-border-light)]" />
          <button
            type="button"
            data-tm-node-title-toggle=""
            data-tm-node-title-visible={showNodeTitle ? 'true' : 'false'}
            className={cn(
              "flex h-7 w-7 items-center justify-center rounded-xl transition-all duration-200",
              showNodeTitle
                ? "bg-[var(--color-accent-soft)] text-[var(--color-accent)] shadow-sm"
                : "text-[var(--color-text-secondary)] hover:bg-[var(--color-hover-bg)] hover:text-[var(--color-text)]"
            )}
            onClick={onToggleNodeTitle}
            title={showNodeTitle ? "隐藏节点标题（只显示文档内容）" : "显示节点标题"}
          >
            <Heading1 className="h-4 w-4" strokeWidth={2} />
          </button>
        </>
      )}
    </div>
  )
}

export default memo(QuickNodeToolbar)
