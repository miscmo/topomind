import { useState, type ReactNode } from 'react'
import { create } from 'zustand'
import type { EditorPaperBackground } from '../../../../types/uiStoreTypes'
import { COLOR_INPUT_FALLBACK, EDGE_COLOR_PRESETS as COLOR_PRESETS } from '../../../../domain/style/styleDefaults'
import { PAPER_BACKGROUND_OPTIONS } from '../../../../domain/style/editorStyleOptions'
export { PAPER_BACKGROUND_OPTIONS }

interface RecentColorsStore {
  recentColors: string[]
  addColor: (c: string) => void
}

const useRecentColorsStore = create<RecentColorsStore>((set) => ({
  recentColors: (() => {
    try {
      const stored = localStorage.getItem('topomind_recent_colors')
      return stored ? JSON.parse(stored) : []
    } catch {
      return []
    }
  })(),
  addColor: (color) => set((state) => {
    const filtered = state.recentColors.filter(c => c !== color)
    const next = [color, ...filtered].slice(0, 10)
    localStorage.setItem('topomind_recent_colors', JSON.stringify(next))
    return { recentColors: next }
  })
}))

export function StyleCard({ children }: { children: ReactNode }) {
  return (
    <div className="bg-[var(--color-surface)] border border-[var(--color-border-light)] rounded-xl p-0 shadow-[var(--shadow-sm)] overflow-hidden">
      {children}
    </div>
  )
}

export function CollapsibleBlock({
  title,
  hint,
  defaultExpanded = false,
  expandedKey,
  expandedState,
  onToggle,
  children
}: {
  title: string
  hint?: string
  defaultExpanded?: boolean
  expandedKey: string
  expandedState: Record<string, boolean>
  onToggle: (key: string) => void
  children: ReactNode
}) {
  const isExpanded = expandedState[expandedKey] ?? defaultExpanded

  return (
    <div className="border-b border-[var(--color-border-subtle)] last-of-type:border-none">
      <button
        type="button"
        className="w-full text-left text-[length:var(--font-size-md)] font-semibold text-[color:var(--color-text-primary)] m-0 flex items-center justify-between cursor-pointer select-none px-4 py-3 bg-transparent transition-colors duration-75 hover:bg-[var(--color-hover-bg)]"
        onClick={() => onToggle(expandedKey)}
        aria-expanded={isExpanded}
      >
        <span>{title}</span>
        <span aria-hidden="true" className={`text-[length:var(--font-size-xs)] leading-none text-[color:var(--color-text-muted)] transition-all duration-75 inline-flex items-center justify-center self-center w-6 h-6 rounded-md hover:bg-[var(--color-bg-muted)] hover:text-[color:var(--color-text-secondary)] ${!isExpanded ? '-rotate-90' : ''}`}>▼</span>
      </button>
      <div className={`px-4 pb-4 min-h-0 ${!isExpanded ? 'hidden' : ''}`}>
        {hint && <div className="text-[length:var(--font-size-base)] text-[color:var(--color-text-muted)] m-0 mb-4 leading-[1.4] bg-[var(--color-bg)] py-2 px-3 rounded-md border-l-[3px] border-[var(--color-accent)]">{hint}</div>}
        {children}
      </div>
    </div>
  )
}

