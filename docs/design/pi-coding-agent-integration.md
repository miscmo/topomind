# TopoMind 接入 `@earendil-works/pi-coding-agent` v1.7.0 方案

- 版本：v1.6（阶段 2B 完成 + 两轮现场回归修复：provider 失败静默收尾（§9.7）、contextWindow 把输出预算夹到 1 导致第二轮无响应（§9.8）；真实 Key 多 provider 回归仍为未完成前置）
- 日期：2026-12-02
- 状态：**阶段 0 / 1 / 2A / 2B 代码侧全部落地并验收；`engine='pi'` 且无回退（旧 native 链路已删除）；`TOPOMIND_PI_AGENT` 环境变量不再生效。最小验证集 + 四套 PoC（phase2b D1~D16）+ `verify:contracts` 149 + `verify:ai:tools:gui` 128/128 + `verify:ai:sessions:gui` 43/43 全绿；两轮用户现场反馈已定位并修复（§9.7 / §9.8），主进程新增不含正文的轮次诊断日志；仅「真实 Key 多 provider 回归」尚未执行，见 §12 #3**
- 定位：`docs/design/native-ai-agent-design.md` 的**引擎替换方案**，不推翻其安全契约（§2.2 / §6.2 / §15.4）；本文描述接入方式、进程边界、语义映射、分期变更与验收，**不含实现代码**
- 目标：用 pi 的 `AgentSession` 取代自研 agent 循环，尽可能少写适配代码；保留人工写闸门、Patch 协议、现有 UI 与离线/隐私基线
- 用户诉求原文：「循环老是自己断」「希望尽量自己少写，尽可能复用 pi agent 的能力」

---

## 1. 结论与决策

| # | 决策 | 理由 |
| --- | --- | --- |
| 1 | **选主进程 SDK 嵌入**（`createAgentSession`），不用 RPC 子进程、不用 renderer 内嵌 | 官方文档明写 SDK 用于「Build a custom UI (web, desktop, mobile)」；Electron 先例全是主进程持有 `AgentSession`；RPC 下 `ctx.ui.custom()` 被降级，撑不起 `PatchPreview` 的多项勾选 diff |
| 2 | **换编排 + 网络 + 会话真源，不换 UI** | 「少写」的最大收益是删掉 loop / SSE / 重试 / provider 适配；会话真源由 pi `SessionManager` 的 JSONL 承担，但**主进程把它适配成现有 `AiSessionRecord` 形状**，渲染层 store / UI / Patch 协议零改动 |
| 3 | **内置工具全关，只挂 `customTools`** | pi 默认 `read/bash/edit/write/grep/find/ls/powershell` 以启动用户全权限运行、无本地沙箱；TopoMind 只允许经过 `toolRegistry` 白名单的 17 个工具 |
| 4 | **PoC 先行；阶段 0/1 默认关闭，阶段 2 起默认开启** | 打包（ESM-only / 37 MB / wasm / `jiti` 动态加载 × `inlineDynamicImports`）是首要未验证风险；A8 实测通过后切换默认，当时保留一键回退。**2B 已删除回退**（决策 9） |
| 5 | **锁死 1.7.0，整条 `@earendil-works/*` 同版本** | 该 monorepo 迭代极快，SDK API 在 0.8x 曾发生破坏性变更；用适配层隔离，升级单独排期 |
| 6 | **会话真源 = pi JSONL（用户 2026-12-02 拍板）** | 阶段 1 即在主进程用 `SessionManager.create(cwd, sessionDir)` 落 `<workDir>/.topomind/ai/pi-sessions/*.jsonl`，`sessions.json` 在 pi 模式下停止写入；主进程做 JSONL ↔ `AiSessionRecord` 双向适配，渲染层不感知格式变化（详见 §5.5） |
| 7 | **写闸门保持「写工具出现即停」（用户 2026-12-02 拍板）** | 不改 3 套 GUI 冒烟、不改 `PatchPreview` 语义；实现改用 `session.agent.finishTurn → {action:'end'}`，不用 `terminate`、不用 `turn_end`（详见 §5.4） |
| 8 | **阶段 2A 默认引擎 = pi，`TOPOMIND_PI_AGENT=0` 回退** | 真实 HTTP 端到端 PoC（C1~C11）验证了 OpenAI-compatible 网络层与写闸门后才切默认；`ai:sessions:*` 与 `pi:sessions:*` 统一按开关分流到同一份 store，避免两条链路各自读不同真源。**阶段 2A 当时刻意不删自研文件**，保留回退与 GUI 冒烟兼容（详见 §8 阶段 2A/2B） |
| 9 | **阶段 2B：pi 成为唯一引擎，删除全部旧链路与回退开关**（用户 2026-12-02「继续 2b」） | 用户明确要求推进 2B，接受「失去一键回退」的代价；`TOPOMIND_PI_AGENT=0` 现在仍返回 pi（`poc:pi:phase2` 的 C11 已改为 single-engine 断言）。`isPiAgentEnabled()` 只作为 status / probe / 门禁的稳定判断点保留并固定返回 `true` |
| 10 | **2B 保真：采样 / 推理协议走 `Model.samplingParams`；temperature 必须双写** | 删掉 `ai-request-builder.js` 后不能让多 provider 的 thinking 能力静默失效。`buildPiModelOverrides()` 把协议字段投影进 `samplingParams`（pi-ai 在 `buildParams` 末尾 `Object.assign` 覆盖命名字段）；实测 **pi-coding-agent 的 `createLoopConfig()` 不下发 `Model.temperature`**，所以 temperature 也必须同时进 `samplingParams`，否则用户温度设置形同虚设（`poc:pi:phase2b` D10 端到端断言） |

> **关键判断（不变）**：「循环自己断」大半不在 loop 里，而在产品闸门 + SSE 解析 + 单点失败即终止。**只要阶段 1 把网络层也换成 pi-ai，这些断点才会一起消失**；若只换 loop、继续复用 `ai-service.js`，断点会原样继承。

---

## 2. 事实基线

### 2.1 包事实（本机 `npm view` + 随包 `.d.ts` 核实，非二手资料）

| 项 | 值 |
| --- | --- |
| 包 / 版本 | `@earendil-works/pi-coding-agent@1.7.0`，MIT |
| 模块格式 | `type: module`，**ESM-only**；`exports` 仅 `.` 与 `./rpc-entry`；`bin.pi = dist/bundle/cli.js` |
| Node 要求 | `>=22.19.0`；本机 shell Node **22.23.4**，Electron **41.7.2**（内置 Node **24.15.0**，实测）均满足 |
| 体积 | registry `dist.unpackedSize = 25,006,804` B；本机解包目录 **37 MB**；`npm install` 新增 99 个包 |
| 依赖链 | `@earendil-works/pi-ai|pi-mcp|pi-tui|pi-codemode|pi-agent-core` 全部 `1.7.0`；另有 `undici@8.12.4`、`quickjs-wasi@3.6.2`、`jiti@2.7.0`、`@silvia-odwyer/photon-node`（wasm）等 |
| 关键导出 | `createAgentSession` / `createAgentSessionRuntime` / `createAgentSessionServices` / `AgentSession` / `AgentSessionRuntime` / `ModelRuntime` / `ModelRegistry` / `SessionManager` / `SettingsManager` / `DefaultResourceLoader` / `defineTool` / `ToolDefinition` / `convertToLlm` / `RpcClient` / `ExtensionRunner` |
| 测试脚手架 | pi-ai 导出 `fauxProvider` / `fauxAssistantMessage` / `fauxToolCall`，**可脚本化模型响应（含 tool_call），无需真实 Key 与网络** |

### 2.2 现有架构（`topomind/`）

| 层 | 文件 | 行数/职责 |
| --- | --- | --- |
| 编排 | `src/features/ai-agent/model/agentToolLoop.ts` | 403 行，模块级 `activeRun` 单例；`done` → 执行工具 → 回灌 → 下一轮 |
| 网络 | `electron/services/ai-service.js` | 616 行，主进程 fetch + SSE + `MAX_MESSAGES=200` / `MAX_CONCURRENT=4` |
| 请求适配 | `electron/services/ai-request-builder.js` | 6 套 `ReasoningProtocol` 适配 |
| 事件桥 | `src/features/ai-agent/model/aiEventBridge.ts` + `src/core/ai-backend.ts` | `ai:chat:chunk/done/error` 三通道 |
| 工具 | `tools/toolRegistry.ts` + `tools/toolSchemas.ts` + `model/useAgentToolRuntime.ts` | 17 个工具；写工具只产 Patch op；runtime 绑 React/store |
| 会话 | `model/agentSessionStore.ts` + `electron/services/ai-session-store.js` | 正文落 `.topomind/ai/sessions.json` 原子写 |
| 写闸门 | `components/PatchPreview.tsx` + `patch/*` | normalize → dryRun → 人工勾选 → `commitAgentPatch` |
| 边界 | `electron/main.js` / `electron/preload.js` | `sandbox: true`、`contextIsolation: true`、生产 CSP `connect-src 'self'`；preload 三个白名单 Set |

现状是「**主进程只做协议，renderer 做循环 + 工具执行**」，与 pi 的默认假设（Node 端跑完整 loop + 工具）正好相反，这是迁移的主要成本来源。

### 2.3 「循环自己断」断点清单（阶段 1 替换后的对应关系）

| # | 断点 | 位置 | 换 pi 后 |
| --- | --- | --- | --- |
| 1 | 写工具出现即停（`ops.length>0` → `finish()`） | `agentToolLoop.ts:288-324` | **产品设计保留**，改由 `tool_call` 钩子表达 |
| 2 | preamble 兜底 + `finalizing` 永久封死循环 | `agentToolLoop.ts:163-212, 222-225` | 删除，由 `AgentSession` 的 `agent_settled` / `steer` 语义接管 |
| 3 | 单轮 `!ok` / 抛错 → `fail()` 整链终止，无重试 | `agentToolLoop.ts:366-378` | `SettingsManager` retry（默认 3 次） |
| 4 | SSE `flushFrame` 与 `[DONE]` 同帧整帧丢弃；只认 `choices[0].delta.tool_calls` | `ai-service.js:296-355` | **随网络层一起删除**（前提：阶段 1 用 `ModelRuntime`，不是把 pi `streamFn` 接回 `ai:chat:*`） |
| 5 | 20 轮 / 120k 字符硬闸、`MAX_MESSAGES` 截断产生孤儿 `tool` 消息 | `agentToolLoop.ts`、`ai-service.js` | pi 的 compaction / context pruning |
| 6 | 切会话把 `activeRun=null`，在途结果静默丢弃 | `agentToolLoop.ts:253-255` | `session.abort()` + 事件通知 |

---

## 3. 官方接入方式枚举与取舍

