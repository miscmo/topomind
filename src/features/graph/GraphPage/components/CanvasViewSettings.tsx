/**
 * 画布「视图」配置（原画布状态抽屉 view 分区，2026-11-25 迁入左栏画布设置页）。
 *
 * 【2026-12-06】远景缩放模式整体下线：LOD 按镜头收起节点、永久显示层数、置顶、
 * 紧凑行程、缩小只读、缩放模式两态开关全部随该模式一起移除。这些配置项曾经
 * 只在该模式下生效，留着就是「能操作却没反应」的死控件。
 * 【2026-12-12】自由画布模式整体下线：画布恒为「固定左上角」，按房间记忆的
 * 平移模式两态开关与对应的工作区配置字段同步移除。
 * 这里只保留仍然生效的配置：行列标头、房间图型（房间级视图意图，写 _config.json）。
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
  const rulerVisible = useGraphUiStore((s) => resolveCanvasRulerVisible(s.roomCanvasRulers, roomKey))
  const setRoomCanvasRulers = useGraphUiStore((s) => s.setRoomCanvasRulers)
  const [profileSaveError, setProfileSaveError] = useState('')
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

  // 行列标头按房间记忆：缺省开启（旧房间无配置），写盘失败回滚运行时。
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
      // 稳定语义宿主：画布恒为固定左上角，不再有可切换的模式。
      data-tm-canvas-pan-mode="fixed"
      data-tm-canvas-ruler-visible={rulerVisible ? 'true' : 'false'}
      className="flex flex-col gap-2"
    >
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
        {rulerError && (
          <div data-tm-canvas-ruler-error="" className="rounded-md bg-[var(--color-danger-soft)] px-2 py-1.5 text-[var(--color-danger)]" style={{ fontSize: 'var(--font-size-xs)' }}>
            行列标头设置保存失败：{rulerError}
          </div>
        )}
      </div>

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

      {profileSaveError && (
        <div className="rounded-md bg-[var(--color-danger-soft)] px-2 py-1.5 text-[var(--color-danger)]" style={{ fontSize: 'var(--font-size-xs)' }}>
          图型保存失败：{profileSaveError}
        </div>
      )}
    </div>
  )
})
