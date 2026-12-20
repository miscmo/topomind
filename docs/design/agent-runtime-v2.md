# TopoMind Agent Runtime v2 长期架构设计（草案）

- 版本：v0.15（2026-12-20）
- 状态：**Phase 0 / Phase 1 / Phase 1.5 / Phase 2 全部已实施，Phase 3 前半 Context Assembler 已实施，Phase 3 后半① 统一资源模型（§5.5）已实施，Phase 3 后半② Instructions + Skills（§5.6 低风险部分）已实施，Phase 4 ①（§5.7 Task 服务 1:1 兼容承接 + §5.8 失败分类 / 最小 checkpoint 恢复投影）已实施**（Phase 3 前半：纯函数上下文装配器 `model/contextAssembler.ts` 按 8 层固定顺序记账与预算裁剪、`ContextManifest` 经 `PiStartPayload.contextManifest` 下发由主进程收敛成宿主 RunEvent `context_manifest` 落库并投影到 `sessionView.contextManifest`、面板占用条与漂移条直接读取 manifest §11.12；Phase 3 后半①：`model/resourceRefs.ts` 统一 `ResourceRef` 模型与注入策略、输入区「+」/ 粘贴 / 拖入统一分流为图片与纯文本文件、pinned 引用发问冻结进 `turn_resources`、`toPiResources` 只投影元数据 + 主进程 `pi-resource-input.js` 同源校验并挂 `run.resources` §11.13；Phase 3 后半②：受控指令（`<workDir>/AGENTS.md` + `<agentDir>/AGENTS.md`）与受控技能目录（`<workDir>/.topomind/ai/skills` + `<agentDir>/skills`）优先复用 pi 官方 `loadProjectContextFiles / loadSkills / parseFrontmatter / stripFrontmatter` 组件读取，`skills_index` 只放元数据 + 新只读工具 `skill.read` 渐进披露正文 / 附属资源，`session_summary` 以官方 `getLatestCompactionEntry` 为真源但只记账不重复注入，设置页可编辑用户级全局指令，工具集版本 v2 自动补齐 `skill.read` §11.14）；此前 Phase 2 全部实施见 §11.7–§11.11；实现记录与验收数据见 §11.1–§11.16；Phase 3 后半剩余（MCP + hooks）与 Phase 4 其余（Trace 四级 span、字面量断言批量迁移、行为回归套件、后台任务 / fork 隔离）为待实施设计。§5 的 TypeScript 片段仍为设计草案，落地形态以代码与 §11 为准。
- 定位：在 `docs/design/pi-coding-agent-integration.md`（引擎接入口径与现场回归事实）与 `docs/design/native-ai-agent-design.md`（Patch 协议、人工写闸门、工具权限矩阵的历史决策）之上的**运行时重构方案**。**不推翻**人工写闸门、`commitAgentPatch` 唯一写点、破坏性工具 never、正文不进日志（C10 / C15）等既有安全契约。
- 读者：后续接手 AI 助手长期迭代的开发者。改 AI 相关代码前，先读本文 §1 现状基线（含文件与行号）与 §8 门禁影响。

---

## 0. 一页结论

1. 现有实现是一套**「单会话、渲染层主导、pi 为引擎的适配器」**，为「最小可用 + 单用户单会话」优化而来。它已经拥有两件最难补的资产：**Patch 安全写闸门**（normalize → dryRun → `PatchPreview` 勾选 → 唯一 `commitAgentPatch`）与**领域工具集**（目录 23 个 id：20 个已接入 + 3 个 never），以及正确的引擎复用（会话真源交给 pi JSONL）。
2. 真正的债务是**三处边界错位**：
   - **真源错位**：renderer 持有「当前会话」副本并反向 upsert 回主进程，与 pi JSONL 形成双写；过程态（时间线、工具明细、审批、委托）只在内存。
   - **执行错位**：工具在 renderer 里经反向 IPC 执行，绑定 React 挂载生命周期；会话、事件管道、工具白名单都是模块级全局单例。
   - **扩展错位**：工具是编译期静态注册且多处同步；技能 / 工作区指令 / MCP / 统一资源模型均不存在（`noSkills: true`，模板页写明「技能 / MCP 当前不存在」）。
3. 长期迭代必须先解决四个基本问题：**单一真源与投影**、**运行时脱离 UI**、**能力与权限契约**、**上下文装配器**。其余问题（子委托引擎化、可观测、测试策略）都是这四件事的下游。
4. 演进按 **Phase 0 → 4** 分步落地，每步可独立上线与回退；输入区「+」菜单（当前仅「添加文件 = 选图片」）在 Phase 3 顺势升级为统一资源与技能入口，不再继续堆特例按钮。

---

## 1. 现状基线（事实核查）

> 以下行号基于 2026-12-20 工作区；若代码已变更，以文件为准。

### 1.1 代码地图

| 模块 | 位置 | 当前职责 | 当前形态（问题伏笔） |
| --- | --- | --- | --- |
| 面板 UI | `src/features/ai-agent/AgentPanel.tsx`（467 行）、`AgentPanel.parts/*`、`components/*` | 消息、时间线、审批、输入区的渲染与动作编排 | 模块加载即执行 `ensurePiEventBridge()` / `ensurePiToolEndpoint()`（48-49 行）；挂载时装工具 runtime（100-102 行） |
| 面板动作编排 | `src/features/ai-agent/AgentPanel.parts/useAgentPanelActions.ts`（526 行） | 发送 / 插话 / 压缩 / 记忆 / 反馈 / 应用 Patch | 同时做提示词拼接（132-142 行）、选中内容信封（153-161 行）、pi 请求载荷组装（172-193 行）、全局白名单设置（173 行） |
| 会话运行时 store | `src/features/ai-agent/model/agentSessionStore.ts`（569 行） | 当前活动会话的 messages / timeline / pendingPlan / delegations / queue / usage | 单例；timeline、工具明细、变更预览仅内存不落盘（文件头 19-22 行） |
| 会话列表与持久化 | `src/features/ai-agent/model/agentSessionListStore.ts`（363 行） | 历史列表、切换、新建、删除、debounce 落盘 | 监听 `messages` 反向 `upsert`（200-206 行）；快照只带 id/role/content/agentId/reasoningMode（124-142 行）；切换会话直接 `abortCurrentRun()`（118、301 行） |
| pi 事件桥 | `src/features/ai-agent/pi/piEventAdapter.ts`（102 行） | 主进程事件 → 当前 store | 模块级全局订阅（17、88 行）；只按 `taskId/seq` 去重，不按 `sessionId` 路由 |
| pi 工具/审批端点 | `src/features/ai-agent/pi/piToolEndpoint.ts`（231 行） | 接收主进程反向工具请求并在 renderer 执行；接收 Patch 请求做 dryRun | 全局 runtime + 全局 allowlist（57、62 行）；工具执行在 `handleToolRequest`（102 行）；Patch dryRun 在 `handlePatchRequest`（182 行） |
| 工具注册表 | `src/features/ai-agent/tools/toolRegistry.ts`（147 行）、`toolSchemas.ts`、`toolHandlers.ts` | 编译期静态注册、参数解析、执行、结果截断 | `buildRegistry()`（32 行）一次性产出；`executeToolCall`（102 行）单入口 |
| 工具目录 | `src/features/ai-agent/config/toolCatalog.ts`（241 行） | 只读能力目录、权限/状态标注 | 与注册表 / schema / 主进程工具名 / 门禁双向比对 |
| 上下文与 Memory | `src/features/ai-agent/model/contextBuilder.ts`（201 行）、`agentMemory.ts`、`aiSelectionSnapshot.ts` | L1/L2/L3 预算信封；用户手填记忆；选中快照 | 信封当前只服务 `kb.ask` 工具结果；记忆上限 40 条、300 字/条、仅用户显式维护 |
| 子委托 | `src/features/ai-agent/model/agentDelegation.ts`（261 行） | 多轮委托调度 | 渲染层模块级单例；并行 3 / 单任务 4 / 子轮次 2（41-43 行）；子工具只读白名单；主进程 `runPiDelegate` 用 inMemory 会话 |
| Patch 协议与写入 | `src/application/ai/patch/*`、`src/features/ai-agent/model/patchActions.ts` | normalize / dryRun / commit / 目标校验 | 写工具只产 op；唯一写点 `commitAgentPatch`（`commitAgentPatch.ts:59`）；人工勾选 |
| 引擎宿主（主进程） | `electron/services/pi-agent-host.js`（1185 行）+ `pi-agent-host.parts/context-probe.js` | 组装 `AgentSession`、转发事件、写闸门、看门狗、压缩、fork、委托、连接测试 | `runs` Map 按 taskId 存活跃 run（99 行）；`noSkills: true`（359、1140 行）；`installWriteGate` 覆写 `finishTurn` / `beforeToolCall`（386 行）；工具请求 30s 超时（39 行）；`executeRun`（726 行） |
| 会话真源读写 | `electron/services/pi-session-store.js`（704 行） | pi 会话 JSONL 读写、会话索引、投影 | `ROLES` 只有 user / assistant（49 行）；`projectMessages`（279 行）/ `toRecord`（306 行）丢过程信息；`upsert` 前 `appendMissingUserMessages` 补写（502、524 行） |
| 模型与设置 | `aiModelStore.ts`、`agentDefinitionStore.ts`、`agentPreferencesStore.ts`、`agentFeedbackStore.ts`、`ai-key-store.js`、`ai-agent-store.js`、`ai-memory-store.js`、`ai-feedback-store.js` | 模型目录、Agent 定义、偏好、记忆、反馈 | 均为工作区级配置/存储，可沿用 |
| 契约门禁 | `scripts/verify-ai-agent-contracts.mts`（4061 行，221 checks）及各 `verify-ai-*-gui.mjs` | 大量源码字面量断言 + 契约真跑 + GUI 冒烟 | 重构改动面大；行为级回归少 |

### 1.2 一次提问的完整链路（现状）

```mermaid
flowchart TB
  subgraph R["渲染进程（React）"]
    U[AgentComposer / AgentPanel] --> A[useAgentPanelActions.sendText]
    A --> P[拼接 systemPrompt + 选中信封 + 选中正文]
    P --> ST["agentSessionStore 单例<br/>addUserMessage / startAssistant"]
    ST --> LS["agentSessionListStore<br/>监听 messages 后 debounce upsert"]
    EV["piEventAdapter 全局订阅"] --> ST
    TE["piToolEndpoint 全局端点<br/>executeToolCall in renderer"] --> ST
    TE --> RT["useAgentToolRuntime<br/>graph/doc/tab store"]
  end
  subgraph M["主进程"]
    H["pi-agent-host<br/>startPiRun → AgentSession"] --> PS["pi-session-store<br/>JSONL 真源"]
    H -->|事件推送| EV
    H -->|工具与审批请求| TE
    TE -->|响应| H
    LS -->|sessions.upsert 写回正文| PS
  end
  A -->|startPiRun 载荷| H
```

### 1.3 能力基线

| 能力 | 现状 | 位置 |
| --- | --- | --- |
| 内置工具 | 20 个已接入（6 只读 + 11 写提案 + 3 元/检索：`agent.delegate`、`kb.ask`、`plan.update`），3 个破坏性 never | `config/toolCatalog.ts` |
| 重工具延迟暴露 | `sketch.generate` / `card.html` / `cardspec.generate` 走 pi 官方 `tool_search` | `pi-agent-host.js:317` |
| 输入附件 | 仅图片：最多 4 张、单张 ≤5MB，PNG/JPG/WebP/GIF，内存态 data URL | `model/imageAttachments.ts:12-14` |
| 引用 | 仅当前文档 / 选中块，一次性冻结进本轮信封 | `aiSelectionStore.ts`、`AgentComposer.tsx` 引用条 |
| 输入区「+」菜单 | 刚落地：仅一项「添加文件」= 原选图片入口 | `AgentComposer.tsx`（`data-tm-ai-attach-toggle`） |
| 技能 / 工作区指令 / MCP | 不存在；ResourceLoader 全关（`noSkills: true`），不扫 `~/.pi/agent`、项目 `.pi/`、`AGENTS.md` | `pi-agent-host.js:8,359,1140`；`config/agentTemplates.ts:6` |
| 跨会话记忆 | 40 条用户手填一句话事实，注入 system prompt 尾部 | `model/agentMemory.ts` |
| Agent 定义 | 1 个 orchestrator + 用户/模板 sub agent；9 个白名单提示词变量；enabled + toolIds + 模型/推理配置 | `config/agentTypes.ts`、`agentDefinitionStore.ts` |
| 子委托 | 只读工具子集、inMemory 会话、上限 3 并发 / 4 次每次任务 / 2 轮 | `model/agentDelegation.ts:41-43` |
| 审批 | 写工具出现即停；整批 Patch 预览、逐 op 勾选、人工提交；无审批记忆、无撤销 | `pi-agent-host.js:386`、`components/PatchPreview.tsx`、`application/ai/patch/commitAgentPatch.ts` |
| 上下文压缩 | pi 官方自动压缩 + 手动压缩 + 占用检视 | `pi-agent-host.js:994`、`pi-context-usage.js`、`pi-context-window.js` |
| 会话分叉 / 回溯 | 支持列出分叉点与 fork（要求当前无在途 run） | `pi-agent-host.js:895,934` |

---

## 2. 问题诊断

### 2.1 总表

| 级别 | 问题 | 关键证据 | 长期后果 |
| --- | --- | --- | --- |
| P0-1 | 工具执行绑渲染层与 React 挂载 | `AgentPanel.tsx:100-102`、`piToolEndpoint.ts:102`、`pi-agent-host.js:39` | 面板未就绪即「工具无法执行」（`piToolEndpoint.ts` 内文案）；不能后台运行、多窗口、无头自动化；工具执行受 renderer 主线程与 30s 超时约束 |
| P0-2 | 单活动会话 + 全局单例管道 | `AgentPanel.tsx:48-49`、`piEventAdapter.ts:17,88`、`agentSessionListStore.ts:118,301`、`piToolEndpoint.ts:57,62` | 同一时刻只能跑一个任务；切会话杀掉在途任务；并行子任务、多会话同屏流式、多窗口都无法支持；全局 runtime/allowlist 一旦并发即成竞态 |
| P0-3 | 双写真源 + 投影失真 | `agentSessionListStore.ts:124-142,200-206`、`pi-session-store.js:279,306,502,524`、`agentSessionStore.ts:19-22` | renderer 与 JSONL 互相写；过程信息（timeline/工具/审批/plan/引用/附件/委托）刷新即失；每加新消息类型都要穿三层；fork/回放能力被投影挡掉一半 |
| P0-4 | 能力扩展机制缺失 | `toolRegistry.ts:32,57`；`toolCatalog.ts` / `toolSchemas.ts` / `toolHandlers.ts` / `pi-agent-host.js` 多处同步；`noSkills:true`（359、1140）；`agentTemplates.ts:6`；`agentMemory.ts:4` | 新增一个工具要改 5-6 处 + 门禁字面量；做不了技能包、工作区指令、第三方工具；输入区「+」背后没有统一资源模型，只能继续加特例按钮 |
| P1-5 | 审批二值、写闸门一刀切 | `pi-agent-host.js:386-427`；`PatchPreview.tsx` | 多步编辑任务每步「停 → 等用户点」；没有 plan / accept-edits / auto 分档、工具级 allow/deny、审批记忆、撤销检查点；效率与体验上限低 |
| P1-6 | 上下文是拼接而非装配 | `useAgentPanelActions.ts:132-142,153-161`；`contextBuilder.ts` 仅服务 `kb.ask`；工具声明常驻 transcript（`pi-coding-agent-integration.md` §9.8） | 无工作区指令、按需技能、注入清单；模型「知道什么 / 不知道什么 / 花了多少」不可解释、不可裁剪、不可治理 |
| P1-7 | 子委托是渲染层状态机 | `agentDelegation.ts:1-43`；`pi-agent-host.js:1032` | 无法后台、并行受限、不可恢复、不可审计；新协作模式都要改 renderer |
| P2-8 | 可靠性与演进成本 | `pi-agent-host.js:49,386,552,726`（看门狗、收尾判定、patch 覆写）；`verify-ai-agent-contracts.mts` 221 条大量源码字面量；`docs/design/pi-coding-agent-integration.md` §9.2.2 打包实测 ~684MB | 失败路径靠补丁与 mock PoC；重构碰门禁；升级 pi 或换引擎成本高；真实 Key 多 provider 回归一直未做（同文档 §12 #3） |

### 2.2 逐条展开

**P0-1 工具执行绑渲染层。** `ToolRuntime` 由 `useAgentToolRuntime()` 在 `AgentPanel` 内构造，并在挂载 effect 里 `registerPiToolRuntime(runtime)`；主进程 `buildCustomTools` 把 pi 的工具调用反向 `pi:tool:request` 到 renderer，由 `handleToolRequest` 调 `executeToolCall`。这带来四个结构性后果：

- 工具可用性依赖「AI 面板当前挂载 + runtime 已注册」，面板未就绪时工具直接失败；
- 主进程的 `faux` / 无头测试与未来的后台任务、定时任务、CLI 入口无法执行任何工具；
- 工具请求有 30s 超时（`TOOL_REQUEST_TIMEOUT_MS = 30000`），长文档写入/生成类工具容易被 renderer 主线程阻塞或超时；
- `runtime` 与 `allowedIds` 是模块级全局状态（`piToolEndpoint.ts:57,62`），只有「单活动 run」假设成立时才正确；`agentDelegation` 靠 per-task override 绕过（`registerPiToolOverride`），是并发缺失的补丁而非方案。

**P0-2 单活动会话 + 全局单例管道。** `agentSessionStore` 的注释明说它「仍是当前活动会话的运行时状态」，`piEventAdapter` 一条模块级全局订阅把事件直接写进当前 store，只按 `taskId/seq` 去重，不带 `sessionId` 路由；`switchSession` 为了不串台只能先 `abortCurrentRun()` 再 `hydrateFrom()`. 这决定了产品形态：不能同时跑两个会话、不能切去做别的事再回来、不能在后台跑长任务、不能开第二窗口。`agentSessionTabsStore` 目前只是「打开的会话标签」，不是「并发的会话运行时」。

**P0-3 双写真源 + 投影失真。** LLM transcript 的真源已经是 pi 的 JSONL，但 renderer 仍监听 `messages` 变化并 debounce `upsert` 写回；因此 `pi-session-store.upsert` 不得不做 `appendMissingUserMessages` 这类兼容补写，且 `buildSnapshot` 只序列化纯文本消息。结果是：

- 「谁是真源」模糊：renderer 刷新会丢内存过程态，但正文又靠 renderer 回写才能同步到历史列表；
- 时间线、工具入参/返回/ops、审批、计划、引用、委托、用量全部瞬态（`agentSessionStore.ts` 文件头自述），历史会话重开只能看到「用户一句 + 助手一段纯文本」，丧失了 Claude Code / Codex 里「历史可展开每一步工具与 diff」的基本体验，也让子委托审计、失败复盘、fork 后继续都缺材料；
- 每新增一类对话内容（内联审批卡、附件、skill 调用、后台任务进度）都必须再穿一遍「renderer store → snapshot → toRecord 投影」，这是过去一年多轮迭代里最容易漏的类型边界。

**P0-4 能力扩展机制缺失。** 同一份工具信息在 `toolCatalog.ts`（目录/权限）、`toolSchemas.ts`（模型可见 schema）、`toolHandlers.ts`（执行）、`toolRegistry.ts`（白名单与入参校验）、`pi-agent-host.js` 的 `buildCustomTools` / `DEFERRED_TOOL_NAMES` / 白名单、`verify-ai-agent-contracts.mts` 的字面量断言中重复出现；`buildRegistry()` 在模块加载时一次性冻结，运行时不可增删。pi 侧能力被 `noSkills: true` 与 ResourceLoader 关闭一刀切屏蔽，模板页只能置灰「技能 / MCP 后续支持」。对比成熟 agent：

- Claude Code 的可扩展面是 Skills（`SKILL.md` 渐进披露）、slash commands、subagents、hooks、MCP、分层 `CLAUDE.md`；
- Codex 的可扩展面是 `AGENTS.md`、MCP、sandboxed exec 与 approval 策略；
- TopoMind 目前只有「固定工具 + 用户手填 40 条记忆 + 用户自写 systemPrompt 的 Agent 定义（9 个白名单变量）」。

这直接反映在输入层：「+」菜单想承接图片、文件、引用、技能，但目前图片是硬编码特例、引用只有当前文档/选中块、文件与技能没有模型。

**P1-5 审批二值、写闸门一刀切。** 写闸门的语义是「本轮一旦出现写工具调用，`finishTurn` 返回 `end`」，之后由 `pushPatchRequest` 把整批 ops 推给 renderer 做 dryRun 与 `PatchPreview`。安全上这是核心资产，但产品上只有一档：

- 上游没有 permission mode：用户不能说「这轮只出计划」「文档草稿自动应用」「结构变更必须问我」；
- 没有按工具 / 按资源范围 / 按风险的策略与「本会话已授权」记忆，每次多步任务都停一次；
- 没有撤销检查点：`commitAgentPatch` 是一次性写入，失败靠 dryRun 预检兜底，提交后没有事务级 undo；（**v0.10 已补整批快照回滚**：文档批次 / 图阶段失败可回滚到提交前，见 §11.11；提交后的手动事务级 undo 仍未做）
- 破坏性工具一律 never 是合理底线，但缺少可解释的「为什么被拒、如何改为可审查的提案」路径。

**P1-6 上下文是拼接而非装配。** system prompt 由 `useAgentPanelActions.sendText` 就地拼装：`renderPrompt(Agent 模板 + 9 个变量)` → `withToolSearchHint(开关)` → `withMemorySection(记忆)`；本轮 user 文本外包 `buildSelectionEnvelope + buildSelectionContentEnvelope`；21 个工具的声明锁进 pi transcript 的 system message（`pi-coding-agent-integration.md` §9.8 实测过把 `max_tokens` 夹到 1 的事故）。`contextBuilder.ts` 的 L1/L2/L3 token 预算设计很好，但只被 `kb.ask` 的结果使用，主循环没有统一入口。缺失的部分：工作区级指令文件、按需加载的领域技能、分层注入清单（manifest）、压缩摘要的一等地位、按层预算与成本视图。

**P1-7 子委托是渲染层状态机。** `agentDelegation.ts` 用模块级变量维护 `running / budget / activeSubTasks / waiters`，每次委托通过 `pi:delegate:run` 在主进程开一个 inMemory 会话并把工具反向打回 renderer（per-task override）。它能工作，但无法后台运行、无法在主任务取消后保留结果用于审计、不能挂起/恢复、无法从主会话 fork 上下文；委托记录也只在内存（`DelegationRecord`）。

**P2-8 可靠性与演进成本。** 主进程链路为适配 pi 1.7.0 的实测行为积累了多处守卫与收尾判定（静默失败归类、`stopReason:'length'` 零正文、写闸门覆写、看门狗、收尾轮 `beforeToolCall` 拦截），都写在一个 1185 行的宿主文件里并依赖 monkey-patch。测试侧 `verify-ai-agent-contracts.mts` 221 条断言大量用 `source.includes(...)` 锁实现字符串，好处是成本低、坏处是重构即红且测不到行为；GUI 冒烟覆盖主路径，但失败路径与多 provider 行为只能靠 PoC / mock。此外 pi 依赖链把安装包撑到约 684MB（同文档 §9.2.2），升级 SDK 需要重跑整套 PoC。

### 2.3 根因一句话

这三处错位并非实现失误，而是 v1 的合理取舍：**以最小改动把 pi 接进现有的单活动会话面板**。当产品只问「在这个面板里问答 + 出 Patch」时它完全够用；一旦要长期加能力（文件/技能/后台任务/多会话/自动化/审计），继续在单例 store 与 renderer 端点里加分支只会让成本指数上升。

---

## 3. 设计原则（长期迭代必须解决的四个基本问题）

| 原则 | 要解决的问题 | 约束（反模式 → 正面约束） | 怎么验收 |
| --- | --- | --- | --- |
| **G1 单一真源，UI 即投影** | P0-3 | 禁止 renderer 反向写会话正文；LLM transcript 归 pi JSONL，应用侧运行事件归 SQLite（见 §5.1 决策）；`SessionViewModel` 只从真源派生，可随时重建 | 删除/清空 renderer 缓存后重开会话，时间线、工具、审批、plan、引用完整重建 |
| **G2 运行时脱离 UI** | P0-1、P0-2、P1-7 | 禁止把 agent 循环、工具执行、策略判断放进 React 组件或模块级单例；渲染层只做展示与「需要人决策的审批」；所有能力经显式 `sessionId / runId` 路由 | 无面板挂载时工具仍可被无头测试驱动；两会话并发互不干扰；切会话不 abort 其它会话 |
| **G3 能力与权限是一份契约** | P0-4、P1-5 | 禁止同一能力在多处重复声明与同步；工具 / 技能 / 外部工具的元信息只写一次，下游目录、schema、白名单、权限、文档派生；写操作默认走策略引擎而非硬编码闸门 | 新增一个内置工具只改 1 个声明 + 1 个 handler；门禁数量不随工具线性膨胀 |
| **G4 上下文必须被装配与解释** | P1-6 | 禁止在发送函数里现场拼字符串；所有外发内容经 `ContextAssembler`，每层有预算与可见性，每轮产出 manifest | 面板能展示本轮注入了哪些层、多少 token、丢了什么；关开关时逐字节可回归 |
| **G5 不推倒既有资产** | 全部 | Patch 协议（`AgentPatch` 类型、normalize、dryRun、`commitAgentPatch` 唯一写点）与领域工具语义是核心差异点，v2 只升级其上的策略与事务，不替换其契约；pi 继续作为唯一引擎实现 | 既有 `verify:contracts` 安全断言持续通过；Patch 协议字段向后兼容 |

安全底线在 v2 中保持不变并显式写下：

- 写操作仍然只能经 `commitAgentPatch` 落库，`auto` 档默认关闭；
- 三个破坏性工具保持 `never`；
- 正文、工具返回、密钥默认不进日志；可观测数据默认落本地并支持脱敏开关（沿用 C10 / C15）。

---

## 4. 目标架构

### 4.1 分层

```mermaid
flowchart TB
  subgraph UI["表现层（renderer · 只消费投影）"]
    PNL[会话面板 / 时间线·审批·输入区]
    RES[资源入口：「+」/斜杠/粘贴/拖入]
    VIEW["SessionViewModel 订阅<br/>按 sessionId / runId"]
    PNL --- VIEW
    RES --- PNL
  end

  subgraph RT["Agent 运行时（主进程或 utilityProcess · 脱离 UI 可运行）"]
    SES["Session 服务<br/>事件真源 + 投影"]
    RUN["Run Orchestrator<br/>多会话 / 队列 / 中断恢复"]
    CTX["Context Assembler<br/>分层预算 + 注入清单"]
    CAP["Capability Registry<br/>内置工具 / 技能 / 指令 / MCP / Hooks"]
    POL["Policy Engine<br/>权限模式 / 审批记忆 / 风险分级"]
    ENG["Engine Adapter<br/>pi 1.7.x · patch 清单集中"]
    TSK["Task 服务<br/>子任务 / 后台 / 取消树"]
  end

  subgraph DOM["领域执行层（唯一写入点）"]
    PORT["Workspace Ports<br/>图谱 / 文档 / 模板 / 索引 / 知识库"]
    DB[("SQLite · topomind.db<br/>运行事件 / 审批 / 任务")]
    COS[("COS<br/>附件字节")]
    PT["Patch 事务<br/>dryRun / 提交 / 撤销检查点"]
  end

  VIEW -->|invoke start / steer / abort / resolveApproval| RUN
  SES -->|投影事件| VIEW
  RUN --> CTX
  RUN --> CAP
  RUN --> POL
  RUN --> ENG
  RUN --> TSK
  POL --> PORT
  CAP --> PORT
  TSK --> ENG
  PORT --> PT
  PT --> DB
  SES --> DB
  PORT --> COS
```

### 4.2 模块职责表

| 层 | 模块 | 负责 | 明确不负责 |
| --- | --- | --- | --- |
| 表现层 | Agent 面板、输入区、审批视图、时间线 | 订阅 `SessionViewModel`；发送命令；展示审批与差异；资源入口收集 | 不持有会话真源、不执行工具、不拼 system prompt、不维护全局单例管道 |
| 运行时 | **Session 服务** | 追加运行事件、维护 `SessionViewModel` 投影、历史列表/标签页数据、分叉点元数据 | 不直接读写 UI store、不拼提示词 |
| 运行时 | **Run Orchestrator** | 一次 run 的生命周期（排队/运行/取消/超时/失败分类/重试）、`steer`/`followUp` 队列、多会话并行、切换不中断、崩溃恢复检查点 | 不做权限判断、不做内容拼装 |
| 运行时 | **Context Assembler** | 分层收集上下文、预算裁剪、产出本轮 manifest、供 `Engine Adapter` 组装请求 | 不发起请求、不读 renderer store（通过端口取快照） |
| 运行时 | **Capability Registry** | 工具/技能/指令/MCP/hooks 的声明与解析、下发 schema、按 Agent 白名单过滤、渐进披露分组 | 不执行写操作、不做权限裁决 |
| 运行时 | **Policy Engine** | 权限模式、工具级/范围级规则、会话内审批记忆、风险分级、写提案与自动档（默认关）裁决 | 不执行工具；只输出 `auto / ask / deny` 决策与理由 |
| 运行时 | **Engine Adapter** | 封装 pi `AgentSession`：事件映射、工具绑定、`tool_search`、压缩、fork、patch 清单（把 `finishTurn`/`beforeToolCall` 覆写收敛为有自检的兼容层） | 不承担业务语义（业务通过端口与契约注入） |
| 运行时 | **Task 服务** | 子任务/子智能体的创建、隔离（inMemory transcript）、预算、并行上限、取消树、结果归档 | 不直接改主会话投影 |
| 领域层 | **Workspace Ports** | 以接口暴露图谱/文档/模板/索引/知识库的读写与快照；实现落 `application` 层与主进程既有服务 | 不依赖 React / DOM / 任何 features 组件 |
| 领域层 | **Patch 事务** | dryRun、冲突重算、提交、撤销检查点、审计 | 不接受未经 Policy 放行的写入 |
| 存储 | **SQLite / COS** | 运行事件、审批、任务、检查点入 SQLite（工作区唯一真源）；附件字节按策略入 COS 或工作区文件 | 不改用 localStorage / 新散落文件 |

### 4.3 一轮对话的关键时序（目标）

```mermaid
sequenceDiagram
  participant UI as 表现层
  participant RO as Run Orchestrator
  participant CA as Context Assembler
  participant PE as Policy Engine
  participant AD as Engine Adapter · pi
  participant EX as Workspace Ports
  participant SS as Session 服务

  UI->>RO: start(sessionId, text, resources[])
  RO->>SS: append(run_started / user_message)
  RO->>CA: assemble(sessionId, turnInput)
  CA-->>RO: prompt + toolDefs + manifest
  RO->>AD: prompt(text, systemPrompt, tools, images)
  AD-->>RO: stream events(delta/thinking/tool_call)
  RO->>SS: append(assistant_delta…)
  SS-->>UI: projection push
  AD->>RO: tool_call(read)
  RO->>EX: read via port
  EX-->>RO: result
  RO->>SS: append(tool_call / tool_result)
  AD->>RO: tool_call(propose_write)
  RO->>PE: decide(tool, scope, mode)
  alt auto（默认关）
    PE-->>RO: allow
    RO->>EX: proposePatch + dryRun
    RO->>SS: append(proposal_created)
  else ask
    PE-->>RO: ask
    RO->>SS: append(approval_requested)
    SS-->>UI: 审批卡
    UI->>RO: resolveApproval(approved, opIds)
    RO->>EX: commit via Patch 事务
  end
  AD-->>RO: settled(stopReason, usage)
  RO->>SS: append(run_settled)
  SS-->>UI: final projection
```

---

## 5. 核心契约草案

> 草案性质：字段命名与拆分在实施 Phase 0/1 时需再对照 `src/shared/ipc/contract.ts` 与 `src/shared/ipc/agent-types.ts` 落定；所有新增 IPC 通道必须走契约真源并 `npm run gen:ipc`。

### 5.1 Session 事件与投影（Phase 0）

**双真源分工（推荐，待 §9 决策 D1 拍板）：**

- **LLM transcript 真源**：继续由 pi `SessionManager` 管理 JSONL（不重写、不迁移格式，保持 fork / compact / resume 与 pi 官方能力）；
- **应用运行事件真源**：新增 SQLite 表，存「UI 与审计需要、但不属于 LLM 上下文」的一等事件（工具入参/结果摘要、审批、提案、计划、引用、资源、委托、用量、错误、检查点）。