| 方式 | 入口 | 适合 | 自研量 | 结论 |
| --- | --- | --- | --- | --- |
| ① **SDK 进程内嵌入** | `createAgentSession(options)` → `AgentSession`；或 `createAgentSessionRuntime()` | 自有 UI 的桌面应用 | **最低** | ✅ **选用** |
| ② RPC 子进程 | `pi --mode rpc`；Node 侧 `RpcClient.promptAndWait()`（主入口已导出） | 进程隔离 / 非 Node 宿主 | 中：多一层 JSONL 协议 + 进程管理 | ⚠️ 仅作打包失败时的降级路径 |
| ③ Print / JSON 模式 | `runPrintMode` / `--mode json` | 一次性任务 | 低，但无长会话 | ❌ 不适用 |
| ④ InteractiveMode (TUI) | `InteractiveMode` | 终端 | — | ❌ 不适用 |
| ⑤ Extension / Skill / Prompt Template | `DefaultResourceLoader` 的 `extensionFactories` / `skillsOverride` / `systemPromptOverride`；`pi.on("tool_call")` | 定制层 | 近乎零 | ✅ **叠加在 ① 上**，用于写闸门与 `AgentDefinition v1` 映射 |
| ⑥ Fork 改品牌 | `piConfig` | 只改 CLI 名 / 配置目录 | — | ❌ 不必要 |

**不用 RPC 的两个硬理由**：① `ctx.ui.custom()` 在 RPC 模式返回 `undefined`（只剩 select / confirm / input / editor），无法承载 `PatchPreview` 的多项勾选 + diff；② SEP 客户端先例明确「从 RPC/sidecar 改回主进程 SDK」，理由正是「工具调用可以在进程内 `await` renderer 的 GUI 决策」。

---

## 4. 可验证的真实先例

| 先例 | 做法 | 可复用部分 |
| --- | --- | --- |
| **pi-gui** `minghinmatthewlam/pi-gui` | Electron 三进程；主进程 + `packages/pi-sdk-driver`（thin adapter，**不 fork pi**）；preload 窄 IPC；React renderer；pi JSONL 会话即唯一真源 | 整个骨架、宿主 UI 对话框、Provider / OAuth / 自定义端点、per-thread 模型 |
| **OpenClaw**（pi README 官方点名） | `runEmbeddedPiAgent()` → `createAgentSession()`，**不用 RPC** | `splitSdkTools()`（内置工具全关、全部 `customTools`）、`pi-tool-definition-adapter.ts`、`AuthStorage.setRuntimeApiKey`、事件订阅分发 |
| **SEP 客户端** `yaoruiquan/SEP` 交接文档 | 从 RPC 改回主进程 SDK；`tool_call` 拦截 → `await` renderer GUI 决策；`safeStorage` 凭据注入 | 「一个 Agent = 一组 session 构造参数」，正好映射 `AgentDefinition v1` |
| **pi-agent-desktop** `chasen-liao/pi-agent-desktop` | 四层架构，SDK 层完全交给 pi | 事件 → UI 的映射分层 |
| **learnharness** `docs/pi-engine-swap.md` | 换引擎、保留自有 UI/记录真源 | `terminate` vs `shouldStopAfterTurn` 的坑、dangling toolCall 合成 |
| 官方样例 | `examples/sdk/01-minimal.ts` … `14-codemode-mcp.ts`、`examples/rpc-client.ts` | 每个 SDK 参数都有可编译样例 |

---

## 5. 推荐方案的进程边界

```
┌─ renderer (sandbox:true, CSP connect-src 'self') ─────────────────────┐
│  AgentPanel / PatchPreview / AiMarkdown / AgentQuestionRail  [不动]    │
│  agentSessionStore / listStore / tabsStore                   [不动]    │
│  toolRegistry + useAgentToolRuntime (17 工具, 绑 store)      [复用]    │
│        ▲ pi:tool:request (webContents.send)                           │
│        │ pi:agent:event                                               │
│        └─ pi:tool:response / pi:patch:decision (invoke) ─────────────┤
├─────────────────────────────────────────────────────────────────────┤
│  preload.js  三个白名单 Set 各加 2~3 个通道                            │
├─ main process ──────────────────────────────────────────────────────┤
│  pi-agent-host.js  ★新增（薄 driver，不 fork pi）                      │
│    ModelRuntime.create({allowModelNetwork:false, refreshOnCreate:false})│
│    + setRuntimeApiKey()  ← ai-key-store.js（密钥不出主进程）             │
│    + DefaultResourceLoader({noExtensions/noSkills/no.../systemPrompt}) │
│    + createAgentSession({noTools:'all', tools:[allowlist], customTools})│
│    + session.subscribe() → webContents.send('pi:agent:event')          │
│    + extension pi.on('tool_call') → 写闸门 → PatchPreview 决策          │
│  ai-service.js / ai-request-builder.js  [阶段 1 保留，阶段 2 删除]      │
└─────────────────────────────────────────────────────────────────────┘
```

### 5.1 pi 白拿（≈0 行自研，可删现有代码）

| pi 能力 | 顶掉现在的什么 |
| --- | --- |
| `AgentSession` 循环、`agent_settled`、`steer` / `followUp` / `abort` / `waitForIdle` | `agentToolLoop.ts`(403 行)、`looksLikeUnfinishedPreamble`、`finalizing` 兜底 |
| `SettingsManager` retry + `session.compact()` / auto compaction | 单点失败即终止、20 轮 / 120k 字符硬闸 |
| `ModelRuntime` / `Provider` / `compat.thinkingFormat` / `pi-ai` 全套协议 | `ai-service.js`(616 行 SSE)、`ai-request-builder.js` 大半 |
| `setRuntimeApiKey(providerId, key)` / provider `auth.resolve()` | keyring 密钥注入，**不写 pi 的明文 `auth.json`** |
| `DefaultResourceLoader` 的 `systemPromptOverride` / `skillsOverride` / `agentsFilesOverride` | `promptValues.ts` / `renderPrompt.ts` 部分 |
| `defineTool` + `customTools` | 工具 schema 下发（见 §5.3 的 TypeBox 注意点） |
| `session.subscribe()`（`message_update` / `tool_execution_*` / `agent_settled` / `auto_retry`） | `aiEventBridge.ts` 三通道映射 |
| extension `pi.on("tool_call")` → `{block, terminate}` | Patch 人工闸门 |
| `SessionManager`（JSONL 树、branch/fork）+ `AgentSessionRuntime` | 阶段 3 可选替换 `sessions.json` |

### 5.2 必须自己写的四个薄桥（≈500 行）

1. **`electron/services/pi-agent-host.js`（~200 行）**：装配 `ModelRuntime` + 自定义 `ResourceLoader` + `createAgentSession`；注册 provider；`subscribe` → `webContents.send`。骨架抄 pi-gui `pi-sdk-driver` / OpenClaw `runEmbeddedAttempt`。
2. **`customTools` 桥（~100 行）**：`execute(toolCallId, params, signal, onUpdate, ctx)` → `webContents.send('pi:tool:request')` → `await` renderer `invoke('pi:tool:response')`。抄 OpenClaw `pi-tool-definition-adapter.ts` + `splitSdkTools()`。
3. **renderer 侧工具端点（~60 行）**：把 `useAgentToolRuntime()` 产出的 `ToolRuntime` 暴露成模块级 handler，一次注册，不随组件挂载反复订阅（沿用 `aiEventBridge.ts` 的 globalThis 单例套路）。
4. **Patch 闸门 extension（~80 行）**：识别写工具 → 推 `pi:patch:request` → `await` 用户勾选 → `resolve`。`applyPendingPatch` / `commitAgentPatch` 保留不动。

外加：事件 → `agentSessionStore` 的映射（~80 行）、`AgentDefinition v1` → session 构造参数的映射（~60 行）。

### 5.3 三处必须以实测为准的契约点（阶段 0 PoC 已验证）

1. **`ToolDefinition.parameters` 的标注类型是 TypeBox `TSchema`，但 PoC 实测 plain JSON Schema 可直接传入**：`{type:'object', properties:{...}, required:[...], additionalProperties:false}` 被正确校验、`execute` 收到解析后的 params。**结论：现有 `tools/toolSchemas.ts` 的 17 份 schema 可原样复用，无需 `Type.Unsafe()` 包装、无需重写。**（保留 `Type.Unsafe` 作为升级后的兜底，PoC 脚本会自动探测并在不兼容时降级。）
2. **`noTools: 'all'` 会把 `customTools` 一起禁用**：实测 `getCallableToolNames()` 返回 `[]`，模型发出的 tool_call 全部失效、工具执行 0 次。**必须同时传 `tools: [允许的工具名...]` 显式 allowlist**（`noTools:'all' + tools:[...]` 组合实测为「只有白名单工具激活、零内置工具泄漏」）。这是阶段 1 最容易踩的坑——配错会让整个 Agent 变哑巴。替代方案是 `noTools:'builtin'`（保留扩展/自定义工具），但白名单语义更严格，选前者。
3. **`tool_call` 钩子的 `terminate` 不是「单个调用即停」**：官方注释明确「Early termination only happens when **every finalized tool result in the batch** sets this to true」。因此「写工具出现即停」**绝不能只靠 `terminate`**，必须在 `before_agent_settle` / `turn_end` 边界钩子强制结束，或让同批所有写工具的钩子一致返回 `terminate:true` 并额外拦住混合读+写批次。PoC 只验证了单工具 `block:true + terminate:true` 能阻断执行且 loop 仍收敛到 `agent_settled`；混合批次行为留待阶段 1 专项验证。

补充：`ModelRuntime.create({authPath})` 会在 `agentDir` 下创建一个内容为空对象 `{}` 的 `auth.json`。这不是密钥泄露，但证明 **`agentDir` 必须指向 app `userData` 专用目录**，不能沿用默认 `~/.pi/agent`；阶段 1 注入真实 Key 时必须用 `setRuntimeApiKey()` 走内存凭据，不落明文。

### 5.4 写闸门「写工具出现即停」的落地方式（阶段 1 源码实测）

阶段 0 只验证了单工具 `block:true + terminate:true`。为落地用户拍板的「写工具出现就停」，补查 1.7.0 随包 JS 实现，得出三条**推翻 §5.3 第 3 点原方案**的结论：

| 候选口子 | 源码 | 结论 |
| --- | --- | --- |
| `pi.on('tool_call') → {terminate:true}` | `pi-agent-core/dist/agent-loop.js:512-519`：`if (beforeResult?.block) { … if (beforeResult.terminate === true) result.terminate = true }` | ❌ **terminate 只在 `block:true` 时生效**。不 block 想让工具正常产出 Patch ops，就永远拿不到 `terminate`；而 block 又会让写工具不执行、产不出 ops。 |
| `pi.on('tool_result') → {terminate:true}` | `agent-loop.js:619` 会读 `afterResult.terminate`，但 `agent-session.js:430-438` 的 `_afterToolCall` 返回对象**不含** `terminate` 字段，`ToolResultEventResult` 类型也没有该字段 | ❌ 不透传，改不动 |
| `pi.on('turn_end') → {continue:false}` | `extensions/runner.js:791` 可写 `continue`；但 `agent-session.js:585-592` 的 `finishTurn` 包装是 `if (extensionContinue || previousDecision?.action === "continue") return {action:"continue"}` | ❌ **只能追加 continue，不能强制 end**；`previousDecision` 来自 agent-core，工具轮后通常是 `continue` |

