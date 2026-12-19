/**
 * 主进程源码聚合读取器（静态门禁专用）。
 *
 * 背景：electron/main.js 只保留启动编排，按域拆到 electron/app/* 与 electron/ipc/*。
 * 静态门禁若仍只读 main.js，正向断言会找不到 handler（假红），负向断言更危险——
 * 读到的源码为空，`!includes(...)` 恒真（假绿）。因此针对「主进程源码」的断言统一
 * 经这里聚合读取，口径与 package.json 的 main 入口 + 拆分目录保持一致。
 *
 * 注意：聚合范围只含入口与主进程外壳（main.js / app/ / ipc/），不含 electron/services、
 * electron/db 等服务模块——那些模块有各自的门禁，混进来会让「主进程不得硬编码扩展名」
 * 之类的负向断言命中服务层真源而误报。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 拆分后的主进程外壳目录（相对 electron/）。 */
const MAIN_SHELL_DIRS = ['app', 'ipc']

function walkJsFiles(dir, out) {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkJsFiles(full, out)
    else if (entry.name.endsWith('.js')) out.push(full)
  }
}

/** 主进程入口 + electron/app/** + electron/ipc/** 的绝对路径列表（确定性排序）。 */
export function listMainProcessFiles(repoRoot = REPO_ROOT) {
  const electronDir = path.join(repoRoot, 'electron')
  const files = []
  const entry = path.join(electronDir, 'main.js')
  if (fs.existsSync(entry)) files.push(entry)
  for (const sub of MAIN_SHELL_DIRS) {
    const nested = []
    walkJsFiles(path.join(electronDir, sub), nested)
    nested.sort()
    files.push(...nested)
  }
  return files
}

/** 聚合后的主进程源码（文件间以换行连接）。 */
export function readMainProcessSource(repoRoot = REPO_ROOT) {
  return listMainProcessFiles(repoRoot)
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n')
}

/** electron/ 下全部 .js 绝对路径（用于跨目录的负向扫描 / 边界检查）。 */
export function listAllElectronJsFiles(repoRoot = REPO_ROOT) {
  const files = []
  walkJsFiles(path.join(repoRoot, 'electron'), files)
  files.sort()
  return files
}

/**
 * preload 通道白名单的「有效源码」= electron/preload.js + 生成的通道清单
 * electron/ipc/channels.generated.js。
 *
 * 白名单清单已收口到 src/shared/ipc/contract.ts（经由生成物供 preload 消费），
 * 因此针对「preload 是否放行某通道」的断言必须合并读取生成物，否则只读 preload.js
 * 会对所有通道误报缺失。这里只拼渲染侧三张白名单，**剔除** `MAIN_ONLY_INVOKE_CHANNELS`
 * （主进程专用，如 monitor:open）——否则 `!preload.includes("'monitor:open'")` 这类
 * 负向断言会被生成物误伤。
 */
export function readPreloadContractSource(repoRoot = REPO_ROOT) {
  const preload = fs.readFileSync(path.join(repoRoot, 'electron', 'preload.js'), 'utf8')
  const generated = fs.readFileSync(path.join(repoRoot, 'electron', 'ipc', 'channels.generated.js'), 'utf8')
  const rendererGenerated = generated.replace(
    /export const MAIN_ONLY_INVOKE_CHANNELS = Object\.freeze\(\[[^\]]*\][^;]*\);\s*/,
    '',
  )
  return `${preload}\n${rendererGenerated}`
}
