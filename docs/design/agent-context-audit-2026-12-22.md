# Agent 面向文本审计报告（2026-12-22）

> 目标：盘点所有面向智能体的非结构化文本，把可执行规则迁入代码 / 类型 / lint / 测试，按预登记阈值做盲法消融评估，只保留自动化抓不住的判断性内容。
> 基线提交：`c988831`；审计时仓库另有 3 个与本审计无关的未提交改动，未触碰。

## 1. 盘点（字节数为原始文件大小）

### 1.1 根目录指令 / 规则 / 技能

| 文件 | 字节 | 归类 | 处理 |
| --- | ---: | --- | --- |
| `AGENTS.md`（审计前不存在） | — | — | 新增 1421B 精简根指令（判断 + 验证流程 + 文档边界） |
| `.cursor/rules/cursor-ai-react-typescript-shadcn-ui-cursorrules-p.mdc` | 683 | 重复/无效：通用人设 + 空标题 | 删除 |
| `.cursor/rules/karpathy-guidelines.mdc` | 2706 | 判断性内容 | 全文删除；压缩为 5 条判断并入 `AGENTS.md` |
| `.cursor/rules/react-components-creation-cursorrules-prompt-file.mdc` | 1620 | 无效：引用不存在的 `packages/ui` / `apps/spa` / v0.dev 流程 | 删除 |
| `.cursor/rules/typescript-nodejs-react-vite-cursorrules-prompt-fi.mdc` | 1673 | 混合：禁 enum 可强制；其余与仓库现实矛盾或不可强制 | 禁 enum 转 lint；其余删除 |
| `README.md` | 2897 | 面向用户的产品说明，非 agent 指令 | 保留不改 |
| `TODO.md` | 5028 | 失效任务计划：所述 COS 配置刷新方案已落地（`storage:config-changed` / `storageConfigEpoch` / `useCardAssetUrl` 失效逻辑均已存在） | 删除 |
| skills（`.claude/skills`、`SKILL.md`、`.cursor/skills`） | 0 | 仓库内不存在任何 skill 文件 | 无 |

### 1.2 `docs/design/`（审计前 20 篇，合计 1,087,802B；审计后新增索引/生成物/审计文件）

| 文件 | 字节 | 主要分类 | 状态 |
| --- | ---: | --- | --- |
| `event-coverage.md` | 25244 | 代码派生的重复文本（`gen:coverage`） | 保留为生成视图，门禁逐字校验 |
| `agent-tools.generated.md`（新增） | 2967 | 从 `toolCatalog` 派生的工具表 | 生成物，门禁逐字校验 |
| `native-ai-agent-design.md` | 170628 → 168737 | §6.1 工具表重复代码真源；其余为历史决策 | **解耦并删除 §6.1 表**；顶部已有“历史文档勿据此改代码”声明；标为非规范 |
| `db-v3-pure-id.md` | 53593 | DDL/不变式重复 `electron/db/schema-v3.js` 与 db 门禁；迁移判断为历史 | 标为历史非规范（不默认加载） |
| `logging-spec-and-redesign.md` | 41123 | 日志契约重复 `src/shared/observability/` 与 `verify-logging`；v2 已被 v3 覆盖 | 标为历史非规范 |
| `ui-control-system.md` | 29906 | 控件组合契约已由 `verify:design` / `verify:critical` 固化；审美判断为历史规范 | 标为历史非规范 |
| `agent-runtime-v2.md` | 235789 | 阶段方案与实施记录；现行契约在代码与 `verify:ai:runtime:*` | 标为历史非规范 |
| `pi-coding-agent-integration.md` | 75265 | 接入决策与现场事实；现行实现为唯一真源 | 标为历史非规范 |
| `html-card-sandbox-design.md` | 39441 | 设计判断 + 已被契约测试覆盖的安全条款 | 标为历史非规范 |
| `sketch-canvas-card-design.md` | 32322 | 设计判断 + 已被 verify 覆盖的数据规则 | 标为历史非规范 |
| `container-node-excalidraw-design.md` | 64667 | 历史架构方案 | 标为历史非规范 |
| `observability-v3-plan.md` | 63456 | 已完成阶段计划 | 标为历史非规范 |
| `observability-fact-uniqueness.md` | 19952 | 已完成收敛方案 | 标为历史非规范 |
| `sqlite-single-source-migration-plan.md` | 29205 | 已完成迁移分析 | 标为历史非规范 |
| `storage-db-migration-guide.md` | 16460 | 已完成交接清单 | 标为历史非规范 |
| `ai-knowledge-card-master-plan.md` | 26097 | 路线图历史 | 标为历史非规范 |
| `cardspec-renderer-design.md` | 18524 | 历史设计 + 代码类型/门禁已覆盖 | 标为历史非规范 |
| `group-header-container-design.md` | 33859 | 历史设计 + verify 已覆盖交互不变量 | 标为历史非规范 |
| `embedded-canvas-card-requirements.md` | 13684 | 暂缓需求草案 | 标为历史非规范 |
| `context-window-overflow-postmortem.md` | 50324 | 事故复盘 / 面试叙事 | 标为历史非规范 |
| `project-health-check-2026-12-13.md` | 25285 | 一次性体检报告 | 标为历史非规范 |
| `ui-architecture-audit-2026-12-07.md` | 22978 | 一次性审计报告 | 标为历史非规范 |
| `README.md`（新增） | 3240 | 读取边界索引 | 门禁强制覆盖全部文件 |
| `agent-context-audit-preregistration-2026-12-22.md` | 3922 | 预登记协议 | 保留 |
| `agent-context-audit-2026-12-22.md`（本文件） | — | 审计报告 | 保留 |

