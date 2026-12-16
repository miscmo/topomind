/**
 * 把 Sketch 载荷注册进领域层容器注册表。
 *
 * 这是「新增一种容器」唯一的领域侧改动：外层关系树、图谱映射、生命周期搬运
 * 都不认识 sketch，只按 container.type 查表。
 */
import { registerContainerType } from '../../../../domain/container/containerTypes'
import {
  SKETCH_CONTAINER_TYPE,
  SKETCH_DOCUMENT_SCHEMA,
  SKETCH_DOCUMENT_VERSION,
  createEmptySketchDocumentContent,
  normalizeSketchDocumentContent,
  serializeSketchDocumentContent,
  sketchSceneVersion,
  type SketchDocumentContent,
} from '../../../documents/SketchDocument/sketchDocumentTypes'

export const SKETCH_CONTAINER_SPEC = {
  id: SKETCH_CONTAINER_TYPE,
  documentType: 'sketch',
  schema: SKETCH_DOCUMENT_SCHEMA,
  version: SKETCH_DOCUMENT_VERSION,
  createEmpty: (title: string) => createEmptySketchDocumentContent(title),
  normalize: (raw: unknown, title: string) => normalizeSketchDocumentContent(raw, title),
  serialize: (value: SketchDocumentContent) => serializeSketchDocumentContent(value),
  // 内容版本：宿主写盘去重 + 预览重绘判定共用这一个真源。
  // 元素 rev 是内容哈希，因此 AI 整篇改写也必然让版本号变化。
  getSceneVersion: (value: SketchDocumentContent) => sketchSceneVersion(value),
  // 预览自己按 documentId 订阅外部写并读盘：避免全局 revision 让房间内
  // 所有容器节点为一次无关写盘一起重读 + 重新 normalize。
  ownsDataRead: true,
} as const

registerContainerType(SKETCH_CONTAINER_SPEC)
