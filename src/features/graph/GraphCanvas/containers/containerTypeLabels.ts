/**
 * 容器类型的中文显示名（header 上的类型标记、右键菜单文案共用）。
 *
 * 领域注册表（containerTypes.ts）刻意只有 id / schema / normalize 这些机器字段，
 * 不含任何面向用户的文案；显示名单独放这里，新增容器类型时补一行即可。
 */
import { CARDSPEC_CONTAINER_TYPE } from '../../../documents/CardSpecDocument/cardSpecTypes'
import { EXCALIDRAW_CONTAINER_TYPE } from '../../../documents/ExcalidrawDocument/excalidrawDocumentTypes'
import { HTMLCARD_CONTAINER_TYPE } from '../../../documents/HtmlCardDocument/htmlCardDocumentTypes'
import { IMAGE_CONTAINER_TYPE } from '../../../documents/ImageDocument/imageDocumentTypes'
import { SKETCH_CONTAINER_TYPE } from '../../../documents/SketchDocument/sketchDocumentTypes'

const CONTAINER_TYPE_LABELS: Record<string, string> = {
  [EXCALIDRAW_CONTAINER_TYPE]: '流程图',
  [CARDSPEC_CONTAINER_TYPE]: '知识卡片',
  [IMAGE_CONTAINER_TYPE]: '图片',
  [SKETCH_CONTAINER_TYPE]: '画板',
  [HTMLCARD_CONTAINER_TYPE]: 'HTML 卡片',
}

/** 未知类型回落成 id 本身：宁可显示英文标识，也不要显示空白。 */
export function getContainerTypeLabel(type: string | undefined): string {
  if (!type) return '容器'
  return CONTAINER_TYPE_LABELS[type] ?? type
}
