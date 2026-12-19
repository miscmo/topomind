import { createElement } from 'react'

import type { TopoMindPluginModule } from '../../public'
import { LearningStatisticsPageEntry } from './LearningStatisticsPageEntry.ts'

const plugin: TopoMindPluginModule = {
  activate(ctx) {
    ctx.log.info('activate learning statistics plugin', { reason: ctx.activationReason })

    ctx.subscriptions.push(
      ctx.views.register({
        viewId: 'learning.statistics',
        render: () =>
          createElement(LearningStatisticsPageEntry, {
            learning: ctx.learning,
            workspace: ctx.workspace,
            onBackHome: () => ctx.commands.execute('home.open'),
            log: ctx.log,
          }),
      }),
    )

    ctx.subscriptions.push(
      ctx.commands.register({
        commandId: 'learning.open',
        execute: async () => {
          await ctx.views.open('learning.statistics')
        },
      }),
    )
  },
}

export default plugin