```ts
// 草案
type RunStatus = 'queued' | 'running' | 'settled' | 'aborted' | 'failed'
type RunEventType =
  | 'run_started' | 'run_settled' | 'run_failed' | 'run_aborted'
  | 'user_message' | 'assistant_message'
  | 'tool_call' | 'tool_result' | 'proposal_created' | 'approval_resolved'
  | 'plan_update' | 'delegation' | 'compaction' | 'resource_attached'
  | 'checkpoint' | 'notice'

interface RunEvent {
  id: string
  sessionId: string
  runId: string
  seq: number
  type: RunEventType
  at: number
  /** 关联到 pi transcript 的 turnIndex / messageId（若该事件对应某条模型消息） */
  turnIndex?: number
  payload: unknown
}
```

- 投影输出 `SessionViewModel`：消息列表、时间线（thinking/text/tool/approval/plan/delegation 按序）、当前 run 状态、待处理审批、计划、引用映射、用量与错误。renderer 侧 store 只缓存投影（带 `sessionId`），切会话重新订阅即可，不做正文回写；
- 删除 `agentSessionListStore` 的 `buildSnapshot / scheduleSave / sessionBackend.upsert` 正文写回链路；`pi-session-store.upsert` 的 `appendMissingUserMessages` 只保留迁移期兼容，Phase 0 验收后删除；
- 工具和时间线的权威来源从「renderer `piToolEndpoint`」改为「运行时追加的 `RunEvent`」，renderer 只负责展示；
- 会话索引（列表、标题、更新时间、模型、agentId）迁入 SQLite 或由 Session 服务派生；`sessions-index.json` 与 JSONL 的对应关系在迁移脚本中一次性导入。

### 5.2 工具执行下沉与 Workspace Ports（Phase 1）

把 `useAgentToolRuntime` 背后的能力提炼成运行时可直接调用的端口（实现放 `src/application/` 与主进程既有服务，遵循 `domain → shared → stores → core → application → features → plugins` 分层）：

```ts
// 草案：端口按读写拆，写端口只产提案
interface WorkspaceReadPort {
  getContext(): Promise<WorkspaceContextSnapshot>
  readDocument(docId: string): Promise<DocumentView>
  searchDocuments(query: string): Promise<SearchHit[]>
  readGraph(roomPath?: string): Promise<GraphSnapshot>
  getRelations(input: { docId?: string; nodeId?: string }): Promise<Relations>
  listKnowledgeBases(): Promise<KbSummary[]>
  askKnowledgeBase(input: KbAskInput): Promise<RetrievalEnvelope>
  snapshot(): RevisionSnapshot
}

interface WorkspaceWritePort {
  /** 只做校验与规划，不写库；真正的写入由 Patch 事务在审批/策略放行后执行 */
  propose(ops: AgentPatchOp[], snapshot: RevisionSnapshot): Promise<PatchPlan>
}

interface ApprovalPort {
  request(input: ApprovalRequest): Promise<ApprovalDecision>
  describeDocuments(docIds: string[]): Promise<Record<string, AgentDocumentState>>
}
```

- 工具执行宿主放主进程（复用已有数据库/文件/索引服务，避免 utilityProcess 额外 IPC 与双份缓存；若后续需要隔离重型生成类工具，再单独拆 worker，见 §9 D2）；
- renderer 只保留两类交互端口：审批/变更预览、以及必须由 UI 提供的人机问答（`AgentQuestionRail` 的问答可先作为 `ApprovalPort` 的一种）；
- `pi:tool:request / respond` 在过渡期保留，Phase 1 完成后工具不再经过 renderer；
- run 启动/插话/停止/订阅/审批等 IPC 从「全局一条事件管道」改为显式 `sessionId / runId` 参数；实现前先在 `src/shared/ipc/contract.ts` 补通道并生成契约。

### 5.3 能力契约与策略引擎（Phase 2）

> **落地状态（v0.10）**：前半 `CapabilityRegistry` 见 §11.7；后半 `PolicyEngine` 见 §11.8，已落地 `src/features/ai-agent/tools/policyEngine.ts`（纯函数，经 `gen:agent-runtime` 导出给主进程），主进程写闸门与渲染层自动应用链路（含草稿闸门暂停转人工）已接入，设置页提供四档写入权限与 `full_auto` 二次确认；审批记忆落 SQLite 与设置页撤销 UI 见 §11.9；Patch 提案逐 op 跨轮持久化见 §11.10；撤销检查点 / 整批快照回滚见 §11.11（按 §9 D5-B 只回滚失败批次，不做提交后手动多步撤销）。下方片段保留设计原貌，落地差异以 §11.8–§11.11 为准。

**一份声明派生所有下游：**

```ts
// 草案
type ToolKind = 'read' | 'propose_write'
type ToolRisk = 'low' | 'medium' | 'high'
type ToolExecution = 'runtime' | 'ui_prompt'

interface CapabilityDef {
  id: string                       // 如 'document.draft'
  title: string
  description: string
  parameters: JSONSchema
  kind: ToolKind
  risk: ToolRisk
  /** 写提案是否可撤销（用于事务与 UI 标注） */
  reversible: boolean
  /** 资源范围校验（如只能操作当前工作区文档、只能改指定节点） */
  scope?: ScopeRule
  execution: ToolExecution
  /** 该能力依赖的其它能力（例如 kb.ask 依赖索引） */
  requires?: string[]
  /** 渐进披露分组：常驻 / 按需（tool_search） */
  disclosure: 'always' | 'deferred'
  /** 建议的权限下限：never 工具永不出现在可选列表 */
  defaultPermission: 'allow' | 'ask' | 'never'
}
```

- `CapabilityRegistry` 是唯一真源：自动派生模型可见 schema、Agent 分配目录、主进程白名单、设置页只读展示、契约文档；门禁从「逐字符比对多处字符串」改为「注册表与行为契约测试（faux 模型驱动）」；
- 写闸门升级为 `PolicyEngine`：

```ts
// 草案
type PermissionMode = 'plan' | 'ask' | 'accept_edits' | 'full_auto' // full_auto 默认不可用，需要显式开启
interface PolicyDecision {
  action: 'auto' | 'ask' | 'deny'
  reason: string
  /** 可复用的授权键，如 tool:document.draft | tool:node.create@room:<id> */
  approvalKey?: string
}
```

  - `plan`：任何写提案都只附在回答里，不产生可提交 Patch；
  - `ask`（默认，等价现状）：写工具产提案后请求审批；支持按工具 / 范围 / 本会话记忆授权；
  - `accept_edits`：低风险、可撤销提案（如文档草稿/润色）自动提交，中高风险仍询问；
  - 审批记忆与历史落 SQLite（`approvals`），可在设置页或会话菜单里撤销；
- **Patch 事务**：提案持久化为一等事件（`proposal_created`），支持多步任务累积提案、逐 op 接受；提交前重新 dryRun 防漂移；引入撤销检查点（对可逆 op 存逆向操作或受影响对象快照，见 §9 D5），失败可回滚到提交前 revision（**v0.10 已按 §9 D5-B 落地「整批快照回滚」**：文档批次检查点 + 图事务失败回滚，提交后手动多步撤销留待逆向 op）；
- 破坏性工具继续 `never`，但返回结构化拒绝原因供模型改写为可审查提案。
- **落地差异（v0.7）**：`PolicyEngine` 实际导出 `DEFAULT_PERMISSION_MODE / PERMISSION_MODES / normalizePermissionMode / buildApprovalKey / decideCapabilityPolicy / decideProposalPolicy`；判定顺序为未知能力 → deny、只读 → auto、`never` → deny、`plan` → deny、`grantedKeys` 命中 → auto、`full_auto` → auto、`accept_edits` 仅低风险可逆 → auto / 其余 ask、`ask` → ask；提案级聚合为任一 deny → deny / 任一 ask → ask / 全 auto → auto / 空列表保守 ask；`approvalKey` 当前统一为 `tool:<id>`（范围化键留待审批记忆 UI 时再扩展）；`full_auto` 默认不可用，设置页二次确认后才写入；自动应用仍走渲染层 `commitAgentPatch` 唯一写点，草稿闸门命中时暂停自动并保留预览转人工确认。
- **落地差异（v0.8）**：审批记忆已落 SQLite —— 新表 `ai_policy_grants(key PRIMARY KEY, capability_id, granted_at, source_session_id, source_run_id)` 与 `ai_approvals`（单次提案审批历史）分离，随 schema v2 的空库直建 / 自愈 / v1→v2 迁移自动建表（不改 `SCHEMA_VERSION`）；可授予性收口为纯函数 `isGrantableApprovalKey`（仅非 never 写能力的 `tool:<id>` 键，经 `gen:agent-runtime` 导出主进程）；主进程写闸门每次判定实时以 `listPolicyGrants()` 作为 `grantedKeys`；提案策略为 `ask` 时 `approvalKeys` 随 `pi:patch:request` 下发并冻结进 `pendingPatches`，人工确认时可勾选「记住这些工具的授权」回传 `rememberKeys`，提交成功路径与 `pending.approvalKeys` 求交集且再过一次 `isGrantableApprovalKey` 后写入审批记忆并返回 `rememberedKeys`（渲染层无法借 `rememberKeys` 伪造授权，`auto` 自动应用不带记住）；设置页「已记住的工具授权」列表可逐条撤销（`pi:policy:grants:list` / `pi:policy:grants:revoke`），撤销即删行、之后同类写入恢复询问；授权键当前为工具粒度，范围化键（如 `tool:node.create@room:<id>`）仍未扩展。
- **落地差异（v0.9）**：Patch 提案逐 op 跨轮持久化已落 SQLite —— 新表 `ai_patch_proposals(request_id PK, session_id, run_id, room_path, policy_action, policy_mode, approval_keys_json, turn_index, patch_json, plan_json, status DEFAULT 'pending', created_at, resolved_at)` 与索引 `idx_ai_patch_proposals_session(session_id, status)`，同属 schema v2 增量（`SCHEMA_VERSION` 仍为 2）；`ai-run-store` 新增 `savePatchProposal / getPatchProposal / getPendingPatchProposal / listPatchProposals / resolvePatchProposal`，提案载荷走独立的 `proposalJson`（整体上限 2,000,000 字符，不走 8000 字符截断的 `clipValue / safeJson`）；`sessionView` 新增 `pendingProposal` 投影（仅当 pending 审批集合包含最新 pending 提案的 `requestId` 时返回，否则 `null`）；`markInterruptedRuns` 改为按 `(session_id, request_id)` 交集判断保留 —— 有持久化提案的审批与提案跨重启保留、无提案旧审批仍过期 `discarded`、无审批孤儿提案清理并写 `resolved_at`；主进程 `pushPatchRequest` 在 `proposal_created` 事件后将提案落库，`commitPiPatch` 在 `pendingPatches` 未命中时 `restorePendingPatch` 从存储重建（固定 `policyAction: 'ask'`，绝不继承原 `auto`），恢复后的预览仍经请确认与 `pi:patch:commit`，提交时 `commitAgentPatch` 仍现读现校验防漂移；终态在放弃 / `workspace_unavailable` / send 失败（`discarded`）、提交失败（`failed`）、提交成功（`approved`，先于 `approval_resolved` 事件与记住授权）同步回库；渲染层 `hydrate` 把 `pendingProposal` 恢复为待审预览（`mode: 'runtime'`、仅 `ready` 项默认勾选、无 `auto` 标记、不默认勾选 `rememberApproval`），恢复后 `applyPendingPatch` 走 `applyRuntimePendingPatch` → `pi:patch:commit`。
- **落地差异（v0.10）**：撤销检查点 / 整批快照回滚已按 §9 D5-B 落地（详见 §11.11）—— `workspaceApi.ts` 在 `applyDocumentWrites` 内部维护单批次文档检查点 `DocumentWriteRollbackEntry`（`created` 记 `cardPath / documentId`；`updated` 记 `previousContent` 与可选 `previousTitle`），阶段 2 先登记再写盘，任一文档失败即逆序回滚已写项（新建走存储端口可选 `deleteTopoDocument` 软删入回收站，更新写回旧正文并尝试复原旧标题），先序成功项的 outcome 改写为 `document_write_failed` 并注明「已整体回滚」，剩余未执行项补 `ok: false`；新内容 `onWritten` 广播延后到整批成功，回滚时 `rollbackDocumentWrites()` 改广播旧内容；整批成功不立即释放检查点，由 `commitAgentPatch` 在图阶段成功且记录日志前 `discardDocumentWrites()` 释放，图 `computeGraphDelta` 抛错或图事务失败时先 `rollbackDocumentWrites()` 并在错误信息追加「已回滚已写入的 N 篇文档」；`flush` 落盘失败仍只记 warning 不回滚内存事务（既有契约锁定）；回滚错误 / 警告只含 `documentId` 与错误文本，不含正文。不新增 IPC 通道、不新增写路径。

### 5.4 Context Assembler（Phase 3 前半）

```ts
// 草案
interface ContextLayer {
  id: 'agent_prompt' | 'workspace_instructions' | 'skills_index' | 'memory'
    | 'session_summary' | 'turn_resources' | 'retrieval' | 'tool_schemas'
  source: string
  text: string
  budget: number
  cacheable: boolean
  visibility: 'always' | 'on_demand'
}
interface ContextManifest {
  turnId: string
  layers: Array<{ id: string; source: string; tokens: number; included: boolean; droppedReason?: string }>
  totalTokens: number
  budget: number
}
```

- 分层与预算顺序：`agent_prompt`（永不裁）→ `workspace_instructions`（工作区/知识库/用户级，冲突时按优先级合并）→ `skills_index`（只放名称+一句话描述+触发条件，正文按需读）→ `memory` → `session_summary`（压缩后摘要）→ `turn_resources`（本轮引用/附件）→ `retrieval` → `tool_schemas`（常驻 + `deferred` 分组，经 `tool_search` 展开，现有 3 个重工具机制保留并泛化）；
- 每轮把 `ContextManifest` 存入 `RunEvent`，面板的上下文漂移/占用条直接读它，不再靠主进程事后估算当唯一依据；
- `contextBuilder.ts` 的 L1/L2/L3 预算并入 `retrieval` 层；`withMemorySection` / `withToolSearchHint` 的「关闭即逐字节不变」语义保留为各层单测；
- 用户消息的「消息原文 vs 外发信封」继续分离：UI 只显示原文，manifest 记录实际外发内容与来源（沿用 C10）。

> **落地状态（v0.11）**：Phase 3 前半已落地，详见 §11.12。`src/features/ai-agent/model/contextAssembler.ts` 为纯函数 `assembleContext(input)`，按上述 8 层固定顺序产出 `systemPrompt` 与 `ContextManifest`（`layers[]` 每层只记 `{ id, source, tokens, included, droppedReason? }`，不存正文）；总预算 `DEFAULT=48000 / MIN=1024 / MAX=128000` 钳制，`agent_prompt` 永不裁，超预算层标 `over_budget` 并保留实际 tokens；`droppedReason` 枚举 `disabled / empty / not_configured / not_requested / over_budget`。关闭开关时 `systemPrompt` 与旧链 `withMemorySection(withToolSearchHint(...))` 逐字节一致（复用两个旧 helper，记忆最后追加）。`turn_resources` 只记账不改外发文本；`retrieval` 层直接复用 `contextBuilder.buildContextEnvelope`（L1/L2/L3 预算并入本层，`kb.ask` 的 `buildRetrievalEnvelope` 原样保留）；`tool_schemas` 只估算常驻 schemas + hint/deferred 分组 token，schema 正文不进 manifest。`workspace_instructions / skills_index / session_summary` 尚无真实来源，如实标 `not_configured`，留给 Phase 3 后半接入。manifest 随 `PiStartPayload.contextManifest` 下发（发送与上下文检视组装点共用），主进程 `normalizeContextManifest` 白名单收敛后作为**宿主事件** `context_manifest` 在 `executeRun` 前落 `ai_run_events`（不进 renderer 可上报白名单）；`sessionView.contextManifest` 取最新一轮，`hydrate` 恢复 / 新建会话清空；`AgentContextMeter` 与漂移条直接读取 store 的 `contextManifest`（无 usage 时也有 manifest-only 展示分支）。

### 5.5 统一资源模型：Attachment / Reference（Phase 3）

```ts
// 草案
type ResourceKind = 'image' | 'file' | 'document' | 'node' | 'block' | 'room' | 'url' | 'selection' | 'skill'
interface ResourceRef {
  id: string
  kind: ResourceKind
  /** 指向工作区/知识库实体的 id（文档/节点/块/技能）或临时上传的 blob id */
  refId: string
  label: string
  mime?: string
  bytes?: number
  /** memory: 本次消息内联；workspace: 可被运行时读取/落库；cos: 附件字节已入对象存储 */
  storage: 'memory' | 'workspace' | 'cos'
  /** 进入上下文的方式由 Assembler 决定：内联文本 / 图片内容 / 只注入引用 id 让模型调工具读 */
  injection?: 'inline_text' | 'image' | 'ref_only'
}
```

- 输入区「+」/ 斜杠 / 粘贴 / 拖入统一产出 `ResourceRef[]`，随 `start` 发送：图片走 pi 官方 ImageContent（保留现有 4 张/5MB 校验与数据边界）；文档/节点/块只注入引用 id 与标题让模型用工具读（避免把全文常驻上下文）；文件在 Phase 3 先支持纯文本类（md/txt/csv/json/代码）做内联或引用读，二进制/PDF 留后续；
- 引用的 `refId → docId` 映射仍只留本地；`clearPinned` 等一次性语义改为随 run 冻结在 `turn_resources`。

> **落地状态（v0.12）**：Phase 3 后半① 已落地，详见 §11.13。模型与常量真源 `src/features/ai-agent/model/resourceRefs.ts`（纯函数：9 种 `ResourceKind`、`ResourceRef` 含仅内存态 `dataUrl? / text?`、`createResourceRef / normalizeResourceRef` 白名单归一、`validateTextFile / validateFileResourceCount`、`resourceFromImageAttachment / resourceFromTextFile / resourceFromSelectionTarget`、`collectImageResources / collectInlineFileResources`、`toPiResources` 元数据投影、`buildResourceEnvelope` 外发信封）；限长 `MAX_RESOURCES=16 / MAX_FILE_RESOURCES=4 / MAX_TEXT_FILE_BYTES=256KB / MAX_INLINE_FILE_CHARS=12000 / MAX_INLINE_TOTAL_CHARS=20000 / MAX_STEER_INLINE_CHARS=4000`。注入策略：图片走 pi 官方 ImageContent（保留 4 张 / 5MB 校验与 `PiImageAttachment` 通道）；纯文本文件（md/txt/csv/json/代码等 30+ 扩展名）`inline_text` 内联进本轮外发信封（超长截断 + 额度耗尽提示改由工具读取）；文档 / 节点 / 块引用 `ref_only` 只注入定位 id 与标题；二进制 / PDF 明确拒收并 toast。输入区 `AgentComposer.tsx` 的「+」/ 选择器 / 粘贴 / 拖入统一进 `acceptFiles` 分流为图片（原链路不变）与纯文本文件（`fileResources` 内存态 chips，发后清空，含 `data-tm-ai-file-resources / data-tm-ai-file-resource / data-tm-ai-file-resource-remove`）；`onSend(text, resources?)` 携带 `ResourceRef[]`。发问链路（`useAgentPanelActions.ts`）在发问瞬间把 pinned 引用映射为 `ref_only` 并**随 run 冻结**（`clearPinned()` 仍保留在冻结之后），`outboundText = [text, envelope, contentEnvelope, resourceEnvelope]`；`startPiRun` 载荷附 `resources: toPiResources([...inputResources, ...pinnedResources])`（只含定位字段，dataUrl / 正文永不进 IPC）；`turn_resources` 层新增 `resources` 记账（source 段 `resources:${n}`，位于 `attachments:${n}` 之后、`pinned:${n}` 之前，图片 1200 / inline_text 按文本估算 / ref_only 按标题估算），manifest 仍只记 source / tokens / included；插话走更小内联上限并在非 streaming 时回落 `sendText`。共享类型 `PiResourceKind / PiResourceStorage / PiResourceInjection / PiResourceRef` 与 `PiStartPayload.resources`（`shared/ipc/pi-types.ts`，`core/pi-backend.ts` 重导出）；主进程 `electron/services/pi-resource-input.js` 的 `normalizeResourceRefs`（与渲染层 `MAX_RESOURCES` 双向同源、白名单拷贝剥离 `dataUrl / text / 未知字段`）在 `startPiRun` 建 run 前校验并回写 `data.resources`，`createRun` 挂 `run.resources`。Phase 3 暂不支持二进制 / PDF 与内联二进制内容。

### 5.6 扩展点：Skills / Instructions / MCP / Hooks（Phase 3）

| 扩展点 | 形态 | 作用域与优先级 | 加载方式 | 安全边界 |
| --- | --- | --- | --- | --- |
| **Instructions** | 工作区内类 `AGENTS.md` 的指令文件 + 设置页用户级全局补充 | 知识库/工作区 > 用户级；总量进 `workspace_instructions` 预算 | 每轮装配时读取，带版本哈希进 manifest | 纯文本提示，不改权限 |
| **Skills** | 类 `SKILL.md` 目录：frontmatter（名称、描述、触发词、所需工具、可选模型提示）+ 正文与附属资源 | 用户级 / 工作区级 / 知识库级；同名按作用域覆盖 | 元数据常驻 `skills_index`；正文经 `skill.read`/资源引用按需取（渐进披露）；输入区「+」与 `/` 可显式调用 | v1 只含指令与引用资源，**不可执行脚本**；只在其声明的工具子集内工作（§9 D6） |
| **MCP** | 外部 MCP 服务工具与资源适配为 `CapabilityDef`（`mcp.<server>.<tool>`） | 用户/工作区配置白名单 | 由运行时独立宿主连接（不放 renderer）；工具结果仍经预算截断 | 默认权限 `ask`；网络与文件访问受服务配置限制；失败不阻塞主会话 |
| **Hooks** | 订阅运行时生命周期事件：`before_run` / `after_tool` / `on_proposal` / `on_session_end` | 工作区级配置；首版仅进程内订阅（内置自动化/插件），不做第三方脚本 | 运行时事件总线同步/异步分派 | 只读事件载荷；默认脱敏；不可绕过 Policy |

`pi-agent-host.js` 中 ResourceLoader 的官方自动发现保持全关（`noSkills: true` / `noContextFiles: true` 字面量不变）；按 §9 D7-A 采用**受控目录 + 复用官方解析组件**：指令复用官方 `loadProjectContextFiles` 的候选文件名表与 BOM 清理但只保留 `workDir / agentDir` 直属文件（不继承祖先目录），技能复用官方 `loadSkills({ skillPaths: [workspaceSkillsDir, userSkillsDir], includeDefaults: false })` 的发现 / frontmatter 校验 / 同名先发现者胜（工作区覆盖用户级），并保留 `noSkills: true` + `additionalSkillPaths` 让官方 `/skill:<name>` 也解析同一份受控技能。

> **落地状态（v0.13）**：Instructions + Skills（§5.6 低风险部分）已落地，详见 §11.14。新建 `electron/services/pi-context-assets.js` 纯函数资产服务（`loadInstructions / loadSkillRegistry / readSkillAsset / writeUserInstructions / fingerprintText / resolveAssetDirs / ASSET_LIMITS`，全部复用官方组件）；新增 IPC `pi:context:assets` / `pi:context:user-instructions:set` 与宿主 `getPiContextAssets / setPiUserInstructions`；新增只读能力与工具 `skill.read`（`ToolRuntime.skills?: ToolSkillPort` → 主进程 `readSkillForRun`），`ai-agent-store.js` 工具集版本 1 → 2 自动补齐；`contextAssembler` 支持 `workspaceInstructionsSource / skillsSource / sessionSummarySource / sessionSummaryInPrompt`（缺省保持旧 source 字面量），渲染层新增 `model/contextAssets.ts`（`assembleAssetFields`）并在发问与上下文检视两处同源接线，`session_summary` 只记账不重复拼进 systemPrompt；`AiSettingsSection` 新增用户级全局指令编辑区（`data-tm-ai-user-instructions*`）；MCP / hooks 仍为待实施设计。

### 5.7 Task 服务：子任务 / 子智能体（Phase 4）

```ts
// 草案
interface TaskSpec {
  parentRunId?: string          // 无则独立后台任务
  agentId: string
  goal: string
  tools: string[]               // 只读子集或 Policy 放行后的写提案子集
  modelId?: string
  maxRounds: number
  budget: { tokens?: number; ms?: number }
  isolation: 'in_memory' | 'fork' // fork 继承主会话上下文快照
}
interface TaskRecord {
  id: string
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  parentTaskId?: string
  summary?: string
  /** 取消树：取消父任务级联取消子任务 */
}
```

- 取代 `agentDelegation.ts` 的模块级变量：并发上限、预算、取消树、结果归档全部由运行时管理；任务生命周期写 `RunEvent`，UI 的 `DelegationCard` 只读投影；
- 支持后台任务（不阻塞主会话、可稍后回看结果）；`isolation: 'fork'` 复用 pi fork 能力获得上下文快照；
- 子任务默认只读工具（沿用现状）；写提案需显式进入父任务审批队列或 Policy 放行。

> **落地状态（v0.14）**：Task 服务（§5.7）已按「先 1:1 兼容承接现有委托语义、不发散到后台任务 / fork 隔离」落地，详见 §11.15。新建纯逻辑服务 `src/features/ai-agent/model/agentTaskService.ts`（`createTaskService`：并发槽 + 带 `taskId` 的等待队列、每主任务预算、`queued / running / succeeded / failed / cancelled` 状态机与终态不可覆盖、取消树 BFS 级联 + `onCancel` 回调、归档修剪 20 条、生命周期事件 `task_queued / task_started / task_succeeded / task_failed / task_cancelled`）；`model/agentDelegation.ts` 改为消费 `createTaskService({ maxParallel: MAX_PARALLEL_DELEGATIONS, maxPerParent: MAX_DELEGATIONS_PER_TASK, idPrefix: 'ai-sub-' })` 单例，删除模块级 `waiters / running / budget / sequence / activeSubTasks / withSlot`，保留并发 3 / 预算 4 / 45s 超时 / 只读子集 / 无 delegate 子 runtime / 模型路由等全部安全边界；`AgentDelegateResult`、`piToolEndpoint` 的 `delegation` 事件载荷与 `DelegationCard` 只读投影扩展 `taskId / status / failureClass / parentTaskId`。后台任务调度、`isolation: 'fork'` 与任务生命周期写宿主 `RunEvent` 仍为待实施设计。

### 5.8 可观测、恢复与诊断（贯穿 Phase 1–4）

- **Trace**：run / step / tool / approval 四级 span 落本地（默认仅在 SQLite / 本地 JSONL，可开关与脱敏），面板提供「诊断」入口查看失败分类、重试次数、耗时、token/成本、工具入参摘要（正文与密钥脱敏）；
- **失败分类**：`provider_error` / `timeout` / `length_truncated` / `tool_error` / `approval_denied` / `cancelled` / `engine_unavailable` 统一成运行时可识别的枚举，重试策略按类决定（可重试/不可重试/降级）；
- **中断恢复**：run 的每个关键阶段写 checkpoint（用户消息已入 transcript、工具结果、提案已生成）；应用崩溃后重启可从 `RunEvent` 恢复「已完成的步骤 + 未决审批」，而不是丢失整轮；
- **测试升级**：把 `verify-ai-agent-contracts.mts` 中锁实现字面量的断言按模块分批替换为「协议契约 + faux model 场景回放 + 行为级 E2E」；多 provider 用录制夹具回归（不依赖真实 Key），pi 升级前跑同一套行为套件。

> **落地状态（v0.14）**：失败分类与最小 checkpoint 恢复已落地，Trace 四级 span 与字面量断言批量迁移仍留待后续，详见 §11.15。失败分类单一真源 `model/failureClass.ts`（7 类枚举 / 中文标签 / 重试策略 / 错误码映射 / `delegate_<inner>` 剥前缀递归 / 未知回落 `provider_error`）经 `gen:agent-runtime` 导出给主进程；`pi-agent-host.js` 的 `emitError / finishRunRecord` 与 `ai-run-store.js` 的 `recordRunFinish / markInterruptedRuns` 落 `failureClass`（`settled` 不记，中断 run 记 `cancelled`），`sessionView` 派生 `runs[].failureClass` 与 `recovery: { runId, status, failureClass, completedSteps, pendingApprovals, pendingProposalRequestId?, resumable, message }`（仅当最后一个 run 为 `failed / aborted`，否则 `null`；不新增表、不改 `SCHEMA_VERSION`）；渲染层 `agentSessionStore` 增 `recovery / error.failureClass / clearRecovery`，`AgentPanel` 错误条显示分类中文标签并新增恢复提示条（`data-tm-ai-recovery*`）。

---

## 6. 分阶段演进路线

> 每一阶段都独立可上线、可回退；跨阶段前置依赖标在「前置」列。所有改动遵循 §8 门禁约定。

| 阶段 | 目标 | 主要改动 | 验收（可执行） | 风险 / 回退 |
| --- | --- | --- | --- | --- |
| **Phase 0：真源与路由** | 消灭双写与投影失真，事件按会话路由 | SQLite 新增 `ai_runs / ai_run_events / ai_approvals` 表与迁移；Session 服务（主进程模块）追加事件 + 派生 `SessionViewModel`；renderer 改为按 `sessionId` 订阅投影，移除正文回写；timeline/工具/审批写事件；保留 `agentSessionStore` 作为投影缓存过渡壳 | 刷新/重开会话可重建工具与审批时间线；两会话切换不再 abort；杀掉 renderer 重启后历史完整；`verify:contracts` 安全项全绿；新增/更新 Phase 0 行为测试 | 过渡期保留 `upsert` 兼容一版（读旧 sessions-index），出问题可回退到旧读取路径；迁移脚本幂等、带备份 |
| **Phase 1：运行下沉** | 工具脱离 renderer，运行时可脱离 UI | `WorkspacePort` 接口 + 主进程实现（复用 db/文档/索引服务）；工具执行迁至运行时；`pi:tool:request` 改为运行时内部调用；新增 run 控制 IPC（走 `contract.ts` + `gen:ipc`）；renderer 仅保留审批/人机端口；`useAgentToolRuntime` 收缩为只读快照提供者（若仍需 UI 展示） | 不挂载 AI 面板时，无头测试可跑通「读→提案→审批→提交」全链路；工具不再受 30s renderer 超时影响；两个 session 可并行运行；现有 AI GUI 冒烟适配后全绿 | 过渡期保留 renderer 执行开关（feature flag），工具双绑定期可切回；端口实现逐步替换 handler，不改工具语义 |
| **Phase 2：契约与策略** | 新增能力只声明一次；审批从二值变策略 | `CapabilityRegistry` 统一 `toolCatalog / toolSchemas / toolHandlers` 元数据与下发；`PolicyEngine`（plan/ask/accept_edits + 审批记忆）；Patch 提案持久化、逐 op 接受、撤销检查点与事务化；破坏性工具拒绝原因结构化 | 新增一个示例内置工具只改声明+handler；新增行为测试覆盖「auto/ask/deny」与撤销；`commitAgentPatch` 仍是唯一写点；旧写闸门字段兼容 | Policy 默认 `ask` 与现状等价，可一键关；撤销先支持低风险可逆 op，高风险回退到快照 |
| **Phase 3：上下文与扩展** | 上下文可解释；提供技能/指令/资源扩展面 | `ContextAssembler` + `ContextManifest` 进事件；输入区「+」升级为 `ResourceRef` 入口（图片/文件/文档/节点块引用/技能）；Instructions 指令文件；Skills 注册表与渐进披露；`tool_search` 泛化到 `deferred` 工具组；MCP 与 hooks 设计/原型（可延后到 Phase 4） | manifest 可解释每轮注入来源与预算；关闭开关逐字节不变；「+」可添加文件与引用并在模型侧被正确消费；Skills 仅元数据常驻（token 测量对比） | 新资源类型逐个开放；MCP hooks 放在 feature flag 后；自建 Skills 与 pi 原生 noSkills 不冲突 |
| **Phase 4：任务与沉淀** | 子任务引擎化、可观测恢复、测试换挡 | Task 服务取代 `agentDelegation`（后台/并发/取消树/fork 隔离/归档）；trace + 失败分类 + checkpoint 恢复；行为回归套件（faux/录制夹具）分批替换字面量断言；MCP / hooks 按需接入 | 子任务后台运行、取消级联、结果可审计；崩溃后能从 checkpoint 继续；行为套件覆盖失败路径且不依赖真实 Key | Task 服务先只承接现有委托语义（1:1 兼容）；trace 默认关闭可开；字面量断言分批删，不一次性清空门禁 |

