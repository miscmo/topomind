/**
 * 基准：HTML 卡片 iframe 的启动成本到底花在哪，以及分批挂载 / 缓存能省多少。
 *
 * 用法（项目根目录执行）：
 *   node scripts/bench-htmlcard-boot.mjs
 *
 * 用 Electron 直接打开一个临时 HTML（不启动应用），独立 CDP 端口（默认 9239）。
 *
 * 量四件事：
 *   1. 单张卡片的启动延迟（插入 iframe → 收到卡片 boot 消息），看解析+执行有多贵；
 *   2. 一次性插入 24 张的总耗时 + 长任务（切回标签页时真实发生的场景）；
 *   3. 分批插入（每批 4 张 + rAF 让出）的总耗时 + 长任务，看错峰是否值得；
 *   4. 宿主侧纯计算（JSON.parse / normalize / FNV 版本哈希 / srcDoc 拼接）单张耗时，
 *      判断搬进 Worker 有没有意义。
 */
import puppeteer from 'puppeteer'
import fs from './lib/db-gui-fs.mjs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'

const PORT = Number(process.env.TOPOMIND_BENCH_CDP_PORT || 9239)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-htmlcard-boot-bench')
const PROFILE = path.join(ROOT, 'profile')
const PAGE_FILE = path.join(ROOT, 'bench.html')

const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<div id="host"></div>
<script>
/** 造一份接近真实上限的卡片源码：CSS + 内联 SVG + 一段脚本，约 30KB。 */
function buildCardHtml(seed) {
  const shapes = []
  for (let i = 0; i < 120; i += 1) {
    shapes.push('<rect x="' + (i * 7 % 300) + '" y="' + (i * 13 % 200) + '" width="18" height="12" rx="2" fill="#' + ((i * 37 + seed) % 256).toString(16).padStart(2, '0') + '88"/>')
  }
  const css = []
  for (let i = 0; i < 60; i += 1) {
    css.push('.c' + i + '{display:flex;gap:' + (i % 9) + 'px;padding:' + (i % 5) + 'px;color:#' + ((i * 91) % 256).toString(16).padStart(2, '0') + '}')
  }
  return '<!doctype html><html><head><meta charset="utf-8"><style>'
    + 'html,body{margin:0;height:100%;font-family:system-ui}' + css.join('')
    + '</style></head><body><div class="wrap"><svg viewBox="0 0 320 220" width="320" height="220">'
    + shapes.join('') + '</svg><div id="out"></div></div><script>'
    + 'var out=document.getElementById("out");var t=0;'
    + 'for(var i=0;i<3000;i+=1){t+=(i*' + (seed + 1) + ')%7;}'
    + 'out.textContent="sum="+t;'
    + 'parent.postMessage({boot:1,seed:' + seed + '}, "*");'
    + '<\\/script></body></html>'
}

/** 单张：插入 → 收到 boot。 */
function bootOne(html) {
  return new Promise((resolve) => {
    const host = document.getElementById('host')
    const frame = document.createElement('iframe')
    frame.sandbox = 'allow-scripts'
    frame.style.cssText = 'width:360px;height:211px;border:0'
    const t0 = performance.now()
    const onMessage = (event) => {
      if (event.source !== frame.contentWindow) return
      window.removeEventListener('message', onMessage)
      const dt = performance.now() - t0
      frame.remove()
      resolve(dt)
    }
    window.addEventListener('message', onMessage)
    frame.srcdoc = html
    host.appendChild(frame)
  })
}

/** 批量：一次性插入 n 张，等全部 boot。 */
function bootBatch(htmls) {
  return new Promise((resolve) => {
    const host = document.getElementById('host')
    const pending = new Set()
    const frames = []
    const t0 = performance.now()
    const onMessage = (event) => {
      for (const frame of frames) {
        if (event.source !== frame.contentWindow) continue
        pending.delete(frame)
        if (pending.size === 0) {
          window.removeEventListener('message', onMessage)
          const dt = performance.now() - t0
          frames.forEach((f) => f.remove())
          resolve(dt)
        }
        return
      }
    }
    window.addEventListener('message', onMessage)
    for (const html of htmls) {
      const frame = document.createElement('iframe')
      frame.sandbox = 'allow-scripts'
      frame.style.cssText = 'width:360px;height:211px;border:0'
      frame.srcdoc = html
      pending.add(frame)
      frames.push(frame)
      host.appendChild(frame)
    }
  })
}

