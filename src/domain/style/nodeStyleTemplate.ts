/**
 * 节点样式模板库：全局唯一的外观真源（2026-12-09 模板化改造 P1）。
 *
 * 设计铁律：
 * 1. 节点不再保存散装外观，只保存 templateId；模板存 10 项外观快照，改模板即改所有引用节点。
 * 2. 横向 / 竖向、显示标题是节点级排版配置，**不进模板**（见 planNodeStyleTemplateMigration）。
 * 3. 模板库存工作区 _config.json，跨房间 / 跨知识库共用；预设可编辑 / 重命名 / 删除 / 恢复。
 * 4. 存量迁移模板的 id 由外观签名确定性派生（FNV-1a），天然跨房间去重、天然幂等。
 * 5. 本模块零 React / 零浏览器全局，可被 Node 侧的专项验收脚本直接 bundle 运行。
 */
import type { DefaultNodeStyle } from './styleTypes.ts'
import { STYLE_CONFIG_DEFAULTS } from './styleDefaults.ts'
import { normalizeDefaultNodeStyle } from './normalizeStyleConfig.ts'
import {
  NODE_STYLE_THEME_COLOR,
  applyLegacyNodeStyleColorUpgrade,
  type NodeStyleColorUpgradeMap,
} from './nodeStyleColors.ts'

/** 模板只管这 10 项外观；顺序固定，用作迁移去重的稳定签名（新键一律追加末尾）。 */
export const NODE_APPEARANCE_KEYS = [
  'headerFontSize',
  'bodyFontSize',
  'headerColor',
  'headerBackgroundColor',
  'headerFontWeight',
  'headerFontStyle',
  'borderColor',
  'borderWidth',
  'borderRadius',
  // 【2026-12-10】标题文字对齐：模板级外观，渲染时只对横向标题栏生效。
  'headerTextAlign',
] as const

export type NodeAppearanceKey = (typeof NODE_APPEARANCE_KEYS)[number]

/** 节点级排版配置（不属于模板，迁移时必须原样保留）。 */
export interface NodeLevelLayout {
  showNodeTitle?: boolean
  titleLayout?: 'horizontal' | 'vertical'
}

export interface NodeStyleTemplate {
  id: string
  name: string
  style: DefaultNodeStyle
  /** 内置预设来源；用于「恢复预设」，用户自建模板无此字段 */
  builtinId?: string
}

export interface NodeStyleTemplateLibrary {
  /** 2 = 颜色语义引用版（2026-12-21 深色适配）；读回 1/缺省时自动升级内置预设的旧字面色。 */
  version: 2
  templates: NodeStyleTemplate[]
  /** 新建节点 / 无自定义样式节点 / 模板被删时的回落目标 */
  defaultTemplateId: string
}

/**
 * 内置预设的颜色策略：
 *  - 中性预设（清爽 / 极简）跟随主题语义变量，深色主题下自动适配（「清爽」用 'theme'
 *    哨兵，「极简」显式绑定变量表达「标题区与卡片同底、只靠边框区分」）；
 *  - 彩色预设（蓝调 / 高对比 / 暖纸）保留固定配色：它们是用户主动选择的彩条样式，
 *    配色自身自洽且深浅色下都可读；设置页每个颜色字段都提供「跟随主题」随时改回。
 */
