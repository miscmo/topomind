/**
 * Pi 会话树「lane / git graph 布局」离线回归（零 Electron / 零外网 / 秒级）。
 *
 * esbuild 把 laneLayout.ts 连同它依赖的投影纯函数打成一个内存 ESM，直接 import。
 * 覆盖用户提供原型的五条核心规则：
 *   1. 行 = 写盘顺序（order），单链只有 1 列、全部同列竖线；
 *   2. 分叉时主线孩子继承父列，其余子节点各开新列，跨列只打一个肘形；
 *   3. 分支末行之后释放列，后续新分支复用最小空列，画布宽度 ≈ 峰值并行度；
 *   4. 三分叉 = 1 主线 + 2 旁路，两条肘形的折角按 10 + i*6 错开；
 *   5. checkout 只做视觉预览：预览 head 换到旁支后，该支自动回到最左列；
 *   6. 过滤 / 搜索只做 dim / 命中标记，绝不删行（删行会断折线）；
 *   7. 轨道模式把所有行压成同一高度，混合模式只让当前路径保持完整高度。
 * 纯函数不碰 IPC、不写盘，可以和其余树回归一起秒级复跑。
 */
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const entry = fileURLToPath(new URL(
  '../src/features/ai-agent/sessionTree/model/laneLayout.ts',
  import.meta.url,
))
const result = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  target: 'es2022',
})
const code = result.outputFiles[0].text
const m = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)

/** 构造带写盘顺序的最小节点；树结构完全由 parentId + order 决定。 */
function tree(specs) {
  const byId = new Map()
  for (const spec of specs) {
    byId.set(spec.id, {
      id: spec.id,
      parentId: spec.parentId ?? null,
      timestamp: '2026-12-02T10:00:00.000Z',
      depth: spec.depth ?? 0,
      type: spec.type ?? 'message',
      preview: spec.preview ?? `正文 ${spec.id}`,
      chars: 8,
      role: spec.role ?? 'assistant',
      childCount: 0,
      inPath: spec.inPath ?? true,
      isLeaf: false,
      order: spec.order,
      children: [],
    })
  }
  const roots = []
  for (const spec of specs) {
    const node = byId.get(spec.id)
    const parent = node.parentId ? byId.get(node.parentId) : null
    if (parent) parent.children.push(node)
    else roots.push(node)
  }
  for (const node of byId.values()) {
    node.childCount = node.children.length
    node.isLeaf = node.children.length === 0
  }
  return roots
}

const rowOf = (layout, id) => layout.rows.find((row) => row.node.id === id)
const elbows = (layout) => layout.paths.filter((path) => path.kind === 'elbow')
const ticks = (layout) => layout.paths.filter((path) => path.kind === 'tick')

// ---- 1) 单链：1 列、零肘形、行按 order 递增、混合视图全为完整高度 ----
const linear = tree([
  { id: 'a', order: 0, type: 'session_info', role: undefined },
  { id: 'b', parentId: 'a', order: 1, role: 'user' },
  { id: 'c', parentId: 'b', order: 2, role: 'assistant' },
])
const l1 = m.computeLaneLayout(linear, { headId: 'c' })
assert.equal(l1.lanes, 1, '单链只占 1 列')
assert.equal(l1.segments, 1, '单链只有 1 个 segment')
assert.equal(l1.peak, 1, '单链峰值并行度 1')
assert.deepEqual(l1.rows.map((row) => row.node.id), ['a', 'b', 'c'], '行序 = 写盘顺序')
assert.ok(l1.rows.every((row) => row.lane === 0), '单链所有节点同列')
assert.equal(elbows(l1).length, 0, '单链没有肘形折角')
assert.equal(ticks(l1).length, 3, '每行都有一条圆点到卡片的 tick')
assert.equal(l1.paths.filter((path) => path.kind === 'straight').length, 2, '两条同列竖线')
assert.ok(l1.rows.every((row) => row.active), '单链全在 head 祖先链上')
assert.ok(l1.rows.every((row) => row.h === 52), '混合模式当前路径用完整高度')
assert.ok(l1.rows.every((row, i) => i === 0 || row.y > l1.rows[i - 1].y), 'y 严格递增')
assert.equal(l1.headPath[0], 'c', 'headPath 从 head 回溯')

const rail = m.computeLaneLayout(linear, { headId: 'c', mode: 'rail' })
assert.ok(rail.rows.every((row) => row.h === 28), '轨道模式全部压成细条')

// ---- 2) 二分叉：主线继承父列，旁支开新列并画一条肘形 ----
const fork2 = tree([
  { id: 'a', order: 0, type: 'session_info', role: undefined },
  { id: 'b', parentId: 'a', order: 1, role: 'user' },
  { id: 'c', parentId: 'b', order: 2, role: 'assistant' },
  { id: 'd', parentId: 'b', order: 3, role: 'assistant', inPath: false, preview: '旁支回答' },
  { id: 'e', parentId: 'd', order: 4, role: 'assistant', inPath: false },
])
const l2 = m.computeLaneLayout(fork2, { headId: 'c' })
assert.equal(l2.lanes, 2, '二分叉占 2 列')
assert.equal(l2.segments, 2, '二分叉 = 主线 segment + 旁支 segment')
assert.equal(rowOf(l2, 'c').lane, 0, '主线孩子继承父列')
assert.equal(rowOf(l2, 'd').lane, 1, '旁支开新列')
assert.equal(rowOf(l2, 'e').lane, 1, '旁支后代沿用同列')
assert.equal(elbows(l2).length, 1, '只有 b → d 一条跨列肘形')
assert.ok(elbows(l2)[0].d.includes('L 10 '), '肘形从父列横穿到子列')
assert.equal(rowOf(l2, 'b').forks, 2, '分叉点带 childCount 徽标数据')
assert.equal(rowOf(l2, 'd').active, false, '旁支不在当前 head 祖先链上')
assert.equal(rowOf(l2, 'd').h, 28, '混合模式旁支压成细条')

