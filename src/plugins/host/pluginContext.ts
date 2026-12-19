import type {
  CommandApi,
  LearningApi,
  LearningDailyRecord,
  LearningStateSnapshot,
  LearningStatsMetaSnapshot,
  LoggingApi,
  LogEntrySnapshot,
  LogLevel,
  LogQueryInput,
  LogsApi,
  PerformanceApi,
  PerformanceMetricDefinition,
  PerformanceSample,
  PluginDiagnosticsSnapshot,
  PluginsApi,
  UiApi,
  ViewApi,
  WorkspaceApi,
} from '../public/api'
import type { ActivationReason, PluginContext } from '../public/plugin'
import type { PluginManifest, PluginPermission } from '../public/manifest'
import type { Disposable } from '../public/disposables'
import type { PluginRegistry } from './pluginRegistry'
import {
  API_PERMISSION_MAP,
  PluginPermissionError,
  requirePluginPermission,
} from './pluginPermissions.ts'
import { freezePluginManifest } from './pluginManifest.ts'
import { logger } from '../../core/logger.ts'

export interface PluginHostServices {
  getCurrentWorkspaceId(): string | null
  subscribeCurrentWorkspaceId(listener: (workspaceId: string | null) => void): Disposable
  getLearningState(): LearningStateSnapshot
  subscribeLearningState(listener: (state: LearningStateSnapshot) => void): Disposable
  getLearningMeta(workspaceId?: string | null): Promise<LearningStatsMetaSnapshot | null>
  getLearningSummary(workspaceId: string | null | undefined, days: number): Promise<Record<string, number>>
  getLearningDailyRecord(workspaceId: string | null | undefined, date: string): Promise<LearningDailyRecord | null>
  getLearningDailyRecords(workspaceId: string | null | undefined, dates: string[]): Promise<Record<string, LearningDailyRecord | null>>
  getLogBuffer(): Promise<LogEntrySnapshot[]>
  getLogAvailableDates(): Promise<string[]>
  queryLogs(input?: LogQueryInput): Promise<LogEntrySnapshot[]>
  exportJsonl?(date?: string | null): Promise<string>
  /** P3：一键诊断包（二次脱敏后的 JSON 字符串），旧宿主可不实现。 */
  exportBundle?(): Promise<string>
  /** v3 P0：主进程唯一等级阈值的运行时入口，旧宿主可不实现。 */
  getLogLevel?(): Promise<LogLevel>
  setLogLevel?(level: LogLevel): Promise<LogLevel>
  subscribeLogLevel?(listener: (level: LogLevel) => void): Disposable
  subscribeLogs(listener: (entry: LogEntrySnapshot) => void): Disposable
  getPerformanceMetricDefinitions(): PerformanceMetricDefinition[]
  queryPerformanceSamples(input?: { date?: string | null }): Promise<PerformanceSample[]>
  subscribePerformanceSamples(listener: (sample: PerformanceSample) => void, input?: { date?: string | null }): Disposable
  listPluginDiagnostics(): PluginDiagnosticsSnapshot[]
  getPluginDiagnostics(pluginId: string): PluginDiagnosticsSnapshot | null
  subscribePluginDiagnostics(listener: (diagnostics: PluginDiagnosticsSnapshot[]) => void): Disposable
  retryPluginActivation(pluginId: string): Promise<void>
  openView(viewId: string): Promise<void>
  executeCommand(commandId: string, args?: unknown): Promise<void>
  notify(input: { title: string; message?: string; level?: 'info' | 'warn' | 'error' }): void
  log(level: 'info' | 'warn' | 'error', pluginId: string, message: string, details?: unknown): void
}

const defaultHostServices: PluginHostServices = {
  getCurrentWorkspaceId() {
    return null
  },
  subscribeCurrentWorkspaceId() {
    return { dispose() {} }
  },
  getLearningState() {
    return {
      isActive: false,
      todayDuration: 0,
      currentSession: null,
      meta: null,
    }
  },
  subscribeLearningState() {
    return { dispose() {} }
  },
  async getLearningMeta() {
    return null
  },
  async getLearningSummary() {
    return {}
  },
  async getLearningDailyRecord() {
    return null
  },
  async getLearningDailyRecords() {
    return {}
  },
  async getLogBuffer() {
    return []
  },
  async getLogAvailableDates() {
    return []
  },
  async queryLogs() {
    return []
  },
  async getLogLevel() {
    return 'INFO' as LogLevel
  },
  async setLogLevel(level: LogLevel) {
    return level
  },
  subscribeLogLevel() {
    return { dispose() {} }
  },
  subscribeLogs() {
    return { dispose() {} }
  },
  getPerformanceMetricDefinitions() {
    return []
  },
  async queryPerformanceSamples() {
    return []
  },
  subscribePerformanceSamples() {
    return { dispose() {} }
  },
  listPluginDiagnostics() {
    return []
  },
  getPluginDiagnostics() {
    return null
  },
  subscribePluginDiagnostics() {
    return { dispose() {} }
  },
  async retryPluginActivation(pluginId) {
    throw new Error(`retryPluginActivation() host service is not configured for plugin: ${pluginId}`)
  },
  async openView() {
    throw new Error('openView() host service is not configured')
  },
  async executeCommand() {
    throw new Error('executeCommand() host service is not configured')
  },
  notify() {
    // Default notification sink keeps development builds quiet when no host adapter is wired.
  },
  log(level, pluginId, message, details) {
    const prefix = `[plugin:${pluginId}] ${message}`
    const args = details === undefined ? [prefix] : [prefix, details]

    if (level === 'error') {
      void logger.error('plugin', ...args)
      return
    }

    if (level === 'warn') {
      void logger.warn('plugin', ...args)
      return
    }

    void logger.info('plugin', ...args)
  },
}