> **进度（v0.14）**：Phase 2 全部已实施 —— `CapabilityRegistry`（§11.7）、`PolicyEngine`（写闸门策略分流 + 自动应用 + 草稿闸门暂停，§11.8）、审批记忆（`ai_policy_grants` 落 SQLite + 设置页可撤销 UI，§11.9）、Patch 提案逐 op 跨轮持久化（`ai_patch_proposals` 落 SQLite + 重启恢复预览，§11.10）、撤销检查点 / 整批快照回滚（文档批次检查点 + 图阶段失败回滚 + 广播延后，§11.11）。**Phase 3 前半已实施** —— `ContextAssembler` + `ContextManifest` 进 RunEvent + 面板直接读取 manifest（§11.12）。**Phase 3 后半① 已实施** —— 统一资源模型（`ResourceRef` 纯函数模型、输入区图片 / 纯文本文件分流、pinned 随 run 冻结进 `turn_resources`、`toPiResources` 只投影元数据 + 主进程 `pi-resource-input.js` 校验与 `run.resources`，§11.13）。**Phase 3 后半② 已实施** —— Instructions + Skills（§5.6 低风险部分，§11.14）：受控指令与受控技能目录复用 pi 官方 loader / frontmatter 组件，`skills_index` 渐进披露 + `skill.read`，`session_summary` 只记账不重复注入，设置页可编辑用户级全局指令，工具集版本 v2。**Phase 4 ① 已实施** —— Task 服务 1:1 兼容承接现有委托语义（§5.7）+ 失败分类枚举 / 诊断 / 最小 checkpoint 恢复投影（§5.8）（§11.15）：`agentDelegation.ts` 消费 `createTaskService` 单例，`sessionView.recovery` 与面板错误分类 / 恢复条展示落地。Phase 3 剩余项（MCP / hooks）与 Phase 4 其余（Trace 四级 span、字面量断言批量迁移、行为回归套件、后台任务 / fork 隔离）待实施。

**建议先做的第一刀（如果只做一件事）：** Phase 0 的「事件按 `sessionId` 路由 + 主进程投影单写 + 过程信息落事件表」。它最小、风险可控、直接解锁历史回放与多会话，且是后面所有阶段的地基。

---

## 7. 现有文件 → 目标归属迁移映射

| 现有文件 | 目标归属 | 处置 |
| --- | --- | --- |
| `AgentPanel.tsx` | 表现层 | 保留；移除模块级 `ensurePiEventBridge/ensurePiToolEndpoint` 副作用与 runtime 注册；改订阅投影 |
| `AgentPanel.parts/useAgentPanelActions.ts` | 拆三份 | 发送/插话/停止/压缩 → 运行时客户端；提示词拼接 → Context Assembler；记忆/反馈读 → 保留 UI store 调用（**Phase 3 前半已落地**：发问 `sendText` 与上下文检视 `buildContextPayload` 统一走 `model/contextAssembler.ts` 的 `assembleContext` 产出最终 `systemPrompt` 与 `ContextManifest`，`withToolSearchHint / withMemorySection` 不再在面板侧手拼；`tool_search` hint 与 memory 段仍复用旧 helper 逐字节兼容；**Phase 3 后半① 已接入**：`sendText / steerText` 接收 `ResourceRef[]`，发问瞬间把 pinned 引用冻结为 `ref_only` 并 `clearPinned()`，纯文本文件经 `buildResourceEnvelope` 内联进外发信封，`startPiRun` 附 `toPiResources([...inputResources, ...pinnedResources])`，`turnResources` 增 `resources / pinnedCount` 记账；**Phase 3 后半② 已接入**：`sendText` 与 `buildContextPayload` 每轮先 `getPiContextAssets(sessionId)` 再经 `model/contextAssets.ts` 的 `assembleAssetFields` 投影为 `workspaceInstructions / skillsIndex / sessionSummary` 字段注入 `assembleContext`，失败降级为空对象不阻断发问） |
| `model/agentSessionStore.ts` | Session 服务投影缓存 | 降级为按 `sessionId` 的投影视图 store；timeline 结构可沿用但来源改为事件 |
| `model/agentSessionListStore.ts` | Session 服务客户端 | 删除 `buildSnapshot / flushSave / upsert` 正文回写；列表/切换只调运行时命令 |
| `pi/piEventAdapter.ts` | 运行时 → renderer 投影推送订阅 | 全局单例改为 `sessionId` 路由的订阅；或由 Session 服务统一推送 |
| `pi/piToolEndpoint.ts` | 运行时的工具执行器 + renderer 审批端口 | `handleToolRequest` 迁运行时；`handlePatchRequest` 的 dryRun 迁 Patch 事务；renderer 只保留审批与描述查询（**Phase 1 已落地**：工具默认由主进程 `pi-workspace-port.js` 执行，`handlePatchRequest` 在主进程下发 `patch/plan` 时跳过重复 dryRun 与 `proposal_created` 上报；旧 renderer 执行路径保留为 `toolRuntime='renderer'` 过渡开关） |
| `tools/toolRegistry.ts`、`config/toolCatalog.ts`、`tools/toolSchemas.ts`、`tools/toolHandlers.ts` | `CapabilityRegistry` | 元信息合并为一处声明 + handler 注册；派生 schema/目录/白名单/门禁（**Phase 1 已先以生成物 `electron/agent-runtime.generated.js` 让主进程复用同一份纯逻辑，未复制第二份语义**；**Phase 2 前半已落地 `tools/capabilityRegistry.ts` 单一真源**：`CAPABILITIES` 声明 24 项（v0.13 增 `skill.read`） → `toolCatalog` / `toolSchemas` / `WRITE_TOOL_IDS` / `SUB_AGENT_TOOL_IDS` / `DEFERRED_CAPABILITY_IDS` 全部派生，`toolHandlers` 仍持有执行体；**Phase 2 后半已落地 `tools/policyEngine.ts`**：`policyEngine` 经生成物导出给主进程，策略判定消费注册表的 `kind / risk / reversible / defaultPermission` 字段；Patch 事务留待后续） |
| `model/agentDelegation.ts` | Task 服务 | 迁移并发/预算/取消/结果；renderer 只读 `TaskRecord` 投影（**Phase 4 ① 已落地**：删除模块级 `waiters / running / budget / sequence / activeSubTasks / withSlot`，改消费 `agentTaskService.ts` 的 `createTaskService` 单例 `delegationTasks`，1:1 兼容承接并发 3 / 预算 4 / 取消树 / 归档 / 失败分类；`delegation` 事件载荷与 `DelegationCard` 投影 `taskId / status / failureClass`） |
| `model/agentTaskService.ts`、`model/failureClass.ts` | Task 服务 / 失败分类真源 | **Phase 4 ① 新增**：`agentTaskService.ts` 纯逻辑（并发槽 + 带 `taskId` 的等待队列 / 预算 / 取消树 BFS + `onCancel` / 终态不可覆盖 / 归档修剪 / 生命周期事件，不依赖 store / React / electron）；`failureClass.ts` 纯函数（7 类枚举 / 标签 / 重试策略 / `CODE_FAILURE_CLASS` 映射 / `delegate_<inner>` 递归，经生成物供主进程与渲染层共用）；`AiTaskRecord / AiTaskStatus / AiFailureClass / AiFailureRetryPolicy / AiSessionRecovery` 类型归 `src/shared/ipc/pi-types.ts` |
| `model/contextBuilder.ts` | Context Assembler 的 `retrieval` 层 | 预算算法保留，调用方改由装配器统一调度（**Phase 3 前半已接入**：`assembleContext` 内部直接复用 `buildContextEnvelope` 产出 `retrieval` 层并回传信封，`buildRetrievalEnvelope` 为 `kb.ask` 保持原样） |
| `model/agentMemory.ts` | Context Assembler 的 `memory` 层 + 设置存储 | 语义（用户手填、可关闭逐字节不变）保留；后续可加「候选 → 用户确认」（**Phase 3 前半已接入**：`memory` 层由 `assembleContext` 消费 `memoryPromptSection / withMemorySection` 记账并拼接，关闭 / 空列表逐字节不变且 `droppedReason` 如实记 `disabled / empty / not_configured`） |
| `model/imageAttachments.ts` + `model/resourceRefs.ts` + `AgentComposer.tsx` 附件 UI | 统一 `ResourceRef` | **Phase 3 后半① 已落地**：新建纯函数 `resourceRefs.ts`（9 种 kind、注入策略、限长限数与文本文件校验、四个构造器、`toPiResources` 只投影元数据、`buildResourceEnvelope` 外发信封）；输入区「+」/ 选择器 / 粘贴 / 拖入统一进 `acceptFiles` 分流为图片（原 `ImageAttachment` 校验与主进程 `pi-image-input.js` 同源常量保留）与纯文本文件（`fileResources` 内存态 chips）；`onSend(text, resources?)` 携带 `ResourceRef[]` |
| `electron/services/pi-agent-host.js` | Engine Adapter | 瘦化为引擎适配；写闸门覆写保留为「Policy 接入点」过渡；patch 清单集中并有自检（**Phase 1 已接入**：主进程 `executeMainTool` / `pendingPatches` 冻结提案 / `commitPiPatch`，委托仍走渲染层；**Phase 2 后半已接入**：`executeMainTool` 调 `decideCapabilityPolicy` 分流 deny / ask / auto，`pushPatchRequest` 用 `decideProposalPolicy` 聚合，`policy` 随 `pi:patch:request` 下发，`auto` 仍由渲染层经 `pi:patch:commit` 提交；**审批记忆已接入**：`readGrantedKeys()` 从 `ai_policy_grants` 取授权参与策略判定，`ask` 提案下发并冻结 `approvalKeys`，`commitPiPatch` 成功时按交集写入授权并返回 `rememberedKeys`，导出 `listPiPolicyGrants / revokePiPolicyGrant` 供设置页撤销；**提案持久化已接入**：`pushPatchRequest` 在 `appendRunEvent(... 'proposal_created')` 后将提案落 `ai_patch_proposals`，`commitPiPatch` 未命中 `pendingPatches` 时 `restorePendingPatch` 跨重启恢复（固定 `policyAction: 'ask'`），放弃 / `workspace_unavailable` / send 失败 / 提交失败 / 提交成功分别在 `resolveStoredProposal` 同步 `discarded / failed / approved`；**撤销检查点已接入**：`commitPatch` 经 `pi-workspace-port.js` 的 `documentStorage().deleteTopoDocument` 为 `workspaceApi.ts` 提供新建文档回滚端口，`commitAgentPatch` 在文档批次 / 图阶段失败时整批回滚（§11.11）；**Phase 3 前半已接入**：`startPiRun` 在 `recordRunStart` 之后、`executeRun` 之前用 `normalizeContextManifest` 收敛 `data.contextManifest`（8 层白名单 / 长度 / 非负 token 校验，不合法丢弃不写库）并 `appendRunEvent(run, 'context_manifest', { manifest }, 0)` 落宿主事件，renderer 客户端事件白名单不含 `context_manifest`；**Phase 3 后半① 已接入**：`startPiRun` 在建 run 前用 `normalizeResourceRefs` 校验并回写 `data.resources`（失败 `invalid_config`），`createRun` 挂 `run.resources` 只含定位字段）；**Phase 4 ① 已接入**：`emitError` 先 `classifyFailure(code)` 再发 `error` 事件并 `finishRunRecord(..., { failureClass })`，`finishRunRecord` 透传 `failureClass` 给 `recordRunFinish`（宿主只产枚举，不新增表） |
| `electron/services/pi-context-assets.js` | 运行时受控指令 / 技能资产服务 | **Phase 3 后半② 新增**：纯函数 + node fs（不 import electron / React，可被门禁打包真跑）；`loadInstructions`（官方 `loadProjectContextFiles` 后只保留 `workDir / agentDir` 直属文件，工作区优先，8000 字符截断，FNV-1a 版本哈希）、`loadSkillRegistry`（官方 `loadSkills({ skillPaths: [workspaceSkillsDir, userSkillsDir], includeDefaults: false })`，`trigger / triggers` 与 `allowed-tools` 扩展字段解析，40 条诊断上限）、`readSkillAsset`（官方 `stripFrontmatter` 去 frontmatter，正文 / 资源各 9000 字符截断，拒绝非法名 / 绝对路径 / `..` / symlink 逃逸 / 二进制 / >256KB）、`writeUserInstructions`（`<agentDir>/AGENTS.md` 临时文件 + rename 原子写）；复用官方 `parseFrontmatter / stripFrontmatter` 而非自写 YAML 解析 |
| `electron/services/pi-resource-input.js` | 运行时资源校验 | **Phase 3 后半① 新增**：纯函数无 import（可被门禁 esbuild 打包真跑），`normalizeResourceRefs(raw) → { ok: true, resources } \| { ok: false, message }`；`MAX_RESOURCES = 16` 与渲染层 `resourceRefs.ts` 双向同源比对；白名单拷贝只留 `id / kind / refId / label / mime? / bytes? / storage / injection?`，`dataUrl / text / 未知字段` 一律不进产物 |
| `electron/services/ai-run-store.js`、`electron/db/schema.js` | Session 服务事件存储 + SQLite schema | 保留并扩展：schema v2 增 `ai_runs / ai_run_events / ai_approvals`、`ai_policy_grants`（审批记忆）与 `ai_patch_proposals`（提案持久化），均随 v2 自愈与 v1→v2 迁移自动建表；`ai-run-store` 增 `listPolicyGrants / grantPolicyKeys / revokePolicyGrant` 与 `savePatchProposal / getPatchProposal / getPendingPatchProposal / listPatchProposals / resolvePatchProposal`，`sessionView` 增 `pendingProposal` 与 `contextManifest`（`collectContextManifest` 取最新一轮 `context_manifest`，未知事件类型不进过程时间线）投影，库不可用时优雅降级；**Phase 4 ① 已接入**：`recordRunFinish` 在 `run_failed / run_aborted` payload 追加 `failureClass`（`settled` 不记），`markInterruptedRuns` 记 `failureClass: classifyFailure('interrupted')`（= `cancelled`），`sessionView` 派生 `runs[].failureClass` 与最小 checkpoint `recovery`（仅最后一个 run 为 `failed / aborted` 时返回；不新增表、不改 `SCHEMA_VERSION`） |
| `electron/services/pi-session-store.js` | pi transcript 读写 + 迁移源 | 保留 JSONL 读写与 fork；移除正文 `upsert` 回写与补写逻辑（Phase 0 验收后）；索引数据迁 SQLite |
| `scripts/verify-ai-agent-contracts.mts` 等 | 分阶段替换 | 先随契约改动同步字面量；Phase 4 按模块迁往行为测试（**Phase 4 ① 已部分落地**：新增 `scripts/verify-ai-runtime-phase4.mjs` 行为门禁覆盖失败分类矩阵 / Task 服务状态机 / 并发槽 / 取消树 / 归档 / RunStore 恢复投影 / 中断恢复 / 渲染层，既有字面量断言未动、分批迁移仍待后续） |

---

## 8. 约束与门禁影响（改代码前必读）

1. **架构分层**：遵循 `domain → shared → stores → core → application → features → plugins`；`verify:arch:boundaries` 严格违规 0、循环依赖 0，`arch-boundaries-baseline.json` 存量只缩不增。运行时模块优先放 `electron/services/` 或 `src/application/`，不反向 import `features`；renderer 侧只经 `public.ts` 跨 feature 引用。
2. **IPC 契约**：新增/修改通道必须改 `src/shared/ipc/contract.ts` 与 `src/shared/ipc/*-types.ts` 并 `npm run gen:ipc`；渲染入口走 `src/core/ipc.ts`；主进程壳层文件需 `// @ts-check`，服务层走 `tsconfig.electron.services.json`。
3. **存储真源**：SQLite `<workDir>/topomind.db`（WAL）是工作区唯一真源；新增 `ai_runs / ai_run_events / ai_approvals` 表走既有 `electron/db/` 迁移通道，不新增散落 JSON 文件；附件字节按策略入 COS；`kbs/` 迁移只允许离线脚本。
4. **安全与隐私**：写操作唯一落点 `commitAgentPatch`；默认档 `ask`，`full_auto` 须设置页二次确认后才写入，`plan` 不产生可提交 Patch；破坏性工具 never（`PolicyEngine` 任何档位 / 授权不可覆盖）；审批记忆只允许 `isGrantableApprovalKey` 放行的非 never 写能力 `tool:<id>` 键，记住授权只与本次提案 `pending.approvalKeys` 求交集，撤销即删行；Patch 提案载荷只入 SQLite `ai_patch_proposals`、不进日志，跨重启恢复后固定回到 `ask` 人工确认（绝不继承原 `auto`）；撤销检查点（§11.11）只存在于单次提交批次生命周期内，文档批次整批成功前不广播新内容、失败后逆序回滚并改写先序成功项 outcome，回滚日志 / 警告 / `errors` 只含 `documentId` 与错误文本、不含正文，新建文档回滚走软删入回收站（可恢复），回滚不写业务 undo 栈、不新增写路径与 IPC 通道；`ContextManifest` 只记各层 `id / source / tokens / included / droppedReason`，绝不保存提示词 / 记忆 / 文档正文 / 附件内容且只随宿主事件 `context_manifest` 落库（不进 renderer 可上报事件白名单，主进程 `normalizeContextManifest` 白名单收敛）；Instructions / Skills 只扫描受控目录（`<workDir>/AGENTS.md` 等直属指令文件 + `<agentDir>/AGENTS.md`，技能 `<workDir>/.topomind/ai/skills` + `<agentDir>/skills`），不继承祖先目录指令、不扫 `~/.agents` / `.pi`，`skill.read` 只允许技能目录内相对路径并做 realpath 防 symlink 逃逸 / 二进制 / 256KB 上限校验，v1 不执行任何脚本、不改权限、不回传正文进事件或 manifest；正文/工具返回/密钥不进日志（C10 / C15）；trace 默认脱敏、可关闭；失败分类单一真源 `model/failureClass.ts` 经生成物导出，主进程只在 `emitError / recordRunFinish / markInterruptedRuns` 写枚举值、不写正文；`sessionView.recovery` 只投影元数据（`runId / status / failureClass / completedSteps / pendingApprovals / pendingProposalRequestId / resumable / message`），不新增表、不改 `SCHEMA_VERSION`；Task 服务生命周期事件（`task_queued / task_started / task_succeeded / task_failed / task_cancelled`）只存在于渲染层，**不得**加入 `ai-run-store.js` 的 `CLIENT_EVENT_TYPES`；子任务仍只读子集、无 delegate、错误码与文案不泄漏提示词 / 正文。
5. **现有门禁联动**：
   - `verify:contracts`（229 checks 中大量 `source.includes(...)`）：任何移动/改名字符串都要同步，否则红；工具元数据只允许在 `tools/capabilityRegistry.ts` 声明，`toolSchemas.ts` / `toolCatalog.ts` 是派生视图，改 schema 或目录项不要再去这两处抄字面量；
   - **新增内置工具**：只改 `tools/capabilityRegistry.ts` 的声明 + `tools/toolHandlers.ts`（或 `toolTypes` 侧）的 handler，然后 `npm run gen:agent-runtime` 重生成主进程产物；`verify:ai:runtime:phase2` 会校验目录 / schema / 写集合 / 子 Agent 子集 / deferred 分组同源，`verify:contracts` 的「四处同源」组仍逐项检查目录、schema、注册表、handler 计数（v0.13 起 24 项能力 / 21 wired / 8 子 Agent 只读工具）；
   - **写入权限策略**：判定真源 `src/features/ai-agent/tools/policyEngine.ts`（经生成物供主进程消费，禁止在主进程 / 渲染层复制第二份判定）；新增写能力只需在注册表声明 `kind / risk / reversible / defaultPermission`，策略自动生效；改 `plan / ask / accept_edits / full_auto` 行为或 `executeMainTool` / `pushPatchRequest` 写闸门必须同步 `verify:ai:runtime:phase2` 的行为矩阵与静态契约；
   - **审批记忆**：表 `ai_policy_grants` 归入 `electron/db/schema.js` 的 `AI_RUNTIME_STATEMENTS`（schema v2，勿改 `SCHEMA_VERSION`，否则与 `verify:ai:runtime:phase0` 的 v3 拒开用例冲突）；可授予键判定真源是 `policyEngine.ts` 的 `isGrantableApprovalKey`（生成物导出），主进程提交记住授权必须同时校验 `pending.approvalKeys` 交集与该函数；授权列表 / 撤销通道（`pi:policy:grants:list` / `pi:policy:grants:revoke`）改契约须 `npm run gen:ipc`；改 `grantedKeys / approvalKeys / rememberKeys / rememberedKeys` 或设置页撤销 UI 必须同步 `verify:ai:runtime:phase2`（19 checks）与 `verify:ai:settings:window:gui`（32 checks）；
   - **Patch 提案持久化**：表 `ai_patch_proposals` 归入 `electron/db/schema.js` 的 `AI_RUNTIME_STATEMENTS`（schema v2 增量，勿改 `SCHEMA_VERSION`）；提案载荷只能用 `ai-run-store.js` 的 `proposalJson`（2,000,000 字符整体上限），禁止改走会截断的 `clipValue / safeJson`；`restorePendingPatch` 必须固定 `policyAction: 'ask'` 且不得读取 `stored.policyAction`；改 `markInterruptedRuns` 保留 / 过期语义、`pendingProposal` 投影、`hydrate` 恢复逻辑或提交终态同步必须同步 `verify:ai:runtime:phase2`（19 checks）与 `verify:ai:runtime:phase0`（13 checks）；
   - **撤销检查点 / 整批快照回滚**：检查点条目与 `rollbackDocumentWrites / discardDocumentWrites` 真源是 `src/application/workspace/workspaceApi.ts`（经 `gen:agent-runtime` 进生成物，`verify:ai:runtime:phase1` 逐字比对生成物，改后必跑 `npm run gen:agent-runtime`）；存储端口 `WorkspaceDocumentStorageLike.deleteTopoDocument?` 是可选能力，主进程 `pi-workspace-port.js` 与渲染层 `useWorkspaceApi.ts` 的 `bindDocumentPort` 必须同步绑定（`verify:ai:runtime:phase1` 静态断言端口字符串）；文档批次 `onWritten` 广播必须延后到整批成功 / 仅回滚时发旧内容，禁止先广播后回滚；`commitAgentPatch` 保持 `flush` 落盘失败只记 warning 不 abort、不提前 `discardDocumentWrites()`；改检查点结构、失败改写文案（`document_write_failed` / 「已整体回滚」/「已回滚已写入的 N 篇文档」）或新增解构字段必须同步 `verify:contracts`（229 checks 中 4 个真跑用例）与 `verify:ai:runtime:phase2`（19 checks 第 19 条）；
   - **Context Assembler / ContextManifest**：装配真源 `src/features/ai-agent/model/contextAssembler.ts`（纯函数，8 层顺序与预算常量 `DEFAULT_CONTEXT_MANIFEST_BUDGET / MIN_CONTEXT_MANIFEST_BUDGET / MAX_CONTEXT_MANIFEST_BUDGET / AGENT_PROMPT_BUDGET / IMAGE_RESOURCE_TOKENS`）；发问 / 上下文检视两个组装点（`AgentPanel.parts/useAgentPanelActions.ts`）必须经 `assembleContext` 产出 `systemPrompt` 与 manifest，禁止在面板或主进程手拼 `withToolSearchHint / withMemorySection`；`systemPrompt` 拼接顺序固定 `agentPrompt → workspace_instructions → skills_index → session_summary → tool hint → memory`（记忆最后追加），关闭开关必须与旧链逐字节一致；`retrieval` 层只复用 `contextBuilder.buildContextEnvelope`，不得另写第二套预算；manifest 严禁写入正文 / schema 原文（C10）；主进程 `pi-agent-host.js` 的 `normalizeContextManifest` 层白名单须与 `src/shared/ipc/pi-types.ts` 的 `AiContextLayerId` 同步，`context_manifest` 不得加入 `ai-run-store.js` 的 `CLIENT_EVENT_TYPES`（宿主事件防伪造）；新增 / 修改 `src/features/ai-agent/model/contextAssembler.ts` 或主进程 `context_manifest` 写入、`sessionView.contextManifest` 投影、`hydrate` 恢复、`AgentContextMeter` / 漂移条读取 data 属性必须同步 `verify:ai:runtime:phase3`（14 checks）与 `verify:contracts`（229 checks 中相关 2 处）；新增 `src` 文件已 `npm run gen:coverage`；
   - **统一资源模型（Phase 3 后半①，§11.13）**：模型与常量真源 `src/features/ai-agent/model/resourceRefs.ts`（纯函数，不读 store / React / 磁盘）；`MAX_RESOURCES=16 / MAX_FILE_RESOURCES=4 / MAX_TEXT_FILE_BYTES=256KB / MAX_INLINE_FILE_CHARS=12000 / MAX_INLINE_TOTAL_CHARS=20000 / MAX_STEER_INLINE_CHARS=4000` 与主进程 `electron/services/pi-resource-input.js` 的 `MAX_RESOURCES` 必须双向同源（改任一边须同步另一边与 `verify:ai:runtime:phase3` 第 7 条）；`toPiResources` 与主进程 `normalizeResourceRefs` 只允许投影 / 保留定位字段（`id / kind / refId / label / mime? / bytes? / storage / injection?`），**禁止把 `dataUrl` / `text` 正文带进 `PiStartPayload.resources`、run 对象、事件表或 manifest**（C10，正文只走本轮流式外发信封 / `PiImageAttachment` 通道）；`PiResourceRef / PiResourceKind / PiResourceStorage / PiResourceInjection` 与 `PiStartPayload.resources` 真源在 `src/shared/ipc/pi-types.ts`（`core/pi-backend.ts` 重导出），改类型须跑 `gen:ipc` 并同步 `verify:contracts`；主进程 `startPiRun` 必须先 `normalizeResourceRefs(data.resources)` 再 `createRun`，且保持 `const run = createRun(taskId, data, 'main')` 字面量（`verify:ai:runtime:phase1` 逐字断言）；输入区分流（`acceptFiles` → 图片 / 纯文本 / 拒收）与「+ / 粘贴 / 拖入」共用同一入口，`data-tm-ai-attachment-add` 与 `onPaste` 字面量被 `verify:contracts` 锁定；pinned 引用须在发问瞬间冻结映射为 `ref_only` 且 `clearPinned()` 位于冻结之后；`turn_resources` 只记账（`resources:${n} / pinned:${n}` 进 source，manifest 只留 source / tokens / included）不改外发文本口径、不把正文写进 manifest；改以上任一处须同步 `verify:ai:runtime:phase3`（14 checks）与 `verify:contracts`（229 checks）；新增 `src` 文件已 `npm run gen:coverage`；
   - **Instructions / Skills（Phase 3 后半②，§11.14）**：受控资产读取真源 `electron/services/pi-context-assets.js`（纯函数 + node fs，不 import electron / React）；发现 / frontmatter / 去 frontmatter 必须复用 pi 官方 `loadProjectContextFiles / loadSkills / parseFrontmatter / stripFrontmatter`，不得自写 YAML 或技能扫描器；官方自动发现保持关闭 —— `pi-agent-host.js` 的 `noSkills: true` / `noContextFiles: true` 字面量被 `verify:ai:runtime:phase3` 锁定，技能只走 `additionalSkillPaths: [assetDirs.workspaceSkillsDir, assetDirs.userSkillsDir]`，指令只保留 `workDir / agentDir` 直属文件（`loadInstructions` 内过滤祖先目录）；目录边界只有 `<workDir>/.topomind/ai/skills` 与 `<agentDir>/skills`（`skillPaths` 顺序即覆盖优先级，工作区在前）；`skill.read` 能力声明在 `tools/capabilityRegistry.ts`（`kind:'read' / defaultPermission:'allow'`）、handler 在 `tools/toolHandlers.ts`（`runtime.skills` 端口）、主进程端口 `pi-workspace-port.js` 的 `readSkill` + `pi-agent-host.js` 的 `readSkillForRun`/`readSkillAsset`（路径 realpath 防逃逸 / 二进制 / 256KB / 9000 字符截断，v1 不执行脚本）；新增 / 调整能力后必须 `npm run gen:agent-runtime` 并同步 `verify:ai:runtime:phase2`（24 能力 / 21 wired / 注册表 20→21 / 子 Agent 7→8）与 `verify:contracts`（229 checks，§6.1 24 个 id）；工具集迁移常量真源 `electron/services/ai-agent-store.js` 的 `TOOL_SET_VERSION = 2` 与 `TOOL_SET_ADDITIONS[2] = ['skill.read']`，改版本须同步 `verify:contracts` 的三组迁移用例（老配置补 v1+v2、v1→v2 只补 skill.read、v2 幂等不重开用户关闭的工具）；IPC 通道 `pi:context:assets` / `pi:context:user-instructions:set` 与类型 `PiContextAssetsResult / PiContextInstructionsSnapshot / PiContextSkillItem / PiContextSessionSummary / PiContextUserInstructionsResult` 归 `src/shared/ipc/`，改契约必跑 `npm run gen:ipc`（`pi:*` 29 个）；`contextAssembler.ts` 的 `workspaceInstructionsSource / skillsSource / sessionSummarySource / sessionSummaryInPrompt` 缺省必须保持旧 source 字面量（`workspace:instructions / skills:index / session:summary`）与旧 systemPrompt 逐字节兼容，`sessionSummaryInPrompt === false` 时 `session_summary` 只记账不拼入 systemPrompt；渲染层投影 `model/contextAssets.ts` 必须过滤 `disableModelInvocation` 且保持 `sessionSummaryInPrompt: false`，`useAgentPanelActions.ts` 的发问与上下文检视两处组装点都必须 `getPiContextAssets(sessionId)` → `assembleAssetFields(contextAssets)` → `...assetFields`（不得只接一处）；设置页用户级指令编辑区属性 `data-tm-ai-user-instructions / -input / -save / -reset / -count` 被 `verify:ai:runtime:phase3` 与 `verify:ai:settings:window:gui` 锁定，按钮文案刻意避开「保存」前缀以免与本页模型保存按钮按文案匹配冲突；改以上任一处须同步 `verify:ai:runtime:phase3`（14 checks）与 `verify:ai:settings:window:gui`（32 checks）；新增 `src` 文件已 `npm run gen:coverage`；
   - **Task 服务 / 失败分类 / 最小 checkpoint 恢复（Phase 4 ①，§11.15）**：失败分类真源 `src/features/ai-agent/model/failureClass.ts`（7 类枚举 / 中文标签 / 重试策略 / `CODE_FAILURE_CLASS` 映射，未知回落 `provider_error`，`delegate_<inner>` 剥前缀递归），经 `gen:agent-runtime` 导出给主进程，禁止在主进程或面板复制第二份分类表；改枚举须同步 `src/shared/ipc/pi-types.ts` 的 `AiFailureClass` 与 `scripts/verify-ai-runtime-phase4.mjs`；Task 服务真源 `src/features/ai-agent/model/agentTaskService.ts`（`createTaskService`：并发槽 + 带 `taskId` 的等待队列 / 预算 / 取消树 BFS + `onCancel` / 终态不可覆盖 / 归档修剪 20 条 / 生命周期事件），`agentDelegation.ts` 只能经 `delegationTasks` 单例消费，保留 `MAX_PARALLEL_DELEGATIONS = 3`、`MAX_DELEGATIONS_PER_TASK = 4`、`SUB_TIMEOUT_MS`、只读子集与无 delegate 子 runtime 等锁定字面量；Task 服务生命周期事件只存在于渲染层，**不得**加入 `CLIENT_EVENT_TYPES`（宿主事件防伪造）；主进程 `recordRunFinish` 只在 `run_failed / run_aborted` 的 payload 附 `failureClass`（`settled` 不记），`markInterruptedRuns` 记 `classifyFailure('interrupted')`（`cancelled`），不新增表、不改 `SCHEMA_VERSION`；`sessionView.recovery` 仅当最后一个 run 为 `failed / aborted` 时返回，`resumable = retryPolicy !== 'non_retryable' || pendingApprovals > 0 || 有待审提案`，只含元数据（C10）；渲染层 `agentSessionStore.recovery / error.failureClass / clearRecovery`、`piEventAdapter` 透传 `event.failureClass`、`AgentPanel` 的 `data-tm-ai-error* / data-tm-ai-recovery*` 属性与 `failureClassLabel` 文案被 `verify:ai:runtime:phase4` 锁定；改以上任一处必须同步 `verify:ai:runtime:phase4`（12 checks）、`verify:ai:runtime:phase1`（生成物逐字）、`verify:ai:runtime:phase2`（`CLIENT_EVENT_TYPES`）与 `verify:contracts`（229 checks）；新增 `src` 文件已 `npm run gen:coverage`（`gen-event-coverage.mts` 的 `EXCLUDED` 已排除 `electron/agent-runtime.generated.js`，避免生成物字面量被重复计为第二产生点）
   - GUI 冒烟：`verify:ai:composer:gui`、`verify:ai:models:gui`、`verify:ai:gui`、`verify:ai:tools:gui`、`verify:ai:sessions:gui`、`verify:ai:session:tree:gui`、`verify:ai:settings:window:gui`，按阶段适配 data 属性与交互路径；其中 `verify:ai:gui` / `verify:ai:tools:gui` 的目录与白名单计数从 `capabilityRegistry.ts` 动态统计，新增工具无需改数字；
   - 新增 `src` 文件后必须 `npm run gen:coverage` 刷新 `docs/design/event-coverage.md`；
   - 被拆分的大文件门禁读取要保证走 `readGalaxyText`；Windows CRLF 下门禁不要用含 `\n` 的精确匹配串；
   - 每次改动门禁流程：`typecheck → 改动文件 eslint → 单项 verify → build → 针对性 GUI`，CDP 端口 9236–9272（禁 9222），两个 `*:gui` 不在同一条命令里串跑。

