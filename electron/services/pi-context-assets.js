/**
 * Phase 3 §5.6：Instructions / Skills 受控资产读取（优先复用 pi 官方组件）。
 *
 * 设计边界（docs/design/agent-runtime-v2.md §5.6 / §9 D7）：
 *  - 指令：复用官方 `loadProjectContextFiles({cwd, agentDir})` 的候选文件名表
 *    （AGENTS.override.md / AGENTS.md / AGENTS.MD / CLAUDE.md / CLAUDE.MD）与 BOM 清理，
 *    但**只保留 workDir 与 agentDir 直属文件**，不继承祖先目录指令（受控路径边界）；
 *    工作区级（workDir/AGENTS.md）优先于用户级（agentDir/AGENTS.md）；
 *  - 技能：复用官方 `loadSkills({cwd, agentDir, skillPaths, includeDefaults:false})`
 *    做发现、frontmatter 校验与同名先发现者胜（skillPaths 顺序 = 工作区级在前 →
 *    同名工作区覆盖用户级）；受控目录只有 `<workDir>/.topomind/ai/skills` 与
 *    `<agentDir>/skills`，不开 `~/.agents` / `.pi` 自动发现；
 *  - 正文读取：复用官方 `stripFrontmatter` 去掉 frontmatter 后返回正文；附属资源
 *    只允许技能目录内的文本文件（拒绝绝对路径 / `..` / symlink 逃逸 / 二进制）；
 *  - 纯函数 + node fs，不 import electron / React，可被门禁脚本用官方 SDK 真跑。
 *
 * 返回值均为普通 JSON 可序列化对象（IPC 直传；绝不回传密钥 / 会话正文）。
 */

import nodeFs from 'node:fs'
import nodePath from 'node:path'

/** 资产上限：指令与预算口径对齐（workspace_instructions 4000 tokens ≈ 8000 字符）。 */
export const ASSET_LIMITS = Object.freeze({
  maxInstructionChars: 8000,
  maxSkillContentChars: 9000,
  maxSkillResourceChars: 9000,
  maxSkillResourceBytes: 256 * 1024,
  maxSkillResources: 40,
})

/** FNV-1a 32 位指纹（8 位 hex）：只做版本哈希进 manifest，不作安全用途。 */
export function fingerprintText(text) {
  const value = String(text ?? '')
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * 受控资产目录：工作区级随工作区走，用户级随 agentDir 走（与 pi 官方约定一致）。
 * @param {string} [workDir]
 * @param {string} [agentDir]
 */
export function resolveAssetDirs(workDir, agentDir) {
  const work = nodePath.resolve(String(workDir || '.'))
  const agent = nodePath.resolve(String(agentDir || '.'))
  return {
    workDir: work,
    agentDir: agent,
    workspaceSkillsDir: nodePath.join(work, '.topomind', 'ai', 'skills'),
    userSkillsDir: nodePath.join(agent, 'skills'),
    userInstructionsPath: nodePath.join(agent, 'AGENTS.md'),
  }
}

/** @param {string} dir @param {string} target */
function isPathWithin(dir, target) {
  const base = nodePath.resolve(dir)
  const candidate = nodePath.resolve(target)
  return candidate === base || candidate.startsWith(`${base}${nodePath.sep}`)
}

/** @param {unknown} value */
function shortString(value, max) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text.length > max ? text.slice(0, max) : text
}

/**
 * 读取工作区 + 用户级指令。
 * @param {any} sdk
 * @param {{ workDir?: string, agentDir?: string }} options
 */
