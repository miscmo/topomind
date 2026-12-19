/**
 * IPC 通道契约门禁（单一真源：src/shared/ipc/contract.ts）。
 *
 * 锁住六件事：
 *  1) 契约自洽：四张清单（invoke / send / receive / 主进程专用）非空、唯一、通道名合法、互不重叠；
 *  2) 生成物同步：electron/ipc/channels.generated.js 与 buildGeneratedJs() 逐字一致（过期请跑 npm run gen:ipc）；
 *  3) preload 只消费生成物：三张渲染白名单直接 new Set(IPC_*_CHANNELS)，不再手写通道字面量；
 *  4) 主进程接线：ipcMain.handle 集合 == invoke ∪ 主进程专用（无多无少无重复）；
 *     ipcMain.on 集合 == send；webContents.send 推送通道 == receive；
 *  5) 渲染层边界：src/** 里出现的通道字面量必须落在渲染白名单内（主进程专用通道只允许在契约里出现）；
 *     统一入口 src/core/ipc.ts 与 src/types/electron-api.ts 均从契约取类型/通道；
 *  6) 主进程类型化：壳层 main.js / preload.js / app/** / ipc/** 逐个 // @ts-check，由 tsconfig.electron.json
 *     （strict）接管；服务层（services/** / db/** / *-service.js / log*.js）由 tsconfig.electron.services.json
 *     （checkJs + strictNullChecks，strict=false）统一接管，不得加 // @ts-check（否则会被壳层 strict 程序
 *     沿 import 连带检查）；tsconfig.node.json 不重复 include；
 *  7) 门禁自身登记在 package.json 与 verify-all.mjs。
 *
 * 跑法：npm run verify:ipc:contracts（已接入 scripts/verify-all.mjs）
 */
import { readGalaxyText } from './lib/source-galaxy.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildGeneratedJs, GENERATED_PATH } from './gen-ipc-contracts.mts'
import {
  listAllElectronJsFiles,
  listMainProcessFiles,
  readMainProcessSource,
} from './lib/electron-sources.mjs'
import {
  IPC_INVOKE_CHANNELS,
  IPC_SEND_CHANNELS,
  IPC_RECEIVE_CHANNELS,
  MAIN_ONLY_INVOKE_CHANNELS,
} from '../src/shared/ipc/contract.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (relativePath: string) => readGalaxyText(path.join(ROOT, relativePath))
const relOf = (fullPath: string) => path.relative(ROOT, fullPath).split(path.sep).join('/')
const CHANNEL_RE = /^(db|app|log|storage|ai|pi|monitor):[A-Za-z0-9:_-]+$/
const CHANNEL_LITERAL_RE = /['"`]((?:db|app|log|storage|ai|pi|monitor):[A-Za-z0-9:_-]+)['"`]/g

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkTsFiles(full, out)
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full)
  }
  return out
}

let passed = 0
async function check(name: string, fn: () => void | Promise<void>) {
  await fn()
  passed += 1
  console.log(`  ok  ${name}`)
}

