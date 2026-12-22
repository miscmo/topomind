# docs/design 索引（agent 读取边界）

> 本目录只有**生成产物**是可执行真源的只读视图；其余文件是历史设计、方案、审计或复盘，**不是现行规范**。
> 现行可执行契约以代码、类型、lint 与 `scripts/verify-*` 门禁为准。
> Agent 默认不要整篇加载历史文档；仅在排查设计背景时按单节读取。下表由 `verify:agent:docs` 强制覆盖全部文件。

| 文件 | 状态 | 说明 |
| --- | --- | --- |
| `event-coverage.md` | 生成物（门禁逐字校验） | `npm run gen:coverage` 生成；事件目录覆盖率只读视图。 |
| `agent-tools.generated.md` | 生成物（门禁逐字校验） | `npm run gen:agent-tools` 从 `capabilityRegistry` / `toolCatalog` 生成。 |
| `agent-context-audit-2026-12-22.md` | 审计报告 | 本次 agent 文本审计的事实与评分卡。 |
| `agent-context-audit-preregistration-2026-12-22.md` | 预登记 | 盲法消融协议与丢弃阈值。 |
| `agent-runtime-v2.md` | 历史设计（非规范） | Agent Runtime v2 长期方案与阶段记录；现行实现看代码与 `verify:ai:runtime:*`。 |
| `ai-knowledge-card-master-plan.md` | 历史方案（非规范） | 容器节点到知识卡片的总路线。 |
| `cardspec-renderer-design.md` | 历史设计（非规范） | CardSpec 渲染器方案。 |
| `container-node-excalidraw-design.md` | 历史设计（非规范） | 容器节点 + Excalidraw 方案。 |
| `context-window-overflow-postmortem.md` | 事故复盘（非规范） | 上下文截断事故记录。 |
| `db-v3-pure-id.md` | 历史设计（非规范） | 纯 ID 模型方案；schema 真源在 `electron/db/schema-v3.js`。 |
| `embedded-canvas-card-requirements.md` | 待补全需求（非规范） | 暂缓需求草案。 |
| `group-header-container-design.md` | 历史设计（非规范） | 编组容器 header 方案。 |
| `html-card-sandbox-design.md` | 历史设计（非规范） | HTML 卡片沙箱方案。 |
| `logging-spec-and-redesign.md` | 历史规范（v2 已被覆盖） | 现行日志契约看 `src/shared/observability/` 与 `verify:logging`。 |
| `native-ai-agent-design.md` | 历史文档（已停止维护） | 旧自研链路决策；工具真源在 `capabilityRegistry`。 |
| `observability-fact-uniqueness.md` | 历史设计（非规范） | 日志事实唯一性收敛方案。 |
| `observability-v3-plan.md` | 历史方案（非规范） | 可观测性 v3 任务清单。 |
| `pi-coding-agent-integration.md` | 历史设计（非规范） | pi-coding-agent 接入口径与现场记录。 |
| `project-health-check-2026-12-13.md` | 历史审计（非规范） | 全项目体检报告。 |
| `sketch-canvas-card-design.md` | 历史设计（非规范） | sketch 卡片容器方案。 |
| `sqlite-single-source-migration-plan.md` | 历史方案（非规范） | SQLite 单一真源迁移分析。 |
| `storage-db-migration-guide.md` | 历史交接清单（非规范） | 附件存储 / 数据库化交接清单。 |
| `ui-architecture-audit-2026-12-07.md` | 历史审计（非规范） | UI/交互深度体检。 |
| `ui-control-system.md` | 历史规范（部分被门禁固化） | 控件规范来源；硬约束已由 `verify:design` 等门禁固化。 |
