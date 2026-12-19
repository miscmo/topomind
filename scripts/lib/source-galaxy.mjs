/**
 * 模块星系读取器（门禁专用）。
 *
 * 背景：大文件拆分后，门禁脚本原本对「单个文件全文」的静态断言（`src.includes(...)`、
 * `slice(indexOf(...), indexOf(...))`）若不跟随拆分件就会假红。约定：拆分出的伴生模块
 * 放在与入口同目录的 `<文件名>.parts/`（如 `AgentPanel.tsx` → `AgentPanel.parts/*.tsx`）。
 * 读取入口时自动拼接「入口 + parts 目录下全部源码（按路径排序）」，未拆分时行为等于单文件读取。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/

/** 入口绝对路径 → 需要拼接的伴生模块列表（不含入口本身）。 */
export function listGalaxyParts(entryAbs) {
  const dir = path.dirname(entryAbs)
  const stem = path.basename(entryAbs).replace(SOURCE_EXT, '')
  const partsDir = path.join(dir, `${stem}.parts`)
  if (!fs.existsSync(partsDir)) return []
  const out = []
  const walk = (current) => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (SOURCE_EXT.test(entry.name)) out.push(full)
    }
  }
  walk(partsDir)
  return out
}

/** 某路径是否属于入口的伴生 parts 模块（供门禁把「契约本体」的豁免范围扩到拆分件）。 */
export function isGalaxyPart(entryAbs, candidateAbs) {
  const partsDir = `${path.join(path.dirname(entryAbs), `${path.basename(entryAbs).replace(SOURCE_EXT, '')}.parts`)}${path.sep}`
  return candidateAbs.startsWith(partsDir)
}

/** 读取模块星系文本：入口在前，parts 模块按路径排序在后，以换行连接。 */
export function readGalaxyText(input) {
  const abs = input instanceof URL ? fileURLToPath(input) : path.resolve(input)
  const files = [abs, ...listGalaxyParts(abs)]
  return files.map((file) => fs.readFileSync(file, 'utf8')).join('\n')
}
