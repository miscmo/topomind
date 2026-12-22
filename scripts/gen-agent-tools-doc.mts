/**
 * 从工具真源生成只读视图 docs/design/agent-tools.generated.md。
 * 用法：npm run gen:agent-tools
 */
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { renderToolCatalogMarkdown } from './lib/agent-tools-doc.mjs'

const OUTPUT = new URL('../docs/design/agent-tools.generated.md', import.meta.url)

async function loadCatalog() {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../src/features/ai-agent/config/toolCatalog.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  const mod = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
  return mod.TOOL_CATALOG
}

const catalog = await loadCatalog()
writeFileSync(OUTPUT, renderToolCatalogMarkdown(catalog), 'utf8')
console.log(`Generated docs/design/agent-tools.generated.md (${catalog.length} tools)`)