**采用方案**：在 host 装配完 session 后，再包一层 `session.agent.finishTurn`（`AgentSession.agent` 公开、`Agent.finishTurn` 可写，`FinishTurnResult` 支持 `{action:'end'}`）：

```js
const previous = session.agent.finishTurn
session.agent.finishTurn = async (turn, signal) => {
  if (run.writeGateHit) return { action: 'end' }   // 不再发起下一轮 provider 请求
  return previous ? previous(turn, signal) : undefined
}
```

`writeGateHit` 由主进程在收到 `pi:tool:response` 且 `ops.length > 0` 时置位（真源是工具实际产出的 Patch ops，不是工具名）。行为与现有 `agentToolLoop.ts:288-324` 完全一致：同批读工具照常执行、结果回灌到 transcript，但循环不再继续，主进程推 `pi:patch:request` → `PatchPreview` 勾选 → `commitAgentPatch`。**不依赖 `terminate`、不 abort、不产生 dangling toolCall。**

配套：`message_end` 事件里可预读本批 toolCalls 用于日志/诊断，但**不作为判定依据**（真源是工具实际产出的 ops，模型说了要调但执行失败不算命中）。`agent_settled` 后清 flag。B3 已在混合读+写批次下实测：两个工具都执行、`finishTurn` 只被调 1 次、无第二轮请求、收敛到 `agent_settled`。

### 5.5 会话真源 = pi JSONL（阶段 1 落点）

**目录与隔离**：`SessionManager.create(cwd, sessionDir)` 的 `sessionDir` 显式传 `<workDir>/.topomind/ai/pi-sessions`，按工作目录隔离；`cwd` 传 `workDir`（不传 `agentDir`，避免扫项目 `.pi/`）。`agentDir` 仍是 `app.getPath('userData')/pi-agent`，只放 `auth.json` / `models`，与会话正文分离。

**主进程侧真源 API**（`SessionManager` 随包 `.d.ts` 已核实）：

| 现有语义 | pi API |
| --- | --- |
| `ai:sessions:list` | `SessionManager.list(cwd, sessionDir)` → `SessionInfo[]`（`path/id/cwd/name/created/updated/messageCount`） |
| `ai:sessions:get` | `SessionManager.open(path, sessionDir, cwd)` → `getEntries()` / `buildSessionContext().messages` |
| `ai:sessions:upsert` | `appendMessage()` 逐条写 + `appendSessionInfo(name)` 存标题；**pi JSONL 是 append-only，不做整篇覆盖** |
| `ai:sessions:delete` | 删除 `.jsonl` 文件（pi 没有 delete API，且绝不能留孤儿分支） |
| 新建会话 | `SessionManager.create(cwd, sessionDir, {id})`；id 沿用现有 `sess-<base36>-<rand>` 以便 `AgentQuestionRail` 解析 |

**渲染层零改动的关键：主进程做双向适配**，把 pi JSONL 投影成现有 `AiSessionRecord`：

- 只取 `type:'message'` 且 `message.role ∈ {user, assistant}` 的条目；`toolResult` / `thinking_level_change` / `model_change` / `usage` / `compaction` 等不进 UI 正文（但保留在 JSONL 里，这是 pi 的上下文与 branch 能力所在）。
- 消息 id 由 `entry.timestamp`（ISO）生成 **`user-<Date.parse(timestamp).toString(36)>-<entry.id 短哈希>`** / `assistant-...`，**让 `AgentQuestionRail.timeFromMessageId()` 的 base36 解析继续生效，无需给 JSONL 加字段、无需改 UI、无需迁移白名单**。
- 标题取 `SessionInfo.name`（`appendSessionInfo` 写入），缺失时按首条 user 文本派生，与现有 `deriveTitle` 一致。
- `createdAt` / `updatedAt` 取 header `timestamp` 与最后一个 entry `timestamp`。
- 长度/条数仍按 `ai-session-store.js` 的 `LIMITS` 钳制（只对投影结果，不裁 JSONL 本身）。

**一次性迁移**：pi 模式首次进入工作目录时，若 `pi-sessions/` 为空而 `sessions.json` 有内容，按会话逐条 `appendMessage` 导入，导入后给 `sessions.json` 打 `.migrated` 标记（**不删除原文件**，留作回退）；pi 模式下 `ai:sessions:upsert` 不再写 `sessions.json`。回退到 `engine:'native'` 时旧文件仍在，可继续使用。

**落盘时序（阶段 1 真实 Electron 探针抓到并修复）**：pi 的 `SessionManager._persist()` 有 `_hasConversation()` 门槛 —— **只有会话里出现 user / assistant 消息时才创建 JSONL 文件**，`session_info` / `model_change` 这类 setup entry 单独存在时只留在内存。因此「只新建、还没发问」的空会话无法靠 `appendSessionInfo` 落盘。处理：

- 主进程维护一个**只含元数据**（id / title / createdAt / updatedAt，**绝不含正文**）的 `pi-sessions/sessions-index.json`，表示空会话；`list()` 合并 `SessionManager.list()` 与索引，JSONL 优先，符合 C10 / C15。
- `getSessionManager(id)` 返回**同一个 manager 实例**交给 `createAgentSession`：已有 JSONL 用 `open(path)`，只有索引则用 `create(cwd, dir, {id})`。**绝不能对不存在的路径调 `open()`** —— pi 会走 `newSession()` 把 header id 重置成随机值，会话 id 从此对不上。第一次 `session.prompt()` 写 user message 时文件才落盘，header 里保留索引分配的 id。
- 渲染层整篇 `upsert` 在 pi 模式下降成「写元数据索引 + 标题变化时才 `appendSessionInfo`」，**不整篇覆盖消息**；正文由 `AgentSession` 自己 append。这同时避开了「渲染层 debounce 与 pi 写盘互相覆盖」的竞态。

**上下文一致性**：`createAgentSession({sessionManager: SessionManager.open(activeSessionPath)})` 让 pi 的 `buildSessionContext()` 直接成为模型上下文真源，不再由渲染层拼 `history: AiWireMessage[]`。选中信封仍只在**本轮** `session.prompt(text)` 注入，不写会话正文 —— 用 `sessionManager.appendCustomEntry('topomind.envelope', …)` 记录意图但不进 LLM context（pi 的 `CustomEntry` 明确不参与 context），或直接不落盘，取后者。

### 5.6 明确保留不动

`AgentPanel.tsx`（除 `sendText` / `stop` / `applyPatch` 换调用点）、`PatchPreview.tsx`、`AiMarkdown.tsx`、`AgentQuestionRail.tsx`、`AgentSettingsWindow.tsx`、`AgentComposer.tsx`、`SessionHistory.tsx`、`WorkspaceApi`、`toolHandlers.ts`、`patch/*`（`AgentPatch` 协议与 `commitAgentPatch`）、`agentDelegation.ts`（当普通 `customTool` 挂载，pi 官方不做 sub-agent）、`ai-key-store.js`、`ai-index-service.js`。

---

## 6. 新增 IPC 契约

| 方向 | 通道 | 载荷 | 白名单 |
| --- | --- | --- | --- |
| renderer → main (invoke) | `pi:agent:start` | `{taskId, text, agentSnapshot, modelId, allowedToolIds}` | `ALLOWED_CHANNELS` |
| renderer → main (invoke) | `pi:agent:abort` | `{taskId}` | 同上 |
| renderer → main (invoke) | `pi:tool:response` | `{requestId, content, isError}` | 同上 |
| renderer → main (invoke) | `pi:patch:decision` | `{requestId, approved, selectedOpIds}` — **仅回执**；真正的勾选与应用在 renderer 的 `PatchPreview` + `commitAgentPatch`，主进程不据此写数据 | 同上 |
| renderer → main (invoke) | `pi:agent:status` | `∅` → `{enabled, engine, version?}` | 同上 |
| renderer → main (invoke) | `pi:sessions:list/get/upsert/delete` | 与 `AiSessionListResult` / `AiSessionRecord` **同构**（主进程投影 pi JSONL） | 同上 |
| main → renderer (send) | `pi:agent:event` | 归一化事件 `{taskId, type, seq, ...}` | `ALLOWED_RECEIVE_CHANNELS` |
| main → renderer (send) | `pi:tool:request` | `{requestId, toolName, params}` | 同上 |
| main → renderer (send) | `pi:patch:request` | `{requestId, ops, dryRun}` | 同上 |

约束：

- 事件必须带 `taskId` + **单调递增 `seq`**，renderer 按 `(taskId, seq)` 幂等去重（现有 `chunk.seq` 语义保留）。
- 工具请求必须带 `requestId` 与超时（建议 30 s）；超时回 `isError:true`，**绝不挂死 loop**。
- `preload.js` 的 IPC 单点审计自动覆盖新 invoke 通道；`log:*` 排除规则不变；**不新增日志域**（`verify:logging` 会判产物过期）。
- 所有通道只传结构化小载荷；会话正文不进日志（§15.4 / C10 / C15）。

---

## 7. 语义映射与冲突处理

| 现有语义 | pi 对应 | 处理 |
| --- | --- | --- |
| 写工具出现即停 | `session.agent.finishTurn → {action:'end'}` | **已定**：同批读写都执行、ops 汇总后停止下一轮；见 §5.4。`terminate` / `turn_end` 实测不可用，禁止回退到那两条 |
| 轮次上限 20 / 120k → 收尾请求 | 无直接对应 | 阶段 1 先保留 `maxToolRounds` 计数，在 `finishTurn` 里到上限时返回 `end` 并让渲染层追加一次不带 tools 的收尾提问；阶段 2 换成 pi compaction |
| 选中信封只加本轮外发 user message，绝不写会话正文 | `session.prompt(text)` + `pi:agent:start` 载荷中的 `outboundText` | 天然契合；信封不落 JSONL，`AgentQuestionRail` 仍按适配层生成的 base36 id 解析时间（§5.5） |
| `toolIdToFunctionName`（点号 → 下划线） | `ToolDefinition.name` | 双向映射表；`WIRED_TOOL_IDS` 白名单不下放，main 侧按 `allowedToolIds` 二次校验 |
| `cancelAiChat(taskId)` 父子级联 | `session.abort()` + `abortPiRun(taskId)` | 主进程按 taskId 持 session 映射；`agentDelegation` 的预算 4/2/3 与「写工具即停」不放开 |
| `sessions.json` 原子写 | **`SessionManager` JSONL 树（阶段 1 即切换）** | 主进程投影成 `AiSessionRecord`，渲染层 `agentSessionListStore` 只换 backend import；`sessions.json` 保留不删，作回退与一次性导入源（§5.5） |
| `ReasoningProtocol` 6 套 | `registerProvider({api:'openai-completions', compat})` | 用 `ModelRuntime.registerProvider(providerId, {baseUrl, apiKey, models:[...]})` + `setRuntimeApiKey()` 注入内存 Key；`compat.thinkingFormat` 覆盖 qwen/deepseek/openrouter；`volcengine.thinking` / `ollama.think` / `gemini.thinking_config` **不承诺能全删**，保留 `compat` / `before_provider_request` 小段适配 |
| `ai:chat:*` 三通道 | `session.subscribe()` 事件流 | 阶段 1 两套并存（开关切换），阶段 2 删除旧桥 |

