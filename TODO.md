# TODO

## [ ] 附件存储配置保存后，让已加载的图片自动重新加载（方案 B：事件广播 + 缓存失效）

- **状态**：待办（未开始，仅方案记录，代码未改动）
- **记录日期**：2026-12-09
- **背景**：设置页保存 COS 配置后回到主页，图片仍不显示；重启软件才恢复。上一轮已修好「配置被整文件覆盖抹掉」的问题（`fs:patchAppConfig` + `workspace-config-io.js`），本项只解决「界面不刷新」。
- **明确不做**：不整页 `window.location.reload()`（会丢掉已打开的标签页与编辑态）、不加手动刷新按钮、不再改 `_config.json` 多所有者写入链路。

### 根因（源码实证）

| 位置 | 问题 |
| --- | --- |
| `electron/services/storage/storage-runtime.js:77-99`、`storage-facade.js:241-257` | 主进程每次取门面都重读 `_config.json`，配置/凭证指纹变化即 `facade.reload()` 重建 COS 适配器并清缓存 → **主进程侧保存即生效，不需要重启** |
| `src/features/graph/GraphCanvas/containers/cardspec/useCardAssetUrl.ts:13-27` | 模块级 `cache`，解析失败 `cache.set(key, null)` 永久记住「资源缺失」，无失效入口 |
| `src/App.tsx:114-129` | 首页 `visibility:hidden` 常驻挂载，设置页回来不重新挂载 → `useHomeKnowledgeBases.ts:167-169` 的 `loadKBList` 不重跑，封面 `coverUrl` 仍是配置前失败留下的 `null`（`114-117` 静默吞错） |
| `src/features/kb/components/KnowledgeBaseGrid.tsx:107` | `<img onError>` 直接隐藏图片，不会重试 |

重启 = JS 上下文重建 → 上述缓存全清 → 图片恢复。因此只需在配置变更时通知界面「重来一次」。

### 方案 B 落地清单

1. **主进程广播**：`electron/main.js` 的 `storage:config:save`（951-1010）、`storage:credentials:unlock`（1012）、`storage:credentials:clear`（1018）在成功落盘/变更凭证后，统一发一条
   `win && !win.isDestroyed() && win.webContents.send('storage:config-changed', { workDir, epoch: Date.now() })`
   （写法对齐 `main.js:1159`）。失败分支不发。
2. **preload 白名单**：`electron/preload.js:65-74` 的 `ALLOWED_RECEIVE_CHANNELS` 加 `storage:config-changed`。注意 `scripts/verify-logging.mts:217` 会解析该白名单，别漏同步。渲染层用现成的 `window.electronAPI.on/off`（`preload.js:242/262`）。
3. **渲染层单点订阅**：新增一个极小模块（建议 `src/core/storage/storageConfigEpoch.ts`），用 `useSyncExternalStore` 维护一个递增 `epoch`，只开一处 IPC 监听；导出 `useAssetEpoch()`。不要每个 hook 各开一个监听。
4. **`useCardAssetUrl.ts`**：导出 `invalidateCardAssetUrlCache()` 清 `cache` 与 `inflight`；`useCardAssetUrl` 的 `useEffect` 依赖加 `epoch` 触发重新解析。保留 `cancelled` 保护，避免旧请求回写覆盖新结果。此处一处改动覆盖全部画布图片（`CardComponentView.tsx` 三处 + poster、`ImageContainerEditor.tsx`、`ImageContainerPreview.tsx` 共用）。
5. **`useHomeKnowledgeBases.ts`**：`loadKBList` 的 effect 订阅 `epoch` 后重跑（已有 `requestSeqRef` 防串包，不要另起一套并发控制）。
6. **`KnowledgeBaseGrid.tsx`**：`img` 的 `key` 带 `epoch`，让被 `onError` 隐藏的节点重建，并复位 `data-cover-fallback` 的 `hidden` 状态。
7. **清点确认（不漏链路）**：`useKBSettingsDialogModel.ts:226` 的 KB 设置封面在对话框打开时读取，通常会自然恢复，验收时确认；文档静态渲染禁止 `img`（`smartDocumentStaticHtml.ts:80`）、`excalidrawAssets.ts` 是字体 CDN，均不在范围。
8. **可选加固**：主进程保存后主动 `await getStorageFacade(workDir)` 预热一次，消除首批并发图片请求落在旧 facade 的竞态（`storage-runtime.js` 的 `pending` 已按签名合并同批请求）。

### 验收标准

- 不重启进程、不刷新页面：保存 COS 配置 → 回主页，知识库封面显示；进入画布，卡片图片/图片容器显示。
- 已打开的标签页、未保存的编辑态保持不变（这是选 B 而非整页 reload 的唯一理由）。
- `_config.json` 的 `storage` 段、密钥库状态不受影响；保存失败时不广播、界面不抖动。

### 门禁 / 命令

```
cd D:/Code/topomind_latest/topomind
npm run typecheck
npx eslint <改动文件>          # electron/main.js、preload.js、新增模块与相关 tsx
npm run verify:storage:config:persistence
npm run verify:storage:config:restart:gui   # 9265：扩展断言「保存后不重启也能显示图片」
npm run build                 # GUI 前先备份旧 dist 到 /tmp/tm-dist-backup-*
npm run verify                # 全量 ALL_VERIFY_PASSED
```

新增源文件后跑 `npm run gen:coverage`；若新增 `logAction` 引用点跑 `npm run gen:coverage`，改动事件目录则加跑 `npm run gen:events`。GUI 夹具必须走 `app:window:close` 正常退出（Windows safeStorage 强杀后跨进程解密失败）。