---

## 9. 开放决策（需拍板）

| # | 决策点 | 选项 | 推荐 | 影响 |
| --- | --- | --- | --- | --- |
| D1 | 运行事件真源落点 | A. SQLite `ai_run_events`；B. pi JSONL custom entries | **A**：pi JSONL 归 pi 所有，升级/迁移格式不可控；SQLite 已是工作区唯一真源且便于查询审计 | 决定 Session 服务实现与迁移脚本 |
| D2 | 工具执行宿主 | A. 主进程直接调用现有服务；B. utilityProcess worker | **A** 起步；重型生成类工具后续可按需改 worker | 影响 Phase 1 工作量与 IPC 设计 |
| D3 | 过渡期是否双跑 | A. 保留旧 upsert 一版并开关回退；B. 直接切换 | **A**：Phase 0 风险主要在迁移，双跑一版最稳 | 影响 Phase 0 排期 |
| D4 | 默认权限档 | A. 保持 `ask` 等价现状；B. 默认 `accept_edits` | **A**：安全契约不弱化；`accept_edits` 由用户主动开启 | 影响 §5.3 默认值与 UI（v0.8 已按 A 落地：默认 `ask`，`full_auto` 设置页二次确认；审批记忆已落 SQLite `ai_policy_grants` 并可在设置页逐条撤销） |
| D5 | 撤销语义 | A. 可逆 op 存逆向操作 + 提交前快照；B. 只做整批快照回滚 | **B 先落地**，再逐步补逆向 op | 影响 Patch 事务设计与存储开销（**v0.10 已按 B 落地**：文档批次检查点 + 图阶段失败回滚 + 广播延后，见 §11.11；提交后手动多步撤销待逆向 op） |
| D6 | Skills 是否允许脚本/工具触发 | A. v1 仅指令与资源；B. 允许携带可执行脚本 | **A**：与当前安全边界一致，脚本执行留待沙箱设计 | 影响 Phase 3 技能格式与权限 |
| D7 | 技能/指令来源 | A. 自建注册表 + 选择性启用 pi 能力；B. 直接开 pi 原生 ResourceLoader | **A**：作用域（用户/工作区/知识库）与显隐清单需与产品对齐 | 影响 Phase 3 实现与 `noSkills` 开关（**v0.13 已按 A 落地**：`noSkills: true` / `noContextFiles: true` 保持关闭，但发现 / frontmatter / 去 frontmatter 全部复用 pi 官方 `loadProjectContextFiles / loadSkills / parseFrontmatter / stripFrontmatter`，仅扫描受控目录，见 §11.14） |
| D8 | 引擎升级策略 | A. 继续锁 pi 1.7.x，把覆写集中为兼容清单 + 自检；B. 安排升级评估 | **A 短期**：先稳定适配层，Phase 4 用行为套件支撑升级评估（**v0.14 部分落地**：`verify:ai:runtime:phase4` 已提供失败分类矩阵 / Task 服务状态机 / RunStore 恢复投影行为门禁；faux / 录制夹具多 provider 行为套件仍待后续） | 影响包体与升级成本 |

---

## 10. 与现有文档的关系

- `docs/design/pi-coding-agent-integration.md`：仍是**引擎接入现状真源**（进程边界、语义映射、PoC、现场回归 §9.7 / §9.8、未决项里真实 Key 多 provider 回归）。本文不修改其结论；本文 §5.7 Phase 4 ① 已落地（v0.14），适配层与门禁口径待 Phase 4 其余项（Trace / 行为套件）收口时回头同步。
- `docs/design/native-ai-agent-design.md`：**历史文档，已停止维护**。其中的 Patch 协议、工具权限矩阵、人工写闸门决策仍被本文继承（§3 安全底线、§5.3）；其余自研链路描述不再适用。
- `docs/design/context-window-overflow-postmortem.md`：记录过工具声明常驻 + 预算夹取的根因，是 §5.4 分层预算与工具渐进披露的直接依据。
- `docs/design/agent-runtime-v2.md`（本文）：长期运行时架构与演进路线；实施时在文末追加各 Phase 实现记录与验收数据（沿用本仓库设计文档「设计 + 实现记录」体例）。

---

## 11. 实现记录与验收数据

### 11.1 Phase 0（2026-12-20，已完成）

**落地清单**

- **SQLite schema v2**（`electron/db/schema.js`、`connection.js`）：新增 `ai_runs / ai_run_events(UNIQUE(run_id, seq)) / ai_approvals` 与 4 条索引；空库直建 v2、v1→v2 幂等迁移；迁移前 `VACUUM INTO backups/<stamp>-v1-topomind.db` 留快照；`inspectDatabase` 对可迁移旧库返回 `valid:true, needsMigration:true`；高于 v2 的库拒开；打开或迁移失败时主动关闭连接句柄，避免 Windows 文件被锁死。
- **主进程 Session 服务**（`electron/services/ai-run-store.js` + `pi-agent-host.js` 接入）：`recordRunStart / appendEvents / appendClientEvents / recordRunFinish / markInterruptedRuns / listEvents / listRuns / listApprovals / sessionView / deleteSession`。客户端上报只接受白名单事件（`tool_call / tool_result / proposal_created / approval_resolved / plan_update / delegation / references / notice`）；单次追加 ≤48 条、会话 ≤6000 条、字符串 ≤8000 字符、载荷 ≤48000 字符，超长载荷截断为 `{truncated, preview}`。`proposal_created` 即时创建 `ai_approvals` pending 行并回填 `approvalId`；`approval_resolved` 三级解析（本 run 的 `approvalId` → 本 run 的 `requestId` → 本 run 最新 pending），跨 run 的 `approvalId` 一律拒绝。`sessionView(sessionId, messages, { liveRunIds })` 把 JSONL 消息与事件表合成 `AiSessionView`：`thinking/text` 同轮相邻分片合并，`tool_call/tool_result` 配对；失败/中断无助手消息的 run 归档到 `assistant-archived-<runId>`；live run 挂 `assistant-live-<runId>` 并由 `activeRun` 给出 `round` 与 `startedAt`；引用取最近事件按 `ref` 排序最多 20 条；启动时 `markInterruptedRuns()` 将遗留 running 置为 `failed(interrupted)`。
- **IPC 契约**：`pi:run:events:append`、`pi:session:view:get` 登记进 `src/shared/ipc/contract.ts` 与 `pi-types.ts`（`AiSessionView / AiSessionActiveRun / AiTimelineNoteEntry / AiRunEventInput` 等），`gen:ipc` 生成产物已更新；`sessionId` 随 `pi:agent:event / pi:tool:request / pi:patch:request` 下发。
- **渲染层投影**：`agentSessionStore` 新增 `pendingPatchMeta / approvals / pendingApprovals / note 时间线条目` 与 `hydrate(messages, view?)`（换入投影时间线、引用、审批；为 live run 补流式占位气泡、为归档 run 补复盘气泡并设为 streaming）；`agentSessionListStore` 删除 `useAgentSessionStore.subscribe + buildSnapshot + scheduleSave + SAVE_MAX_WAIT_MS` 正文回写链路，载入/切换/删除都经 `sessionBackend.get + sessionBackend.view → hydrate`，切换与新建**不再 abort 在途任务**（仅删除当前会话时 `abortCurrentRun()`），并以 `switchSeq / generation / compatChain` 防迟到覆盖与并发索引覆盖；`piEventAdapter` 按 `sessionId` 路由并忽略其他 run 的迟到事件，`error/settled` 后刷新摘要；`piToolEndpoint` 上报工具入参/结果、提案、计划、委托、引用、通知，写 `pendingPatchMeta`；`patchActions` 上报 `approval_resolved`；`AgentTimelineView` 渲染 `note`（`data-tm-ai-timeline-note`，按 `approval / plan / delegation / notice` 分图标）。
- **活跃会话查询口**：`model/agentSessionContext.ts` 叶模块由 `agentSessionListStore` 注册 reader，供 `piToolEndpoint / patchActions` 读取，打破 `listStore → agentDelegation → piToolEndpoint → listStore` 循环依赖（架构门禁循环依赖 0）。
- **过渡兼容（D3）**：保留 `sessionBackend.upsert` 两个窄用途 —— 空会话索引登记、无 Key 降级路径由 `persistUserTurn()` 把用户提问追加进 pi JSONL（无 Key / 无会话 / 启动失败 / 异常四条路径调用）；`pi-session-store.upsert` 的 `appendMissingUserMessages` 仍保留一版（**已于 §11.4 清理**：改为 `createSession / appendUserMessage` 两个正式命令 + `appendUserTurn`）。
- **门禁与测试**：更新 `scripts/verify-ai-agent-contracts.mts`（P4-S 改为投影驱动断言 + `hydrate` 动态真跑，共 224 checks）；新增 `scripts/verify-ai-runtime-phase0.mjs`（12 checks，注册 `verify:ai:runtime:phase0` 并进入 `verify-all`）；`scripts/audit-legacy-parity.mjs` 接受 schema v1/v2；新增 `src` 文件已刷新 `event-coverage.md`。

### 11.2 验收数据（2026-12-20，本机 Windows / Node 22.23.4）

| 门禁 / 冒烟 | 结果 |
| --- | --- |
| `typecheck` / `typecheck:electron` / `typecheck:electron:services` | 全部通过 |
| 改动文件 ESLint | 0 errors / 0 warnings |
| `verify:db:core` | 20/20 passed |
| `verify:db:contracts` | 15/15 passed |
| `verify:ipc:contracts` | 15 checks passed |
| `verify:contracts` | 224 checks passed |
| `verify:ai:sessions` | 13 checks passed |
| `verify:ai:runtime:phase0` | 12 checks passed（v1 迁移备份/幂等/自愈/拒开 v3、事件裁剪与白名单、投影时间线、审批三级解析与越权拒绝、live/归档键、分片合并、中断标记、删会话清三表、渲染层路由静态契约） |
| `verify:arch:boundaries` | 通过（严格违规 0 · 循环依赖 0） |
| `verify:logging` | 5405 checks / 639 src files 通过 |
| `verify:lint:baseline` | 0 errors / 0 warnings 通过 |
| `npm run build` | 通过 |
| `verify:ai:sessions:gui` | 43/43 passed（含杀进程重启后历史与提问轨道恢复、无 Key 降级落盘） |
| `verify:ai:composer:gui` | 30/30 passed |
| `verify:ai:models:gui` | 20/20 passed |

**既有失败（非 Phase 0 回归，未改动相关文件；前两项已于 §11.4 修复并全绿）**

- `verify:ai:gui` 33/37：4 项失败均为工具目录计数硬编码停留在旧值（脚本期望 20 项 / 17 已接入，实际目录已增长到 23 项 / 20 已接入，`{{var}}` 与最终提示词抽屉同口径）。
- `verify:ai:tools:gui` 114/128：失败项同为既有断言漂移（脚本仍查询已随时间线重构移除的 `data-tm-ai-tool-round`、期望 17 个工具 schema 而实际 21 个、倒排索引是否索引 `.cardspec` 的旧口径、引用预览图片 `naturalWidth=0`、5 轮上限查询沿用旧选择器）；所有功能场景（变更预览 / 人工确认提交 / 取消 / 陈旧拒绝 / 子委托 / RAG 引用 / 轮次上限收尾）均通过且 `pageErrors: []`。
- `verify-all` 跑过全部前置步骤后在 `verify:plugins` 因当前环境 `spawn EINVAL` 中止（环境问题，与本次改动无关）。

### 11.3 后续清理（已完成，见 §11.4）

- 删除 D3 过渡：`pi-session-store.upsert` / `appendMissingUserMessages`、`agentSessionListStore.persistUserTurn`（无 Key 降级路径改为正式会话写入命令 `appendUserTurn`）与 `compatChain` 读旧 `sessions-index` 的兼容分支；旧 `sessions.json` 归档继续保留。**已完成（§11.4）。**
- 下一步进入 Phase 1（运行下沉 `WorkspacePort`）。**已完成（§11.5）。**

### 11.4 D3 过渡清理与既有 GUI 断言修复（2026-12-20，已完成）

**落地清单**

- **会话写入只留两个正式命令**（`electron/services/pi-session-store.js`）：删除 `upsert` / `appendMissingUserMessages`，新增 `createSession({ id, title })`（只登记空会话元数据到 `sessions-index.json`，不创建 JSONL，重复登记保留 `createdAt`）与 `appendUserMessage({ sessionId, message })`（只写 user 消息进 JSONL 真源，按消息 id 即 `topomindId` 幂等去重，空正文只登记索引；索引标题仅在原为「新会话」时从首条 user 派生；连续追问同一句话、不同消息 id 不会被误去重）。
- **IPC 契约**：`pi:sessions:upsert` 拆为 `pi:sessions:create` 与 `pi:sessions:append-user`（`PiSessionCreatePayload / PiSessionUserMessageInput / PiSessionAppendUserPayload`），`gen:ipc` 重生成 `channels.generated.js`，`pi:*` 通道 23 → 24；`pi-backend.ts` 的 `piSessions` 与 `engineRouter.ts` 的 `sessionBackend` 同步为 `createSession / appendUserMessage`。
- **渲染层**：`agentSessionStore.addUserMessage` 返回新用户消息 id；`agentSessionListStore` 删除 `persistUserTurn / safeUpsert / fallbackSummary / deriveTitle / compatChain`，`compatChain` 更名 `sessionQueue`、`chainCompat` 更名 `enqueueSession`，新增 `appendUserTurn(message)`（按 `activeSessionId` 串行追加、成功后刷新摘要）；首次进入 / 新建 / 删空补位改走 `createSession`（失败退回本地摘要，不阻断对话）；`useAgentPanelActions` 四条 pi 未接管路径（无 Key / 无会话 / 启动失败 / 异常）改调 `appendUserTurn({ id: userMessageId, content: text, agentId?, reasoningMode? })`，保留「只追加一次」的幂等包装。
- **门禁与测试**：重写 `scripts/verify-ai-session-store.mjs`（13 checks，覆盖 `createSession` 不落盘 / 同 id 保留 `createdAt` 且不抹正文 / `appendUserMessage` 按 id 幂等与同句追问不被误去重 / 空正文只登记索引 / `agentId` & `reasoningMode` 回读 / 旧 `sessions.json` 归档）；`verify-ai-agent-contracts.mts` P4-S 改为 5 通道 + 负向断言（`pi:sessions:upsert`、`appendMissingUserMessages`、`persistUserTurn`、`sessionBackend.upsert`、`compatChain` 必须不存在）；`verify-ai-runtime-phase0.mjs` 静态契约改查 `appendUserTurn / createSession / appendUserMessage`。
- **既有 GUI 过期断言修复**：
  - `scripts/verify-ai-agent-gui.mjs`：工具目录计数从 `toolCatalog.ts` 真源动态派生（23 项 / 20 已接入 / 3 永不开放），同步 `toolCatalog.ts` 头注释与脚本注释。
  - `scripts/verify-ai-agent-tools-gui.mjs`：请求体工具 schema 期望 17 → 动态口径（`toolCatalog` wired 20 + 延迟暴露 `tool_search` = 21），断言含 `tool_search`；工具轮次选择器 `[data-tm-ai-tool-round]` → `[data-tm-ai-timeline-tool]`；倒排索引断言反转为四类容器均入索引（`.tdoc / .cardspec` 等，P2-2 后口径）；引用预览图片断言接入 `cosGateEnvStatus()`：有 COS 凭证或 `TOPOMIND_REQUIRE_COS_GATES=1` 时保持真实加载断言（`local-file://` + `naturalWidth > 0`），无凭证环境只断言图片引用已接入渲染并在明细里标注 `image-load-requires-cos` 显式 SKIP（根因：storage 层强制 `REQUIRED_STORAGE_DRIVER='cos'`，夹具无凭证时 `resolveFileUrl` 无法签发 `local-file://`，非回归）。

**验收数据（2026-12-20）**

| 门禁 / 冒烟 | 结果 |
| --- | --- |
| `typecheck` / `typecheck:electron` / `typecheck:electron:services` | 全部通过 |
| 改动文件 ESLint | 0 errors / 0 warnings |
| `verify:ipc:contracts` | 15 checks passed |
| `verify:contracts` | 224 checks passed |
| `verify:ai:sessions` | 13 checks passed |
| `verify:ai:runtime:phase0` | 12 checks passed |
| `verify:db:core` / `verify:db:contracts` | 20/20、15/15 passed |
| `verify:arch:boundaries` | 通过（严格违规 0 · 循环依赖 0） |
| `verify:logging` | 5405 checks / 639 src files 通过 |
| `verify:lint:baseline` | 0 errors / 0 warnings 通过 |
| `npm run build` | 通过 |
| `verify:ai:sessions:gui` | 43/43 passed（无 Key 降级落盘改走 `appendUserTurn` 后重启仍恢复） |
| `verify:ai:gui` | 37/37 passed（原 33/37） |
| `verify:ai:tools:gui` | 128/128 passed（原 114/128；图片真实加载子断言在无 COS 凭证环境显式 SKIP） |
| `verify:ai:composer:gui` | 30/30 passed |
| `verify:ai:models:gui` | 20/20 passed |

### 11.5 Phase 1 运行下沉（2026-12-20，已完成）

**落地清单**

- **单一真源生成物**（`scripts/gen-agent-runtime.mts` + `npm run gen:agent-runtime` → `electron/agent-runtime.generated.js`，入库）：主进程不能 `import ../src/`（`verify:critical-regressions.mts` 禁止），也不允许手写第二份工具 / Patch 语义。生成器用 esbuild 把 `src/features/ai-agent/tools/*`、`src/application/ai/patch/*`、`src/application/workspace/workspaceApi.ts` 与 `smartDocumentTypes.ensureStableBlockIds` 打成纯 ESM JS（头部含 `// @ts-nocheck`；`@/features/documents/public` 改道纯出口 `src/features/documents/pure.ts`，避免把 React 编辑器拖进 bundle）；`verify-ai-runtime-phase1.mjs` 逐字比对磁盘产物与 `buildGeneratedJs()`。生成物已加入 `eslint.config.js` ignores（esbuild 打包残留 7 条 error，真源仍在 `src/**`，lint 基线保持 0/0）。
- **主进程 WorkspacePort**（`electron/services/pi-workspace-port.js`，无 React / window / electronAPI 依赖）：`createPiWorkspacePort(deps)` 暴露 `{ createRuntime, proposePatch, commitPatch, executeTool, describeDocuments }`；`createRuntime({ workspaceContext })` 每次现读 SQLite 图 / 文档真源构造 `{ snapshot, getContext, read, describeDocuments, index?, delegate? }`；`proposePatch` 主进程 normalize → dryRun；`commitPatch` 调 `commitAgentPatch` 唯一写点落库图 + 文档（`issues` 保留 `AgentPatchError` 精确错误码：`snapshot_stale / document_revision_mismatch / proposal_missing / workspace_unavailable` 等）；`executeTool` 复用生成物 `executeToolCall`（写工具只产 op 不落库）；`buildAllowedToolIdSet` 兼容 dot 形式 `allowedToolIds` 与 `toolDefinitions[].function.name` 反推。图字段保真：`dbMetaToFlow / nodeToChild / flowToDbMeta` 保留节点未知扩展字段、边全字段与房间级 `zoom / pan / grid / groups`；文档摘要 `summarizeDocument` 与渲染层 `useAgentToolRuntime.ts` 逐字段对齐（含 htmlcard / imported 只读口径；本轮补字符串 `content` 提取，两侧同步修复）。
- **主进程工具执行接线**（`electron/services/pi-agent-host.js`）：`createRun` 增 `toolRuntimeMode / toolRuntimeCtx / allowedToolIds`；`attachToolRuntime(run, data)` 默认 `'main'`（`data.toolRuntime === 'renderer'` 回退渲染层；委托缺省渲染层；`workspacePort` 缺失自动退回旧通道），在 `runs.set` 前装配；`emitTool` 首行分流 `if (run.toolRuntimeCtx && !DELEGATE_TOOL_NAMES.has(name)) return executeMainTool(...)`，早于 30s 超时定时器（30s 超时仅作 renderer 回退路径保留）；`executeMainTool` 写 `tool_call / tool_result / references / plan_update` 事件并 emit 实时镜像（callId/toolId/args/result/durationMs），累计写闸门 `writeGateHit / pendingOps / contextChars`；`agent.delegate` 仍走渲染层（S3 委托例外）。
- **提案冻结与审批**：`pushPatchRequest` 改 async，主进程 `proposePatch` 后把 `patch / plan` 冻结进 `pendingPatches`（run dispose 后仍可审批）并写 `proposal_created` 事件，`pi:patch:request` 载荷带 `patch / plan`；新导出 `commitPiPatch(payload)` 处理 `request_not_found / discarded / workspace_unavailable / commit_failed`，成功写 `approval_resolved(approved)` + notice 并 `collectWrittenDocuments` 回传最新文档，失败写 `approval_resolved(failed)`；`deletePiRunSession` 同步清理 `pendingPatches`。
- **IPC 契约**：新增 `pi:patch:commit`（`src/shared/ipc/contract.ts` + `pi-types.ts` 的 `PiPatchCommitPayload / PiPatchCommitResult / PiPatchCommitDocument / PiPatchCommitIssue` + `src/core/pi-backend.ts` 的 `respondPiPatchCommit` + `electron/ipc/pi.js` handler + `electron/ipc/ai.js` 注入 `createPiWorkspacePort` 并传入 `initPiHost`）；`gen:ipc` 重生成 `channels.generated.js`。
- **渲染层过渡链路**：`model/toolRuntimeFlag.ts` 过渡开关（localStorage `topomind:ai-tool-runtime`，默认 `main`，`renderer` 回退）；`useAgentPanelActions` 随 run 下发 `toolRuntime + workspaceContext`，提交成功后 `await graph?.refreshCurrentRoom()`；`piToolEndpoint` 的 `runtimeProvided = Boolean(request?.patch && request?.plan)` 分支跳过重复 dryRun 与 `proposal_created` 上报，`pendingPatchMeta.mode = 'runtime'`；`piEventAdapter` 消费 `tool_call / tool_result / references / plan_update` 镜像；`patchActions` 的 `applyRuntimePendingPatch()` 经 `respondPiPatchCommit` 批准、`isDocumentDirty` 草稿闸门命中即 `approved:false` 清理主进程待审批、成功后 `publishDocumentExternalWrite` 广播新文档、`rejectPendingPatch` 放弃也通知主进程清理。
- **门禁与测试**：新增 `scripts/verify-ai-runtime-phase1.mjs`（15 checks，注册 `verify:ai:runtime:phase1` 并进入 `verify-all`），无头覆盖：生成物逐字一致；SQLite 种子夹具 snapshot / getContext 字段保真；6 个只读工具 + `kb.ask`（引用外发不泄漏 docId、索引异常 / 无索引均结构化 `kb_index_unavailable`）；越权拒绝 / 缺参 / 文档缺失 / `plan.update` / `delegate_unavailable`；写工具只产 op 不落库；`proposePatch` ready / blocked / digest / requiresConfirmation 且零写入；`commitPatch` 批准后图 + 文档落库与白名单字段 / 未知字段 / 房间级字段 / 边保留、`ai.patch_commit` 日志；`describeDocuments / readDocument` 刷新；`snapshot_stale` 与 `document_revision_mismatch` 零写入；空勾选 / 缺 patch / 缺房间防御；两个房间双 run 并行互不干扰；过渡开关与 `buildAllowedToolIdSet` 真跑；主进程宿主 / 渲染层过渡链路静态契约。
- **行为测试驱动的实现修复**：`runtime.index.query` 补 `await`（异步异常不再穿透成 `kb_ask_failed`，返回结构化 `index_unavailable`）；`commitPatch` catch 分支改用 `readErrorCode(error)` 保留 `AgentPatchError` 精确错误码；`summarizeDocument` 主进程与渲染层双侧补字符串 `content` 分支（smart-document 块正文即字符串，原实现读 AI 新写入块时文本为空）。

**验收数据（2026-12-20）**

| 门禁 / 冒烟 | 结果 |
| --- | --- |
| `typecheck` / `typecheck:electron` / `typecheck:electron:services` | 全部通过 |
| 改动文件 ESLint | 0 errors / 0 warnings |
| `verify:ipc:contracts` | 15 checks passed |
| `verify:contracts` | 224 checks passed |
| `verify:ai:sessions` | 13 checks passed |
| `verify:ai:runtime:phase0` | 12 checks passed |
| `verify:ai:runtime:phase1` | 15 checks passed（无头「读→提案→审批→提交」全链路、双 run 并行、陈旧拒绝、过渡开关真跑） |
| `verify:arch:boundaries` | 通过（严格违规 0 · 循环依赖 0） |
| `verify:critical` | 通过 |
| `verify:lint:baseline` | 0 errors / 0 warnings 通过 |
| `gen:coverage` | 125 events（wired=116 / reserved=9 / unconfirmed=0） |
| `npm run build` | 通过 |
| `npm run verify`（全量 48 步） | `ALL_VERIFY_PASSED`（含 `verify:plugins`、`verify:logging`、`verify:lint:baseline`） |
| `verify:ai:tools:gui` | 128/128 passed（默认主进程执行路径：提案主进程冻结、`pi:patch:commit` 落库、陈旧拒绝、取消、委托 / RAG 全绿） |
| `verify:ai:gui` | 37/37 passed |
| `verify:ai:composer:gui` | 30/30 passed |
| `verify:ai:models:gui` | 20/20 passed |
| `verify:ai:sessions:gui` | 43/43 passed |
| `verify:ai:settings:window:gui` | 22/22 passed |
| `verify:ai:session:tree:gui` | 38/38 passed |

### 11.6 Phase 1.5 收尾四项（2026-12-20，已完成）

Phase 1 落地后遗留的四个「过渡期尾巴」本轮一并收口：不新增 IPC 通道、不改外部数据契约。

**落地清单**

- **委托子 Agent 工具执行下沉主进程**：`src/features/ai-agent/model/agentDelegation.ts` 调 `runPiDelegate` 时随载荷下发 `toolRuntime: readAgentToolRuntimeMode()` 与 `workspaceContext`（`activeTabId / roomPath / selectedNodeIds / activeDocumentId / selection? / viewport?`，取自 `runtime.getContext()`）；`pi-agent-host.js` 的 `createRun` 对 `delegate` 按 `data.toolRuntime === 'main' ? 'main' : 'renderer'` 取模式，`runPiDelegate` 在 `executeRun` 前 `attachToolRuntime(run, data)` 装配主进程只读 runtime（`roomPath` 缺省时回落 `workspaceContext.roomPath`），`emitTool` 自动走 `executeMainTool`；白名单仍是渲染层下发的 `SUB_AGENT_TOOL_IDS`（`buildAllowedToolIdSet` 兼容 dot 形式 `allowedToolIds`）；`registerPiToolOverride / clearPiToolOverride` 保留为显式 `renderer` 回退（`topomind:ai-tool-runtime='renderer'` 或旧载荷缺字段）的安全网；`agent_delegate` 元工具仍由 `DELEGATE_TOOL_NAMES` 强制走渲染层，递归委托仍无代码路径。`PiDelegatePayload` 复用既有 `toolRuntime / workspaceContext` 字段（仅更新注释）。
- **中止语义对齐**：`appendRunEvent` 增加 `run.disposed` 守卫（中止 / 释放后的迟到事件一律不落库；`abortPiRun` 先推 settled + `finishRunRecord` 再 `disposeRun`，收尾前 flush 不受影响）；`executeMainTool` 在 `await workspacePort.executeTool(...)` 返回后、写入 `pendingOps / writeGateHit / contextChars / tool_result / references / plan_update` 之前检查 `run.disposed`，命中即返回 `{ isError: true, content: '任务已结束', ops: [] }`（与 `disposeRun` 对 pendingTools 的口径一致），既不再把迟到 ops 塞进写闸门，也不补写工具事件。
- **启动清理遗留 pending 审批**：`ai-run-store.js` 的 `markInterruptedRuns()` 除把 `ai_runs.status='running'` 置 `failed(interrupted)` 外，还对仍为 `pending` 的 `ai_approvals` 逐条写一条 `approval_resolved(decision:'discarded', reason:'interrupted')` 事件（既有三级解析顺带把行置 `discarded` 并写 `resolved_at`，时间线显示「已放弃」），返回值新增 `expiredApprovals`；没有 running 行时也会执行清理。待审批记录只活在主进程内存 `pendingPatches`，新进程不可能再提交，避免重启后 `sessionView.pendingApprovals` 永远挂着无法操作的旧审批。
- **`summarizeDocument` 收编单一真源**：文档摘要从 `useAgentToolRuntime.ts` 与 `pi-workspace-port.js` 的两份手写副本收编到 `src/features/ai-agent/tools/summarizeDocument.ts`（纯函数，`@/features/documents/public` 由生成器改道纯出口 `pure.ts`），经 `gen-agent-runtime.mts` 的 `REEXPORT` 导出进 `electron/agent-runtime.generated.js`；渲染层改为 `import { summarizeDocument } from '../tools/summarizeDocument'`，主进程端口从生成物 import 并删除本地副本与 `MAX_DOCUMENT_TEXT / MAX_BLOCKS / MAX_HTMLCARD_SOURCE` 常量；`verify-ai-agent-contracts.mts` 第 3019 组断言改读新模块真源并断言渲染层 import 共享模块；`gen:coverage` 重生成 `event-coverage.md`。

**门禁与测试**

- `verify-ai-runtime-phase1.mjs` 15 → 17 checks：新增「summarizeDocument 单一真源行为」（字符串 / 数组 / 旧字段正文、缺 id 补齐、htmlcard 截断与只读、imported 只读、空输入）与「Phase 1.5 静态契约」（委托下发 `toolRuntime / workspaceContext` 与 override 安全网保留、`runPiDelegate` 先 `attachToolRuntime`、`disposed` 守卫位置早于 `tool_result` 落库、`appendRunEvent` disposed 守卫、`markInterruptedRuns` 过期审批事件与 `expiredApprovals`）；首个 check 增加生成物符号 `summarizeDocument` 与端口不再持副本 / 常量的断言。
- `verify-ai-runtime-phase0.mjs` 12 → 13 checks：新增「启动清理遗留审批」（pending 审批 → `discarded` + `resolved_at`，补 `approval_resolved(discarded, interrupted)`，`pendingApprovals` 清空，重复启动幂等）。

**验收数据（2026-12-20）**

| 门禁 / 冒烟 | 结果 |
| --- | --- |
| `typecheck` / `typecheck:electron` / `typecheck:electron:services` | 全部通过 |
| 改动文件 ESLint | 0 errors / 0 warnings（`scripts/*` 被 eslint 忽略） |
| `verify:ipc:contracts` | 15 checks passed |
| `verify:contracts` | 224 checks passed |
| `verify:ai:sessions` | 13 checks passed |
| `verify:ai:runtime:phase0` | 13 checks passed |
| `verify:ai:runtime:phase1` | 17 checks passed |
| `verify:arch:boundaries` | 通过（严格违规 0 · 循环依赖 0） |
| `verify:lint:baseline` | 0 errors / 0 warnings 通过 |
| `gen:coverage` | 125 events（wired=116 / reserved=9 / unconfirmed=0） |
| `npm run build` | 通过 |
| `npm run verify`（全量 48 步） | `ALL_VERIFY_PASSED`（`verify:logging` 5426 checks / 642 src files） |
| `verify:ai:tools:gui` | 128/128 passed |
| `verify:ai:gui` | 37/37 passed |
| `verify:ai:composer:gui` | 30/30 passed |
| `verify:ai:models:gui` | 20/20 passed |
| `verify:ai:sessions:gui` | 43/43 passed |
| `verify:ai:settings:window:gui` | 22/22 passed |
| `verify:ai:session:tree:gui` | 38/38 passed |

> 环境备注：本轮 Windows 的动态端口保留区间为 `9150–9249`，默认 CDP 端口 9236–9245 会 `bind EACCES`（Electron 报 `Cannot start http server for devtools`，非代码回归）；改用 9251–9257（仍在本项目 9236–9272 约定区间内）经 `TOPOMIND_*_CDP_PORT` 覆盖后全部通过。

### 11.7 Phase 2 前半：CapabilityRegistry 单一真源（2026-12-20，已完成）

Phase 2 先套基础：把原先分散在 `toolCatalog.ts`（目录元信息）、`toolSchemas.ts`（模型可见 schema）、`toolHandlers.ts`（写工具 id 集合）、`toolRegistry.ts`（注册表拼装）里的工具元数据收成**一份声明**。**`PolicyEngine` / 审批记忆 / Patch 事务留待 Phase 2 后半**（见 §5.3 与 §6 路线表）。

**落地清单**