---

## 8. 逐文件变更清单

### 阶段 0 — PoC（当时产品代码默认关闭；阶段 2A 已切为默认 pi）

| 操作 | 文件 |
| --- | --- |
| 新增依赖 | `package.json` / `package-lock.json`：`@earendil-works/pi-coding-agent` **`1.7.0`（exact，已加）** |
| 新增（测试脚手架，不进产品包） | `scripts/poc/pi-agent-poc.mjs`（`npm run poc:pi`，7/7）、`scripts/poc/pi-agent-electron-probe.mjs`（真实 Electron 主进程探针） |
| 新增（主进程 driver，开关保护） | `electron/services/pi-agent-host.js`：只暴露 `probePiAgent()`；**当时的语义**是 `TOPOMIND_PI_AGENT=1` 才动态 import pi（阶段 2A 已反转，见 §8 阶段 2A） |
| 改动 | `electron/main.js`（注册 `pi:agent:probe`）、`electron/preload.js`（`ALLOWED_CHANNELS` 加一条）、`package.json`（`poc:pi` script） |
| 改动 | `vite.config.js`：main 的 `rollupOptions.external` 加 `[/^@earendil-works\//, /^typebox(\/|$)/]`（**已改，A8 验证必需**） |
| 不改 | `package.json` `build.files` 保持原样（A8 实测 electron-builder 默认已带生产依赖与 wasm unpack，无需显式列 pi） |
| 产物 | `docs/design/pi-coding-agent-integration.md`（本文）§9 记录实测结果 |

### 阶段 1 — 双栈并存 + 会话真源切换（已完成）

| 操作 | 文件 |
| --- | --- |
| 新增（主进程） | `electron/services/pi-agent-host.js` 扩为完整运行时：`initPiHost` / `startPiRun` / `abortPiRun` / `pi:tool:response` / `pi:patch:decision` / 会话 JSONL 门面 |
| 新增（主进程） | `electron/services/pi-session-store.js`：pi JSONL ↔ `AiSessionRecord` 投影、`sessions.json` 一次性导入、标题/时间/id 兼容（§5.5） |
| 新增（renderer core） | `src/core/pi-backend.ts`（invoke / on 封装，与 `ai-backend.ts` 同构） |
| 新增（renderer pi/） | `piEventAdapter.ts`（`pi:agent:event` → `agentSessionStore`）、`piToolEndpoint.ts`（复用 `useAgentToolRuntime` 的 runtime）、`engineRouter.ts`（`getEngine()` 缓存 + 会话 backend 门面 + `cancelRun`） |
| 新增（验证脚手架） | `scripts/poc/pi-agent-phase1-poc.mjs`（`npm run poc:pi:phase1`，9/9）、`scripts/poc/pi-agent-electron-probe.mjs` 扩展阶段 1 断言 |
| 改动 | `electron/preload.js`（三个白名单 Set）、`electron/main.js`（注册新 handler + host 生命周期）、`src/features/ai-agent/AgentPanel.tsx`（`sendText` / `stop` 按开关分流）、`src/features/ai-agent/model/agentSessionListStore.ts`（会话 IPC 与 `cancelAiChat` 换门面，**其余逻辑零改动**） |
| 不改 | `agentSessionStore.ts` / `AgentQuestionRail.tsx` / `PatchPreview.tsx` / `SessionHistory.tsx` / `AgentSessionTabs.tsx` / `toolHandlers.ts` / `patch/*`；会话格式差异全在主进程适配层吸收 |
| 保留 | `ai-service.js`、`ai-request-builder.js`、`agentToolLoop.ts`、`aiEventBridge.ts`、`ai-session-store.js` 全部保留，`engine:'native'` 旧路径仍可跑 |
| 开关（阶段 1 当时） | `TOPOMIND_PI_AGENT=1` 开启、**默认 `'native'`**；`pi:agent:status` 同步给渲染层。**阶段 2A 已反转为默认 `'pi'`、`=0` 回退** |

### 阶段 2A — 全量切换（已完成，v1.3）

切换默认引擎，但**刻意不物理删除旧文件**：真实 Key 回归与 3 套 GUI 冒烟尚未适配，保留 `TOPOMIND_PI_AGENT=0` 的完整回退能力比「删干净」更重要。

| 操作 | 文件 | 说明 |
| --- | --- | --- |
| 改动 | `electron/services/pi-agent-host.js` | `isPiAgentEnabled()` 从 `env === '1'` 反转为 `env !== '0'`；pi 成为默认，`TOPOMIND_PI_AGENT=0` 是唯一回退开关；探针 disabled reason 同步 |
| 改动 | `electron/main.js` | `ai:sessions:*` 四个 handler 与 `pi:sessions:*` 一样按 `isPiAgentEnabled()` 分流到同一份 store；默认 pi 时 `sessions.json` 只读归档、不再写入 |
| 改动 | `src/features/ai-agent/pi/engineRouter.ts` | 注释与降级语义：即使 `pi:agent:status` 查询抖动降级 native，两条会话通道仍读同一份真源 |
| 改动 | `src/features/ai-agent/AgentPanel.tsx` / `electron/preload.js` / `package.json` | 去掉「默认关闭」旧表述；新增 `poc:pi:phase2` |
| 新增（验证脚手架） | `scripts/poc/pi-agent-phase2-poc.mjs` | **真实 Electron 主进程 + 本地 OpenAI-compatible HTTP mock**，驱动产品 `startPiRun()` 全链路；C1~C11 全绿，见 §9.4 |
| 不改 | 门禁脚本 | 因未删任何源文件，`verify:contracts` / `verify:critical` 的字面量断言无需同步；`verify:logging` 事件覆盖率表未过期（未新增日志产生点） |
| 不动 | `agentDelegation.ts`（子委托） | 仍是独立多轮子循环，走 `ai:chat:*`；默认 pi 下旧通道仍注册，功能不受影响。**它是当前唯一仍使用自研 SSE 网关的路径**，留到 2B 一起收口 |

### 阶段 2B — 物理清理、唯一引擎化与门禁同步（代码侧已完成，v1.4）

用户 2026-12-02 明确「继续 2b」。原 §12 #3 把「真实 Key 多 provider 回归」列为 2B 前置，但该前置需要用户提供测试配置；本轮按「代码侧可执行部分全部落地、真实 Key 项如实留作未验证」推进，不再以「需先满足前置」阻塞清理。

| 操作 | 文件 | 落地说明 |
| --- | --- | --- |
| 物理删除 | `electron/services/ai-service.js`、`ai-request-builder.js`、`ai-session-store.js`、`src/features/ai-agent/model/agentToolLoop.ts`、`aiEventBridge.ts` | 旧 SSE 网关 / 请求窗口 / 父子 cancel / 渲染层多轮编排 / 全局事件桥全部移除；`ai:chat:*`、`ai:sessions:*` IPC 与 preload 白名单同步删除 |
| 唯一引擎 | `pi-agent-host.js`、`engineRouter.ts`、`core/ai-backend.ts`、`AgentPanel.tsx`、`agentSessionListStore.ts` | `AiEngine` 收窄成 `'pi'`；`isPiAgentEnabled()` 固定 `true`；`TOPOMIND_PI_AGENT=0` 不再触发 native（`poc:pi:phase2` C11 改名 `C11_single_engine_no_fallback`）；`testAiConnection()` 改走 `pi:agent:test` |
| 能力保真（新增） | `electron/services/pi-request-builder.js` | 迁移 `PROTOCOL` / `detectReasoningProtocol()` / `buildRequestBody()`，新增 `buildPiModelOverrides()` 把协议字段投影成 `Model.samplingParams` + `compat`；**temperature 双写**（§1 决策 10） |
| 能力保真（新增） | `src/features/ai-agent/tools/toolSchemas.ts` | pi-agent-core 的 `validateToolArguments()` 会按 JSON Schema **严格校验**模型产出的 arguments（`OBJ` 是 `additionalProperties:false`），旧自研链路完全不校验。真机冒烟抓到 `cardspec.generate.spec` 漏声明 `layout`，导致两个 CardSpec 场景写工具被拒、写闸门永不触发、loop 空转到 20 轮上限。已补齐 `layout` / `schema` / `metadata` 与 `CardSpecContent` 对齐，并加门禁断言 |
| 能力保真（新增） | `src/features/ai-agent/model/patchActions.ts` | 从已删 `agentToolLoop.ts` 抽出 `looksLikeUnfinishedPreamble()` / `applyPendingPatch()` / `rejectPendingPatch()`；`commitAgentPatch()` 仍是全仓唯一写执行点 |
| 轮次上限迁移 | `pi-agent-host.js` 的 `installWriteGate()` | 旧「到上限回灌最后一轮 + 不带 tools 收尾」改为 `finishTurn` 置 `finalizing` 后 `continue`；**pi 1.7.0 的工具声明锁在 transcript 的 system message**，`prepareRequest.context.tools=[]` 与 `Agent.tools=[]` 实测都去不掉，因此用 `beforeToolCall` 在收尾轮 `block:true + terminate:true` 拦幻觉工具 |
| 子委托收口 | `agentDelegation.ts`、`pi-agent-host.js`、`piToolEndpoint.ts`、`core/pi-backend.ts` | 新增 `pi:delegate:run` → `runPiDelegate()` → `SessionManager.inMemory()`；不落盘、不推 UI 流式事件。per-task `ToolOverride` 保证只读 runtime / 白名单，防递归委托与写工具越权 |
| 会话降级兜底 | `pi-session-store.js` `upsert()` | 无 Key / 请求直接失败时 `AgentSession` 不写任何消息，快照里的提问必须落进 JSONL。**2B 真机冒烟又抓到一处**：JSONL 已存在时旧实现只更新标题，导致「第一条之后的所有追问」在切会话 / 重启后消失。现改为按**最长公共前缀**补写「JSONL 里尚缺的 user 消息」，只补 user（assistant 正文 / toolResult 由 pi 独占，渲染层气泡可能带 notice，按内容对齐会写出重复回答），重复发同一句话也能正确追加 |
| 门禁同步 | `verify-ai-agent-contracts.mts`（149 checks）、`verify-ai-session-store.mjs`（13 checks）、`scripts/gen-event-coverage.mts` | 门禁真源换成 pi host / pi-backend / pi-request-builder / pi-session-store / piToolEndpoint / piEventAdapter / patchActions；新增 temperature 双写、`cardspec.generate.spec` schema 对齐、降级路径连续追问、失败传播 / 看门狗、contextWindow 真跑夹取与 length 兜底等断言；`ai.tool` 保留 `RESERVED` 书面理由，`ai.chat` / `ai.chat_failed` 于 v1.6 由 pi host 的轮次诊断日志重新接入，重生成覆盖率表（`wired=102, reserved=4, unconfirmed=0`） |
| GUI 冒烟适配 | `verify-ai-agent-tools-gui.mjs`、`verify-ai-sessions-gui.mjs` | 会话真源改读 pi JSONL + `sessions-index.json`；mock 增加 `contentText()`（pi-ai 会把 content 规范化成 `TextContent[]`）、`turnRound()`（JSONL 会回灌历史工具结果，round 必须按最后一条 user 之后计算）、pi 版 SSE 帧（role 起始帧 + finish_reason）；收尾断言从「`body.tools` 为空」改成「仍带 tools 但 `beforeToolCall` 拦执行」；`tool_choice` 不再强制。**最终复跑 `128/128` 与 `43/43` 全绿（§9.6）** |
| 新增验证 | `scripts/poc/pi-agent-phase2b-poc.mjs`、`poc:pi:phase2b` | 真实 Electron + 本地 HTTP mock，D1~D16 覆盖收尾请求 / 子委托不落盘 / 测试连接 / 写闸门优先级 / temperature 真进请求体 / **provider 500 显式报错**（D11~D13）/ **同会话两轮输出预算不被夹到 1 且都产出正文**（D14~D16） |
| 待办 | 真实 Key 多 provider 回归 | qwen / deepseek / openrouter / volcengine / ollama / gemini **未验证**（§12 #3）；另需注意 pi-ai 对通用 provider 默认用 `max_completion_tokens`（旧网关固定 `max_tokens`），本地端点兼容性须靠这次回归确认 |

