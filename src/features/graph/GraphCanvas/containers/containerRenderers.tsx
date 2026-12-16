/**
 * 容器渲染层注册表。
 *
 * 领域层按 container.type 决定「数据是什么」，渲染层按同一 key 决定「怎么画」。
 * Preview 挂在节点内（只读 SVG），Editor 由全屏宿主按会话 lazy 挂载，
 * 全局同时最多一个实例：万级节点画布里绝不能为每个容器挂载编辑器。
 */
import type { ComponentType } from 'react'
import type { KnowledgeNodeData } from '../../../../types/graph'

export interface ContainerPreviewProps {
  nodeId: string
  documentId: string
  /** 节点磁盘路径（相对 kbs）；媒体类载荷（cardspec）解析 _docs/assets/ 资源时必须。 */
  cardPath: string
  content: unknown
  title: string
  /** 预览可见性（远景 LOD 下线后恒 true）；媒体资源解析仍用它作 enabled 闸门。 */
  visible: boolean
  /**
   * 可选：图片类预览在图片成功解码后上报原始像素，供节点按宽高比自适应。
   * 只在 src / 尺寸变化时回调，其他容器类型忽略此参数。
   */
  onIntrinsicSize?: (width: number, height: number) => void
  /**
   * 可选：节点数据快照。
   *
   * 只有 HTML 卡片需要 —— 它要显示实时值（子节点数 / 是否有文档 / 关联文档数），
   * 而这些值在 node.data 上。**由 ContainerCard 顺手传下来，而不是让预览自己去订阅
   * 全图 store**：万级节点房间里每张卡片各订阅一次 nodes 数组，等于每次写盘都
   * 让 N 张卡片各跑一遍 O(N) 查找。
   */
  nodeData?: KnowledgeNodeData
  /** 可选：节点是否选中。HTML 卡片据此决定交互态蒙版开合；其他预览忽略。 */
  selected?: boolean
  /** 可选：画布是否只读。只读时 HTML 卡片恒盖蒙版并拒绝一切 action；其他预览忽略。 */
  readOnly?: boolean
}

export interface ContainerEditorProps {
  nodeId: string
  documentId: string
  cardPath: string
  content: unknown
  title: string
  /** 全屏会话期间恒为 true；保留字段供渲染器做 viewMode / 事件闸门双保险。 */
  active: boolean
  onChange: (next: unknown) => void
}

export interface ContainerRendererRegistration {
  type: string
  Preview: ComponentType<ContainerPreviewProps>
  /**
   * 必须是 React.lazy 产出的组件，保证主 chunk 不含编辑器实现。
   * 可选：只读容器（如 sketch 画板在 P2 之前的阶段）可以先只注册预览，
   * 全屏宿主对缺失 Editor 已有兜底提示，不注册即「双击只放大看、不可编辑」。
   */
  Editor?: ComponentType<ContainerEditorProps>
  /**
   * 可选：预览本身就是最终形态，双击不得打开全屏编辑会话。
   *
   * HTML 卡片用：它的内容是模型写的整段源码，没有可视化编辑器可言（设计决策 #2）。
   * 不设这个标记时 ContainerCard 会对任何有 renderer 的容器调 activate()，于是双击
   * 会开出一个「容器缺少编辑器」的空全屏页 —— 比什么都不发生更糟。
   */
  interactivePreview?: boolean
}

const CONTAINER_RENDERER_REGISTRY = new Map<string, ContainerRendererRegistration>()

export function registerContainerRenderer(registration: ContainerRendererRegistration): void {
  if (!registration?.type) throw new Error('容器渲染器注册失败：缺少 type')
  CONTAINER_RENDERER_REGISTRY.set(registration.type, registration)
}

export function getContainerRenderer(type: string): ContainerRendererRegistration | undefined {
  return CONTAINER_RENDERER_REGISTRY.get(type)
}

export function listContainerRenderers(): ContainerRendererRegistration[] {
  return [...CONTAINER_RENDERER_REGISTRY.values()]
}