export const NODE_STYLE_TEMPLATE_PRESETS: readonly NodeStyleTemplate[] = [
  {
    id: 'preset-clean',
    name: '清爽',
    builtinId: 'preset-clean',
    style: {
      headerFontSize: 11, bodyFontSize: 12,
      headerColor: NODE_STYLE_THEME_COLOR, headerBackgroundColor: NODE_STYLE_THEME_COLOR,
      headerFontWeight: 'normal',       headerFontStyle: 'normal',
      headerTextAlign: 'center',
      borderColor: NODE_STYLE_THEME_COLOR, borderWidth: 1, borderRadius: 0,
    },
  },
  {
    id: 'preset-blue',
    name: '蓝调',
    builtinId: 'preset-blue',
    style: {
      headerFontSize: 12, bodyFontSize: 12,
      headerColor: '#1d4ed8', headerBackgroundColor: '#eff6ff',
      headerFontWeight: 'bold',       headerFontStyle: 'normal',
      headerTextAlign: 'center',
      borderColor: '#93c5fd', borderWidth: 1, borderRadius: 0,
    },
  },
  {
    id: 'preset-contrast',
    name: '高对比',
    builtinId: 'preset-contrast',
    style: {
      headerFontSize: 13, bodyFontSize: 12,
      headerColor: '#ffffff', headerBackgroundColor: '#0f172a',
      headerFontWeight: 'bold',       headerFontStyle: 'normal',
      headerTextAlign: 'center',
      borderColor: '#334155', borderWidth: 2, borderRadius: 0,
    },
  },
  {
    id: 'preset-warm',
    name: '暖纸',
    builtinId: 'preset-warm',
    style: {
      headerFontSize: 12, bodyFontSize: 12,
      headerColor: '#78350f', headerBackgroundColor: '#fffbeb',
      headerFontWeight: 'normal',       headerFontStyle: 'normal',
      headerTextAlign: 'center',
      borderColor: '#fcd34d', borderWidth: 1, borderRadius: 0,
    },
  },
  {
    id: 'preset-minimal',
    name: '极简',
    builtinId: 'preset-minimal',
    style: {
      headerFontSize: 11, bodyFontSize: 12,
      // 显式绑定语义变量：标题区与卡片同底色（不叠横条），标题用主文本色、边框比「清爽」重一档。
      headerColor: 'var(--color-text-primary)', headerBackgroundColor: 'var(--color-surface)',
      headerFontWeight: 'normal',       headerFontStyle: 'normal',
      headerTextAlign: 'center',
      borderColor: 'var(--color-border)', borderWidth: 1, borderRadius: 0,
    },
  },
]

export const DEFAULT_NODE_STYLE_TEMPLATE_ID = 'preset-clean'

const PRESET_IDS = new Set(NODE_STYLE_TEMPLATE_PRESETS.map((preset) => preset.id))

/**
 * 版本 1 内置预设里写死的浅色值 → 版本 2 的语义引用。
 * 仅在读回 version !== 2 的存量库且字段仍等于旧字面值时逐字段升级；
 * 用户改过的字段保持原样，升级后再写死同名 hex 不会被重复升级（版本已升到 2）。
 */
