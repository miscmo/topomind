# 上下文窗口超限导致「静默截断」事故复盘（面试版）

- 项目：TopoMind（Electron + React，AI 引擎 `@earendil-works/pi-coding-agent` 1.7.0）
- 事故日期：2026-12-02
- 文档版本：v1.0 · 2026-12-02
- 关联方案：`docs/design/pi-coding-agent-integration.md` §9.7 / §9.8
- 关键词：上下文窗口、输出预算、`finish_reason: length`、reasoning tokens、静默失败、可观测性、流式状态机
- 适用读者：准备后端 / AI 应用 / Agent 工程岗面试，需要能把一次线上事故讲成「方法论」的人

> **一句话电梯陈述**
> 我们把业务侧「历史裁剪预算」误当成模型「上下文窗口」传给了 Agent 框架；框架用它反推输出上限，第二轮重放带 17 个工具声明的 transcript 后，输出预算被夹到 **1 个 token**，模型只吐出 1 个思考 token 就 `finish_reason: length`。宿主把「零正文」当成正常收尾，UI 删掉空气泡 —— 于是用户看到「第一句答一半、第二句完全没反应、没有任何报错」。修复只改了一行参数语义，但真正值钱的是把「预算建模 + 停止原因状态机 + 结构化可观测性」三件事补成了体系。

---

## 0. 怎么用这份文档

| 面试时长 | 直接看 |
| --- | --- |
| 30 秒 | §8.2 电梯版 + 上面的一句话陈述 |
| 2 分钟 | §8.1 STAR 版（背下来即可） |
| 5 分钟以上 | §1 流程 → §3 证据链 → §4 根因 → §7 方案矩阵 |
| 被追问细节 | §9 高频追问（14 问） |
| 白板 / 系统设计题 | §7.1 公式、§7.5 状态机伪代码、§7.4 上下文工程四板斧 |
| 复盘自己的项目 | §10 检查清单、§11 术语表 |

**一页纸结论**：这类问题 90% 不是「模型不行」，而是 **参数语义串了 + 失败信号没被消费**。判断顺序永远是「先看停止原因和 usage，再看 HTTP 状态，最后才怀疑模型」。

---

## 1. 背景：系统架构与端到端流程

### 1.1 组件清单

| 层 | 组件 | 职责 |
| --- | --- | --- |
| 渲染层 | `AgentPanel.tsx` | 输入框、发送守卫、把本轮提问冻结成 payload |
| 渲染层 | `agentSessionStore.ts` | 会话状态机：`idle / streaming / error`，消息气泡、工具轮次 |
| 渲染层 | `pi-backend.ts` / `piEventAdapter.ts` | IPC 门面；把主进程事件映射成 `appendDelta / finish / fail` |
| 渲染层 | `piToolEndpoint.ts` | 接收 `pi:tool:request`，工具白名单第二道闸；Patch 预览 |
| IPC | `electron/main.js` + `preload.js` | `pi:agent:start / abort / event`、`pi:tool:request`、`pi:patch:request` |
| 主进程 | `pi-agent-host.js` | **本次事故核心**：模型解析、会话装配、事件转发、写闸门、收尾判定 |
| 主进程 | `pi-request-builder.js` | 多 provider 推理协议 / 采样参数投影为 `Model.samplingParams` |
| 主进程 | `pi-session-store.js` | pi JSONL ↔ UI 会话记录投影、空会话索引、旧档一次性迁移 |
| SDK | pi `AgentSession` / `Agent` / `ModelRuntime` / `SessionManager` / `ResourceLoader` | Agent 循环、请求体构造、会话树落盘 |

### 1.2 一次提问的完整链路

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant P as AgentPanel (renderer)
    participant S as agentSessionStore
    participant IPC as Electron IPC
    participant H as pi-agent-host (main)
    participant PI as pi AgentSession
    participant V as 模型服务 chat/completions

    U->>P: 输入「你好」并发送
    P->>P: 守卫 status !== streaming；冻结选中信封 payload
    P->>S: startAssistant(taskId) → 插入空气泡 + streaming
    P->>IPC: pi:agent:start(payload)
    IPC->>H: startPiRun()
    H->>H: resolveModel()：构造 Model{contextWindow, maxTokens, samplingParams}
    H->>H: SessionManager 打开 pi-sessions 目录下的 JSONL
    H->>PI: createAgentSession(noTools:'all' + 17 个 customTools)
    H->>PI: session.prompt(text)
    PI->>PI: estimateContextTokens() → clampMaxTokensToContext()
    PI->>V: POST（messages + tools + max_*_tokens）
    V-->>PI: SSE 分片（或 finish_reason:length）
    PI-->>H: message_update / message_end / auto_retry_* / tool_execution_*
    H->>IPC: pi:agent:event（delta / notice / settled / error）
    IPC->>S: piEventAdapter → appendDelta / finish / fail
    S-->>U: 气泡更新 / 错误条 / （旧实现）删掉空气泡什么也不显示
    PI->>PI: 会话树 JSONL 落盘（含 usage / stopReason / model）
```

文字版（便于白板复述）：

```
用户输入 → 渲染层冻结上下文与工具白名单 → IPC → 主进程装配会话
→ SDK 估算输入 token 并「夹取」输出上限 → HTTP 请求 → 流式回包
→ SDK 事件 → 宿主转发 → 渲染层状态机 → UI
                    ↘ 会话树 JSONL（正文 / usage / stopReason 真源）
```

**关键节点**：输出预算不是我们直接填的，而是 SDK 在第 8~9 步之间用 `contextWindow - 估算输入 - 安全余量` **反推**出来的。这正是事故藏在「框架内部」而非业务代码里的原因。

### 1.3 三层 token 预算关系（务必分清）

**一条公式**（pi-ai `clampMaxTokensToContext()` 的实际语义，`MIN_MAX_TOKENS = 1`）：

```
可用输出上限 = min(配置的 maxTokens,
                  max(1, contextWindow - estimatedInput - safetyMargin))