export function loadInstructions(sdk, options) {
  const dirs = resolveAssetDirs(options?.workDir, options?.agentDir)
  /** @type {{ path: string, content: string }[]} */
  let discovered = []
  try {
    if (typeof sdk?.loadProjectContextFiles === 'function') {
      const files = sdk.loadProjectContextFiles({ cwd: dirs.workDir, agentDir: dirs.agentDir })
      discovered = Array.isArray(files) ? files : []
    }
  } catch {
    discovered = []
  }
  /** @param {'workspace' | 'user'} scope @param {string} dir */
  const pick = (scope, dir) => {
    for (const file of discovered) {
      if (!file || typeof file.path !== 'string') continue
      if (nodePath.dirname(nodePath.resolve(file.path)) !== dir) continue
      const content = String(file.content ?? '').trim()
      if (!content) continue
      return { scope, filePath: file.path, fileName: nodePath.basename(file.path), content }
    }
    return null
  }
  const workspace = pick('workspace', dirs.workDir)
  const user = dirs.agentDir !== dirs.workDir ? pick('user', dirs.agentDir) : null

  /** @type {string[]} */
  const sections = []
  /** @type {{ scope: 'workspace' | 'user', fileName: string, chars: number }[]} */
  const files = []
  if (workspace) {
    sections.push(`## 工作区指令（${workspace.fileName}）\n${workspace.content}`)
    files.push({ scope: 'workspace', fileName: workspace.fileName, chars: workspace.content.length })
  }
  if (user) {
    sections.push(`## 用户全局指令\n${user.content}`)
    files.push({ scope: 'user', fileName: user.fileName, chars: user.content.length })
  }
  const rawText = sections.join('\n\n')
  let text = rawText
  let truncated = false
  if (rawText.length > ASSET_LIMITS.maxInstructionChars) {
    truncated = true
    text = `${rawText.slice(0, ASSET_LIMITS.maxInstructionChars)}\n…（指令过长，已截断）`
  }
  const hash = fingerprintText(`${rawText}\u0000${files.map((item) => `${item.scope}:${item.fileName}`).join('|')}`)
  return {
    text,
    hash,
    workspaceText: workspace?.content ?? '',
    userText: user?.content ?? '',
    files,
    truncated,
  }
}

/**
 * 解析技能 frontmatter 的自定义扩展字段（官方 spec 允许 unknown key）：
 *  - `trigger` / `triggers`：触发词（字符串或字符串数组，数组按「、」连接）；
 *  - `allowed-tools`：技能声明的工具子集（字符串或数组；v1 仅随正文回传给模型，不硬裁剪）。
 * @param {any} sdk
 * @param {string} filePath
 */
function readSkillFrontmatter(sdk, filePath) {
  try {
    const raw = nodeFs.readFileSync(filePath, 'utf8')
    if (typeof sdk?.parseFrontmatter !== 'function') return {}
    const parsed = sdk.parseFrontmatter(raw)
    return parsed && typeof parsed.frontmatter === 'object' && parsed.frontmatter ? parsed.frontmatter : {}
  } catch {
    return {}
  }
}

/** @param {unknown} raw */
function normalizeTrigger(raw) {
  if (typeof raw === 'string') return shortString(raw, 120)
  if (Array.isArray(raw)) {
    return raw
      .filter((item) => typeof item === 'string' && item.trim())
      .map((item) => item.trim())
      .join('、')
      .slice(0, 120)
  }
  return ''
}

/** @param {unknown} raw */
function normalizeToolList(raw) {
  const items = typeof raw === 'string'
    ? raw.split(/[,\s]+/)
    : (Array.isArray(raw) ? raw : [])
  const out = []
  for (const item of items) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!id || out.includes(id)) continue
    out.push(id.slice(0, 64))
    if (out.length >= 16) break
  }
  return out
}

/**
 * 加载受控技能注册表。
 *
 * 同名覆盖：官方 `loadSkills` 对先发现的技能先入表，后发现的同名技能记 collision
 * 诊断并丢弃；因此 `skillPaths` 顺序决定覆盖关系 —— 工作区级在前，同名覆盖用户级。
 *
 * @param {any} sdk
 * @param {{ workDir?: string, agentDir?: string }} options
 */