/** 分批：每批 size 张，批间让出一帧。 */
async function bootStaggered(htmls, size) {
  const host = document.getElementById('host')
  const frames = []
  const pending = new Set()
  const t0 = performance.now()
  let resolveAll = null
  const done = new Promise((r) => { resolveAll = r })
  const onMessage = (event) => {
    for (const frame of frames) {
      if (event.source !== frame.contentWindow) continue
      pending.delete(frame)
      if (pending.size === 0 && resolveAll) { resolveAll(performance.now() - t0) }
      return
    }
  }
  window.addEventListener('message', onMessage)
  for (let i = 0; i < htmls.length; i += size) {
    for (const html of htmls.slice(i, i + size)) {
      const frame = document.createElement('iframe')
      frame.sandbox = 'allow-scripts'
      frame.style.cssText = 'width:360px;height:211px;border:0'
      frame.srcdoc = html
      pending.add(frame)
      frames.push(frame)
      host.appendChild(frame)
    }
    await new Promise((r) => requestAnimationFrame(() => r()))
  }
  const dt = await done
  window.removeEventListener('message', onMessage)
  frames.forEach((f) => f.remove())
  return dt
}

function collectLongTasks() {
  const tasks = []
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) tasks.push(Math.round(entry.duration))
    })
    observer.observe({ entryTypes: ['longtask'] })
  } catch { /* 旧内核不支持 */ }
  return tasks
}

/** 宿主侧纯计算：解析 + 归一化 + FNV 版本哈希 + srcDoc 拼接。 */
function hostCompute(rawJson) {
  const t0 = performance.now()
  const parsed = JSON.parse(rawJson)
  const tParse = performance.now() - t0
  const t1 = performance.now()
  let hash = 0x811c9dc5
  const mix = (part) => { for (let i = 0; i < part.length; i += 1) { hash ^= part.charCodeAt(i); hash = Math.imul(hash, 0x01000193) } }
  mix(parsed.html || '')
  mix('\\u0000')
  mix(parsed.summary || '')
  const tHash = performance.now() - t1
  const t2 = performance.now()
  const srcDoc = '<!doctype html><html><head><meta charset="utf-8"></head><body>' + (parsed.html || '') + '</body></html>'
  const tBuild = performance.now() - t2
  return { parseMs: tParse, hashMs: tHash, buildMs: tBuild, totalMs: tParse + tHash + tBuild }
}

/** 极简卡片：只有一句 postMessage，用来区分「固定管线延迟」与「内容解析/执行成本」。 */
function buildTinyHtml(seed) {
  return '<!doctype html><html><head><meta charset="utf-8"></head><body><script>'
    + 'parent.postMessage({boot:1,seed:' + seed + '},"*");'
    + '<\\/script></body></html>'
}

/**
 * 搬运测试：把一个已 boot 的 iframe 挪到另一个父节点，看它会不会重新 boot。
 * 两个**独立** iframe 对照（同一个 iframe 先 appendChild 再 moveBefore 会让基线失效）：
 *   - appendChild 移动：浏览器重新导航（预期收到第二次 boot、contentWindow 变）；
 *   - moveBefore（Chromium 133+ 原子移动）：预期**不**重新 boot、contentWindow 不变。
 */