```

| 段落 | 谁占用 | 事故时的值 | 说明 |
| --- | --- | --- | --- |
| `contextWindow` | 输入 + 输出共享的总量 | **8000**（误用 `contextBudget`） | 物理窗口上限；修复后下限 32768 |
| `estimatedInput` | system prompt + 17 个工具声明 `toolsAdded` + 历史消息 + 工具结果 + 本轮 user | 第二轮约 4573 token | 由 SDK 估算，不在业务代码里 |
| `safetyMargin` | 框架防 400 的硬余量 | `max(4096, input × 15%)` = 4096 | 不可配置，最容易被忽略 |
| `maxTokens` | 思考 token + 可见正文 | 配置 2048 → **被夹到 1** | 唯一被 clamp 的对象，模型因此只吐 1 个 token |

- `contextWindow`：**模型能同时看见的总 token 数**，输入与输出共享。
- `maxTokens` / `max_completion_tokens` / `max_output_tokens`：**本次生成的上限**，是输出侧独立旋钮，但受窗口余量约束。
- `contextBudget`（本项目业务字段）：**UI 侧历史裁剪预算**，只决定「留多少历史」，与模型物理窗口毫无关系。

> 把第 3 个当成第 1 个用，就是本次事故的直接原因。

### 1.4 落盘位置（排查入口）

| 内容 | 路径 |
| --- | --- |
| **pi 会话树（正文真源）** | `<知识库工作目录>/.topomind/ai/pi-sessions/` 下每个会话一个 JSONL；每行一条 entry，`id`/`parentId` 构成树 |
| assistant 元数据 | 同文件内 `message.usage`、`stopReason`、`rawStopReason`、`provider`、`model`、`thinkingLevel` |
| 空会话 / 标题索引 | 同目录 `sessions-index.json`（不存正文） |
| 旧归档 | `.topomind/ai/sessions.json`，迁移源，不再写入 |
| 应用运行日志 | `%APPDATA%/topomind/logs/<日期>/{internal,error,performance}.log`（时间戳为 UTC） |

> **经验**：AI 应用必须预先回答「出问题时我能读到什么」。本次事故前，三个应用日志里 AI 相关记录是 **0 条**，排查只能靠反读会话树 JSONL —— 这就是用户说的「想排查都排查不出来」。

---

## 2. 事故现象与时间线

| 轮次 | 用户反馈 | 表象 | 当时的错误推测 |
| --- | --- | --- | --- |
| 1 | 「发送『你好』没有任何响应，也没有报错」 | 消息发出去后气泡消失、状态回 idle | 请求失败但被吞（后确认为另一个独立缺陷，见 §2.1） |
| 2 | 「只有第一句有回复，第二句就没回复了，而且第一句回答一半还中断了」 | 首轮有正文、后续轮次全静默 | 模型 / Key / 服务地址 / 网络 / SSE 断流 |
| 3 | 「你的 pi agent 会话树日志存在哪？想排查都排查不出来」 | 无可观测证据 | —— |

### 2.1 两个叠加缺陷，别混为一谈

| 缺陷 | 根因 | 修复 |
| --- | --- | --- |
| **A. 请求失败静默收尾** | pi 1.7.0 的 `session.prompt()` 对 provider 500 / 401 / 连接失败**不抛异常**，只写 `stopReason:'error'` 的 assistant message + `auto_retry_start/end` 事件；宿主原先判断的是一个**根本不存在**的 `auto_retry` 事件，且收尾无条件 `settled` | 捕获 `auto_retry_*` 与 `message_end stopReason:'error'`；零正文改推 `error`；加 90 秒静默看门狗 |
| **B. 输出预算被夹到 1（本次重点）** | `contextBudget` 被误当 `contextWindow` | 见 §5 |

A 让所有失败都「看不见」，B 制造了失败本身。**A 是放大器，B 是根因** —— 面试里把这两层拆开讲，比只讲一个 bug 更显功力。

---

## 3. 排查过程：证据链与假设证伪

### 3.1 第一原则：先找落盘真源，不要猜

按 §1.4 定位到 `D:\Document\NoteBook\.topomind\ai\pi-sessions`，解析最近三个 JSONL，打印每条 assistant 的 `stopReason / usage / content 类型`：

```
=== 会话 A（10:42） ===
 [6] assistant stop=stop   out=123  reason=17   parts=thinking+text   model=doubao-seed-evolving
 [8] assistant stop=length out=1    reason=1    parts=thinking         model=doubao-seed-evolving
 [9] context_edit replacement=null

=== 会话 B（10:45） ===
 [6] assistant stop=stop   out=92   reason=27   parts=thinking+text   model=doubao-seed-evolving
 [8] assistant stop=length out=1    reason=1    parts=thinking         model=deepseek-v4-1-flash-economy-...
 [9] context_edit replacement=null
[11] assistant stop=length out=1    reason=1    parts=thinking
[12] context_edit replacement=null

=== 会话 C（10:46） ===
 [6] assistant stop=toolUse out=95  reason=71   parts=thinking+toolCall
 [8][11][14][17] assistant stop=length out=1 reason=1 parts=thinking + context_edit(null) ×4
[20] assistant stop=stop   out=284  reason=53   parts=thinking+text  model=doubao-seed-evolving
[24] assistant stop=stop   out=1255 reason=864  parts=thinking+text
```

**读出来的三条硬事实**：

1. 失败轮次全是 `stopReason:'length'`、可见 `output=1`、`reasoning=1`，content 里**只有一个思考片段**（「The」/「用户」），没有 `text` 块 → 模型刚开始想就被叫停。
2. 紧跟 `context_edit{ replacement: null }` → pi 把这条废消息从会话树里摘掉，UI 连「半句话」都拿不到。
3. **豆包和 deepseek 都复现**，且同一会话里换模型后又能正常 → 排除模型 / Key。

### 3.2 假设 → 验证 → 结论

| # | 假设 | 验证方式 | 结论 |
| --- | --- | --- | --- |
| 1 | API Key / 服务地址错 | 首轮 HTTP 200 且正文完整 | ❌ 排除 |
| 2 | 某个模型坏了 | 两个 provider 都复现，换模型后首轮正常 | ❌ 排除 |
| 3 | SSE 流式解析断帧 | 服务端明确给 `finish_reason:'length'`，不是连接中断 | ❌ 排除 |
| 4 | 会话树损坏 | `id/parentId` 连续，只有 assistant 内容异常 | ❌ 排除 |
| 5 | 轮次上限 / 写闸门误触发 | `maxToolRounds` 与 Patch ops 均与失败轮无关 | ❌ 排除 |
| 6 | 深度思考吃光预算 | `reasoning=1` 说明思考也被掐断，不是「想太多」；但仍是**同类问题的近亲** | ⚠️ 部分相关 |
| 7 | **输出上限被动态夹小** | 读 SDK 源码 + 数学复现 | ✅ **确认** |

### 3.3 定位到 SDK 内部：夹取函数

`node_modules/@earendil-works/pi-ai/dist/api/simple-options.js`：

```js
const CONTEXT_SAFETY_TOKENS = 4096
const CONTEXT_SAFETY_RATIO = 0.15   // OpenRouter 用自有 tokenizer 计数，散文最多偏高 12%（issue #10497）
const MIN_OUTPUT_WITH_RATIO_MARGIN = 32768
const MIN_MAX_TOKENS = 1

export function clampMaxTokensToContext(model, context, maxTokens) {
  if (model.contextWindow <= 0) return Math.max(MIN_MAX_TOKENS, maxTokens)
  const input = estimateContextTokens(context).tokens
  const margin = Math.max(CONTEXT_SAFETY_TOKENS, Math.ceil(input * CONTEXT_SAFETY_RATIO))
  let room = model.contextWindow - input - margin
  if (room < MIN_OUTPUT_WITH_RATIO_MARGIN) {
    room = Math.min(MIN_OUTPUT_WITH_RATIO_MARGIN, model.contextWindow - input - CONTEXT_SAFETY_TOKENS)
  }
  return Math.min(maxTokens, Math.max(MIN_MAX_TOKENS, room))
}
```

`estimateContextTokens()` 里最关键的一行：

```js
if (message.role === "system")
  return estimateTextTokens(getSystemMessageText(message))
       + estimateToolsTokens(message.toolsAdded)     // ← 工具声明也算输入！
       + estimateToolsTokens(message.toolsRemoved)