### 1.3 长期记忆 / 系统提示注入文本

| 位置 | 字节（前 → 后） | 分类与处理 |
| --- | ---: | --- |
| 工作区 `.workbuddy/memory/MEMORY.md`（会话启动自动注入） | 7761 → 1312 | 大量条目重复门禁已锁定的事实（架构分层、画布、主题、IPC、性能等）；全文归档至 `MEMORY.full-archive-2026-12-22.md`，只保留判断性内容与真源指针 |
| 仓库 `topomind/.workbuddy/memory/MEMORY.md`（tracked 旧铁律） | 14753 → 353 | 与工作区记忆冲突的过期重复文本；归档到本地 `MEMORY.full-archive-2026-12-17.md`，文件改为迁移指针 |
| 日期流水与历史归档（工作区 36 文件 1.45MB；仓库 56 文件 806KB） | 未改内容 | 历史日志，不是现行指令；默认不进入上下文 |

## 2. 陈述级归类与替代机制

| 原文本陈述 | 归类 | 替代机制 / 处置 |
| --- | --- | --- |
| Avoid enums; use maps instead | 可强制执行 | 新增 eslint `no-restricted-syntax`（`TSEnumDeclaration`，error）；全仓 0 存量；原文字删除 |
| 命名导出 / interfaces over types / 全用 function / 条件必须大括号 / 不用 class / 不改格式 / Next.js / TanStack / Tailwind / Shadcn | 与现状矛盾或不可客观强制 | 实测：`export default` 85 处、缺大括号 3551 处、class 12 处、仓库无 Next/TanStack/Shadcn；删除而非保留假规则 |
| 通用 React/TS 人设、v0.dev 组件生成流程 | 无效模板（路径不存在） | 删除 |
| 行为准则（先想再写、最小改动、不动无关代码、目标驱动、清理自己的孤儿） | 判断性、自动化无法验证 | 压缩为 `AGENTS.md` 的判断原则 1 行组（全文件 1421B） |
| 工具清单 §6.1 表格与 `toolCatalog` 双向一致 | 重复代码真源 | 删除历史文档表格；`gen:agent-tools` 从 `capabilityRegistry` 生成 `agent-tools.generated.md`；`verify:contracts` 逐字比对 |
| verify 脚本中 `designDoc.includes('P4-S' / 'P4-C' / 'focus-visible' / 'P4-L' / '`kb.ask`' / '26.1 气泡排版')` 等 6 处断言、`agentRuntimeDoc` 断言块，以及 `verify-node-template-render` 的 3 处文档表断言 | 把历史文档当测试真源 | 全部删除（对应行为已有代码/静态断言覆盖）；新增 `verify:agent:docs` 禁止 verify 脚本读取非生成 markdown |
| `event-coverage.md` 与事件目录一致 | 代码派生的重复文本 | 保留生成物；由 `gen:coverage` + `verify-logging` 逐字校验 |
| `TODO.md` 附件配置刷新方案 | 失效任务计划（已实现） | 删除（验收已由实现代码与 GUI 门禁覆盖） |
| 架构/画布/主题/日志/迁移等历史设计正文 | 规范部分已由代码、类型与 60+ verify 门禁强制；其余是设计取舍与历史论证 | 全部标记为非规范、不默认加载；`docs/design/README.md` 建立索引；不删除历史决策记录以免丢失背景 |
| 记忆中的架构/画布/IPC/性能铁律 | 重复门禁与类型约束 | 从默认注入文本移除，改为指针（“契约去代码与门禁里找”）；全文归档 |

## 3. 强制机制落地与探针证据

新增 / 修改：

- `AGENTS.md`（1421B / 18 行）：只保留判断原则、验证顺序、文档边界。
- `docs/design/README.md`（3240B）：强制声明每篇文档状态与读取边界。
- `scripts/lib/agent-tools-doc.mjs` + `scripts/gen-agent-tools-doc.mts`：工具目录由代码生成。
- `scripts/verify-agent-docs.mts` + `npm run verify:agent:docs`（已加入 `verify-all.mjs` STEPS）：检查根指令预算、通用模板清除、文档索引覆盖、生成物来源、verify 脚本不得耦合历史文档正文、lint 规则与脚本登记。
- `eslint.config.js`：`TSEnumDeclaration` error 规则。
- `scripts/verify-ai-agent-contracts.mts`：不再读设计文档；改为校验生成视图；删除 6 处 `designDoc` 断言与 1 个 `agentRuntimeDoc` 断言块；`scripts/verify-node-template-render.mts` 删除设计文档读取与 3 处文档表断言，改为能力注册表真源检查。
- `scripts/verify-all.mjs` 登记 `verify:agent:docs`。