function moveOne(useMoveBefore) {
  const hostA = document.createElement('div')
  const hostB = document.createElement('div')
  document.body.appendChild(hostA)
  document.body.appendChild(hostB)
  const frame = document.createElement('iframe')
  frame.sandbox = 'allow-scripts'
  frame.srcdoc = buildTinyHtml(1)
  let boots = 0
  let winBefore = null
  let winAfter = null
  return new Promise((resolve) => {
    const finish = () => {
      window.removeEventListener('message', onMessage)
      hostA.remove()
      hostB.remove()
      resolve({
        boots,
        windowKept: winAfter === winBefore,
      })
    }
    const onMessage = (event) => {
      if (event.source !== frame.contentWindow) return
      boots += 1
      if (boots === 1) {
        winBefore = frame.contentWindow
        if (useMoveBefore) hostB.moveBefore(frame, null)
        else hostB.appendChild(frame)
        setTimeout(() => {
          winAfter = frame.contentWindow
          finish()
        }, 500)
      }
    }
    window.addEventListener('message', onMessage)
    hostA.appendChild(frame)
  })
}

async function moveTest() {
  const supportsMoveBefore = typeof Element.prototype.moveBefore === 'function'
  const append = await moveOne(false)
  const atomic = supportsMoveBefore ? await moveOne(true) : null
  return { supportsMoveBefore, appendChildMove: append, moveBeforeMove: atomic }
}

/** 用 blob URL 而不是 srcdoc 启动：看固定管线延迟能否被绕开。 */
function bootBlob(html) {
  return new Promise((resolve) => {
    const host = document.getElementById('host')
    const frame = document.createElement('iframe')
    frame.sandbox = 'allow-scripts'
    frame.style.cssText = 'width:360px;height:211px;border:0'
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
    const t0 = performance.now()
    const onMessage = (event) => {
      if (event.source !== frame.contentWindow) return
      window.removeEventListener('message', onMessage)
      const dt = performance.now() - t0
      frame.remove()
      URL.revokeObjectURL(url)
      resolve(dt)
    }
    window.addEventListener('message', onMessage)
    frame.src = url
    host.appendChild(frame)
  })
}

/**
 * 安全等价性探针：同一份「作恶」卡片分别用 srcdoc / blob 启动，
 * 逐项比对宿主 CSP + sandbox 是否同样生效。任一项不一致就说明 blob 方案不能上。
 */
const EVIL_HTML = [
  '<!doctype html><html data-theme="light"><head><meta charset="utf-8">',
  '<meta http-equiv="Content-Security-Policy" content="default-src \\'none\\'; script-src \\'unsafe-inline\\'; style-src \\'unsafe-inline\\'; img-src data: blob:; font-src data:; connect-src \\'none\\'; form-action \\'none\\'; base-uri \\'none\\'">',
  '</head><body><script>',
  'var report = {}',
  'function done() { parent.postMessage({ probe: report }, "*") }',
  'try { document.cookie = "x=1"; report.cookie = document.cookie } catch (e) { report.cookie = "blocked: " + e.name }',
  'try { report.parentDom = String(window.parent.document.title) } catch (e) { report.parentDom = "blocked: " + e.name }',
  'try { report.localStorage = String(window.localStorage.length) } catch (e) { report.localStorage = "blocked: " + e.name }',
  'try { report.origin = window.origin } catch (e) { report.origin = "err" }',
  'fetch("https://example.com/ping").then(function () { report.fetch = "ALLOWED"; done() })',
  '  .catch(function (e) { report.fetch = "blocked: " + e.name; done() })',
  'var img = new Image()',
  'img.onload = function () { report.img = "ALLOWED" }',
  'img.onerror = function () { report.img = "blocked" }',
  'img.src = "https://example.com/x.png"',
  'setTimeout(done, 1200)',
  '<\\/script></body></html>',
].join('\\n')

