import type { Store } from '../../core/storage'
import { normalizeStyleConfig } from '../../domain/style/normalizeStyleConfig'
import { normalizeEdgeRelationDefinitions } from '../../domain/graph/edgeRelations'
import { normalizeRoomProfiles } from '../../domain/graph/graphProfiles'
import { normalizeRoomZoomModes } from '../../domain/graph/zoomModes'
import { useGraphUiStore } from '../../stores/graphUiStore'

type AppConfig = Awaited<ReturnType<Store['readConfig']>>

export function hydrateGraphUiConfig(config: AppConfig): void {
  const styleConfig = normalizeStyleConfig(config)
  const graphUi = useGraphUiStore.getState()
  graphUi.replaceDefaultEdgeStyle(styleConfig.defaultEdgeStyle)
  graphUi.replaceDefaultNodeStyle(styleConfig.defaultNodeStyle)
  graphUi.replaceDefaultNodeSize(styleConfig.defaultNodeSize)
  graphUi.replaceDefaultEditorStyle(styleConfig.defaultEditorStyle)
  graphUi.setNodeBadgeSize(styleConfig.nodeBadgeSize)
  graphUi.setEdgeRelations(normalizeEdgeRelationDefinitions(config.edgeRelations))
  graphUi.setShowEdgeRelationLabels(config.showEdgeRelationLabels !== false)
  graphUi.setNodeConnectHandlesEnabled(config.nodeConnectHandlesEnabled !== false)
  graphUi.setRoomProfiles(normalizeRoomProfiles(config.roomProfiles))
  graphUi.setRoomZoomModes(normalizeRoomZoomModes(config.roomZoomModes))
}