// ---- 3) 列释放后复用：第二个分叉不应把画布撑到 3 列 ----
const reused = tree([
  { id: 'a', order: 0, type: 'session_info', role: undefined },
  { id: 'b', parentId: 'a', order: 1, role: 'user' },
  { id: 'c', parentId: 'b', order: 2, role: 'assistant' },
  { id: 'd', parentId: 'b', order: 3, role: 'assistant', inPath: false },
  { id: 'e', parentId: 'c', order: 4, role: 'assistant' },
  { id: 'f', parentId: 'c', order: 5, role: 'assistant', inPath: false },
])
const l3 = m.computeLaneLayout(reused, { headId: 'e' })
assert.equal(l3.segments, 3, '共 3 个 segment（1 主线 + 2 旁支）')
assert.equal(l3.lanes, 2, '第一支结束后释放列，第二支复用，画布仍只有 2 列')
assert.equal(rowOf(l3, 'd').lane, 1, '第一条旁支用列 1')
assert.equal(rowOf(l3, 'f').lane, 1, '第二条旁支复用列 1')
assert.ok(l3.lanes < l3.segments, '列数 = 峰值并行度，不等于分支总数')

// ---- 4) 三分叉：1 主线 + 2 旁路，两条肘形折角错开 ----
const fork3 = tree([
  { id: 'a', order: 0, type: 'session_info', role: undefined },
  { id: 'b', parentId: 'a', order: 1, role: 'user' },
  { id: 'c', parentId: 'b', order: 2, role: 'assistant' },
  { id: 'd', parentId: 'b', order: 3, role: 'assistant', inPath: false },
  { id: 'e', parentId: 'b', order: 4, role: 'assistant', inPath: false },
  // 两条旁支都要有后续节点才会「同时活着」；单行 leaf 会立刻释放列（见用例 3）。
  { id: 'd2', parentId: 'd', order: 5, role: 'user', inPath: false },
  { id: 'e2', parentId: 'e', order: 6, role: 'user', inPath: false },
])
const l4 = m.computeLaneLayout(fork3, { headId: 'c' })
assert.equal(l4.lanes, 3, '三分叉占 3 列')
assert.equal(rowOf(l4, 'b').forks, 3, '分叉点有 3 个子级')
assert.equal(new Set([rowOf(l4, 'c').lane, rowOf(l4, 'd').lane, rowOf(l4, 'e').lane]).size, 3,
  '主线 + 两条旁路各占一列')
const twoElbows = elbows(l4)
assert.equal(twoElbows.length, 2, '两条跨列肘形')
assert.notEqual(twoElbows[0].d, twoElbows[1].d, '多叉折角按 10 + i*6 错开，不叠在同一 y')
const dropY = (d) => Number(d.match(/L 10 (\d+(?:\.\d+)?)/)?.[1])
assert.ok(dropY(twoElbows[1].d) > dropY(twoElbows[0].d), '第二条肘形折角更靠下')

// ---- 5) checkout 只做视觉预览：换 head 后该支回到最左列 ----
const flat = m.flattenLaneNodes(fork2)
assert.equal(m.laneTipOf(flat, 'd', l2.headPath), 'e', '点旁支头 → 该支的 tip')
const preview = m.computeLaneLayout(fork2, { headId: 'c', previewHeadId: 'e' })
assert.equal(preview.headId, 'c', '真实 head 不变')
assert.equal(preview.previewHeadId, 'e', '预览 head 记录在返回值里，不写盘')
assert.equal(preview.headPath[0], 'e', 'headPath 从预览 head 回溯')
assert.equal(rowOf(preview, 'e').lane, 0, '被 checkout 的支回到最左列')
assert.equal(rowOf(preview, 'c').lane, 1, '原主线降为旁支')
assert.equal(rowOf(preview, 'c').active, false, '原主线不再 active')
assert.equal(rowOf(preview, 'e').isHead, true, '预览 head 有 head 标记')
assert.equal(m.computeLaneLayout(fork2, { headId: 'c', previewHeadId: 'no-such-id' }).headPath[0], 'c',
  '无效预览 id 回落到真实 head')

// ---- 6) 过滤 / 搜索只做 dim，不删行，折线保持完整 ----
const filtered = m.computeLaneLayout(fork2, { headId: 'c', filter: 'userOnly' })
assert.equal(filtered.rows.length, l2.rows.length, '过滤不删任何行')
assert.equal(filtered.paths.length, l2.paths.length, '过滤不断折线')
assert.equal(filtered.rows.filter((row) => !row.dimmed).length, 1, '只留 USER 行不淡出')
assert.equal(rowOf(filtered, 'b').dimmed, false, 'USER 行保留')
assert.equal(rowOf(filtered, 'd').dimmed, true, 'ASSISTANT 行淡出')
const searched = m.computeLaneLayout(fork2, { headId: 'c', query: '旁支回答' })
assert.equal(searched.rows.length, l2.rows.length, '搜索不删行')
assert.equal(rowOf(searched, 'd').matched, true, '命中行有 matched 标记')
assert.equal(rowOf(searched, 'c').dimmed, true, '未命中行淡出')

console.log('LANE_LAYOUT_VERIFIED')
