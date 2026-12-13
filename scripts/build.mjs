import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

// --stats: 显式生成体积报告。默认构建不加载 visualizer，因为 brotli 全量压缩
// 会对每个输出 chunk 同步跑一次，实测 225 chunk / 18.4MB ≈ 30.5s 纯 CPU。
if (process.argv.includes('--stats')) process.env.TOPOMIND_BUNDLE_STATS = '1'

// 字体/语言包不入库，由同步脚本在构建前按需生成到 public/excalidraw-assets/。
// npm 的 prebuild 已通过 prepare-assets.mjs 跑过同步；这里只在 stamp 缺失时兜底，
// 保证「干净 clone 直接 node scripts/build.mjs」也不会离线缺字，同时省掉重复的
// Node 进程启动 + 递归扫目录（约 265ms）。verify-critical-regressions.mts 的
// 【P3】断言要求本文件保留 sync-excalidraw-assets.mjs 挂钩，勿删掉这个引用。
const ASSETS_STAMP = join(ROOT, 'public', 'excalidraw-assets', '.sync-stamp.json')
if (!existsSync(ASSETS_STAMP)) await import('./sync-excalidraw-assets.mjs')

// Vite and vite-plugin-electron empty their own output directories. Keeping the
// build entry free of explicit recursive deletion also makes it work in hosts
// that protect generated directories with a safe-delete policy.
await build()