function reportPermissionError(
  hostServices: PluginHostServices,
  manifest: PluginManifest,
  error: PluginPermissionError,
): never {
  hostServices.log('warn', manifest.id, error.message, {
    permission: error.permission,
    apiMethod: error.apiMethod,
  })
  throw error
}

function assertPermission(
  hostServices: PluginHostServices,
  manifest: PluginManifest,
  permission: PluginPermission,
  apiMethod: keyof typeof API_PERMISSION_MAP,
): void {
  try {
    requirePluginPermission(manifest, permission, apiMethod)
  } catch (error) {
    if (error instanceof PluginPermissionError) {
      reportPermissionError(hostServices, manifest, error)
    }

    throw error
  }
}

function reportBindingFailure(
  registry: PluginRegistry,
  manifest: PluginManifest,
  contributionType: 'view' | 'command' | 'widget',
  contributionId: string,
  error: unknown,
): never {
  registry.markBindingFailed(manifest.id, contributionType, contributionId, error)
  throw error
}

export function createPluginContext(input: {
  manifest: PluginManifest
  activationReason: ActivationReason
  registry: PluginRegistry
  hostServices?: Partial<PluginHostServices>
}): PluginContext {
  const hostServices: PluginHostServices = {
    ...defaultHostServices,
    ...input.hostServices,
  }
  const subscriptions: PluginContext['subscriptions'] = []
  // 权限判定与 ctx.manifest 必须共用同一份只读快照，否则插件可在运行时改写
  // manifest.permissions 自增权限。生产路径的 manifest 已在校验时冻结，这里
  // 再兜一层，覆盖直接调用 createPluginContext 的宿主 / 测试代码。
  const manifest = freezePluginManifest(input.manifest)

  const workspace: WorkspaceApi = {
    getCurrentWorkspaceId() {
      assertPermission(hostServices, manifest, 'workspace.read', 'workspace.getCurrentWorkspaceId')
      return hostServices.getCurrentWorkspaceId()
    },
    subscribeCurrentWorkspaceId(listener) {
      assertPermission(hostServices, manifest, 'workspace.observe', 'workspace.subscribeCurrentWorkspaceId')
      return hostServices.subscribeCurrentWorkspaceId(listener)
    },
  }

  const learning: LearningApi = {
    getState() {
      assertPermission(hostServices, manifest, 'learning.read', 'learning.getState')
      return hostServices.getLearningState()
    },
    subscribeState(listener) {
      assertPermission(hostServices, manifest, 'learning.observe', 'learning.subscribeState')
      return hostServices.subscribeLearningState(listener)
    },
    getMeta(workspaceId) {
      assertPermission(hostServices, manifest, 'learning.read', 'learning.getMeta')
      return hostServices.getLearningMeta(workspaceId)
    },
    getSummary(definition) {
      assertPermission(hostServices, manifest, 'learning.read', 'learning.getSummary')
      return hostServices.getLearningSummary(definition.workspaceId, definition.days)
    },
    getDailyRecord(definition) {
      assertPermission(hostServices, manifest, 'learning.read', 'learning.getDailyRecord')
      return hostServices.getLearningDailyRecord(definition.workspaceId, definition.date)
    },
    getDailyRecords(definition) {
      assertPermission(hostServices, manifest, 'learning.read', 'learning.getDailyRecords')
      return hostServices.getLearningDailyRecords(definition.workspaceId, definition.dates)
    },
  }

  const logs: LogsApi = {
    getBuffer() {
      assertPermission(hostServices, manifest, 'logs.read', 'logs.getBuffer')
      return hostServices.getLogBuffer()
    },
    getAvailableDates() {
      assertPermission(hostServices, manifest, 'logs.read', 'logs.getAvailableDates')
      return hostServices.getLogAvailableDates()
    },
    query(definition) {
      assertPermission(hostServices, manifest, 'logs.read', 'logs.query')
      return hostServices.queryLogs(definition)
    },
    async exportJsonl(date) {
      assertPermission(hostServices, manifest, 'logs.read', 'logs.export')
      return hostServices.exportJsonl ? hostServices.exportJsonl(date) : ''
    },
    async exportBundle() {
      assertPermission(hostServices, manifest, 'logs.read', 'logs.exportBundle')
      return hostServices.exportBundle ? hostServices.exportBundle() : ''
    },
    async getLevel() {
      assertPermission(hostServices, manifest, 'logs.read', 'logs.getLevel')
      return hostServices.getLogLevel ? hostServices.getLogLevel() : 'INFO'
    },
    async setLevel(level) {
      assertPermission(hostServices, manifest, 'log.write', 'logs.setLevel')
      return hostServices.setLogLevel ? hostServices.setLogLevel(level) : level
    },
    subscribeLevel(listener) {
      assertPermission(hostServices, manifest, 'logs.subscribe', 'logs.subscribeLevel')
      return hostServices.subscribeLogLevel ? hostServices.subscribeLogLevel(listener) : { dispose() {} }
    },
    subscribe(listener) {
      assertPermission(hostServices, manifest, 'logs.subscribe', 'logs.subscribe')
      return hostServices.subscribeLogs(listener)
    },
  }

  const performance: PerformanceApi = {
    getMetricDefinitions() {
      assertPermission(hostServices, manifest, 'performance.read', 'performance.getMetricDefinitions')
      return hostServices.getPerformanceMetricDefinitions()
    },
    querySamples(inputValue) {
      assertPermission(hostServices, manifest, 'performance.read', 'performance.querySamples')
      return hostServices.queryPerformanceSamples(inputValue)
    },
    subscribeSamples(listener, inputValue) {
      assertPermission(hostServices, manifest, 'performance.subscribe', 'performance.subscribeSamples')
      return hostServices.subscribePerformanceSamples(listener, inputValue)
    },
  }

  const plugins: PluginsApi = {
    listDiagnostics() {
      assertPermission(hostServices, manifest, 'plugins.diagnostics.read', 'plugins.listDiagnostics')
      return hostServices.listPluginDiagnostics()
    },
    getDiagnostics(pluginId) {
      assertPermission(hostServices, manifest, 'plugins.diagnostics.read', 'plugins.getDiagnostics')
      return hostServices.getPluginDiagnostics(pluginId)
    },
    subscribeDiagnostics(listener) {
      assertPermission(hostServices, manifest, 'plugins.diagnostics.read', 'plugins.subscribeDiagnostics')
      return hostServices.subscribePluginDiagnostics(listener)
    },
    retryActivation(pluginId) {
      assertPermission(hostServices, manifest, 'plugins.diagnostics.retry', 'plugins.retryActivation')
      return hostServices.retryPluginActivation(pluginId)
    },
  }

  const views: ViewApi = {
    register(definition) {
      assertPermission(hostServices, manifest, 'view.register', 'views.register')
      try {
        return input.registry.bindView(manifest.id, definition)
      } catch (error) {
        return reportBindingFailure(input.registry, manifest, 'view', definition.viewId, error)
      }
    },
    open(viewId) {
      assertPermission(hostServices, manifest, 'view.open', 'views.open')
      return hostServices.openView(viewId)
    },
  }

  const commands: CommandApi = {
    register(definition) {
      assertPermission(hostServices, manifest, 'command.register', 'commands.register')
      try {
        return input.registry.bindCommand(manifest.id, definition)
      } catch (error) {
        return reportBindingFailure(input.registry, manifest, 'command', definition.commandId, error)
      }
    },
    async execute(commandId, args) {
      assertPermission(hostServices, manifest, 'command.execute', 'commands.execute')
      await hostServices.executeCommand(commandId, args)
    },
  }

  const ui: UiApi = {
    registerWidget(definition) {
      assertPermission(hostServices, manifest, 'widget.register', 'ui.registerWidget')
      try {
        return input.registry.bindWidget(manifest.id, definition)
      } catch (error) {
        return reportBindingFailure(input.registry, manifest, 'widget', definition.widgetId, error)
      }
    },
    notify(inputValue) {
      assertPermission(hostServices, manifest, 'ui.notify', 'ui.notify')
      hostServices.notify(inputValue)
    },
  }

  const log: LoggingApi = {
    info(message, details) {
      assertPermission(hostServices, manifest, 'log.write', 'log.write')
      hostServices.log('info', manifest.id, message, details)
    },
    warn(message, details) {
      assertPermission(hostServices, manifest, 'log.write', 'log.write')
      hostServices.log('warn', manifest.id, message, details)
    },
    error(message, details) {
      assertPermission(hostServices, manifest, 'log.write', 'log.write')
      hostServices.log('error', manifest.id, message, details)
    },
  }

  return {
    pluginId: manifest.id,
    manifest,
    activationReason: input.activationReason,
    subscriptions,
    workspace,
    views,
    commands,
    ui,
    learning,
    logs,
    performance,
    plugins,
    log,
  }
}
