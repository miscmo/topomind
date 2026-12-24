import { useEffect, useRef } from 'react'
import { Book, Upload, X } from 'lucide-react'
import { modalOverlayBaseClassName, modalOverlayEnterClassName, modalPanelEnterClassName } from '../../../../shared/ui/modal'
import { TM_UI, tmUI } from '../../../../shared/ui/controlStyles'
import { useKBSettingsDialogModel, type KBSettingsDialogProps } from './model/useKBSettingsDialogModel'

export function KBSettingsDialog(props: KBSettingsDialogProps) {
  const { visible, onClose } = props
  const { state, actions, refs } = useKBSettingsDialogModel(props)

  const {
    currentKb,
    name,
    coverUrl,
    coverRef,
    coverOffset,
    initialCoverOffset,
    loading,
    error,
    isDragging
  } = state

  const {
    setName,
    setCoverUrl,
    setCoverRef,
    setCoverOffset,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handleCoverKeyDown,
    handleSave,
    handleDelete,
    handleCoverUpload
  } = actions

  const { imageRef } = refs
  const dialogRef = useRef<HTMLDivElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!visible || !currentKb) return
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    dialogRef.current?.querySelector<HTMLInputElement>('input[type="text"]')?.focus()
    return () => previousFocusRef.current?.focus()
  }, [currentKb, visible])

  if (!visible || !currentKb) return null

  return (
    <div className={`${modalOverlayBaseClassName} ${modalOverlayEnterClassName} z-[var(--z-dialog)]`} onKeyDown={(e) => { if (e.key === 'Escape' && !loading) onClose() }} onClick={(e) => { if (!loading && e.target === e.currentTarget) onClose() }}>
      <div ref={dialogRef} className={`tm-dialog tm-dialog--scroll tm-dialog--flush w-[440px] max-w-[90%] ${modalPanelEnterClassName}`} onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="kb-settings-title" aria-describedby={error ? 'kb-settings-error' : undefined}>
        <div className="p-[18px_24px] border-b border-[var(--color-border-light)] flex justify-between items-center [&>h3]:text-[length:var(--font-size-xl)] [&>h3]:m-0 [&>h3]:font-bold">
          <h3 id="kb-settings-title">知识库设置 - {currentKb.name}</h3>
          <button type="button" aria-label="关闭知识库设置弹窗" className={TM_UI.iconButton} onClick={onClose} disabled={loading}><X className="h-3.5 w-3.5" aria-hidden="true" /></button>
        </div>
        <div className="p-[20px_24px]">
          {error && <div id="kb-settings-error" className="text-[color:var(--color-danger)] text-[length:var(--font-size-md)] mb-3" role="alert">{error}</div>}

          <div className="mb-4">
            <label htmlFor="kb-settings-name" className="mb-1.5 block text-[length:var(--font-size-md)] font-medium text-[color:var(--color-text-secondary)]">知识库名称</label>
            <input
              id="kb-settings-name"
              type="text"
              className={TM_UI.inputLg}
              value={name}
              onChange={e => setName(e.target.value)}
              disabled={loading}
              placeholder="请输入知识库名称"
            />
          </div>

          <div className="mb-4">
            <label className="block text-[color:var(--color-text-secondary)] text-[length:var(--font-size-md)] mb-1.5 font-medium">封面设置</label>
            <div className="flex gap-6 items-start">
              {/* Preview Box - matches 1:1 aspect ratio of grid */}
              <div 
                className="w-[140px] h-[140px] bg-[var(--color-bg-muted)] rounded-lg overflow-hidden relative flex-shrink-0 border border-[var(--color-border)] group"
                role="slider"
                tabIndex={coverUrl ? 0 : -1}
                aria-label="封面纵向位置"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(coverOffset)}
                aria-valuetext={`纵向位置 ${Math.round(coverOffset)}%`}
                onKeyDown={handleCoverKeyDown}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
              >
                {coverUrl ? (
                  <>
                    <img 
                      ref={imageRef}
                      src={coverUrl} 
                      onError={() => { setCoverUrl(''); setCoverRef(''); setCoverOffset(50) }}
                      alt={`${currentKb.name} 的封面预览`}
                      className={`w-full h-full object-cover select-none ${isDragging.current ? 'cursor-grabbing' : 'cursor-grab'}`}
                      style={{ objectPosition: `50% ${coverOffset}%` }}
                      draggable={false}
                    />
                    <div className="absolute inset-0 bg-[var(--color-media-overlay-soft)] opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none flex items-center justify-center">
                      <div className="bg-[color-mix(in_srgb,var(--color-bg-app)_80%,transparent)] text-[color:var(--color-text-primary)] text-[length:var(--font-size-sm)] px-2 py-1 rounded-md">
                        上下拖动调整
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="flex h-full w-full items-center justify-center text-[color-mix(in_srgb,var(--color-text-muted)_40%,transparent)]">
                    <Book className="h-8 w-8" strokeWidth={1.5} aria-hidden="true" />
                  </div>
                )}
              </div>
              
              {/* Controls */}
              <div className="flex-1 flex flex-col justify-center h-[140px]">
                <p className="mb-4 text-[length:var(--font-size-sm)] text-[color:var(--color-text-muted)]">
                  推荐上传 1:1 比例的图片作为封面。可上下拖动调整展示区域，也可聚焦预览后使用上下方向键微调，按住 Shift 可加速。
                </p>
                <label className={tmUI(TM_UI.buttonXl, "w-fit cursor-pointer")}>
                  <input
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={handleCoverUpload}
                    disabled={loading}
                  />
                  <Upload className="h-4 w-4" aria-hidden="true" />
                  {coverUrl ? '更换封面图片' : '上传封面图片'}
                </label>
                {coverUrl && (
                  <button 
                    type="button"
                    aria-label="移除封面"
                    onClick={() => { setCoverUrl(''); setCoverRef(''); setCoverOffset(50); }}
                    className="mt-3 w-fit cursor-pointer border-none bg-transparent p-0 text-left text-[length:var(--font-size-sm)] text-[color:var(--color-danger)] hover:text-[color:var(--color-danger-hover)]"
                    disabled={loading}
                  >
                    移除封面
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="mb-4">
            <label className="mb-1.5 block text-[length:var(--font-size-md)] font-medium text-[color:var(--color-text-secondary)]">基础信息</label>
            <div className="text-[color:var(--color-text-secondary)] text-[length:var(--font-size-md)]">
              节点数量：<span className="font-semibold text-[color:var(--color-text-primary)]">{currentKb.nodeCount ?? '未知'}</span>
            </div>
          </div>

          <div className="mt-6 pt-5 border-t border-[var(--color-border-light)] flex justify-between items-center">
            <button type="button" className={tmUI(TM_UI.buttonDanger, "tm-btn--xl")} onClick={handleDelete} disabled={loading}>
              删除知识库
            </button>
            <div className="flex gap-3">
              <button type="button" className={TM_UI.buttonXl} onClick={onClose} disabled={loading}>
                取消
              </button>
              <button type="button" className={TM_UI.buttonPrimaryXl} onClick={handleSave} disabled={loading || !name.trim() || (name.trim() === currentKb.name && !coverRef && coverOffset === initialCoverOffset)}>
                保存设置
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
