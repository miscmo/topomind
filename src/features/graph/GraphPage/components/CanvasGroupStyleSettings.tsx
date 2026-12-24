/**
 * 画布设置 ·「编组样式」：全局唯一预设（单例模板）的编辑入口。
 *
 * 契约：组的边框色 / 线宽 / 标题字体全部由这个预设决定；模板**不可删除、不可改名**，
 * 只能编辑或恢复默认。组表里显式设置过边框样式的组仍然优先（组级覆盖），
 * 面板底部的「全部跟随模板」可以一次清掉这些覆盖。
 *
 * 【刻意不提供的项】见 domain/style/groupStyleTemplate 顶部注释：
 * 组没有正文、above 标题区必须透明、组框必须直角、标题显隐仍是组级二元落盘字段。
 */
import { memo, useCallback, useState } from 'react'
import { useGraphContext } from '@/contexts/GraphContext'
import { useGraphStore } from '@/stores/graphStore'
import { clampNumber } from '@/domain/style/styleConstraints'
import {
  GROUP_BORDER_THEME_SAMPLE,
  GROUP_HEADER_THEME_SAMPLE,
  GROUP_STYLE_NUMBER_LIMITS,
  GROUP_STYLE_THEME_COLOR,
  cloneDefaultGroupStyleTemplate,
  resolveGroupAppearance,
  updateGroupStyleTemplate,
  type GroupStyle,
} from '@/domain/style/groupStyleTemplate'
import {
  NODE_GROUP_FRAME_STYLES,
  NODE_GROUP_FRAME_STYLE_LABELS,
} from '@/domain/graph/nodeGroups'
import { NODE_TITLE_ALIGN_VALUES, type NodeTitleAlign } from '@/domain/style/nodeTitleAlign'
import { TM_UI } from '@/shared/ui/controlStyles'
import { useGroupStyleTemplate } from '../model/useGroupStyleTemplate'

const ROW = 'flex items-center gap-2'
const ROW_LABEL = 'tm-label w-[56px] shrink-0'
const FIELD_LABEL = 'tm-hint w-[52px] shrink-0'

const ALIGN_LABELS: Record<NodeTitleAlign, string> = { left: '左', center: '居中', right: '右' }

const NUMBER_FIELDS: Array<{ key: 'borderWidth' | 'headerFontSize'; label: string }> = [
  { key: 'borderWidth', label: '边框宽' },
  { key: 'headerFontSize', label: '标题字号' },
]

/** 预览：与真实渲染同源（resolveGroupAppearance），改任何一项都能立刻看到结果。 */
function GroupStylePreview({ style }: { style: GroupStyle }) {
  const appearance = resolveGroupAppearance(
    { id: 'preview', name: 'preview', style, builtin: true },
    null,
  )
  return (
    <div
      data-tm-group-style-preview=""
      style={{
        border: `${appearance.outerWidth}px solid ${appearance.borderColor}`,
        background: 'var(--color-surface)',
      }}
    >
      <div
        className="flex items-center gap-1.5 px-1.5"
        style={{
          height: 24,
          borderBottom: `${appearance.outerWidth}px solid ${appearance.borderColor}`,
          color: appearance.headerColor,
          fontSize: appearance.headerFontSize,
          fontWeight: appearance.headerFontWeight,
          fontStyle: appearance.headerFontStyle,
          justifyContent: appearance.headerTextAlign === 'left'
            ? 'flex-start'
            : appearance.headerTextAlign === 'right' ? 'flex-end' : 'center',
        }}
      >
        <span className="truncate">编组标题</span>
      </div>
      <div className="px-1.5 py-2 text-[color:var(--color-text-muted)]" style={{ fontSize: 10 }}>
        组内成员节点（外观各自独立）
      </div>
    </div>
  )
}

