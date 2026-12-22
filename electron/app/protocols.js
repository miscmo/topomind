// @ts-check
/**
 * 自定义协议：topomind://（渲染层静态资源）与 local-file://（受限本地文件访问）。
 *
 * - local-file:// 只服务四类请求：tm-card（HTML 卡片文档，走渲染层同一份模板真源）、
 *   tm-db（导入型文档字节，从 SQLite 的 documents.content_bytes 流出）、
 *   tm-blob（远程存储的本地回源缓存，经存储门面授权只读取缓存根内普通文件）、
 *   以及工作目录内白名单路径（_attach / _docs/_files / _docs/assets）的普通文件。
 * - topomind:// 以同源标准 scheme 提供 dist/，规避 file:// 下 ES module 被 CORS 拦截。
 */
import { app, protocol, net } from 'electron';
import nodePath from 'path';
import nodeFs from 'fs';
import { pathToFileURL } from 'url';
import { getActiveDatabase, openDatabase } from '../db-service.js';
import { getCachedStorageFacade } from '../services/storage/storage-runtime.js';
import { BLOB_URL_HOST, parseBlobCacheUrl } from '../services/storage/storage-cache.js';
import { sniffBlobMimeType } from '../services/blob-mime.js';
import LogService from '../log-service.js';
import { buildHtmlCardSrcDoc, HTMLCARD_CSP, HTMLCARD_SANDBOX } from '../htmlcard-srcdoc.generated.js';
import {
  DIST_RENDERER_DIR,
  RENDERER_SCHEME,
  resolveDockIconPath,
} from './paths.js';
import {
  parseLocalFileUrl,
  isAllowedLocalFilePath,
  isImportedPayloadParts,
  importedPayloadMimeType,
} from './security.js';

/** scheme 特权必须在 app ready 之前注册；入口 main.js 导入期立即调用。 */
export function registerCustomSchemes() {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'local-file', privileges: { standard: true, supportFetchAPI: true, secure: true, stream: true } },
    // 渲染进程主协议：用自定义特权协议提供 dist/，规避 file:// 下 ES module (crossorigin)
    // 被 CORS 拦截导致白屏（dev 用 http://localhost 无此问题）。standard+secure 让模块按同源加载。
    { scheme: 'topomind', privileges: { standard: true, supportFetchAPI: true, secure: true, stream: true, bypassCSP: false } },
  ]);
}

/** @param {string} p @returns {string} */
function mimeFromPath(p) {
  const ext = nodePath.extname(p).toLowerCase();
  /** @type {Record<string, string>} */
  const map = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.cjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.eot': 'application/vnd.ms-fontobject',
    '.map': 'application/json; charset=utf-8',
    '.wasm': 'application/wasm',
  };
  return map[ext] || 'application/octet-stream';
}

/** @param {Request} request @returns {Response | Promise<Response>} */
function handleRendererSchemeRequest(request) {
  try {
    const url = new URL(request.url);
    let rel = url.pathname || '';
    // 去掉开头的一个或多个斜杠；保留 './' 形式（loadURL 用 topomind://./index.html）
    rel = rel.replace(/^\/+/, '');
    if (rel.startsWith('./')) rel = rel.slice(2);
    if (!rel) rel = 'index.html';
    const target = nodePath.join(DIST_RENDERER_DIR, rel);
    const resolvedTarget = nodePath.normalize(target);
    const resolvedRoot = nodePath.resolve(DIST_RENDERER_DIR);
    // 防御路径穿越
    if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + nodePath.sep)) {
      return new Response('Forbidden', { status: 403 });
    }
    if (!nodeFs.existsSync(resolvedTarget) || !nodeFs.statSync(resolvedTarget).isFile()) {
      return new Response('Not found', { status: 404 });
    }
    // Vite 产物 assets/ 下带内容 hash 的文件永不变更，交给 Chromium 长期缓存 +
    // V8 code cache：实测「重新编译后首次冷启动」first-frame 7~15s、紧接着再启
    // 只有 ~600ms，差额基本是重复解析求值。index.html 与无 hash 资源仍必须
    // no-cache，否则新构建的入口会被旧缓存挡住导致白屏。
    const immutableAsset = rel.startsWith('assets/') && /-[A-Za-z0-9_-]{6,}\.[A-Za-z0-9]+$/.test(rel);
    // nodeFs 支持 asar，打包后也能读到 app.asar/dist 下的资源。
    const data = nodeFs.readFileSync(resolvedTarget);
    // 关键修复：Node 对 <8KB 小文件（恰是 index.html 与若干小 chunk）的
    // readFileSync 会复用内部 Buffer 内存池（byteOffset≠0，buffer 远大于内容）。
    // 直接把 Buffer 当 Response body 交给 protocol.handle 跨进程序列化时，
    // Chromium 按整个 pool buffer 取字节而非视图范围，导致 body 错乱/为空 → 白屏。
    // 用 new Uint8Array(data) 拷贝成独立 ArrayBuffer（offset 0、长度精确）即可稳定。
    return new Response(new Uint8Array(data), {
      status: 200,
      headers: {
        'Content-Type': mimeFromPath(resolvedTarget),
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': immutableAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
      },
    });
  } catch (err) {
    // eslint-disable-next-line no-console -- 主进程启动期协议兜底日志：异常时日志服务未必可用，console 是最后可见信号
    console.error('[topomind protocol] error', err);
    return new Response('Not found', { status: 404 });
  }
}