const LEGACY_PRESET_COLOR_UPGRADES: Record<string, NodeStyleColorUpgradeMap> = {
  'preset-clean': {
    headerColor: { legacy: '#475569', next: NODE_STYLE_THEME_COLOR },
    headerBackgroundColor: { legacy: '#f8fafc', next: NODE_STYLE_THEME_COLOR },
    borderColor: { legacy: '#e2e8f0', next: NODE_STYLE_THEME_COLOR },
  },
  'preset-minimal': {
    headerColor: { legacy: '#334155', next: 'var(--color-text-primary)' },
    headerBackgroundColor: { legacy: '#ffffff', next: 'var(--color-surface)' },
    borderColor: { legacy: '#cbd5e1', next: 'var(--color-border)' },
  },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** FNV-1a 32 位：稳定、零依赖、跨 Node / 渲染进程结果一致。 */
export function stableStyleHash(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export const NODE_STYLE_TEMPLATE_LIBRARY_VERSION = 2

export function cloneDefaultTemplateLibrary(): NodeStyleTemplateLibrary {
  return {
    version: NODE_STYLE_TEMPLATE_LIBRARY_VERSION,
    templates: NODE_STYLE_TEMPLATE_PRESETS.map((preset) => ({
      id: preset.id,
      name: preset.name,
      builtinId: preset.builtinId,
      style: { ...preset.style },
    })),
    defaultTemplateId: DEFAULT_NODE_STYLE_TEMPLATE_ID,
  }
}

/**
 * _config.json 读回边界：id / name 去重、style 归一化补齐 10 项、默认 id 必须有效。
 * 空库 = 首次启用模板化，补齐 5 个预设；用户删过的预设不会被悄悄补回来
 * （要找回必须显式走 restoreNodeStyleTemplatePreset）。
 * 版本 1 存量库的内置预设旧字面色在这里惰性升级为语义引用（幂等，见升级表）。
 */
export function normalizeNodeStyleTemplateLibrary(raw: unknown): NodeStyleTemplateLibrary {
  if (!isRecord(raw) || !Array.isArray(raw.templates) || raw.templates.length === 0) {
    return cloneDefaultTemplateLibrary()
  }
  const legacyUpgrade = raw.version !== NODE_STYLE_TEMPLATE_LIBRARY_VERSION
  const templates: NodeStyleTemplate[] = []
  const usedIds = new Set<string>()
  const usedNames = new Set<string>()
  for (const entry of raw.templates) {
    if (!isRecord(entry)) continue
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!id || usedIds.has(id)) continue
    const baseName = typeof entry.name === 'string' ? entry.name.trim() : ''
    let name = baseName || `模板 ${templates.length + 1}`
    if (usedNames.has(name)) {
      let suffix = 2
      while (usedNames.has(`${name} (${suffix})`)) suffix += 1
      name = `${name} (${suffix})`
    }
    usedIds.add(id)
    usedNames.add(name)
    const builtinId = typeof entry.builtinId === 'string' && PRESET_IDS.has(entry.builtinId)
      ? entry.builtinId
      : undefined
    const style = normalizeDefaultNodeStyle(entry.style)
    if (legacyUpgrade && builtinId) {
      applyLegacyNodeStyleColorUpgrade(style, LEGACY_PRESET_COLOR_UPGRADES[builtinId] ?? {})
    }
    const template: NodeStyleTemplate = { id, name, style }
    if (builtinId) template.builtinId = builtinId
    templates.push(template)
  }
  if (templates.length === 0) return cloneDefaultTemplateLibrary()

  const rawDefaultId = typeof raw.defaultTemplateId === 'string' ? raw.defaultTemplateId : ''
  const defaultTemplateId = usedIds.has(rawDefaultId)
    ? rawDefaultId
    : (usedIds.has(DEFAULT_NODE_STYLE_TEMPLATE_ID) ? DEFAULT_NODE_STYLE_TEMPLATE_ID : templates[0].id)
  return { version: NODE_STYLE_TEMPLATE_LIBRARY_VERSION, templates, defaultTemplateId }
}

/** 渲染 / 新建节点唯一解析入口：未知 id 一律回落默认模板，绝不返回 undefined。 */
export function resolveNodeStyleTemplate(
  library: NodeStyleTemplateLibrary,
  templateId: string | undefined | null,
): NodeStyleTemplate {
  const normalized = normalizeNodeStyleTemplateLibrary(library)
  const found = templateId
    ? normalized.templates.find((template) => template.id === templateId)
    : undefined
  if (found) return found
  const fallback = normalized.templates.find((template) => template.id === normalized.defaultTemplateId)
  return fallback ?? normalized.templates[0]
}

export function resolveNodeAppearance(
  library: NodeStyleTemplateLibrary,
  templateId: string | undefined | null,
): DefaultNodeStyle {
  return resolveNodeStyleTemplate(library, templateId).style
}

/**
 * 渲染热路径：库由 graphUiStore 保证已归一化，这里只做一次线性查找，
 * 不走 resolveNodeStyleTemplate 的整体 normalize（2000 节点时每个节点重归一化太贵）。
 */
export function lookupNodeAppearance(
  library: NodeStyleTemplateLibrary,
  templateId: string | undefined | null,
): DefaultNodeStyle | undefined {
  if (!templateId) return undefined
  const found = library.templates.find((template) => template.id === templateId)
  if (found) return found.style
  const fallback = library.templates.find((template) => template.id === library.defaultTemplateId)
  return (fallback ?? library.templates[0])?.style
}

/**
 * 节点渲染唯一外观解析入口（2026-12-09 模板化改造 P3）。
 *
 * - 节点持有 templateId → 外观一律听模板，**不再读取节点上的散装外观快照**。
 *   模板被删 / id 失效时回落默认模板，绝不返回 undefined。
 * - 尚无 templateId 的节点 → 节点自己散装的外观键仍优先（老档零跳变），**缺项
 *   一律跟随默认模板**。UI 口径（「选中节点」当前模板、模板设置页影响节点数）都是
 *   `templateId ?? library.defaultTemplateId`，渲染必须与它一致，否则会出现
 *   「面板显示清爽、改清爽却不生效」（2026-12-10 实测 2198 节点中 1593 个未绑定）。
 * - 节点级排版（showNodeTitle / titleLayout）不在此返回，仍由节点自己持有。
 */
export function resolveNodeAppearanceForNode(
  library: NodeStyleTemplateLibrary,
  node: { templateId?: string | null; nodeStyle?: object | null },
  fallback: DefaultNodeStyle = STYLE_CONFIG_DEFAULTS.defaultNodeStyle,
): DefaultNodeStyle {
  if (typeof node.templateId === 'string' && node.templateId.length > 0) {
    return lookupNodeAppearance(library, node.templateId)
      ?? resolveNodeAppearance(library, node.templateId)
  }
  const legacy = (node.nodeStyle ?? {}) as Record<string, unknown>
  const picked: Record<string, unknown> = {}
  for (const key of NODE_APPEARANCE_KEYS) {
    if (legacy[key] !== undefined) picked[key] = legacy[key]
  }
  // 【2026-12-10 口径对齐】未绑定模板的节点，UI 一律按「跟随默认模板」显示，
  // 渲染却长期拿全局 defaultNodeStyle 兜底：改默认模板（标题对齐 / 边框色 / 字号）
  // 对这批节点完全不生效，而面板仍显示「清爽」。这里把补齐基底换成默认模板：
  // 节点自己散装的外观键仍优先（老档零跳变），缺项听默认模板。
  // fallback 只在模板库异常 / 为空时兜底，仍是同一份 DefaultNodeStyle。
  const base = lookupNodeAppearance(library, library.defaultTemplateId) ?? fallback
  return normalizeDefaultNodeStyle({ ...base, ...picked })
}

// ---------------- 模板库变更（供画布设置 UI 调用，全部为纯函数） ----------------

export type TemplateMutationResult =
  | { ok: true; library: NodeStyleTemplateLibrary; templateId: string }
  | { ok: false; error: string }

function findTemplate(library: NodeStyleTemplateLibrary, id: string): NodeStyleTemplate | undefined {
  return library.templates.find((template) => template.id === id)
}

function uniqueName(library: NodeStyleTemplateLibrary, name: string, excludeId?: string): string | null {
  const trimmed = name.trim()
  if (!trimmed) return null
  const taken = new Set(
    library.templates.filter((template) => template.id !== excludeId).map((template) => template.name),
  )
  if (!taken.has(trimmed)) return trimmed
  return null
}

/** 新建模板：id 由调用方传入（可用时间戳 / uuid），保证纯函数可测；禁止重名。 */
export function createNodeStyleTemplate(
  library: NodeStyleTemplateLibrary,
  input: { id: string; name: string; style?: Partial<DefaultNodeStyle>; builtinId?: string },
): TemplateMutationResult {
  const normalized = normalizeNodeStyleTemplateLibrary(library)
  const name = uniqueName(normalized, input.name)
  if (!name) return { ok: false, error: '模板名称不能为空或重复' }
  const id = input.id.trim()
  if (!id || findTemplate(normalized, id)) return { ok: false, error: '模板 id 无效或重复' }
  const template: NodeStyleTemplate = {
    id,
    name,
    style: normalizeDefaultNodeStyle({ ...STYLE_CONFIG_DEFAULTS.defaultNodeStyle, ...input.style }),
  }
  if (input.builtinId && PRESET_IDS.has(input.builtinId)) template.builtinId = input.builtinId
  return {
    ok: true,
    library: { ...normalized, templates: [...normalized.templates, template] },
    templateId: id,
  }
}

export function renameNodeStyleTemplate(
  library: NodeStyleTemplateLibrary,
  id: string,
  name: string,
): TemplateMutationResult {
  const normalized = normalizeNodeStyleTemplateLibrary(library)
  if (!findTemplate(normalized, id)) return { ok: false, error: '模板不存在' }
  const nextName = uniqueName(normalized, name, id)
  if (!nextName) return { ok: false, error: '模板名称不能为空或重复' }
  return {
    ok: true,
    templateId: id,
    library: {
      ...normalized,
      templates: normalized.templates.map((template) => (
        template.id === id ? { ...template, name: nextName } : template
      )),
    },
  }
}

export function updateNodeStyleTemplateStyle(
  library: NodeStyleTemplateLibrary,
  id: string,
  patch: Partial<DefaultNodeStyle>,
): TemplateMutationResult {
  const normalized = normalizeNodeStyleTemplateLibrary(library)
  const current = findTemplate(normalized, id)
  if (!current) return { ok: false, error: '模板不存在' }
  return {
    ok: true,
    templateId: id,
    library: {
      ...normalized,
      templates: normalized.templates.map((template) => (
        template.id === id
          ? { ...template, style: normalizeDefaultNodeStyle({ ...template.style, ...patch }) }
          : template
      )),
    },
  }
}

export function setDefaultNodeStyleTemplate(
  library: NodeStyleTemplateLibrary,
  id: string,
): TemplateMutationResult {
  const normalized = normalizeNodeStyleTemplateLibrary(library)
  if (!findTemplate(normalized, id)) return { ok: false, error: '模板不存在' }
  return { ok: true, templateId: id, library: { ...normalized, defaultTemplateId: id } }
}

/** 禁止删默认模板；返回库（调用方负责把引用该模板的节点回落到 defaultTemplateId）。 */
export function deleteNodeStyleTemplate(
  library: NodeStyleTemplateLibrary,
  id: string,
): TemplateMutationResult {
  const normalized = normalizeNodeStyleTemplateLibrary(library)
  if (!findTemplate(normalized, id)) return { ok: false, error: '模板不存在' }
  if (normalized.defaultTemplateId === id) return { ok: false, error: '默认模板不可删除' }
  return {
    ok: true,
    templateId: id,
    library: {
      ...normalized,
      templates: normalized.templates.filter((template) => template.id !== id),
    },
  }
}

/** 恢复预设：被删的重新加入，被改过的还原为预设原值（名称冲突自动加序号）。 */
export function restoreNodeStyleTemplatePreset(
  library: NodeStyleTemplateLibrary,
  builtinId: string,
): TemplateMutationResult {
  const preset = NODE_STYLE_TEMPLATE_PRESETS.find((item) => item.id === builtinId)
  if (!preset) return { ok: false, error: '未知预设' }
  const normalized = normalizeNodeStyleTemplateLibrary(library)
  const existing = findTemplate(normalized, preset.id)
  if (!existing) {
    let name = preset.name
    if (normalized.templates.some((template) => template.name === name)) {
      let suffix = 2
      while (normalized.templates.some((template) => template.name === `${name} (${suffix})`)) suffix += 1
      name = `${name} (${suffix})`
    }
    // id 已被同名用户模板占用时，用带后缀的新 id，绝不覆盖用户数据。
    let id = preset.id
    let suffix = 2
    while (findTemplate(normalized, id)) { id = `${preset.id}-${suffix}`; suffix += 1 }
    return {
      ok: true,
      templateId: id,
      library: {
        ...normalized,
        templates: [...normalized.templates, {
          id, name, builtinId: preset.id, style: { ...preset.style },
        }],
      },
    }
  }
  return {
    ok: true,
    templateId: existing.id,
    library: {
      ...normalized,
      templates: normalized.templates.map((template) => (
        template.id === existing.id
          ? { ...template, builtinId: preset.id, name: uniqueName(normalized, preset.name, existing.id) ?? template.name, style: { ...preset.style } }
          : template
      )),
    },
  }
}

// ---------------- 存量 nodeStyle → 模板 惰性迁移 ----------------

export interface MigrationNodeInput {
  id: string
  templateId?: string | null
  /** 老档散装样式（10 项外观 + 2 项节点级排版），只读 */
  nodeStyle?: Record<string, unknown> | null
}

export interface MigrationAssignment {
  templateId: string
  /**
   * 清掉 10 项外观后的节点级排版；undefined 表示整个 nodeStyle 字段可以删除。
   * P1 首载迁移只写 templateId、保留旧快照（渲染真源此时还没切换，避免外观跳变）；
   * P4 删旧入口时再用它惰性清理磁盘残留，天然幂等。
   */
  strippedStyle?: NodeLevelLayout
}

export interface NodeStyleTemplateMigrationPlan {
  library: NodeStyleTemplateLibrary
  assignments: Record<string, MigrationAssignment>
  addedTemplateCount: number
  /** 本次需要改写的节点数（= 需要落盘） */
  migratedNodeCount: number
}

/**
 * 从老档散装 nodeStyle 里剥掉 10 项外观，只留节点级排版。
 * 供 P4 惰性清理磁盘残留调用；undefined = 整个字段可删。
 */
export function stripLegacyNodeAppearance(
  style: Record<string, unknown> | null | undefined,
): NodeLevelLayout | undefined {
  if (!style) return undefined
  const next: NodeLevelLayout = {}
  if (typeof style.showNodeTitle === 'boolean') next.showNodeTitle = style.showNodeTitle
  if (style.titleLayout === 'horizontal' || style.titleLayout === 'vertical') next.titleLayout = style.titleLayout
  return Object.keys(next).length > 0 ? next : undefined
}

export interface LegacyAppearanceCleanupPlan {
  /** nodeId → 清理后的节点级排版；null 表示整个 nodeStyle 字段可以删除 */
  assignments: Record<string, NodeLevelLayout | null>
  cleanedNodeCount: number
}

/**
 * P4 惰性清理：只处理**已经持有 templateId** 且 nodeStyle 里仍残留 10 项外观键的节点。
 *
 * 硬约束（丢一条都会让老档外观跳变）：
 *  - 没有 templateId 的节点一律跳过：它们还靠 legacy 规则（defaultNodeStyle + nodeStyle）
 *    渲染，删掉外观键会直接改变画面。P1 迁移失败 / 尚未迁移的档属于这一类。
 *  - 只删 10 项外观键，showNodeTitle / titleLayout 这两个节点级排版原样保留。
 *  - 清理后不再含任何外观键 → 下次加载命中不到，天然幂等，不做全库扫描。
 */
export function planLegacyAppearanceCleanup(
  nodes: MigrationNodeInput[],
): LegacyAppearanceCleanupPlan {
  const assignments: Record<string, NodeLevelLayout | null> = {}
  for (const node of nodes) {
    if (!node.id || !node.templateId) continue
    const style = node.nodeStyle
    if (!style || !NODE_APPEARANCE_KEYS.some((key) => style[key] !== undefined)) continue
    const stripped = stripLegacyNodeAppearance(style)
    assignments[node.id] = stripped ?? null
  }
  return { assignments, cleanedNodeCount: Object.keys(assignments).length }
}

function pickAppearance(style: Record<string, unknown> | null | undefined): Partial<DefaultNodeStyle> | null {
  if (!style) return null
  const picked: Record<string, unknown> = {}
  for (const key of NODE_APPEARANCE_KEYS) {
    if (style[key] !== undefined) picked[key] = style[key]
  }
  return Object.keys(picked).length > 0 ? picked as Partial<DefaultNodeStyle> : null
}

function appearanceSignature(style: DefaultNodeStyle): string {
  return JSON.stringify(NODE_APPEARANCE_KEYS.map((key) => style[key]))
}

/**
 * 房间首载惰性迁移：按外观 10 项组合去重生成迁移模板，节点改写为引用。
 *
 * - 已有 templateId 的节点直接跳过 → 天然幂等，不做全库扫描。
 * - 完全没有外观字段的节点不写盘（运行时回落默认模板）。
 * - 迁移模板 id = `migrate-<外观签名 hash>`，跨房间同款样式自动共用一套。
 * - 外观完全不变：缺项按当前 defaultNodeStyle 补齐，与迁移前渲染的回落规则一致。
 * - 节点级排版（显示标题 / 横竖向）原样保留，不进模板。
 */
export function planNodeStyleTemplateMigration(
  libraryRaw: NodeStyleTemplateLibrary,
  nodes: MigrationNodeInput[],
  baseStyle: DefaultNodeStyle,
): NodeStyleTemplateMigrationPlan {
  const library = normalizeNodeStyleTemplateLibrary(libraryRaw)
  const templates = [...library.templates]
  const byId = new Map(templates.map((template) => [template.id, template]))
  const assignments: Record<string, MigrationAssignment> = {}
  let addedTemplateCount = 0
  let migrationIndex = templates.filter((template) => template.id.startsWith('migrate-')).length

  for (const node of nodes) {
    if (!node.id || node.templateId) continue
    const appearance = pickAppearance(node.nodeStyle)
    if (!appearance) continue
    const style = normalizeDefaultNodeStyle({ ...baseStyle, ...appearance })
    const id = `migrate-${stableStyleHash(appearanceSignature(style))}`
    if (!byId.has(id)) {
      migrationIndex += 1
      const template: NodeStyleTemplate = { id, name: `迁移样式 ${migrationIndex}`, style }
      templates.push(template)
      byId.set(id, template)
      addedTemplateCount += 1
    }
    assignments[node.id] = {
      templateId: id,
      strippedStyle: stripLegacyNodeAppearance(node.nodeStyle),
    }
  }

  return {
    library: { ...library, templates },
    assignments,
    addedTemplateCount,
    migratedNodeCount: Object.keys(assignments).length,
  }
}