```

估算口径是 `CHARS_PER_TOKEN = 3.5`，工具声明按 `JSON.stringify(tools)` 的字符数计入。

### 3.4 数学复现（可直接写进面试白板）

用 16k 字符 system prompt 模拟「项目指令 + 17 个工具声明」的真实规模，真跑 SDK 函数：

```
estimated input tokens = 4573

contextWindow=8000  → clamp(...) = 1       ← 事故现场
contextWindow=16384 → clamp(...) = 2048    ← 恢复正常
contextWindow=32768 → clamp(...) = 2048
contextWindow=65536 → clamp(...) = 2048
```

事故现场推导：

```
input  = 4573
margin = max(4096, ceil(4573 × 0.15)) = 4096        （15% 才 686，取固定下限）
room   = 8000 − 4573 − 4096 = −669
→ room < 32768，走第二分支：room = min(32768, −669) = −669
→ maxTokens = min(2048, max(1, −669)) = 1
```

请求体里于是出现 `max_completion_tokens: 1`（或等价字段），模型吐出 1 个 token，服务端回 `finish_reason: 'length'`。**用户设置的 `maxTokens: 2048` 完全没生效**。

### 3.5 为什么「第一轮正常、第二轮起全废」

这是本次事故最容易被追问、也最值得讲清楚的一点：

| 轮次 | transcript 里的 system message | 估算输入 | 夹取结果 |
| --- | --- | --- | --- |
| 第 1 轮 | 新建会话，system message 尚未带 `toolsAdded` | 较小 | 输出预算正常（2048） |
| 第 2 轮起 | pi 重放 transcript 时，system message 带上 **`toolsAdded`（17 个工具的完整 JSON Schema）** | 暴涨 ≈ 4.5k | 被夹到 **1** |

也就是说：**工具声明是「第二轮才到账的隐形税」**。这也解释了为什么本地 mock 单轮测试全绿、真实用户连发第二句才炸 —— 单轮 E2E 永远覆盖不到 transcript 重放路径。

> 顺带澄清用户观感：落盘看第一句其实**是完整的**（`stop=stop`）。「回答一半中断」是「后续所有轮次全静默 + 流式气泡被删」造成的视觉错觉。面试里主动澄清「用户描述 ≠ 事实」，是很好的严谨性信号。

---

## 4. 根因分析

### 4.1 四层因果链

```
[业务配置层] contextBudget（历史裁剪预算，默认 8000）被当作模型物理窗口
      ↓
[SDK 契约层] Model.contextWindow = 8000 → clampMaxTokensToContext() 反推输出上限 = 1
      ↓
[宿主层]     forwardEvent 不消费 stopReason:'length'；executeRun 无条件 settled
      ↓
[UI 层]      finish() 删除空白流式气泡 → status 回 idle → 「什么都没发生」
```

### 4.2 5 Why

| Why | 答案 |
| --- | --- |
| 为什么第二句没反应？ | 请求返回了 `finish_reason:'length'` 且零可见正文 |
| 为什么只吐 1 个 token？ | 请求体的输出上限被夹到 1 |
| 为什么被夹到 1？ | `contextWindow` 只有 8000，减去 4573 输入和 4096 安全余量为负，`MIN_MAX_TOKENS` 兜底成 1 |
| 为什么 contextWindow 是 8000？ | 把 UI 侧「历史裁剪预算」直接复用成了模型能力参数，两个语义不同的量共用一个字段 |
| 为什么没早点发现？ | ① 单轮 GUI 冒烟不覆盖 transcript 重放；② 会话正文按约定不进日志、AI 轮次零结构化日志；③ 停止原因未被当作一等状态处理；④ 框架内部夹取对调用方不可见 |

### 4.3 三个「静默放大器」

1. **框架静默**：`clamp` 返回 1 而不是抛错，请求"成功"发出（防御性兜底本意是防止超窗 400，代价是吞掉异常）。
2. **宿主静默**：`session.prompt()` 不 reject；`stopReason` 只留在 message 里，宿主不读；收尾无条件 `settled`。
3. **UI 静默**：`finish()` 把空的流式占位气泡删掉（合理设计：纯工具轮次不留空洞），错误状态从未被赋值。

三者叠加 = **零日志、零错误、零正文**。这是"静默失败"最典型的形成方式，面试里可以总结成一句：**每一层都在做「合理的兜底」，合起来就变成「没人负责报错」**。

### 4.4 易混淆概念辨析（高频考点）

| 故障 | HTTP | 关键字段 | 该改哪里 |
| --- | --- | --- | --- |
| **输入超窗** | 400 / 413，`context_length_exceeded` / `prompt is too long` | 错误信息里给窗口上限与实际占用 | 缩短输入、压缩历史、换大窗口模型 |
| **输出被截断** | 200，`finish_reason: length` / `stop_reason: max_tokens` / `status: incomplete` | `usage.output_tokens` 恰好等于上限 | 调大输出上限、缩小输入、降低 reasoning effort |
| **推理吃光预算** | 200 甚至空正文 | `output_tokens_details.reasoning_tokens` 很大、可见文本为 0 | 给 reasoning + answer 共同预留；降 `reasoning_effort` |
| **中段丢失 / context rot** | 200，看起来正常 | 无异常字段，长上下文召回变差 | 上下文工程（选择、压缩、隔离），不是调参 |
| **工具调用轮空正文** | 200，`finish_reason: tool_calls` | `tool_calls` 非空、`content: null` | 正常行为，执行工具循环，不是 bug |

> 本次事故属于第 2 类，但**诱因来自第 1 类的参数语义**（窗口大小），且现象与第 3 类（只有一个 thinking 块）几乎一样 —— 这就是为什么必须看 `usage` 和原始停止原因才能分流。

---

## 5. 修复方案与验证

### 5.1 修复清单

| # | 改动 | 文件 | 意图 | 风险 |
| --- | --- | --- | --- | --- |
| 1 | `PI_MIN_CONTEXT_WINDOW = 32768`，`contextWindow = Math.max(32768, 用户配置)` | `pi-agent-host.js` | 把「业务预算」与「物理窗口」解耦，给输入 + 15% 余量留出足够空间 | 用户显式配更大值时尊重；不做磁盘迁移 |
| 2 | 记录 `lastStopReason / lastOutputTokens`；零正文 + `length` → `error` `length_truncated` | `pi-agent-host.js` | 让"被截断"成为用户可见错误，提示调大预算 / 关闭深度思考 | 重试后最终成功的轮次不受影响（有正文即正常） |
| 3 | 注入 `mainLog`，`writeRunLog()` 每轮写 `ai.chat` / `ai.chat_failed` | `pi-agent-host.js` / `main.js` | 补可观测性 | **只记元数据**：taskId / rounds / stopReason / outputTokens / textChars / code；不写正文、systemPrompt、工具参数、密钥 |
| 4 | `AiErrorCode` 增加 `length_truncated` 与文案映射 | `src/core/ai-types.ts` | 错误码闭环，`Record<AiErrorCode,string>` 完整 | 需同步 renderer 构建产物 |

### 5.2 关键代码（修复前后）

```js
// 修复前：把 UI 的历史裁剪预算直接当模型窗口
contextWindow: Math.max(4096, Number(config.contextBudget) || 8000),