/** macOS Dock 图标：BrowserWindow.icon 在 macOS 上被 Electron 忽略，必须运行时 setIcon。 */
export function setDockIcon() {
  // BrowserWindow.icon 在 macOS 上被 Electron 忽略；dev 模式跑的是 Electron 自带 bundle，
  // Dock 默认显示 Electron 图标。必须显式设置运行时 Dock 图标才会显示自定义图标。
  if (process.platform === 'darwin' && app.dock && typeof app.dock.setIcon === 'function') {
    const dockIconPath = resolveDockIconPath();
    if (dockIconPath) {
      try {
        app.dock.setIcon(dockIconPath);
      } catch (err) {
        // eslint-disable-next-line no-console -- 主进程启动期协议兜底日志：异常时日志服务未必可用，console 是最后可见信号
        console.error('[app:dock-icon] failed to set dock icon:', err);
      }
    }
  }
}

/** app ready 之后注册两类协议 handler。 */
export function registerProtocolHandlers() {
  protocol.handle('local-file', async (request) => {
    try {
      // SQLite 字节协议：local-file://tm-db/<docId>/<name> 直接由库里的
      // documents.content_bytes 流出，不对应任何物理目录（导入型文档只读阅读器）。
      const parsedUrl = new URL(request.url);
      // 回源缓存协议：local-file://tm-blob/<storeId>/<key>。缓存路径按 blob_key 落盘
      // （v3/<uuid> 不含 _attach 段），不能走工作目录白名单；授权边界收口在存储门面
      // resolveCachedBlobPath —— 只允许缓存根内的普通文件（拒绝越界 / 符号链接 / 非缓存 key）。
      if (parsedUrl.hostname === BLOB_URL_HOST) {
        const currentWorkDir = LogService.getCurrentWorkDir();
        if (!currentWorkDir) return new Response('Access denied', { status: 403 });
        const parsedBlob = parseBlobCacheUrl(request.url);
        if (!parsedBlob) return new Response('Access denied', { status: 403 });
        const facade = getCachedStorageFacade();
        const blobPath = facade?.resolveCachedBlobPath?.(parsedBlob.storeId, parsedBlob.key) || null;
        if (!blobPath) return new Response('Not found', { status: 404 });
        try {
          // 魔数优先判定 Content-Type：v3 blob key 无扩展名，不能靠路径猜。
          const head = Buffer.alloc(512);
          const fd = nodeFs.openSync(blobPath, 'r');
          let bytesRead = 0;
          try {
            bytesRead = nodeFs.readSync(fd, head, 0, head.length, 0);
          } finally {
            nodeFs.closeSync(fd);
          }
          const contentType = sniffBlobMimeType(head.subarray(0, bytesRead), parsedBlob.key);
          const res = await net.fetch(pathToFileURL(blobPath).href);
          if (!res.ok || !res.body) return new Response('Not found', { status: 404 });
          return new Response(res.body, {
            status: 200,
            headers: {
              'content-type': contentType,
              'cache-control': 'private, max-age=3600',
            },
          });
        } catch (blobErr) {
          // eslint-disable-next-line no-console -- 主进程协议兜底日志：异常时日志服务未必可用，console 是最后可见信号
          console.error('tm-blob protocol error', blobErr);
          return new Response('Not found', { status: 404 });
        }
      }
      // HTML 卡片文档：local-file://tm-card/<docId>?v=<version>。
      //
      // 【为什么必须是协议而不是 srcdoc / blob: / data:】这三类都是本地 scheme，浏览器会让
      // 文档**继承宿主 CSP**；宿主 script-src 没有 'unsafe-inline'，卡片里的内联脚本
      // （宿主注入的 runtime + 模型自己写的）会被整片拦掉 —— 表现为「静态 HTML 能显示、
      // 但 window.tm 不存在、卡片完全不交互」。只有真实响应才不继承，卡片自己的 CSP 才生效。
      //
      // 只服务 type='htmlcard'：绝不能把这条路变成「任意文档都能当 HTML 打开」的通道。
      if (parsedUrl.hostname === 'tm-card') {
        const parts = parsedUrl.pathname.split('/').filter(Boolean).map(decodeURIComponent);
        const docId = parts[0] || '';
        const currentWorkDir = LogService.getCurrentWorkDir();
        if (!currentWorkDir) return new Response('Access denied', { status: 403 });
        if (!/^doc_[0-9a-f]{32}$/i.test(docId)) return new Response('Not found', { status: 404 });
        const conn = getActiveDatabase(currentWorkDir) || openDatabase(currentWorkDir);
        const row = conn.db.prepare('SELECT type, content_json FROM documents WHERE id = ? AND deleted_at IS NULL').get(docId);
        if (!row || row.type !== 'htmlcard') return new Response('Not found', { status: 404 });
        let modelHtml = '';
        try {
          const parsed = JSON.parse(row.content_json || '{}');
          if (typeof parsed?.html === 'string') modelHtml = parsed.html;
        } catch { modelHtml = ''; }
        const body = buildHtmlCardSrcDoc(modelHtml);
        return new Response(body, {
          status: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            // 卡片自己的 CSP（与文档内 meta 同一份真源）+ 响应级 sandbox 兜底：
            // 就算 iframe 属性被谁改掉，这个文档也仍然是 opaque origin、不能弹窗/导航/提交表单。
            'content-security-policy': `${HTMLCARD_CSP}; sandbox ${HTMLCARD_SANDBOX}`,
            // 内容随写盘变化，URL 又只带版本号；no-store 防止任何中间层把旧源码喂给新 iframe。
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          },
        });
      }
      if (parsedUrl.hostname === 'tm-db') {
        const currentWorkDir = LogService.getCurrentWorkDir();
        if (!currentWorkDir) return new Response('Access denied', { status: 403 });
        const parts = parsedUrl.pathname.split('/').filter(Boolean).map(decodeURIComponent);
        const docId = parts[0] || '';
        const conn = getActiveDatabase(currentWorkDir) || openDatabase(currentWorkDir);
        const row = conn.db.prepare('SELECT content_bytes, mime, source_name FROM documents WHERE id = ? AND deleted_at IS NULL').get(docId);
        if (!row || !row.content_bytes) return new Response('Not found', { status: 404 });
        return new Response(Buffer.from(row.content_bytes), {
          status: 200,
          headers: { 'content-type': row.mime || 'text/html; charset=utf-8' },
        });
      }
      const filePath = parseLocalFileUrl(request.url);
      // Validate that it's within current workspace
      const currentWorkDir = LogService.getCurrentWorkDir();
      if (currentWorkDir && isAllowedLocalFilePath(currentWorkDir, filePath)) {
        try {
          // 导入型文档载荷走显式 Content-Type：net.fetch(file:) 的 mime 不稳定，
          // HTML 若带 charset=utf-8 会覆盖 GBK 文档的 <meta charset>，且未来 PDF
          // 需要 application/pdf 才能被 iframe/PDF viewer 正确识别。
          const relativeParts = nodePath.relative(nodePath.resolve(currentWorkDir), nodePath.resolve(filePath))
            .split(nodePath.sep).filter(Boolean);
          if (isImportedPayloadParts(relativeParts)) {
            return new Response(nodeFs.readFileSync(filePath), {
              status: 200,
              headers: { 'content-type': importedPayloadMimeType(filePath) },
            });
          }
          const res = await net.fetch(pathToFileURL(filePath).href);
          return res;
        } catch (fetchErr) {
          // eslint-disable-next-line no-console -- 主进程启动期协议兜底日志：异常时日志服务未必可用，console 是最后可见信号
          console.error('net.fetch error on local-file:', fetchErr);
          return new Response('Not found', { status: 404 });
        }
      }
      return new Response('Access denied', { status: 403 });
    } catch (err) {
      // eslint-disable-next-line no-console -- 主进程启动期协议兜底日志：异常时日志服务未必可用，console 是最后可见信号
      console.error('local-file protocol error', err);
      return new Response('Not found', { status: 404 });
    }
  });

  // 渲染进程主协议：以 topomind:// 提供 dist/ 资源（同源、按标准 web origin 加载 ES module）。
  protocol.handle(RENDERER_SCHEME, (request) => handleRendererSchemeRequest(request));
}