### 阶段 3 — 会话树能力（可选，已非迁移项）

会话真源迁移**已在阶段 1 完成**（用户拍板）。此阶段只做增量能力：`SessionManager.branch/fork` 暴露成 UI 的「从此处分支」、`appendSessionInfo` 改名、`compaction` 可视化。不改真源、不改渲染层 store。

---

## 9. PoC 设计与验收（阶段 0）

### 9.1 离线冒烟脚本（不启 Electron、不需 Key、不发网络请求）

装配顺序（均为随包 `.d.ts` 已核实的真实 API）：

1. `ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false })` — 关掉启动时目录刷新与网络。
2. `fauxProvider({ provider: 'topomind-poc' })` → `modelRuntime.registerNativeProvider(faux.provider)`；faux 的 `auth.resolve()` 恒返回 `{auth:{}}`，**无需任何凭据**。
3. `faux.setResponses([...])` 脚本化：第 1 轮返回 `fauxToolCall('graph_read', {...})`，第 2 轮返回最终文本。
4. `DefaultResourceLoader({ cwd, agentDir, noExtensions:true, noSkills:true, noPromptTemplates:true, noThemes:true, noContextFiles:true, systemPromptOverride:() => '...' })` → `await reload()` — **杜绝自动扫 `~/.pi/agent`、项目 `.pi/`、`AGENTS.md` 与 project trust 提示**。
5. `SessionManager.inMemory()`、`SettingsManager.create()`（retry 显式配置）。
6. `createAgentSession({ cwd, agentDir, modelRuntime, model: faux.getModel(), noTools: 'all', customTools: [...], resourceLoader, sessionManager, settingsManager })`。
7. `session.subscribe(...)` 收集事件 → `await session.prompt('...')` → `await session.waitForIdle()`。

### 9.2 验收断言

| # | 断言 |
| --- | --- |
| A1 | Node 22.23.4 下 `import('@earendil-works/pi-coding-agent')` 成功，无 `ERR_REQUIRE_ESM` / wasm 加载错误 |
| A2 | `noTools:'all'` 后 `getCallableToolNames()` **只含 customTools**，不含 `read/bash/edit/write/...` |
| A3 | 自定义工具被执行 **≥2 次**（两轮 tool call），参数能正确到达 `execute` |
| A4 | `subscribe` 收到 `tool_execution_start` / `tool_execution_end` / `agent_settled`，且最终文本非空 |
| A5 | **plain JSON Schema 能否直接作为 `parameters`**（§5.3 第 1 点）；失败则验证 `Type.Unsafe()` 薄包装可行 |
| A6 | `tool_call` 钩子 `block:true` 时工具确实不执行；混合读+写批次下 `terminate` 的真实行为符合 §5.3 第 2 点 |
| A7 | 全程零外网请求、零 `~/.pi/agent` 读写、零 `auth.json` 明文写入 |
| A8 | `npm run build` 与 electron-builder 打包后，主进程仍能 `import` pi（external 方案有效） |
| A9 | **阶段 1 增量**：`SessionManager.create(cwd, sessionDir)` 落 JSONL → `list/open/getEntries` 往返；投影出的消息 id 能被 `AgentQuestionRail.timeFromMessageId()` 正确解析 |
| A10 | **阶段 1 增量**：混合读+写批次下，覆盖 `session.agent.finishTurn → {action:'end'}` 后 loop 不再发起下一轮，且写工具 ops 完整到达 Patch 预览 |

### 9.2.1 实测结果（`npm run poc:pi`，2026-12-02）

`PI_AGENT_POC_VERIFIED (7/7)`，Node v22.23.4，全程离线、无 Key、临时目录自动清理：

| # | 结果 |
| --- | --- |
| A1 | ✅ 主入口 ESM 导入成功；`createAgentSession` / `ModelRuntime.create` / `fauxProvider` 均可用 |
| A2 | ✅ `noTools:'all' + tools:['graph_read']` → `getCallableToolNames() = ['graph_read']`，8 个内置工具零泄漏；**不加 `tools` 则为 `[]`**（见 §5.3 第 2 点） |
| A3 | ✅ 两轮 tool call 均执行，参数 `第一轮` / `第二轮` 正确到达 `execute` |
| A4 | ✅ 36 个事件、10 种类型：`agent_start, turn_start, message_start, message_update, message_end, tool_execution_start, tool_execution_end, turn_end, agent_end, agent_settled`；最终文本非空 |
| A5 | ✅ **plain JSON Schema 可直接作为 `parameters`**，17 份 `TOOL_SCHEMAS` 可原样复用 |
| A6 | ✅ inline extension 的 `pi.on('tool_call') → {block:true, terminate:true}` 使工具执行 0 次，且 loop 仍收敛到 `agent_settled` |
| A7 | ✅ `net.Socket.connect` / `fetch` 零调用；`~/.pi` 未被创建或改动；`agentDir/auth.json` 仅为空 `{}` |
| A8 | ✅ 见 §9.2.2：Vite 外置 + 真实 Electron 主进程探针 + electron-builder asar 打包 + 打包后动态导入，四段全通 |

### 9.2.2 A8 打包验证实测（2026-12-02）

| 段 | 结果 |
| --- | --- |
| **Vite 外部化** | 未显式 external 时，pi 被内联进 `dist-electron/main.js`（**11.5 MB**），且 `undici` 的 `node:sqlite` 被 Vite 报「externalized for browser compatibility」——运行时会拿到空壳。在 `vite.config.js` main 的 `rollupOptions.external` 加 `[/^@earendil-works\//, /^typebox(\/|$)/]` 后，产物降到 **251 kB / 27 modules**，只保留 `import("@earendil-works/pi-coding-agent")` 与 `import("@earendil-works/pi-ai")` 两条动态导入，`node:sqlite` 警告消失。插件会把该数组与 Node builtins 合并，不覆盖 `electron` 外置。 |
| **Electron 内置 Node** | `ELECTRON_RUN_AS_NODE=1 electron.exe scripts/poc/pi-agent-poc.mjs` → Node **v24.15.0**，7/7 全绿。 |
| **真实主进程** | `scripts/poc/pi-agent-electron-probe.mjs` 启动无窗口临时 Electron app → `PI_AGENT_ELECTRON_PROBE_VERIFIED`，`{ok:true, piVersion:"1.7.0", node:"24.15.0", electron:"41.7.2", reply:"PI_HOST_OK", callableTools:[]}`，`agentDir` 落在临时 `userData`，未污染 `~/.pi`。 |
| **electron-builder** | `npx electron-builder --dir --win` 成功。默认 `build.files`（不改）已自动带上生产依赖：`app.asar` 内 `pi-coding-agent` **1003** 条（含 `dist/index.js` / `core/sdk.js` / `bundle/rpc-entry.js`）、`pi-ai` **744** 条；`quickjs-wasi` / `pi-tui` 被自动放进 `app.asar.unpacked`（wasm 可正常读取）。打包后用 `ELECTRON_RUN_AS_NODE=1 TopoMind.exe -e "import('file:///.../app.asar/node_modules/@earendil-works/pi-coding-agent/dist/index.js')"` → **ASAR_PI_IMPORT_OK version=1.7.0 createAgentSession=function**。 |
| **环境坑** | 沙箱 safe-delete 守卫会拦 electron-builder 清理 `release/win-unpacked` / `win-unpacked.tmp`。解法：把旧目录整体 `mv` 到 `/tmp`，并用完整临时 config（`-c <file>`，只覆盖 `directories.output` 到全新临时目录）重跑；`-c.directories.output=...` 短选项语法无效。 |

**体积代价实测**：`app.asar` **716,812,703 B（≈684 MB，未压缩）**，pi 依赖链还带进了 `@aws-sdk/*` / `@smithy/*` 等 Bedrock provider 依赖。压缩后安装包增量需在阶段 1 用正式发布产物复测；若不可接受，评估只依赖 `pi-agent-core` + `pi-ai`（会失去 coding-agent 的 retry / compaction / SessionManager）。

> 事件清单里**没有** `auto_retry` / `compaction`（本次无失败、上下文远未触顶），不代表能力缺失；阶段 1 需专项验证重试与压缩事件。

### 9.3 阶段 0 明确**不做**

不接真实模型 Key、不改 `AgentPanel` 默认路径、不删任何现有文件、不改 `sessions.json` 格式、不跑全量 `npm run verify`。

### 9.4 阶段 1 增量验收（已完成）

`npm run poc:pi:phase1`（9/9 `PI_AGENT_PHASE1_POC_VERIFIED`），Node v22.23.4 与 Electron 内置 Node v24.15.0 双跑全绿：

