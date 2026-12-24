/**
 * features/layout 公共出口（应用壳 API 面）。
 *
 * layout 的壳组件/几何工具直接依赖 stores / GraphContext，属于「有状态的应用壳」，
 * 不是纯 UI atom，因此不能下沉到 shared。跨 feature（graph / right-panel / settings / ai-agent / documents）
 * 只允许从这里引用；外部不得再深引 Breadcrumb / useWorkspaceGeometry / NavRail 等内部路径。
 * 自身依赖的 CustomTitleBar / NavRail 内部业务（debug / learning-tracker）不随本出口暴露。
 */
export { default as LeftDockCollapseButton } from './LeftDockCollapseButton'
export { default as LeftDockLockButton } from './LeftDockLockButton'
export { ErrorBoundary } from './ErrorBoundary'
export { compactRoomPath, useRoomPathItems, useRoomPathNavigate } from './Breadcrumb/Breadcrumb'
export type { RoomPathItem } from './Breadcrumb/Breadcrumb'
export {
  resolveWorkspaceContainer,
  useWorkspaceGeometry,
} from './useWorkspaceGeometry'
export { HOST_VIEW_IDS } from './NavRail/navModel'