export default memo(function CanvasGroupStyleSettings() {
  const { template, commit, readLatest, error, setError } = useGroupStyleTemplate()
  const graph = useGraphContext()
  const [status, setStatus] = useState('')
  // 只订阅数量：拖组逐帧改矩形，订阅整个 groups 会让设置页跟着重渲染。
  const explicitCount = useGraphStore((state) => (
    Object.values(state.groups).filter((group) => group.frameStyle !== undefined).length
  ))

  const update = useCallback((patch: Partial<GroupStyle>) => {
    const next = updateGroupStyleTemplate(readLatest(), patch)
    commit(next)
    setStatus('已保存，所有编组默认跟随此预设')
  }, [commit, readLatest])

  const restoreDefault = useCallback(() => {
    commit(cloneDefaultGroupStyleTemplate())
    setError('')
    setStatus('已恢复默认编组样式')
  }, [commit, setError])

  const followTemplateAll = useCallback(() => {
    void graph.resetAllGroupFrameStyles().then((cleared) => {
      setStatus(cleared > 0 ? `${cleared} 个组已改为跟随模板` : '当前没有组覆盖边框样式')
    })
  }, [graph])

  const style = template.style

  return (
    <div data-tm-group-style-settings="" className="flex flex-col gap-2.5">
      <div className="tm-hint">
        全局预设「{template.name}」· 不可删除、只能编辑；所有编组默认跟随它。
      </div>

      <GroupStylePreview style={style} />

      {/* 边框样式：模板给默认，组上显式设置过的组仍然优先 */}
      <div className={ROW}>
        <span className={ROW_LABEL}>边框样式</span>
        <div className="flex min-w-0 flex-1 gap-1">
          {NODE_GROUP_FRAME_STYLES.map((value) => (
            <button
              key={value}
              type="button"
              data-tm-group-style-frame={value}
              aria-pressed={style.frameStyle === value}
              onClick={() => update({ frameStyle: value })}
              className={style.frameStyle === value ? 'tm-btn tm-btn--active' : 'tm-btn'}
            >{NODE_GROUP_FRAME_STYLE_LABELS[value] ?? value}</button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-x-2 gap-y-1.5">
        {NUMBER_FIELDS.map((field) => (
          <label key={field.key} className="flex min-w-0 items-center gap-1.5">
            <span className={FIELD_LABEL}>{field.label}</span>
            <input
              type="number"
              aria-label={field.label}
              data-tm-group-style-field={field.key}
              min={GROUP_STYLE_NUMBER_LIMITS[field.key].min}
              max={GROUP_STYLE_NUMBER_LIMITS[field.key].max}
              step={1}
              value={style[field.key]}
              onChange={(event) => {
                const raw = event.target.value
                if (raw.trim() === '') return
                const parsed = Number(raw)
                if (!Number.isFinite(parsed)) return
                const limits = GROUP_STYLE_NUMBER_LIMITS[field.key]
                update({ [field.key]: clampNumber(parsed, limits.min, limits.max) })
              }}
              className="min-w-0 flex-1 tm-input"
            />
          </label>
        ))}
      </div>

      {([
        { key: 'borderColor', label: '边框色', fallback: GROUP_BORDER_THEME_SAMPLE },
        { key: 'headerColor', label: '标题色', fallback: GROUP_HEADER_THEME_SAMPLE },
      ] as const).map((field) => {
        const value = style[field.key]
        const isTheme = value === GROUP_STYLE_THEME_COLOR
        return (
          <div key={field.key} className={ROW}>
            <span className={ROW_LABEL}>{field.label}</span>
            <input
              type="color"
              aria-label={field.label}
              data-tm-group-style-field={field.key}
              value={isTheme ? field.fallback : value}
              onChange={(event) => update({ [field.key]: event.target.value })}
              className={TM_UI.colorInput + ' min-w-0 flex-1'}
            />
            <button
              type="button"
              data-tm-group-style-theme={field.key}
              aria-pressed={isTheme}
              onClick={() => update({ [field.key]: isTheme ? field.fallback : GROUP_STYLE_THEME_COLOR })}
              className={isTheme ? 'tm-btn tm-btn--active shrink-0' : 'tm-btn shrink-0'}
            >跟随主题</button>
          </div>
        )
      })}

      <div className={ROW}>
        <span className={ROW_LABEL}>字形</span>
        <div className="flex min-w-0 flex-1 gap-1">
          <button
            type="button"
            data-tm-group-style-bold=""
            aria-pressed={style.headerFontWeight === 'bold'}
            onClick={() => update({ headerFontWeight: style.headerFontWeight === 'bold' ? 'normal' : 'bold' })}
            className={style.headerFontWeight === 'bold' ? 'tm-btn tm-btn--active' : 'tm-btn'}
          >B</button>
          <button
            type="button"
            data-tm-group-style-italic=""
            aria-pressed={style.headerFontStyle === 'italic'}
            onClick={() => update({ headerFontStyle: style.headerFontStyle === 'italic' ? 'normal' : 'italic' })}
            className={style.headerFontStyle === 'italic' ? 'tm-btn tm-btn--active' : 'tm-btn'}
          >I</button>
        </div>
      </div>

      <div data-tm-group-style-align-group="" className={ROW}>
        <span className={ROW_LABEL}>标题对齐</span>
        <div className="flex min-w-0 flex-1 gap-1">
          {NODE_TITLE_ALIGN_VALUES.map((value) => (
            <button
              key={value}
              type="button"
              data-tm-group-style-align={value}
              aria-pressed={style.headerTextAlign === value}
              onClick={() => update({ headerTextAlign: value })}
              className={style.headerTextAlign === value ? 'tm-btn tm-btn--active' : 'tm-btn'}
            >{ALIGN_LABELS[value]}</button>
          ))}
        </div>
      </div>

      <div className="flex items-center gap-1.5">
        <button
          type="button"
          data-tm-group-style-restore=""
          onClick={restoreDefault}
          className="tm-btn shrink-0"
        >恢复默认</button>
        <button
          type="button"
          data-tm-group-style-follow-all=""
          disabled={explicitCount === 0}
          onClick={followTemplateAll}
          className="tm-btn min-w-0 flex-1 truncate"
          title="清掉所有组上显式设置的边框样式，让它们重新跟随模板"
        >全部跟随模板（{explicitCount}）</button>
      </div>

      {(error || status) && (
        <div data-tm-group-style-status="" data-tm-group-style-error={error || ''} className="tm-hint">
          {error ? `保存失败：${error}` : status}
        </div>
      )}
    </div>
  )
})
