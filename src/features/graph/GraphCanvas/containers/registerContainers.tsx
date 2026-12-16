/**
 * 容器渲染器静态装配点（v1 不走插件系统）。
 *
 * 新增一种容器只需在这里加一行注册 + 一个 spec：外层关系树、选中、LOD、
 * 从属校验、生命周期搬运全部零改动。Editor 必须 lazy，主 chunk 不含编辑器实现。
 *
 * v1.4：编辑由 ContainerFullscreenEditorHost 全屏承载，与画布缩放彻底解耦，
 * 因此不再有「进入编辑所需的最小显示百分比」这类门槛。
 */
import { lazy } from 'react'
import { registerContainerRenderer } from './containerRenderers'
import { ContainerSvgPreview } from './ContainerSvgPreview'
import { EXCALIDRAW_CONTAINER_TYPE } from '../../../documents/ExcalidrawDocument/excalidrawDocumentTypes'
import { CARDSPEC_CONTAINER_TYPE } from '../../../documents/CardSpecDocument/cardSpecTypes'
import { IMAGE_CONTAINER_TYPE } from '../../../documents/ImageDocument/imageDocumentTypes'
import { CardSpecPreview } from './cardspec/CardSpecPreview'
import { ImageContainerPreview } from './image/ImageContainerPreview'
import { SketchCanvasPreview } from './sketch/SketchCanvasPreview'
import { SKETCH_CONTAINER_TYPE } from '../../../documents/SketchDocument/sketchDocumentTypes'
import { HtmlCardPreview } from './htmlcard/HtmlCardPreview'
import { HTMLCARD_CONTAINER_TYPE } from '../../../documents/HtmlCardDocument/htmlCardDocumentTypes'
import './excalidrawContainerType'
import './cardSpecContainerType'
import './imageContainerType'
import './sketchContainerType'
import './htmlCardContainerType'

const ExcalidrawEditor = lazy(() => import('./ExcalidrawContainerEditor').then(m => ({
  default: m.ExcalidrawContainerEditor,
})))

const CardSpecEditor = lazy(() => import('./cardspec/CardSpecEditor').then(m => ({
  default: m.CardSpecEditor,
})))

const ImageEditor = lazy(() => import('./image/ImageContainerEditor').then(m => ({
  default: m.ImageContainerEditor,
})))

// 画板编辑器含工具栏 / 命中检测 / 文本浮层，体积不小，必须 lazy。
const SketchEditor = lazy(() => import('./sketch/SketchContainerEditor').then(m => ({
  default: m.SketchContainerEditor,
})))

registerContainerRenderer({
  type: EXCALIDRAW_CONTAINER_TYPE,
  Preview: ContainerSvgPreview,
  Editor: ExcalidrawEditor,
})

registerContainerRenderer({
  type: CARDSPEC_CONTAINER_TYPE,
  Preview: CardSpecPreview,
  Editor: CardSpecEditor,
})

registerContainerRenderer({
  type: IMAGE_CONTAINER_TYPE,
  Preview: ImageContainerPreview,
  Editor: ImageEditor,
})

// sketch 画板：预览自己按 documentId 订阅外部写、version 不变零重绘（见 SketchCanvasPreview）。
registerContainerRenderer({
  type: SKETCH_CONTAINER_TYPE,
  Preview: SketchCanvasPreview,
  Editor: SketchEditor,
})

// HTML 卡片：预览即最终形态 —— 内容是模型写的整段源码，没有可视化编辑器，
// 因此**不注册 Editor** 且标记 interactivePreview，让 ContainerCard 双击时不开
// 全屏会话（否则会开出一个「容器缺少编辑器」的空页）。
registerContainerRenderer({
  type: HTMLCARD_CONTAINER_TYPE,
  Preview: HtmlCardPreview,
  interactivePreview: true,
})
