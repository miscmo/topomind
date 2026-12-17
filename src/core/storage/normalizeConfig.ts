import { normalizeStyleConfig } from '../../domain/style/normalizeStyleConfig.ts'
import { normalizeNodeStyleTemplateLibrary } from '../../domain/style/nodeStyleTemplate.ts'
import { normalizeGroupStyleTemplate } from '../../domain/style/groupStyleTemplate.ts'
import { normalizeEdgeRelationDefinitions } from '../../domain/graph/edgeRelations.ts'
import { normalizeRoomProfiles } from '../../domain/graph/graphProfiles.ts'
import { normalizeRoomZoomModes } from '../../domain/graph/zoomModes.ts'
import { normalizeRoomCanvasRulers } from '../../domain/graph/canvasRuler.ts'
import { normalizeRoomNewNodeSizes } from '../../domain/graph/roomNodeSize.ts'
import { normalizePasteImportNodeSize } from '../../domain/graph/pasteImportNodeSize.ts'
import type { VaultConfig } from './types'

export function normalizeConfig(configRaw: unknown): VaultConfig {
  const c = (configRaw && typeof configRaw === 'object' && !Array.isArray(configRaw)) ? configRaw as Record<string, unknown> : {}
  const styleConfig = normalizeStyleConfig(c)
  
  const covers = (c.kbCovers && typeof c.kbCovers === 'object' && !Array.isArray(c.kbCovers)) ? c.kbCovers as Record<string, unknown> : {}
  const kbCovers: Record<string, string> = {}
  for (const [k, v] of Object.entries(covers)) {
    if (typeof v === 'string') kbCovers[k] = v
  }

  const offsets = (c.kbCoverOffsets && typeof c.kbCoverOffsets === 'object' && !Array.isArray(c.kbCoverOffsets)) ? c.kbCoverOffsets as Record<string, unknown> : {}
  const kbCoverOffsets: Record<string, number> = {}
  for (const [k, v] of Object.entries(offsets)) {
    if (typeof v === 'number') kbCoverOffsets[k] = v
  }

  const kbOrder = Array.isArray(c.kbOrder) ? c.kbOrder.filter(item => typeof item === 'string') : undefined

  return {
    ...styleConfig,
    // 节点样式模板库必须显式重建：normalizeConfig 会丢弃所有未列出的字段（字段白名单铁律），
    // 漏列会让画布设置里新增 / 编辑的模板写进 _config.json 后读回来凭空消失。
    nodeStyleTemplates: normalizeNodeStyleTemplateLibrary(c.nodeStyleTemplates),
    // 编组样式预设同理必须显式重建（字段白名单铁律）：漏列会让画布设置里编辑的
    // 组边框色 / 线宽 / 标题样式写进 _config.json 后读回来凭空消失。
    groupStyleTemplate: normalizeGroupStyleTemplate(c.groupStyleTemplate),
    // 关系定义必须在这里显式重建：normalizeConfig 会丢弃所有未列出的字段，
    // 漏一个就会让自定义关系写进 _config.json 后读回来凭空消失（字段白名单铁律）。
    edgeRelations: normalizeEdgeRelationDefinitions(c.edgeRelations),
    showEdgeRelationLabels: typeof c.showEdgeRelationLabels === 'boolean' ? c.showEdgeRelationLabels : true,
    // 连线手柄开关同理：漏列会让关闭状态写进 _config.json 后读回来又变回开启。
    nodeConnectHandlesEnabled: typeof c.nodeConnectHandlesEnabled === 'boolean' ? c.nodeConnectHandlesEnabled : true,
    // 房间图型必须显式重建：normalizeConfig 会丢弃所有未列出的字段（字段白名单铁律）。
    roomProfiles: normalizeRoomProfiles(c.roomProfiles),
    // 房间缩放模式同理：漏列会让 UI 切换生效但 _config.json 读回来凭空消失。
    roomZoomModes: normalizeRoomZoomModes(c.roomZoomModes),
    // 房间行列标头开关同理：漏列会让「隐藏」写进 _config.json 后读回来凭空变回显示。
    roomCanvasRulers: normalizeRoomCanvasRulers(c.roomCanvasRulers),
    // 房间级新建节点占格同理：漏列会让每个画布独立设置的新建尺寸写盘后读不回来。
    roomNewNodeSizes: normalizeRoomNewNodeSizes(c.roomNewNodeSizes),
    // 粘贴导入默认占格：字段白名单铁律。脏值归一化为 undefined（不写字段），
    // 老档没有该字段时保持 undefined，UI 回落 4×2，零跳变。
    pasteImportNodeSize: normalizePasteImportNodeSize(c.pasteImportNodeSize) ?? undefined,
    kbCovers,
    kbCoverOffsets,
    kbOrder,
  }
}