export function loadSkillRegistry(sdk, options) {
  const dirs = resolveAssetDirs(options?.workDir, options?.agentDir)
  const skillPaths = [dirs.workspaceSkillsDir, dirs.userSkillsDir]
  /** @type {{ skills?: any[], diagnostics?: any[] }} */
  let loaded = { skills: [], diagnostics: [] }
  try {
    if (typeof sdk?.loadSkills === 'function') {
      loaded = sdk.loadSkills({
        cwd: dirs.workDir,
        agentDir: dirs.agentDir,
        skillPaths,
        includeDefaults: false,
      }) || loaded
    }
  } catch {
    loaded = { skills: [], diagnostics: [] }
  }
  const rawSkills = Array.isArray(loaded.skills) ? loaded.skills : []
  /** @type {Array<{ name: string, description: string, trigger: string, scope: 'workspace' | 'user', disableModelInvocation: boolean, allowedTools: string[], filePath: string, baseDir: string }>} */
  const skills = []
  for (const raw of rawSkills) {
    if (!raw || typeof raw.filePath !== 'string') continue
    const spec = readSkillFrontmatter(sdk, raw.filePath)
    const scope = isPathWithin(dirs.workspaceSkillsDir, raw.filePath) ? 'workspace' : 'user'
    skills.push({
      name: shortString(raw.name, 64),
      description: shortString(raw.description, 1024),
      trigger: normalizeTrigger(spec.trigger ?? spec.triggers),
      scope,
      disableModelInvocation: raw.disableModelInvocation === true,
      allowedTools: normalizeToolList(spec['allowed-tools'] ?? spec.allowedTools),
      filePath: raw.filePath,
      baseDir: typeof raw.baseDir === 'string' ? raw.baseDir : nodePath.dirname(raw.filePath),
    })
  }
  const diagnostics = (Array.isArray(loaded.diagnostics) ? loaded.diagnostics : []).slice(0, 40).map((item) => ({
    type: shortString(item?.type, 20) || 'warning',
    message: shortString(item?.message, 200),
    ...(typeof item?.path === 'string' ? { path: item.path } : {}),
  }))
  return { skills, diagnostics }
}

/** @param {string} baseDir */
function listSkillResources(baseDir) {
  /** @type {string[]} */
  const out = []
  const root = nodePath.resolve(baseDir)
  const walk = (dir, depth) => {
    if (depth > 3 || out.length >= ASSET_LIMITS.maxSkillResources) return
    let entries
    try {
      entries = nodeFs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= ASSET_LIMITS.maxSkillResources) return
      if (!entry || typeof entry.name !== 'string' || entry.name.startsWith('.')) continue
      const full = nodePath.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue
        walk(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      const rel = nodePath.relative(root, full).split(nodePath.sep).join('/')
      if (!rel || rel === 'SKILL.md') continue
      out.push(rel)
    }
  }
  walk(root, 0)
  return out
}

/** @param {string} text @param {number} max */
function clipText(text, max) {
  if (text.length <= max) return { content: text, truncated: false }
  return { content: `${text.slice(0, max)}…（内容过长，已截断）`, truncated: true }
}

/**
 * 读取技能正文或在技能目录内读取附属资源。
 * @param {any} sdk
 * @param {readonly any[]} skills `loadSkillRegistry` 产出的技能记录
 * @param {unknown} rawName
 * @param {unknown} [rawResourcePath]
 * @param {readonly string[]} [allowedRoots] 受控技能目录根（realpath 后必须包含技能文件 / 资源）；
 *   生产调用由 pi-agent-host 传入 workspace / user 两个技能目录，缺省只校验技能自身目录。
 */
