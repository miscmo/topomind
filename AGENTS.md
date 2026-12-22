# TopoMind · Agent 指南

可执行契约全部在代码、类型、lint 与 `scripts/verify-*` 门禁中；本文件只保留自动化无法验证的判断与流程。不要从历史设计文档推导现行规范。

## 判断原则
- 最小外科手术式改动：只碰与任务相关的代码，只清理自己引入的孤儿代码，不顺手重构无关部分。
- 需求有歧义或存在更简单的做法时，先说明假设与取舍，不要静默选择。
- 删除、大范围重写、改动用户数据前先确认。
- 先找真源（schema / 类型 / 注册表 / 生成器）再改；禁止手改 `*.generated.*`、`event-coverage.md` 等生成物，改真源后运行对应 `gen:*`。

## 验证
- 常规顺序：`npm run typecheck` → 改动文件 `npx eslint <files>` → 相关 `npm run verify:<topic>`；需要时 `npm run build` 与对应 `*:gui`。
- 合并门禁：`npm run verify`；新增门禁必须同时登记 `package.json` 与 `scripts/verify-all.mjs` 的 `STEPS`。
- GUI 端口使用 `TOPOMIND_*_CDP_PORT=9251+`；没有 COS 凭据时 COS 相关 GUI 允许 SKIPPED。

## 文档边界
- 现行契约看代码与门禁；`docs/design/README.md` 只用于判断哪些文档是生成物、哪些是历史参考。历史设计文档非必要不要整篇读取。
- 新约定先做成机制（lint / 类型 / 测试 / 生成器）；机制无法表达时才写入本文件，保持简短。
