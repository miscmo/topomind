import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import electron from 'vite-plugin-electron/simple'
import { visualizer } from 'rollup-plugin-visualizer'

import { resolve } from 'path'

// 体积报告默认关闭：visualizer 的 brotliSize 会对每个输出 chunk 做同步 brotli 压缩，
// 实测 225 个 chunk / 18.4MB ≈ 30.5s 纯 CPU（gzipSize 仅 478ms），是构建期最大单项开销。
// 需要报告时：npm run build:stats（= build.mjs --stats，只开 gzipSize）。
const BUNDLE_STATS = process.env.TOPOMIND_BUNDLE_STATS === '1'

// 'wasm-unsafe-eval'：代码块高亮用 Shiki 的 Oniguruma 引擎，它用 WebAssembly.instantiate
// 编译内联的 wasm 二进制；Chromium 在 script-src 不含该指令时会直接拒绝编译（不是变慢，
// 而是高亮整体失效）。它只放行 wasm 编译，不放开 JS eval。
// img-src 的 *.myqcloud.com 供可插拔存储的 COS 驱动签名 URL 使用；
// 若配置了自定义域名，需在此登记对应来源，不要放开整个 https:。
// media-src 必须与 img-src 同源放行：缺了它 media 请求会回落到 default-src 'self'，
// local-file:（本地驱动 / 缓存副本）与 COS 签名 URL 全部被拒，CardSpec 的
// audio / video 组件会 100% 加载失败（图片能显示只是因为 img-src 单独开了口子）。
// 注意：这两条必须是完整单行字面量，不要拆成字符串拼接 —— verify-critical-regressions.mts
// 用正则整段抓取 DEV_CSP / PROD_CSP 的首个字面量后断言 'wasm-unsafe-eval'，
// 拆拼接会让它只看到前半段；注释里也不要出现同形的赋值语句，会被优先匹配。
// HTML 卡片文档走主进程协议 local-file://tm-card/<docId>：真实响应，**不继承**宿主 CSP，
// 内联 runtime 与模型脚本才跑得起来（srcdoc / blob: / data: 都会继承，卡片会「能显示但不交互」）。
// 因此这里刻意不给 frame 指令放开 blob: / data: —— 既救不了卡片，又放宽了整个应用。
const DEV_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' http://localhost:5173; style-src 'self' 'unsafe-inline'; img-src 'self' local-file: data: blob: https://*.myqcloud.com; media-src 'self' local-file: blob: https://*.myqcloud.com; font-src 'self' data:; connect-src 'self' http://localhost:5173 ws://localhost:5173; worker-src 'self' blob:; frame-src 'self' local-file:;"
const PROD_CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' local-file: data: blob: https://*.myqcloud.com; media-src 'self' local-file: blob: https://*.myqcloud.com; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; frame-src 'self' local-file:;"

function cspPlugin() {
  return {
    name: 'topomind-csp',
    transformIndexHtml(html, context) {
      return html.replace('__TOPOMIND_CSP__', context.server ? DEV_CSP : PROD_CSP)
    },
  }
}