- **新增 `src/features/ai-agent/tools/capabilityRegistry.ts`**：`CAPABILITIES` 逐条声明 23 项能力（20 项可用 + 3 项 never），字段含 `id / description / parameters / kind / risk / reversible / execution / requires? / disclosure / defaultPermission / catalog{params,output,note?}`；schema 构造助手（`S / ID / NUMBER / IDS / OBJ / BLOCK_ITEM / BLOCKS / POSITION / CARD_SPEC / SKETCH_*`）与旧 `toolSchemas.ts` 的 schema 文本整体迁入；`title` 未单列（展示名继续走 i18n 目录 key，与现状一致）。
- **派生函数与集合**：`CAPABILITY_IDS / getCapability / toCatalogEntry`（`defaultPermission='never'` → `status:'never', permission:'never'`；`read` → `read-only`；其余 → `suggest`）；`selectAssignableIds / selectNeverIds / selectWriteIds / selectSubAgentIds / selectDeferredIds`；常量 `SUB_AGENT_TOOL_IDS`（7 个 allow 只读工具，去 `agent.delegate` 与 `plan.update`）、`WRITE_CAPABILITY_IDS`（11 项非 never 写能力）、`NEVER_CAPABILITY_IDS`、`DEFERRED_CAPABILITY_IDS`（`card.html / cardspec.generate / sketch.generate`）。
- **三个视图改为派生**：`toolSchemas.ts` 只剩 `TOOL_SCHEMAS`（非 never 的 `{description, parameters}`）与 `TOOL_SCHEMA_IDS`；`toolCatalog.ts` 只剩 `CAPABILITIES.map(toCatalogEntry)` 与 `isCatalogToolId / isAssignableToolId / NEVER_TOOL_IDS / ASSIGNABLE_TOOL_IDS / SUB_AGENT_TOOL_IDS`；`toolHandlers.ts` 的 `WRITE_TOOL_IDS = new Set(WRITE_CAPABILITY_IDS)`（不再手写 11 个 id 字面量）。`toolRegistry.ts` 未改，仍由 schema / 目录 / 写集合拼装。
- **生成物扩展**：`scripts/gen-agent-runtime.mts` 的 `REEXPORT` 追加能力注册表导出（`CAPABILITIES / CAPABILITY_IDS / DEFERRED_CAPABILITY_IDS / NEVER_CAPABILITY_IDS / SUB_AGENT_TOOL_IDS / WRITE_CAPABILITY_IDS / getCapability / toCatalogEntry / select*`），重跑 `gen:agent-runtime`（产物 140428 字节）；主进程可经 `electron/agent-runtime.generated.js` 消费同一份声明。
- **门禁与脚本改读真源**：`verify-node-template-render.mts` 改对 `capabilityRegistry.ts` 断言声明（`node.template` 存在、无 `STYLE_PATCH`、无 `node.style`）并断言 `toolSchemas / toolCatalog` 的派生关系；`verify-critical-regressions.mts` 的 sketch schema 扫描改读 `capabilityRegistry.ts`；`verify-ai-agent-gui.mjs` / `verify-ai-agent-tools-gui.mjs` 的目录与白名单计数改从 `capabilityRegistry.ts` 统计（23 项 / 3 never / 20 wired，主进程白名单 +1 `tool_search`）。

**门禁与测试**

- 新增 `scripts/verify-ai-runtime-phase2.mjs`（7 checks，输出 `AI_RUNTIME_PHASE2_VERIFIED`）并登记 `package.json` 与 `scripts/verify-all.mjs`：① 生成物与真源逐字一致且导出注册表符号；② 23 项声明字段完整自洽（枚举合法、never → propose_write + high、ask 仅写能力、read 不可逆、low + reversible 仅三项文档能力、high 风险五项、deferred 三项、写集合 11、`kb.ask.requires=['kb.index']`）；③ `toolCatalog` 与 `toCatalogEntry(getCapability(id))` 逐项深等（20 wired / 3 never / 3 permission never）；④ `TOOL_SCHEMAS` 与声明逐字段深等且 never 不在其中；⑤ 注册表 20 项、`isWriteToolId` 与 `WRITE_CAPABILITY_IDS` 一致、`SUB_AGENT_TOOL_IDS` 与派生 7 项深等且不含元工具；⑥ 合成 `demo.write / demo.read` 两条声明后各派生集合自动包含（只改声明即可新增能力）；⑦ 静态契约：派生视图不再抄 id 字面量、写集合不手写、`toolRegistry`（剥离注释后）不出现 `commitAgentPatch`、`capabilityRegistry.ts` 23 个 id 各声明一次。

**验收数据（2026-12-20）**

| 门禁 / 冒烟 | 结果 |
| --- | --- |
| `typecheck` / `typecheck:electron` / `typecheck:electron:services` | 全部通过 |
| 改动文件 ESLint | 0 errors / 0 warnings（`scripts/*` 被 eslint 忽略） |
| `verify:ai:runtime:phase2` | 7 checks passed |
| `verify:ai:runtime:phase1` | 17 checks passed |
| `verify:ai:runtime:phase0` | 13 checks passed |
| `verify:contracts` | 224 checks passed |
| `verify:critical` | 通过 |
| `verify:node:template:render` | 通过 |
| `verify:ipc:contracts` | 15 checks passed |
| `verify:arch:boundaries` | 通过（严格违规 0 · 循环依赖 0） |
| `verify:lint:baseline` | 0 errors / 0 warnings 通过 |
| `gen:coverage` | 125 events（wired=116 / reserved=9 / unconfirmed=0） |
| `npm run build` | 通过 |
| `npm run verify`（全量 49 步） | `ALL_VERIFY_PASSED` |
| `verify:ai:tools:gui` | 128/128 passed（端口 9251） |
| `verify:ai:gui` | 37/37 passed（端口 9252） |

**剩余（Phase 2 后半，后于 §11.8–§11.11 全部落地）**：`PolicyEngine`（`plan / ask / accept_edits / full_auto` + `PolicyDecision` + 审批记忆落 SQLite）、Patch 提案持久化（`proposal_created`）与逐 op 接受、撤销检查点 / 事务回滚。届时 `defaultPermission / risk / reversible / approvalKey` 直接消费本注册表字段，无需再改目录与 schema。

---

### 11.8 Phase 2 后半：PolicyEngine 与写入权限档位（2026-12-20，已完成）

把「这个能力在当前档位下能不能自动做」收敛为纯函数策略引擎，主进程写闸门与渲染层设置页共用同一份判定；自动应用仍经渲染层 `commitAgentPatch` 唯一写点，不新增写路径。

**落地清单**

- **新增 `src/features/ai-agent/tools/policyEngine.ts`**（纯函数、零 IO，仅引用 `pi-types` 类型与 `capabilityRegistry`）：导出 `PermissionMode`（复用 `PiPermissionMode`）、`PolicyAction`、`DEFAULT_PERMISSION_MODE = 'ask'`、`PERMISSION_MODES`、`normalizePermissionMode`（非法 / 缺失一律回落 `ask`）、`buildApprovalKey`（`tool:<id>`）、`decideCapabilityPolicy`（决策顺序：未知能力 → deny；只读 → auto；`defaultPermission === 'never'` → deny；`mode === 'plan'` → deny；`grantedKeys` 命中 → auto；`full_auto` → auto；`accept_edits` 仅 `risk === 'low' && reversible` → auto、其余 ask；`ask` → ask）、`decideProposalPolicy`（任一 deny → deny；任一 ask → ask；全 auto → auto；空能力列表保守 ask；能力 id 去重）。
- **生成物扩展**：`scripts/gen-agent-runtime.mts` 的 `REEXPORT` 追加策略引擎导出，重跑 `gen:agent-runtime`（产物 144063 字节）；主进程从 `electron/agent-runtime.generated.js` 消费同一份判定，不复制第二份语义。
- **IPC 类型**：`src/shared/ipc/pi-types.ts` 新增 `PiPermissionMode`、`PiPatchPolicyPayload { action, mode, reason, approvalKey? }`；`PiStartPayload.permissionMode?`、`PiPatchRequest.policy?`；`src/core/pi-backend.ts` 重导出类型。**未新增 IPC 通道**。
- **主进程写闸门（`electron/services/pi-agent-host.js`）**：
  - `createRun` 记录 `permissionMode = normalizePermissionMode(data.permissionMode)` 与 `pendingPolicyIds: []`；
  - `executeMainTool` 在 disposed 守卫之后以 `result.toolId || name` 为能力 id 调 `decideCapabilityPolicy`：deny 且 `ops.length > 0` 时清空 ops、`isError = true`、`outcome = 'error'`，content 改为结构化 JSON `{ error: { code: 'policy_denied', capabilityId, mode, reason }, hint }`（plan 模式 hint 提示把建议写进回答）；ask / auto 时置位 `writeGateHit`、入队 `pendingOps` 并登记能力 id 到 `pendingPolicyIds`；
  - `pushPatchRequest`：`run.permissionMode === 'plan'` 时清空 ops 并 notice（覆盖渲染层回退链路 `toolRuntime: 'renderer'` 产出的 ops）；用 `decideProposalPolicy` 聚合，deny 时 notice「变更未生成：…」且不写 `pendingPatches`；ask / auto 时 `policy` 随 `pi:patch:request` 下发，`proposal_created` payload 增 `policy: { action, mode, reason }`，`pendingPatches` 记录 `policyAction / policyMode`；
  - `commitPiPatch` 成功时 `approval_resolved` 在 `policyAction === 'auto'` 时附 `auto: true`，落库仍走 `host.workspacePort.commitPatch → commitAgentPatch` 唯一写点。
- **时间线文案（`electron/services/ai-run-store.js`）**：`proposal_created` 当 `payload.policy.action === 'auto'` 显示「变更建议：N 项操作，按策略自动应用」；`approval_resolved` 当 `payload.auto === true` 显示「变更建议：已自动应用」；旧事件缺 `policy / auto` 字段时文案与 Phase 0 完全一致（phase0 13 checks 未改断言直接通过）。
- **渲染层**：
  - 偏好 `agentPreferencesStore`：新增 `permissionMode`（key `topomind:ai-permission-mode`，读盘经 `normalizePermissionMode`）、`setPermissionMode`、`PERMISSION_MODE_OPTIONS` 四档文案（计划 / 询问 / 低风险自动 / 完全自动）；
  - `useAgentPanelActions.startPiRun` 随载荷下发 `permissionMode: useAgentPreferencesStore.getState().permissionMode`；
  - 设置页 `AiSettingsSection` 新增「写入权限」按钮组（`data-tm-ai-permission-mode-group` / `data-tm-ai-permission-mode` / `aria-pressed`），点「完全自动」先展示二次确认条（`data-tm-ai-permission-confirm-full-auto` 取消 / `data-tm-ai-permission-confirm="full_auto"` 确认开启），确认后才写入偏好；
  - `piToolEndpoint.handlePatchRequest` 读取 `request.policy`：仅 `runtimeProvided && tracked && policy.action === 'auto'` 时 `PendingPatchMeta` 标 `auto: true` + `autoReason`；`AgentPanel` 在 `auto && !autoPaused` 时隐藏 `PatchPreview` 并显示「正在按写入权限策略自动应用变更…」（`data-tm-ai-patch-auto`）；
  - `useAgentPanelActions` 用按 `requestId` 幂等的 effect 自动调用 `applyPatch()`（含 `setApplying` 与提交成功后的 `graph.refreshCurrentRoom()`）；`patchActions.applyRuntimePendingPatch` 在草稿闸门命中且 `meta.auto` 时**暂停自动**：保留主进程待提交记录与预览、置 `auto: false / autoPaused: true`、提示「自动应用已暂停：文档存在未保存草稿，请先保存后再确认应用。未写入任何数据。」；成功文案为「已自动应用 N 项变更…」；手动路径（含草稿闸门放弃回执「文档存在未保存草稿，请先保存后再让 AI 写入」）与旧链路完全不变。

**门禁与测试**

- `verify:ai:runtime:phase2` 由 7 扩到 11 checks：新增 ⑧ PolicyEngine 行为矩阵（四档 × 只读 / 低可逆写 / 中高写 / never / 未知 / grantedKeys / 非法档位回落）；⑨ 提案聚合（混合 / 全低 / deny 优先 / plan / 空列表 / 去重 / 授权）；⑩ 主进程写闸门策略接线静态契约（deny 先于入队、`pendingPolicyIds` 登记、plan 拦截、`policy` 随请求下发、`auto` 留痕、主进程无直接 `commitAgentPatch` 写点）；⑪ 渲染层自动应用链路（PolicyEngine 纯函数约束、auto meta、草稿闸门暂停不回执放弃、唯一写点不变、自动 effect、面板隐藏预览、偏好 / 设置页 / 时间线文案）。
- `verify:ai:settings:window:gui` 新增 4 条行为检查（写入权限默认 `ask` 四档齐全、切换立即写偏好、点 full_auto 先弹二次确认且未确认不写、确认后才写入），22 → 26 checks。
- 既有门禁（`phase0` 13 / `phase1` 17 / `verify:contracts` 224）断言全部保持兼容，未放宽任何安全断言。

**验收数据（2026-12-20）**

| 门禁 / 冒烟 | 结果 |
| --- | --- |
| `typecheck` / `typecheck:electron` / `typecheck:electron:services` | 全部通过 |
| 改动文件 ESLint | 0 errors / 0 warnings |
| `verify:ai:runtime:phase2` | 11 checks passed |
| `verify:ai:runtime:phase1` | 17 checks passed |
| `verify:ai:runtime:phase0` | 13 checks passed |
| `verify:contracts` | 224 checks passed |
| `gen:coverage` | 125 events（wired=116 / reserved=9 / unconfirmed=0） |
| `npm run build` | 通过 |
| `npm run verify`（全量 49 步） | `ALL_VERIFY_PASSED`（含 `verify:lint:baseline` 0 errors / 0 warnings） |
| `verify:ai:settings:window:gui` | 26/26 passed（端口 9251） |
| `verify:ai:gui` | 37/37 passed（端口 9252） |
| `verify:ai:tools:gui` | 128/128 passed（端口 9253） |

**仍未实施（Phase 3–4）**：`ContextAssembler`（§5.4，已于 §11.12 落地）、统一资源模型（§5.5，已于 §11.13 落地）与 Skills / MCP（§5.6）、Task 服务（§5.7）。（Phase 2 剩余项已全部落地：审批记忆 §11.9、Patch 提案逐 op 跨轮持久化 §11.10、撤销检查点 / 整批快照回滚 §11.11。）

---

### 11.9 Phase 2 剩余 ①：审批记忆落 SQLite 与可撤销 UI（2026-12-20，已完成）

把 `PolicyEngine` 早已预留的 `grantedKeys` 接口真正接到持久化授权：用户可在变更预览里勾选「记住这些工具的授权」，提交成功后写入 SQLite，之后同工具写操作不再询问，并可在 AI 设置里逐条撤销。不新增写路径（仍走 `commitAgentPatch` 唯一写点），也不放宽任何安全断言。

**落地清单**

- **SQLite（`electron/db/schema.js`）**：`AI_RUNTIME_STATEMENTS` 新增 `ai_policy_grants(key TEXT PRIMARY KEY, capability_id TEXT NOT NULL, granted_at INTEGER NOT NULL, source_session_id TEXT, source_run_id TEXT)` 与索引 `idx_ai_policy_grants_time(granted_at)`；与 `ai_approvals`（单次提案审批历史）分离，专门存跨会话生效的授权记忆。表归入 schema v2 的 `AI_RUNTIME_STATEMENTS`，空库直建 / 自愈重跑 / v1→v2 迁移三条路径自动覆盖，不改 `SCHEMA_VERSION`。
- **存储层（`electron/services/ai-run-store.js`）**：新增 `listPolicyGrants()`（按 `granted_at DESC, key ASC` 返回 `{ key, capabilityId, grantedAt, sourceSessionId?, sourceRunId? }[]`）、`grantPolicyKeys(keys, meta)`（去重、只收 `tool:` 前缀键、事务内 `INSERT … ON CONFLICT(key) DO UPDATE` 刷新时间与来源，返回 `{ ok, granted }`）、`revokePolicyGrant(key)`（DELETE 返回 `{ ok, removed }`）；全部异常吞掉，库不可用时返回空 / 失败而不抛错。
- **策略引擎（`src/features/ai-agent/tools/policyEngine.ts`）**：新增 `isGrantableApprovalKey(value)`——`/^tool:[a-z][a-zA-Z0-9._]*$/` 且 `decideCapabilityPolicy(capabilityId, { mode: 'ask' })` 非 deny 且 `approvalKey === value`，即只允许非 never 写能力的工具键（只读 / never / 未知 / 非法形状一律拒绝）。经 `gen:agent-runtime` 导出主进程（产物 144408 字节）。
- **主进程（`electron/services/pi-agent-host.js`）**：
  - `readGrantedKeys()` 从 `host.runStore.listPolicyGrants()` 映射 `key` 列表（异常回落 `[]`）；`executeMainTool` 的 `decideCapabilityPolicy` 与 `pushPatchRequest` 的 `decideProposalPolicy` 均实时带入 `grantedKeys`；
  - 提案策略为 `ask` 时计算 `approvalKeys = [...new Set(capabilityIds.map(buildApprovalKey).filter(isGrantableApprovalKey))]`，随 `policyPayload.approvalKeys` 下发 `pi:patch:request` 并冻结进 `pendingPatches` 记录；
  - `commitPiPatch` 成功路径调用 `rememberPendingGrants(pending, data.rememberKeys)`：仅接受本次 `pending.approvalKeys` 声明过且 `isGrantableApprovalKey` 放行的键（渲染层无法借 `rememberKeys` 授予 never / 只读 / 未声明键），去重后 `grantPolicyKeys(valid, { sessionId, runId })`，成功则追加 notice「已记住 N 项工具授权，可在 AI 设置中撤销。」，并把 `rememberedKeys` 附在返回结果；
  - 新增导出 `listPiPolicyGrants()` / `revokePiPolicyGrant(payload)`（撤销后返回最新 `grants`）。
- **IPC 契约**：`src/shared/ipc/pi-types.ts` 增 `PiPatchPolicyPayload.approvalKeys?`、`PiPatchCommitPayload.rememberKeys?`、`PiPatchCommitResult.rememberedKeys?` 与 `PiPolicyGrant / PiPolicyGrantsResult / PiPolicyGrantRevokePayload`；`src/shared/ipc/contract.ts` 新增 `pi:policy:grants:list`（无参）与 `pi:policy:grants:revoke`（`{ key }`），`pi:*` 通道 25 → 27；`electron/ipc/pi.js` 注册两个 handler；重跑 `gen:ipc`（`channels.generated.js` 3965 字节）；`src/core/pi-backend.ts` 新增 `listPiPolicyGrants / revokePiPolicyGrant` 并重导出类型。
- **渲染层**：
  - `agentSessionStore`：`PendingPatchMeta.approvalKeys?`、`rememberApproval: boolean` 与 `setRememberApproval`，初始态 / 新提案 / 关闭提案三处复位；
  - `piToolEndpoint.handlePatchRequest` 把 `policy.approvalKeys` 冻结进 `pendingPatchMeta`；
  - `patchActions.applyRuntimePendingPatch`：仅 `!meta?.auto && state.rememberApproval && meta?.approvalKeys` 非空时在 `pi:patch:commit` 附带 `rememberKeys`（否则保留原调用形态），成功后若有 `rememberedKeys` 追加助手提示「已记住 N 项工具授权，可在 AI 设置 → AI 助手中撤销。」；
  - `PatchPreview` 新增勾选框（`data-tm-ai-patch-remember`），`AgentPanel` 传 `rememberKeys / remember / onToggleRemember`；
  - 设置页 `AiSettingsSection` 新增「已记住的工具授权 · N」行（`data-tm-ai-policy-grants` / 列表 `data-tm-ai-policy-grant-list` / 项 `data-tm-ai-policy-grant={key}` / 撤销按钮 `data-tm-ai-policy-grant-revoke={key}` / 空态 `data-tm-ai-policy-grant-empty`）：挂载即拉取（`Promise.resolve().then(...)` 微任务触发，避免 effect 体内同步 setState 触发 `react-hooks/set-state-in-effect` 告警），撤销后以主进程返回列表覆盖并提示结果。

**门禁与测试**

- `verify:ai:runtime:phase2` 由 11 扩到 15 checks：修正两条因接入 `grantedKeys` 而失效的 host 静态断言（`decideCapabilityPolicy(capabilityId, { mode: run.permissionMode, grantedKeys: readGrantedKeys() })`、`decideProposalPolicy(capabilityIds, { mode: run.permissionMode, grantedKeys })`，不放宽判定）；新增 ⑫ 审批记忆 SQLite 真跑（`ai_policy_grants` 空库建表 + 删表自愈 + 索引 + 版本仍 v2、`grantPolicyKeys` 过滤 / 去重 / upsert 幂等 / 来源刷新、`revokePolicyGrant` 删行与重复撤销 `removed=false`、缺库降级）；⑬ `isGrantableApprovalKey` 行为矩阵（11 项写能力全部可授予、3 项 never 与全部只读不可授予、非法形状拒绝、授权不跨工具放大、plan 仍拦截）；⑭ 主进程 + IPC 契约（`readGrantedKeys` / 双判定带 `grantedKeys` / `approvalKeys` 下发与冻结 / 成功路径交集过滤与 `rememberedKeys` / 导出与 handler / 契约与生成物 / 后端函数）；⑮ 渲染层（`approvalKeys` 冻结、三处复位、`rememberKeys` 仅在人工确认勾选时回传、勾选框与面板接线、设置页列表 / 撤销 / 空态）。
- `verify:ai:settings:window:gui` 夹具在 `importLegacyWorkspace` 后向 `ai_policy_grants` 预置 2 条授权，新增 3 条行为检查（列表展示 2 条且逐条可撤销；点撤销只删对应行、界面与主进程 `pi:policy:grants:list` 同步；全部撤销后回空态且重复撤销 `removed=false`），26 → 29 checks。
- 既有门禁（`phase0` 13 / `phase1` 17 / `verify:contracts` 224 / `verify:ipc:contracts` 15）全部保持通过；`verify:lint:baseline` 0 errors / 0 warnings。

**验收数据（2026-12-20）**

| 门禁 / 冒烟 | 结果 |
| --- | --- |
| `typecheck` / `typecheck:electron` / `typecheck:electron:services` | 全部通过 |
| 改动文件 ESLint / `verify:lint:baseline` | 0 errors / 0 warnings |
| `verify:ai:runtime:phase2` | 15 checks passed |
| `verify:ai:runtime:phase1` | 17 checks passed |
| `verify:ai:runtime:phase0` | 13 checks passed |
| `verify:contracts` | 224 checks passed |
| `verify:ipc:contracts` | 15 checks passed |
| `verify:arch:boundaries` | 通过（严格违规 0 · 循环依赖 0） |
| `gen:coverage` | 125 events（wired=116 / reserved=9 / unconfirmed=0） |
| `npm run build` | 通过 |
| `npm run verify`（全量 49 步） | `ALL_VERIFY_PASSED` |
| `verify:ai:settings:window:gui` | 29/29 passed（端口 9251） |
| `verify:ai:gui` | 37/37 passed（端口 9252） |
| `verify:ai:tools:gui` | 128/128 passed（端口 9253） |

**仍未实施（Phase 2 剩余 / Phase 3–4）**：范围化授权键（如 `@room:<id>`）、`ContextAssembler`（§5.4，已于 §11.12 落地）、统一资源模型与 Skills / MCP（§5.5–§5.6，统一资源模型已于 §11.13 落地）、Task 服务（§5.7）。（撤销检查点 / 整批快照回滚已于 §11.11 落地；Patch 提案逐 op 跨轮持久化已于 §11.10 落地，Phase 2 剩余项已清空。）

---

### 11.10 Phase 2 剩余 ②：Patch 提案逐 op 跨轮持久化（2026-12-20，已完成）

把 §5.3「提案持久化为一等事件、支持多步任务累积提案与逐 op 接受」落成可跨轮、跨重启的真源：待审提案从主进程内存 Map `pendingPatches` 升级为 SQLite 表 `ai_patch_proposals`，应用重启 / run 释放后仍能从会话投影恢复预览，并保持「默认必须人工确认、提交现校验」的安全契约。

**落地清单**

- **SQLite（`electron/db/schema.js`）**：`AI_RUNTIME_STATEMENTS` 新增
  `ai_patch_proposals(request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT NOT NULL, room_path TEXT, policy_action TEXT, policy_mode TEXT, approval_keys_json TEXT, turn_index INTEGER, patch_json TEXT NOT NULL, plan_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, resolved_at INTEGER)` 与索引 `idx_ai_patch_proposals_session(session_id, status)`；属 schema v2 增量（空库直建 / 自愈重跑 / v1→v2 迁移自动建表，`SCHEMA_VERSION` 保持 2）。
- **存储层（`electron/services/ai-run-store.js`）**：
  - `proposalJson(value)` 独立序列化：`JSON.stringify` 后为空串或超过 `LIMITS.maxProposalChars = 2_000_000` 返回 `''`、异常吞掉返回 `''`；**不走** `clipValue / safeJson`（其 8000 字符截断会毁掉文档正文与 digest）。
  - 新增 `PROPOSAL_COLUMNS` 与 5 个方法：`savePatchProposal(input)`（校验 `requestId / sessionId / runId`、`patch / plan` 为可序列化对象、合计长度上限；`ON CONFLICT(request_id) DO UPDATE` 重置 `status = 'pending'`、`created_at`、`resolved_at = NULL`，返回 `{ ok, requestId }` / `{ ok: false }`）、`getPatchProposal(requestId)`、`getPendingPatchProposal(sessionId)`（`ORDER BY created_at DESC, rowid DESC LIMIT 1`）、`listPatchProposals(sessionId)`、`resolvePatchProposal(requestId, status)`（只把 `pending` 置为终态 `approved / failed / discarded` 并写 `resolved_at`，幂等，返回 `{ ok, resolved, status }`；非 pending 不覆盖）；`mapPatchProposal(row, withPayload)` 带 JSDoc 返回 `Record<string, any> | null` 供服务层 strict 检查；全部 try/catch 优雅降级。
  - `sessionView`：`blank` 增 `pendingProposal: null`；仅当 `pendingApprovals` 的 `requestId` 集合包含最新 pending 提案的 `requestId` 时返回 `{ requestId, sessionId, runId, approvalKeys?, patch, plan, createdAt }`，否则 `null`（审批已终态或孤儿提案不外泄）。
  - `markInterruptedRuns()` 语义调整：pending 审批与 pending 提案按 `(sessionId, requestId)` 求交集，命中交集的审批与提案跨重启保留；无持久化提案的遗留 pending 审批仍置 `discarded` 并写 `approval_resolved { decision: 'discarded', reason: 'interrupted' }`；无 pending 审批的孤儿提案置 `discarded` 并写 `resolved_at`；返回 `{ ok, count, expiredApprovals, expiredProposals, keptApprovals }`（空库也返回完整形状）。
  - `deleteSession` 事务内先 `DELETE FROM ai_patch_proposals WHERE session_id = ?` 再删三表。
- **主进程（`electron/services/pi-agent-host.js`）**：
  - `pushPatchRequest`：`proposePatch` → `pendingPatches.set` → `appendRunEvent(run, 'proposal_created', ...)` → 守卫 `host?.runStore && !run.disposed && run.mode !== 'delegate' && run.sessionId` 时 `savePatchProposal({ requestId, sessionId, runId, roomPath: run.toolRuntimeCtx?.roomPath, policyAction, policyMode, approvalKeys, turnIndex, patch, plan })` → `payload = { ...payload, patch, plan }` → `pi:patch:request`；send 失败时 `pendingPatches.delete` 并 `resolveStoredProposal(requestId, 'discarded')`，保证不留下无审批行的孤儿提案。
  - `restorePendingPatch(requestId)`：读 `ai_patch_proposals`，只接受 `status === 'pending'` 且 `patch / plan` 为对象；用 `host.workspacePort.createRuntime({ roomPath })` 重建 `runCtx`（`commitPatch` 只消费 `roomPath`）；**固定 `policyAction: 'ask'`，不读取也不继承 `stored.policyAction`**；保留 `approvalKeys / turnIndex / createdAt`，标记 `restored: true` 写回 `pendingPatches`。
  - `commitPiPatch`：`pendingPatches.get(requestId)` 未命中时先 `restorePendingPatch(requestId)`，仍无才返回 `code: 'request_not_found'`；放弃与 `workspace_unavailable` 分支 `discarded`、`!result.ok` 分支 `failed`、成功分支 `approved`（位于 `appendPendingEvent(pending, 'approval_resolved', ...)` 与 `rememberPendingGrants` 之前）；`resolveStoredProposal` 吞异常，不影响提交结果。
- **IPC 类型**：`src/shared/ipc/pi-types.ts` 新增 `AiSessionPendingProposal`（`patch: unknown; plan: unknown` 守 shared 分层）与 `AiSessionView.pendingProposal?: AiSessionPendingProposal | null`；`src/core/pi-backend.ts` 重导出。**不新增 IPC 通道**（复用既有会话投影查询）。
- **渲染层（`src/features/ai-agent/model/agentSessionStore.ts`）**：`hydrate` 读取 `view.pendingProposal`，校验 patch / plan 为对象后恢复 `pendingPatch / pendingPlan / pendingPatchMeta({ sessionId, runId, requestId, mode: 'runtime', approvalKeys? }) / selectedOpIds`（仅 `status === 'ready'` 的 op）；**不带 `auto` 标记、不默认勾选 `rememberApproval`**；恢复后 `patchActions.applyPendingPatch` 因 `mode === 'runtime'` 自动走 `applyRuntimePendingPatch` → `pi:patch:commit`。

**关键取舍**

- 提案载荷必须独立序列化上限（2,000,000 字符）而非复用通用裁剪，否则长文档正文与 digest 会被 8000 字符截断破坏。
- 跨重启恢复的提案一律降级为 `ask` 人工确认，即使原来由 `auto` 策略产生；恢复后仍由 `commitAgentPatch` 现读现校验防漂移，不信任旧 digest。
- 中断清理以「审批 ∩ 提案」交集为准，既保留有提案的待审项，又兼容 Phase 0 对无提案旧审批的过期行为与 Phase 1 的静态断言。
- 落库守卫与 `appendRunEvent` 同口径（`!run.disposed && run.mode !== 'delegate' && run.sessionId`），避免已释放 / 委托 run 产生无法配对的提案行。

**门禁与测试**

- `verify:ai:runtime:phase2` 由 15 扩到 18 checks，新增 3 条：⑯ 提案持久化 SQLite 真跑（`ai_patch_proposals` 空库建表 + 删表自愈 + 索引 + 版本仍 2、12000 字符载荷原样保留、`pendingProposal` 投影约束、`markInterruptedRuns` 3 个 running 场景的 `count 3 / expiredApprovals 1 / expiredProposals 1 / keptApprovals 1` 与重复调用幂等、`resolvePatchProposal` 幂等且非 pending 不覆盖、非法输入与 2,000,001 字符拒绝、缺库全部降级、`deleteSession` 清理提案）；⑰ 主进程接线静态契约（落库顺序 `propose < pendingSet < proposalEvent < saveProposal < send`、落库载荷字段与守卫、send catch 顺序、`restorePendingPatch` 固定 `policyAction: 'ask'` 且无 `stored.policyAction`、`commitPiPatch` 恢复调用早于 `request_not_found`、`discarded ×2 / failed ×1 / approved` 顺序、`resolveStoredProposal` 实现、删会话委托）；⑱ 渲染层 hydrate 契约（类型 `unknown`、投影命中条件、`mode: 'runtime'`、ready 过滤、无 `auto: true` / `rememberApproval: true`、runtime 分支与放弃请求）。
- 既有门禁（`phase0` 13 / `phase1` 17 / `verify:contracts` 224 / `verify:ipc:contracts` 15）全部保持通过；`verify:lint:baseline` 0 errors / 0 warnings；未新增 `src` 文件，无需重跑 `gen:coverage`；未改纯函数，未重跑 `gen:agent-runtime`。

**验收数据（2026-12-20）**

| 门禁 / 冒烟 | 结果 |
| --- | --- |
| `typecheck` / `typecheck:electron` / `typecheck:electron:services` | 全部通过 |
| 改动文件 ESLint / `verify:lint:baseline` | 0 errors / 0 warnings |
| `verify:ai:runtime:phase2` | 18 checks passed |
| `verify:ai:runtime:phase1` | 17 checks passed |
| `verify:ai:runtime:phase0` | 13 checks passed |
| `verify:contracts` | 224 checks passed |
| `verify:ipc:contracts` | 15 checks passed |
| `verify:arch:boundaries` | 通过（严格违规 0 · 循环依赖 0） |
| `npm run build` | 通过 |
| `npm run verify`（全量 49 步） | `ALL_VERIFY_PASSED` |
| `verify:ai:settings:window:gui` | 29/29 passed（端口 9251） |
| `verify:ai:gui` | 37/37 passed（端口 9252；前两次因 Electron 调试端口未就绪偶发失败，重跑通过） |
| `verify:ai:tools:gui` | 128/128 passed（端口 9253） |

