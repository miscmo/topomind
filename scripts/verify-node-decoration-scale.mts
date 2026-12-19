/**
 * P0 专项验收：标题字号 ↔ 徽章 / 文档图标 / 表情占位联动，以及
 * 「徽章大小」配置入口已彻底下线。只覆盖本次改动，不跑全量回归。
 *
 * 运行：npm run verify:node:decoration:scale
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const loadBundled = async (relative: string) => {
  const entry = fileURLToPath(new URL(relative, import.meta.url))
  const bundle = await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  return import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as Promise<Record<string, any>>
}

const readSource = (relative: string) => readFile(new URL(relative, import.meta.url), 'utf-8')

const scaleMod = await loadBundled('../src/domain/style/nodeDecorationScale.ts')
const stylesMod = await loadBundled('../src/features/graph/GraphCanvas/nodes/KnowledgeCard/utils/styles.ts')
const decorationsMod = await loadBundled('../src/features/graph/GraphCanvas/nodes/KnowledgeCard/model/titleDecorations.ts')

const derive = scaleMod.deriveNodeDecorationScale as (fontSize: number) => {
  badgeSize: number
  badgeFontSize: number
  docIconSize: number
  emojiWidthEm: number
}

// 1) 基准标定：默认 11px 必须回到历史 14px，存量节点外观逐像素不变。
const expected: Array<[number, number]> = [[8, 10], [11, 14], [12, 15], [14, 18], [20, 25], [28, 36]]
for (const [fontSize, badgeSize] of expected) {
  assert.equal(derive(fontSize).badgeSize, badgeSize, `${fontSize}px 标题字号 → ${badgeSize}px 徽章`)
}
let previousBadge = 0
for (let fontSize = 8; fontSize <= 28; fontSize += 1) {
  const badgeSize = derive(fontSize).badgeSize
  assert.ok(badgeSize >= previousBadge, `字号 ${fontSize} 的徽章不得比小字号更小`)
  previousBadge = badgeSize
}
assert.equal(derive(undefined as unknown as number).badgeSize, 14, '脏数据回退到默认字号')
assert.equal(derive(Number.NaN).badgeSize, 14, 'NaN 回退到默认字号')
assert.equal(derive(11).badgeFontSize, 9, '徽章数字字号按 0.64 倍派生')
assert.equal(derive(11).docIconSize, 10, '文档图标按 0.72 倍派生')
assert.equal(scaleMod.EMOJI_WIDTH_EM, 1.08 * 1.08, '表情占位系数 = 容器 em × 字形 em')

// 2) 渲染侧：改标题字号，徽章、文档图标一起变大。
const style11 = stylesMod.getKnowledgeCardStyles({ headerFontSize: 11, borderRadius: 0 })
const style28 = stylesMod.getKnowledgeCardStyles({ headerFontSize: 28, borderRadius: 0 })
assert.equal(style11.badgeStyle.minWidth, 14, '默认 11px 字号下徽章仍为 14px')
assert.equal(style28.badgeStyle.minWidth, 36, '28px 字号下徽章长到 36px')
assert.ok(style28.docIconSvgStyle.width > style11.docIconSvgStyle.width, '文档图标跟随字号变大')
assert.equal(style11.badgeStyle.borderRadius, 7, '徽章圆角恒为半径')

// 3) 装饰描述：徽章尺寸与渲染同源，右槽位预留随字号联动，默认档与历史一致。
const describe = decorationsMod.describeKnowledgeCardTitle as (
  data: Record<string, unknown>,
  style: Record<string, unknown>,
  badgeSizeOverride?: number,
) => { badgeSize: number; leadingWidth: number; trailingWidth: number; signature: string }

const data = { label: 'A', hasDetail: true, childCount: 3 }
const d11 = describe(data, { headerFontSize: 11 })
const d28 = describe(data, { headerFontSize: 28 })
assert.equal(d11.badgeSize, 14, '描述层徽章尺寸与渲染层一致')
assert.equal(d28.badgeSize, 36, '描述层徽章尺寸跟随字号')
assert.equal(d11.trailingWidth, 46, '默认 11px 时右槽位预留与历史逐像素一致')
assert.ok(d28.trailingWidth > d11.trailingWidth, '右槽位预留跟随字号联动')
assert.notEqual(d11.signature, d28.signature, '字号变化必须让装饰签名失效')
assert.equal(describe(data, { headerFontSize: 11 }, 28).badgeSize, 28, '夹具注入仍可用')

const emoji11 = describe({ label: 'A', emojis: ['🧭'] }, { headerFontSize: 11 })
const emoji28 = describe({ label: 'A', emojis: ['🧭'] }, { headerFontSize: 28 })
assert.ok(emoji28.leadingWidth > emoji11.leadingWidth, '表情占位跟随标题字号')
assert.ok(emoji11.leadingWidth < Math.ceil(11 * 1.78) + 3 + 3, '表情不再按历史 1.78em 过度预留')

// 4) 静态契约：徽章尺寸不再是可配置项，渲染与占位系数同源。
for (const relative of [
  '../src/domain/style/styleTypes.ts',
  '../src/domain/style/styleDefaults.ts',
  '../src/domain/style/styleConstraints.ts',
  '../src/domain/style/normalizeStyleConfig.ts',
  '../src/core/storage/types.ts',
  '../src/core/storage/service.ts',
  '../src/stores/graphUiStore.ts',
  '../src/application/config/configService.ts',
  '../src/features/right-panel/components/StyleTab/StyleSection.tsx',
  '../src/features/right-panel/model/useStyleSettingsModel.ts',
]) {
  const source = await readSource(relative)
  assert.ok(
    !/nodeBadgeSize|NODE_BADGE_SIZE_LIMIT|normalizeNodeBadgeSize|徽章大小/.test(source),
    `${relative} 不应再有徽章尺寸配置入口`,
  )
}

const cardSource = await readSource('../src/features/graph/GraphCanvas/nodes/KnowledgeCard/KnowledgeCard.tsx')
assert.ok(!cardSource.includes('nodeBadgeSize'), '节点渲染不得再读徽章尺寸配置')
// 【2026-12-16】统一两段式 header 后表情渲染收口到 nodes/shared/nodeHeader.tsx，
// 断言跟着真源走，不再盯 KnowledgeCard 的旧位置（不是删断言）。
const headerSource = await readSource('../src/features/graph/GraphCanvas/nodes/shared/nodeHeader.tsx')
assert.ok(
  headerSource.includes("fontSize: '1.08em'") && headerSource.includes('size="1.08em"'),
  '表情渲染仍是容器 1.08em × 字形 1.08em（与 EMOJI_WIDTH_EM 同源）',
)
const scaleSource = await readSource('../src/domain/style/nodeDecorationScale.ts')
assert.ok(scaleSource.includes('EMOJI_CONTAINER_EM') && scaleSource.includes('EMOJI_GLYPH_EM'),
  '表情占位系数必须由同一对渲染常量派生，禁止另写一套')

console.log('NODE_DECORATION_SCALE_VERIFIED')
