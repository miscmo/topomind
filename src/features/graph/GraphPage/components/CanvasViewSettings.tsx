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
  const [profileSaveError, setProfileSaveError] = useState('')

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

  return (
    <div
      id="view"
      data-tm-canvas-view-settings=""
      data-tm-graph-profile-error={profileSaveError || ''}
      className="flex flex-col gap-2"
    >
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