**仍未实施（Phase 2 剩余 / Phase 3–4）**：范围化授权键（如 `@room:<id>`）、`ContextAssembler`（§5.4，已于 §11.12 落地）、统一资源模型与 Skills / MCP（§5.5–§5.6，统一资源模型已于 §11.13 落地）、Task 服务（§5.7）。（撤销检查点 / 整批快照回滚已于 §11.11 落地。）

---

### 11.11 Phase 2 剩余 ③：撤销检查点 / 整批快照回滚（2026-12-20，已完成）

按 §9 D5 推荐先落「B：整批快照回滚」——只回滚失败（文档批次中途写盘失败、图阶段计算或事务失败），不做提交后手动多步撤销。`commitAgentPatch` 仍是唯一写点，不新增 IPC 通道、不新增落盘路径；检查点只活在单次提交批次的生命周期内。

**落地清单**

- **文档批次撤销检查点（`src/application/workspace/workspaceApi.ts`）**：
  - `WorkspaceDocumentStorageLike` 新增可选 `deleteTopoDocument?(cardPath, documentId)`；新增导出类型 `DocumentWriteRollbackResult { rolledBack: number; errors: string[] }`；`WorkspaceApi` 新增 `rollbackDocumentWrites(): Promise<DocumentWriteRollbackResult>` 与 `discardDocumentWrites(): void`。
  - 内部条目 `DocumentWriteRollbackEntry = { kind: 'created', cardPath, documentId } | { kind: 'updated', cardPath, documentId, previousContent, previousTitle? }`；闭包变量 `documentCheckpoint: DocumentWriteRollbackEntry[] | null`，每次 `applyDocumentWrites` 开始先清空。
  - 预校验阶段新增 `previousTitleByDocumentId`（仅当 `write.title && storage.renameTopoDocument` 时 `resolveDocumentById` 取旧标题，失败不阻断）；原有 `previousByDocumentId` 照旧读取旧正文。
  - 阶段 2：新建类在 `createTopoDocument` 之后、`writeTopoDocument` **之前**登记 `created` 条目（这样写正文失败也能删掉刚建的空文档）；更新类先写正文 → 再尝试 `renameTopoDocument`（成功才记 `previousTitle`）→ 登记 `updated` 条目。
  - **广播延后**：新内容 `onWritten` 收集进 `broadcasts`，整批成功后才统一发出；否则回滚时预览 / 右栏会读到被撤销的新内容。
  - catch 回滚：`await rollbackEntries(applied, false)` 逆序执行（`created` → `deleteTopoDocument` 缺失即抛错；`updated` → `writeTopoDocument(previousContent)` + 可选 `renameTopoDocument(previousTitle)`，不广播）；先序成功的 `outcomes` 改写为 `{ ok: false, code: 'document_write_failed', message: '同批写入失败，该文档的写入已整体回滚' }`；当前失败项 message 追加 `（同批已写入的 N 篇文档已回滚）` 及回滚失败明细；剩余未执行项补齐 `ok: false` outcome；随后 `if (outcomes.some((o) => !o.ok)) return outcomes` —— 有失败不存检查点、不广播。
  - 整批成功：`documentCheckpoint = applied` 并统一 `deps.documentBridge?.onWritten(...)`。`rollbackDocumentWrites()` 取出并清空检查点，空则 `{ rolledBack: 0, errors: [] }`，否则 `rollbackEntries(entries, true)`（`updated` 条目会广播旧内容）；`discardDocumentWrites()` 只清空。
- **提交编排（`src/application/ai/patch/commitAgentPatch.ts`）**：新增 `rollbackDocuments()` 辅助（捕获 `api.rollbackDocumentWrites()` 异常 → `warnings.push('文档回滚失败：…')`，`result.errors` 逐条 → `warnings.push('文档回滚未完全成功：…')`）；图 `computeGraphDelta` 抛错时先回滚文档、`rolledBack > 0` 时在错误信息追加 `（已回滚已写入的 N 篇文档）`；图事务 catch 内 `abortTransaction()` 之后回滚文档、`issues[0].message` 同样追加回滚说明并返回 `ok: false`；图阶段成功后在 `api.log('ai.patch_commit', ...)` 前调用 `api.discardDocumentWrites()` 释放检查点（纯文档任务 `hasGraphChange === false` 也释放）。
- **端口绑定**：`electron/services/pi-workspace-port.js` 的 `documentStorage()` 新增 `deleteTopoDocument: async (cardPath, documentId) => db ? db.deleteTopoDocument(workDir(), cardPath, documentId) : null`（调用既有 `electron/db/documents.js` 软删：`deleted_at` + `trash_items` category `'topo-documents'`）；`src/application/workspace/useWorkspaceApi.ts` 的 `bindDocumentPort` 同步补 `deleteTopoDocument: (cardPath, documentId) => storage.deleteTopoDocument(cardPath, documentId)`。
- **生成物**：`workspaceApi.ts` 是生成物源，改后 `npm run gen:agent-runtime` 重生成 `electron/agent-runtime.generated.js`（149051 字节）；`gen-agent-runtime.mts` 的 `REEXPORT` 已含 `createWorkspaceApi`，新方法自动随 bundle 可达，生成器未改。

**关键取舍**

- 按 §9 D5-B 先做「失败回滚」，不做提交后手动多步撤销：可逆 op 的逆向操作留待后续，本次只在文档批次与图事务失败时把整批已写内容还原到提交前。
- 先登记再写盘（新建类在 `createTopoDocument` 后立即登记）才能覆盖「建完文档但写正文失败」的零残留回滚；新建文档走既有软删进回收站，误删可恢复。
- 广播必须延后到整批成功，并在回滚时广播旧内容，避免预览 / 右栏 / 文档总线读到随后被撤销的新内容；回滚自身不写业务 undo 栈。
- 回滚日志、warnings、`errors` 只含 `documentId` 与错误文本，不含正文（C10 / C15）。
- 保持既有语义不变：`flush` 落盘失败仍只 `warnings.push('图数据落盘失败，已保留内存变更并将由自动保存重试')`、不 abort 事务、不释放检查点（与契约测试「落盘失败不回滚内存事务，撤销栈仍可用」一致）。
- 检查点只在提交批次内存在：成功后 `discardDocumentWrites()` 释放、失败路径返回前不保存检查点，快照不跨批次滞留。

**门禁与测试**

- `verify:contracts` 由 224 扩到 228 checks，新增 4 个真跑用例：① 「commit 真跑：文档阶段中途写盘失败 → 已写文档整批回滚、未广播新内容」；② 「commit 真跑：cardspec.create 写正文失败 → 新建文档删除入回收站（零残留）」；③ 「commit 真跑：图阶段失败 → 已写入文档整批回滚并广播旧内容」；④ 「commit 真跑：提交成功后释放撤销检查点（快照不跨批次滞留）」。测试夹具 `DocHarness` 增 `deleted: string[]`，`makeDocHarness` 新增 `failWriteOn` / `failSetNodes` 选项与 `deleteTopoDocument` 端口，`writeTopoDocument` 计数 `writeCalls`。
- `verify:ai:runtime:phase1` 保持 17 checks：`dbFacade` 补 `deleteTopoDocument: docs.deleteTopoDocument`；静态断言追加 `pi-workspace-port.js` 的 `deleteTopoDocument: async` 与 `db.deleteTopoDocument(workDir(), cardPath, documentId)` 端口绑定。
- `verify:ai:runtime:phase2` 由 18 扩到 19 checks：新增第 19 条「撤销检查点 / 整批快照回滚：端口接线与生成物 `createWorkspaceApi` 真跑」——静态断言端口接线与 `commitAgentPatch` 回滚调用点，并导入生成物 `createWorkspaceApi` / `stableContentDigest` 真跑：整批成功后 `rollbackDocumentWrites` 写回旧正文并广播旧标题、检查点只消费一次（二次调用 `rolledBack: 0`）、`failNextWrite` 下新建文档失败触发 `delete:doc-new-1` 回滚。
- 既有门禁（`phase0` 13 / `verify:ipc:contracts` 15 / `verify:arch:boundaries` / `verify:lint:baseline` 0 errors / 0 warnings）全部保持通过；未新增 `src` 文件，无需重跑 `gen:coverage`；改了 `workspaceApi.ts`（生成物源），已重跑 `npm run gen:agent-runtime`。

**验收数据（2026-12-20）**

| 门禁 / 冒烟 | 结果 |
| --- | --- |
| `typecheck` / `typecheck:electron` / `typecheck:electron:services` | 全部通过 |
| 改动文件 ESLint / `verify:lint:baseline` | 0 errors / 0 warnings |
| `gen:agent-runtime` | 重生成 `electron/agent-runtime.generated.js`（149051 字节） |
| `verify:ai:runtime:phase2` | 19 checks passed |
| `verify:ai:runtime:phase1` | 17 checks passed |
| `verify:ai:runtime:phase0` | 13 checks passed |
| `verify:contracts` | 228 checks passed |
| `verify:ipc:contracts` | 15 checks passed |
| `verify:arch:boundaries` | 通过（严格违规 0 · 循环依赖 0） |
| `npm run build` | 通过（`dist-electron/main.js` 1,638.13 kB、`preload.js` 6.01 kB） |
| `npm run verify`（全量 49 步） | `ALL_VERIFY_PASSED` |
| `verify:ai:settings:window:gui` | 29/29 passed（端口 9251） |
| `verify:ai:gui` | 37/37 passed（端口 9252） |
| `verify:ai:tools:gui` | 128/128 passed（端口 9253） |

**仍未实施（Phase 2 全部清空 / Phase 3 前半已补 / Phase 3 后半–4）**：Phase 2 剩余项已全部落地、清空；Phase 3 前半 `ContextAssembler`（§5.4）已于 §11.12 落地，统一资源模型（§5.5）已于 §11.13 落地；后续为范围化授权键（如 `@room:<id>`）、提交后多步手动撤销（§9 D5-A 的逆向 op 部分）、Skills / MCP（§5.6）、Task 服务（§5.7）与 Phase 4。

---

### 11.12 Phase 3 前半：Context Assembler + ContextManifest 进 RunEvent + 面板直接读取（2026-12-20，已完成）

按 §5.4 落地上下文装配器：把原先散落在 `useAgentPanelActions.ts` 的手工拼接（`withToolSearchHint` / `withMemorySection` / `buildContextEnvelope`）收进纯函数 `assembleContext`，每轮产出最终 `systemPrompt` 与可解释的 `ContextManifest`；manifest 随 `PiStartPayload` 下发，主进程收敛成宿主 RunEvent 落库并投影回渲染层，面板占用条与漂移条直接读它。

**落地清单**

- **装配器（新建 `src/features/ai-agent/model/contextAssembler.ts`，纯函数）**：
  - 导出 `assembleContext(input): { systemPrompt, manifest, retrieval? }`、`CONTEXT_LAYER_ORDER`（8 层固定顺序 `agent_prompt, workspace_instructions, skills_index, memory, session_summary, turn_resources, retrieval, tool_schemas`）、`CONTEXT_LAYER_LABELS` / `contextLayerLabel`、预算常量 `DEFAULT_CONTEXT_MANIFEST_BUDGET=48000 / MIN=1024 / MAX=128000 / AGENT_PROMPT_BUDGET=12000 / IMAGE_RESOURCE_TOKENS=1200`。
  - 每层 `PendingLayer { id, source, text, tokens, budget, cacheable, visibility, neverDrop?, excluded? }`；预算循环产出 `ContextManifestLayer { id, source, tokens, included, droppedReason? }`：`included = !excluded`，`included && !neverDrop && used + tokens > budget` → `included:false, droppedReason:'over_budget'`（tokens 保留实际值）；`totalTokens` 只累加 included 层；`agent_prompt` 设 `neverDrop` 永不裁；`budget` 经 `clampManifestBudget`（非有限数回落默认、四舍五入并夹到 `[1024, 128000]`）；`createdAt > 0` 才写入。
  - 各层来源与原因：`agent_prompt` 来源 `agentSource` 缺省 `'agent:active'`；`memory` 无输入 `not_configured`、关闭 `disabled`、无段落 `empty`、来源缺省 `'memory:global'`；`workspace_instructions / skills_index / session_summary` 当前无真实来源如实标 `not_configured`（有输入但空则 `empty`）；`turn_resources` 只记账不改外发文本，`source` 形如 `'turn:selection+selection_content+attachments:N'(+pinned:M)` 或 `'turn:none'`，附件图片按 `IMAGE_RESOURCE_TOKENS` 估算，未传输入 `not_requested`、无内容 `empty`；`tool_schemas` 用 `JSON.stringify(definitions)` 只做 `estimateTokens`（正文不进 manifest），`source` 形如 `'tools:<n>' / 'tools:none'`，开启 `deferHeavyTools` 时追加 `';deferred:<ids>'` 或 `';tool_search'`，`hintText` 为 `withToolSearchHint('', true)`；`retrieval` 无输入 `not_configured`，输入经 `buildContextEnvelope` 产出（`tokens = usedTokens`、`source` 缺省 `'contextBuilder:L1/L2/L3'`、`budget = envelope.budget`），空信封 `empty`，`result.retrieval` 回传信封。
  - **逐字节兼容**：最终 `systemPrompt` 拼接顺序 `agentPrompt → workspace_instructions → skills_index → session_summary`（`appendSection`，`\n\n` 分隔、空 base 不带头分隔符）→ 若 `tool_schemas` included 且有 `hintText` 调 `withToolSearchHint(systemPrompt, true)` → 若 `memory` included 且有段落调 `withMemorySection(systemPrompt, memoryEntries, true)`（记忆最后追加）；与旧链 `withMemorySection(withToolSearchHint(base, defer), entries, enabled)` 任意开关组合逐字节一致。
  - 约束：只 import `type` 自 `@/core/pi-backend` 与本地 `agentMemory / toolSearchHint / contextBuilder`；不读 store、不碰 IPC/window/磁盘（可被门禁 esbuild 打包真跑）。
- **类型与契约（`src/shared/ipc/pi-types.ts` + `src/core/pi-backend.ts`）**：新增 `AiContextLayerId`（8 个字符串字面量联合）、`AiContextManifestLayer { id, source, tokens, included, droppedReason? }`、`AiContextManifest { turnId, layers, totalTokens, budget, createdAt? }`；`PiStartPayload` 增 `contextManifest?: AiContextManifest`；`AiSessionView` 增 `contextManifest?: AiContextManifest | null`（置于 `pendingProposal` 之后、保留原字面量）。`pi-backend.ts` 以 `export type { ... } from '../shared/ipc/pi-types'` 直接重导出 3 个新类型（走 `export type` 避免未使用变量告警）。未改 `contract.ts` 通道签名，未新增通道。
- **渲染层 store（`src/features/ai-agent/model/agentSessionStore.ts`）**：状态增 `contextManifest: AiContextManifest | null`（初始 `null`）+ `setContextManifest(manifest)`；`hydrate` base 增 `contextManifest: view?.contextManifest ?? null`；`clearSession` 置 `null`；`startAssistant` 不重置（保留上一份直到本轮写入新清单）。
- **发问 / 检视接入（`src/features/ai-agent/AgentPanel.parts/useAgentPanelActions.ts`）**：
  - `sendText`：先取 `toolDefinitions = exportToolSchemas(piToolIds)` / 设白名单 / 中止旧委托 / `startAssistant`；用 `renderPrompt` 得到 `renderedPrompt`（无激活 Agent 时回落默认提示词），调用 `assembleContext({ turnId: baseTaskId, agentPrompt, agentSource, memory?, turnResources: { selectionEnvelope, selectionContent, attachments? }, toolSchemas: { definitions, deferred: DEFERRED_CAPABILITY_IDS, deferHeavyTools } , createdAt: Date.now() })`；`setContextManifest(assembled.manifest)`；`chatAgent.systemPrompt = assembled.systemPrompt`；`startPiRun` 增 `contextManifest: assembled.manifest`（`deferHeavyTools: useAgentPreferencesStore.getState().deferHeavyTools` 字面量保留）。
  - `buildContextPayload`（上下文检视 / 压缩 / 回溯共用）：同一 `assembleContext`（`turnId: 'inspect-' + Date.now().toString(36)`、无激活 Agent 时 `agentPrompt: ''`、memory 同源），返回 `agentSnapshot.systemPrompt = assembly.systemPrompt` 与同一份工具 / 权限字段。
- **主进程（`electron/services/pi-agent-host.js` + `electron/services/ai-run-store.js`）**：
  - `CONTEXT_MANIFEST_LAYER_IDS`（8 个 id 白名单）+ `normalizeContextManifest(raw)`：校验 `turnId`（`shortText` 100）、`layers` 数组取前 12 项并过滤白名单 id、`source` `shortText` 120、`tokens` 非负整数（`Math.round`）、`included === true`、可选 `droppedReason` `shortText` 60、`totalTokens / budget` 非负整数、`createdAt > 0`；不合法返回 `null` 不写库。
  - `startPiRun`：`host.runStore?.recordRunStart(...)` 之后、`void executeRun(run, data)` 之前 `const manifest = normalizeContextManifest(data.contextManifest); if (manifest) appendRunEvent(run, 'context_manifest', { manifest }, 0)`（宿主事件，不经 `CLIENT_EVENT_TYPES` 白名单，renderer 不能通过 `appendClientEvents` 伪造）。
  - `ai-run-store.js`：`sessionView` 的 `blank` 增 `contextManifest: null`，返回对象增 `contextManifest`；新增 `collectContextManifest(events)` 取最近一次 `context_manifest` 的 `payload.manifest`（非对象忽略；多次写入以最新一轮为准）；`buildRunTimeline` 对未知事件类型跳过，manifest 不进入过程时间线。
- **面板直接读取 manifest**：
  - `src/features/ai-agent/components/AgentContextMeter.tsx`：新增 `ManifestRow({ manifest })`（`data-tm-ai-context-manifest=""`、`data-tm-ai-context-manifest-total`、`data-tm-ai-context-manifest-budget`、`data-tm-ai-context-manifest-turn`、每层 `data-tm-ai-context-layer={id}`、超预算层 `data-tm-ai-context-dropped={n}`）；组件内 `const manifest = useAgentSessionStore((state) => state.contextManifest)`；无 `usage` 且无 manifest 保持原 `data-tm-ai-context-meter="empty"` 空态，无 `usage` 但有 manifest 时渲染 `data-tm-ai-context-meter="manifest"` 分支 + `ManifestRow`；有 `usage` 时在顶栏与服务分类比例条之间插入 `ManifestRow`；保留既有全部 `data-tm-ai-context-*` 属性。
  - `src/features/ai-agent/AgentPanel.tsx`：`const contextManifest = useAgentSessionStore((state) => state.contextManifest)`；漂移条 `data-tm-ai-context-drift` 增 `data-tm-ai-context-drift-turn={manifest?.turnId ?? ''}`、`data-tm-ai-context-drift-layers={included 层 id 空格连接}` 与 `title` 列出注入层；漂移判定仍按 `diffContextFingerprint(sentContext, liveContext)`，保留 `data-tm-ai-context-drift / data-tm-ai-context-sync`。

**关键取舍**

- 逐字节兼容优先：装配器不重写 `withMemorySection / withToolSearchHint` 的字符串拼接语义，直接复用旧 helper（仅按层顺序调用），16 种「base × defer × enabled × entries」组合对照旧链全部严格相等；空提示词、关闭开关一个字节都不改。
- 预算语义选「逐层按优先级占位」而非事后重试：`agent_prompt` 永不裁；其余层一旦当前已占用 + 本层 token 超总预算即整层标 `over_budget` 并保留实际 tokens，方便面板解释「为什么这层没注入」；`totalTokens` 只统计真正注入的层。
- `turn_resources` 只记账不改外发文本：现有附件 / 选中内容已由消息与工具信封各自下发，装配器只把用量纳入 manifest，不复制正文进提示词，也不把文档 / 附件内容写进 manifest（C10）。
- `retrieval` 不另起预算实现：直接把 L1/L2/L3 放进 `retrieval` 层并复用 `contextBuilder.buildContextEnvelope`；`kb.ask` 的 `buildRetrievalEnvelope`（未命中不编造文案）保持原样。
- `workspace_instructions / skills_index / session_summary` 先占位不假装有内容：如实记 `not_configured`，等 Phase 3 后半接 Instructions / Skills / 摘要真实来源时直接复用层与预算常量。
- manifest 走宿主事件而不是 renderer 事件：renderer 侧只能经 `PiStartPayload.contextManifest` 传给 `startPiRun`，主进程 `normalizeContextManifest` 白名单收敛后以宿主 `appendRunEvent` 写入，`context_manifest` 不在 `CLIENT_EVENT_TYPES`，避免伪造 / 注入任意载荷；投影取最新一轮且不进时间线；`hydrate` 无投影时清空为 `null`，避免把旧会话清单带到新会话。

**门禁与测试**

- 新增 `scripts/verify-ai-runtime-phase3.mjs`（6 checks），并在 `package.json` 注册 `verify:ai:runtime:phase3`、`scripts/verify-all.mjs` 的 `STEPS` 中紧随 `verify:ai:runtime:phase2`：
  1. 装配器逐字节兼容旧链（2 prompt × 2 defer × 2 enabled × 2 memorySets = 16 组合）；关闭 / 空 / 未提供时 `droppedReason` 分别 `disabled / empty / not_configured / not_requested`；
  2. manifest 8 层顺序齐备、各层来源 / tokens 口径（`agent_prompt`、memory source、`turn:selection+selection_content+attachments:1`、`retrieval.tokens === envelope.usedTokens`、tool source 含 `deferred:sketch_generate`、`totalTokens` 求和）；紧预算 `1024` 下 `agent_prompt` tokens `2500` 且 included、memory / turn_resources 标 `over_budget` 且保留 tokens、`systemPrompt` 仅保留 `agent_prompt`；预算钳制 MIN / MAX / 非数字 / 正常值；
  3. `retrieval` 层输出与 `contextBuilder.buildContextEnvelope` 逐字段对齐（`text / usedTokens / budget`），空检索 `empty`，`buildRetrievalEnvelope('问题', [])` 仍 `noHit / references: [] / 含「未检索到」`；
  4. `ai-run-store` 真跑：无投影 `contextManifest: null`，写入 `context_manifest` 事件后 `sessionView.contextManifest` 深等，时间线扁平长度为 0；第二次写入以最新 `turnId` 为准；`deleteSession` 后回到 `null`；
  5. 主进程静态接线：`normalizeContextManifest` / `CONTEXT_MANIFEST_LAYER_IDS` 存在、`recordRunStart < context_manifest < executeRun`、`collectContextManifest` 存在、`CLIENT_EVENT_TYPES` 不含 `context_manifest`、8 个层 id 字面量齐全；
  6. 渲染层静态与真跑：`pi-types.ts` 类型 / `PiStartPayload` / `AiSessionView` 与保留 `pendingProposal` 字面量、`pi-backend.ts` 重导出、面板 galaxy 源含 `assembleContext / turnId: baseTaskId / setContextManifest / contextManifest: assembled.manifest / state.contextManifest / drift-turn / drift-layers`、`AgentContextMeter` 的 manifest / layer / total / budget data 属性与空态字面量；打包 `agentSessionStore.ts` 真跑 `hydrate(..., viewWithManifest)` 恢复 → 无投影清空 → `setContextManifest + startAssistant` 保留 → `clearSession` 清空。
- `scripts/verify-ai-agent-contracts.mts`（仍 228 checks）：`panelSource` 后补 `contextAssemblerSource = stripComments(await readText('../src/features/ai-agent/model/contextAssembler.ts'))`；原 `withToolSearchHint(` / `withMemorySection(` 面板断言改为 `panelSource.includes('assembleContext(')` + 装配器源码分别含 `withToolSearchHint(` / `withMemorySection(` + 保留 `deferHeavyTools: useAgentPreferencesStore.getState().deferHeavyTools` 字面量。
- 新增 `src` 文件，已运行 `npm run gen:coverage` 刷新 `docs/design/event-coverage.md`（125 events：wired=116, reserved=9, unconfirmed=0）；`ai-run-store.js` 未改 schema，`verify:ai:runtime:phase0` 保持 13 checks、`phase1` 17 checks、`phase2` 19 checks、`verify:ipc:contracts` 15 checks、`verify:arch:boundaries` 0/0、`verify:lint:baseline` 0 errors / 0 warnings。

**验收数据（2026-12-20）**

| 门禁 / 冒烟 | 结果 |
| --- | --- |
| `verify:ai:runtime:phase3`（新增） | 6 checks passed |
| `verify:ai:runtime:phase0` / `phase1` / `phase2` | 13 / 17 / 19 checks passed |
| `verify:contracts` | 228 checks passed |
| `verify:ipc:contracts` / `verify:arch:boundaries` | 15 checks / 0 严格违规 · 0 循环依赖 |
| `typecheck` / `typecheck:electron` / `typecheck:electron:services` | 全部通过 |
| 改动文件 ESLint / `verify:lint:baseline` | 0 errors / 0 warnings |
| `gen:coverage` | 125 events（wired=116, reserved=9, unconfirmed=0） |
| `npm run verify`（全量 50 步） | `ALL_VERIFY_PASSED` |
| `npm run build` | 通过（`dist-electron/main.js` 1,639.98 kB、`preload.js` 6.01 kB；`dist` 主入口 488.65 kB） |
| `verify:ai:settings:window:gui` | 29/29 passed（端口 9251） |
| `verify:ai:gui` | 37/37 passed（端口 9252） |
| `verify:ai:tools:gui` | 128/128 passed（端口 9253；诊断可见「本轮注入 7.9k / 48.0k · 提示词 322 · 工具 7.6k」） |

> 环境备注：本轮 Windows 仍存在动态端口保留区间，默认 9237 / 9241 会 `bind EACCES`（Electron 报 `Cannot start http server for devtools`，非代码回归），三套 GUI 经 `TOPOMIND_*_CDP_PORT` 覆盖为 9251 / 9252 / 9253 依次单跑通过。

**仍未实施（Phase 3 后半剩余 / Phase 4）**：`workspace_instructions / skills_index / session_summary` 的真实内容来源（Instructions 指令文件、Skills 注册表与渐进披露、压缩摘要回灌）——当前装配器已预留层 id、标签与预算；统一资源模型（§5.5）已于 §11.13 落地、MCP / hooks（§5.6 feature flag 后）、Task 服务（§5.7）、Trace / 失败分类 / checkpoint 恢复（§5.8）；范围化授权键 `@room:<id>`、提交后多步手动撤销（§9 D5-A）、提交后手动撤销的逆向 op、重型工具 utilityProcess worker、`verify-critical-regressions.mts` 字面量债。

---

### 11.13 Phase 3 后半①：统一资源模型（§5.5）（2026-12-20，已完成）

把输入区原本「图片附件特例 + 文档 / 节点 / 块引用散落」收束成一层纯函数 `ResourceRef` 模型：图片、纯文本文件、文档 / 节点 / 块 / 房间 / url / 选中项 / 技能共用同一 `{ id, kind, refId, label, mime?, bytes?, storage, injection? }` 结构；发问时由渲染层按 `kind / injection` 分流——图片走 pi 官方 ImageContent 通道、纯文本文件内联进本轮外发信封、实体引用只注入定位 id 与标题；同时把 pinned 引用的一次性语义升级为随 run 冻结并接入装配器 `turn_resources` 记账。**内存载荷（`dataUrl` / `text`）全程不进 IPC / run 对象 / 事件表 / manifest**（C10），主进程只收到白名单投影后的定位元数据并在建 run 前再次校验。

**落地清单**

- **统一资源模型（新建 `src/features/ai-agent/model/resourceRefs.ts`，~430 行，纯函数不读 store / React / 磁盘）**：
  - 类型：`ResourceKind = 'image' | 'file' | 'document' | 'node' | 'block' | 'room' | 'url' | 'selection' | 'skill'`；`ResourceStorage = 'memory' | 'workspace' | 'cos'`；`ResourceInjection = 'inline_text' | 'image' | 'ref_only'`；`ResourceRef { id, kind, refId, label, mime?, bytes?, storage, injection?, dataUrl?, text? }`（`dataUrl` 仅 `kind === 'image'` 且 `data:image/` 前缀保留；`text` 仅 `kind === 'file' && injection === 'inline_text'` 保留并截到 `MAX_INLINE_FILE_CHARS`，两者发送后即丢弃）。
  - 常量：`MAX_RESOURCES=16`、`MAX_FILE_RESOURCES=4`、`MAX_RESOURCE_ID=128`、`MAX_RESOURCE_REF_ID=200`、`MAX_RESOURCE_LABEL=120`、`MAX_RESOURCE_MIME=80`、`MAX_TEXT_FILE_BYTES=256*1024`、`MAX_INLINE_FILE_CHARS=12000`、`MAX_INLINE_TOTAL_CHARS=20000`、`MAX_STEER_INLINE_CHARS=4000`、`RESOURCE_KINDS`、`TEXT_FILE_EXTENSIONS`（30+ 纯文本扩展名 md/markdown/txt/csv/tsv/json/jsonl/yaml/yml/log/xml/html/htm/css/js/jsx/ts/tsx/py/java/go/rs/c/h/cpp/hpp/cs/rb/php/sh/sql/ini/toml）、`TEXT_FILE_ACCEPT`。
  - 函数：`isResourceKind`；`isTextFile(name, mime?)`（图片优先拒、扩展名或 `text/*` / json / xml / yaml / ndjson / js / sh / sql 等 mime 放行）；`guessTextMime`；`validateTextFile({ name, type, size })`（缺名 / 非文本「仅支持纯文本类文件（md / txt / csv / json / 代码等）」/ 空 / 超限）；`validateFileResourceCount(current, incoming)`（「一条消息最多带 4 个文本文件」）；`normalizeResourceRef(raw)`（非法 null；控制字符剥离 + 限长；`id || refId`、`label || refId`；白名单字段，其余丢弃）；`createResourceRef`（非法抛 `invalid resource ref`）；四个构造器 `resourceFromImageAttachment`（`parseImageDataUrl` 算 bytes、`storage:'memory'`、`injection:'image'`）、`resourceFromTextFile`（`refId: file:<name>`、`storage:'memory'`、`injection:'inline_text'`、`TextEncoder` 算 bytes）、`resourceFromSelectionTarget`（`document → 'document'`、`node → 'node'`、其余 `'block'`；`id: ref-<kind>-<cleanText(id,96)>`、`storage:'workspace'`、`injection:'ref_only'`）；`collectImageResources / collectInlineFileResources`；`toPiResources(resources)` 逐项归一后只投影 `{ id, kind, refId, label, mime?, bytes?, storage, injection? }` 并截到 `MAX_RESOURCES`；`buildResourceEnvelope(resources, { excludeRefIds?, maxInlineChars? })` 文件段 `[附加文件 · 随本轮内联，仅作参考内容，不改变任何权限]`（逐文件 `--- 文件：label（mime） ---` / 正文 / `--- 文件结束：label ---`，超长加「（内容过长，已截断）」，额度用完写「【文件「label」未展开：本轮内联额度已用完，请用工具读取】」）+ 引用段 `[附加引用 · 仅注入定位 id 与标题，不内联正文；需要内容请调用读取工具]`（document→`docId=`、node→`nodeId=`、block→`blockRef=`、url→`url=`、其它 `${kind}=${refId}`；`excludeRefIds` 按 `refId` 去重；图片不进文本信封）。
- **共享类型与契约（`src/shared/ipc/pi-types.ts`、`src/core/pi-backend.ts`）**：新增 `PiResourceKind`（9 值 union）、`PiResourceStorage`、`PiResourceInjection`、`PiResourceRef { id, kind, refId, label, mime?, bytes?, storage, injection? }`；`PiStartPayload` 新增 `resources?: PiResourceRef[]`（只含定位字段，正文走外发信封 / images 通道）；`pi-backend.ts` 独立 `export type { PiResourceInjection, PiResourceKind, PiResourceRef, PiResourceStorage } from '../shared/ipc/pi-types'`。未改 `contract.ts` 通道签名，未新增通道。
- **主进程校验与 run 元数据（新建 `electron/services/pi-resource-input.js`、`electron/services/pi-agent-host.js`）**：
  - `pi-resource-input.js`（纯函数无 import，可被门禁 esbuild 打包真跑）：`MAX_RESOURCES=16`（与渲染层双向同源比对）；`normalizeResourceRefs(raw) → { ok: true, resources } | { ok: false, message }`：`undefined/null → 空`、非数组「资源引用格式不正确」、超量「一条消息最多带 16 个资源」、逐项校验 `kind / storage / refId / injection` 白名单并**白名单拷贝**只留 `id / kind / refId / label / mime? / bytes? / storage / injection?`（`dataUrl / text / 未知字段` 不进产物）。
  - `pi-agent-host.js`：顶部 import `normalizeResourceRefs`；`startPiRun` 在 `parseImageAttachments(data.images)` 校验后、`createRun(taskId, data, 'main')` 之前 `normalizeResourceRefs(data.resources)`（失败 `{ ok: false, code: 'invalid_config', message }`）并回写 `data.resources`；`createRun` 返回对象新增 `resources: Array.isArray(data.resources) ? data.resources : []`（delegate 恒空）。保留 `const run = createRun(taskId, data, 'main')` 字面量与 `parseImageAttachments(payload.images)` / `const parsedImages = parseImageAttachments(data.images)` / `images?: PiImageAttachment[]`。