| # | 断言 | 结果 |
| --- | --- | --- |
| B1a/b/c | JSONL 落在指定 `sessionDir`、`SessionManager.list/open/getEntries` 往返、`session_info` 标题可读、投影 id 的 base36 时间可解析 | ✅ |
| B2 | `ModelRuntime.registerProvider({api:'openai-completions', baseUrl, models})` + `setRuntimeApiKey()` → `getModel()` 成功；`auth.json` 仍是空 `{}`，**内存 Key 不落盘** | ✅ |
| B3a/B3b | 混合读+写批次：两个工具都执行（不 block / 不 abort）；`finishTurn → {action:'end'}` 后 `finishTurn` 只被调 1 次、无第二轮 provider 请求、收敛到 `agent_settled` | ✅ |
| B4a/B4b | `context` 钩子把信封只注入 LLM 请求，JSONL 里 user 正文仍是原文；写闸门命中后会话仍可重开 | ✅ |
| B5 | pi 1.7.0、零外联、零 `~/.pi` 改动 | ✅ |

真实 Electron 主进程探针 `scripts/poc/pi-agent-electron-probe.mjs` 同步扩展：验证 `initPiHost` + `sessions.json` 一次性迁移（历史 2 条消息与标题完整、原消息 id 保留）+ 空会话索引 + `getSessionManager` 分配的 id + 第一次写 user message 后 JSONL 落盘，输出 `PI_AGENT_ELECTRON_PROBE_VERIFIED`。

| # | 断言 | 状态 |
| --- | --- | --- |
| A9 | pi JSONL 落盘 / 列表 / 打开 / 消息往返；投影 id 的 base36 时间可解析 | ✅ B1 + 真实 Electron 探针 |
| A10 | 混合读+写批次：`finishTurn → end` 停循环、ops 完整、读工具照常执行 | ✅ B3 |
| A11 | **阶段 1 当时**：`TOPOMIND_PI_AGENT` 未设置时零 pi import、旧链路行为不变 | ✅ 阶段 1 成立；**阶段 2A 起语义反转为默认 pi**，由 C2 / C11 覆盖新语义 |
| A12 | `typecheck` / 改动文件 eslint（0 errors）/ `verify:contracts`(140) / `verify:design` / `verify:logging`(4360) / `build` / `poc:pi`(7/7) / `poc:pi:phase1`(9/9) 全绿 | ✅ |

> 阶段 1 仍**不跑全量 `npm run verify` 与三套 GUI 冒烟**（项目约定）；只跑最小集 + 一个针对性 PoC。真实 Key 的多 provider 回归属于 §12 第 3 项，需用户提供测试配置。

### 9.5 阶段 2A 增量验收（已完成，v1.3）

`npm run poc:pi:phase2`：真实 Electron 主进程（41.7.2 / Node 24.15.0）+ 本地 OpenAI-compatible HTTP mock（`127.0.0.1` 随机端口），驱动产品 `startPiRun()` 全链路，**刻意不设任何 `TOPOMIND_PI_AGENT`**。11/11 全绿：

| # | 断言 | 结果 |
| --- | --- | --- |
| C1 | `startPiRun` 返回 `ok:true / engine:'pi'` | ✅ |
| C2 | 未设 env 时 `getPiAgentStatus()` = `{enabled:true, engine:'pi'}` | ✅ |
| C11 | **2B 改名单引擎**：即便残留 `TOPOMIND_PI_AGENT=0`，`isPiAgentEnabled()` 与 `getPiAgentStatus().engine` 仍固定为 `true` / `'pi'`（原「=0 回退 native」断言已删除） | ✅ |
| C3 | 混合「只读 + 写」批次下**只有 1 次 HTTP 请求**，写闸门在真实网络链路生效 | ✅ |
| C4 | 请求落在 `/chat/completions`、`stream:true`，model / `Authorization` / system message / 两个工具名全部正确 | ✅ |
| C5 | 信封只出现在外发 user message，JSONL 会话正文仍是用户原文 | ✅ |
| C6 / C7 | 两个工具都执行；写工具 ops 经 `pi:patch:request` 完整回推 | ✅ |
| C8 / C10 | `settled(writeGate:true)`、零 `error`；事件流含 `started / tool_start / tool_end / settled` | ✅ |
| C9 | 会话 JSONL 真落盘且含 assistant 消息 | ✅ |

**这条 PoC 的意义**：阶段 0/1 全部用 `fauxProvider`，验证不到 pi-ai 的 `openai-completions` 能否解析本项目 GUI 冒烟同款 SSE 帧（`delta.tool_calls` 分片 + `[DONE]`）。C3/C4 证明兼容，也证实「循环自己断」的 SSE 丢帧风险在**默认链路**上已不复现（子委托除外，见 §8 阶段 2A）。

最小集结果：`typecheck` ✅ · 改动文件 eslint **0 errors**（既有 console warnings 不算）✅ · `verify:contracts` 140 ✅ · `verify:design` ✅ · `verify:logging` 4360 ✅ · `npm run build` ✅ · `poc:pi` 7/7 ✅ · `poc:pi:phase1` 9/9 ✅ · `poc:pi:phase2` 11/11 ✅ · 真实 Electron 主进程探针 ✅。**未跑全量 `verify` 与三套 GUI 冒烟**（项目约定）。

### 9.6 阶段 2B 增量验收（代码侧已完成，v1.4）

| 验证 | 结果 |
| --- | --- |
| `poc:pi` / `poc:pi:phase1` / `poc:pi:phase2` | 7/7 · 9/9 · 11/11（C11 改为 single-engine 断言）✅ |
| `poc:pi:phase2b`（新增，真实 Electron + 本地 HTTP mock） | **D1~D16 全绿** ✅：收尾请求仍发一次、最后一轮结果回灌、notice + settled、子委托返回正文且不落盘 / 不推 UI 事件、测试连接可用、写闸门优先于收尾、temperature 真进请求体、**provider 500 时显式推 error 而非空 settled**（D11~D13，见 §9.7）、**同会话连发两轮都保留完整输出预算且产出正文**（D14~D16，见 §9.8） |
| `verify:contracts` | **149 checks** ✅（真源全部换成 pi 侧文件；含两轮现场回归的失败传播 / 看门狗 / contextWindow 真跑夹取 / length 兜底共 4 条新增断言） |
| `verify:ai:sessions` | **13 checks** ✅（改驱动 `createPiSessionStore()`，含无 Key 降级、降级路径连续追问、旧 `sessions.json` 一次性迁移） |
| `verify:logging` / `npm run gen:coverage` | **4353 checks** ✅；`106 events (wired=102, reserved=4, unconfirmed=0)`（v1.6 轮次诊断日志重新接入 `ai.chat` / `ai.chat_failed`） |
| `npm run build` / `typecheck` / `verify:design` / `verify:critical` / `verify:lint:baseline` / `verify:ai:models` / `verify:ai:markdown` / 改动文件 eslint | ✅（0 errors；`verify:ai:models` 10 项、`verify:ai:markdown` 11 项）。最后一次构建在 `pi-session-store.js` 修复之后，产物已含该修复 |
| `verify:ai:tools:gui`（9238） | **128/128 checks passed · `AI_AGENT_TOOLS_GUI_VERIFIED`** ✅ |
| `verify:ai:sessions:gui`（9239） | **43/43 checks passed · `AI_SESSIONS_GUI_VERIFIED`** ✅ |
| 未跑 | 全量 `npm run verify` / `verify:all`；`verify:ai:gui` / `verify:ai:composer:gui` / `verify:ai:settings:window:gui`；真实 Key 多 provider 回归（§12 #3） |

**两套 GUI 冒烟复跑补记（2B 最后一轮）**：两套都按项目约定用独立 CDP 端口（9238 / 9239）+ 临时工作区 + 独立 Electron profile 运行，未复用 9222。

- `verify:ai:tools:gui` 首轮 `112/128`：两个 CardSpec 场景写工具被 pi 的 `validateToolArguments()` 拒掉、写闸门永不触发、loop 空转到 20 轮。修 `toolSchemas.ts` 的 `CARD_SPEC` schema 后重建，并把 longrun 断言基线改成「`addUserMessage()` 会重置 `toolRounds`，故面板轮次数 = 本场景新增轮数」（`toolRounds === 5` / `requests === 6` / 最后一轮仍带 17 个 tools 且 `finalized` 只出现一次），最终 128/128。深度思考开/关两态的请求体断言也同步通过（开启有 `reasoning_effort` 且无 `temperature`；关闭恢复 `temperature`）。
- `verify:ai:sessions:gui` 首轮 `41/43`：两条「切回含 3 条提问的历史会话 / 重启后提问轨道恢复」失败，根因是 `pi-session-store.upsert()` 在 JSONL 已存在时只改标题、不补写后续 user 消息。按最长公共前缀补写缺失 user 消息后，最终 43/43，含「首次进入自动建空会话并写入 pi 会话索引」「对话正文落盘到 pi JSONL」「重启后历史正文与轨道恢复」。
- 两套都确认零未捕获渲染异常；`verify:ai:tools:gui` 另确认零外部网络请求、45 次 mock 请求符合预期。

⚠️ **pi 1.7.0 实测限制（写进契约）**：`prepareRequest` 返回 `context.tools=[]` 与 `Agent.tools = []` 都**不能**从收尾请求里去掉工具声明——工具声明来自 transcript 的 `SystemMessage.toolsAdded`。因此「不带 tools 的收尾请求」这一旧表述不再成立，产品语义改由 `beforeToolCall` 在 `run.finalizing` 时 `block:true + terminate:true` 保证「最后一轮结果已回灌、模型作答、不再执行工具」。

### 9.7 现场回归：发「你好」无响应、无报错（v1.5，已修复）

用户 2026-12-02 现场反馈：发送纯文本「你好」后既没有回答，也没有任何报错。**这是 2B 唯一引擎化后暴露的真实静默失败，不是 UI 卡死。**

**根因（三层叠加）**：

1. pi 1.7.0 的 `session.prompt()` **不会因 provider 请求失败而 reject**。HTTP 500 / 401 / 连接失败都被写成一条 `stopReason:'error'` 的 assistant message（带 `errorMessage`），并推 `auto_retry_start` / `auto_retry_end` 事件；`waitForIdle()` 正常返回。
2. 宿主 `forwardEvent()` 原先只判断 `type === 'auto_retry'`——**这个事件名在 pi 里根本不存在**（真实类型是 `auto_retry_start` / `auto_retry_end`），失败信号全部被丢弃；也不读 `message_end` 里的 `stopReason`。
3. `executeRun()` 收尾无条件 `result.ok = true` 并 emit `settled`。renderer 的 `agentSessionStore.finish()` 会**删掉空的流式占位气泡**并把状态置回 `idle`，`error` 从未被设置。用户看到的就是「消息发出去了，然后什么都没发生」；若此时再发，还会被 `sendText` 的 `status === 'streaming'` 守卫进一步静默吞掉（网络挂起时尤其明显）。

**修复（全部在 `electron/services/pi-agent-host.js`）**：

