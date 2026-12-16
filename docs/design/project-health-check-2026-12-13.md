# TopoMind 全项目体检报告

> 体检时间：2026-12-13 22:2x（Asia/Shanghai）
> 基线：`topomind/` main `daabbe1`（未 push），工作区仅 `?? .openidea/`，代码即 HEAD 状态
> 方法：静态取证（536 个 TS/TSX、39 个 electron/*.js、119 个 scripts 文件）+ 门禁实跑 + 与 `docs/design/ui-architecture-audit-2026-12-07.md` 逐项对照
> 未做：真机 GUI 截图验收、依赖 CVE 扫描（本轮未联网跑 `npm audit`）

---

## 一、结论先行

**这是一个工程纪律显著高于平均水位、且 6 天内把上一次体检的大半问题真修掉的项目。当前没有「功能整体不可用」级别的 P0 缺陷；最值得动的是「产品承诺与实现不一致」和「缓存失效导致的图片不显示」这两条用户可见问题。**

一句话概括各维度：架构真分层、安全真加固、门禁真能跑；剩下的病主要是**文档/产品契约漂移**、**热路径上的少数过时闭包**、**158 条被系统性降级的 lint 告警**，以及**包体积与验收体系的长期成本**。

### 体检评分

| 维度 | 评级 | 一句话依据 |
| --- | --- | --- |
| 架构设计 | A- | 严格分层 + SQLite 单一真源 + 机生成契约；扣分在 4 个 900+ 行巨型文件、`core → features` 一处反向依赖、113 个 IPC 集中在 main.js |
| 代码质量 / Bug | B+ | typecheck 0 error、lint 0 error、38 步全量门禁全绿；扣分在 158 条 warning（含 1 处可举证的过时闭包）与 19 条 `exhaustive-deps` |
| 功能设计 | B+ | 回收站 / 撤销重做 / 写闸门 / 关闭保护闭环齐全；扣分在「离线可用」声明与强制 COS 冲突、图片缓存失效缺陷 |
| UI 交互 | B+ | 12-07 体检 13 项已修 9 项、设计 token 命中率约 97%；扣分在焦点环、Escape 顺序语义、无 i18n |
| 性能 | A- | 启动 12.1s → 1.55s、画布视口虚拟化、LOD 死管线整体拆除、分包有实证；扣分在 77MB 产物与每次落盘 O(N+E) |
| 安全 | A- | sandbox / contextIsolation / CSP / IPC 白名单 / safeStorage / 双层脱敏 / 符号链接校验齐全；扣分在 dev `--no-sandbox`、导入 HTML 可联网加载子资源 |

### 规模画像（实测）

| 指标 | 数值 |
| --- | --- |
| 渲染层源码 | 536 个 TS/TSX，约 3.79 MB |
| 主进程 | 39 个 JS，最大 `electron/main.js` 1623 行 / 74.5 KB |
| 门禁 | 79 个 `verify-*` 脚本、104 个 npm scripts、全量 `verify` 38 步 |
| IPC | main 注册 113 个 handler（db:68 / app:10 / log:10 / pi:14 / storage:5 / ai:5 / monitor:1），preload 白名单 112 |
| 构建产物 | `dist` 77 MB：emoji 字形 40 MB、JS 19.9 MB / 227 个 chunk、Excalidraw 资源 15 MB |
| 事件目录 | 110 个事件、101 已接入、9 保留未启用、**0 缺口**（`docs/design/event-coverage.md`） |
| 门禁实测 | `npm run typecheck`、`verify:design`、`verify:lint:baseline`、`npm run verify` 全通过；全量耗时 2m51s，`ALL_VERIFY_PASSED`；`verify:logging` 4691 checks / 536 src files |

---

## 二、架构设计

### 做对了什么

- **依赖方向真的被守住**：`src/domain/` 无 DOM / store / IPC 依赖（全量 grep 无 `features|hooks|stores|application` 反向引用），这是 79 个纯函数门禁能存在的前提。`features(296) → application/stores/hooks → domain(46) → core/shared` 的分层不是写在文档里的。
- **两份真源收敛得很干净**：SQLite `<workDir>/topomind.db`（`electron/db/`，WAL + 事务 + `VACUUM INTO`）与 `window.electronAPI` 单点桥；`verify-db-contracts.mjs` 用一条断言锁住「68 个 `db:*` 在 main / preload / db-backend 三处一一对应」。
- **契约是机生成的**：`gen:events` / `gen:coverage` 生成事件类型与覆盖率表，`verify:logging` C12 逐字比对；`gen-command-contracts.mjs`（Rust 分支）生成 114 通道。手工同步面被压到最小。
- **注释即资产**：`vite.config.js` 里解释了「为什么不能按每包一个 chunk」（跨 chunk 循环 init 导致 React 白屏）、`graphBuilder.ts` 里解释了 `widthMode` 漏写会怎样、`log-redact.js` 顶部解释了为什么主进程必须再脱敏一层。这类「为什么不能改回去」的注释是可检索事实，不是口头约定。

### 架构债（可举证）

| 项 | 证据 | 影响 |
| --- | --- | --- |
| 巨型文件集中 | `electron/log-service.js` 1795 行、`electron/main.js` 1623 行、`SmartDocumentEditor.tsx` 1560 行、`logContract.ts` 1178 行（生成物） | 单点改动面大、review 成本高；main.js 一人承担 113 个 IPC + 窗口生命周期 + 协议 + 菜单 |
| 分层反向依赖 1 处 | `src/core/session-reset.ts:6-7` 引 `@/features/ai-agent/model/*`，另 `:2` 引 `@/plugins/public/monitorStore` | core 不再是纯下层；虽是「重置会话」编排需要，但破坏了可单独测试的边界 |
| 非 db 通道无对拍 | `electron/main.js` 113 handler vs `electron/preload.js` 112 白名单，差 `monitor:open`（`main.js:1104` 菜单专用）；`verify-db-contracts.mjs:39` 只校验 68 个 `db:*` | 目前差额是有意设计（主进程菜单反向发 `app:menu-action`），但没有门禁把「有意」写成断言，未来新增通道漏配白名单不会被发现 |
| 数据仍分三处 | SQLite（图/文档/引用）+ COS（附件字节）+ 目录（AI 密钥 `ai-key-store.js`、pi 会话 `pi-session-store.js`、日志、windowState） | 备份 / 迁移 / 多设备同步要分别处理，与「单一真源」的心智模型不完全一致 |

---

## 三、代码 bug 与代码质量

### 门禁实测结果（本轮真跑）

```
npm run typecheck          → 0 error
npm run verify:design      → Design system verified（提示 938 处 text-[var(--color-*)] 靠隐式推断）
npm run verify:lint:baseline → 0 errors / 0 files
npm run verify             → ALL_VERIFY_PASSED（38 步，2m51s）
```

`npx eslint .`：**0 errors / 158 warnings / 76 文件**。分布：

| 规则 | 条数 | 性质 |
| --- | --- | --- |
| `no-console` | 47 | 历史债，门禁冻结数量防新增 |
| `react-hooks/set-state-in-effect` | 39 | React 19 主观风格规则，已在 `eslint.config.js` 降级 |
| `react-hooks/refs` | 37 | 同上（latest-value ref 模式） |
| **`react-hooks/exhaustive-deps`** | **19** | **最有价值的一类：可能对应过时闭包** |
| `no-control-regex` / `no-useless-assignment` | 9 / 6 | 环境升级带来的历史风格 |
| `react-hooks/immutability` | 1 | 主观规则 |

### 具体问题清单

| 级别 | 问题 | 证据链 | 修复方向 |
| --- | --- | --- | --- |
| **P1** | **「离线可用 / 附件可选 COS」与实现矛盾** | `README.md:13` 「数据默认保存在本机，离线可用」、`:22` 「附件可选择托管到腾讯云 COS」；但 `electron/services/storage/storage-config.js:31` `REQUIRED_STORAGE_DRIVER='cos'`、`:82` 无条件把 driver 覆写为 cos、`:154` 未配密钥直接报错；`storage-runtime.js:78` 注释「生产装配点强制云驱动」 | 二选一：改 README 准确描述「主数据本地、附件必须 COS、离线时图片/附件不可用」，或恢复 local 驱动为可选项。这是文档与产品契约漂移，不是代码 bug |
| **P1** | **配置保存后图片不刷新，必须重启** | `TODO.md` 全篇已完整记录方案但未落地：模块级 `cache` 在 `useCardAssetUrl.ts:22-27` 把失败永久记成 `null`、无失效入口；`src/features/kb/components/KnowledgeBaseGrid.tsx:109` 的 `<img onError>` 直接 `display:none` 不重试；`src/App.tsx` 首页 `visibility:hidden` 常驻挂载，回首页不重跑 `loadKBList` | 照 `TODO.md` 方案 B 落地：主进程广播 `storage:config-changed` → preload 白名单 → `useSyncExternalStore` 单点 epoch → 清缓存 + 重跑 load + img 换 key。**别用整页 reload**（会丢编辑态） |
| **P2** | **AI 工具落盘的过时闭包** | `src/features/ai-agent/model/useAgentToolRuntime.ts:102-126`：`saveDeps = useMemo(..., [store, storeApi])`，但闭包内 `:120` 用 `tabStore.getState().getGraphSession(activeTabId).roomPath`；eslint 明确报 `missing dependency: 'activeTabId'`。`activeTabId`（`:101`）在切 tab 后更新，而 `saveDeps` 不重建 → `buildMeta` 仍按**旧房间**取 `getRoomGrid` → `src/hooks/useGraph/graphBuilder.ts:69` 的第 4 参 `grid` 用于 `fallbackSize` 计算 | 依赖数组补 `activeTabId`，或改成 `tabStore.getState().activeTabId` 在调用时现取。影响面：AI 写工具提交后新建/未量测节点的默认尺寸可能用错房间格子 |
| **P2** | `exhaustive-deps` 19 条未收敛 | 除上述外还有 `src/App.tsx:57`（缺 `initHomeTab`）、`src/features/documents/model/useDocumentSidebarModel.ts:256/287/437`、`src/features/debug/DebugHud.tsx:113`、`src/application/workspace/useWorkspaceApi.ts:140` 等 | 逐条判定「有意 ref 模式」还是真缺依赖，真缺的补上；把确认无意的用单行注释 + 规则豁免固化，别让 158 条 warning 变成背景噪声 |
| **P2** | `SaveCoordinator.schedule` 的失败对 debounce 调用方不可见 | `src/domain/persistence/saveCoordinator.ts:35-51` 用 `new Promise<void>((resolve) => ...)` 只 resolve 不 reject；`:148` 失败时保留 dirty entry 靠 close-guard 重试 | 设计取舍（已有 close-guard + `document.save_failed` 埋点兜底），但需在文档中明确「300ms debounce 路径不能假定已落盘」 |
| **P3** | 巨型文件与 core 反向依赖 | 见上节 | 按「AI 工具运行时 / 文档编辑器模型」再切一层，不必大重构 |

---

## 四、功能设计

**闭环做得很完整**：回收站（`trash_items` + 分类恢复）、撤销重做（zundo）、AI 写工具「出现即停 → PatchPreview → `commitAgentPatch`」闸门、关闭保护（`close-guard.ts` 的 dirty tab / pending flush / 可重试策略）、崩溃恢复（`log-service.js` 的 `app.crash_recovered`）、`onlyRenderVisibleElements` 视口虚拟化、启动预热（`StartupGraphWarmup`）。这些不是「有接口没实现」，是真正接好了的链路。

**仍缺的**：

| 项 | 证据 | 说明 |
| --- | --- | --- |
| 无自动备份 / 版本历史 | 只有 `electron/db/connection.js:131` 的 `backupDatabase`（`VACUUM INTO`，绝不覆盖既有备份）与 `electron/main.js:450` 的 `db:backupRoomGraph` | 用户误删靠回收站可恢复，但库损坏 / 误覆盖无时间点回滚；建议加冷启动低频自动备份（复用现成的 `VACUUM INTO` + 保留 N 份） |
| 图片/封面缓存不失效 | 见 P1 | 用户可见：配好 COS 后回主页仍不显示，重启才好 |
| AI / 会话 / 日志仍在目录 | `electron/services/ai-key-store.js`、`pi-session-store.js`、`log-service.js` | 换工作区时按目录隔离，但与 SQLite 单一真源的备份心智不一致 |
| **无 LICENSE** | `README.md:70` 自己写着「待补充：选择并添加 LICENSE 文件后，在此声明开源协议」 | 公开发 Releases 但无许可声明，合规缺口；优先级低但零成本 |
| 无 i18n | 全项目无 i18n 框架，界面中文硬编码（`@blocknote/core/locales` 的 zh 词典是编辑器自带） | 面向国内用户不构成问题，若做出海需预留成本 |
| 无单元测试框架 | `package.json` 无 vitest/jest/@testing-library；只有 79 个自研 `verify-*` + puppeteer GUI 夹具 | 门禁是「契约断言 + 行为冒烟」，不是覆盖率驱动的测试；强于多数项目，但没有分支覆盖率度量，也无法快速定位「哪条 if 没跑过」 |

---

## 五、UI 交互与设计系统

### 12-07 体检项逐条复核（这是本次最值得看的进步）

| 旧编号 | 问题 | 12-13 状态 | 证据 |
| --- | --- | --- | --- |
| P0-1 | 删除知识库确认框被父对话框遮住 | **已修** | `ConfirmModal.tsx:63` `z-[var(--z-dialog-confirm)]`、`PromptModal.tsx:77` `z-[var(--z-dialog-nested)]`、`KBSettingsDialog.tsx:49` `z-[var(--z-dialog)]`、`Toaster.tsx:74` `z-[var(--z-toast)]` |
| P1-1 | z-index 双轨 / 16 种魔法值 | **基本修** | dialog 全 token 化；baseline 仅剩 15 处 `zIndex` 存量 |
| P1-2 | 画布 Tab 劫持键盘导航 | **已修** | `useGraphCanvasModel.ts:427` 明确注释「Tab 不再劫持焦点导航」，改为 `['Enter','NumpadEnter','Alt+Enter']`（`:435`） |
| P1-3 | Escape 三处全局注册无上层优先 | **半修** | `src/hooks/useShortcut.ts:45` `consumedEscapeEvents` WeakSet + `:93-108` 单次消费；但顺序是「global 捕获先于 canvas 冒泡，同阶段按 hook 挂载顺序」，**不是浮层栈语义** |
| P1-4 | 507 处字号硬编码、token 命中率 8% | **已修** | 硬编码 `text-[NNpx]` 从 ~507 降到 **15**，token 用法 **528** |
| P1-5 | `text-` 前缀语义混淆 | **部分** | 门禁提示「938 处 `text-[var(--color-*)]` 依赖 Tailwind 隐式 color 推断（当前恰好正确）」，建议新代码写 `text-[color:var(--color-*)]` |
| P1-6 | LOD 死代码挂热路径 | **已整体删除** | 12-13 `daabbe1` 拆除远景 LOD 冻结管线，47 文件 / +479 −5221 |
| P1-7 | 焦点环靠全局 `!important` 兜底 | **未修** | `outline-none` 仍 46 处、`.tsx` 中 `focus-visible` 仍 0 处，靠 `base.css` 全局规则 |
| P2-1 | hover 零反馈伤可发现性 | **部分** | 节点本体契约仍在（`KnowledgeCard.tsx:32`），但可点击子元素已补 hover：`tm-card-detail`(`:308`)、emoji(`:339`)、文档图标(`:362`)、「+」手柄(`:392`) |
| P2-2 | 右栏无入口、画布无缩放控件 | **已修（右栏）** | `CustomTitleBar.tsx:165-172` 「右侧面板」带 `Ctrl+Tab` 标注；画布缩放控件仍未恢复（设计取舍） |
| P2-3 | 菜单三处指向同一目的地 | **部分** | 「快捷键」已改 `help.shortcuts`（`:178`，`shortcutsDialogStore.ts` 有真面板）；「关于 TopoMind」仍跳设置（`:186`）、「命令中心」仍 `disabled:true`（`:174`） |
| P2-4 | 门禁颜色正则盲区 | **已修** | `verify-design-system.mjs:44-52` 补了 Tailwind 调色板类正则（palette） |
| P2-5 | 全局 focusin/out 只服务一条提示条 | **已修** | `useGraphCanvasModel.ts` 已无 `isInputFocused` / `focusin` |
| P2-6 | 遮罩颜色未走 token | **已修** | `shared/ui/modal.ts:3` `bg-[var(--color-overlay)]` |

**当前残留**：`scripts/design-system-baseline.json` 仍有 95 处存量视觉值 / 186 文件（fontSize 15、color 44、zIndex 15、palette 13、shadow 7、radius 1），门禁「只减不增」策略让它不再恶化，但也不会自动清零。无障碍方面 `aria-*` 428 处、`role=` 87 处、`tabIndex` 20 处，对 536 文件规模算有意识覆盖；全局焦点环的 `!important` 与 `.tm-btn:focus-visible` 的 box-shadow 两套方案并存，视觉一致性仍是旧账。

---

## 六、性能

**已有实证的优化（别回退）**：
- 冷启动 12.1s → 1.55s：根因是 `PRAGMA integrity_check` 被每个 `db:*` IPC 跑两次（81MB ≈ 284ms/次），`electron/db/connection.js` 加 60s 进程内缓存，`main.js:207` `requireActiveWorkDir` 降级为路径比对；首页封面走短 URL + 后台补，`readRoomNodeSummaries` 批量读，`homeKBListReady` 就绪信号 gate 住预热。
- `GraphCanvas.tsx:277` `onlyRenderVisibleElements` 开启；12-13 拆掉每帧 O(N+E) 的 LOD signature 遍历。
- `vite.config.js` 的 `manualChunks` 有真实事故背景（跨 chunk 循环 init 白屏），`experimentalMinChunkSize: 50KB` 替代 164 个碎片 chunk。

**仍可优化**：

| 项 | 数据 | 说明 |
| --- | --- | --- |
| 产物体积 | `dist` 77 MB：`fluent-emoji-flat` 40 MB、`assets` 22 MB（JS 19.9 MB / 227 chunk）、`excalidraw-assets` 15 MB | emoji 字形按 `emojiData.ts:26-31` 运行时懒拼 URL，不占首屏带宽，但显著抬高安装包体积；可做按需字形包或安装后首次生成 |
| 大 chunk | `CardSpecEditor` 2.53 MB、`zh-TW` 1.91 MB、`subset-shared` 1.82 MB、`flowchart-elk` 1.45 MB、`editor` 1.27 MB；首屏 `index` 400 KB + `react-vendor` 464 KB | 均已由懒加载入口隔离，`chunkSizeWarningLimit: 2000` 是为保持构建输出干净，不是没看到告警 |
| 落盘热路径 | `src/shared/observability/performanceContract.ts:160` 自述「`buildMetaFromNodesEdges` 同步 O(N+E)，多节点主要瓶颈」；`src/application/workspace/workspaceApi.ts:320` 每次 flush 都 `[...state.nodes], [...state.edges]` 再全量构建 | 已有 debounce（`SaveCoordinator` 300ms）与 `saveLater` 时序约束，大图下仍是可预期的 CPU 峰；若要再进一步需增量 dirty-set，属于大改 |
| 监听器密度 | `setTimeout/setInterval` 96 处、`addEventListener` 149 处 | 已有 `auditInterval` 60s 聚合、`overlayGeometry.ts` 单一 ResizeObserver 等收敛手段；密度本身不是缺陷，但新增需沿用现有注销纪律 |

---

## 七、安全

**基线很扎实（这是本项目最不需要担心的一块）**：

| 面 | 证据 |
| --- | --- |
| 渲染进程隔离 | `electron/main.js:1216-1224` `nodeIntegration:false` / `contextIsolation:true` / `sandbox:true`；`preload.js:8-74` invoke / send / receive 三张白名单；`window.electronAPI` 是唯一桥 |
| CSP | `vite.config.js` DEV/PROD 两套，`script-src 'self' 'wasm-unsafe-eval'`、`connect-src 'self'`（模型请求只能主进程发起，`pi-agent-host.js:661` 的 `fetch` 印证）；`index.html` 由 `cspPlugin` 注入，无硬编码 CSP |
| 导航与外链 | `main.js:145-153` `sanitizeExternalUrl` 拒非 http(s) / 拒含 userinfo / 拒控制字符；`:1256` `setWindowOpenHandler` 一律 deny；`:1263` `will-navigate`、`:1277` `will-frame-navigate` 拦截；`:117` `sanitizeOpenFileDialogOptions` 白名单化对话框参数 |
| 本地文件协议 | `main.js:167` `parseLocalFileUrl` 全解码、`isPathWithinDir` + `lstatSync` 拒符号链接 + `realpathSync` 二次校验（`:230-240`）；`local-file://tm-db/...` 直出 `documents.content_bytes`（`:1536-1553`） |
| 密钥 | `ai-key-store.js:156` 与 `storage-credential-store.js` 用 Electron safeStorage（DPAPI / Keychain / libsecret）加密落盘；明文只在主进程出现；`log-redact.js` 主进程入口二次脱敏（键名后缀 + 绝对路径 basename + 200 字截断），两端口径由 `verify-logging.mts` C8 交叉校验 |
| 数据层 | 全参数化 `prepare('... ? ...')`，仅 `documents.js:144` 动态列名与 `connection.js:144` `VACUUM INTO` 是拼接；前者由 sets 白名单组装，后者对 `'` 做了 `''` 转义。未发现 SQL 注入面 |

**加固建议（按优先级）**：

1. **P2 · dev 启动关掉了 Chromium 沙箱**：`vite.config.js` 的 `startup(['.', '--no-sandbox'])`。开发的正是 `--no-sandbox` 的 Electron，与生产 `sandbox:true` 行为相反；开发时若打开不可信内容，隔离级别低于生产。建议确认该 flag 是否仍必需，不需要就删。
2. **P2 · 导入型 HTML 阅读器可联网加载远程子资源**：`main.js:1271-1274` 注释明确「远程 `<img>`/`<script>`/`<link>`/fetch 属于子资源请求…照常联网加载」。外链导航被拦了，但导入的第三方 HTML 内嵌远程资源仍会出网 → 隐私/追踪面，且 CSP 的 `img-src` 只放行 `*.myqcloud.com`（`vite.config.js` 注释也承认「自定义域名需登记」）。建议给阅读器 iframe 单独收紧子资源策略或明确提示用户。
3. **P3 · `style-src 'unsafe-inline'`**：Tailwind / Mantine 运行时样式所必需，属可接受取舍，但意味着 CSS 注入面比 `script-src` 宽。
4. **P3 · AI `baseURL` 无协议校验**：`ai-key-store.js:105` 只 `shortString(..., 300)`；`testPiConnection` 把 `Bearer ${apiKey}` 发到 `${baseUrl}/chat/completions`。用户可配 `http://` 导致 Key 明文传输；建议限制 `https:`（本地 `127.0.0.1` / `localhost` 可白名单例外）。
5. **P3 · `monitor:open` 契约缺口无断言**：见架构节，建议把「菜单专用 handler 允许不在白名单」写进 `verify-db-contracts.mjs`，避免未来漏配被当成惯例。

---

## 八、建议修复顺序（结论性）

| 顺序 | 动作 | 成本 | 收益 |
| --- | --- | --- | --- |
| 1 | 按 `TODO.md` 方案 B 修图片/封面缓存失效（广播 epoch + 清 cache + img key） | 中（6 处文件） | 消除「配好 COS 还得重启」这一最显眼的用户可见缺陷 |
| 2 | 修 README 的离线/附件描述，或恢复 local 驱动 | 低 | 产品承诺与实现对齐，避免用户装完才发现必须上云 |
| 3 | `useAgentToolRuntime.ts:126` 补 `activeTabId` 依赖 | 1 行 | 消除 AI 写工具跨 tab 的过时闭包 |
| 4 | 清理 19 条 `exhaustive-deps`，并把 158 条 warning 分出「真豁免」清单 | 中 | 让 lint 恢复信号价值 |
| 5 | 加冷启动低频自动备份（复用 `VACUUM INTO`）、补 LICENSE | 低 | 数据可靠性 + 合规 |
| 6 | 收紧 dev `--no-sandbox` 与导入 HTML 子资源策略 | 低~中 | 安全收口 |
| 7 | 巨型文件拆分 / `core/session-reset.ts` 反向依赖 / 95 处视觉 baseline 清零 | 高、可分批 | 长期可维护性，不急于本轮 |

### 复现本轮体检的命令

```bash
cd D:/Code/topomind_latest/topomind
npm run typecheck
npx eslint . -f json                 # 158 warnings / 0 errors
npm run verify:design
npm run verify:lint:baseline
npm run verify                      # 38 步，实测 2m51s，ALL_VERIFY_PASSED
du -sh dist/* | sort -rh | head     # 产物体积
node -e "/* main.js ipcMain.handle 与 preload ALLOWED_CHANNELS 对比 */"
```

**门禁边界说明**：本轮只跑了静态/Node 门禁，**未实跑 GUI 门禁**（需要 `dist` + puppeteer 隔离端口）。项目已知非回归的 GUI 基线失败项：`dock:layout:gui` 1 项、`image-container:gui`，以及缺 `TOPOMIND_COS_*` 时 `storage-cos/settings:gui` 与 `ai-agent-tools:gui` 的预览图 1 项；`canvas:grid:gui`(39/39)、`node:body:gui`(50/50)、`linked:gui`(230/230)、`cardspec:gui`(27/27) 已于 12-13 修完，再失败应按回归处理。

---

## 九、修复落地记录（2026-12-13 22:38–22:55，未提交）

按第八节顺序落地，**10 个已有文件修改 + 1 个新增模块**；报告本身作为交付物新增。

| 报告项 | 落地内容 | 文件 |
| --- | --- | --- |
| 1 · 图片/封面缓存失效（方案 B） | 主进程三处成功后广播 `storage:config-changed`；preload RECEIVE 白名单放行；渲染层单点 epoch（`useSyncExternalStore` + 失效回调先于状态更新）；卡片缓存可失效 + generation 挡住旧请求回写；首页按 epoch 重跑且不复用在途结果；封面容器按 epoch 重建 | `electron/main.js`、`electron/preload.js`、**新增** `src/core/storage/storageConfigEpoch.ts`、`useCardAssetUrl.ts`、`useHomeKnowledgeBases.ts`、`KnowledgeBaseGrid.tsx` |
| 2 · 产品承诺对齐 | README 改为「本地数据优先 / 图数据离线可编辑 / 附件必选 COS，离线时不可用」 | `README.md` |
| 3 · AI 工具过时闭包 | `saveDeps` 依赖补 `activeTabId` | `useAgentToolRuntime.ts` |
| 6 · dev 沙箱 | 删 `startup(['.', '--no-sandbox'])` 的 flag，dev 与生产隔离级别一致 | `vite.config.js` |
| 契约加固 | 静态门禁 19→29 项（方案 B 全链路 8 项 + dev 沙箱 + `monitor:open` 有意例外）；GUI 夹具 11→13 项（真机验证保存后不重启即收到广播、载荷含 workDir/epoch） | `verify-storage-config-persistence.mjs`、`verify-storage-config-restart-gui.mjs` |

**验证实测**：`typecheck` 0 error；改动文件 eslint 0 error（仅存量 warning）；`gen:coverage` 重跑无 diff（110/101/9/0）；`npm run build` 成功（renderer 51.67s，dist 已备份到 `/tmp/tm-dist-prebuild-review-20261213`）；dev 启动冒烟通过（Vite ready → main/preload 构建 → 窗口进入 workspace，无 startup 错误）；`npm run verify` **ALL_VERIFY_PASSED**（3m31s）；GUI `verify:storage:config:restart:gui` **13/13**、`verify:cardspec:gui` **27/27**、`verify:canvas:grid:gui` **39/39**。缺 `TOPOMIND_COS_*` 使 `verify:storage:settings:gui` 未运行（环境限制，非回归）。

**明确未做（附理由，不是遗漏）**：

| 项 | 理由 |
| --- | --- |
| 18 条 `exhaustive-deps` 批量清理 | 报告要求「逐条判定」；本轮只修了有明确落盘后果的 `useAgentToolRuntime`（18 条里已从 19 减 1）。其余多为有意 ref / 稳定 store api / unnecessary dependency，批量补依赖会改变回调身份，交互回归风险高于消除告警的收益 |
| 自动备份 / `VACUUM INTO` 冷启动执行 | 与「冷启动真因是全库校验风暴」的优化契约直接冲突，81MB 库在启动时备份会拖慢首屏，需单独设计低频后台策略 |
| 导入 HTML 子资源联网策略、`style-src 'unsafe-inline'` | 前者会破坏导入 HTML 的正常显示，后者是 Tailwind/Mantine 运行时必需；两者都是产品取舍，需先定策略再动 |
| `baseURL` 协议校验 | `verify-ai-agent-contracts.mts:320` 明确支持 `http://localhost:11434/v1`（Ollama），简单禁 http 会打断本地模型；需带 localhost 白名单的方案 + 迁移口径 |
| LICENSE / i18n / 巨型文件拆分 / 95 处视觉 baseline 清零 | LICENSE 协议选择是产品决策；其余报告已标为「高、可分批，不急于本轮」 |