// 修复后：独立下限，且尊重用户显式配置
const PI_MIN_CONTEXT_WINDOW = 32768
contextWindow: Math.max(PI_MIN_CONTEXT_WINDOW,
                        Number(config.contextBudget) || PI_MIN_CONTEXT_WINDOW),
```

```js
// 收尾判定：零正文不再无条件成功
const lengthTruncated = !text && run.lastStopReason === 'length'
if (!text && (run.lastError || run.timedOut || lengthTruncated)) {
  if (run.timedOut)      { code = 'timeout';          ... }
  else if (run.lastError) { code = 'bad_response';    ... }
  else                    { code = 'length_truncated';
    message = '模型输出被长度限制截断，未生成任何正文。请调大上下文预算 / 最大输出，或关闭深度思考后重试' }
  emitError(run, code, message)          // 走 fail()，UI 显示错误条
} else {
  result.ok = true
  emit(run, { type: 'settled', ... })
}
```

### 5.3 为什么下限选 32768 而不是「去掉夹取」

- SDK 的夹取本身是**正确设计**：OpenRouter 等网关用自有 tokenizer 计数，散文可能比 provider 计数高约 12%（源码注释引用 issue #10497），所以留 `max(4096, input×15%)` 余量能避免「输入 + 输出 > 窗口」被上游 400 拒绝。
- `contextWindow` 是模型能力描述，不是业务旋钮。给一个**保守但不失真的下限**，让夹取在真实场景下几乎不触发；用户显式配置更大值时仍生效。
- 实测 32k 窗口在 45k 字符上下文下仍保留完整 `maxTokens`；而 8k 窗口连 16k 字符都扛不住。
- 更彻底的做法是**从模型注册表读取真实窗口**（如 128k），本项目多 provider 自定义端点无法保证，因此选择下限策略并在文档里写明代价。

### 5.4 可观测性补强

```
ai.chat        info   { taskId, phase, rounds, stopReason, outputTokens, textChars }
ai.chat_failed warn   { taskId, phase, rounds, stopReason, outputTokens, textChars, code }
```

配套把 `gen-event-coverage.mts` 里 `ai.chat` / `ai.chat_failed` 的 `RESERVED` 书面理由删除，重新生成覆盖率表：`wired=102, reserved=4, unconfirmed=0`。

**脱敏原则**：会话正文、system prompt、工具参数、密钥一律不进日志；只记「能定位故障分类」的元数据和长度。日志用来回答「哪一轮、为什么停、吐了多少」，不是用来还原对话。

### 5.5 回归测试设计（这部分最值得在面试里讲）

| 层次 | 手段 | 断言 |
| --- | --- | --- |
| 单元 / 契约 | `verify-ai-agent-contracts.mts` 直接 import pi-ai 的 `clampMaxTokensToContext()` 真跑 | 8k 窗口会被夹到 1；修复后下限 ≥ 32768；`length` 兜底与诊断日志字面量存在 |
| 集成 PoC | `poc:pi:phase2b` 新增 `mode='repeat'`：真实 Electron + 本地 HTTP mock，同会话连发两轮，注入 ≈17k 字符 systemPrompt 模拟工具声明规模 | **D14** 两次请求；**D15** 两轮 `maxTokens ≥ 1024`；**D16** 两轮都产出正文且都 `settled`、无 `error` |
| 失败路径 | 同 PoC `mode='fail'`（mock 返回 500） | D11~D13：收到非空 `error`、无 `settled`、无 `delta` |
| GUI | `verify:ai:tools:gui` / `verify:ai:sessions:gui` | 正常链路 128/128、43/43 无回归 |

> **方法论**：这类 bug 单轮测试必然漏。回归用例必须显式构造「同会话连续多轮 + 长 system prompt + 工具声明」，把 transcript 重放路径钉死。

### 5.6 验证结果

| 项目 | 结果 |
| --- | --- |
| `poc:pi:phase2b` | D1~D16 全绿 |
| `verify:contracts` | 149 checks |
| `verify:ai:sessions` / `verify:logging` | 13 / 4353 checks |
| `typecheck` / `verify:design` / `verify:critical` / `verify:ai:models` / `verify:ai:markdown` / eslint | 全绿，0 errors |
| `poc:pi` 7/7 · `phase1` 9/9 · `phase2` 11/11 · Electron 探针 | 全绿 |
| `npm run build` | 通过；`@earendil-works/*` 仍外部化，主进程产物未内联 pi SDK（产物中无 `clampMaxTokensToContext`、无 `node:sqlite` 引用） |
| 两套 AI GUI 冒烟 | 128/128 + 43/43 |

按项目约定**未跑**全量 `npm run verify` / `verify:all`；唯一遗留项是「真实 Key 多 provider 回归」（需测试配置）。

---

## 6. 行业同类问题谱系（网络调研，检索于 2026-12-02）

### 6.1 官方文档里的三条硬规则

| 来源 | 规则 |
| --- | --- |
| [OpenAI · Reasoning models](https://platform.openai.com/docs/guides/reasoning) | 生成 token 触及**上下文窗口**或 `max_output_tokens` 时返回 `status: incomplete` + `incomplete_details.reason: max_output_tokens`，**可能在任何可见输出产生之前发生**，仍会计费；官方建议起步阶段为 reasoning + output **预留至少 25,000 token**；`usage.output_tokens_details.reasoning_tokens` 可查思考用量 |
| [Anthropic · Context windows](https://docs.anthropic.com/en/docs/build-with-claude/context-windows) | 上下文窗口包含 system prompt、全部消息（含工具结果与图片）和**工具定义**；输出与 extended thinking 同样占窗口；thinking tokens 是 `max_tokens` 的子集并按输出计费；长会话应把上下文当有限资源管理，服务端 compaction 是主要策略 |
| [Anthropic · Thinking](https://docs.anthropic.com/en/docs/about-claude/models/extended-thinking-models) | 当前轮 thinking 计入 `max_tokens` 并按输出计费；不同模型对历史 thinking block 的保留策略不同（keep-all 会随 agent 长会话累积占窗口），可用 thinking block clearing 回收空间 |

### 6.2 六个同类真实案例

| # | 场景 | 现象 | 根因 | 出处 |
| --- | --- | --- | --- | --- |
| 1 | OpenAI 推理模型 / Codex | 「推理达到上限却没有任何回复」 | `max_output_tokens` / `max_completion_tokens` 是**思考 + 可见输出的总预算**，不是只给答案；托管工具多轮内部调用还会重复消耗 | [OpenAI Developer Community](https://community.openai.com/t/reasoning-hit-max-reasoning-limit-no-response-returned-via-api-codex/1389166/2) |
| 2 | DeepSeek-R1 等推理模型 | 「思考了一大堆但没给结论」 | `max_tokens` 含思考过程，默认/上限值偏小 | [掘金：输出截断与 context 超限](https://juejin.cn/post/7683716539278802950) · [CSDN](https://blog.csdn.net/2601_96784717/article/details/164844744) |
| 3 | 本地推理引擎（vLLM / freetoken 类） | 请求成功但代码只写了一半大括号 | 引擎**静默**把 `max_tokens` 裁剪到剩余空间（`Adjust max_tokens to N`），随后 `finish_reason=length` | [GitCode 博客](https://blog.gitcode.com/3ef24d245875a0ff0cea3bf258a416ed.html) |
| 4 | 动态计算输出上限 | 偶发「返回空」甚至负数上限 | `max_tokens = context_limit − input_tokens`，输入估算漏项（附件异步处理、工具定义注入）时结果为 0/负 | [EliteAI · Debugging Empty Responses](https://eliteai.tools/blog/ai-tool-empty-response-debugging) |
| 5 | 网关 / 中转层 | 明明没超窗却被拒 | OpenRouter 用自有 tokenizer，散文计数最多比 provider 高约 12%（pi-ai 源码注释引用 issue #10497）→ 因此留 15% 余量 | pi-ai `simple-options.js` 源码注释 |
| 6 | 长会话 Agent | 越聊越笨、工具结果撑爆窗口 | 工具定义与工具结果持续累积；`context rot` 让中段信息召回下降 | [Anthropic Context windows](https://docs.anthropic.com/en/docs/build-with-claude/context-windows) · [上下文管理实战](https://cloud.tencent.com.cn/developer/article/2719793) |

### 6.3 「典型」在哪：三个共性

1. **语义串线**：把「窗口」「输出上限」「业务预算」「思考预算」当成同一个数。四个量互相约束但含义完全不同。
2. **静默兜底**：框架为了不让请求 400，选择「悄悄夹小」而不是报错；上层为了不让 UI 留空白，选择「悄悄删气泡」。每层都合理，合起来没人负责报错。
3. **多轮才触发**：单轮测试看不到 transcript 重放、工具声明累积、历史 thinking 累积，问题只在「第二句」出现。

补充：社区总结的排查共识也一致 —— **先看停止原因与 usage，再看 HTTP 状态，最后才怀疑模型**；流式响应只有**终止帧**才带 `finish_reason`，中间分片没有（[人人代码](https://www.renrendaima.com/article/22927.html)、[Nbility](https://nbility.ai/blog/en/ai-api-empty-content)）。把「结束原因」做成监控维度、统计 `length` 占比，是生产系统发现这类问题的标准做法。

---

## 7. 通用解决方案矩阵（可迁移到任何 LLM / Agent 项目）

### 7.1 先立一个预算公式

```
可用输出上限 = min(
    用户配置的 maxTokens,
    contextWindow − estimatedInput − margin
)
margin = max(固定余量, estimatedInput × 网关计数偏差比例)

并且：estimatedInput 必须包含
    system prompt + 工具定义(JSON Schema) + 历史消息 + 工具结果
    + 本轮 user + 选中上下文 / RAG 片段 + 历史 thinking blocks

推理模型额外要求：
    maxTokens > thinkingBudget + 期望可见答案长度
    （OpenAI 起步建议预留 ≥ 25k；Anthropic 要求 max_tokens > budget_tokens）
```

**三条工程红线**：

- `contextWindow` 从**模型元数据**取，绝不用业务配置字段顶替；
- 夹取结果若为负 / 极低，**必须 fail-fast 报错**，不能静默取 `max(1, …)`；
- 夹取结果与估算输入要**写进结构化日志**，否则下次还是玄学。

### 7.2 十条策略（按优先级）

| # | 策略 | 解决什么 | 代价 / 落地要点 |
| --- | --- | --- | --- |
| 1 | **参数语义分离** | 本次根因 | 窗口、输出上限、业务裁剪预算、思考预算各用独立字段与类型；加类型别名 / 命名前缀防复用 |
| 2 | **停止原因一等公民** | 静默失败 | 把 `stop / length / tool_calls / content_filter / error / aborted` 归一化成内部枚举；非白名单一律按失败处理 |
| 3 | **零正文断言** | UI 静默 | 「收尾时正文为空」必须有明确原因（纯工具轮 / 用户取消），否则报错；禁止用「删掉空气泡」掩盖异常 |
| 4 | **防御性下限 + 显式报错** | 框架静默夹取 | 输出预算低于阈值（如 256）直接抛可操作错误；提示用户调预算 / 关思考 / 缩短上下文 |
| 5 | **结构化可观测性** | 排查无线索 | 每轮记录 inputTokens（分段）、outputTokens、reasoningTokens、stopReason、model、taskId、code；**不记正文**；`length` 占比做告警 |
| 6 | **上下文压缩 / compaction** | 长会话累积 | 达到窗口 80~95% 触发摘要；摘要必须显式保留用户原始目标、架构决策、关键数字、当前状态；连续失败要熔断 |
| 7 | **工具侧瘦身** | 工具声明 / 结果膨胀 | 工具定义按需加载（Tool Search Tool 思路）、结果只回索引与样例、原文落盘按需再读、过期 toolResult 替换为占位符 |
| 8 | **推理预算治理** | 思考吃光输出 | 暴露 `reasoning_effort` / thinking budget；按任务复杂度动态分配；监控 reasoningTokens / 可见输出比 |
| 9 | **上下文隔离** | 单窗口不够 | 子 agent 独立窗口只交结论；外部记忆（文件 / 向量库）存长期状态；todo / 目标在末尾复述对冲「中间迷失」 |
| 10 | **多轮回归测试** | 单测漏掉重放 | 固定夹具：同会话 ≥2 轮 + 长 system prompt + 全量工具声明 + 深度思考开/关 + 失败 provider；把请求体的 `max_*_tokens` 也纳入断言 |

### 7.3 参数语义检查清单（Code Review 用）

- [ ] `contextWindow` 是否来自模型注册表，而不是「用户填的预算」？
- [ ] `maxTokens` / `max_completion_tokens` / `max_output_tokens` 是否按协议选对字段？（Chat Completions 用 `max_completion_tokens`，Responses 用 `max_output_tokens`，Anthropic 用 `max_tokens`）
- [ ] 停止原因字段是否按协议读对？（`finish_reason` vs `stop_reason` vs `incomplete_details.reason`）
- [ ] 估算输入是否包含工具定义、工具结果、图片、历史 thinking？
- [ ] 是否存在 `context_limit - input_tokens` 这类可能为负的动态计算？
- [ ] SDK / 网关默认值是否显式覆盖？（「没设」不等于「没有上限」）
- [ ] 流式终止帧的 `finish_reason` 是否被消费？（中间分片没有）
- [ ] 收尾「零正文」是否有明确归因？

### 7.4 上下文工程四板斧（系统设计题可直接套）

| 板斧 | 做法 | 典型实现 |
| --- | --- | --- |
| **Write** | 把状态外置，别指望对话历史记事 | scratchpad / 项目规则文件 / 长期记忆服务 / structured note-taking |
| **Select** | 每轮只注入最小高信号集合 | 按需 Read/Glob/Grep、混合检索 + rerank、工具数 >20 时做 tool RAG |
| **Compress** | 接近阈值时摘要 | tool result clearing、auto-compact（Claude Code ~95%）、层次化摘要、API 层 compaction |
| **Isolate** | 拆窗口 | 子 agent 各带干净上下文只回 1~2k 结论；沙箱保大对象；state schema 只暴露必要消息 |

配套两点常被忽略：

- **前缀缓存**：system / tools / 规则文件固定且有序，长会话输入成本可降到原来的 10~20%；任何让前缀漂移的东西（时间戳、随机 ID、动态增删工具列表）都在毁缓存。
- **context rot**：窗口变大不等于能塞更多；token 越多，中段事实召回越差。所以「换 1M 窗口」不是万能解，压缩与选择仍必要。
  （参考：[Context Windows Are RAM, Not Disk](https://guibai.dev/a/7704245585552916521)、[腾讯云 · 五种压缩策略](https://cloud.tencent.com.cn/developer/article/2719793)、[Agent 上下文预算](https://guanweilu.cn/article/4991.html)）

### 7.5 收尾状态机（伪代码，可直接白板）

```ts
function finishTurn(run) {
  const text = run.accumulatedText.trim()
  const stop = normalizeStopReason(run.lastStopReason)   // 跨协议枚举归一

  if (stop === 'tool_calls') return continueToolLoop(run)   // 正常，不是空回复
  if (stop === 'aborted')    return finish(run, { cancelled: true })

  if (!text) {
    // 零正文必须有明确归因，否则一律当失败
    if (run.timedOut)      return fail('timeout', 'N 秒未返回任何响应')
    if (run.lastError)     return fail('bad_response', run.lastError)
    if (stop === 'length') return fail('length_truncated',
                              '输出被长度限制截断，请调大预算 / 关深度思考 / 缩短上下文')
    if (stop === 'content_filter') return fail('content_filter', '内容被安全策略拦截')
    return fail('empty_response', '模型未返回任何正文')      // 兜底，绝不静默
  }

  if (stop === 'length') {
    // 有正文但被截断：保留已生成内容 + 显式标记，可选自动续写
    return finish(run, { text, truncated: true, hint: '回答可能不完整' })
  }
  return finish(run, { text })
}
```

配套三条：

- **流式**：只有终止事件带停止原因；`length` 时状态置 `interrupted` 而非 `completed`；重连必须带请求 ID 与已提交序号，避免重复追加。
- **UI**：`error` 与 `settled` 互斥；单次闸门 `failureEmitted` 防止迟到事件把错误冲掉。
- **看门狗**：连续 N 秒无任何事件主动报错并 abort，防止永久 `streaming` 把后续发送全部吞掉（本项目 90 秒）。

### 7.6 监控指标 / 告警

| 指标 | 告警条件 | 能提前发现什么 |
| --- | --- | --- |
| `stop_reason` 分布 | `length` 占比突增 | 预算回归、上游限流、思考预算变化 |
| `output_tokens` 恰等于 `max_tokens` 的比例 | 超过基线 | 输出被截断 |
| `reasoning_tokens / output_tokens` | 比值过高 | 思考吃光预算 |
| `estimated_input_tokens` 分段（system / tools / history / toolResults） | 某段突增 | 工具声明膨胀、历史未压缩 |
| 空正文率（按 model / app 版本分维度） | 发布后上升 | 解析回归 / 状态机回归 |
| 夹取后 `maxTokens` 的最小值 | 低于阈值 | 本次事故的直接指标 |

### 7.7 回归测试矩阵

| 维度 | 用例 |
| --- | --- |
| 轮次 | 单轮 / **同会话 2~5 轮**（必含 transcript 重放） |
| 上下文 | 短 / 长 system prompt / 全量工具声明 / 大量历史 / 大工具结果 |
| 推理 | 关闭 / 开启深度思考 / 不同 effort |
| 停止原因 | stop / length / tool_calls / error / content_filter / aborted / 连接中断 |
| provider | 至少两家 OpenAI-compatible + 一个网关；断言请求体字段名与默认值 |
| 状态 | 首次失败 / 重试后成功 / 迟到事件 / 用户主动停止 |

---

## 8. 面试讲法

### 8.1 STAR 版（约 2 分钟，建议背）

> **S（情境）**：我们做的是一个 Electron 桌面知识管理应用，AI 侧刚把自研 Agent 循环迁到 pi-coding-agent，会话正文由主进程 JSONL 会话树落盘。上线后用户反馈「第一句有回复、第二句完全没反应，也没有任何报错」。
>
> **T（任务）**：我负责定位并修复，同时要解决「日志里一条 AI 记录都没有，根本没法排查」的问题。
>
> **A（行动）**：
> 1. 不猜模型、不猜网络，先找落盘真源：解析会话树 JSONL，打印每条 assistant 的 `stopReason / usage / content 类型`。发现失败轮次统一是 `stopReason:'length'`、`output=1`、只有一个 thinking 块，后面跟着 `context_edit` 把废消息摘掉；两个不同 provider 都复现，排除模型与 Key。
> 2. 顺着"谁把输出上限设成 1"读 SDK 源码，找到 `clampMaxTokensToContext()`：`max(1, contextWindow − estimatedInput − max(4096, input×15%))`。根因是我们把 UI 侧「历史裁剪预算」(默认 8000) 直接当成了 `Model.contextWindow`。第二轮重放 transcript 时 system message 带上 17 个工具声明，估算输入约 4573 token，`8000 − 4573 − 4096` 为负，兜底成 1。我用真实 SDK 函数跑了一遍数值复现：8k 窗口得 1，16k/32k 得 2048。
> 3. 还有三层放大器让失败彻底静默：框架夹取不报错、宿主不消费 `stopReason` 且无条件 `settled`、UI 把空的流式气泡删掉。所以修复分四块：窗口下限解耦为 32k、零正文 + `length` 显式报 `length_truncated`、每轮写只含元数据的结构化诊断日志、补「同会话连发两轮 + 长 system prompt」的回归 PoC 与契约断言。
>
> **R（结果）**：PoC 从 D1~D13 扩到 D1~D16，契约门禁 149 条、两套 GUI 冒烟 128/128 与 43/43 全绿；之后同类问题会直接显示可操作错误，并能在日志里查到每轮的 `stopReason / outputTokens`。更重要的是我把这套「预算建模 + 停止原因状态机 + 可观测性」沉淀成了团队 checklist。

### 8.2 30 秒电梯版

> 一次典型的「上下文窗口语义误用 + 静默失败」：把业务侧历史裁剪预算当成模型窗口传给框架，框架用它反推输出上限，第二轮重放工具声明后预算被夹到 1 个 token，模型只吐 1 个思考 token 就 `finish_reason:'length'`；宿主和 UI 又把零正文当正常收尾，所以用户什么也看不到。靠会话树 JSONL 的 `usage / stopReason` 定位，用「窗口解耦 + 停止原因状态机 + 结构化日志 + 多轮回归」四件事闭环。

### 8.3 5 分钟深挖版：讲清三个层次

1. **参数层**：四个量（窗口 / 输出上限 / 业务预算 / 思考预算）的区别与互相约束，写出 §7.1 的公式。
2. **框架层**：为什么 SDK 要夹取（网关计数偏差 12~15%、避免上游 400），为什么 `MIN_MAX_TOKENS=1` 的兜底会吞掉异常，为什么工具声明是「第二轮才到账的隐形税」。
3. **系统层**：静默失败如何在框架 / 宿主 / UI 三层放大；可观测性怎么设计才不泄露正文；回归测试为什么必须覆盖多轮 transcript 重放。

**可以主动补的加分点**（面试官常欣赏）：

- 主动澄清「用户描述 ≠ 事实」：落盘看第一句其实是完整的，「答一半」是后续轮次全静默的观感。
- 主动说明**修复代价**：`contextBudget` 与 `contextWindow` 解耦后，用户原以为的「窗口设置」语义变了；没有做磁盘迁移；更彻底方案是从模型注册表读真实窗口，但多 provider 自定义端点不可靠，所以选保守下限并写进文档。
- 主动说明**未跑全量验证**，按项目约定只跑最小集；真实 Key 多 provider 回归仍待配置。诚实比"全绿"更可信。

### 8.4 可直接引用的数字

`8000 → 1`、`4573 token 估算输入`、`4096 + 15% 安全余量`、`17 个工具声明`、`32768 下限`、`output=1 / reasoning=1 / stop=length`、`90s 看门狗`、`149 checks / 128 / 43`。

---

## 9. 高频追问与参考答法

| # | 追问 | 参考答法要点 |
| --- | --- | --- |
| 1 | `contextWindow` 和 `maxTokens` 到底什么关系？ | 窗口是输入+输出共享的总容量；`maxTokens` 是本次生成上限。实际有效上限是 `min(配置上限, 窗口 − 估算输入 − 余量)`。两者不是包含关系，是「约束」关系。 |
| 2 | 为什么第一轮正常、第二轮才炸？ | 第二轮重放 transcript 时 system message 带上 `toolsAdded`（17 个工具 JSON Schema），估算输入从较小值涨到 4.5k，才把余量吃穿。单轮测试天然覆盖不到。 |
| 3 | 怎么区分「输入超窗」和「输出被截断」？ | 看 HTTP 状态：4xx + `context_length_exceeded` 是前者；200 + `finish_reason:length`、`usage.output_tokens == max_tokens` 是后者。修法完全不同：一个缩输入，一个调输出/缩输入。 |
| 4 | 推理模型为什么更容易空回复？ | thinking tokens 与可见输出共享 `max_output_tokens`，思考可以在任何可见文本产生前耗尽预算；OpenAI 建议至少预留 25k，Anthropic 要求 `max_tokens > thinking.budget_tokens`。 |
| 5 | 工具定义为什么会影响窗口？ | 工具 JSON Schema 会序列化进请求、计入输入 token；Anthropic 文档明确把 tool definitions 列为窗口占用项，pi 的估算函数也把 `toolsAdded` 计入 system message。工具多时可用按需加载 / tool RAG。 |
| 6 | 那 15% 安全余量是什么？会不会浪费？ | 为网关 tokenizer 计数偏差留的（OpenRouter 散文最多偏高约 12%）。pi 的逻辑是 `max(4096, input×15%)`，且当余量把输出压得太小时退回固定 4096。代价是小窗口模型几乎必然被夹 —— 这正是我们解耦窗口的原因。 |
| 7 | 为什么不让框架直接抛错，而要自己加兜底？ | 框架选择静默夹取是为了避免上游 400，属于合理的通用兜底；但**业务层必须能把"退化"识别成失败**。我们在宿主层加 `length_truncated`，既不改第三方库，也不牺牲兼容性。 |
| 8 | 流式场景怎么处理 `finish_reason`？ | 只有终止帧带停止原因；中间分片没有。终止帧为 `length` 时状态置 `interrupted` 并保留已生成文本/请求 ID，重连按序号去重，不能把半句当成 `completed`。 |
| 9 | 怎么设计日志又不泄露用户正文？ | 只记结构化元数据：轮次、stopReason、outputTokens、textChars、model、code、taskId。正文、system prompt、工具参数、密钥一律不落日志。日志的作用是分类故障，不是还原对话。 |
| 10 | 如果换成 1M 窗口模型是不是就没问题了？ | 缓解但不根治：① 语义串线仍会在别的参数上复现；② `context rot` 让长上下文中段召回下降；③ 成本与延迟上升。正确顺序是「语义分离 → 上下文工程 → 再考虑换模型」。 |
| 11 | 长会话还能怎么治本？ | §7.4 四板斧：状态外置、按需选择、80~95% 触发 compaction（摘要显式保留目标/决策/关键数字）、子 agent 隔离窗口。再加前缀缓存固定与 todo 复述。 |
| 12 | 这类 bug 测试怎么覆盖？ | 同会话 ≥2 轮 + 长 system prompt + 全量工具声明 + 深度思考开/关 + 失败 provider；断言要打到**请求体里的 `max_*_tokens`**，而不只是断言 UI 有没有文字。 |
| 13 | 如果重试后最终成功了，会不会误报 `length_truncated`？ | 不会。判定条件是「收尾时**零正文** 且 最近一条 assistant 的 `stopReason === 'length'`」；重试后有正文就走正常 `settled`。错误事件还有 `failureEmitted` 单次闸门，迟到事件不会冲掉。 |
| 14 | 你从这次事故里总结的通用原则是什么？ | 三句：① 参数语义不能复用，含义不同的量必须不同类型/字段；② 任何静默兜底都要在上层有可观测的对应物；③ 停止原因是协议的一部分，必须当一等状态处理，而不是"解析完文本就完事"。 |

---

## 10. 可迁移检查清单

**接入新模型 / 新 SDK 时**

- [ ] 从模型元数据读 `contextWindow`，不要复用业务配置
- [ ] 明确该协议的输出上限字段名与默认值（没传 ≠ 没上限）
- [ ] 明确该协议的停止原因字段名与取值表
- [ ] 把估算输入的分段值打进日志
- [ ] 夹取 / 裁剪结果低于阈值时 fail-fast

**上线前**

- [ ] 空正文率、`length` 占比、`reasoning/output` 比三项监控
- [ ] 同会话多轮 + 长上下文 + 全量工具的回归用例
- [ ] 失败 provider（500 / 超时 / 连接拒绝）的 UI 表现用例
- [ ] 静默看门狗（连续无事件）
- [ ] 日志脱敏评审

**出事时（排查顺序）**

1. 落盘真源（会话树 / trace）里的 `stopReason`、`usage`
2. 请求体里的 `max_*_tokens`、`estimated_input`、工具声明规模
3. HTTP 状态与原始错误信息
4. 宿主事件转发与收尾状态机
5. UI 的状态映射
6. 最后才怀疑模型 / Key

---

## 11. 术语表

| 术语 | 含义 |
| --- | --- |
| context window | 模型单次能同时看见的 token 总量，输入与输出共享 |
| `max_tokens` / `max_completion_tokens` / `max_output_tokens` | 不同协议下的生成长度上限 |
| `finish_reason: length` / `stop_reason: max_tokens` | 因达到输出上限而停止生成（HTTP 仍为 200） |
| reasoning / thinking tokens | 推理模型的内部思考 token，不可见但占输出预算与窗口、按输出计费 |
| `context_length_exceeded` | 输入超窗，请求被拒（4xx） |
| compaction | 接近窗口上限时把历史压成摘要后继续 |
| context rot | 上下文变长后中段事实召回下降的现象 |
| transcript 重放 | Agent 每轮把历史消息（含 system 与工具声明）重新组包发给模型 |
| `toolsAdded` | pi 会话树 system message 上挂载的工具声明集合，计入输入估算 |
| 静默失败 | 请求"成功"、状态"正常"、但用户没有拿到结果也没有错误提示 |
| 前缀缓存 | system / tools 等固定前缀命中缓存，降低长会话输入成本 |

---

## 12. 参考资料

**官方文档（一手）**

- OpenAI · [Reasoning models（预留 25k、incomplete 处理、reasoning_tokens）](https://platform.openai.com/docs/guides/reasoning)
- Anthropic · [Context windows（窗口构成、thinking 计数、compaction）](https://docs.anthropic.com/en/docs/build-with-claude/context-windows)
- Anthropic · [Extended thinking（budget 与 max_tokens 关系、block 保留策略）](https://docs.anthropic.com/en/docs/about-claude/models/extended-thinking-models)
- OpenAI · [Get a model response（incomplete_details.reason 取值）](https://platform.openai.com/docs/api-reference/responses/get)

**社区 / 工程文章（二手，检索于 2026-12-02）**

- [OpenAI Developer Community · Reasoning hit max reasoning limit, no response](https://community.openai.com/t/reasoning-hit-max-reasoning-limit-no-response-returned-via-api-codex/1389166/2)
- [AI Tools Guidebook · LLM Response Cut Off Mid-Sentence: max_tokens Too Low](https://aitoolsguidebook.com/en/articles/output-cut-off-max-tokens) / [中文版](https://aitoolsguidebook.com/zh/articles/output-cut-off-max-tokens)
- [Nbility · Debugging Empty Responses From AI APIs](https://nbility.ai/blog/en/ai-api-empty-content)
- [EliteAI · Debugging Empty Responses From AI APIs](https://eliteai.tools/blog/ai-tool-empty-response-debugging)
- [人人代码 · 大模型接口返回被截断的上下文长度排查](https://www.renrendaima.com/article/22927.html)
- [掘金 · 模型输出被截断、报 context length 超限怎么解决](https://juejin.cn/post/7683716539278802950)
- [掘金 · max_tokens、上下文窗口、输出预留三者关系](https://juejin.cn/post/7706010195030671379)
- [GitCode · 上下文被截断的三层排查 / 本地推理静默裁剪 max_tokens](https://blog.gitcode.com/3ef24d245875a0ff0cea3bf258a416ed.html)
- [腾讯云开发者 · 上下文管理实战：五种压缩策略与 Context Rot](https://cloud.tencent.com.cn/developer/article/2719793)
- [Context Windows Are RAM, Not Disk](https://guibai.dev/a/7704245585552916521)
- [Agent 的上下文令牌管理](https://guanweilu.cn/article/4991.html) · [长运行 Agent 的上下文堆积](https://guanweilu.cn/article/4725.html)
- [17golang · 流式输出断在半句：finish_reason 与重连收口](https://17golang.com/article/623219.html)

**项目内一手资料**

- `docs/design/pi-coding-agent-integration.md` §9.7（失败静默收尾）、§9.8（窗口夹取现场回归）
- `electron/services/pi-agent-host.js`（`PI_MIN_CONTEXT_WINDOW`、`forwardEvent`、`writeRunLog`、`executeRun`）
- `electron/services/pi-request-builder.js`（`buildPiModelOverrides`）
- `scripts/poc/pi-agent-phase2b-poc.mjs`（D1~D16）
- `scripts/verify-ai-agent-contracts.mts`（149 checks）
- `node_modules/@earendil-works/pi-ai/dist/api/simple-options.js`（`clampMaxTokensToContext`）
- `node_modules/@earendil-works/pi-ai/dist/utils/estimate.js`（`estimateContextTokens`）

> 说明：外部文章中的具体模型版本与默认参数会随时间变化，面试时优先引用**官方机制性描述**（预留空间、thinking 计入预算、工具定义占窗口），把具体数字当作「某版本的实现细节」而非 invariant。

---

## 13. 附录：本次事故的关键事实索引

| 项 | 值 |
| --- | --- |
| 误用的业务字段 | `config.contextBudget`（默认 8000，语义为历史裁剪预算） |
| 被误赋的模型字段 | `Model.contextWindow` |
| 估算输入（第二轮，含 17 个工具声明） | 约 **4573 token**（`CHARS_PER_TOKEN=3.5`） |
| 安全余量 | `max(4096, ceil(input × 0.15))` = 4096 |
| 夹取结果 | `min(2048, max(1, 8000 − 4573 − 4096))` = **1** |
| 服务端表现 | `finish_reason: length`，`output=1`、`reasoning=1`，content 仅 `thinking` |
| SDK 后续动作 | `context_edit{ replacement: null }` 摘掉废消息 |
| UI 表现 | `finish()` 删除空流式气泡 → 状态回 idle，零错误 |
| 修复 | 窗口下限 32768 + `length_truncated` 显式错误 + 90s 看门狗 + 结构化日志 + 多轮 PoC |
| 验证 | PoC D1~D16 · contracts 149 · sessions 13 · logging 4353 · GUI 128/128 + 43/43 |
| 遗留 | 真实 Key 多 provider 回归；未做旧配置磁盘迁移；未跑全量 verify |