function securityProbe(useBlob) {
  return new Promise((resolve) => {
    const host = document.getElementById('host')
    const frame = document.createElement('iframe')
    frame.sandbox = 'allow-scripts'
    frame.style.cssText = 'width:360px;height:211px;border:0'
    let url = null
    const onMessage = (event) => {
      if (event.source !== frame.contentWindow) return
      const data = event.data
      if (!data || !data.probe) return
      window.removeEventListener('message', onMessage)
      frame.remove()
      if (url) URL.revokeObjectURL(url)
      resolve(data.probe)
    }
    window.addEventListener('message', onMessage)
    if (useBlob) {
      url = URL.createObjectURL(new Blob([EVIL_HTML], { type: 'text/html' }))
      frame.src = url
    } else {
      frame.srcdoc = EVIL_HTML
    }
    host.appendChild(frame)
  })
}

/** blob 启动（延后 revoke）：跑 24 次看分布与异常值。 */
function bootBlobDeferred(html) {
  return new Promise((resolve) => {
    const host = document.getElementById('host')
    const frame = document.createElement('iframe')
    frame.sandbox = 'allow-scripts'
    frame.style.cssText = 'width:360px;height:211px;border:0'
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
    const t0 = performance.now()
    const onMessage = (event) => {
      if (event.source !== frame.contentWindow) return
      window.removeEventListener('message', onMessage)
      const dt = performance.now() - t0
      frame.remove()
      // 延后 revoke：boot 后立刻 revoke 理论上安全，但实测出现过一次 2.7s 异常值，
      // 这里刻意延后，避免把「revoke 竞争」误当成「blob 本身慢」。
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      resolve(dt)
    }
    window.addEventListener('message', onMessage)
    frame.src = url
    host.appendChild(frame)
  })
}

/** 批量 blob：一次性插入 n 张（延后 revoke），等全部 boot。 */
function bootBatchBlob(htmls) {
  return new Promise((resolve) => {
    const host = document.getElementById('host')
    const pending = new Set()
    const frames = []
    const urls = []
    const t0 = performance.now()
    const onMessage = (event) => {
      for (const frame of frames) {
        if (event.source !== frame.contentWindow) continue
        pending.delete(frame)
        if (pending.size === 0) {
          window.removeEventListener('message', onMessage)
          const dt = performance.now() - t0
          frames.forEach((f) => f.remove())
          setTimeout(() => urls.forEach((u) => URL.revokeObjectURL(u)), 1000)
          resolve(dt)
        }
        return
      }
    }
    window.addEventListener('message', onMessage)
    for (const html of htmls) {
      const frame = document.createElement('iframe')
      frame.sandbox = 'allow-scripts'
      frame.style.cssText = 'width:360px;height:211px;border:0'
      const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
      urls.push(url)
      frame.src = url
      pending.add(frame)
      frames.push(frame)
      host.appendChild(frame)
    }
  })
}

