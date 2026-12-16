/**
 * 把 HTML 卡片载荷注册进领域层容器注册表。
 *
 * 这是「新增一种容器」唯一的领域侧改动：外层关系树、图谱映射、生命周期搬运
 * 都不认识 htmlcard，只按 container.type 查表。
 */
import { registerContainerType } from '../../../../domain/container/containerTypes'
import {
  HTMLCARD_CONTAINER_TYPE,
  HTMLCARD_DOCUMENT_SCHEMA,
  HTMLCARD_DOCUMENT_VERSION,
  createEmptyHtmlCardDocumentContent,
  htmlCardContentVersion,
  normalizeHtmlCardDocumentContent,
  serializeHtmlCardDocumentContent,
  type HtmlCardDocumentContent,
} from '../../../documents/HtmlCardDocument/htmlCardDocumentTypes'

export const HTMLCARD_CONTAINER_SPEC = {
  id: HTMLCARD_CONTAINER_TYPE,
  documentType: 'htmlcard',
  schema: HTMLCARD_DOCUMENT_SCHEMA,
  version: HTMLCARD_DOCUMENT_VERSION,
  createEmpty: (title: string) => createEmptyHtmlCardDocumentContent(title),
  normalize: (raw: unknown, title: string) => normalizeHtmlCardDocumentContent(raw, title),
  serialize: (value: HtmlCardDocumentContent) => serializeHtmlCardDocumentContent(value),
  // 内容版本：宿主写盘去重 + 预览重挂 iframe 共用这一个真源。
  // 版本变化 ⇒ 源码变了 ⇒ 必须重写 srcdoc；版本不变 ⇒ 一个字节都不动。
  getSceneVersion: (value: HtmlCardDocumentContent) => htmlCardContentVersion(value),
  // 预览自己按 documentId 订阅外部写并读盘：避免全局 revision 让房间内
  // 所有容器节点为一次无关写盘一起重读 + 重新 normalize（sketch 同款理由）。
  ownsDataRead: true,
} as const

registerContainerType(HTMLCARD_CONTAINER_SPEC)
