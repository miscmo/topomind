# TopoMind AI 工具目录（生成产物）

> 由 `npm run gen:agent-tools` 从 `src/features/ai-agent/config/toolCatalog.ts` 生成，禁止手改。
> 真源：`src/features/ai-agent/tools/capabilityRegistry.ts`；本文件只是可读视图，门禁逐字比对。

| 工具 id | kind | permission | status | 输入 | 输出 |
| --- | --- | --- | --- | --- | --- |
| `workspace.getContext` | read | read-only | wired | — | activeTabId / roomPath / 选中节点 / 当前文档 / 视口 |
| `document.read` | read | read-only | wired | docId:string | 纯文本 + 块结构摘要 |
| `document.search` | read | read-only | wired | query:string | 标题 / 面包屑命中（复用 fs:searchUnifiedDocuments） |
| `graph.read` | read | read-only | wired | roomPath:string | 全量节点 / 边（不走 lod.visibleNodes） |
| `graph.relations` | read | read-only | wired | docId?:string, nodeId?:string | 双链、反向链接、从属路径 |
| `kb.list` | read | read-only | wired | — | 知识库 / 房间枚举 |
| `skill.read` | read | read-only | wired | name:string, path?:string | 技能正文（去 frontmatter）+ 技能目录内资源列表 |
| `document.draft` | write | suggest | wired | instruction:string, context?:object | document.insert_blocks Patch |
| `document.polish` | write | suggest | wired | blockIds:string[] | document.replace_blocks Patch |
| `document.outline` | write | suggest | wired | docId:string | 大纲 / 摘要块 Patch |
| `node.template` | write | suggest | wired | nodeIds:string[], templateId:string | node.template Patch |
| `node.create` | write | suggest | wired | instruction:string | node.create Patch |
| `node.rename` | write | suggest | wired | instruction:string | node.rename Patch |
| `node.link` | write | suggest | wired | instruction:string | edge.create Patch |
| `canvas.layout` | write | suggest | wired | roomPath:string, nodeIds?:string[] | canvas.layout Patch |
| `cardspec.generate` | write | suggest | wired | nodeId?:string, docId?:string | cardspec.create / cardspec.update Patch |
| `sketch.generate` | write | suggest | wired | roomPath?:string, title?:string, content:object, nodeId?:string, documentId?:string | sketch.create / sketch.update Patch |
| `card.html` | write | suggest | wired | roomPath?:string, title?:string, html:string, summary:string, nodeId?:string, documentId?:string | htmlcard.create / htmlcard.update Patch |
| `agent.delegate` | read | read-only | wired | subAgentId:string, task:string | 子 Agent 独立调用的只读结果摘要 + 委托卡片 |
| `kb.ask` | read | read-only | wired | question:string, scope?:string, topK?:number | 带 [ref:i] 引用的本地检索片段 |
| `plan.update` | read | read-only | wired | steps:object | 计划已更新确认 + 面板进度条 |
| `node.delete` | write | never | never | — | 不提供 |
| `node.move_room` | write | never | never | — | 不提供 |
| `document.clear` | write | never | never | — | 不提供 |
