import type { SecondaryViewContribution } from '../extension-points/secondaryViews'

export const PLUGIN_KINDS = ['builtin', 'local-trusted'] as const
export type PluginKind = (typeof PLUGIN_KINDS)[number]

export type PluginActivationEvent =
  | 'onAppReady'
  | 'onWorkspaceReady'
  | `onCommand:${string}`
  | `onViewOpen:${string}`

export const PLUGIN_PERMISSIONS = [
  'workspace.read',
  'workspace.observe',
  'learning.read',
  'learning.observe',
  'logs.read',
  'logs.subscribe',
  'performance.read',
  'performance.subscribe',
  'plugins.diagnostics.read',
  'plugins.diagnostics.retry',
  'storage.plugin.read',
  'storage.plugin.write',
  'view.register',
  'view.open',
  'command.register',
  'command.execute',
  'widget.register',
  'analytics.register',
  'ui.notify',
  'ui.openExternal',
  'log.write',
] as const

export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number]

export type ContributionType = 'view' | 'command' | 'widget' | 'setting' | 'analytics'

/**
 * 静态贡献记录：宿主扫描 manifest 时生成的纯数据描述。
 * 属于插件公开契约（application 层可通过 `plugins/public` 读取），故置于 public。
 */
export interface StaticContributionRecord {
  pluginId: string
  contributionType: ContributionType
  contributionId: string
  activationEvents: string[]
  manifestData: Record<string, unknown>
}

export interface CommandContribution {
  id: string
  title: string
}

export interface WidgetContribution {
  id: string
  title: string
  placement: 'titlebar' | 'home'
}

export interface SettingContribution {
  key: string
  type: 'string' | 'number' | 'boolean'
  title: string
  default?: unknown
}

export interface AnalyticsContribution {
  id: string
  title: string
}

/**
 * 左侧全局导航栏图标。点击时执行 openCommand，由命令桥按需激活插件，
 * 因此不需要运行时 renderer，纯静态声明即可被宿主发现。
 * id 建议与 secondaryViews 的 viewId 一致，便于激活态高亮。
 */
export interface NavItemContribution {
  id: string
  title: string
  icon?: string
  group?: 'workspace' | 'tools' | 'account'
  order?: number
  openCommand: string
}

export interface PluginContributes {
  secondaryViews?: SecondaryViewContribution[]
  commands?: CommandContribution[]
  widgets?: WidgetContribution[]
  settings?: SettingContribution[]
  analytics?: AnalyticsContribution[]
  navItems?: NavItemContribution[]
}

export interface PluginManifest {
  id: string
  name: string
  displayName: string
  description?: string
  version: string
  hostVersion: string
  kind: PluginKind
  entry: string
  activationEvents: PluginActivationEvent[]
  permissions: PluginPermission[]
  contributes?: PluginContributes
}