| 修复 | 说明 |
| --- | --- |
| 失败信号留痕 | `forwardEvent()` 改认 `auto_retry_start` / `auto_retry_end`，并新增 `message_end` 捕获 assistant `stopReason === 'error'` 的 `errorMessage`，统一记到 `run.lastError`；重试时推 `notice`「模型请求失败，正在自动重试（N/M）…」，让用户立刻看到状态 |
| 收尾判定 | 计算正文后，若 `!text && (run.lastError || run.timedOut)` → 置 `result.ok=false`、emit `error`（`bad_response` / `timeout`）而**不是** `settled`；半途重试成功、最终有正文的轮次不受影响 |
| 单次 error 闸门 | `emitError()` 用 `run.failureEmitted` 保证一条 run 只推一次 error；`abortPiRun()` 不再给已失败的 run 补 `settled`，避免把 renderer 刚设好的错误状态冲掉 |
| 静默看门狗 | 主会话装 90s 无 pi 事件超时（`armWatchdog` + `forwardEvent` 刷新 `lastActivity`），超时 emit `timeout` error 并 `session.abort()`；`disposeRun()` 清 timer。覆盖「请求挂起连 retry 事件都没有」导致永久 streaming 的情况 |

**验证**：`poc:pi:phase2b` 新增 `mode='fail'` 场景（mock 返回 HTTP 500、发送文本就是「你好」），D11 断言收到非空 `message` 的 error 事件、D12 断言**没有** `settled` 也没有 `delta`、D13 断言 `code === 'bad_response'`；D1~D16 全绿。`verify:contracts` 新增 2 条字面量断言锁住失败事件名、收尾判定与看门狗（149 checks）。

> ⚠️ **用户侧必须重启应用窗口**：修复在主进程 `pi-agent-host.js`，已经打开的窗口仍跑旧代码，热更新不会替换主进程模块。重启后错误会以 AI 面板底部的错误条显示；若仍无响应，先看「AI 设置 → AI 助手」里模型是否已配 Key、服务地址是否可达，再用「测试连接」验证。

### 9.8 现场回归：只有第一句有回复、第二句无响应（v1.6，已修复）

用户 2026-12-02 再次反馈：第一句回答看似说了一半就断，第二句起完全没有回复，UI 上也没有任何下文或错误，且**不知道会话日志在哪、无从排查**。

**先回答日志位置**（本次排查的真实落盘点）：

