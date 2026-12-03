/**
 * Pi 会话树「渲染层纯投影」离线回归（零 Electron / 零外网 / 秒级）。
 *
 * 用 esbuild 把 TS 纯函数编译成内存 ESM 后直接 import，覆盖 2026-12-02 用户定调的
 * 「主线链表 + 旁路折叠」模型：
 *   1. 无分叉 = 纯列表：零折叠控件、零缩进、零树杈；
 *   2. 分叉点才出现控件，且只收纳旁路；主线永不断开、恒 railDepth 0；
 *   3. 旁路由默认只露头节点，每条独立按 10 条分页；三分叉 = 1 主线 + 2 旁路头；
 *   4. 收起分叉点只藏旁路；搜索命中被折叠的旁路时自动展开并跳过分页上限；
 *   5. 当前路径视图只留主线；原始 JSONL 的筛选 / 着色不改写原文。
 * 不碰主进程、不写临时文件，因此可以和 verify:ai:session:tree 一起秒级复跑。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { transform } from 'esbuild'

const sourcePath = new URL(
  '../src/features/ai-agent/sessionTree/model/sessionTreeProjection.ts',
  import.meta.url,
)
const source = fs.readFileSync(sourcePath, 'utf8')
const { code } = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' })
const m = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)

function makeNode({ id, type = 'message', role, children = [], inPath = true, preview }) {
  return {
    id,
    parentId: null,
    timestamp: '2026-12-02T10:00:00.000Z',
    depth: 0,
    type,
    preview: preview ?? `正文 ${id}`,
    chars: 8,
    role,
    childCount: children.length,
    inPath,
    isLeaf: children.length === 0,
    children,
  }
}

const base = { forkExpanded: {}, branchPage: {}, filter: 'all', query: '' }
const entries = (items) => items.filter((item) => item.kind === 'entry')
const moreItems = (items) => items.filter((item) => item.kind === 'more')
const heads = (items) => entries(items).filter((item) => item.head)
const forks = (items) => entries(items).filter((item) => item.fork)

assert.equal(m.SESSION_TREE_INITIAL_VISIBLE, 1, '旁路头节点算第 1 条')
assert.equal(m.SESSION_TREE_PAGE_SIZE, 10, '每次「查看更多」多给 10 条')

// ---- 1) 线性会话：纯链表，一个折叠控件都不该有 ----
const assistant = makeNode({ id: 'c', role: 'assistant' })
const user = makeNode({ id: 'b', role: 'user', children: [assistant] })
const root = makeNode({ id: 'a', type: 'session_info', children: [user] })

const linear = m.buildTimeline([root], base)
assert.equal(linear.length, 3, '单链渲染 3 行')
assert.ok(linear.every((item) => item.kind === 'entry'), '单链不出现 more / 分支头')
assert.ok(linear.every((item) => item.railDepth === 0), '单链 railDepth 恒 0')
assert.equal(forks(linear).length, 0, '单链零折叠控件')
assert.equal(heads(linear).length, 0, '单链零旁路头')
assert.ok(linear.every((item) => item.side === false), '单链无旁路区')

const userOnly = m.buildTimeline([root], { ...base, filter: 'userOnly' })
assert.equal(entries(userOnly).length, 2, '仅提问 = USER + dimmed 主线容器')
assert.ok(!userOnly.some((item) => item.kind === 'entry' && item.row.node.role === 'assistant'))
assert.ok(userOnly.some((item) => item.row.dimmed), '主线祖先降级为路径容器')

// ---- 2) 二分叉：主线平铺，旁路只露头节点 ----
function makeSideChain(prefix, length, preview) {
  const tail = makeNode({ id: `${prefix}-${length}`, role: 'assistant', inPath: false, preview })
  let cursor = tail
  for (let i = length - 1; i >= 1; i -= 1) {
    cursor = makeNode({
      id: `${prefix}-${i}`, role: i % 2 ? 'user' : 'assistant', inPath: false,
      children: [cursor], preview,
    })
  }
  return cursor
}

const mainTail = makeNode({ id: 'm2', role: 'assistant' })
const mainHead = makeNode({ id: 'm1', role: 'user', children: [mainTail] })
const side1 = makeSideChain('s1', 15, '旁路正文')
const forkRoot = makeNode({
  id: 'f', type: 'session_info', children: [mainHead, side1],
})

const forked = m.buildTimeline([forkRoot], base)
const forkRows = entries(forked)
assert.equal(forkRows.filter((item) => item.side === false).length, 3, '主线 3 条全部保留')
assert.ok(forkRows.filter((item) => item.side === false).every((item) => item.railDepth === 0),
  '主线永不缩进')
assert.equal(forks(forked).length, 1, '只有分叉点带折叠控件')
assert.equal(forks(forked)[0].fork.key, 'f')
assert.equal(forks(forked)[0].fork.sideCount, 1, '二分叉 = 1 条旁路')
assert.equal(forks(forked)[0].fork.expanded, true, '顶层分叉点默认展开到只露旁路头')
assert.equal(heads(forked).length, 1, '默认只看到旁路链的第一个节点')
assert.equal(heads(forked)[0].railDepth, 1, '旁路缩进一级')
assert.equal(heads(forked)[0].side, true)
assert.equal(forkRows.filter((item) => item.side === true).length, 1, '旁路只露 1 条')
assert.equal(moreItems(forked).length, 1, '旁路末尾有「查看更多」')
assert.ok(moreItems(forked)[0].label.includes('10 条'), '每次多给 10 条')
assert.equal(moreItems(forked)[0].remaining, 14)

const collapsed = m.buildTimeline([forkRoot], { ...base, forkExpanded: { f: false } })
assert.equal(entries(collapsed).filter((item) => item.side === false).length, 3,
  '收起分叉点后主线仍然完整')
assert.equal(entries(collapsed).filter((item) => item.side === true).length, 0,
  '收起只藏旁路，不动主线')
assert.equal(moreItems(collapsed).length, 0)
assert.equal(forks(collapsed)[0].fork.expanded, false)

const paged = m.buildTimeline([forkRoot], { ...base, branchPage: { 'f:s1-1': 11 } })
assert.equal(entries(paged).filter((item) => item.side === true).length, 11,
  '头节点 1 条 + 首次查看更多 10 条 = 11 条')
assert.equal(moreItems(paged)[0].remaining, 4)

const allShown = m.buildTimeline([forkRoot], { ...base, branchPage: { 'f:s1-1': 15 } })
assert.equal(moreItems(allShown).length, 0, '展示完不再出现「查看更多」')
assert.equal(heads(allShown)[0].head.remaining, 0)

// ---- 3) 三分叉：1 条主线 + 2 个旁路头，各有树杈标记 ----
const side2 = makeSideChain('s2', 3, '第二条旁路')
const triple = makeNode({
  id: 'f3', type: 'session_info', children: [mainHead, side1, side2],
})
const tripled = m.buildTimeline([triple], base)
assert.equal(forks(tripled)[0].fork.sideCount, 2, '3 个子级 = 2 条旁路')
assert.equal(heads(tripled).length, 2, '展开后默认只露两个旁路头节点')
assert.ok(heads(tripled).every((item) => item.railDepth === 1 && item.side === true))
assert.equal(entries(tripled).filter((item) => item.side === false).length, 3,
  '主线仍是无缩进的 3 条')

// ---- 4) 搜索命中被折叠的旁路：自动展开并跳过分页上限 ----
const hidden = makeSideChain('hit', 8, '隐藏关键词')
const searchRoot = makeNode({
  id: 'fs', type: 'session_info', children: [mainHead, hidden],
})
const noSearch = m.buildTimeline([searchRoot], {
  ...base, forkExpanded: { fs: false }, branchPage: { 'fs:hit-1': 1 },
})
assert.equal(entries(noSearch).filter((item) => item.side === true).length, 0, '收起时旁路不可见')

const searched = m.buildTimeline([searchRoot], {
  ...base, forkExpanded: { fs: false }, branchPage: { 'fs:hit-1': 1 },
  query: '隐藏关键词',
})
assert.equal(forks(searched)[0].fork.expanded, true, '搜索强制展开分叉点')
assert.ok(entries(searched).filter((item) => item.side === true).length > 1,
  '搜索跳过 10 条分页上限，直接露出全部命中项')
assert.equal(moreItems(searched).length, 0, '命中旁路不再需要「查看更多」')
assert.ok(entries(searched).some((item) => item.row.matched), '命中节点带 matched 标记')
assert.ok(entries(searched).some((item) => item.row.dimmed), '主线骨架降级为路径容器')

// ---- 5) 当前路径视图：只留主线，零旁路 / 零控件 ----
const onlyPath = m.buildTimeline([triple], { ...base, mode: 'path' })
assert.equal(entries(onlyPath).length, 3)
assert.ok(onlyPath.every((item) => item.kind === 'entry' && item.railDepth === 0))
assert.equal(forks(onlyPath).length, 0, 'path 视图不产生折叠控件')
assert.equal(heads(onlyPath).length, 0, 'path 视图不产生旁路头')

const pathFiltered = m.buildTimeline([triple], { ...base, mode: 'path', filter: 'userOnly' })
assert.ok(pathFiltered.some((item) => item.kind === 'entry' && item.row.node.id === 'm1'),
  'path 视图同样响应过滤')

// ---- 6) 原始 JSONL：筛选 / 搜索 / 着色都不改写原文 ----
const lines = [
  '{"type":"session","id":"s1"}',
  '{"type":"message","id":"m1","parentId":"h","message":{"role":"user","content":"hi"}}',
  '{"type":"message","id":"m2","parentId":"m1","message":{"role":"assistant","content":[]}}',
]
const all = m.filterRawLines(lines, 'all', '')
assert.equal(all.rows.length, 3)
assert.equal(all.total, 3)

const users = m.filterRawLines(lines, 'userOnly', '')
assert.equal(users.rows.length, 1, '原始 JSONL 的消息类型筛选必须生效')
assert.equal(users.rows[0].role, 'user')
assert.equal(users.rows[0].index, 2, '保留真实磁盘行号')

const messages = m.filterRawLines(lines, 'messages', '')
assert.equal(messages.rows.length, 2)

const hit = m.filterRawLines(lines, 'all', 'm2')
assert.equal(hit.rows.length, 1, '原始 JSONL 的搜索必须生效')
assert.equal(hit.rows[0].index, 3)

const sample = '{"type":"session","n":12,"ok":true,"s":"a b"}'
const tokens = m.tokenizeJson(sample)
assert.equal(tokens.map((token) => token.text).join(''), sample, '着色切片必须逐字可还原')
assert.ok(tokens.some((token) => token.kind === 'key' && token.text === '"type"'))

const segments = m.highlightSegments('xxSESSIONyy', 'session')
assert.equal(segments.map((segment) => segment.text).join(''), 'xxSESSIONyy')
assert.ok(segments.some((segment) => segment.match))

const broken = m.parseRawLine('{"type":"message","mes', 1)
assert.equal(broken.type, 'raw', '被截断的行不能猜类型')
assert.equal(broken.parseOk, false)

console.log('SESSION_TREE_PROJECTION_VERIFIED')
