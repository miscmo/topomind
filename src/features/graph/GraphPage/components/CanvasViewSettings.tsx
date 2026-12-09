/**
 * 画布「视图」配置（原画布状态抽屉 view 分区，2026-11-25 迁入左栏画布设置页）。
 *
 * 【2026-12-06】远景缩放模式整体下线：LOD 按镜头收起节点、永久显示层数、置顶、
 * 紧凑行程、缩小只读、缩放模式两态开关全部随该模式一起移除。这些配置项曾经
 * 只在该模式下生效，留着就是「能操作却没反应」的死控件。
 * 这里只保留仍然生效的配置：房间图型（房间级视图意图，写 _config.json）。
 *
 * 【稳定性】data-tm-canvas-view-settings 与图型相关选择器沿用旧名，作为稳定语义宿主。
 */
import { memo, useCallback, useState } from 'react'
import { useStorage } from '@/core/storage'
import { useGraphUiStore } from '@/stores/graphUiStore'
import { useGraphSession } from '@/stores/tabs/tabStore'
import {
  GRAPH_PROFILE_DEFINITIONS,
  normalizeGraphProfileId,
  type GraphProfileId,
} from '@/domain/graph/graphProfiles'
import {
  CANVAS_PAN_MODE_HINTS,
  CANVAS_PAN_MODE_LABELS,
  normalizeCanvasPanMode,
  resolveCanvasPanMode,
  type CanvasPanMode,
} from '@/domain/graph/canvasPan'
import { resolveCanvasRulerVisible } from '@/domain/graph/canvasRuler'

const ROW = 'flex items-center gap-2'
const ROW_LABEL = 'tm-label w-[56px] shrink-0'

