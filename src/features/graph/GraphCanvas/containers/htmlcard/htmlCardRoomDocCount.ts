/**
 * 房间文档数（`room.docCount`）的**跨实例共享缓存**。
 *
 * 卡片要显示「这个房间有几篇文档」。朴素做法是每张卡片各自 `listTopoDocuments` ——
 * 房间里有 N 张卡片就是 N 次全量列目录，而且任何一次文档写盘都会让 N 张卡片一起
 * 重新列一遍。这里把结果做成按 roomPath 缓存的单一真源：
 *
 *   - 同一时刻同一房间只允许一次在途列目录（in-flight 去重）；
 *   - 订阅者只在数值真的变化时收到通知；
 *   - 失效由调用方按事件驱动（文档写盘 / 保存 / 卡片自己建了文档），不做轮询。
 *
 * 刻意不 import React / storage：门禁脚本可以在 Node 里直接真跑它的去重与通知语义。
 */

type Listener = () => void

const counts = new Map<string, number>()
const listeners = new Set<Listener>()
const inflight = new Map<string, Promise<void>>()

function emit(): void {
  for (const listener of listeners) listener()
}

/** 读缓存值；未知房间返回 0（与「还没列过目录」一致，避免闪烁成 undefined）。 */
export function readRoomDocCount(roomPath: string): number {
  return counts.get(roomPath) ?? 0
}

export function subscribeRoomDocCount(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * 重新列一次目录并更新缓存。
 *
 * 同一房间的并发调用共享同一次在途请求；`load` 抛错时把计数记为 0（列目录失败
 * 不该让卡片显示一个陈旧的旧值误导用户）。
 */
export function refreshRoomDocCount(
  roomPath: string,
  load: () => Promise<number>,
): Promise<void> {
  if (!roomPath) return Promise.resolve()
  const pending = inflight.get(roomPath)
  if (pending) return pending
  const task = (async () => {
    let next: number
    try {
      next = await load()
    } catch {
      next = 0
    }
    inflight.delete(roomPath)
    if (counts.get(roomPath) === next) return
    counts.set(roomPath, next)
    emit()
  })()
  inflight.set(roomPath, task)
  return task
}

/** 测试 / 门禁用：清空缓存与在途表。 */
export function resetRoomDocCountCache(): void {
  counts.clear()
  inflight.clear()
}