async function main() {
  const expectedGenerated = await buildGeneratedJs()

  await check('契约四张清单非空、唯一、通道名合法', () => {
    const groups = [
      ['IPC_INVOKE_CHANNELS', IPC_INVOKE_CHANNELS],
      ['IPC_SEND_CHANNELS', IPC_SEND_CHANNELS],
      ['IPC_RECEIVE_CHANNELS', IPC_RECEIVE_CHANNELS],
      ['MAIN_ONLY_INVOKE_CHANNELS', MAIN_ONLY_INVOKE_CHANNELS],
    ] as const
    for (const [name, list] of groups) {
      assert.ok(list.length > 0, `${name} 不能为空`)
      const unique = new Set(list)
      assert.equal(unique.size, list.length, `${name} 含重复通道：${list.filter((c, i) => list.indexOf(c) !== i).join(', ')}`)
      for (const channel of list) assert.match(channel, CHANNEL_RE, `${name} 含非法通道名：${String(channel)}`)
    }
  })

  await check('四张清单互不重叠（主进程专用通道不进入渲染白名单）', () => {
    const invoke = new Set<string>(IPC_INVOKE_CHANNELS)
    const send = new Set<string>(IPC_SEND_CHANNELS)
    const receive = new Set<string>(IPC_RECEIVE_CHANNELS)
    const mainOnly = new Set<string>(MAIN_ONLY_INVOKE_CHANNELS)
    for (const channel of invoke) {
      assert.ok(!send.has(channel), `通道 ${channel} 不得同时出现在 invoke 与 send 清单`)
      assert.ok(!receive.has(channel), `通道 ${channel} 不得同时出现在 invoke 与 receive 清单`)
    }
    for (const channel of send) {
      assert.ok(!receive.has(channel), `通道 ${channel} 不得同时出现在 send 与 receive 清单`)
    }
    for (const channel of mainOnly) {
      assert.ok(
        !invoke.has(channel) && !send.has(channel) && !receive.has(channel),
        `主进程专用通道 ${channel} 不得出现在渲染层白名单`,
      )
    }
  })

  await check('磁盘生成物与契约逐字一致（过期请跑 npm run gen:ipc）', () => {
    const disk = fs.readFileSync(GENERATED_PATH, 'utf8').replace(/\r\n/g, '\n')
    const expected = expectedGenerated.replace(/\r\n/g, '\n')
    assert.equal(
      disk,
      expected,
      'electron/ipc/channels.generated.js 与 src/shared/ipc/contract.ts 不一致：修改契约后必须运行 npm run gen:ipc',
    )
  })

  await check('preload 消费生成物且不手写通道清单', () => {
    const preload = read('electron/preload.js')
    assert.ok(preload.includes("from './ipc/channels.generated.js'"), 'preload 必须从 ./ipc/channels.generated.js 导入白名单')
    for (const name of ['IPC_INVOKE_CHANNELS', 'IPC_SEND_CHANNELS', 'IPC_RECEIVE_CHANNELS']) {
      assert.ok(preload.includes(`new Set(${name})`), `preload 必须用 new Set(${name}) 构造白名单`)
    }
    assert.ok(!/new Set\(\s*\[/.test(preload), 'preload 不得再手写白名单数组（真源在 src/shared/ipc/contract.ts）')
    assert.ok(
      !preload.includes('MAIN_ONLY_INVOKE_CHANNELS') && !preload.includes('monitor:open'),
      '主进程专用通道不得出现在 preload',
    )
    const allowed = new Set<string>([...IPC_INVOKE_CHANNELS, ...IPC_SEND_CHANNELS, ...IPC_RECEIVE_CHANNELS])
    const literals = [...new Set([...preload.matchAll(CHANNEL_LITERAL_RE)].map((m) => m[1]))]
    const outside = literals.filter((channel) => !allowed.has(channel))
    assert.deepEqual(outside, [], `preload 出现白名单外的通道字面量：${outside.join(', ')}`)
  })

  await check('主进程 ipcMain.handle 集合与契约完全一致（invoke ∪ 主进程专用）', () => {
    const main = readMainProcessSource()
    const handlers = [...main.matchAll(/ipcMain\.handle\(\s*['"`]([^'"`]+)['"`]/g)].map((m) => m[1])
    const registered = new Set(handlers)
    const duplicates = [...new Set(handlers.filter((channel, index) => handlers.indexOf(channel) !== index))]
    assert.deepEqual(duplicates, [], `主进程重复注册 ipcMain.handle：${duplicates.join(', ')}`)
    const declared = new Set<string>([...IPC_INVOKE_CHANNELS, ...MAIN_ONLY_INVOKE_CHANNELS])
    const missing = [...declared].filter((channel) => !registered.has(channel))
    const extra = handlers.filter((channel) => !declared.has(channel))
    assert.deepEqual(missing, [], `主进程缺失 handler：${missing.join(', ')}`)
    assert.deepEqual(extra, [], `主进程多出未登记通道：${extra.join(', ')}`)
    assert.equal(declared.size, IPC_INVOKE_CHANNELS.length + MAIN_ONLY_INVOKE_CHANNELS.length)
  })

  await check('主进程 ipcMain.on 监听集合与 send 清单完全一致', () => {
    // log-service.js 不在主进程外壳聚合范围（electron/app、electron/ipc）内，单独合并读取。
    const sources = [readMainProcessSource(), read('electron/log-service.js')]
    const listeners = new Set(
      sources.flatMap((text) => [...text.matchAll(/ipcMain\.on\(\s*['"`]([^'"`]+)['"`]/g)].map((m) => m[1])),
    )
    const declared = new Set<string>(IPC_SEND_CHANNELS)
    const missing = [...declared].filter((channel) => !listeners.has(channel))
    const extra = [...listeners].filter((channel) => !declared.has(channel))
    assert.deepEqual(missing, [], `主进程缺失 ipcMain.on 监听：${missing.join(', ')}`)
    assert.deepEqual(extra, [], `主进程多出未登记的 ipcMain.on 监听：${extra.join(', ')}`)
  })

  await check('主进程推送通道（webContents.send）与 receive 清单双向一致', () => {
    const emitted = new Set<string>()
    for (const file of listAllElectronJsFiles()) {
      const text = fs.readFileSync(file, 'utf8')
      for (const match of text.matchAll(/\.send\(\s*['"`]((?:db|app|log|storage|ai|pi|monitor):[A-Za-z0-9:_-]+)['"`]/g)) {
        emitted.add(match[1])
      }
    }
    const declared = new Set<string>(IPC_RECEIVE_CHANNELS)
    const missing = [...declared].filter((channel) => !emitted.has(channel))
    const extra = [...emitted].filter((channel) => !declared.has(channel))
    assert.deepEqual(missing, [], `receive 清单中的通道没有主进程推送点：${missing.join(', ')}`)
    assert.deepEqual(extra, [], `主进程推送了未登记的通道：${extra.join(', ')}`)
  })

  await check('渲染层 src 通道字面量全部落在渲染白名单内', () => {
    const allowed = new Set<string>([...IPC_INVOKE_CHANNELS, ...IPC_SEND_CHANNELS, ...IPC_RECEIVE_CHANNELS])
    const mainOnly = new Set<string>(MAIN_ONLY_INVOKE_CHANNELS)
    const violations = new Set<string>()
    for (const file of walkTsFiles(path.join(ROOT, 'src'))) {
      const rel = relOf(file)
      const text = fs.readFileSync(file, 'utf8')
      for (const match of text.matchAll(CHANNEL_LITERAL_RE)) {
        const channel = match[1]
        if (allowed.has(channel)) continue
        // 主进程专用通道只允许在契约真源里声明，渲染层任何其他文件都不得引用。
        if (rel === 'src/shared/ipc/contract.ts' && mainOnly.has(channel)) continue
        violations.add(`${rel}: ${channel}`)
      }
    }
    assert.deepEqual([...violations], [], `渲染层出现契约外通道字面量：\n${[...violations].join('\n')}`)
  })

  await check('类型签名表键名全部是合法通道（防止类型层与清单漂移）', () => {
    const contract = read('src/shared/ipc/contract.ts')
    const slice = (startMarker: string, endMarker: string) => {
      const start = contract.indexOf(startMarker)
      const end = contract.indexOf(endMarker, start + startMarker.length)
      assert.ok(start >= 0 && end > start, `contract.ts 结构变化：找不到 ${startMarker} … ${endMarker}`)
      return contract.slice(start, end)
    }
    const keysOf = (block: string) => [...block.matchAll(/^\s*'([^']+)':\s*/gm)].map((m) => m[1])
    const invokeKeys = keysOf(slice('export interface IpcInvokeSignatures', 'export interface IpcSendSignatures'))
    const sendKeys = keysOf(slice('export interface IpcSendSignatures', 'export interface IpcReceiveSignatures'))
    const receiveKeys = keysOf(slice('export interface IpcReceiveSignatures', 'export type IpcInvokeArgs'))
    const invoke = new Set<string>(IPC_INVOKE_CHANNELS)
    const send = new Set<string>(IPC_SEND_CHANNELS)
    const receive = new Set<string>(IPC_RECEIVE_CHANNELS)
    for (const key of invokeKeys) assert.ok(invoke.has(key), `IpcInvokeSignatures 含非法通道：${key}`)
    for (const key of sendKeys) assert.ok(send.has(key), `IpcSendSignatures 含非法通道：${key}`)
    for (const key of receiveKeys) assert.ok(receive.has(key), `IpcReceiveSignatures 含非法通道：${key}`)
    assert.ok(invokeKeys.length > 0 && sendKeys.length > 0 && receiveKeys.length > 0, '签名表解析为空')
  })

  await check('68 个 db:* 通道全部有精确签名且 db-backend 不再手写结果断言', () => {
    const contract = read('src/shared/ipc/contract.ts')
    const start = contract.indexOf('export interface IpcInvokeSignatures')
    const end = contract.indexOf('export interface IpcSendSignatures', start)
    assert.ok(start >= 0 && end > start, 'contract.ts 结构变化：找不到 IpcInvokeSignatures 区间')
    const block = contract.slice(start, end)
    const signed = new Set([...block.matchAll(/^\s*'(db:[^']+)':\s*/gm)].map((m) => m[1]))
    const dbChannels = IPC_INVOKE_CHANNELS.filter((channel) => channel.startsWith('db:'))
    assert.equal(dbChannels.length, 68, `db:* 通道数应为 68，实际 ${dbChannels.length}`)
    const missing = dbChannels.filter((channel) => !signed.has(channel))
    assert.deepEqual(missing, [], `IpcInvokeSignatures 缺少 db 通道签名：${missing.join(', ')}`)
    const backend = read('src/core/db-backend.ts')
    assert.ok(!/_call\([^)]*\)\s*as Promise</.test(backend), 'db-backend.ts 不得再手写 _call(...) as Promise<T> 断言（结果类型由契约推导）')
  })

  await check('全部渲染 invoke 通道都有精确签名，log/ai/pi 后端不再手写泛型/结果断言', () => {
    const contract = read('src/shared/ipc/contract.ts')
    const start = contract.indexOf('export interface IpcInvokeSignatures')
    const end = contract.indexOf('export interface IpcSendSignatures', start)
    assert.ok(start >= 0 && end > start, 'contract.ts 结构变化：找不到 IpcInvokeSignatures 区间')
    const block = contract.slice(start, end)
    const signed = new Set([...block.matchAll(/^\s*'([^']+)':\s*/gm)].map((m) => m[1]))
    const missing = IPC_INVOKE_CHANNELS.filter((channel) => !signed.has(channel))
    assert.deepEqual(missing, [], `IpcInvokeSignatures 缺少通道签名：${missing.join(', ')}`)
    assert.equal(signed.size, IPC_INVOKE_CHANNELS.length, `invoke 签名数应等于通道数 ${IPC_INVOKE_CHANNELS.length}，实际 ${signed.size}`)

    const aiBackend = read('src/core/ai-backend.ts')
    const piBackend = read('src/core/pi-backend.ts')
    const logBackend = read('src/core/log-backend.ts')
    for (const [name, text] of [['ai-backend.ts', aiBackend], ['pi-backend.ts', piBackend], ['log-backend.ts', logBackend]] as const) {
      assert.ok(text.includes("from '../shared/ipc/contract"), `${name} 必须从契约取通道类型`)
      assert.ok(!/(?:return|await)\s+invoke<\w+>\(/.test(text), `${name} 不得再手写 invoke<T>(...) 泛型断言`)
      assert.ok(!/_call<\w+>\(/.test(text), `${name} 不得再手写 _call<T>(...) 泛型断言`)
    }
    assert.ok(!/_call\([^\n;]*\)\s*\)?\s+as\s/.test(logBackend), 'log-backend.ts 不得再手写 _call(...) 结果类型断言（结果由契约推导）')
  })

  await check('渲染侧统一入口与 API 类型统一消费契约', () => {
    const facade = read('src/core/ipc.ts')
    for (const fn of ['export function invokeIpc', 'export function invokeChannel', 'export function sendIpc', 'export function onIpc']) {
      assert.ok(facade.includes(fn), `src/core/ipc.ts 缺少 ${fn}`)
    }
    assert.match(facade, /from '\.\.\/shared\/ipc\/contract(?:\.ts)?'/, 'src/core/ipc.ts 必须从契约取通道类型')
    const apiTypes = read('src/types/electron-api.ts')
    assert.match(apiTypes, /from '\.\.\/shared\/ipc\/contract(?:\.ts)?'/, 'electron-api.ts 必须从契约取通道类型')
    for (const name of ['IpcInvokeChannel', 'IpcSendChannel', 'IpcReceiveChannel']) {
      assert.ok(apiTypes.includes(name), `electron-api.ts 未使用契约类型 ${name}`)
    }
    const viteEnv = read('src/vite-env.d.ts')
    assert.ok(
      !/interface Window\s*\{[\s\S]{0,200}?electronAPI\??\s*:/.test(viteEnv),
      'Window.electronAPI 类型不得在 src/vite-env.d.ts 重复声明（统一在 src/types/electron-api.ts）',
    )
  })

  await check('主进程壳层类型化契约（@ts-check + tsconfig.electron.json + 门禁登记）', () => {
    const shellFiles = [
      ...listMainProcessFiles(),
      path.join(ROOT, 'electron', 'preload.js'),
    ].filter((file) => !file.endsWith('.generated.js'))
    assert.ok(shellFiles.length > 0, '未扫描到主进程壳层文件')
    for (const file of shellFiles) {
      const head = fs.readFileSync(file, 'utf8').slice(0, 200)
      assert.match(head, /^\s*\/\/\s*@ts-check\b/, `${relOf(file)} 缺少 // @ts-check（壳层文件必须参与类型检查）`)
    }
    const tsconfig = JSON.parse(read('tsconfig.electron.json')) as {
      compilerOptions?: Record<string, unknown>
      include?: string[]
    }
    assert.equal(tsconfig.compilerOptions?.allowJs, true, 'tsconfig.electron.json 必须开启 allowJs')
    assert.equal(
      tsconfig.compilerOptions?.checkJs,
      false,
      'tsconfig.electron.json 必须 checkJs=false：由壳层文件逐个 @ts-check 显式开启，服务层由 tsconfig.electron.services.json 单独接管',
    )
    assert.equal(tsconfig.compilerOptions?.noEmit, true, 'tsconfig.electron.json 必须 noEmit=true')
    assert.equal(tsconfig.compilerOptions?.strict, true, 'tsconfig.electron.json 必须开启 strict')
    const include = tsconfig.include ?? []
    for (const pattern of ['electron/main.js', 'electron/preload.js', 'electron/app/**/*.js', 'electron/ipc/**/*.js']) {
      assert.ok(include.includes(pattern), `tsconfig.electron.json include 缺少 ${pattern}`)
    }
    const nodeConfig = JSON.parse(read('tsconfig.node.json')) as { include?: string[] }
    assert.ok(
      !(nodeConfig.include ?? []).some((entry) => entry.includes('electron/')),
      'tsconfig.node.json 不得再 include electron（壳层类型检查真源是 tsconfig.electron.json，双项目声明会互相冲突）',
    )
    const pkg = JSON.parse(read('package.json')) as { scripts?: Record<string, string> }
    assert.ok(
      pkg.scripts?.['typecheck:electron']?.includes('tsconfig.electron.json'),
      'package.json 缺少 typecheck:electron 脚本',
    )
    assert.ok(
      read('scripts/verify-all.mjs').includes("'typecheck:electron'"),
      'scripts/verify-all.mjs 未登记 typecheck:electron',
    )
  })

  await check('主进程服务层类型化契约（checkJs + tsconfig.electron.services.json + 门禁登记）', () => {
    const serviceFiles = listAllElectronJsFiles().filter((file) => {
      const rel = relOf(file)
      return (
        rel === 'electron/db-service.js'
        || rel === 'electron/dialog-service.js'
        ||         rel === 'electron/log-service.js'
        || rel.startsWith('electron/log-service.parts/')
        || rel === 'electron/main-log.js'
        || rel === 'electron/log-redact.js'
        || rel.startsWith('electron/db/')
        || rel.startsWith('electron/services/')
      ) && !rel.endsWith('.generated.js')
    })
    assert.ok(serviceFiles.length > 0, '未扫描到主进程服务层文件')
    const config = JSON.parse(read('tsconfig.electron.services.json')) as {
      extends?: string
      compilerOptions?: Record<string, unknown>
      include?: string[]
    }
    assert.equal(
      config.extends,
      './tsconfig.electron.json',
      '服务层 tsconfig 必须复用壳层基础配置（extends ./tsconfig.electron.json）',
    )
    const parentConfig = JSON.parse(read('tsconfig.electron.json')) as { compilerOptions?: Record<string, unknown> }
    assert.equal(
      config.compilerOptions?.allowJs ?? parentConfig.compilerOptions?.allowJs,
      true,
      '服务层 tsconfig 必须开启 allowJs',
    )
    assert.equal(
      config.compilerOptions?.noEmit ?? parentConfig.compilerOptions?.noEmit,
      true,
      '服务层 tsconfig 必须 noEmit=true',
    )
    assert.equal(
      config.compilerOptions?.checkJs,
      true,
      '服务层 tsconfig 必须 checkJs=true：整个服务层统一纳入类型检查（不依赖逐文件 pragma）',
    )
    assert.equal(
      config.compilerOptions?.strict,
      false,
      '服务层第一阶段 strict 保持 false（noImplicitAny 成本过高，增量收紧）',
    )
    assert.equal(
      config.compilerOptions?.strictNullChecks,
      true,
      '服务层 tsconfig 必须开启 strictNullChecks（第一阶段的核心空值检查）',
    )
    const include = config.include ?? []
    for (const pattern of [
      'electron/db-service.js',
      'electron/dialog-service.js',
      'electron/log-service.js',
      'electron/log-service.parts/**/*.js',
      'electron/main-log.js',
      'electron/log-redact.js',
      'electron/db/**/*.js',
      'electron/services/**/*.js',
    ]) {
      assert.ok(include.includes(pattern), `tsconfig.electron.services.json include 缺少 ${pattern}`)
    }
    const pkg = JSON.parse(read('package.json')) as { scripts?: Record<string, string> }
    assert.ok(
      pkg.scripts?.['typecheck:electron:services']?.includes('tsconfig.electron.services.json'),
      'package.json 缺少 typecheck:electron:services 脚本',
    )
    assert.ok(
      read('scripts/verify-all.mjs').includes("'typecheck:electron:services'"),
      'scripts/verify-all.mjs 未登记 typecheck:electron:services',
    )
    for (const file of serviceFiles) {
      const head = fs.readFileSync(file, 'utf8').slice(0, 200)
      assert.doesNotMatch(
        head,
        /^\s*\/\/\s*@ts-check\b/,
        `${relOf(file)} 不得加 // @ts-check（服务层由 tsconfig.electron.services.json 统一 checkJs，加了会被壳层 strict 程序沿 import 连带检查）`,
      )
    }
  })

  await check('门禁已登记 package.json 与 verify-all', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts?: Record<string, string> }
    assert.ok(
      pkg.scripts?.['verify:ipc:contracts']?.includes('verify-ipc-contracts.mts'),
      'package.json 缺少 verify:ipc:contracts 脚本',
    )
    assert.ok(
      pkg.scripts?.['gen:ipc']?.includes('gen-ipc-contracts.mts'),
      'package.json 缺少 gen:ipc 生成脚本',
    )
    assert.ok(
      read('scripts/verify-all.mjs').includes("'verify:ipc:contracts'"),
      'scripts/verify-all.mjs 未登记 verify:ipc:contracts',
    )
  })

  console.log(`\nIPC_CONTRACTS_VERIFIED: ${passed} checks passed`)
}

main().catch((error) => {
  console.error(`\nIPC_CONTRACTS_FAILED: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
