/**
 * Electron IPC API 类型定义
 * 统一 renderer 与 preload 之间的 IPC 接口类型。
 *
 * 通道清单与载荷签名真源在 `src/shared/ipc/contract.ts`；这里只描述 preload 暴露的
 * window.electronAPI 形状，所有通道名都受契约联合类型约束（拼错通道在编译期即报错）。
 */
import type {
  IpcInvokeArgs,
  IpcInvokeChannel,
  IpcInvokeResult,
  IpcReceiveChannel,
  IpcSendArgs,
  IpcSendChannel,
  WindowControlsState,
} from '../shared/ipc/contract.ts'

export type { WindowControlsState }

export interface ElectronAPI {
  invoke<C extends IpcInvokeChannel>(
    channel: C,
    ...args: IpcInvokeArgs<C>
  ): Promise<IpcInvokeResult<C>>
  send<C extends IpcSendChannel>(channel: C, ...args: IpcSendArgs<C>): void
  /** 接收通道载荷来自跨进程边界，回调统一按 unknown 校验后再收窄。 */
  on<C extends IpcReceiveChannel>(channel: C, handler: (...args: unknown[]) => void): void
  off<C extends IpcReceiveChannel>(channel: C, handler: (...args: unknown[]) => void): void
  /**
   * P2 因果链透传：渲染侧把当前 traceId 镜像给 preload 的 IPC 审计层。
   * 只改 preload 闭包变量，不发起 IPC，因此不会触发审计自放大。
   */
  setTraceContext?(traceId: string | null): void
  isElectron?: boolean
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI
  }
}
