import type { Store } from '../../core/storage'
import { normalizeStyleConfig } from '../../domain/style/normalizeStyleConfig'
import { normalizeNodeStyleTemplateLibrary } from '../../domain/style/nodeStyleTemplate'
import { normalizeGroupStyleTemplate } from '../../domain/style/groupStyleTemplate'
import { normalizeEdgeRelationDefinitions } from '../../domain/graph/edgeRelations'
import { normalizeRoomProfiles } from '../../domain/graph/graphProfiles'
import { normalizeRoomZoomModes } from '../../domain/graph/zoomModes'
import { normalizeRoomCanvasRulers } from '../../domain/graph/canvasRuler'
import { normalizeRoomNewNodeSizes } from '../../domain/graph/roomNodeSize'
import { useGraphUiStore } from '../../stores/graphUiStore'

type AppConfig = Awaited<ReturnType<Store['readConfig']>>

export function hydrateGraphUiConfig(config: AppConfig): void {
  const styleConfig = normalizeStyleConfig(config)
  const graphUi = useGraphUiStore.getState()
  graphUi.replaceDefaultEdgeStyle(styleConfig.defaultEdgeStyle)
  graphUi.replaceDefaultNodeStyle(styleConfig.defaultNodeStyle)
  graphUi.replaceDefaultNodeSize(styleConfig.defaultNodeSize)
  graphUi.replaceDefaultEditorStyle(styleConfig.defaultEditorStyle)
  graphUi.setNodeStyleTemplates(normalizeNodeStyleTemplateLibrary(config.nodeStyleTemplates))
  graphUi.setGroupStyleTemplate(normalizeGroupStyleTemplate(config.groupStyleTemplate))
  graphUi.setEdgeRelations(normalizeEdgeRelationDefinitions(config.edgeRelations))
  graphUi.setShowEdgeRelationLabels(config.showEdgeRelationLabels !== false)
  graphUi.setNodeConnectHandlesEnabled(config.nodeConnectHandlesEnabled !== false)
  graphUi.setRoomProfiles(normalizeRoomProfiles(config.roomProfiles))
  graphUi.setRoomZoomModes(normalizeRoomZoomModes(config.roomZoomModes))
  graphUi.setRoomCanvasRulers(normalizeRoomCanvasRulers(config.roomCanvasRulers))
  graphUi.setRoomNewNodeSizes(normalizeRoomNewNodeSizes(config.roomNewNodeSizes))
  graphUi.setPasteImportNodeSize(config.pasteImportNodeSize ?? null)
}