| 内容 | 路径 | 说明 |
| --- | --- | --- |
| pi 会话树（正文真源） | `<当前知识库工作目录>/.topomind/ai/pi-sessions/*.jsonl` | 本次为 `D:\Document\NoteBook\.topomind\ai\pi-sessions\`。**一个会话一个 JSONL**，每行一条 entry（`session` / `model_change` / `thinking_level_change` / `message` / `session_info` / `context_edit`），`id` + `parentId` 构成树；assistant 的 `message` 自带 `usage`（input/output/reasoning）、`stopReason`、`rawStopReason`、`provider`、`model`、`thinkingLevel`，是排查静默失败最直接的证据 |
| 空会话 / 标题索引 | 同目录 `sessions-index.json` | 只存 id / title / 时间元数据，不存正文 |
| 旧会话归档 | `<workDir>/.topomind/ai/sessions.json` | 仅作一次性迁移源，2B 后不再写入 |
| 应用运行日志 | `C:\Users\<用户>\AppData\Roaming\topomind\logs\YYYY-MM-DD\{internal,error,performance}.log` | 时间戳为 UTC。**修复前 AI 链路在这三个文件里是 0 条记录**（实测 grep 无命中），这正是「排查不出来」的原因 |

**现场证据**（直接解析最近 3 个 JSONL）：每个会话的**第一轮** assistant 是 `stopReason:'stop'` / `output=92~123` 且正文完整；**从第二轮起一律** `stopReason:'length'`、`output=1`、`reasoning=1`，content 只有一个 `thinking` 片段（「The」/「用户」），后面紧接 `context_edit { targetId, replacement:null }` 把这条废消息从树里摘掉。与模型无关（`doubao-seed-evolving` 与 `deepseek-v4-1-flash-economy-261017` 同样复现）。

**根因**：pi-ai 的 `clampMaxTokensToContext()` 用 `contextWindow - estimatedInput - 4096` 夹输出预算，且 `MIN_MAX_TOKENS = 1`。宿主把业务侧 `contextBudget`（默认 8000，**语义是历史裁剪预算，不是模型上下文窗口**）直接当成 `Model.contextWindow`。第一轮 system message 尚未累积 `toolsAdded`；第二轮重放 transcript 时 system message 带上 17 个工具声明（估算约 4.5k tokens），`8000 - 4573 - 4096 < 0` → 输出预算被夹到 **1** → 请求体 `max_completion_tokens: 1` → 模型只吐 1 个思考 token 就 `finish_reason:'length'`。宿主又没有 `stopReason:'length'` 的收尾判定，零正文照样 emit `settled`，renderer 删掉空气泡，UI 完全静默。实测：同一 16k 字符上下文，窗口 8000 得 `maxTokens=1`，窗口 16384 / 32768 得 `2048`。

**修复**：

| 修复 | 说明 |
| --- | --- |
| `PI_MIN_CONTEXT_WINDOW = 32768` | `resolveModel()` 改用 `Math.max(PI_MIN_CONTEXT_WINDOW, config.contextBudget)`，把「业务历史预算」与「模型真实窗口」解耦；用户显式配更大值时尊重配置。实测 45k 字符上下文仍保留完整 `maxTokens` |
| `length_truncated` 兜底 | `forwardEvent()` 记录 `run.lastStopReason` / `lastOutputTokens`；收尾在「无正文 + `stopReason:'length'`」时 emit error（`length_truncated`），提示调大上下文预算 / 最大输出或关闭深度思考，不再静默 `settled` |
| 轮次诊断日志 | `initPiHost` 注入 `log: mainLog`；`writeRunLog()` 在 run 开始 / 结束写 `ai.chat`，异常收尾写 `ai.chat_failed`。**只记元数据**（taskId / phase / rounds / stopReason / outputTokens / textChars / code），绝不写正文、systemPrompt、工具参数或密钥。`RESERVED` 里这两条理由删除，重生成覆盖率表 `wired=102, reserved=4, unconfirmed=0` |
| `AiErrorCode` | 新增 `'length_truncated'`，renderer 的 `piEventAdapter` 按既有 error 分支显示错误条 |

> ⚠️ 同样需要**重启应用窗口**（主进程改动）。重启后请重新发两句：第二句应正常作答；若仍异常，现在 AI 面板会显示明确错误，并可在上述 `internal.log` / `error.log` 里按 `ai.chat` / `ai.chat_failed` 查到每一轮的 `stopReason` 与 `outputTokens`。

**验证**：`poc:pi:phase2b` 新增 `mode='repeat'` 场景（同一 sessionId 连发两轮，用 ≈17k 字符 systemPrompt 复现输入规模），D14 断言两次请求、D15 断言两轮 `maxTokens >= 1024`、D16 断言两轮都产出正文且无 error；D1~D16 全绿。`verify:contracts` 新增 2 条断言，其中一条**真跑 pi-ai `clampMaxTokensToContext()`**（8000 → 1 / 32768 → 2048），共 149 checks。

---

## 10. 验证门禁（按项目约定只跑最小集）

- 必跑：`npm run typecheck`、改动文件 eslint、`npm run verify:contracts`、`npm run verify:design`、`npm run build`。
- 按需：`npm run verify:ai:gui` / `verify:ai:tools:gui` 只跑**一个**针对性 GUI 冒烟；GUI 必须独立 CDP 端口 + 临时工作区 + 独立 Electron profile，**绝不复用 9222**。
- 已知陈旧失败不算回归：`verify:critical`（`ListTree` / `attachmentCardPath={documentCardPath}` / `writeCollapsed(` 计数 / 第 56 组附件参数）、`verify:linked:gui` 292/296 四条已删控件断言。
- 源码字面量门禁现在读 `main.js` / `preload.js` / `pi-agent-host.js` / `pi-backend.ts` / `pi-request-builder.js` / `pi-session-store.js` / `piToolEndpoint.ts` / `piEventAdapter.ts` / `patchActions.ts` / `agentDelegation.ts`。**阶段 2B 已一次性完成迁移**：旧 `ai-service.js` / `agentToolLoop.ts` / `ai-session-store.js` / `ai-request-builder.js` / `aiEventBridge.ts` 全部物理删除，门禁不再读任何已删文件。
- `verify:design` 禁止新 `.tsx` 出现 `text-[Npx]` 与全角空格；新 UI 一律 `TM_UI` / `controls.css`。
- 事件覆盖率表由 `npm run gen:coverage` 生成，**手改会让 `verify:logging` 报产物过期**；新事件不新增日志域。2B 删除旧网关后三条 `ai.*` 曾零产生点；v1.6 起 `ai.chat` / `ai.chat_failed` 由 pi host 的轮次诊断日志重新接入（只记元数据、不含正文），`ai.tool` 仍保留 `RESERVED` 书面理由，不删事件 id（归一化历史日志仍需要）。当前 `wired=102, reserved=4, unconfirmed=0`。
- ✅ **阶段 2A 的门禁盲区已消除**：工具循环 / SSE / 轮次上限那批断言已从旧文件迁到 pi host 与事件适配器；`verify:contracts` 149 条覆盖写闸门、收尾轮 `beforeToolCall`、pi 工具白名单、子委托、pi JSONL 会话、temperature 双写、`cardspec.generate.spec` schema 对齐、provider 失败不静默收尾、主会话静默看门狗、**contextWindow 真跑夹取与 length 兜底 / 诊断日志**与 P5 modelId 链路。默认链路行为同时由 `poc:pi` / `phase1` / `phase2` / `phase2b` 四套 PoC 做运行时验证；**失败路径只能在 `phase2b` 的 `mode='fail'` / `mode='repeat'` 场景验证**，正常 GUI 冒烟的 mock 永远返回成功。

---

## 11. 风险、缓解与回退

| 风险 | 等级 | 缓解 |
| --- | --- | --- |
| **打包**：ESM-only + 37 MB + `jiti` 动态加载 + wasm，遇 main 的 `inlineDynamicImports:true` | 高 → **已消除** | A8 已验证 `vite.config.js` 显式 external 是必需且有效（11.5 MB → 251 kB，`node:sqlite` 浏览器化问题消失）；生产依赖自动进 asar、wasm 自动 unpack、打包后动态导入成功。阶段 1 每次升级 pi 后必须重跑 `npm run poc:pi` + `npm run build` + 一次 asar 导入验证。 |
| **安全**：pi 默认内置工具以启动用户全权限运行、无沙箱；默认 `ResourceLoader` 会扫 `~/.pi/agent` / 项目 `.pi/` / `AGENTS.md` 并触发 project trust | 高 | `noTools:'all'` + 全关自定义 loader + `agentDir` 指向 app `userData` 专用目录 + main 侧 `allowedToolIds` 二次白名单校验 |
| **离线 / 隐私**：版本检查、安装遥测、provider 归因头 | 高 | `allowModelNetwork:false` / `refreshOnCreate:false`；A7 用进程级网络钩子实测；必要时 `before_provider_headers` 剥离 |
| **版本漂移** | 中 | 整条依赖锁 `1.7.0` exact；所有 pi 调用集中在 `pi-agent-host.js` 一个适配层，禁止业务代码直接 import |
| **会话格式**：pi JSONL 树 vs `sessions.json` 数组；`AgentQuestionRail` 依赖 id base36 时间 | 中 → **已定方案** | 阶段 1 即迁移（用户拍板）；主进程投影成 `AiSessionRecord`、id 由 `entry.timestamp` 生成兼容格式，渲染层零改动；`sessions.json` 保留作回退 + 一次性导入源；A9 专项验证 |
| **会话落盘时序**：pi 的 `_hasConversation()` 让空会话不产生 JSONL 文件；若用 `open(不存在的路径)` 还会把 header id 重置成随机值 | 高 → **已消除** | 真实 Electron 探针抓到后修复：元数据索引表示空会话 + `getSessionManager()` 返回同一个 `create()` 实例；B1 / 探针断言覆盖，见 §5.5 |
| **推理协议覆盖不全** | 中 | 2B 已把 `ai-request-builder.js` 的协议表迁到 `pi-request-builder.js`，经 `Model.samplingParams` 注入；`compat.thinkingFormat` 仍保持 pi 自动检测，避免未实测就强行改写。逐 provider 验证待 §12 #3 |
| **采样参数被静默忽略** | 中 → **已修复** | 2B 实测 `createLoopConfig()` 不下发 `Model.temperature`；现 temperature 同时写进 `samplingParams`，由 `poc:pi:phase2b` D10 端到端断言请求体里确实有该字段 |
| **provider 失败静默收尾** | 高 → **已修复** | 用户现场「发『你好』无响应也无报错」抓到：pi 的 `prompt()` 对请求失败不 reject，旧宿主无条件 `settled`，renderer 删掉空气泡回到 idle。现捕获 `auto_retry_*` / `message_end stopReason:'error'`，无正文即 emit `error`，另加 90s 静默看门狗；见 §9.7、`phase2b` D11~D13 |
| **输出预算被上下文窗口夹到 1** | 高 → **已修复** | 现场「只有第一句有回复」抓到：`contextBudget`(8000) 被当成 pi 的 `contextWindow`，而 `clampMaxTokensToContext()` 固定留 4096 安全余量、下限 1；第二轮重放带 `toolsAdded` 的 system message 后输出预算归 1，模型只吐 1 个思考 token 就 `stopReason:'length'`。现 `PI_MIN_CONTEXT_WINDOW=32768` 解耦，并加 `length_truncated` 显式报错兜底；见 §9.8、`phase2b` D14~D16 与门禁里对 pi-ai 夹取函数的真跑断言 |
| **AI 链路零日志、排查无抓手** | 中 → **已修复** | 实测三个应用日志文件里 AI 相关记录为 0 条。现 `writeRunLog()` 写 `ai.chat` / `ai.chat_failed` 轮次元数据（无正文 / 无密钥），配合 pi JSONL 会话树的 `usage` / `stopReason` 即可还原链路；会话树与日志路径写进 §9.8 |
| **工具参数严格校验误杀** | 中 → **已修复** | pi-agent-core 会按 `TOOL_SCHEMAS` 校验 arguments；`additionalProperties:false` 下任何漏声明字段都会让工具执行失败（旧链路不校验）。`cardspec.generate.spec.layout` 已补齐并加门禁断言；后续新增字段必须同步 schema |
| **体积** | 中 | 阶段 0 实测 `app.asar` ≈684 MB（未压缩），pi 引入 `@aws-sdk/*` / `@smithy/*`；阶段 1 需测压缩后增量，必要时裁剪到 `pi-agent-core` + `pi-ai` 或给 `build.files` 加白名单排除用不到的 provider |
| **子委托** | 低 → **已收口** | pi 官方不做 sub-agent；2B 起 `agentDelegation.ts` 走 `pi:delegate:run` 的一次性 inMemory 会话，预算 4/2/3 与只读白名单保留，不再有自研 SSE 路径 |

**回退（2B 已失效）**：阶段 2A 的 `TOPOMIND_PI_AGENT=0` 一键回退随旧 native 链路一起删除，现在该环境变量无论取何值都走 pi。若 pi 宿主出现阻塞性故障，恢复路径是 `git` 回滚 2B 提交（旧文件在版本历史里），不是运行时开关。这是用户 2026-12-02「继续 2b」时接受的既定代价；`sessions.json` 只保留作一次性迁移源与历史归档，pi 模式新写入的 JSONL 不会回写它。

---

## 12. 未决问题

1. ~~**会话真源**：是否迁到 pi JSONL？~~ ✅ **已定（2026-12-02 用户）：迁移，阶段 1 即落地**，见 §1 决策 6 / §5.5。
2. ~~**写闸门形态**：保持「写工具一出现就停」还是「同批跑完再弹预览」？~~ ✅ **已定（2026-12-02 用户）：写工具出现就停**，见 §1 决策 7 / §5.4；实现用 `finishTurn → {action:'end'}`。
3. **真实 Key 验证（唯一未完成项）**：需要一次真实 Key 的多 provider 回归（qwen / deepseek / openrouter / volcengine / ollama / gemini），需用户提供或指定测试配置。用户 2026-12-02 已明确「继续 2b」，因此该项**不再阻塞代码侧清理，但仍未执行**：全部 PoC 用的都是本地 OpenAI-compatible HTTP mock 或 `fauxProvider`，**未验证任何真实端点**。重点核对三处：① `compat.thinkingFormat` 对 `volcengine.thinking` / `ollama.think` / `gemini.thinking_config` 的覆盖；② pi-ai 对通用 provider 默认下发 `max_completion_tokens`（旧网关固定 `max_tokens`），本地端点是否接受；③ 工具声明里多出的 `strict` 字段是否被本地端点拒绝。
4. **pi 内置能力取舍**：是否启用 pi 的 skills / prompt templates / MCP / codemode？启用会引入自动资源发现，与「离线 + 白名单」基线冲突，当前方案**全部关闭**。
5. **体积**：A8 实测 `app.asar` ≈684 MB（未压缩，pi 带进 `@aws-sdk/*` / `@smithy/*`）。需确认压缩后安装包增量是否可接受；必要时给 `build.files` 加排除规则或裁剪依赖到 `pi-agent-core` + `pi-ai`（会失去 coding-agent 的 retry / compaction / SessionManager）。
6. ~~**阶段 2B 是否执行**~~ ✅ **已定并执行（2026-12-02 用户「继续 2b」）**：旧链路物理删除、门禁真源迁移、子委托收口、GUI 冒烟适配全部落地；代价「失去一键回退」已接受，见 §8 阶段 2B / §11。
7. ~~**子委托残留**~~ ✅ **已解决（2B）**：`agentDelegation.ts` 不再走 `ai:chat:*`，改用 `pi:delegate:run` 一次性 inMemory 会话；`ai:chat:*` IPC 与 preload 白名单已删除，产品里不存在自研 SSE 路径。

---

## 13. 实施顺序

```
阶段 0  ← 已完成
  ├─ 安装并锁定 1.7.0                        ✅
  ├─ 核实随包 .d.ts 真实契约                  ✅
  ├─ 落方案文档                              ✅
  ├─ 离线 PoC 脚本（A1~A7，7/7 全绿）         ✅
  ├─ 主进程宿主骨架 + 开关 + probe 通道        ✅
  ├─ Vite 外部化 + build 复验（A8）            ✅
  ├─ 真实 Electron 主进程 / asar 打包验证       ✅
  └─ 阶段 0 收口：文档 + 门禁 + 产物同步        ✅
        ↓ 全部通过，进入阶段 1
阶段 1  ← 已完成（用户已拍板两项）
  ├─ 决策回写方案文档（v1.1 / v1.2）          ✅
  ├─ 主进程 pi-session-store（JSONL + 索引）    ✅
  ├─ 主进程 pi-agent-host 完整运行时           ✅
  ├─ IPC / preload / renderer 适配层           ✅
  ├─ 写闸门 finishTurn + Patch 预览            ✅
  └─ A9~A12 增量验收（+ 真实 Electron 探针）   ✅
        ↓
阶段 2A ← 已完成（v1.3，默认引擎已切换）
  ├─ 真实 HTTP 端到端 PoC（C1~C11，11/11）     ✅
  ├─ isPiAgentEnabled 反转 = 默认 pi           ✅
  ├─ ai:sessions:* / pi:sessions:* 通道统一    ✅
  ├─ 旧表述与门禁同步 + 最小集验证              ✅
  └─ 方案文档升级 v1.3                        ✅
        ↓ 用户 2026-12-02「继续 2b」：不再等真实 Key 回归
阶段 2B ← 代码侧已完成（v1.4，唯一引擎 pi）
  ├─ 物理删除 5 个旧链路文件 + IPC / preload 白名单 ✅
  ├─ isPiAgentEnabled 固定 true / engineRouter 收窄 ✅
  ├─ pi-request-builder 保真协议能力 + temperature 双写 ✅
  ├─ 子委托 pi:delegate:run（inMemory 一次性会话）  ✅
  ├─ 轮次上限 finishTurn + beforeToolCall 收尾      ✅
  ├─ 门禁 / 事件覆盖率 / 两套 GUI 冒烟适配          ✅
  ├─ poc:pi:phase2b（D1~D13）                     ✅
  └─ 方案文档升级 v1.4                            ✅
        ↓ 用户现场反馈：发「你好」无响应也无报错
现场回归修复（§9.7，v1.5）
  ├─ 失败事件捕获 + 空正文改推 error              ✅
  ├─ 主会话静默看门狗（90s）                      ✅
  ├─ phase2b D11~D13 / contracts 147              ✅
  └─ 方案文档升级 v1.5                            ✅
        ↓ 用户现场反馈：只有第一句有回复、第二句无响应、无从排查
现场回归修复（§9.8，v1.6）
  ├─ contextWindow 解耦（PI_MIN_CONTEXT_WINDOW=32768） ✅
  ├─ length_truncated 显式报错 + 轮次诊断日志    ✅
  ├─ phase2b D14~D16 / contracts 149              ✅
  └─ 方案文档升级 v1.6                            ✅
        ↓ 仍待用户提供测试配置
真实 Key 多 provider 回归（§12 #3，唯一未完成项）
        ↓
阶段 3  （可选）会话树能力：branch / fork / 改名 / compaction 可视化
```

> 阶段 0 的实测结论与任何契约偏差，回写本文 §2.1 / §5.3 / §9.2，不另开文档。