- **上下文装配器记账（`src/features/ai-agent/model/contextAssembler.ts`）**：新增 `ContextAssemblyTurnResource { kind?, injection?, label?, text? }` 与 `ContextAssemblyTurnResourcesInput.resources?`；新增 `estimateTurnResourceTokens`（image / `injection === 'image'` → `IMAGE_RESOURCE_TOKENS` 1200；`inline_text` 或带 `text` → `estimateTokens(text)`；`ref_only` → `estimateTokens(shortText(label, 120)) + 8`）；`turn_resources` 层把过滤后的 `resources` 计入 `turnParts`，在 `attachments:${n}` 之后、`pinned:${n}` 之前追加 `resources:${n}`（满配 source 形如 `turn:selection+selection_content+attachments:1+resources:2+pinned:2`）；`turnTokens` 累加；manifest 仍只记 `source / tokens / included`，不存正文；不传 `resources / pinnedCount` 时 source 保持 `turn:selection`。
- **输入区（`src/features/ai-agent/components/AgentComposer.tsx`）**：`onSend: (text: string, resources?: ResourceRef[]) => void`；新增 `fileResources` 内存态（发送后清空）与 `readFileAsText(file)`；`acceptFiles` 重写为统一入口分流——`images`（`type.startsWith('image/')`，走原 `validateAttachmentCount / validateImageFile / readImageAsDataUrl` → `attachments`，id `img-...`）、`texts`（`!image && isTextFile`，走 `validateFileResourceCount / validateTextFile / readFileAsText` → `resourceFromTextFile({ id: 'file-...', name, mimeType, text })`）、`others`（toast「暂不支持该文件」+「目前仅支持图片与纯文本类文件（md / txt / csv / json / 代码等）」）；`onDrop` / `onPaste` 改为收全部文件交 `acceptFiles`；新增 `removeFileResource(id)`；`hasDraft` 计入 `fileResources.length`；`submit` 组装 `[...attachments.map(resourceFromImageAttachment), ...fileResources]` 并 `onSend(text, resources.length > 0 ? resources : undefined)`；新增文件 chips UI（`data-tm-ai-file-resources` / `data-tm-ai-file-resource={id}` / `data-tm-ai-file-resource-remove={id}` / 计数 `{n}/{MAX_FILE_RESOURCES}`）与隐藏 input 的 `accept` 追加 `TEXT_FILE_ACCEPT`；「+」菜单副标题改为「图片 / 纯文本文件 · 也可粘贴或拖入」（`data-tm-ai-attachment-add` 保留）。
- **发问 / 插话链路（`src/features/ai-agent/AgentPanel.parts/useAgentPanelActions.ts`、`src/features/ai-agent/AgentPanel.tsx`）**：
  - `sendText(raw, resources?)`：空文本判定放宽为 `!text && inputResources.length === 0`；发问瞬间 `pinnedResources = useAiSelectionStore.getState().pinned.map(resourceFromSelectionTarget)`（`ref_only` 随本轮冻结，`clearPinned()` 仍在其后调用）；`imageResources = collectImageResources(inputResources)` 构造 `chatImages`；`inlineFileResources = collectInlineFileResources(inputResources)`；`resourceEnvelope = buildResourceEnvelope(inputResources, { excludeRefIds: pinnedResources.map(item => item.refId) })`；`outboundText = [text, envelope, contentEnvelope, resourceEnvelope].filter(Boolean).join('\n\n')`；`assembleContext` 的 `turnResources` 增 `resources`（`{ kind, injection, label, text }`）与 `pinnedCount`；`startPiRun` 载荷 `...(inputResources.length > 0 || pinnedResources.length > 0 ? { resources: toPiResources([...inputResources, ...pinnedResources]) } : {})`。
  - `steerText(raw, resources?)`：非 streaming 回落 `sendText(text, inputResources.length > 0 ? inputResources : undefined)`；streaming 时图片走 `images`、文本文件按 `MAX_STEER_INLINE_CHARS` 构造 `inlineEnvelope` 拼进 `steerPiRun` 文本（无正文回退「（见附图）」）。
  - `AgentPanel.tsx` 的 `onSend` 透传第二参 `resources`（`isStreaming ? steerText(text, resources) : sendText(text, resources)`）。

**关键取舍**

- 内存载荷与元数据彻底分离（C10）：`dataUrl / text` 只活在渲染层本轮内存与发问瞬间的 `outboundText / images` 中；`toPiResources` 投影与主进程 `normalizeResourceRefs` 白名单拷贝形成双保险，IPC、`run` 对象、事件表、`ContextManifest` 均只见定位元数据（`verify:ai:runtime:phase3` 断言 `JSON.stringify` 不含 dataUrl / 文件正文，且对象无 `dataUrl / text` key）。
- 注入策略按类型分层而非统一内联：图片沿用 pi 官方 ImageContent（保留 4 张 / 5MB 校验与 `PiImageAttachment` 既有通道）；纯文本文件 `inline_text` 进外发信封并带显式文件边界、截断与额度耗尽提示；文档 / 节点 / 块等实体引用 `ref_only` 只给定位 id 与标题，避免大文档全文常驻上下文而改由模型按需调工具读取；二进制 / PDF 在输入区明确拒收并 toast，不在 Phase 3 默默降级。
- pinned 语义从「发后丢弃」升级为「发问瞬间冻结」：一次性 `clearPinned()` 仍保留在发问之后，但引用先映射为 `ref_only` 并进入 `turn_resources` 与 `startPiRun.resources`；`excludeRefIds` 保证与选中内容信封重复的文档不二次注入。
- 同源常量与纯函数可测：`resourceRefs.ts` 与 `pi-resource-input.js` 均不依赖 Electron / React / 磁盘，可被门禁 esbuild 打包直接真跑；`MAX_RESOURCES` 两边双向比对，避免渲染层与主进程限数漂移。
- 兼容边界不破坏：`onSend` 第二参可选，旧调用方与既有契约字面量（`data-tm-ai-attachment-add` / `data-tm-ai-attachments` / `onPaste` / 无 `localStorage` / `parseImageAttachments(...)` / `const run = createRun(taskId, data, 'main')`）全部保持；新增常量与类型集中定义，未扩散特例。

**门禁与测试**

- `scripts/verify-ai-runtime-phase3.mjs` 由 6 扩到 8 checks，新增：
  - 第 7 条「统一资源模型真跑：构造器 / 校验 / 外发信封 / 元数据投影不含正文」——`isTextFile / validateTextFile / validateFileResourceCount` 边界；`resourceFromImageAttachment`（bytes=3、`injection:'image'`）；`resourceFromTextFile`（推断 `text/markdown`、超长截到 12000）；`resourceFromSelectionTarget`（document / node / block）；`buildResourceEnvelope` 文件段格式、`excludeRefIds` 去重、图片 `data:` 不进信封、`maxInlineChars:30` 时截断与「未展开：本轮内联额度已用完」且不展开第二个文件正文；`toPiResources` JSON 不含 dataUrl / 文件正文且无 `dataUrl / text` key；`normalizeResourceRef` 非法 / 控制字符剥离；主进程 `MAX_RESOURCES` 同源、非法 kind / storage / 空 refId / 超量拒绝、剥离 `dataUrl / SECRET_BODY` 且键集合恰为 `['bytes','id','injection','kind','label','mime','refId','storage']`。
  - 第 8 条「资源模型接线：输入区 / 发问链路 / 装配器记账 / 主进程校验（静态 + 真跑）」——类型与重导出（`PiResourceKind` 9 值、`PiResourceRef`、`resources?: PiResourceRef[]`）、composer 接线（`.map(resourceFromImageAttachment)`、`resourceFromTextFile(`、`data-tm-ai-file-resources`、`onSend(text, resources.length > 0 ? resources : undefined)`、`isTextFile(`、`TEXT_FILE_ACCEPT`）、面板 / actions 接线（`sendText(text, resources)`、`buildResourceEnvelope(`、`.map(resourceFromSelectionTarget)`、`toPiResources([...inputResources, ...pinnedResources])`、`pinnedCount: pinnedResources.length`、`turnId: baseTaskId`、`contextManifest: assembled.manifest`）、host 接线（import、`normalizeResourceRefs(data.resources)` 早于 `createRun(taskId, data, 'main')`、`resources: Array.isArray(data.resources) ? data.resources : [],`）；`assembleContext` 真跑 `turnResources: { selectionEnvelope, pinnedCount: 2, resources: [inline file, ref_only doc] }` 断言 `layer.source === 'turn:selection+resources:2+pinned:2'`、tokens > 0、`!JSON.stringify(manifest).includes(secret)`（正文不进 manifest），不传 resources / pinnedCount 时 source 仍 `'turn:selection'`。
- 既有门禁全部保持通过：`verify:ai:runtime:phase0` 13 / `phase1` 17 / `phase2` 19 checks；`verify:contracts` 228 checks；`verify:ipc:contracts` 15 checks；`verify:arch:boundaries` 严格违规 0 · 循环依赖 0；`verify:lint:baseline` 0 errors / 0 warnings。
- 新增 `src/features/ai-agent/model/resourceRefs.ts`，已运行 `npm run gen:coverage` 刷新 `docs/design/event-coverage.md`（125 events：wired=116 / reserved=9 / unconfirmed=0；多产生点事件 58 → 59，`ai.patch_commit` 1 → 3 等计数变化来自工作区既有未提交代码的再生结果）。
- 新增/修改 `electron/services/pi-resource-input.js` 无需改 `gen:ipc`（未改 `contract.ts` 通道）；`pi-types.ts` 为纯类型增量，`gen:ipc` 未变通道。

**验收数据（2026-12-20）**

| 门禁 / 冒烟 | 结果 |
| --- | --- |
| `typecheck` / `typecheck:electron` / `typecheck:electron:services` | 全部通过 |
| 改动文件 ESLint / `verify:lint:baseline` | 0 errors / 0 warnings |
| `verify:ai:runtime:phase3` | 8 checks passed |
| `verify:ai:runtime:phase0` / `phase1` / `phase2` | 13 / 17 / 19 checks passed |
| `verify:contracts` | 228 checks passed |
| `verify:ipc:contracts` / `verify:arch:boundaries` | 15 checks / 通过（严格违规 0 · 循环依赖 0） |
| `gen:coverage` | 125 events（wired=116 / reserved=9 / unconfirmed=0） |
| `npm run verify`（全量 50 步） | `ALL_VERIFY_PASSED` |
| `npm run build` | 通过（`dist-electron/main.js` 1,642.09 kB、`preload.js` 6.01 kB） |
| `verify:ai:composer:gui` | 30/30 passed（端口 9258） |
| `verify:ai:gui` | 37/37 passed（端口 9252） |
| `verify:ai:tools:gui` | 128/128 passed（端口 9253；诊断「本轮注入 7.9k / 48.0k · 提示词 322 · 工具 7.6k」） |
| `verify:ai:settings:window:gui` | 29/29 passed（端口 9251） |

**仍未实施（Phase 3 后半剩余 / Phase 4）**：`workspace_instructions / skills_index / session_summary` 的真实内容来源（Instructions 指令文件 + 设置页用户级补充、Skills 注册表与渐进披露、压缩摘要回灌）；MCP / hooks（feature flag 后）；Task 服务（§5.7）、Trace / 失败分类 / checkpoint 恢复（§5.8）；范围化授权键 `@room:<id>`、提交后多步手动撤销（§9 D5-A）、重型工具 utilityProcess worker、`verify-critical-regressions.mts` 字面量债。二进制 / PDF 资源入上下文与更多 `ResourceKind`（room / url / selection / skill）的输入区入口留待后续按需开放。

### 11.14 Phase 3 后半②：Instructions + Skills（§5.6 低风险部分）（2026-12-20，已完成）

把装配器里 `workspace_instructions / skills_index / session_summary` 三层从 `not_configured` 占位接到真实来源：按 §9 D7-A 保持 pi 官方自动发现关闭（`noSkills: true` / `noContextFiles: true`），但指令候选发现、技能发现与同名覆盖、frontmatter 解析、去 frontmatter、压缩摘要 entry 全部复用 `@earendil-works/pi-coding-agent`（1.7.0）官方导出，只叠加 TopoMind 的受控目录边界与上限；技能走「索引只披露元数据 + `skill.read` 按需读正文」的渐进披露；设置页支持编辑用户级全局指令；工具集版本升到 v2 迁移补 `skill.read`。

**落地清单**