export default memo(function CanvasViewSettings({ tabId }: { tabId: string }) {
  // 与 GraphCanvas 的 currentRoom / useSemanticLod 的 roomPath 严格同源：
  // 房间根用 tabId 兜底，否则图型会写进另一个 key，出现「改了没反应」。
  const roomPath = useGraphSession(tabId)?.roomPath ?? ''
  const roomKey = roomPath || tabId

  const storage = useStorage()
  const profileId = useGraphUiStore((s) => normalizeGraphProfileId(s.roomProfiles[roomKey]))
  const setRoomProfiles = useGraphUiStore((s) => s.setRoomProfiles)
  const panMode = useGraphUiStore((s) => resolveCanvasPanMode(s.roomCanvasPanModes, roomKey))
  const setRoomCanvasPanModes = useGraphUiStore((s) => s.setRoomCanvasPanModes)
  const rulerVisible = useGraphUiStore((s) => resolveCanvasRulerVisible(s.roomCanvasRulers, roomKey))
  const setRoomCanvasRulers = useGraphUiStore((s) => s.setRoomCanvasRulers)
  const [profileSaveError, setProfileSaveError] = useState('')
  const [panModeError, setPanModeError] = useState('')
  const [rulerError, setRulerError] = useState('')

  const handleProfileChange = useCallback((next: GraphProfileId) => {
    const normalized = normalizeGraphProfileId(next)
    // read-modify-write：从最新 store 取，避免快速切换时覆盖别的房间。
    const map = { ...useGraphUiStore.getState().roomProfiles, [roomKey]: normalized }
    setRoomProfiles(map)
    setProfileSaveError('')
    void storage.writeConfig({ roomProfiles: map }).catch((error) => {
      setProfileSaveError(error instanceof Error ? error.message : String(error))
    })
  }, [roomKey, setRoomProfiles, storage])

  // 画布平移模式按房间记忆：写工作区 _config.json 的 roomCanvasPanModes（与图型同源），
  // 旧房间无配置即为自由画布。写盘失败回滚运行时，避免「切了但刷新又变回去」。
  const handlePanModeChange = useCallback((next: CanvasPanMode) => {
    const normalized = normalizeCanvasPanMode(next)
    const previous = resolveCanvasPanMode(useGraphUiStore.getState().roomCanvasPanModes, roomKey)
    if (normalized === previous) return
    const map = { ...useGraphUiStore.getState().roomCanvasPanModes, [roomKey]: normalized }
    setRoomCanvasPanModes(map)
    setPanModeError('')
    void storage.writeConfig({ roomCanvasPanModes: map }).catch((error) => {
      const rollback = { ...useGraphUiStore.getState().roomCanvasPanModes, [roomKey]: previous }
      setRoomCanvasPanModes(rollback)
      setPanModeError(error instanceof Error ? error.message : String(error))
    })
  }, [roomKey, setRoomCanvasPanModes, storage])

  // 行列标头按房间记忆：只在固定左上角模式下渲染，避免留下「能操作却没反应」的
  // 死控件。缺省开启（旧房间无配置），写盘失败同样回滚运行时。
  const handleRulerChange = useCallback((next: boolean) => {
    const previous = resolveCanvasRulerVisible(useGraphUiStore.getState().roomCanvasRulers, roomKey)
    if (next === previous) return
    const map = { ...useGraphUiStore.getState().roomCanvasRulers, [roomKey]: next }
    setRoomCanvasRulers(map)
    setRulerError('')
    void storage.writeConfig({ roomCanvasRulers: map }).catch((error) => {
      const rollback = { ...useGraphUiStore.getState().roomCanvasRulers, [roomKey]: previous }
      setRoomCanvasRulers(rollback)
      setRulerError(error instanceof Error ? error.message : String(error))
    })
  }, [roomKey, setRoomCanvasRulers, storage])

  return (
    <div
      id="view"
      data-tm-canvas-view-settings=""
      data-tm-graph-profile-error={profileSaveError || ''}
      data-tm-canvas-pan-mode={panMode}
      data-tm-canvas-ruler-visible={panMode === 'fixed' && rulerVisible ? 'true' : 'false'}
      className="flex flex-col gap-2"
    >
      {/* 【固定左上角 2026-12-08】房间级开关：自由画布（拖拽 + 滚轮缩放） /
          固定左上角（原生滚动条 + 滚轮滚动 + 左下角控件缩放）。 */}
      <div
        data-tm-canvas-pan-mode-setting=""
        className="flex flex-col gap-1.5"
      >
        <div className={ROW}>
          <span className={ROW_LABEL}>画布平移</span>
          <div className="flex min-w-0 flex-1 gap-1">
            <button
              type="button"
              data-tm-canvas-pan-mode-free=""
              aria-pressed={panMode === 'free'}
              onClick={() => handlePanModeChange('free')}
              className={panMode === 'free' ? 'tm-btn tm-btn--active' : 'tm-btn'}
            >自由画布</button>
            <button
              type="button"
              data-tm-canvas-pan-mode-fixed=""
              aria-pressed={panMode === 'fixed'}
              onClick={() => handlePanModeChange('fixed')}
              className={panMode === 'fixed' ? 'tm-btn tm-btn--active' : 'tm-btn'}
            >固定左上角</button>
          </div>
        </div>
        <div data-tm-canvas-pan-mode-hint="" className="tm-hint leading-relaxed">
          {CANVAS_PAN_MODE_LABELS[panMode]} · {CANVAS_PAN_MODE_HINTS[panMode]}
        </div>
      </div>

      {panModeError && (
        <div data-tm-canvas-pan-mode-error="" className="rounded-md bg-[var(--color-danger-soft)] px-2 py-1.5 text-[var(--color-danger)]" style={{ fontSize: 'var(--font-size-xs)' }}>
          画布平移设置保存失败：{panModeError}
        </div>
      )}

      {panMode === 'fixed' && (
        <div
          data-tm-canvas-ruler-setting=""
          className="flex flex-col gap-1.5"
        >
          <div className={ROW}>
            <span className={ROW_LABEL}>行列标头</span>
            <div className="flex min-w-0 flex-1 gap-1">
              <button
                type="button"
                data-tm-canvas-ruler-on=""
                aria-pressed={rulerVisible}
                onClick={() => handleRulerChange(true)}
                className={rulerVisible ? 'tm-btn tm-btn--active' : 'tm-btn'}
              >显示</button>
              <button
                type="button"
                data-tm-canvas-ruler-off=""
                aria-pressed={!rulerVisible}
                onClick={() => handleRulerChange(false)}
                className={!rulerVisible ? 'tm-btn tm-btn--active' : 'tm-btn'}
              >隐藏</button>
            </div>
          </div>
          <div data-tm-canvas-ruler-hint="" className="tm-hint leading-relaxed">
            顶部列标 A/B/C…、左侧行号 1/2/3…；标头固定不随内容滚走，缩小时自动隔格标注。
          </div>
          {rulerError && (
            <div data-tm-canvas-ruler-error="" className="rounded-md bg-[var(--color-danger-soft)] px-2 py-1.5 text-[var(--color-danger)]" style={{ fontSize: 'var(--font-size-xs)' }}>
              行列标头设置保存失败：{rulerError}
            </div>
          )}
        </div>
      )}

      <div className={ROW}>
        <span className={ROW_LABEL}>房间图型</span>
        <select
          data-tm-graph-profile-select=""
          aria-label="房间图型"
          value={profileId}
          onChange={(event) => handleProfileChange(event.target.value as GraphProfileId)}
          className="min-w-0 flex-1 tm-select"
        >
          {GRAPH_PROFILE_DEFINITIONS.map((item) => (
            <option key={item.id} value={item.id}>{item.label}</option>
          ))}
        </select>
      </div>
      {/* 图型当前是自动推断还是用户指定：纯状态提示，真实生效图型仍由画布诊断属性暴露。 */}
      <div data-tm-graph-profile-status="" className="tm-hint">
        {profileId === 'auto'
          ? '自动识别 · 按房间结构推断'
          : `已指定 · ${GRAPH_PROFILE_DEFINITIONS.find((item) => item.id === profileId)?.label ?? profileId}`}
      </div>

      {profileSaveError && (
        <div className="rounded-md bg-[var(--color-danger-soft)] px-2 py-1.5 text-[var(--color-danger)]" style={{ fontSize: 'var(--font-size-xs)' }}>
          图型保存失败：{profileSaveError}
        </div>
      )}
    </div>
  )
})