window.runBench = async () => {
  const htmls = []
  for (let i = 0; i < 24; i += 1) htmls.push(buildCardHtml(i))
  const sampleHtml = htmls[0]
  const sizeKb = Math.round(new Blob([sampleHtml]).size / 1024)

  const longTasks = collectLongTasks()
  await new Promise((r) => setTimeout(r, 200))

  // 0. 极简卡片：区分固定管线延迟 vs 内容成本
  const tinyBoots = []
  for (let i = 0; i < 6; i += 1) tinyBoots.push(await bootOne(buildTinyHtml(i)))
  tinyBoots.sort((a, b) => a - b)

  // 1. 单张启动延迟
  const singles = []
  for (let i = 0; i < 8; i += 1) singles.push(await bootOne(htmls[i % htmls.length]))
  singles.sort((a, b) => a - b)

  // 1b. blob URL 启动延迟（对照 srcdoc）
  const blobs = []
  for (let i = 0; i < 8; i += 1) blobs.push(await bootBlob(htmls[i % htmls.length]))
  blobs.sort((a, b) => a - b)

  // 1c. blob 分布（24 次，延后 revoke）：看异常值是否可复现
  const blobDist = []
  for (let i = 0; i < 24; i += 1) blobDist.push(await bootBlobDeferred(htmls[i % htmls.length]))
  blobDist.sort((a, b) => a - b)

  // 2. 一次性 24 张
  const before2 = longTasks.length
  const batchAll = await bootBatch(htmls)
  await new Promise((r) => setTimeout(r, 300))
  const longBatch = longTasks.slice(before2)

  // 3. 分批（每批 4 张）
  const before3 = longTasks.length
  const staggered = await bootStaggered(htmls, 4)
  await new Promise((r) => setTimeout(r, 300))
  const longStaggered = longTasks.slice(before3)

  // 4. 宿主侧纯计算（单张 × 20 次取中位数）
  const rawJson = JSON.stringify({
    schema: 'topomind.htmlcard-document', version: 1, title: '卡片',
    html: sampleHtml, summary: '摘要'.repeat(50), metadata: { generatedBy: 'ai' },
  })
  const computes = []
  for (let i = 0; i < 20; i += 1) computes.push(hostCompute(rawJson))
  const median = (list, key) => {
    const values = list.map((item) => item[key]).sort((a, b) => a - b)
    return values[Math.floor(values.length / 2)]
  }

  return {
    cardSizeKb: sizeKb,
    tinyBootMs: {
      median: tinyBoots[Math.floor(tinyBoots.length / 2)],
      min: tinyBoots[0],
      max: tinyBoots[tinyBoots.length - 1],
    },
    singleBootMs: { median: singles[Math.floor(singles.length / 2)], min: singles[0], max: singles[singles.length - 1] },
    blobBootMs: { median: blobs[Math.floor(blobs.length / 2)], min: blobs[0], max: blobs[blobs.length - 1] },
    blobDist24: {
      p50: blobDist[12],
      p90: blobDist[21],
      max: blobDist[23],
      over200ms: blobDist.filter((v) => v > 200).length,
    },
    batch24Ms: Math.round(batchAll),
    batch24BlobMs: Math.round(await bootBatchBlob(htmls)),
    batch24LongTasks: longBatch,
    staggered24Ms: Math.round(staggered),
    staggered24LongTasks: longStaggered,
    hostComputeMs: {
      parse: median(computes, 'parseMs'),
      hash: median(computes, 'hashMs'),
      build: median(computes, 'buildMs'),
      total: median(computes, 'totalMs'),
    },
    move: await moveTest(),
    security: { srcdoc: await securityProbe(false), blob: await securityProbe(true) },
    userAgent: navigator.userAgent,
  }
}
</script></body></html>`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function cdpReachable() {
  try {
    const r = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) })
    return r.ok
  } catch { return false }
}

async function main() {
  if (!ROOT.includes('tm-htmlcard-boot-bench')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  fs.mkdirSync(PROFILE, { recursive: true })
  fs.writeFileSync(PAGE_FILE, PAGE, 'utf8')

  const electronRoot = path.join(process.cwd(), 'node_modules', 'electron')
  const exe = path.join(electronRoot, 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
  if (!fs.existsSync(exe)) throw new Error('找不到 electron 可执行文件: ' + exe)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const spawned = spawn(exe, [PAGE_FILE, `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`], {
    cwd: process.cwd(), env, stdio: 'ignore', detached: false,
  })
  for (let i = 0; i < 60; i += 1) {
    if (await cdpReachable()) break
    await sleep(500)
  }
  if (!(await cdpReachable())) {
    spawned.kill()
    throw new Error('Electron 调试端口未就绪: ' + CDP_URL)
  }

  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const deadline = Date.now() + 20000
    let page = null
    while (Date.now() < deadline && !page) {
      for (const candidate of await browser.pages()) {
        try { if (candidate.url().includes('bench.html')) page = candidate } catch { /* 忽略 */ }
      }
      if (!page) await sleep(300)
    }
    if (!page) throw new Error('找不到 bench 页面')
    const result = await page.evaluate(() => window.runBench())
    console.log(JSON.stringify(result, null, 2))
  } finally {
    await browser.disconnect().catch(() => {})
    spawned.kill()
  }
}

main().catch((error) => {
  console.error('BENCH_ERROR', error)
  process.exitCode = 1
})
