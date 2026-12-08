/**
 * 房间节点摘要：IO 注入的纯服务（无 electron / 无全局 fs，供门禁内存文件系统真跑）。
 *
 * 【为什么单独一层】`readRoomNodeSummaries` 的旧实现为了算 childCount / hasDetail
 * 两个轻量字段，对 N 个节点逐个 existsSync，再对每个已物化目录跑完整
 * `readGraphMeta`（1 索引 + 32 分片）与 `listTopoDocuments`（扫描 _docs 全部文件
 * 并对每个文件取一次 stat，甚至可能回写 tree.json）。1469 节点房间里实测 1287 次分片探测
 * + 1813 次文件 stat，全部同步阻塞 Electron 主进程。
 *
 * 本层只做三件必要的事：
 *   1. 每个父目录一次 readdir 得到子项名集合，替代 N 次 existsSync；
 *   2. v2 优先读索引里写侧冗余的 tmSummary.childCount（P2，1 次 IO），
 *      旧档没有该字段时才回退到逐分片数 key；position 只读索引的 pan；
 *   3. hasDetail 用一次 _docs readdir 判断是否存在文档扩展名文件，
 *      不做清单对账、不 stat 每个文件、绝不回写。
 *
 * 【P2 为什么只冗余 childCount】hasDetail 依赖 _docs 实时内容，若也冗余进索引，
 * 文档增删时索引容易过期，一致性风险远大于省下的 1 次 readdir；保留实时读取。
 *
 * 【旧档首次加载也受益：两件事一起做】
 *   A. 旧档回退需要数 nodes 分片。写侧只在「内容真的变了」时落盘，因此
 *      `_graph/` 里绝大多数目录只有 1~3 个 nodes-*.json，固定扫 16 个名字
 *      里有十几次都是读不存在的文件。这里用一次 `_graph` readdir 拿到实际
 *      存在的分片名，只读这些文件 —— **首次打开旧档当场就减少 IO，无需等待保存**。
 *      readdir 失败或出现无法识别的 nodes 分片命名时，保守回退到完整 16 次扫描，
 *      语义与旧实现严格一致。
 *   B. 统计完成后把算出的 childCount 排入「惰性回填」队列（仅在注入了
 *      writeJsonFile + schedule 时启用）：本次 IPC 返回之后由主进程空闲分批写回
 *      `_graph.json` 的 tmSummary。回填每次都重读最新索引做 read-modify-write，
 *      只补这一个派生字段；已有有效 tmSummary / 索引不再是 v2 / 写失败一律跳过。
 *      因此不会覆盖并发保存、不阻塞加载、失败下次自动重试，第二次加载起就只需
 *      1 次索引 IO。两个 dep 都不注入时本层仍是纯只读（门禁旧契约保持不变）。
 *
 * 返回形状与旧实现严格一致：{ position?, childCount, hasDetail }。
 * 未知 _graph.json 版本与旧 `readGraphMeta` 一样降级为空摘要。
 */