export default defineConfig({
  plugins: [
    cspPlugin(),
    react(),
    electron({
      main: {
        entry: 'electron/main.js',
        vite: {
          build: {
            rollupOptions: {
              // pi-coding-agent 1.7.0 是 ESM-only（37 MB、含 wasm / jiti 动态加载 /
              // undici node:sqlite）。若被打包进 main bundle，Vite 会把 node:sqlite
              // 「externalized for browser compatibility」并在运行时得到空壳，
              // 主进程产物还会膨胀十几 MB。必须外置，由 electron-builder 直接带
              // node_modules。插件会把这里与 Node builtins 合并，不会覆盖 electron。
              // node:sqlite（Electron 41 = Node 24）不在插件的 builtins 清单里，
              // 不显式外置会被 Vite 浏览器化成 __vite-browser-external 空壳，
              // 打包时报 "DatabaseSync is not exported"。必须外置给 Electron 运行时。
              external: [/^@earendil-works\//, /^typebox(\/|$)/, /^node:sqlite$/],
              output: {
                inlineDynamicImports: true,
              },
            },
          },
          // electron/db/connection.js 用 new Worker(new URL('./integrity-worker.js', import.meta.url))
          // 把全库 integrity_check 放到独立线程。Vite 会把该写法静态识别成 worker 入口单独打包，
          // 但默认按浏览器环境构建：node:worker_threads / node:sqlite 被替换成空壳，报
          // "workerData is not exported"。主进程 worker 必须保持 ESM 并外置 node 内建模块。
          worker: {
            format: 'es',
            rollupOptions: { external: [/^node:/] },
          },
        },
        processAsync: true,
        onstart({ startup }) {
          if (process.env.VSCODE_DEBUG) {
            console.log('[startup] Electron App')
          } else {
            // Strip ELECTRON_RUN_AS_NODE if present: when set, Electron launches as
            // a plain Node process and never loads its built-in modules (app,
            // BrowserWindow, ...), so the main window never appears. The var can be
            // inherited from a parent terminal/IDE and is invisible otherwise.
            const cleanEnv = { ...process.env, ELECTRON_RUN_AS_NODE: undefined }
            // 不传 --no-sandbox：它会关掉整个 Chromium 沙箱，使 dev 窗口的实际隔离级别
            // 低于生产（main.js 的 webPreferences.sandbox = true 会被架空）。preload 已按
            // 沙箱模式构建（external: ['electron']），无需该 flag 即可正常加载。
            startup(['.'], { env: cleanEnv }).catch((error) => {
              console.error('[startup] Electron 启动失败', error)
            })
          }
        },
      },
      preload: {
        input: 'electron/preload.js',
        vite: {
          build: {
            lib: {
              entry: resolve(__dirname, 'electron/preload.js'),
              formats: ['cjs'],
              fileName: () => 'preload.js',
            },
            rollupOptions: {
              // 沙箱模式下 preload 仍需在运行时解析 'electron'（contextBridge/ipcRenderer），
              // 绝不能把 electron 打进 bundle，故显式 external。
              external: ['electron'],
              output: {
                inlineDynamicImports: true,
                entryFileNames: 'preload.js',
              },
            },
          },
        },
      },
      renderer: {},
    }),
  ],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  css: {
    postcss: './postcss.config.js',
  },
  optimizeDeps: {
    // Restrict the dependency scanner to the real app entry. By default Vite
    // globs every *.html under the project root as a scan entry, which makes
    // esbuild crawl dozens of stale build artifacts (build-*/index.html,
    // outputs/*.html, release/..., stats.html) — each a full dist tree — and
    // blows up memory / kills the scan service on startup.
    entries: ['index.html'],
    include: ['react', 'react-dom', 'zustand'],
  },
  build: {
    rollupOptions: {
      plugins: BUNDLE_STATS
        ? [visualizer({
          open: false,
          filename: 'stats.html',
          gzipSize: true,
          brotliSize: false,
        })]
        : [],
      // Split heavy, independently-cacheable libraries into their own chunks so
      // the initial/main chunk stays smaller and the editor bundle can be cached
      // separately. Each module is assigned to exactly one chunk (function form).
      // 只显式标记契约要求的分组，其余模块交给 Rollup 按依赖图自动分配：
      // 手工把不相干的包塞进同一个 vendor-* chunk 会产出 8 条 Circular chunk 警告，
      // 正是项目历史上 React 模块工厂跨 chunk 循环初始化白屏的根因，勿改回。
      output: {
        // Rollup 按依赖条目安全合并小于 50KB 的 chunk，替代过去「每顶层包一个
        // chunk」造成的 164 个 <10KB 碎片与 14 个空 chunk。
        experimentalMinChunkSize: 50 * 1024,
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined
          if (
            id.includes('@blocknote') ||
            id.includes('prosemirror') ||
            id.includes('@tiptap') ||
            id.includes('@codemirror') ||
            id.includes('@lezer')
          ) {
            return 'editor'
          }
          if (id.includes('@mantine') || id.includes('@tabler') || id.includes('@emotion')) {
            return 'mantine'
          }
          if (
            id.includes('/react/') ||
            id.includes('react-dom') ||
            id.includes('react-router') ||
            id.includes('reactflow') ||
            id.includes('@xyflow') ||
            id.includes('/scheduler/') ||
            // Keep the React-internals-touching ecosystem in ONE chunk. These
            // packages call into React's module factory at top-level init; if they
            // live in a separate chunk a cross-chunk circular init makes React's
            // export object (`Ae`) still `undefined` when it's first dereferenced,
            // throwing "Cannot set properties of undefined (setting 'Activity')"
            // and white-screening the production build. (Repro: use-sync-external-store
            // ← @xyflow/react, which sits in react-vendor.)
            id.includes('use-sync-external-store') ||
            id.includes('/zustand/') ||
            id.includes('zustand') ||
            // Excalidraw 0.18 引入的 jotai / jotai-scope 会在模块顶层调用
            // React.createContext。若按「每包一个 lib-* chunk」拆开，
            // react-vendor → lib-jotai → react-vendor 形成跨 chunk 循环 init，
            // 生产构建会白屏（Cannot read properties of undefined (reading 'createContext')）。
            id.includes('/jotai/') ||
            id.includes('/jotai-scope/')
          ) {
            return 'react-vendor'
          }
          // 其余依赖不设 alias：由 Rollup 依据 dependentEntries 自动归组，
          // 配合 experimentalMinChunkSize 合并碎片，天然无环。
          return undefined
        },
      },
    },
    // 剩余 >1MB 的 chunk 来自 Excalidraw / Mermaid / elkjs / Shiki 语言包等
    // 天然庞大的第三方依赖，已由 Rollup 按懒加载入口隔离，没有可继续细分的动作，
    // 因此抬高告警阈值让构建输出保持干净（实测仍有少数 >2MB 的天然大包）。
    chunkSizeWarningLimit: 2000,
  },
})
