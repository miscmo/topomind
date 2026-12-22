/**
 * 工具目录的可执行真源是 `src/features/ai-agent/config/toolCatalog.ts`（派生自 capabilityRegistry）。
 * 这里只负责把 TOOL_CATALOG 渲染成给人和 agent 看的只读表格，供 gen:agent-tools 写入
 * `docs/design/agent-tools.generated.md`，并由 verify-ai-agent-contracts / verify:agent:docs 逐字校验。
 */

const escapeCell = (value) => String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')

export function renderToolCatalogTable(catalog) {
  const lines = [
    '| 工具 id | kind | permission | status | 输入 | 输出 |',
    '| --- | --- | --- | --- | --- | --- |',
  ]
  for (const entry of catalog) {
    const params = Array.isArray(entry.params) && entry.params.length > 0
      ? entry.params.map((param) => `${param.name}${param.required === false ? '?' : ''}:${param.type}`).join(', ')
      : '—'
    lines.push(`| \`${entry.id}\` | ${entry.kind} | ${entry.permission} | ${entry.status} | ${escapeCell(params)} | ${escapeCell(entry.output)} |`)
  }
  return lines.join('\n')
}

export function renderToolCatalogMarkdown(catalog) {
  return [
    '# TopoMind AI 工具目录（生成产物）',
    '',
    '> 由 `npm run gen:agent-tools` 从 `src/features/ai-agent/config/toolCatalog.ts` 生成，禁止手改。',
    '> 真源：`src/features/ai-agent/tools/capabilityRegistry.ts`；本文件只是可读视图，门禁逐字比对。',
    '',
    renderToolCatalogTable(catalog),
    '',
  ].join('\n')
}
