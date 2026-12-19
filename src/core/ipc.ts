/**
 * 渲染侧 IPC 调用统一入口 —— 主进程能力的唯一类型化门面。
 *
 * 所有通道名都必须来自 `src/shared/ipc/contract.ts`：
 *   - `invokeIpc`  强类型 invoke：契约声明过签名的通道按签名校验参数与返回值；
 *   - `invokeChannel` 宽松 invoke：通道名仍受契约约束，载荷类型由封装方自证（存量 backend 用）；
 *   - `sendIpc`    单向 send：通道名受契约约束，参数按签名的元组检查；
 *   - `onIpc`      订阅接收通道：返回反订阅函数，通道名受契约约束。
 *
 * 非 Electron 环境（回归脚本、Vite 浏览器预览）没有 window.electronAPI：
 * invoke 系列返回 rejected Promise（与旧封装一致，不抛同步异常），
 * send / on 静默降级。
 */
import type { ElectronAPI } from '../types/electron-api.ts'
import type {
  IpcInvokeArgs,
  IpcInvokeChannel,
  IpcInvokeResult,
  IpcReceiveArgs,
  IpcReceiveChannel,
  IpcReceiveHandler,
  IpcSendArgs,
  IpcSendChannel,
} from '../shared/ipc/contract.ts'

function getApi(): ElectronAPI | null {
  if (typeof window === 'undefined') return null
  return window.electronAPI ?? null
}

/** 当前是否运行在注入了 preload 的 Electron 渲染环境。 */
export function hasElectronApi(): boolean {
  return getApi() !== null
}

/** 强类型 invoke：返回类型与参数类型取自契约（未声明的通道回退 unknown）。 */
export function invokeIpc<C extends IpcInvokeChannel>(
  channel: C,
  ...args: IpcInvokeArgs<C>
): Promise<IpcInvokeResult<C>> {
  const api = getApi()
  if (!api || typeof api.invoke !== 'function') {
    return Promise.reject(new Error(`IPC API 未就绪: ${channel}`))
  }
  const raw = (api.invoke as (channel: string, ...args: unknown[]) => Promise<unknown>)
  return raw(channel, ...args) as Promise<IpcInvokeResult<C>>
}

/** 宽松 invoke：通道名仍必须是契约里的 invoke 通道，参数与返回值由调用方负责。 */
export function invokeChannel(channel: IpcInvokeChannel, ...args: unknown[]): Promise<unknown> {
  const api = getApi()
  if (!api || typeof api.invoke !== 'function') {
    return Promise.reject(new Error(`IPC API 未就绪: ${channel}`))
  }
  return (api.invoke as (channel: string, ...args: unknown[]) => Promise<unknown>)(channel, ...args)
}

/** 单向 send（无返回值）；API 缺失时静默忽略，与 preload 的降级语义一致。 */
export function sendIpc<C extends IpcSendChannel>(channel: C, ...args: IpcSendArgs<C>): void {
  const api = getApi()
  if (!api || typeof api.send !== 'function') return
  const raw = api.send as (channel: string, ...args: unknown[]) => void
  raw(channel, ...args)
}

/**
 * 订阅主进程推送通道，返回反订阅函数。
 * 契约里声明过签名的通道，回调参数元组同样受类型约束。
 */
export function onIpc<C extends IpcReceiveChannel>(
  channel: C,
  handler: IpcReceiveHandler<C>,
): () => void {
  const api = getApi()
  if (!api || typeof api.on !== 'function' || typeof api.off !== 'function') return () => {}
  const raw = handler as unknown as (...args: IpcReceiveArgs<C>) => void
  api.on(channel, raw as (...args: unknown[]) => void)
  return () => {
    api.off(channel, raw as (...args: unknown[]) => void)
  }
}
