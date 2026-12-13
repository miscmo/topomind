/**
 * 首屏空闲预热：把「第一次打开知识库」的两笔冷态成本挪到启动后的空闲期。
 *
 * 【实测背景 2026-12-12】真实工作区冷启动后首次打开知识库，点击到图谱页挂载
 * 3.4s，随后 room_load 1930ms（readMs 1925、applyMs 5，只有 22 个节点），
 * 同时 app_startup 的 layout-settlement 1901ms、一条 1885ms 的 longtask。
 * 也就是说：GraphPage 的 lazy chunk 首次解析 + 启动归位结算（Blink 全文档
 * Layout 冷态初始化）与 room_load 的 IPC 回调撞在同一帧，主线程被同步占住，
 * 读盘指标是被拖出来的假耗时；之后打开任何房间只要 81~159ms。
 *
 * 【为什么挂真实菜单组件】启动归位只能由真实覆盖层组件挂载一次来预付
 * （同构假 DOM 走增量布局，见 startupLayoutSettlement.ts 的证伪清单）。
 * 这里复用同一个 GraphPageContextMenu，用一份临时 per-tab store 走完整测量，
 * 结算完成后立刻卸载 DOM，不在启动期残留任何覆盖层节点。
 *
 * 组件与 GraphPage 由同一个 lazy chunk 导出：挂载它即完成整块画布 chunk 的
 * 加载 / 解析 / 模块求值，用户第一次点击知识库时不再需要现场做这件事。
 * 全局一次性结算标记 + in-flight 复用保证 GraphPage 里的调用不会重复付账。
 *
 * 【主进程侧冷态】pi 会话列表首次调用要做一次性的 migrateFromLegacy + JSONL
 * 扫描，A/B 实测 955ms 主进程同步阻塞；原本由左栏 AI 面板在用户第一次打开
 * 知识库时触发，会把同批发出的 fs:readGraphMeta（实测 3ms）一起拖成慢 IPC。
 * 这里只发一次只读 list()，把这笔成本也放进空闲期：不创建空会话、不动会话真源，
 * 与渲染进程的结算分属两个进程，两者并行、不叠加预热时长。
 */
import { memo, useEffect, useRef, useState } from 'react'
import { piSessions } from '@/core/pi-backend'
import GraphPageContextMenu from './GraphPageContextMenu'
import { createContextMenuStore, type ContextMenuStoreApi } from '../model/contextMenuStore'
import { settleStartupLayout } from '../model/startupLayoutSettlement'

export default memo(function StartupGraphWarmup() {
  const storeRef = useRef<ContextMenuStoreApi | null>(null)
  if (!storeRef.current) storeRef.current = createContextMenuStore()
  const [done, setDone] = useState(false)

  useEffect(() => {
    let cancelled = false
    // 主进程冷态与下面的渲染进程结算同时起步（不同进程，可并行）。
    try { void piSessions.list().catch(() => {}) } catch { /* 非桌面环境下无 IPC */ }
    const store = storeRef.current
    if (!store) return
    void settleStartupLayout(store).then(() => {
      if (!cancelled) setDone(true)
    })
    return () => { cancelled = true }
  }, [])

  // 结算态菜单本身 opacity:0 / 移出视口 / 不接事件；结算结束马上卸载。
  return done ? null : <GraphPageContextMenu store={storeRef.current} />
})