探针实测（均为真实执行）：

| 探针 | 操作 | 结果 |
| --- | --- | --- |
| 禁 enum lint | `eslint --stdin --stdin-filename src/audit-probe-enum.ts` 输入 `export enum Bad { A, B }` | **exit 1**，命中 `no-restricted-syntax` |
| lint 基线 | `npm run verify:lint:baseline` | **exit 0**，0 errors / 0 warnings |
| 生成物漂移 | 向 `agent-tools.generated.md` 追加一行后跑 `npm run verify:contracts` | **exit 1**（输出与渲染器不一致）；还原后通过 228 checks |
| 文档正文耦合 | 放入临时 `verify-zz-audit-probe.mts` 读取 `docs/design/ui-control-system.md` 后跑 `verify:agent:docs` | **exit 1**，报告违规路径 |
| 根指令超预算 | 向 `AGENTS.md` 追加 1200 字节后跑 `verify:agent:docs` | **exit 1**；还原后通过 8 checks |
| 契约回归 | `npm run verify:contracts` | **exit 0**（228 checks） |
| 渲染模板回归 | `npm run verify:node:template:render` | **exit 0** |
| 类型检查 | `npm run typecheck` | **exit 0** |

## 4. 盲法消融评估（预登记见同目录 `agent-context-audit-preregistration-2026-12-22.md`）

### 4.1 执行状态：BLOCKED（未产出可评分的 agent 产物）

- 预登记时间：在任何评分之前（文件写入先于执行）。
- 尝试的隔离执行环境：`claude -p ...` 返回 `API Error: 405 Method Not Allowed`；本会话环境无独立可认证的评判模型与全新隔离 agent 运行时，无法完成 2 任务 × 3 条件 × 3 次的干净 worktree 复现。
- 因此：**没有伪造或主观填写 A/B/C 分数**；条件 A/B/C 的评分卡记为 `NOT RUN (BLOCKED)`，证据为上面的 405 结果。
- 按预登记阻塞规则执行后果：**未测量的额外文本默认丢弃**。已删除 4 份 cursor 规则与 `TODO.md`，历史设计文档降级为非规范参考，根记忆从 7.7KB 压到 1.3KB，仅保留 1.4KB `AGENTS.md`。

### 4.2 会话记录审计（本次审计会话）

- 实际打开全文的文件：`README.md`、`TODO.md`、4 份 `.cursor/rules/*.mdc`、`native-ai-agent-design.md` §6.1 段落、`ui-control-system.md` 前 80 行、`toolCatalog.ts` / `capabilityRegistry.ts` 片段、`verify-*` 相关段落；其余历史设计文档只抽取了标题（未整篇读取）。
- 仅随系统提示注入、未由工具打开的文件：工作区 `.workbuddy/memory/MEMORY.md`（审计开始时注入）；另有 `.workbuddy/memory/2026-12-22.md` 等工作区日志未打开。
- 因消融运行未执行，不存在条件标签泄露到评分环节的问题；协议中的去标识/独立评判步骤保留待可执行环境复用。

## 5. 评分卡与结论

| 文本集 | 字节 | 是否仍自动进入 agent 上下文 | 收益证据 | 结论 |
| --- | ---: | --- | --- | --- |
| 4 份 `.cursor/rules/*.mdc` | 6682 | 是（alwaysApply） | 0 可验证收益；含与仓库矛盾规则与失效模板；唯一可执行的一条已转 lint | **删除** |
| `TODO.md` | 5028 | 仅按需 | 所述功能已实现；接受标准已由 gate/code 覆盖 | **删除** |
| `native-ai-agent-design.md` §6.1 表 | ~1800 | 历史文档 | 与 `toolCatalog` 重复且被误当测试真源 | **删除表格，改生成视图** |
| 其余历史设计文档 | ~1.08MB | 否（索引声明非规范） | 契约已被代码/门禁覆盖；仅保留背景价值 | **移出 agent 规范面** |
| 工作区根 `MEMORY.md` | 7761 → 1312 | 是（系统注入） | 原文多数规则由门禁强制；精简后只留判断 + 指针 | **精简 83%** |
| 仓库旧 `MEMORY.md` | 14753 → 353 | 否（仅指针） | 与工作区记忆重复且陈旧 | **归档为指针** |
| 新增 `AGENTS.md` | 1421 | 是（根指令） | 只保留自动化无法验证的判断与验证流程 | **保留** |
| 新增 `docs/design/README.md` | 3240 | 按需 | 阻止历史文档被当成现行规范；门禁强制索引 | **保留** |

**反复出现的失败模式 → 机制**：① 规则文字与代码现实脱节 → 用 lint 探针先测存量，不能零成本强制的直接删文字；② 门禁把历史文档当测试真源 → `verify:agent:docs` 静态禁止；③ 手改生成物 → 生成器 + 逐字比对探针；④ 指令膨胀 → `AGENTS.md` 字节/行数预算门禁。本轮未新增任何新的长文本规则。
