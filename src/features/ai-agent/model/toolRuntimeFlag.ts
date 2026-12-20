/**
 * Phase 1 过渡开关：工具在主进程执行（'main'，缺省）还是回退渲染层的
 * pi:tool:request 反向链路（'renderer'）。
 *
 * 只用于排障与灰度回退，不写进任何持久化配置；改 localStorage 后刷新生效。
 * 主进程侧对应字段是 PiStartPayload.toolRuntime（见 shared/ipc/pi-types.ts）。
 */
export type AgentToolRuntimeMode = 'main' | 'renderer'

const STORAGE_KEY = 'topomind:ai-tool-runtime'

export function readAgentToolRuntimeMode(): AgentToolRuntimeMode {
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEY) === 'renderer') return 'renderer'
  } catch {
    // localStorage 不可用按默认（主进程执行）处理。
  }
  return 'main'
}