export function createRoomSummaryService(deps) {
  const {
    readdirNames,
    readJson,
    joinPath,
    dirname,
    basename,
    resolveKbsPath,
    documentExtensions,
    shardCount = 16,
    graphDirName = '_graph',
    docsDirName = '_docs',
    indexFileName = '_graph.json',
    // 以下两个是可选注入：不注入 = 纯只读，绝不回写（门禁 / 其它宿主复用）。
    writeJsonFile,
    schedule,
    // 每批最多写 24 个，或累计耗时到 6ms 就立刻让出事件循环。
    // 单次原子写含 fsync，慢盘上 3~4ms 一个；只按数量分批会让一个 tick
    // 阻塞 80ms（明显掉帧），时间预算保证任何磁盘上都不卡交互。
    backfillBatchSize = 24,
    backfillBudgetMs = 6,
    now = () => Date.now(),
  } = deps

  const SUMMARY_INDEX_VERSION = 2
  const NODE_SHARD_RE = /^nodes-(\d+)\.json$/
  const canBackfill = typeof writeJsonFile === 'function' && typeof schedule === 'function'
  const emptySummary = () => ({ childCount: 0, hasDetail: false })
  const isKeyMap = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

  /**
   * 列出 `_graph` 里实际存在的 nodes 分片名。
   * 返回 null 表示「无法可靠判定」→ 调用方回退到固定 16 次扫描，绝不少算。
   */
  function listExistingNodeShards(childDir) {
    let names
    try {
      names = readdirNames(joinPath(childDir, graphDirName))
    } catch {
      return null
    }
    if (!Array.isArray(names)) return null
    const shards = []
    for (const raw of names) {
      const name = String(raw)
      // 原子写的临时文件（writeJsonFile 的 temp+rename 残留）不参与计数。
      if (name.includes('.tmp-')) continue
      const match = NODE_SHARD_RE.exec(name)
      if (!match) {
        // 其它杂物（含 edges 分片）忽略；但无法识别的 nodes 命名必须保守回退。
        if (name.startsWith('nodes-')) return null
        continue
      }
      const index = Number(match[1])
      if (!Number.isInteger(index) || index < 0 || index >= shardCount) return null
      shards.push(name)
    }
    return shards
  }

  /** 旧档 childCount：优先只读真实存在的分片，无法判定则退回固定全扫。 */
  function countNodeShards(childDir) {
    const names = listExistingNodeShards(childDir)
    let count = 0
    if (names === null) {
      for (let i = 0; i < shardCount; i += 1) {
        const part = readJson(joinPath(childDir, graphDirName, `nodes-${i}.json`))
        if (isKeyMap(part)) count += Object.keys(part).length
      }
      return count
    }
    for (const name of names) {
      const part = readJson(joinPath(childDir, graphDirName, name))
      if (isKeyMap(part)) count += Object.keys(part).length
    }
    return count
  }

  /**
   * 单条回填：重读「当前」索引再写，只加 tmSummary，其它字段原样保留。
   * 纯加速项，任何异常都吞掉 —— 读取结果早已返回，下次加载会自然重试。
   */
  function applyBackfill(task) {
    try {
      const current = readJson(task.indexPath)
      if (!current || current.version !== SUMMARY_INDEX_VERSION) return
      const cachedCount = current.tmSummary && current.tmSummary.childCount
      if (Number.isFinite(cachedCount)) return // 已被别的实例 / 正常保存补齐
      const next = Object.assign({}, current, {
        tmSummary: { childCount: task.childCount },
      })
      writeJsonFile(task.indexPath, next)
    } catch {
      // 回填失败不影响任何功能：索引保持旧形态，下次加载重新统计并重试。
    }
  }

  const pendingBackfill = []
  function flushBackfill() {
    if (!canBackfill || pendingBackfill.length === 0) return
    // 一次加载可能产生几百条任务；按「数量 + 时间预算」双重让出事件循环，
    // 避免主进程被连续 fsync 卡住（慢盘上一个 tick 只做 1~2 个）。
    const queue = pendingBackfill.splice(0, pendingBackfill.length)
    const batchSize = Math.max(1, backfillBatchSize)
    const budgetMs = Math.max(1, backfillBudgetMs)
    const runBatch = () => {
      const started = now()
      for (let i = 0; i < batchSize && queue.length > 0; i += 1) {
        applyBackfill(queue.shift())
        if (now() - started >= budgetMs) break
      }
      if (queue.length > 0) {
        try { schedule(runBatch) } catch { /* 放弃剩余，下次加载重试 */ }
      }
    }
    try { schedule(runBatch) } catch { /* 同上 */ }
  }

  function readRoomNodeSummaries(rootDir, roomPaths) {
    const summaries = {}
    // 同一父目录只列一次：加载 1469 节点的房间通常只有 1 个父目录。
    const namesCache = new Map()
    const listNames = (absDir) => {
      if (namesCache.has(absDir)) return namesCache.get(absDir)
      let names
      try {
        names = new Set(readdirNames(absDir))
      } catch {
        names = new Set()
      }
      namesCache.set(absDir, names)
      return names
    }

    const uniquePaths = new Set(roomPaths.map((roomPath) => String(roomPath || '')))
    for (const roomPath of uniquePaths) {
      if (!roomPath) continue
      try {
        const childDir = resolveKbsPath(rootDir, roomPath)
        // 等价旧实现的 existsSync，但一个父目录只付一次 IO。
        if (!listNames(dirname(childDir)).has(basename(childDir))) {
          summaries[roomPath] = emptySummary()
          continue
        }

        const indexPath = joinPath(childDir, indexFileName)
        const index = readJson(indexPath)
        const version = index && index.version
        if (version != null && version !== SUMMARY_INDEX_VERSION) {
          // 未知版本：旧 readGraphMeta 会抛错并被 catch，这里保持同样的空摘要。
          summaries[roomPath] = emptySummary()
          continue
        }

        let childCount = 0
        if (version === SUMMARY_INDEX_VERSION) {
          // P2：写侧已把子节点数冗余进索引，命中即只需 1 次 IO。
          const cachedCount = index && index.tmSummary && index.tmSummary.childCount
          if (Number.isFinite(cachedCount)) {
            childCount = cachedCount
          } else {
            // 旧档：当场用分片目录项减少 IO，并把统计结果排入后台回填。
            childCount = countNodeShards(childDir)
            if (canBackfill) pendingBackfill.push({ indexPath, childCount })
          }
        } else {
          const children = index && index.children
          childCount = isKeyMap(children) ? Object.keys(children).length : 0
        }

        const pan = index && index.pan
        const position = pan && Number.isFinite(pan.x) && Number.isFinite(pan.y)
          ? { x: pan.x, y: pan.y }
          : undefined

        let hasDetail = false
        try {
          hasDetail = readdirNames(joinPath(childDir, docsDirName)).some((name) => (
            documentExtensions.some((extension) => String(name).endsWith(extension))
          ))
        } catch {
          hasDetail = false
        }

        summaries[roomPath] = { position, childCount, hasDetail }
      } catch {
        summaries[roomPath] = emptySummary()
      }
    }
    // 只排程，不执行：本次 IPC 的返回值和耗时完全不受回填写盘影响。
    flushBackfill()
    return summaries
  }

  return { readRoomNodeSummaries }
}