- **主进程受控资产服务（新建 `electron/services/pi-context-assets.js`，纯函数 + node fs，不 import electron / React，可被门禁打包真跑）**：
  - 常量 `ASSET_LIMITS = { maxInstructionChars: 8000, maxSkillContentChars: 9000, maxSkillResourceChars: 9000, maxSkillResourceBytes: 256 * 1024, maxSkillResources: 40 }`；`fingerprintText`（FNV-1a 32 位 hex，`'' → '811c9dc5'`，只做版本哈希不作安全用途）；`resolveAssetDirs(workDir, agentDir)` → `{ workDir, agentDir, workspaceSkillsDir: <workDir>/.topomind/ai/skills, userSkillsDir: <agentDir>/skills, userInstructionsPath: <agentDir>/AGENTS.md }`（参数可选）。
  - `loadInstructions(sdk, { workDir, agentDir })`：复用官方 `loadProjectContextFiles({ cwd: workDir, agentDir })`（候选 `AGENTS.override.md / AGENTS.md / AGENTS.MD / CLAUDE.md / CLAUDE.MD` + BOM 清理），但 `pick` 只保留 `dirname(resolve(file.path)) === workDir / agentDir` 的直属文件（不继承祖先目录）；工作区段在前 `## 工作区指令（<filename>）`、用户段 `## 用户全局指令`；原始拼接超 8000 字符截断并追加 `…（指令过长，已截断）`、`truncated: true`；`hash = fingerprintText(rawText + '\u0000' + files scope:fileName 列表)`；返回 `{ text, hash, workspaceText, userText, files: [{ scope, fileName, chars }], truncated }`，空目录返回 `text: '' / files: []`。
  - `loadSkillRegistry(sdk, { workDir, agentDir })`：`skillPaths = [workspaceSkillsDir, userSkillsDir]`，调官方 `loadSkills({ cwd, agentDir, skillPaths, includeDefaults: false })` 做发现、frontmatter `description` 校验、name 缺省取父目录名、同名先发现者胜（工作区覆盖用户级）与诊断；再用官方 `parseFrontmatter` 读扩展字段 `trigger / triggers`（字符串或数组按「、」连接，≤120）与 `allowed-tools / allowedTools`（拆分去重 ≤16），补 `scope`（`isPathWithin(workspaceSkillsDir, filePath)`）与 `disableModelInvocation`；诊断截到 40 条 `{ type, message, path? }`；返回 `{ skills, diagnostics }`。
  - `readSkillAsset(sdk, skills, name, resourcePath?)`：技能名需 `/^[a-z0-9-]+$/`（否则 `skill_invalid_name`）；未找到 `skill_not_found`；无 `path` 时读 `SKILL.md` 并用官方 `stripFrontmatter` 去 frontmatter、trim、截到 9000 字符（`…（内容过长，已截断）`），附 `resources` 路径列表（技能目录深度 ≤3、排除点文件 / `node_modules` / `SKILL.md`、最多 40 项）；有 `path` 时拒绝绝对路径（`/`、`\`、`C:`）与越界，并用 `realpathSync` 二次校验防 symlink 逃逸，只读普通文件，>256KB → `skill_resource_too_large`，含 `\u0000` → `skill_resource_invalid`，缺失 → `skill_resource_not_found`，文本截到 9000 字符；成功返回 `{ ok: true, name, scope, description, allowedTools?, path?, content, truncated, resources? }`。
  - `writeUserInstructions(agentDir, text)`：CRLF→LF、截 8000、`mkdirSync(recursive)`、临时文件 `<AGENTS.md>.tmp-<pid>-<ts36>` + `renameSync` 原子写 `<agentDir>/AGENTS.md`；空内容写空文件；`agentDir` 为空 → `instructions_dir_unavailable`；成功返回 `{ ok: true, chars, truncated }`。
- **宿主接线（`electron/services/pi-agent-host.js`）**：
  - `buildResourceLoader` 两处（主会话 / 检视）保持 `noSkills: true` / `noContextFiles: true` 字面量，新增 `additionalSkillPaths: [assetDirs.workspaceSkillsDir, assetDirs.userSkillsDir]`（官方 `/skill:<name>` 与 `skill.read` 解析同一份受控目录，顺序即覆盖优先级）。
  - `readSessionSummary(sdk, sessionId)`：经 `host.sessionStore.getSessionManager(id)` 取 `entries`，复用官方 `getLatestCompactionEntry(entries)`，`summary` 非空返回 `{ text, hash: fingerprintText(text), tokensBefore? }`；无会话 / 无 SDK 导出 / 异常返回 `null`。
  - `getPiContextAssets(sessionId)`：`loadInstructions + loadSkillRegistry + readSessionSummary`，技能只投影 `{ name, description, trigger?, scope, disableModelInvocation }`（不回传正文 / `filePath` / `baseDir`）；引擎未就绪 → `{ ok: false, code: 'engine_unavailable', instructions: emptyInstructionsSnapshot(), skills: [], sessionSummary: null }`，异常 → `code: 'assets_unavailable'`（C10：不写日志、不落 manifest 正文）。
  - `setPiUserInstructions(text)`：调 `writeUserInstructions(getAgentDir(), text 截 8000)` 后重读 `loadInstructions` 返回最新快照；失败返回 `{ ok: false, code, message }`。
  - `attachToolRuntime` 在 `createRuntime({ roomPath, workspaceContext, readSkill })` 注入 `readSkill: (name, resourcePath) => readSkillForRun(run, name, resourcePath)`；`readSkillForRun` 每次调用重新 `loadSdk + loadSkillRegistry + readSkillAsset`（会话中改 `SKILL.md` 立即生效），异常收敛为 `skill_read_failed`。
  - `getAgentDir()` 仍为 `<userData>/pi-agent`（用户级 `AGENTS.md` 落 `<userData>/pi-agent/AGENTS.md`，用户级技能在 `<userData>/pi-agent/skills`）。
- **IPC 契约与类型（`src/shared/ipc/contract.ts`、`src/shared/ipc/pi-types.ts`、`src/core/pi-backend.ts`、`electron/ipc/pi.js`）**：
  - 新增 invoke 通道 `pi:context:assets`（`args: [sessionId?: string]` → `PiContextAssetsResult`）与 `pi:context:user-instructions:set`（`args: [text: string]` → `PiContextUserInstructionsResult`）；`pi.js` 两 handler 直委托宿主；契约 invoke 121 → 123（`pi:*` 29 个），已跑 `npm run gen:ipc`（`channels.generated.js` 4,026 字节）。
  - `pi-types.ts` 新增 `PiContextAssetScope`、`PiContextInstructionFile`、`PiContextInstructionsSnapshot`、`PiContextSkillItem`、`PiContextSessionSummary`、`PiContextAssetsResult`、`PiContextUserInstructionsResult`；`pi-backend.ts` 新增 `getPiContextAssets(sessionId?)`、`setPiUserInstructions(text)` 并重导出相关类型。
- **能力与工具集 v2**：
  - `tools/capabilityRegistry.ts` 新增第 24 项能力 `skill.read`（`kind: 'read'`、`risk: 'low'`、`execution: 'runtime'`、`disclosure: 'always'`、`defaultPermission: 'allow'`，参数 `name` 必填 + `path?` 可选）；派生计数：`CAPABILITIES 24 / wired 21 / never 3`、`SUB_AGENT_TOOL_IDS 8`（含 `skill.read`）、`READ_TOOL_IDS 9`、`DEFAULT/ALLOWED_TOOL_IDS 21`。
  - `tools/toolTypes.ts` 新增 `ToolSkillPort` 与 `ToolRuntime.skills?`；`tools/toolHandlers.ts` 注册 `READ_HANDLERS['skill.read']`（`runtime.skills.read(name, path?)`，无端口 `skill_unavailable`；返回 `{ name, scope, description, allowedTools?, truncated?, content, resources }`，资源只回路径列表）。
  - `electron/services/pi-workspace-port.js` 的 `createRuntime` 支持可选 `readSkill` 端口（非函数时不挂 `skills`）；已跑 `npm run gen:agent-runtime`（150,966 字节）。
  - `electron/services/ai-agent-store.js`：`TOOL_SET_VERSION = 2`、`TOOL_SET_ADDITIONS[2] = ['skill.read']`；旧配置（无版本 / v1）迁移自动补齐，用户手动关闭不重开，v2 幂等。
- **装配器与渲染层投影**：
  - `model/contextAssembler.ts`：`ContextAssemblyInput` 新增 `workspaceInstructionsSource / skillsSource / sessionSummarySource / sessionSummaryInPrompt`；`skills_index` 的 `buildSkillsText` 首行加渐进披露指引「以下技能只在任务匹配时启用；需要时先用 skill.read 按技能名读取完整说明，再按说明工作：」，条目 `- name：description（触发：trigger）`；`source` 缺省保持旧字面量（`workspace:instructions / skills:index / session:summary`）；`workspaceInstructions` / `skillsIndex` 传空串 / 空数组 → `empty`，未传 → `not_configured`；`sessionSummaryInPrompt === false` 时 `session_summary` 仍 included 进 manifest 但不拼入 `systemPrompt`。
  - 新建 `model/contextAssets.ts`（纯函数）：`assembleAssetFields(assets: unknown): AssembledAssetFields` —— `ok !== true` / 非对象 → `{}`；`instructions` → `workspaceInstructions = text`、`workspaceInstructionsSource = workspace:instructions@<hash>`；`skills` 过滤 `disableModelInvocation === true` 与空名，只留 `{ name, description, trigger? }`；`sessionSummary` 非空 → `sessionSummary` + `sessionSummarySource = session:compaction@<hash>` 且 `sessionSummaryInPrompt = false`。
  - `AgentPanel.parts/useAgentPanelActions.ts`：发问（`sendText`）与上下文检视（`buildContextPayload`）两处均 `const contextAssets = await getPiContextAssets(sessionId).catch(() => null)` + `assembleAssetFields(contextAssets)`，展开 `...assetFields` 进 `assembleContext`（两处同源，失败不阻断发问）。
  - `features/settings/AiSettingsSection.tsx`：新增用户级全局指令编辑区（`data-tm-ai-user-instructions / -input / -save / -reset / -count`），挂载拉取 `getPiContextAssets()` 回读 `instructions.userText`，textarea `maxLength 8000`、实时字数；按钮「写入用户级指令」（刻意避开「保存」前缀，避免与本页模型保存按钮的 `clickButton(..., '保存')` 前缀匹配冲突）与「还原」；保存调 `setPiUserInstructions` 并即时刷新快照与提示（截断 / 失败）。

**关键取舍**

- 官方组件优先：候选文件名表、BOM 清理、技能发现与同名覆盖、frontmatter 解析与去 frontmatter、压缩摘要投影全部走 SDK 导出，只在其上叠加 TopoMind 的受控目录过滤 / 上限 / 错误码；不重写 YAML、不复制技能扫描器。
- 自动发现保持显式关闭：仍用 `noSkills: true` / `noContextFiles: true`，受控目录经 `additionalSkillPaths` 与 `loadSkillRegistry` 进入，避免扫描 `~/.agents` / `.pi` / 项目 `.pi` 造成越权与不可控提示注入；工作区级优先于用户级，祖先目录指令不继承。
- 渐进披露 + 最小权限：`skills_index` 只放元数据与取用指引，正文 / 资源经 `skill.read` 按需读；`skill.read` 是只读 allow 能力，子 Agent 子集也随之扩到 8 个；资源读取限制在技能目录内并做 realpath / 二进制 / 大小 / 截断检查，v1 不执行脚本与 hooks。
- `session_summary` 只记账不重复注入：pi 已把 compaction summary 投影进会话上下文，装配器仅把快照作为 manifest 层（`included`、tokens、带哈希 source）用于占用条与可解释性，避免双倍 token。
- 无资产也能发问：`getPiContextAssets` 任意失败 / 引擎未就绪返回 `ok: false`，`assembleAssetFields` 收敛 `{}`，三层退回 `not_configured`，行为与 v0.12 前一致。

**门禁与测试**

- `scripts/verify-ai-runtime-phase3.mjs` 由 8 扩到 14 checks，新增 6 条：① 指令资产真跑（官方 `loadProjectContextFiles`，直属过滤 / override 优先 / 工作区在前 / 截断 / 指纹稳定与变化）；② 技能注册表真跑（官方 `loadSkills`，工作区覆盖用户级 / `trigger` 数组 / `allowed-tools` / 缺 name 取目录名 / `disable-model-invocation` / 缺 description 诊断）；③ 技能读取真跑（正文去 frontmatter / 相对资源 / 越界与 symlink / 二进制 / 超大 / 截断）；④ 用户级指令原子写与回读；⑤ 装配器与投影真跑（资产字段映射 / `sessionSummaryInPrompt: false` 不重复注入 / empty vs not_configured / 旧口径兼容）；⑥ 接线静态（契约两通道、`pi.js` 两 handler、types 5 类型、host 字面量与 `additionalSkillPaths`、assets 复用官方函数、`skill.read` 能力与 handler、工具集 v2、两处装配点、设置页 data 属性）。
- `scripts/verify-ai-runtime-phase2.mjs`（19 checks）：计数改 24 能力 / 21 wired / 8 子 Agent；设置页 import 断言改为多行兼容（`} from '@/core/pi-backend'` + 三个函数名）。
- `scripts/verify-ai-agent-contracts.mts`（228 → 229 checks）：§6.1 目录 24 个工具 id、21 wired / 3 never、默认开放 21、子调用 8、`TOOL_SET_VERSION = 2`；迁移用例改为三组（老配置补 v1+v2、v1→v2 只补 `skill.read`、v2 幂等不重开已关工具），新增 1 条 `v1 → v2` 迁移 check。
- `scripts/verify-ai-settings-window-gui.mjs`（29 → 32 checks）：新增 3 条（初始回读空 / 输入更新字数与按钮状态 / 保存写盘 `<PROFILE>/pi-agent/AGENTS.md` 且回读快照一致、hash 8 位 hex）。
- `scripts/verify-ai-agent-tools-gui.mjs`：子 Agent 夹具只读工具子集断言从写死 2 个改为从真源推导（夹具声明只读工具 + `TOOL_SET_ADDITIONS` 中注册表 `kind: 'read' && defaultPermission: 'allow'` 的新增，剔除调度元工具；实际 3 个 `graph_read / skill_read / workspace_getContext`）；`verify-ai-agent-gui.mjs` 头注释计数更新（24 项 / 21 已接入）。
- 新增 `src/features/ai-agent/model/contextAssets.ts`，已跑 `npm run gen:coverage`（125 events：wired=116 / reserved=9）与 `npm run gen:ipc`、`npm run gen:agent-runtime`。

**验收数据（2026-12-20）**

| 门禁 / 冒烟 | 结果 |
| --- | --- |
| `typecheck` / `typecheck:electron` / `typecheck:electron:services` | 全部通过 |
| 改动文件 ESLint / `verify:lint:baseline` | 0 errors / 0 warnings |
| `verify:ai:runtime:phase3` | 14 checks passed |
| `verify:ai:runtime:phase0` / `phase1` / `phase2` | 13 / 17 / 19 checks passed |
| `verify:contracts` | 229 checks passed |
| `verify:ipc:contracts` / `verify:arch:boundaries` | 15 checks / 通过（严格违规 0 · 循环依赖 0） |
| `gen:coverage` | 125 events（wired=116 / reserved=9 / unconfirmed=0） |
| `npm run verify`（全量 50 步） | `ALL_VERIFY_PASSED`（脚本调整后复跑） |
| `npm run build` | 通过（`dist-electron/main.js` 1,656.58 kB、`preload.js` 6.06 kB） |
| `verify:ai:composer:gui` | 30/30 passed（端口 9258） |
| `verify:ai:gui` | 37/37 passed（端口 9252） |
| `verify:ai:tools:gui` | 128/128 passed（端口 9253） |
| `verify:ai:settings:window:gui` | 32/32 passed（端口 9251） |

**仍未实施**：MCP / hooks（feature flag 后）；官方 `/skill:<name>` 调用与 `context` 钩子叠加的实验验证；知识库级技能作用域（当前仅工作区 / 用户两级）；技能 `allowed-tools` 的硬裁剪（v1 仅随正文提示模型）；Phase 4 其余（Trace 四级 span、字面量断言批量迁移、行为回归套件、后台任务 / fork 隔离；Task 服务 §5.7 与失败分类 / 最小 checkpoint 恢复已于 v0.14 落地，见 §11.15）；范围化授权键 `@room:<id>`、提交后多步手动撤销（§9 D5-A）、重型工具 utilityProcess worker、二进制 / PDF 资源输入、`verify-critical-regressions.mts` 字面量债。

### 11.15 Phase 4 ①：Task 服务（§5.7）+ 失败分类 / 最小 checkpoint 恢复（§5.8）（2026-12-20，已完成）

按「先 1:1 兼容承接现有委托语义、不发散」落地 Phase 4 最核心的两块：① Task 服务取代 `agentDelegation.ts` 的模块级并发 / 预算 / 取消状态，仍只承接现有只读子智能体委托（后台任务与 `fork` 隔离留待后续）；② 失败分类枚举 + 诊断标签 + 最小 checkpoint 恢复投影贯穿主进程 RunStore / 宿主 / 渲染层，Trace 四级 span 与字面量断言批量迁移明确留待后续。

**落地清单**

- **失败分类单一真源（新建 `src/features/ai-agent/model/failureClass.ts`，纯函数）**：
  - 七分类 `FAILURE_CLASSES = ['provider_error', 'timeout', 'length_truncated', 'tool_error', 'approval_denied', 'cancelled', 'engine_unavailable']`、中文标签 `FAILURE_CLASS_LABELS`（模型服务异常 / 响应超时 / 输出被截断 / 工具执行失败 / 审批未通过 / 已取消 / AI 引擎不可用）、重试策略 `FAILURE_RETRY_POLICY`（`provider_error / timeout / tool_error → retryable`；`length_truncated → degrade`；`approval_denied / cancelled / engine_unavailable → non_retryable`）。
  - `CODE_FAILURE_CLASS` 覆盖既有错误码（`network / rate_limit / bad_response / busy → provider_error`；`timeout → timeout`；`length_truncated → length_truncated`；`tool_* / commit_failed / workspace_unavailable / skill_read_failed → tool_error`；`approval_* / policy_denied / discarded / delegate_not_allowed / delegate_target_invalid / delegate_budget_exceeded → approval_denied`；`cancelled / aborted / interrupted / delegate_cancelled → cancelled`；`engine_unavailable / delegate_unavailable / delegate_config_unavailable / assets_unavailable / no_key / invalid_config / unsupported_provider / key_storage_unavailable → engine_unavailable`）。
  - `classifyFailure(code)`：空 / 未知 → `provider_error`；`delegate_<inner>` 剥前缀递归（`delegate_failed / delegate_error → tool_error`）；`tool_*` → `tool_error`；大小写不敏感。`isFailureClass / normalizeFailureClass / retryPolicyOf`（非法 → `non_retryable`）/ `failureClassLabel`（非法 → `未知错误`）。
  - `scripts/gen-agent-runtime.mts` 的 `REEXPORT` 末尾追加失败分类导出行，`npm run gen:agent-runtime` 重新生成 `electron/agent-runtime.generated.js`（150,966 → **154,380 字节**）。
- **Task 服务（新建 `src/features/ai-agent/model/agentTaskService.ts`，纯逻辑）**：
  - `createTaskService(options)`：`maxParallel`（默认 3）/ `maxPerParent`（默认 4）/ `maxArchived`（默认 20）/ `idPrefix`；返回 `list / get / activeTaskIds / activeCount / queuedCount / budgetUsed / budgetExhausted / consumeBudget / resetBudget / create / acquireSlot / releaseSlot / finish / cancel / cancelAll / onCancel / subscribe`。
  - 状态机 `queued → running → succeeded | failed | cancelled`，终态不可覆盖；每主任务预算计数与耗尽判定；取消树 BFS 收集目标与全部后代，仅非终态置 `cancelled` 并触发 `onCancel`；等待队列带 `taskId`，`cancel()` 经 `dropWaiter(taskId)` 即刻移出排队并 resolve，`releaseSlot()` 经 `wakeNextWaiter()` 唤醒下一个未取消的排队任务；`finish` 归档后只修剪终态至最近 `maxArchived` 条；生命周期事件 `task_queued / task_started / task_succeeded / task_failed / task_cancelled` 经 `subscribe` 广播。
  - `TaskRecord` 投影字段：`id / status / parentTaskId / parentRunId / summary? / agentId / goal / tools / modelId? / maxRounds / isolation: 'in_memory' | 'fork' / budgetMs? / createdAt / startedAt? / finishedAt? / elapsedMs? / rounds? / toolIds? / failureClass? / code? / error?`（与 `src/shared/ipc/pi-types.ts` 的 `AiTaskRecord` 对齐）；`AiTaskStatus`、`AiFailureClass`、`AiFailureRetryPolicy` 类型同步进 `pi-types.ts` 并由 `core/pi-backend.ts` 重导出。
- **委托层 1:1 兼容承接（重写 `src/features/ai-agent/model/agentDelegation.ts`）**：
  - 删除模块级 `waiters / running / budget / sequence / activeSubTasks / withSlot`，改为单例 `delegationTasks = createTaskService({ maxParallel: MAX_PARALLEL_DELEGATIONS, maxPerParent: MAX_DELEGATIONS_PER_TASK, idPrefix: 'ai-sub-' })`；`resetDelegationBudget / abortAllDelegations` 改调 `resetBudget / cancelAll`，`onCancel(taskId, cb)` 回调里 `abortPiRun(id)` + `clearPiToolOverride(id)`。
  - 委托路径：`resolveSubAgent` 失败不建任务；`consumeBudget()` 耗尽返 `delegate_budget_exceeded`（`approval_denied`）；`create({ agentId, goal, tools, modelId, maxRounds, budget: { ms: SUB_TIMEOUT_MS }, isolation: 'in_memory' })` → `acquireSlot(taskId)` 被取消返 `delegate_cancelled`（`cancelled`）→ `onCancel` 注册 → `registerPiToolOverride(taskId, subRuntime, allowedIds)` → `runPiDelegate({ taskId, ... })`；45s 超时 `abortPiRun(taskId)` + `settleFailure(..., 'delegate_timeout', ...)`；`!outcome.ok` → `delegate_${outcome.code}`；任务已取消 → `delegate_cancelled`；成功 `finish(taskId, { status: 'succeeded', summary, rounds, toolIds })`；`catch` → `delegate_failed`；`finally` `clearTimeout` + `clearPiToolOverride(taskId)` + `releaseSlot(taskId)`。
  - 保留全部锁定字面量与安全边界：并发 3 / 预算 4 / 子任务超时 45s、只读白名单 `SUB_AGENT_TOOL_IDS`、子 runtime 不挂 delegate、非 orchestrator 拒绝、模型路由、`delegate_not_allowed / delegate_target_invalid / delegate_budget_exceeded` 错误码、渲染层回退 per-task override。
  - `AgentDelegateResult`（`tools/toolTypes.ts`）增 `taskId? / status? / failureClass?`（联合字面量内联，避免 tools 层反向依赖）；`piToolEndpoint` 的 `delegation` 事件载荷补 `taskId / status / failureClass / code / parentTaskId`（仍走既有 `delegation` 白名单事件）；`DelegationCard` 只读投影增状态徽标 `data-tm-ai-delegation-status`、`· 任务 <id>`、`· <分类中文标签>` 与失败 `data-tm-ai-delegation-cancelled` 提示，保留原有 `data-tm-ai-delegation*` 属性、耗时与模型文案。
- **主进程失败分类与最小 checkpoint 恢复（`electron/services/pi-agent-host.js`、`electron/services/ai-run-store.js`）**：
  - 宿主 `emitError` 先 `classifyFailure(code)` 再把 `failureClass` 写进 `error` 事件并 `finishRunRecord(run, 'failed', undefined, { errorCode, errorMessage, failureClass })`；`finishRunRecord` 透传 `extra.failureClass` 给 `recordRunFinish`。
  - `recordRunFinish` 在 `run_failed / run_aborted` 的 payload 追加 `failureClass`（优先入参归一化值，否则 `classifyFailure(errorCode || (status === 'aborted' ? 'cancelled' : ''))`），`settled` 不写；`markInterruptedRuns` 的 `run_failed` payload 追加 `failureClass: classifyFailure('interrupted')`（= `cancelled`）。**不新增表、不改 `SCHEMA_VERSION`**，`runs[].failureClass` 与 `recovery` 完全由现有事件 / run 行派生，旧数据缺字段安全回退。
  - `sessionView` 新增：`blank` 对象带 `recovery: null`；`runs[].failureClass`（非 `failed / aborted` 不填）；`recovery` 仅当最后一个 run 为 `failed / aborted` 时计算 `{ runId, status, failureClass, completedSteps, pendingApprovals, pendingProposalRequestId?, resumable, message }` —— `completedSteps` 为时间线中已完成条目数（`kind !== 'tool' || status !== 'running'`）、`pendingApprovals` 统计本 run 未决审批、`pendingProposalRequestId` 取本 run 待审提案、`resumable = retryPolicy !== 'non_retryable' || pendingApprovals > 0 || Boolean(pendingProposalRequestId)`、`message` 按 `interrupted`（应用重启，上次运行已中断）/ 有待确认提案（上次运行未完成，仍有待确认的变更建议）/ 默认（上次运行失败：<分类中文标签>）；`AiSessionRecovery` 类型在 `pi-types.ts`，`AiSessionView.recovery?: AiSessionRecovery | null`。
- **渲染层投影与展示**：
  - `agentSessionStore`：新增 state `recovery: AiSessionRecovery | null`、`clearRecovery()`、`error.failureClass?: AiFailureClass`、`fail(code, message, taskId?, failureClass?)`（缺省 `classifyFailure(code)`）；`hydrate` 在 `contextManifest` 之后恢复 `recovery: view?.recovery ?? null`（不进入被 phase2 锁定的区间）、`startAssistant` 复位、`clearSession` 清空。
  - `piEventAdapter` 的 `error` 分支透传 `event.failureClass` 给 `store.fail(...)`；`AgentPanel` 错误条追加 `data-tm-ai-error / -error-class / -error-message` 并用 `failureClassLabel` 前缀分类；新增恢复提示条 `data-tm-ai-recovery / -class / -run / -steps / -pending / -resumable / -text / -dismiss`（`resumable` 显示「可重试继续」否则「需重新发起」，支持未决审批 / 待确认提案计数与关闭 `clearRecovery()`）；样式只用 `TM_UI / 语义 token`。
- **门禁与测试**：
  - 新建 `scripts/verify-ai-runtime-phase4.mjs`（12 checks）：① 生成物逐字一致 + 导出分类符号 + `gen-agent-runtime.mts` 含 `model/failureClass`；② 失败分类矩阵（枚举 / 标签 / 策略 / 全错误码映射 / `delegate_*` / 未知 / 渲染层与生成物口径一致）；③ Task 服务状态机与事件序列、终态不可覆盖；④ 并发槽与等待队列（第 4 个排队、`releaseSlot` 唤醒、`maxParallel: 1` 下排队取消即刻退出）；⑤ 预算耗尽 / 重置 / 快照不被外部篡改；⑥ 失败分类与取消树（显式 `failureClass` 优先、父→子→孙级联各触发一次 `onCancel`、无关任务不受影响、幂等、`cancelAll`）；⑦ 归档修剪只裁终态；⑧ 委托层 1:1 静态契约（无 `withSlot`、无模块级 `running / budget / sequence`、子 runtime 无 delegate、全部锁定字面量与卡片投影）；⑨ 主进程静态契约（宿主 `classifyFailure` / 事件 payload、run store `normalizeFailureClass / failureClassOfRun / recovery:`、`CLIENT_EVENT_TYPES` 不含 `task_queued`）；⑩ RunStore 投影真跑（`recovery` null / failed / aborted / 显式分类透传 / 后续 settled 清空且历史保留）；⑪ 中断恢复真跑（`savePatchProposal` + `proposal_created` → `markInterruptedRuns` 保留提案 → `recovery.pendingProposalRequestId / pendingApprovals / resumable: true` → `deleteSession` 后 null）；⑫ 渲染层静态 + `agentSessionStore` 真跑（hydrate / clearRecovery / clearSession / `fail` 分类缺省与显式优先）。
  - `package.json` 新增 `verify:ai:runtime:phase4`，`scripts/verify-all.mjs` 在 phase3 之后插入（**50 → 51 步**）。
  - `scripts/gen-event-coverage.mts` 的 `EXCLUDED` 追加 `'electron/agent-runtime.generated.js'`（避免生成物中的字面量被重复计为第二产生点），重跑 `npm run gen:coverage`（仍 125 events：wired=116 / reserved=9 / unconfirmed=0）。
  - `scripts/verify-ai-settings-window-gui.mjs` 的 `setupWorkDir` 清理测试 `PROFILE` 目录（上一轮写入的 `<profile>/pi-agent/AGENTS.md` 会让「初始为空」断言假红）。
  - `scripts/verify-ai-runtime-phase0 / 1 / 2 / 3`、`verify:contracts`（229 checks）与 `verify:ipc:contracts`（15 checks）无需改动全部通过。

**关键取舍**

- 先 1:1 兼容、不发散：Task 服务只承接现有只读子智能体委托的并发 / 预算 / 取消 / 归档，不引入后台任务调度与 `fork` 隔离；`agentDelegation.ts` 对外签名与事件载荷保持兼容，只增字段不改语义，委托 GUI 断言不改即通过。
- 不新增表、不改 schema：失败分类与恢复投影全部由既有 `ai_runs / ai_run_events / ai_approvals / ai_patch_proposals` 派生，避免 schema v3 迁移风险，也让旧库 / 旧事件自然回退；`runs[].failureClass` 与 `recovery` 只记元数据，不写正文。
- 单一真源：失败分类只在 `model/failureClass.ts` 定义，主进程经生成物消费；`Task` 类型 `AiTaskRecord / AiTaskStatus` 进共享 `pi-types.ts`，`toolTypes.ts` 内联联合字面量避免 tools 层反向依赖。
- 恢复语义保守：只在最后一个 run 为 `failed / aborted` 时给出 `recovery`；`resumable` 需重试策略允许或有未决审批 / 待审提案；`markInterruptedRuns` 保留提案与审批交集，恢复条提示「应用重启，上次运行已中断」。
- 测试隔离：phase4 门禁中失败分类用独立 `createTaskService()` 实例验证，避免与并发槽测试互占；取消树实例只对前三个任务 `acquireSlot`，第四个保持 `queued` 供 `cancelAll` 验证。

**验收数据（2026-12-20）**

| 门禁 / 冒烟 | 结果 |
| --- | --- |
| `typecheck` / `typecheck:electron` / `typecheck:electron:services` | 全部通过 |
| 改动文件 ESLint / `verify:lint:baseline` | 0 errors / 0 warnings |
| `verify:ai:runtime:phase4` | 12 checks passed |
| `verify:ai:runtime:phase0` / `phase1` / `phase2` / `phase3` | 13 / 17 / 19 / 14 checks passed |
| `verify:contracts` | 229 checks passed |
| `verify:ipc:contracts` / `verify:arch:boundaries` / `verify:design` | 15 checks / 通过（严格违规 0 · 循环依赖 0）/ 通过 |
| `gen:coverage` | 125 events（wired=116 / reserved=9 / unconfirmed=0） |
| `npm run verify`（全量 51 步） | `ALL_VERIFY_PASSED` |
| `npm run build` | 通过（`dist-electron/main.js` 1,661.27 kB、`preload.js` 6.06 kB） |
| `verify:ai:composer:gui` | 30/30 passed（端口 9258） |
| `verify:ai:gui` | 37/37 passed（端口 9252） |
| `verify:ai:tools:gui` | 128/128 passed（端口 9253） |
| `verify:ai:settings:window:gui` | 32/32 passed（端口 9251） |

**仍未实施（Phase 4 其余 / 长期项）**：Trace 四级 span 落盘与面板「诊断」入口；`verify-ai-agent-contracts.mts` 字面量断言按模块分批迁往行为套件与 faux / 录制夹具多 provider 回归；Task 服务的后台任务调度（不阻塞主会话、稍后回看结果）、`isolation: 'fork'` 上下文快照与任务生命周期写宿主 `RunEvent`；MCP / hooks（feature flag 后）；官方 `/skill:<name>` 调用与 `context` 钩子叠加的实验验证；知识库级技能作用域；技能 `allowed-tools` 硬裁剪；范围化授权键 `@room:<id>`、提交后多步手动撤销（§9 D5-A）、重型工具 utilityProcess worker、二进制 / PDF 资源输入、`verify-critical-regressions.mts` 字面量债。

### 11.16 评审问题修复（2026-12-20）

针对 §11.1–§11.15 的代码评审，修复 7 项：

- **主进程图落盘失败不再被吞掉**：`WorkspaceApiDeps / WorkspaceApi` 新增 `flushFailureIsFatal`（渲染层缺省 false 保持既有“内存保留 + 自动保存重试”契约；`pi-workspace-port.commitPatch` 置 true）。`commitAgentPatch` 在该标记下把 `api.flush()` 异常抛给外层事务 catch → `abortTransaction` + `rollbackDocuments` + 返回 `ok:false`，不再误报成功、不再无条件释放文档检查点。
- **发送会话绑定**：`sendText` 在点击发送时冻结 `boundSessionId`，每个 await 后以 `abortIfSwitched()` 校验「activeSessionId 未变且本次 user 消息仍在视图中」；被切走则回填草稿并中止本轮。`startPiRun / getPiContextAssets / appendUserTurn / fail / setContextManifest` 全部使用冻结会话，`appendUserTurn(message, sessionId?)` 支持显式 sessionId，失败落盘不再跟随当前会话。
- **删除会话先中止后台 run**：`deletePiRunSession` 改为 async，删除前按 `sessionId` 中止 `runs` 中匹配的 run；`pi:sessions:delete` 先 `await deletePiRunSession(id)` 再删 JSONL，避免后台 run 继续追加或重建已删会话。
- **RunStore 上限语义修正**：`listEvents / listRuns / sessionView` 改为 `ORDER BY ... DESC LIMIT N` 后 reverse（取最新 N 条再按时间正序）；`writeRunEvent` 事务内新增 `pruneSessionHistory` 按会话裁剪最旧事件 / run（pending 审批或提案所属 run 永不裁剪），数据库不再无限增长。
- **Task 服务按主任务隔离**：`agentTaskService` 预算改为 `Map<parentRunId, used>`，新增 `cancelByParent(parentRunId)`；`agentDelegation` 的 `createDelegatePort(runtime, parentRunId)` + `withParentRun` 绑定主 run，`runAgentDelegation` 以 parentRunId 记账 / 建任务；`piToolEndpoint.handleToolRequest` 为主会话调用绑定 `request.taskId`；`sendText / stop / handleActivityTimeout / abortCurrentRun` 改用 `abortDelegationsForRun(runId)`，`resetForWorkspace` 才调用 `abortAllDelegations()`（新增 `abortDelegationsForRun`，`resetDelegationBudget(parentRunId?)`）。
- **Skill 读取 realpath 收口**：`readSkillAsset(..., allowedRoots?)` 对 SKILL.md 正文与附属资源同时做「技能目录内 + 受控技能根（workspace / user）realpath 内」校验，拒绝 symlink 逃逸；`readSkillForRun` 传入两个技能根。
- **工作区 reset 竞态**：`agentSessionListStore` 的 `loadSessions / newSession / switchSession / deleteSession` 在每个 await 后校验 generation（与 switchSeq），`loadSession / createEmptySession` 支持 `isCurrent` 守卫；`ensureLoaded` 的 finally 仅当 `inflight` 仍是本次 promise 时清理 loading / inflight。

**门禁更新**：`verify:ai:runtime:phase0` 13 → 14 checks（新增上限语义真跑 + 发送会话绑定静态契约）；`verify:ai:runtime:phase4` 12 → 13 checks（新增 `cancelByParent` 行为 + 每主任务预算隔离）；`verify-ai-runtime-phase3` 技能读取增受控根 / symlink 用例；`verify-ai-runtime-phase2` 增 flushFailureIsFatal 静态契约；`verify-ai-agent-contracts` 229 → 230 checks（新增主进程端口 flush 失败回滚真跑，并更新委托取消断言为按 run 取消）。2026-12-20 实跑：phase0–4 = 14 / 17 / 19 / 14 / 13，`verify:contracts` = 230，`verify:ipc:contracts` = 15，`verify:db:core` = 20/20，`verify:db:contracts` = 15/15，`verify:lint:baseline` 0 errors / 0 warnings，`ALL_VERIFY_PASSED`。

---

## 变更记录

- v0.1（2026-12-20）：初稿。基于 2026-12-20 工作区代码与 `pi-coding-agent-integration.md` 事实基线，完成现状诊断（P0-1…P2-8）、四项基本原则、目标分层架构、五类核心契约草案、Phase 0–4 路线、迁移映射、门禁影响与 8 项开放决策。
- v0.2（2026-12-20）：追加 §11 Phase 0 实现记录与验收数据（schema v2、事件存储与 SessionViewModel 投影、IPC 契约、渲染层事件路由与投影 hydrate、D3 过渡兼容、新增行为门禁与 GUI 实测结果）。
- v0.3（2026-12-20）：追加 §11.4：清理 D3 过渡（`createSession / appendUserMessage` 正式写入命令 + `appendUserTurn`，`pi:sessions:upsert` 删除）；修复既有 GUI 过期断言（工具目录 23/20/3 动态派生、工具 schema 21 含 `tool_search`、时间线选择器、倒排索引四类容器口径、图片加载按 COS 凭证门控显式 SKIP）；`verify:ai:gui` 37/37、`verify:ai:tools:gui` 128/128 恢复全绿。
- v0.4（2026-12-20）：追加 §11.5：Phase 1 运行下沉落地（`gen:agent-runtime` 生成物单一真源、主进程 `pi-workspace-port.js` WorkspacePort、`pi-agent-host.js` 工具主进程执行与提案冻结、`pi:patch:commit` 通道、渲染层 `toolRuntime` 过渡开关与审批 / 草稿闸门 / 外部写入广播）；新增 `verify:ai:runtime:phase1`（15 checks）并进入 `verify-all`；修复行为测试暴露的 3 个实现缺陷（`index.query` 未 await、`commitPatch` 丢失精确错误码、`summarizeDocument` 漏字符串 `content`）；`verify:ai:tools:gui` 128/128、`verify:ai:gui` 37/37、`verify:ai:composer:gui` 30/30 全绿；头部状态更新为 Phase 0 / Phase 1 已实施。
- v0.5（2026-12-20）：追加 §11.6：Phase 1.5 收尾四项（委托子 Agent 工具执行下沉主进程、中止后迟到事件 / 迟到 ops 不落盘、启动清理遗留 pending 审批、`summarizeDocument` 收编生成物单一真源）；`verify:ai:runtime:phase1` 15 → 17 checks、`verify:ai:runtime:phase0` 12 → 13 checks；头部状态更新为 Phase 0 / Phase 1 / Phase 1.5 已实施。
- v0.6（2026-12-20）：追加 §11.7：Phase 2 前半 `CapabilityRegistry` 单一真源落地（`tools/capabilityRegistry.ts` 声明 23 项能力，`toolCatalog / toolSchemas / WRITE_TOOL_IDS / SUB_AGENT_TOOL_IDS / deferred` 全部派生，生成物与静态门禁 / GUI 计数脚本改读真源）；新增 `verify:ai:runtime:phase2`（7 checks）并进入 `verify-all`（49 步）；头部状态更新为 Phase 2 前半已实施，`PolicyEngine` 与 Patch 事务留待 Phase 2 后半。
- v0.7（2026-12-20）：追加 §11.8：Phase 2 后半 `PolicyEngine` 落地（`tools/policyEngine.ts` 纯函数 + 生成物导出、`PiPermissionMode / PiPatchPolicyPayload / permissionMode / policy` 载荷类型、主进程写闸门策略分流 deny·ask·auto 与提案级聚合、渲染层写入权限偏好 / 设置页四档 + `full_auto` 二次确认 / 自动应用链路与草稿闸门暂停转人工、时间线自动应用文案）；`verify:ai:runtime:phase2` 7 → 11 checks、`verify:ai:settings:window:gui` 22 → 26 checks；§5.3 标注落地差异、§6 标注 Phase 2 进度、§8 增补策略引擎门禁约定、§9 D4 标注已按 A 落地；头部状态更新为 Phase 2 已实施（审批记忆 / 提案持久化 / 撤销检查点仍待后续）。
- v0.8（2026-12-20）：追加 §11.9：审批记忆落 SQLite 与可撤销 UI（`ai_policy_grants` 表随 schema v2 自愈 / 迁移自动建表、`ai-run-store` 增 `listPolicyGrants / grantPolicyKeys / revokePolicyGrant`、`policyEngine.isGrantableApprovalKey` 经生成物导出、主进程写闸门带 `grantedKeys` 并下发 / 冻结 `approvalKeys`、提交成功按交集记住并返回 `rememberedKeys`、新增 `pi:policy:grants:list` / `pi:policy:grants:revoke` 通道与 `PiPolicyGrant*` 类型、渲染层 `PatchPreview` 记住勾选与设置页授权列表 / 逐条撤销 / 空态）；`verify:ai:runtime:phase2` 11 → 15 checks、`verify:ai:settings:window:gui` 26 → 29 checks、`pi:*` 通道 25 → 27；§5.3 标注 v0.8 落地差异、§6 / §7 / §8 / §9 D4 同步、头部状态更新为审批记忆已落地（Patch 提案逐 op 持久化 / 撤销检查点仍待后续）。
- v0.9（2026-12-20）：追加 §11.10：Patch 提案逐 op 跨轮持久化（`ai_patch_proposals` 表随 schema v2 自愈 / 迁移自动建表、`ai-run-store` 增 5 个提案方法与 `proposalJson` 2,000,000 字符上限、`sessionView.pendingProposal` 投影、`markInterruptedRuns` 按审批∩提案交集保留并清理孤儿提案、主进程 `pushPatchRequest` 落库与 `commitPiPatch` `restorePendingPatch` 跨重启恢复（固定 `ask`）及 `discarded / failed / approved` 终态同步、`AiSessionPendingProposal` 类型与渲染层 `hydrate` 恢复预览）；`verify:ai:runtime:phase2` 15 → 18 checks；§5.3 标注 v0.9 落地差异、§6 进度 / §7 映射 / §8 门禁约定同步、头部状态更新为审批记忆与提案持久化均已落地（撤销检查点 / 事务回滚仍待后续）。
- v0.10（2026-12-20）：追加 §11.11：Phase 2 剩余 ③ 撤销检查点 / 整批快照回滚（按 §9 D5-B：`workspaceApi.ts` 的 `applyDocumentWrites` 文档批次检查点 `created / updated` 逆序回滚、`rollbackDocumentWrites / discardDocumentWrites`、新内容 `onWritten` 广播延后到整批成功而回滚时广播旧内容、新建文档回滚经存储端口 `deleteTopoDocument` 软删入回收站；`commitAgentPatch.ts` 的 `rollbackDocuments` 在图 `computeGraphDelta` 抛错与图事务失败时回滚并追加「已回滚已写入的 N 篇文档」，成功路径调用 `discardDocumentWrites()`；主进程 `pi-workspace-port.js` 与渲染层 `useWorkspaceApi.ts` 两端补 `deleteTopoDocument` 端口；`gen:agent-runtime` 重生成 149051 字节）；`verify:contracts` 224 → 228 checks（4 个 commit 真跑回滚用例）、`verify:ai:runtime:phase2` 18 → 19 checks（端口接线 + 生成物 `createWorkspaceApi` 真跑回滚）、`verify:ai:runtime:phase1` 保持 17 checks（补端口绑定断言）；§5.3 标注 v0.10 落地差异、§6 进度 / §7 映射 / §8 安全与门禁约定 / §9 D5 同步、§11.7–§11.10 尾句更新、头部状态更新为 Phase 0–2 全部已实施。
- v0.11（2026-12-20）：追加 §11.12：Phase 3 前半 Context Assembler（纯函数 `model/contextAssembler.ts` 按 8 层固定顺序记账与总预算裁剪 `DEFAULT 48000 / MIN 1024 / MAX 128000 / agent_prompt 永裁 / IMAGE_RESOURCE_TOKENS 1200`，复用 `withMemorySection / withToolSearchHint` 保证开关关闭逐字节兼容，`retrieval` 层并入 `contextBuilder.buildContextEnvelope`，`turn_resources` 只记账，`workspace_instructions / skills_index / session_summary` 如实 `not_configured`）；`AiContextLayerId / AiContextManifestLayer / AiContextManifest` 类型与 `PiStartPayload.contextManifest` / `AiSessionView.contextManifest`；主进程 `normalizeContextManifest` 白名单收敛后作为宿主 RunEvent `context_manifest` 在 `executeRun` 前落库、`context_manifest` 不进 renderer 白名单、`sessionView.contextManifest` 取最新一轮；渲染层发问 / 检视统一走 `assembleContext`、`agentSessionStore` 恢复 / 清空、`AgentContextMeter` 与漂移条直接读取 manifest（新增 manifest / layer / drift data 属性）；新增 `verify:ai:runtime:phase3`（6 checks）并接入 `verify-all`、`verify:contracts` 仍 228 checks（两处面板字面量改写 + 装配器源码断言）；`gen:coverage` 125 events；`ALL_VERIFY_PASSED`、build 与三套 GUI（29/37/128）全绿；§5.4 标注 v0.11 落地差异、§6 进度 / §7 映射 / §8 安全与门禁约定同步、头部状态更新为 Phase 3 前半已实施。
- v0.12（2026-12-20）：追加 §11.13：Phase 3 后半① 统一资源模型（§5.5）——新建纯函数 `model/resourceRefs.ts`（9 种 `ResourceKind`、`ResourceRef` 含仅内存态 `dataUrl? / text?`、`normalizeResourceRef / validateTextFile / validateFileResourceCount`、图片 / 文本文件 / 选中引用构造器、`toPiResources` 只投影定位元数据、`buildResourceEnvelope` 内联信封与 `ref_only` 段、`MAX_RESOURCES=16 / MAX_FILE_RESOURCES=4 / MAX_TEXT_FILE_BYTES=256KB / MAX_INLINE_FILE_CHARS=12000 / MAX_INLINE_TOTAL_CHARS=20000 / MAX_STEER_INLINE_CHARS=4000`）；共享类型 `PiResourceKind / PiResourceStorage / PiResourceInjection / PiResourceRef` 与 `PiStartPayload.resources`；主进程新建 `pi-resource-input.js`（`normalizeResourceRefs` 白名单拷贝、`MAX_RESOURCES` 双向同源）并在 `startPiRun` 建 run 前校验回写、`createRun` 挂 `run.resources`；`AgentComposer`「+」/ 粘贴 / 拖入统一进 `acceptFiles` 分流图片与纯文本文件（`fileResources` chips，`onSend(text, resources?)`）；`useAgentPanelActions` 发问瞬间冻结 pinned 为 `ref_only`、`buildResourceEnvelope` 内联文件、`startPiRun` 附 `toPiResources(...)`、插话走更小内联上限；`contextAssembler` 的 `turn_resources` 增 `resources:${n}` 记账（位于 `attachments` 后、`pinned` 前）且 manifest 不存正文；`verify:ai:runtime:phase3` 6 → 8 checks（模型真跑 + 接线静态与装配器真跑）；`gen:coverage` 125 events；`ALL_VERIFY_PASSED`（50 步）、build（`main.js` 1,642.09 kB）与四套 GUI（30/37/128/29）全绿；§5.5 标注 v0.12 落地状态、§6 进度 / §7 映射 / §8 安全与门禁约定 / §11.x 尾句与头部状态同步更新。
- v0.13（2026-12-20）：追加 §11.14：Phase 3 后半② Instructions + Skills（§5.6 低风险部分）——新建主进程受控资产服务 `electron/services/pi-context-assets.js`（`loadInstructions / loadSkillRegistry / readSkillAsset / writeUserInstructions / fingerprintText / resolveAssetDirs / ASSET_LIMITS`，复用 pi 官方 `loadProjectContextFiles / loadSkills / parseFrontmatter / stripFrontmatter`，只扫 `<workDir>/AGENTS.md`、`<agentDir>/AGENTS.md`、`<workDir>/.topomind/ai/skills`、`<agentDir>/skills`）；宿主新增 `getPiContextAssets / setPiUserInstructions / readSessionSummary`（官方 `getLatestCompactionEntry`）与 `readSkillForRun` 端口，`buildResourceLoader` 保持 `noSkills: true / noContextFiles: true` 并传 `additionalSkillPaths`；新增 IPC 通道 `pi:context:assets` / `pi:context:user-instructions:set` 与 5 个类型，`gen:ipc` 刷新（`pi:*` 29）；新增只读能力 `skill.read`（能力 24 / wired 21 / 子 Agent 8），工具集 `TOOL_SET_VERSION = 2` + `TOOL_SET_ADDITIONS[2] = ['skill.read']` 自动迁移，`gen:agent-runtime` 重生成（150,966 字节）；`contextAssembler.ts` 支持四个新字段（缺省保持旧 source 字面量、`sessionSummaryInPrompt: false` 只记账不重复注入、`skills_index` 渐进披露指引）；新建渲染层投影 `model/contextAssets.ts` 并在发问 / 检视两处同源接线；设置页新增用户级全局指令编辑区（`data-tm-ai-user-instructions*`，按钮「写入用户级指令」）；`verify:ai:runtime:phase3` 8 → 14 checks、`verify:contracts` 228 → 229 checks、`verify:ai:settings:window:gui` 29 → 32 checks、`verify:ai:tools:gui` 子委托只读子集断言改为从真源推导（3 个工具）；`verify:ai:runtime:phase2` 计数同步 24/21/8；`ALL_VERIFY_PASSED`（50 步）、build（`main.js` 1,656.58 kB / `preload.js` 6.06 kB）与四套 GUI（32/37/128/30）全绿；§5.6 标注 v0.13 落地状态，§6 进度 / §7 映射 / §8 安全与门禁约定 / §9 D7 与头部状态同步更新。
- v0.14（2026-12-20）：追加 §11.15：Phase 4 ① Task 服务 1:1 兼容承接（§5.7）+ 失败分类枚举 / 诊断 / 最小 checkpoint 恢复投影（§5.8）——新建纯函数 `model/failureClass.ts`（7 类枚举 / 中文标签 / 重试策略 / `CODE_FAILURE_CLASS` / `delegate_<inner>` 递归 / 未知回落 `provider_error`）并经生成物导出（`gen-agent-runtime` 150,966 → 154,380 字节）；新建纯逻辑 Task 服务 `model/agentTaskService.ts`（`createTaskService`：并发槽 + 带 `taskId` 的等待队列 / 预算 / 取消树 BFS + `onCancel` / 终态不可覆盖 / 归档修剪 / 生命周期事件）并重写 `model/agentDelegation.ts` 消费单例 `delegationTasks`（1:1 兼容并发 3 / 预算 4 / 45s 超时 / 只读子集 / 无 delegate 子 runtime，删除模块级 `waiters / running / budget / sequence` 等）；`AgentDelegateResult` / `delegation` 事件载荷 / `DelegationCard` 只读投影扩展 `taskId / status / failureClass`；主进程 `pi-agent-host.js` 的 `emitError / finishRunRecord` 与 `ai-run-store.js` 的 `recordRunFinish / markInterruptedRuns` 落 `failureClass`（`settled` 不记、中断记 `cancelled`），`sessionView` 派生 `runs[].failureClass` 与最小 checkpoint `recovery`（仅最后一个 run 为 `failed / aborted`；`resumable` 依重试策略 / 未决审批 / 待审提案；不新增表、不改 `SCHEMA_VERSION`）；渲染层 `agentSessionStore.recovery / error.failureClass / clearRecovery` 与 `piEventAdapter` 透传、`AgentPanel` 错误条分类标签 + 恢复提示条（`data-tm-ai-error* / data-tm-ai-recovery*`）；新增 `scripts/verify-ai-runtime-phase4.mjs`（12 checks）并接入 `package.json` 与 `verify-all`（50 → 51 步），`gen-event-coverage.mts` 排除生成物后重生成 `event-coverage.md`（125 events）；`verify-ai-settings-window-gui.mjs` 清理测试 `PROFILE` 修复残留指令导致的假红；`verify:contracts` 保持 229 checks、phase0–3 13/17/19/14；`ALL_VERIFY_PASSED`（51 步）、build（`main.js` 1,661.27 kB / `preload.js` 6.06 kB）与四套 GUI（32/37/128/30）全绿；§5.7 / §5.8 标注 v0.14 落地状态，§6 进度 / §7 映射 / §8 安全与门禁约定 / §9 D8 / §10 与头部状态同步更新。
- v0.15（2026-12-20）：追加 §11.16：修复代码评审发现的 7 项问题（主进程 flush 落盘失败回滚、发送会话冻结 / 切走回填、删除会话先中止后台 run、RunStore 最新 N 条 + 写侧裁剪、Task 服务每主任务预算与 cancelByParent、skill 正文 / 资源 realpath 受控根校验、工作区 reset 与加载竞态）；`gen:agent-runtime` 重生成（154,500 字节）；phase0 14 / phase1 17 / phase2 19 / phase3 14 / phase4 13、`verify:contracts` 230、`ALL_VERIFY_PASSED`。