export function readSkillAsset(sdk, skills, rawName, rawResourcePath, allowedRoots) {
  const name = shortString(rawName, 64)
  if (!name || !/^[a-z0-9-]+$/.test(name)) {
    return { ok: false, code: 'skill_invalid_name', message: '技能名不合法（仅小写字母、数字与连字符）' }
  }
  const list = Array.isArray(skills) ? skills : []
  const skill = list.find((item) => item && item.name === name)
  if (!skill || typeof skill.filePath !== 'string') {
    return { ok: false, code: 'skill_not_found', message: `未找到技能：${name}` }
  }
  const meta = {
    name: skill.name,
    scope: skill.scope,
    description: skill.description,
    ...(Array.isArray(skill.allowedTools) && skill.allowedTools.length > 0 ? { allowedTools: [...skill.allowedTools] } : {}),
  }
  const resourcePath = shortString(rawResourcePath, 256)
  const base = nodePath.resolve(typeof skill.baseDir === 'string' && skill.baseDir ? skill.baseDir : nodePath.dirname(skill.filePath))
  const roots = (Array.isArray(allowedRoots) ? allowedRoots : [])
    .map((dir) => {
      try {
        return nodeFs.realpathSync(nodePath.resolve(String(dir)))
      } catch {
        return ''
      }
    })
    .filter(Boolean)
  const withinRoots = (realPath) => roots.length === 0 || roots.some((root) => isPathWithin(root, realPath))

  if (!resourcePath) {
    try {
      const realBase = nodeFs.realpathSync(base)
      const realFile = nodeFs.realpathSync(skill.filePath)
      if (!isPathWithin(realBase, realFile) || realFile === realBase) {
        return { ok: false, code: 'skill_resource_invalid', message: '技能正文越出技能目录' }
      }
      // 正文同样必须落在受控技能目录内：仓库里的 SKILL.md / 技能目录可能是逃逸 symlink。
      if (!withinRoots(realFile)) {
        return { ok: false, code: 'skill_resource_invalid', message: '技能文件越出受控技能目录' }
      }
      const raw = nodeFs.readFileSync(realFile, 'utf8')
      const body = typeof sdk?.stripFrontmatter === 'function' ? sdk.stripFrontmatter(raw) : raw
      const clipped = clipText(String(body ?? '').trim(), ASSET_LIMITS.maxSkillContentChars)
      return { ok: true, ...meta, content: clipped.content, truncated: clipped.truncated, resources: listSkillResources(realBase) }
    } catch {
      return { ok: false, code: 'skill_read_failed', message: `技能正文读取失败：${name}` }
    }
  }

  // 附属资源：只允许技能目录内的相对路径（拒绝绝对路径 / .. / symlink 逃逸 / 非文本）。
  if (/^[A-Za-z]:/.test(resourcePath) || resourcePath.startsWith('/') || resourcePath.startsWith('\\')) {
    return { ok: false, code: 'skill_resource_invalid', message: '资源路径必须是技能目录内的相对路径' }
  }
  const target = nodePath.resolve(base, resourcePath)
  if (!isPathWithin(base, target) || target === base) {
    return { ok: false, code: 'skill_resource_invalid', message: '资源路径越出技能目录' }
  }
  try {
    const realBase = nodeFs.realpathSync(base)
    const realTarget = nodeFs.realpathSync(target)
    if (!isPathWithin(realBase, realTarget) || realTarget === realBase) {
      return { ok: false, code: 'skill_resource_invalid', message: '资源路径越出技能目录' }
    }
    if (!withinRoots(realTarget)) {
      return { ok: false, code: 'skill_resource_invalid', message: '资源路径越出受控技能目录' }
    }
    const stat = nodeFs.statSync(realTarget)
    if (!stat.isFile()) return { ok: false, code: 'skill_resource_invalid', message: '资源不是文件' }
    if (stat.size > ASSET_LIMITS.maxSkillResourceBytes) {
      return { ok: false, code: 'skill_resource_too_large', message: '资源文件过大，无法作为文本读取' }
    }
    const raw = nodeFs.readFileSync(realTarget, 'utf8')
    if (raw.includes('\u0000')) return { ok: false, code: 'skill_resource_invalid', message: '二进制资源不支持读取' }
    const clipped = clipText(raw.trim(), ASSET_LIMITS.maxSkillResourceChars)
    return { ok: true, ...meta, path: resourcePath, content: clipped.content, truncated: clipped.truncated }
  } catch {
    return { ok: false, code: 'skill_resource_not_found', message: `未找到资源：${resourcePath}` }
  }
}

/**
 * 写入用户级全局指令（`<agentDir>/AGENTS.md`）：原子写（临时文件 + rename），
 * 空内容写空文件（等同未配置）。工作区级指令仍由用户在 `<workDir>/AGENTS.md` 自行维护。
 * @param {string} agentDir
 * @param {unknown} text
 */
export function writeUserInstructions(agentDir, text) {
  const dir = nodePath.resolve(String(agentDir || ''))
  if (!agentDir || !dir) return { ok: false, code: 'instructions_dir_unavailable', message: '用户配置目录不可用' }
  try {
    nodeFs.mkdirSync(dir, { recursive: true })
    const raw = typeof text === 'string' ? text.replace(/\r\n/g, '\n') : ''
    const value = raw.length > ASSET_LIMITS.maxInstructionChars ? raw.slice(0, ASSET_LIMITS.maxInstructionChars) : raw
    const filePath = nodePath.join(dir, 'AGENTS.md')
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}`
    nodeFs.writeFileSync(tmp, value, 'utf8')
    nodeFs.renameSync(tmp, filePath)
    return { ok: true, chars: value.length, truncated: raw.length > value.length }
  } catch (error) {
    return { ok: false, code: 'instructions_write_failed', message: String(error?.message ?? '保存失败') }
  }
}
