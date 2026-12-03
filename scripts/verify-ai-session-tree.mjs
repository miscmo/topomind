/**
 * Pi 会话树主进程投影的离线回归（零 Electron / 零外网 / 秒级）。
 *
 * 用项目自己的 pi-session-store 在临时工作区写一份真实 JSONL，再验证
 * treeSnapshot() / entryDetail() 的树结构、分支、原文行、空会话与缺失条目。
 * 不解析 JSONL 是硬约束：这里所有断言都落在 SDK 的 getTree()/getBranch() 之上。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const sdk = await import('@earendil-works/pi-coding-agent')
const { createPiSessionStore } = await import('../electron/services/pi-session-store.js')

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-tree-poc-'))
const store = createPiSessionStore({ getWorkDir: () => workDir, loadSdk: async () => sdk })
const id = 'tree-test-001'

const manager = await store.getSessionManager(id)
manager.appendSessionInfo('会话树测试')
manager.appendMessage({ role: 'user', content: '第一条问题：会话树怎么画？', timestamp: Date.now() })
manager.appendMessage({
  role: 'assistant',
  content: [{ type: 'text', text: '按 parentId 展成缩进树。' }],
  api: 'openai-completions',
  provider: 'mock',
  model: 'mock-model',
  usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0012 } },
  stopReason: 'stop',
  timestamp: Date.now(),
})

const snap = await store.treeSnapshot(id)
const flat = []
const walk = (node) => { flat.push({ id: node.id, type: node.type, role: node.role, depth: node.depth, inPath: node.inPath, isLeaf: node.isLeaf, childCount: node.childCount, preview: node.preview, tokens: node.tokens, cost: node.cost, parentId: node.parentId, order: node.order }); node.children.forEach(walk) }
snap.nodes.forEach(walk)
console.log('SNAPSHOT', JSON.stringify({
  ok: snap.ok, reason: snap.reason, stats: snap.stats, leafId: snap.leafId,
  branchIds: snap.branchIds, rawLineCount: snap.rawLines.length,
  rawTruncated: snap.rawTruncated, filePath: Boolean(snap.filePath), nodes: flat,
}, null, 2))

const first = flat[0]
const detail = await store.entryDetail(id, first.id)
console.log('DETAIL', JSON.stringify({ ok: detail.ok, reason: detail.reason, truncated: detail.truncated, jsonHead: detail.json.slice(0, 160) }))

// 分叉场景：从第一条 user 消息开一条新分支，验证 children / inPath / branchPoints 投影。
const forked = await store.getSessionManager(id)
const branchFromId = forked.getEntries()[1].id
forked.branch(branchFromId)
forked.appendMessage({ role: 'user', content: '换个问法：还能画成图吗？', timestamp: Date.now() })
const forkedSnap = await store.treeSnapshot(id)
const forkRows = []
const walkFork = (node) => {
  forkRows.push({ id: node.id, depth: node.depth, inPath: node.inPath, isLeaf: node.isLeaf, childCount: node.childCount, preview: node.preview })
  node.children.forEach(walkFork)
}
forkedSnap.nodes.forEach(walkFork)
console.log('FORK', JSON.stringify({
  totalEntries: forkedSnap.stats.totalEntries, branchPoints: forkedSnap.stats.branchPoints,
  leafId: forkedSnap.leafId, branchIds: forkedSnap.branchIds, rows: forkRows,
}, null, 2))

const blank = await store.treeSnapshot('no-such-session')
console.log('EMPTY', JSON.stringify({ ok: blank.ok, reason: blank.reason, nodes: blank.nodes.length }))

const bad = await store.entryDetail(id, 'not-a-real-entry')
console.log('MISSING', JSON.stringify({ ok: bad.ok, reason: bad.reason }))

const list = await store.list()
console.log('LIST', JSON.stringify({ count: list.sessions.length, first: list.sessions[0] }))

fs.rmSync(workDir, { recursive: true, force: true })

const ok = snap.ok === true && snap.reason === 'ok' && snap.stats.totalEntries >= 3
  && snap.branchIds.length >= 3 && snap.rawLines.length >= 1
  && flat.every((row) => typeof row.id === 'string' && row.parentId !== undefined)
  // lane 视图的行序真源：每个节点都带 getEntries() 的写盘索引，且互不重复。
  && flat.every((row) => Number.isInteger(row.order) && row.order >= 0)
  && new Set(flat.map((row) => row.order)).size === flat.length
  && detail.ok === true && detail.json.length > 20
  && blank.ok === true && blank.reason === 'no_file'
  && bad.ok === true && bad.reason === 'not_found'
  && forkedSnap.stats.branchPoints >= 1
  && forkRows.some((row) => row.inPath === false)
  && forkedSnap.branchIds.length >= 1
console.log(ok ? 'SESSION_TREE_VERIFIED' : 'SESSION_TREE_VERIFY_FAILED')
if (!ok) process.exitCode = 1