export function ColorField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const recentColors = useRecentColorsStore(s => s.recentColors)
  const addColor = useRecentColorsStore(s => s.addColor)
  const [textValue, setTextValue] = useState(value || '')
  const [prevValue, setPrevValue] = useState(value)
  if (prevValue !== value) {
    setPrevValue(value)
    setTextValue(value || '')
  }

  const handleBlur = (e: React.FocusEvent<HTMLInputElement>) => {
    const color = e.target.value.trim()
    if (/^#[0-9a-fA-F]{6}$/.test(color)) addColor(color)
  }

  const handleChange = (v: string) => {
    if (!/^#[0-9a-fA-F]{6}$/.test(v)) return
    onChange(v)
    addColor(v)
  }

  const commitTextValue = () => {
    const next = textValue.trim()
    if (/^#[0-9a-fA-F]{6}$/.test(next)) {
      handleChange(next)
      return
    }
    setTextValue(value || '')
  }

  return (
    <div className="flex flex-col gap-[6px] w-full">
      <div className="flex items-center gap-2 bg-[var(--color-surface)] border border-[var(--color-border-strong)] rounded-md p-[2px] h-8 box-border w-full">
        <div className="w-[26px] h-[26px] rounded border border-[var(--color-border)] overflow-hidden relative" style={{ backgroundColor: value || COLOR_INPUT_FALLBACK }}>
          <input
            aria-label="选择颜色"
            className="absolute -top-2.5 -left-2.5 w-[50px] h-[50px] p-0 border-none cursor-pointer opacity-0"
            type="color"
            value={value || COLOR_INPUT_FALLBACK}
            onChange={(e) => handleChange(e.target.value)}
            onBlur={handleBlur}
          />
        </div>
        <input
          aria-label="颜色 HEX 值"
          className="font-mono text-[length:var(--font-size-sm)] text-[color:var(--color-text-secondary)] flex-1 uppercase bg-transparent border-none outline-none min-w-0"
          value={textValue}
          placeholder="#RRGGBB"
          onChange={(e) => setTextValue(e.target.value)}
          onBlur={commitTextValue}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitTextValue()
            if (e.key === 'Escape') setTextValue(value || '')
          }}
        />
      </div>

      <div className="flex items-center flex-wrap gap-[6px]">
        <div className="flex items-center flex-wrap gap-1">
          {COLOR_PRESETS.slice(0, 6).map(c => (
            <button
              type="button"
              key={c}
              className="relative w-4 h-4 rounded border border-[var(--color-border)] cursor-pointer p-0 transition-colors duration-100 hover:border-[var(--color-border-strong)] after:absolute after:-inset-1 after:content-['']"
              style={{ backgroundColor: c }}
              onClick={() => handleChange(c)}
              aria-label={`选择颜色 ${c}`}
              title={c}
            />
          ))}
        </div>
        {recentColors.length > 0 && (
          <>
            <div className="w-px h-3 bg-[var(--color-border-strong)] mx-[2px]" />
            <div className="flex items-center flex-wrap gap-1">
              {recentColors.slice(0, 6).map(c => (
                <button
                  type="button"
                  key={c}
                  className="relative w-4 h-4 rounded border border-[var(--color-border)] cursor-pointer p-0 transition-colors duration-100 hover:border-[var(--color-border-strong)] after:absolute after:-inset-1 after:content-['']"
                  style={{ backgroundColor: c }}
                  onClick={() => handleChange(c)}
                  aria-label={`最近使用颜色 ${c}`}
                  title={`最近使用: ${c}`}
                />
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

export function NumberField({
  label,
  unit,
  value,
  onChange,
  min,
  max,
  step,
  placeholder,
  className = '',
}: {
  label: string
  unit?: string
  value: number | string
  onChange: (value: string) => void
  min?: number
  max?: number
  step?: number
  placeholder?: string
  className?: string
}) {
  const fieldId = `style-number-${label.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase()}`

  return (
    <div className={`flex flex-col gap-[6px] mb-0 ${className}`}>
      <label htmlFor={fieldId} className="text-[length:var(--font-size-base)] font-medium text-[color:var(--color-text-secondary)]">
        {label} {unit && <span className="text-[length:var(--font-size-xs)] text-[color:var(--color-text-muted)]">{unit}</span>}
      </label>
      <input
        id={fieldId}
        className="w-full h-8 border border-[var(--color-border-strong)] rounded-md px-2.5 bg-[var(--color-surface)] text-[color:var(--color-text-primary)] text-[length:var(--font-size-base)] transition-all duration-75 box-border focus:outline-none focus:border-[var(--color-accent)] focus:shadow-[var(--shadow-focus-ring)]"
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
      />
    </div>
  )
}

export function ToggleGroup({
  options,
  value,
  onChange
}: {
  options: { label: string; value: string | number | boolean }[]
  value: string | number | boolean
  onChange: (v: string | number | boolean) => void
}) {
  return (
    <div className="flex gap-2 w-full">
      {options.map((opt, i) => (
        <button
          type="button"
          key={i}
          className={`flex-1 flex items-center justify-center gap-[6px] h-8 border rounded-md text-[length:var(--font-size-base)] font-medium cursor-pointer transition-all duration-75 ${value === opt.value ? 'bg-[var(--color-selected-bg)] border-[var(--color-accent)] text-[color:var(--color-accent)]' : 'border-[var(--color-border-strong)] bg-[var(--color-surface)] text-[color:var(--color-text-muted)] hover:bg-[var(--color-hover-bg)] hover:text-[color:var(--color-text-primary)]'}`}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  )
}

export function ToggleButton({
  active,
  label,
  onClick
}: {
  active: boolean
  label: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className={`flex-1 flex items-center justify-center gap-[6px] h-8 border rounded-md text-[length:var(--font-size-base)] font-medium cursor-pointer transition-all duration-75 ${active ? 'bg-[var(--color-selected-bg)] border-[var(--color-accent)] text-[color:var(--color-accent)]' : 'border-[var(--color-border-strong)] bg-[var(--color-surface)] text-[color:var(--color-text-muted)] hover:bg-[var(--color-hover-bg)] hover:text-[color:var(--color-text-primary)]'}`}
      onClick={onClick}
      aria-pressed={active}
    >
      {label}
    </button>
  )
}

export function PresetButtonGrid<T extends { label: string }>({
  presets,
  onApply,
}: {
  presets: T[]
  onApply: (preset: T) => void
}) {
  return (
    <div className="col-span-full flex flex-col gap-[6px]">
      <label className="text-[length:var(--font-size-base)] font-medium text-[color:var(--color-text-secondary)]">风格预设</label>
      <div className="grid grid-cols-3 gap-2">
        {presets.map((preset) => (
          <button key={preset.label} type="button" className="h-8 rounded-md border border-[var(--color-border-strong)] bg-[var(--color-surface)] text-[length:var(--font-size-base)] text-[color:var(--color-text-secondary)] hover:bg-[var(--color-hover-bg)] hover:text-[color:var(--color-text-primary)]" onClick={() => onApply(preset)}>{preset.label}</button>
        ))}
      </div>
    </div>
  )
}

export function PaperBackgroundGrid({
  value,
  onChange,
}: {
  value: EditorPaperBackground
  onChange: (v: EditorPaperBackground) => void
}) {
  return (
    <div className="grid grid-cols-3 gap-2">
      {PAPER_BACKGROUND_OPTIONS.map((opt) => {
        const active = value === opt.value
        return (
          <button
            type="button"
            key={opt.value}
            className={`flex flex-col gap-1.5 rounded-md border p-1.5 cursor-pointer transition-all duration-75 ${active ? 'border-[var(--color-accent)] bg-[var(--color-selected-bg)]' : 'border-[var(--color-border-strong)] bg-[var(--color-surface)] hover:bg-[var(--color-hover-bg)]'}`}
            onClick={() => onChange(opt.value)}
            aria-pressed={active}
          >
            <span className={`block h-9 w-full tm-paper-thumb tm-paper-thumb--${opt.value}`} />
            <span className={`text-[length:var(--font-size-sm)] text-center ${active ? 'text-[color:var(--color-accent)] font-medium' : 'text-[color:var(--color-text-secondary)]'}`}>{opt.label}</span>
          </button>
        )
      })}
    </div>
  )
}
