/**
 * SQLite 唯一真源：知识库相关能力的仓储实现（v3 纯 ID 模型）。
 *
 * 所有能力都是 SQL + 事务；没有任何「目录 / 路径遍历 / JSON 文件真源」。
 * 对外方法形状与旧 fileService / v2 仓储保持一致，让 main.js 的 68 个 db:* handler
 * 只需换数据源。参数里的 cardPath / roomPath 在过渡期仍是**逻辑路径串**，
 * 由 `room-ids.js` 解析成纯 ID（不落库）；反向由 `logical*Path` 实时合成供旧调用方。
 */
import nodeFs from 'node:fs'
import nodePath from 'node:path'
import { randomUUID } from 'node:crypto'
import { openDatabase, inspectDatabase, backupDatabase, requireWorkDir } from './connection.js'
import {
  now, jsonParse, requireObject, requireArray, safeSegment,
  readGraphMeta, writeGraphMeta, rowToEdge, ROOT_ASSET_SCOPE,
} from './util.js'
import {
  newKbId, normalizePathRef, pathSegments, lastSegment,
  findKbByRef, kbPathSegment, findNodeById, ensureRootRoom,
  resolveRoomIdByRef, resolveNodeRowByRef, resolveTreeTarget, docScopeOf, docWhere,
  logicalCardPath, createLogicalCardPathResolver, breadcrumbOfRoom, collectNodeSubtree, collectKbScope,
} from './room-ids.js'
import { formatDocumentSource, formatDocumentInNodePath, countDocumentLinks, normalizeLinkedDocuments } from '../services/document-id-service.js'
import { createUnifiedTreeRepository } from './unified-tree.js'
import { searchDocumentCatalog } from './document-catalog.js'
import { storageKeyFromAttachmentRef, cardAssetStorageKey } from '../services/storage/storage-key.js'

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const MAX_IMPORT_FILES = 20
const MAX_IMPORT_BYTES = 20 * 1024 * 1024
const IMPORTABLE = {
  html: { exts: ['html', 'htm'], mime: 'text/html', kind: 'html' },
  markdown: { exts: ['md', 'markdown'], mime: 'text/markdown', kind: 'markdown' },
  pdf: { exts: ['pdf'], mime: 'application/pdf', kind: 'pdf' },
}

export function createRepository(options = {}) {
  const conn = (workDir) => openDatabase(workDir)
  const db = (workDir) => conn(workDir).db
  const getStorage = options.getStorage

  const requireStorage = (workDir) => {
    if (typeof getStorage !== 'function') throw new Error('未装配附件字节仓（COS）')
    return getStorage(workDir)
  }
  const storageKeyFor = (scope, ref) => storageKeyFromAttachmentRef(scope, ref)
  const cardKeyFor = (scope, rel) => cardAssetStorageKey(scope, rel)

  // ---------- 过渡期作用域解析（逻辑路径串 → 纯 ID；口径真源在 room-ids.js） ----------

  const resolveDocScope = (workDir, pathRef) => docScopeOf(db(workDir), pathRef)
  const resolveRoomId = (workDir, roomRef, create = false) =>
    resolveRoomIdByRef(db(workDir), normalizePathRef(roomRef), { create })

  // ---------- 配置（知识库相关字段唯一真源是 app_config 表） ----------

  function readAppConfig(workDir) {
    const database = db(workDir)
    const result = {}
    for (const row of database.prepare('SELECT key, value_json FROM app_config').all()) {
      result[row.key] = jsonParse(row.value_json, null)
    }
    return { ...result, version: 1 }
  }

  function writeAppConfig(workDir, content) {
    const data = requireObject(content, '配置内容')
    const c = conn(workDir)
    return c.transaction(() => {
      c.db.prepare('DELETE FROM app_config').run()
      const insert = c.db.prepare('INSERT INTO app_config(key, value_json, updated_at) VALUES (?, ?, ?)')
      for (const [key, value] of Object.entries(data)) {
        if (key === 'storage' || key === 'windowState' || key === 'version') continue
        insert.run(key, JSON.stringify(value), now())
      }
      // storage / windowState 是主进程独占段，只由 storage:config:save /
      // writeWindowState 经 workspace-config-io 写 _config.json，绝不从这里回写。
      return readAppConfig(workDir)
    })
  }

  function patchAppConfig(workDir, patch) {
    const fields = requireObject(patch, '配置补丁')
    const c = conn(workDir)
    return c.transaction(() => {
      const upsert = c.db.prepare(`INSERT INTO app_config(key, value_json, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      for (const [key, value] of Object.entries(fields)) {
        if (key === 'storage' || key === 'windowState' || key === 'version') continue
        if (value === undefined) c.db.prepare('DELETE FROM app_config WHERE key = ?').run(key)
        else upsert.run(key, JSON.stringify(value), now())
      }
      return readAppConfig(workDir)
    })
  }

  // ---------- 学习统计（数据类，随知识库一起入库） ----------

  function readLearningStatsData(workDir, dateStr) {
    const key = dateStr ? String(dateStr).replace(/[^0-9-]/g, '').slice(0, 10) : 'meta'
    const row = db(workDir).prepare('SELECT payload_json FROM learning_stats WHERE date_key = ?').get(key)
    return row ? jsonParse(row.payload_json, {}) : {}
  }
  function readAllLearningStatsData(workDir) {
    const result = {}
    for (const row of db(workDir).prepare("SELECT date_key, payload_json FROM learning_stats WHERE date_key GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'").all()) {
      result[row.date_key] = jsonParse(row.payload_json, {})
    }
    return result
  }
  /** 历史明细保留天数：更早的日期只留每日 totalDuration（统计结果），删掉 sessions 明细。 */
  const LEARNING_STATS_RETENTION_DAYS = 90
  const LEARNING_DATE_GLOB = "date_key GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'"
  const dateKeyOf = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`

  // ---------- P0-7 学习统计单一事务刷新（db:flushLearningStats） ----------
  /** 主进程内存保留的日期记录缓存：不命中时按行 updated_at 校验，避免每次 flush 重新解析 payload_json。 */
  const learningStatsRecordCache = new Map()
  const LEARNING_SUMMARY_LOOKBACK_DAYS = 1000

  const normalizeLearningDateKey = (value) => String(value ?? '').replace(/[^0-9-]/g, '').slice(0, 10)
  const isLearningDateKey = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value)

  /** 稳定序列化（对象键排序）：用于 no-op 判定，避免键顺序变化被误判为内容变化。 */
  function canonicalLearningJson(value) {
    if (value === undefined) return 'null'
    if (value === null || typeof value !== 'object') return JSON.stringify(value)
    if (Array.isArray(value)) return `[${value.map(canonicalLearningJson).join(',')}]`
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalLearningJson(value[key])}`).join(',')}}`
  }

  function cloneLearningJson(value) {
    if (value === null || typeof value !== 'object') return value
    return JSON.parse(JSON.stringify(value))
  }

  function readLearningMetaRow(database) {
    const row = database.prepare("SELECT payload_json FROM learning_stats WHERE date_key = 'meta'").get()
    const parsed = jsonParse(row?.payload_json, {})
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  }

  /** 兼容历史库：旧写入经 json_set 文本参数把日期存成了带引号字符串（'"YYYY-MM-DD"'）。 */
  function normalizeCompactedAt(value) {
    if (typeof value !== 'string') return ''
    return value.replace(/^"+|"+$/g, '')
  }

  /** 过期明细压缩（与 maybeCompactLearningStatsData 的口径一致，供事务内复用）。 */
  function compactExpiredLearningStats(database) {
    const cutoff = new Date()
    cutoff.setDate(cutoff.getDate() - LEARNING_STATS_RETENTION_DAYS)
    return database.prepare(
      `UPDATE learning_stats
       SET payload_json = json_set(payload_json, '$.sessions', json('[]')), updated_at = ?
       WHERE date_key < ? AND ${LEARNING_DATE_GLOB}
         AND json_type(payload_json, '$.sessions') = 'array'
         AND json_array_length(json_extract(payload_json, '$.sessions')) > 0`,
    ).run(now(), dateKeyOf(cutoff)).changes
  }

  /** 摘要回看窗口（与渲染侧 LEARNING_SUMMARY_LOOKBACK_DAYS / readLearningStatsSummary 同口径）。 */
  function learningSummaryRange(today = new Date()) {
    const from = new Date(today)
    from.setDate(today.getDate() - (LEARNING_SUMMARY_LOOKBACK_DAYS - 1))
    const todayKey = dateKeyOf(today)
    return { fromKey: dateKeyOf(from), toKey: todayKey, todayKey }
  }

  /** 「日期 → 当日时长」轻量索引：一次 SQL + json_extract，不解析 sessions 明细。 */
  function readLearningDurationIndex(database, range) {
    const rows = database.prepare(
      `SELECT date_key, json_extract(payload_json, '$.totalDuration') AS total
       FROM learning_stats WHERE date_key >= ? AND date_key <= ? AND ${LEARNING_DATE_GLOB}`,
    ).all(range.fromKey, range.toKey)
    const result = {}
    for (const row of rows) {
      if (typeof row.total === 'number' && Number.isFinite(row.total)) result[row.date_key] = row.total
    }
    return result
  }

  /** 与渲染侧 parseDateStr 一致：按本地日期解析 YYYY-MM-DD，避免 UTC 时区偏移。 */
  function parseLearningDate(dateStr) {
    const [year, month, day] = dateStr.split('-').map(Number)
    return new Date(year, (month || 1) - 1, day || 1)
  }

  /**
   * 摘要派生与渲染侧 shared/utils/learningAnalytics.ts#deriveSummaryFromDurationByDate 逐行同口径：
   * totalDuration 汇总所有有限值；活跃日期（>0）按本地日期判定连续天数。
   */
  function summarizeLearningDurations(durationByDate) {
    const activeDates = Object.entries(durationByDate)
      .filter(([, duration]) => Number.isFinite(duration) && duration > 0)
      .map(([key]) => key)
      .sort()

    let totalDuration = 0
    for (const duration of Object.values(durationByDate)) {
      if (Number.isFinite(duration)) totalDuration += duration
    }

    let longestStreak = 0
    let currentLongestRun = 0
    activeDates.forEach((key, index) => {
      if (index === 0) {
        currentLongestRun = 1
      } else {
        const previous = parseLearningDate(activeDates[index - 1])
        const current = parseLearningDate(key)
        const diffDays = Math.floor((current.getTime() - previous.getTime()) / (1000 * 3600 * 24))
        currentLongestRun = diffDays === 1 ? currentLongestRun + 1 : 1
      }
      if (currentLongestRun > longestStreak) longestStreak = currentLongestRun
    })

    let currentStreak = 0
    let lastActiveDate = ''
    if (activeDates.length > 0) {
      lastActiveDate = activeDates[activeDates.length - 1]
      currentStreak = 1
      for (let index = activeDates.length - 1; index > 0; index -= 1) {
        const current = parseLearningDate(activeDates[index])
        const previous = parseLearningDate(activeDates[index - 1])
        const diffDays = Math.floor((current.getTime() - previous.getTime()) / (1000 * 3600 * 24))
        if (diffDays !== 1) break
        currentStreak += 1
      }
    }

    return { totalDuration, currentStreak, longestStreak, lastActiveDate }
  }

  /** 读取刷新所需的基础日期记录：命中缓存时只做一次轻量 updated_at 校验，返回可安全修改的副本。 */
  function readLearningDayForFlush(database, workDir, dateKey) {
    const row = database.prepare('SELECT payload_json, updated_at FROM learning_stats WHERE date_key = ?').get(dateKey)
    if (!row) {
      return { existed: false, updatedAt: 0, record: { date: dateKey, totalDuration: 0, sessions: [] } }
    }
    const updatedAt = Number(row.updated_at) || 0
    const cacheKey = `${workDir}\u0000${dateKey}`
    const cached = learningStatsRecordCache.get(cacheKey)
    let raw = cached && cached.updatedAt === updatedAt ? cached.record : null
    if (!raw) {
      raw = jsonParse(row.payload_json, {})
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {}
      learningStatsRecordCache.set(cacheKey, { updatedAt, record: raw })
    }
    const record = cloneLearningJson(raw)
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      return { existed: true, updatedAt, record: { date: dateKey, totalDuration: 0, sessions: [] } }
    }
    if (!record.date) record.date = dateKey
    if (!Array.isArray(record.sessions)) record.sessions = []
    return { existed: true, updatedAt, record }
  }

  /**
   * 轻量「每日时长索引」：一次 SQL + json_extract 只回日期与数字，
   * 不再把 131 天 / 5.7MB 的 payload_json 解析或跨 IPC 传给渲染层。
   * 形状与旧实现一致（近 days 天，含 totalDuration 为 0 的日期）。
   */
  function readLearningStatsSummary(workDir, days) {
    const result = {}
    const count = Math.max(0, Number(days) || 0)
    if (count === 0) return result
    const today = new Date()
    const from = new Date(today)
    from.setDate(today.getDate() - (count - 1))
    const rows = db(workDir).prepare(
      `SELECT date_key, json_extract(payload_json, '$.totalDuration') AS total
       FROM learning_stats WHERE date_key >= ? AND date_key <= ? AND ${LEARNING_DATE_GLOB}`,
    ).all(dateKeyOf(from), dateKeyOf(today))
    for (const row of rows) {
      if (typeof row.total === 'number' && Number.isFinite(row.total)) result[row.date_key] = row.total
    }
    return result
  }

  /**
   * 按天幂等的历史明细压缩：保留每日统计结果，删除超过保留期的 sessions 明细。
   * 挂在「meta 落盘」链路（每次 flush 末尾）触发，标记写在 meta 行的 compactedAt，
   * 不新增 db:* 通道、不跨 IPC 传大对象、不做全库扫描。
   */
  function maybeCompactLearningStatsData(workDir) {
    const connection = conn(workDir)
    const database = connection.db
    const today = dateKeyOf(new Date())
    const meta = readLearningMetaRow(database)
    if (normalizeCompactedAt(meta?.compactedAt) === today) return 0
    return connection.transaction(() => {
      const compacted = compactExpiredLearningStats(database)
      database.prepare(
        "UPDATE learning_stats SET payload_json = json_set(payload_json, '$.compactedAt', json(?)) WHERE date_key = 'meta'",
      ).run(JSON.stringify(today))
      return compacted
    })
  }

  /**
   * P0-7：一次 60s 落盘收敛为一个事务 —— 读当日（内存缓存 + updated_at 校验）、
   * 合并会话片段、写当日、派生摘要、写 meta、每日一次过期压缩全部在本事务内完成。
   * 日期内容、meta 与今日压缩标记均未变化时直接 no-op（不开启事务）。
   */
  function flushLearningStats(workDir, request) {
    const payload = requireObject(request, '学习统计刷新载荷')
    const currentDate = normalizeLearningDateKey(payload.currentDate)
    if (!isLearningDateKey(currentDate)) throw new Error('学习统计刷新缺少合法的 currentDate')
    const segments = Array.isArray(payload.segments)
      ? payload.segments.filter((segment) => segment && typeof segment === 'object')
      : []
    const incomingMeta = payload.meta && typeof payload.meta === 'object' && !Array.isArray(payload.meta)
      ? payload.meta
      : null
    const connection = conn(workDir)
    const database = connection.db

    // 涉及日期与旧实现一致：当前日期 + 所有跨日分段归属日期。
    const affected = new Set([currentDate])
    for (const segment of segments) {
      const key = normalizeLearningDateKey(segment.date)
      if (isLearningDateKey(key)) affected.add(key)
    }

    // 1) 读取基础记录（缓存命中只校验 updated_at），在副本上合并片段，保持与旧渲染侧算法一致。
    const beforeRecords = new Map()
    for (const dateKey of affected) {
      beforeRecords.set(dateKey, readLearningDayForFlush(database, workDir, dateKey))
    }
    const nextRecords = new Map()
    for (const [dateKey, entry] of beforeRecords) {
      // 必须基于副本合并：entry.record 是变化比对基线，原地改写会把变化误判为未变化。
      const record = cloneLearningJson(entry.record)
      for (const segment of segments) {
        if (normalizeLearningDateKey(segment.date) !== dateKey) continue
        const sessionId = typeof segment.id === 'string' ? segment.id : String(segment.id ?? '')
        if (!sessionId) continue
        const existingIdx = record.sessions.findIndex((item) => item && item.id === sessionId)
        const previousDuration = existingIdx >= 0
          ? Math.max(0, Number(record.sessions[existingIdx]?.duration) || 0)
          : 0
        const nextDuration = Math.max(0, Number(segment.duration) || 0)
        const toStore = { ...segment, duration: nextDuration }
        if (existingIdx >= 0) record.sessions[existingIdx] = toStore
        else record.sessions.push(toStore)
        record.totalDuration = Math.max(0, (Number(record.totalDuration) || 0) + (nextDuration - previousDuration))
      }
      record.sessions.sort((a, b) => (Number(a?.startTime) || 0) - (Number(b?.startTime) || 0))
      nextRecords.set(dateKey, record)
    }

    const changedDates = []
    for (const [dateKey, record] of nextRecords) {
      const entry = beforeRecords.get(dateKey)
      if (!entry.existed || canonicalLearningJson(entry.record) !== canonicalLearningJson(record)) {
        changedDates.push(dateKey)
      }
    }

    const nowDate = new Date()
    const todayKey = dateKeyOf(nowDate)
    const range = learningSummaryRange(nowDate)
    const previousMeta = readLearningMetaRow(database)
    const previousCompactedAt = normalizeCompactedAt(previousMeta.compactedAt)
    const compactDue = previousCompactedAt !== todayKey
    /** 比较 meta 时忽略主进程派生的 summary 与独占的 compactedAt（summary 始终以库内时长索引为准）。 */
    const metaComparable = (meta) => {
      const copy = { ...meta }
      delete copy.compactedAt
      delete copy.summary
      return canonicalLearningJson(copy)
    }
    const incomingMetaChanged = incomingMeta
      ? metaComparable(incomingMeta) !== metaComparable(previousMeta)
      : false

    // 2) 摘要以库内「日期 → 当日时长」索引为准，并把本次刚合并的日期覆盖进去；
    //    与旧链路「先写日期再读摘要」的结果等价，且读取放在写事务之外。
    const durationIndex = readLearningDurationIndex(database, range)
    for (const dateKey of changedDates) {
      if (dateKey < range.fromKey || dateKey > range.toKey) continue
      const total = Number(nextRecords.get(dateKey)?.totalDuration)
      if (Number.isFinite(total)) durationIndex[dateKey] = total
      else delete durationIndex[dateKey]
    }
    const derivedSummary = summarizeLearningDurations(durationIndex)

    const targetMeta = incomingMeta ? { ...incomingMeta } : { ...previousMeta }
    delete targetMeta.compactedAt
    targetMeta.summary = derivedSummary
    // 每日压缩标记由主进程独占；写完即规整为干净的 YYYY-MM-DD（兼容历史带引号值）。
    targetMeta.compactedAt = todayKey
    const summaryChanged = canonicalLearningJson(derivedSummary)
      !== canonicalLearningJson(previousMeta.summary ?? null)
    const metaNeedsWrite = compactDue || incomingMetaChanged || summaryChanged

    const totals = {}
    for (const [dateKey, record] of nextRecords) totals[dateKey] = Number(record.totalDuration) || 0
    if (changedDates.length === 0 && !metaNeedsWrite) {
      return { changed: false, meta: previousMeta, totals, compactedCount: 0 }
    }

    let compactedCount = 0
    connection.transaction(() => {
      const upsert = database.prepare(`INSERT INTO learning_stats(date_key, payload_json, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(date_key) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at`)
      for (const dateKey of changedDates) {
        upsert.run(dateKey, JSON.stringify(nextRecords.get(dateKey)), now())
      }
      if (compactDue) compactedCount = compactExpiredLearningStats(database)
      if (metaNeedsWrite) upsert.run('meta', JSON.stringify(targetMeta), now())
    })

    // 事务成功后才更新内存缓存（失败回滚时不污染缓存）。
    for (const dateKey of changedDates) {
      const stampRow = database.prepare('SELECT updated_at FROM learning_stats WHERE date_key = ?').get(dateKey)
      learningStatsRecordCache.set(`${workDir}\u0000${dateKey}`, {
        updatedAt: Number(stampRow?.updated_at) || 0,
        record: cloneLearningJson(nextRecords.get(dateKey)),
      })
    }

    return { changed: true, meta: targetMeta, totals, compactedCount }
  }

  function writeLearningStatsData(workDir, dateStr, content) {
    const key = dateStr ? String(dateStr).replace(/[^0-9-]/g, '').slice(0, 10) : 'meta'
    const raw = typeof content === 'string' ? JSON.parse(content) : content
    const value = { ...requireObject(raw, '学习统计数据') }
    const database = db(workDir)
    if (key === 'meta') {
      // 压缩标记由主进程独占：渲染层写回 meta 时不能把它抹掉，否则每天每次 flush
      // 都会重跑压缩检查。
      const previous = readLearningMetaRow(database)
      if (previous?.compactedAt && !('compactedAt' in value)) value.compactedAt = previous.compactedAt
    } else {
      // 其它 IPC/导入写入日期行后立即失效读缓存，下一次 flush 会按 updated_at 重新读取。
      learningStatsRecordCache.delete(`${workDir}\u0000${key}`)
    }
    database.prepare(`INSERT INTO learning_stats(date_key, payload_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(date_key) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at`)
      .run(key, JSON.stringify(value), now())
    if (key === 'meta') maybeCompactLearningStatsData(workDir)
  }

  // ---------- 工作区引导（目录只用于放 _config.json / 日志；知识库数据全在 DB） ----------

  function isValidWorkDir(workDir) {
    try {
      const root = requireWorkDir(workDir)
      if (!nodeFs.existsSync(root) || !nodeFs.statSync(root).isDirectory()) {
        return { valid: false, error: '工作目录不存在' }
      }
      if (!nodeFs.existsSync(nodePath.join(root, '_config.json'))) {
        return { valid: false, error: '缺少工作目录配置文件 _config.json' }
      }
      const info = inspectDatabase(root)
      if (!info.exists) return { valid: false, error: '缺少 SQLite 知识库 topomind.db' }
      if (!info.valid) return { valid: false, error: 'SQLite 知识库版本校验失败' }
      return { valid: true, nodePath: root }
    } catch (error) {
      return { valid: false, error: error?.message || '工作目录校验失败' }
    }
  }

  function createWorkDir(workDir) {
    const root = requireWorkDir(workDir)
    if (!nodeFs.existsSync(root)) nodeFs.mkdirSync(root, { recursive: true })
    nodeFs.mkdirSync(nodePath.join(root, 'logs'), { recursive: true })
    const configPath = nodePath.join(root, '_config.json')
    if (!nodeFs.existsSync(configPath)) nodeFs.writeFileSync(configPath, JSON.stringify({ version: 1 }, null, 2), 'utf8')
    conn(root)
    return { valid: true, nodePath: root }
  }

  // ---------- 知识库 ----------

  function listKBs(workDir) {
    return db(workDir).prepare('SELECT id, name FROM kbs WHERE deleted_at IS NULL ORDER BY sort_order, name').all()
      .map((row) => ({ name: row.name }))
  }

  function createKbsDir(workDir, kbName) {
    const name = safeSegment(kbName)
    const database = db(workDir)
    if (database.prepare('SELECT 1 FROM kbs WHERE name = ? AND deleted_at IS NULL').get(name)) {
      throw new Error(`知识库已存在: ${name}`)
    }
    const c = conn(workDir)
    c.transaction(() => {
      const timestamp = now()
      c.db.prepare('INSERT INTO kbs(id, name, sort_order, created_at) VALUES (?, ?, ?, ?)')
        .run(newKbId(), name, c.db.prepare('SELECT COUNT(*) n FROM kbs').get().n, timestamp)
      const kb = c.db.prepare('SELECT id FROM kbs WHERE name = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1').get(name)
      if (kb) ensureRootRoom(c.db, kb.id, timestamp)
    })
  }

  /** 软删集合：只收集「删除前仍是 live」的行，恢复时精确复活，不误动此前已独立删除的数据。 */
  function collectLiveIds(database, ids, table) {
    if (!ids.length) return []
    const stmt = database.prepare(`SELECT id FROM ${table} WHERE id = ? AND deleted_at IS NULL`)
    const result = []
    for (const id of ids) if (stmt.get(id)) result.push(id)
    return result
  }
  function collectLiveDocs(database, nodeIds, legacyScope) {
    if (nodeIds.length) {
      return database.prepare(`SELECT id FROM documents WHERE node_id IN (${nodeIds.map(() => '?').join(',')}) AND deleted_at IS NULL`)
        .all(...nodeIds).map((row) => row.id)
    }
    if (legacyScope) {
      return database.prepare('SELECT id FROM documents WHERE node_id IS NULL AND legacy_scope = ? AND deleted_at IS NULL')
        .all(legacyScope).map((row) => row.id)
    }
    return []
  }

  function deleteKbsDir(workDir, scope, options = {}) {
    const key = normalizePathRef(scope)
    if (!key) throw new Error('不能删除知识库根目录')
    const c = conn(workDir)
    c.transaction(() => {
      const target = resolveTreeTarget(c.db, key)
      if (!target || target.kind === 'root') throw new Error(`节点不存在: ${key}`)
      const stamp = now()
      let nodeIds
      let roomIds
      let parentRoomId
      let cutEdges = []
      let nestEdges = []
      let kbId
      let nodeId
      let displayName
      let originalPath
      let legacyScope
      let kind

      if (target.kind === 'kb') {
        kind = 'kb'
        kbId = target.kb.id
        nodeId = null
        parentRoomId = null
        displayName = target.kb.name
        originalPath = kbPathSegment(target.kb)
        legacyScope = String(target.kb.legacy_id ?? target.kb.name)
        const collected = collectKbScope(c.db, kbId)
        nodeIds = collected.nodeIds
        roomIds = collected.roomIds
        for (const roomId of roomIds) {
          for (const row of c.db.prepare('SELECT * FROM edges WHERE room_id = ?').all(roomId)) {
            nestEdges.push({ roomId, edge: rowToEdge(row) })
          }
        }
      } else {
        kind = 'card'
        nodeId = target.node.id
        kbId = target.kb?.id ?? target.node.kb_id
        displayName = target.node.name
        originalPath = logicalCardPath(c.db, target.node) || key
        legacyScope = target.node.legacy_scope ?? null
        parentRoomId = target.node.room_id
        const collected = collectNodeSubtree(c.db, nodeId)
        nodeIds = collected.nodeIds
        roomIds = collected.roomIds
        for (const row of c.db.prepare('SELECT * FROM edges WHERE room_id = ? AND (source_id = ? OR target_id = ?)')
          .all(parentRoomId, nodeId, nodeId)) {
          cutEdges.push(rowToEdge(row))
        }
        for (const roomId of roomIds) {
          for (const row of c.db.prepare('SELECT * FROM edges WHERE room_id = ?').all(roomId)) {
            nestEdges.push({ roomId, edge: rowToEdge(row) })
          }
        }
      }

      const softDeletedNodeIds = collectLiveIds(c.db, nodeIds, 'nodes')
      const softDeletedDocumentIds = kind === 'kb'
        ? [...collectLiveDocs(c.db, nodeIds, null), ...collectLiveDocs(c.db, [], legacyScope)]
        : collectLiveDocs(c.db, nodeIds, null)

      const updateNode = c.db.prepare('UPDATE nodes SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL')
      for (const id of softDeletedNodeIds) updateNode.run(stamp, stamp, id)
      const updateDoc = c.db.prepare('UPDATE documents SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL')
      for (const id of softDeletedDocumentIds) updateDoc.run(stamp, stamp, id)

      // 边按房间 id 精确清理：删掉父房间裁边与子树房间内的全部边，不依赖路径前缀。
      const edgeIds = new Set()
      for (const entry of nestEdges) {
        const row = c.db.prepare('SELECT id FROM edges WHERE room_id = ? AND id = ?').get(entry.roomId, entry.edge.id)
        if (row) edgeIds.add(row.id)
      }
      if (parentRoomId) {
        for (const row of c.db.prepare('SELECT id FROM edges WHERE room_id = ? AND (source_id = ? OR target_id = ?)')
          .all(parentRoomId, nodeId, nodeId)) edgeIds.add(row.id)
      }
      const deleteEdge = c.db.prepare('DELETE FROM edges WHERE id = ?')
      for (const id of edgeIds) deleteEdge.run(id)

      if (kind === 'kb') c.db.prepare('UPDATE kbs SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(stamp, kbId)

      c.db.prepare(`INSERT INTO trash_items(id, category, trash_name, original_name, original_path, deleted_at, size, is_directory, meta_json, payload_json)
        VALUES (?, 'kbs', ?, ?, ?, ?, 0, 1, ?, ?)`)
        .run(randomUUID(), trashName('kbs'), displayName, originalPath, stamp,
          JSON.stringify({ kind, kbId, nodeId, label: options?.label }),
          JSON.stringify({ nodeId, legacyScope, kbId, parentRoomId, cutEdges, nestEdges,
            softDeletedNodeIds, softDeletedDocumentIds }))
    })
  }

  function renameKB(workDir, kbPath, newName) {
    const ref = firstSegmentOf(normalizePathRef(kbPath))
    const database = db(workDir)
    const row = findKbByRef(database, ref)
    if (!row || row.deleted_at != null) return null
    const name = safeSegment(newName)
    // 冻结 legacy_id / rooms / nodes 的归属：改名只改显示名，路径键不再参与寻址。
    database.prepare('UPDATE kbs SET name = ? WHERE id = ?').run(name, row.id)
    return row.id
  }

  function listTrashKBs(workDir) {
    return trashItems(workDir, 'kbs')
  }

  /** 恢复边：payload 可能是 v3 的 roomId，也可能是旧档逻辑路径（迁移前遗留）。 */
  function edgeToRow(roomId, edge) {
    const source = edge && typeof edge === 'object' ? edge : {}
    const core = new Set(['id', 'source', 'target', 'relation', 'relationLabel', 'weight'])
    let styles = null
    for (const key in source) {
      if (core.has(key) || source[key] === undefined) continue
      styles ??= {}
      styles[key] = source[key]
    }
    return {
      id: String(source.id ?? ''), room_id: roomId,
      source_id: String(source.source ?? ''), target_id: String(source.target ?? ''),
      relation: source.relation == null ? null : String(source.relation),
      relation_label: source.relationLabel == null ? null : String(source.relationLabel),
      weight: source.weight == null ? null : String(source.weight),
      styles_json: styles ? JSON.stringify(styles) : null,
      created_at: now(),
    }
  }
  function roomIdOfEntry(database, entry, fallbackRef) {
    if (typeof entry?.roomId === 'string' && database.prepare('SELECT 1 FROM rooms WHERE id = ?').get(entry.roomId)) return entry.roomId
    const ref = entry?.room || fallbackRef
    return ref ? resolveRoomIdByRef(database, normalizePathRef(ref), { create: true }) : null
  }
  function collectDeletedDocs(database, nodeIds, legacyScope) {
    const result = []
    if (nodeIds.length) {
      for (const row of database.prepare(`SELECT id FROM documents WHERE node_id IN (${nodeIds.map(() => '?').join(',')}) AND deleted_at IS NOT NULL`).all(...nodeIds)) result.push(row.id)
    }
    if (legacyScope) {
      for (const row of database.prepare('SELECT id FROM documents WHERE node_id IS NULL AND legacy_scope = ? AND deleted_at IS NOT NULL').all(legacyScope)) result.push(row.id)
    }
    return result
  }

  function restoreTrashKB(workDir, trashNameValue) {
    const c = conn(workDir)
    return c.transaction(() => {
      const item = c.db.prepare("SELECT * FROM trash_items WHERE category = 'kbs' AND trash_name = ? AND restored_at IS NULL").get(String(trashNameValue))
      if (!item) throw new Error('回收站知识库不存在')
      const payload = jsonParse(item.payload_json, {})
      const meta = jsonParse(item.meta_json, {})
      const kind = payload.kind || meta.kind || (payload.scope && !String(payload.scope).includes('/') ? 'kb' : 'card')
      const kbId = payload.kbId ?? meta.kbId ?? null
      const nodeId = payload.nodeId ?? meta.nodeId ?? null
      const legacyScope = payload.legacyScope ?? payload.scope ?? item.original_path ?? null
      if (kind === 'kb') {
        const kb = kbId ? c.db.prepare('SELECT * FROM kbs WHERE id = ?').get(kbId)
          : findKbByRef(c.db, legacyScope)
        if (kb) c.db.prepare('UPDATE kbs SET deleted_at = NULL WHERE id = ?').run(kb.id)
      } else if (nodeId) {
        c.db.prepare('UPDATE nodes SET deleted_at = NULL, updated_at = ? WHERE id = ?').run(now(), nodeId)
      }
      // 精确复活本次删除的 live 行；旧档条目没有 id 列表时回退到子树 / 整库集合。
      let nodeIds = Array.isArray(payload.softDeletedNodeIds) ? payload.softDeletedNodeIds : []
      let documentIds = Array.isArray(payload.softDeletedDocumentIds) ? payload.softDeletedDocumentIds : []
      if (!nodeIds.length) {
        if (kind === 'kb' && kbId) nodeIds = collectKbScope(c.db, kbId).nodeIds
        else if (nodeId) nodeIds = collectNodeSubtree(c.db, nodeId).nodeIds
      }
      if (!documentIds.length) documentIds = collectDeletedDocs(c.db, nodeIds, legacyScope)
      const reviveNode = c.db.prepare('UPDATE nodes SET deleted_at = NULL, updated_at = ? WHERE id = ?')
      for (const id of nodeIds) reviveNode.run(now(), id)
      const reviveDoc = c.db.prepare('UPDATE documents SET deleted_at = NULL, updated_at = ? WHERE id = ?')
      for (const id of documentIds) reviveDoc.run(now(), id)

      const restoreEdge = c.db.prepare(`INSERT OR IGNORE INTO edges (
        id, room_id, source_id, target_id, relation, relation_label, weight, styles_json, created_at
      ) VALUES (@id, @room_id, @source_id, @target_id, @relation, @relation_label, @weight, @styles_json, @created_at)`)
      const parentRoomId = roomIdOfEntry(c.db, { roomId: payload.parentRoomId },
        payload.parentRoom || (legacyScope ? legacyScope.slice(0, legacyScope.lastIndexOf('/')) : ''))
      for (const edge of Array.isArray(payload.cutEdges) ? payload.cutEdges : []) {
        const roomId = parentRoomId || (nodeId ? c.db.prepare('SELECT room_id FROM nodes WHERE id = ?').get(nodeId)?.room_id : null)
        if (roomId && edge?.id) restoreEdge.run(edgeToRow(roomId, edge))
      }
      for (const entry of Array.isArray(payload.nestEdges) ? payload.nestEdges : []) {
        const roomId = roomIdOfEntry(c.db, entry, '')
        if (roomId && entry?.edge?.id) restoreEdge.run(edgeToRow(roomId, entry.edge))
      }
      c.db.prepare('UPDATE trash_items SET restored_at = ? WHERE id = ?').run(now(), item.id)
      return item.original_path || ''
    })
  }
  function clearTrashKBs(workDir) {
    db(workDir).prepare("DELETE FROM trash_items WHERE category = 'kbs'").run()
  }

  // ---------- 图 / 节点 ----------

  function readCardChildren(workDir, roomPath) {
    return readGraphMeta(db(workDir), roomPath).children || {}
  }
  function getGraphMeta(workDir, roomPath) {
    return readGraphMeta(db(workDir), roomPath)
  }
  function setGraphMeta(workDir, roomPath, meta) {
    return writeGraphMeta(db(workDir), roomPath, meta, conn(workDir))
  }
  function backupRoomGraph(workDir, roomPath) {
    const ref = normalizePathRef(roomPath)
    const database = db(workDir)
    const direct = ref && database.prepare('SELECT 1 FROM rooms WHERE id = ?').get(ref) ? ref : null
    const roomId = direct || resolveRoomIdByRef(database, ref, { create: false })
    if (!roomId) throw new Error(`备份失败：房间不存在: ${roomPath}`)
    const target = backupDatabase(workDir, { dir: nodePath.join(requireWorkDir(workDir), 'backups') })
    const room = database.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId)
    database.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('last_backup_room_id', ?)").run(roomId)
    if (room?.parent_node_id) {
      database.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('last_backup_node_id', ?)").run(room.parent_node_id)
    }
    database.prepare("DELETE FROM meta WHERE key = 'last_backup_room'").run()
    return target
  }

  function readRoomNodeSummaries(workDir, roomPaths) {
    requireArray(roomPaths, '房间键列表')
    if (roomPaths.length > 20000) throw new Error('单次读取的房间数量过多')
    const database = db(workDir)
    // 批量摘要：旧实现每个路径执行 3–5 条 SQL（4000 节点实测 41ms）。这里按输入
    // 一次性解析 KB / 节点 / 子房间，再用 json_each 做集合查询与分组聚合；
    // 结果与逐路径口径逐字段一致（缺失节点 / 无子房间 / 单节点房间坐标都保留）。
    const chunked = function* (list, size = 800) {
      for (let i = 0; i < list.length; i += size) yield list.slice(i, i + size)
    }
    const items = roomPaths.map((raw) => {
      const segments = pathSegments(normalizePathRef(raw))
      return {
        raw: String(raw),
        segLen: segments.length,
        first: segments[0] || '',
        last: segments.length > 0 ? segments[segments.length - 1] : '',
        roomId: null,
      }
    })
    const result = {}
    if (items.length === 0) return result

    const kbRefs = new Set()
    const requestedNodeIds = new Set()
    for (const item of items) {
      if (item.segLen === 1) kbRefs.add(item.first)
      else if (item.segLen > 1) requestedNodeIds.add(item.last)
    }
    const kbByRef = new Map()
    for (const ref of kbRefs) kbByRef.set(ref, findKbByRef(database, ref) || null)

    // 节点 → 子房间（只返回存在的节点；UNIQUE(parent_node_id) 保证至多一条）。
    const nodeRoomById = new Map()
    for (const chunk of chunked([...requestedNodeIds])) {
      const rows = database.prepare(`SELECT n.id AS node_id, r.id AS room_id
        FROM nodes n LEFT JOIN rooms r ON r.parent_node_id = n.id
        WHERE n.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(chunk))
      for (const row of rows) nodeRoomById.set(row.node_id, row.room_id ?? null)
    }

    const rootRoomByKb = new Map()
    const kbIds = [...new Set([...kbByRef.values()].filter(Boolean).map((kb) => kb.id))]
    for (const chunk of chunked(kbIds)) {
      const rows = database.prepare(`SELECT kb_id, id AS room_id FROM rooms
        WHERE parent_node_id IS NULL AND kb_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(chunk))
      for (const row of rows) rootRoomByKb.set(row.kb_id, row.room_id)
    }

    const roomIds = new Set()
    for (const item of items) {
      let roomId = null
      if (item.segLen === 1) {
        const kb = kbByRef.get(item.first)
        roomId = kb ? (rootRoomByKb.get(kb.id) ?? null) : null
      } else if (item.segLen > 1 && nodeRoomById.has(item.last)) {
        roomId = nodeRoomById.get(item.last)
      }
      item.roomId = roomId
      if (roomId) roomIds.add(roomId)
    }

    // 一次分组聚合拿 childCount 与「房间唯一节点」的坐标（childCount===1 时 MIN 即该节点）。
    const roomStats = new Map()
    for (const chunk of chunked([...roomIds])) {
      const rows = database.prepare(`SELECT n.room_id AS room_id, COUNT(*) AS child_count,
        MIN(n.position_x) AS px, MIN(n.position_y) AS py
        FROM nodes n
        WHERE n.deleted_at IS NULL AND n.room_id IN (SELECT value FROM json_each(?))
        GROUP BY n.room_id`).all(JSON.stringify(chunk))
      for (const row of rows) roomStats.set(row.room_id, row)
    }

    const detailNodeIds = new Set()
    for (const chunk of chunked([...nodeRoomById.keys()])) {
      const rows = database.prepare(`SELECT DISTINCT node_id FROM documents
        WHERE deleted_at IS NULL AND node_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(chunk))
      for (const row of rows) detailNodeIds.add(row.node_id)
    }
    const legacyDetailKeys = new Set()
    for (const kb of kbByRef.values()) {
      if (kb) legacyDetailKeys.add(String(kb.legacy_id ?? kb.name))
    }
    const legacyDetailScopes = new Set()
    for (const chunk of chunked([...legacyDetailKeys])) {
      const rows = database.prepare(`SELECT DISTINCT legacy_scope FROM documents
        WHERE deleted_at IS NULL AND node_id IS NULL AND legacy_scope IN (SELECT value FROM json_each(?))`).all(JSON.stringify(chunk))
      for (const row of rows) legacyDetailScopes.add(row.legacy_scope)
    }

    for (const item of items) {
      const stat = item.roomId ? roomStats.get(item.roomId) : null
      const childCount = Number(stat?.child_count ?? 0)
      let position = null
      if (childCount === 1 && stat && stat.px != null && stat.py != null) {
        position = { x: stat.px, y: stat.py }
      }
      let hasDetail = false
      if (item.segLen === 1) {
        const kb = kbByRef.get(item.first)
        if (kb) hasDetail = legacyDetailScopes.has(String(kb.legacy_id ?? kb.name))
      } else if (item.segLen > 1 && nodeRoomById.has(item.last)) {
        hasDetail = detailNodeIds.has(item.last)
      }
      const summary = { childCount, hasDetail }
      if (position) summary.position = position
      result[item.raw] = summary
    }
    return result
  }

  function listRoomNodeTargets(workDir) {
    const database = db(workDir)
    const roots = database.prepare('SELECT id, name FROM kbs WHERE deleted_at IS NULL ORDER BY sort_order, name').all()
      .map((row) => ({ path: kbPathSegment(row), name: row.name, breadcrumb: row.name, isRoot: true }))
    const rows = database.prepare('SELECT * FROM nodes WHERE deleted_at IS NULL ORDER BY id').all()
    return [...roots, ...rows.map((row) => {
      const crumbs = breadcrumbOfRoom(database, row.room_id)
      const breadcrumb = crumbs.length ? `${crumbs.map((crumb) => crumb.name).join(' / ')} / ${row.name}` : row.name
      return { path: logicalCardPath(database, row), name: row.name, breadcrumb, isRoot: false }
    })]
  }

  function updateNodeLinkedDocuments(workDir, nodePath, links) {
    // 与旧写入器共用纯函数：关联记录只允许 { docId, cardRef, title } 三项。
    // cardRef 是 O(1) 定位缓存，丢了会让跨节点打开退化成每次全库扫描。
    const normalized = normalizeLinkedDocuments(links, 8)
    const database = db(workDir)
    const node = resolveNodeRowByRef(database, nodePath)
    if (!node) return normalized
    // 库内按设计存 { docId, refNodeId, title }：cardRef 末段即全局唯一节点 id。
    const stored = normalized.map((link) => {
      const { cardRef, ...rest } = link
      const refNodeId = cardRef ? lastSegment(String(cardRef).replace(/\\/g, '/')) : ''
      return refNodeId ? { ...rest, refNodeId } : rest
    })
    // 空关联必须写 NULL：旧档语义里「没有关联」= 字段不存在，读回来才是 undefined。
    database.prepare('UPDATE nodes SET linked_documents_json = ?, updated_at = ? WHERE id = ?')
      .run(stored.length ? JSON.stringify(stored) : null, now(), node.id)
    return normalized
  }

  // ---------- 查询层：候选 / 统一树 / 双链（SQL + FTS5，无 .topomind 索引文件） ----------

  /** 统一文档树服务以 SQLite 为 IO 真源；按连接缓存，切库自动失效。 */
  const treeCache = new Map()
  function unifiedTree(workDir) {
    const database = db(workDir)
    const root = requireWorkDir(workDir)
    const cached = treeCache.get(root)
    if (cached?.database === database) return cached.service
    const service = createUnifiedTreeRepository(database, root)
    treeCache.set(root, { database, service })
    return service
  }

  /** 文档显示归属：节点名取 nodes 表，孤儿 / 根文档回落 legacy_scope 或根节点。 */
  function documentPlace(database, row) {
    if (row.node_id) {
      const node = findNodeById(database, row.node_id)
      if (node) {
        const cardPath = logicalCardPath(database, node)
        const nodeName = node.name || lastSegment(cardPath)
        return { cardPath, nodeName, breadcrumb: formatDocumentSource(cardPath, nodeName) }
      }
    }
    const legacy = row.legacy_scope && row.legacy_scope !== ROOT_ASSET_SCOPE ? row.legacy_scope : ''
    const kb = legacy
      ? database.prepare('SELECT * FROM kbs WHERE legacy_id = ? OR name = ? ORDER BY (deleted_at IS NOT NULL) LIMIT 1').get(legacy, legacy)
      : null
    const cardPath = kb ? kbPathSegment(kb) : ROOT_ASSET_SCOPE
    return { cardPath, nodeName: '', breadcrumb: formatDocumentSource(cardPath, '') }
  }

  /**
   * 批量查询用的归属解析器：同一节点 / 同一 legacy 作用域只解析一次。
   * 列表查询里几十上百篇文档常挂在同一节点上，逐行 documentPlace 会触发重复
   * 的节点 / 房间 / KB 查询；这里复用单次读取的路径转换器并缓存结果。
   * 查询侧尽量提供 node_name（LEFT JOIN nodes n）以避免逐行再查节点名。
   */
  function createDocumentPlaceResolver(database) {
    const resolveNodePath = createLogicalCardPathResolver(database)
    const nodeNameCache = new Map()
    const legacyKbCache = new Map()
    const placeCache = new Map()
    return (row) => {
      const nodeId = typeof row.node_id === 'string' && row.node_id ? row.node_id : ''
      const legacyRaw = row.legacy_scope && row.legacy_scope !== ROOT_ASSET_SCOPE ? String(row.legacy_scope) : ''
      const cacheKey = nodeId ? `n:${nodeId}` : `l:${legacyRaw}`
      const cached = placeCache.get(cacheKey)
      if (cached) return cached
      let place = null
      if (nodeId) {
        const cardPath = resolveNodePath(nodeId)
        if (cardPath) {
          let nodeName = typeof row.node_name === 'string' ? row.node_name : ''
          if (!nodeName) {
            if (!nodeNameCache.has(nodeId)) {
              nodeNameCache.set(nodeId, String(database.prepare('SELECT name FROM nodes WHERE id = ?').get(nodeId)?.name ?? ''))
            }
            nodeName = nodeNameCache.get(nodeId)
          }
          nodeName = nodeName || lastSegment(cardPath)
          place = { cardPath, nodeName, breadcrumb: formatDocumentSource(cardPath, nodeName) }
        }
      }
      if (!place) {
        let kb = legacyKbCache.get(legacyRaw)
        if (kb === undefined) {
          kb = legacyRaw
            ? database.prepare('SELECT id, name, legacy_id, deleted_at FROM kbs WHERE legacy_id = ? OR name = ? ORDER BY (deleted_at IS NOT NULL) LIMIT 1').get(legacyRaw, legacyRaw) || null
            : null
          legacyKbCache.set(legacyRaw, kb)
        }
        const cardPath = kb ? kbPathSegment(kb) : ROOT_ASSET_SCOPE
        place = { cardPath, nodeName: '', breadcrumb: formatDocumentSource(cardPath, '') }
      }
      placeCache.set(cacheKey, place)
      return place
    }
  }

  function docCandidates(workDir, options = {}) {
    const database = db(workDir)
    // 只取清单 / 面包屑 / 节点内路径需要的元数据列（不再 SELECT * 拉 content_json）；
    // 按 node_id 单趟分组构造节点内文档映射（原实现每个文档都 filter 一遍整表，O(N²)）。
    const rows = database.prepare(`SELECT d.id, d.node_id, d.legacy_scope, d.type, d.title, d.parent_id, d.sort_order, n.name AS node_name
      FROM documents d LEFT JOIN nodes n ON n.id = d.node_id
      WHERE d.deleted_at IS NULL ORDER BY d.node_id, d.sort_order`).all()
    const pathCache = new Map()
    const legacyPlaceCache = new Map()
    const placeOf = (row) => {
      if (row.node_id) {
        if (!pathCache.has(row.node_id)) pathCache.set(row.node_id, logicalCardPath(database, row.node_id))
        const cardPath = pathCache.get(row.node_id) || row.node_id
        return { cardPath, nodeName: row.node_name || lastSegment(cardPath) }
      }
      const cacheKey = String(row.legacy_scope ?? '')
      let place = legacyPlaceCache.get(cacheKey)
      if (!place) {
        place = documentPlace(database, row)
        legacyPlaceCache.set(cacheKey, place)
      }
      return place
    }
    const pathMaps = new Map()
    for (const row of rows) {
      const { cardPath } = placeOf(row)
      let list = pathMaps.get(cardPath)
      if (!list) { list = []; pathMaps.set(cardPath, list) }
      list.push(row)
    }
    const docPathMaps = new Map()
    for (const [scope, list] of pathMaps) {
      docPathMaps.set(scope, Object.fromEntries(list.map((item) => [item.id, { title: item.title, parentId: item.parent_id }])))
    }
    const result = rows.map((row) => {
      const { cardPath, nodeName } = placeOf(row)
      return {
        docId: row.id,
        title: row.title,
        type: row.type,
        cardPath,
        nodeName,
        breadcrumb: formatDocumentSource(cardPath, nodeName),
        documentPathLabel: formatDocumentInNodePath(docPathMaps.get(cardPath) || {}, row.id),
      }
    })
    if (options.query) {
      const q = String(options.query).trim()
      if (!q) return []
      const limit = options.limit ?? 50
      let matched = []
      try {
        matched = database.prepare('SELECT doc_id FROM doc_fts WHERE doc_fts MATCH ? LIMIT ?').all(q, limit)
      } catch { /* FTS 查询串非法时退化为标题 / 面包屑过滤 */ }
      const ids = new Set(matched.map((row) => row.doc_id))
      const needle = q.toLowerCase()
      return result.filter((item) => ids.has(item.docId) || item.title.toLowerCase().includes(needle)
        || item.breadcrumb.toLowerCase().includes(needle)).slice(0, limit)
    }
    return options.limit ? result.slice(0, options.limit) : result
  }
  function listDocumentCandidates(workDir) { return docCandidates(workDir) }
  /** 统一搜索主路：内存目录（标题 / 面包屑 / 节点内路径过滤排序）+ FTS 正文命中补齐。 */
  function searchDocuments(workDir, q, options = {}) {
    return searchDocumentCatalog(db(workDir), q, options)
  }
  function searchUnifiedDocuments(workDir, query, options = {}) {
    const q = String(query ?? '').trim()
    if (!q) return []
    const limit = options?.limit ?? 50
    return searchDocuments(workDir, q, { limit, force: options?.force })
  }
  function resolveDocumentById(workDir, docId, cardRef) {
    void cardRef
    const id = String(docId ?? '').trim()
    const database = db(workDir)
    const missing = () => ({ status: 'missing', docId: id, cardPath: '', title: '', type: 'smart', nodeName: '', sourceLabel: '未知位置' })
    if (!id) return missing()
    const row = database.prepare(`SELECT d.id, d.node_id, d.legacy_scope, d.type, d.title, n.name AS node_name FROM documents d
      LEFT JOIN nodes n ON n.id = d.node_id WHERE d.id = ? AND d.deleted_at IS NULL`).get(id)
    if (row) {
      const place = documentPlace(database, row)
      return {
        status: 'ok', docId: row.id, title: row.title, type: row.type,
        cardPath: place.cardPath, nodeName: place.nodeName, sourceLabel: place.breadcrumb,
      }
    }
    const trashed = database.prepare('SELECT id, node_id, legacy_scope, type, title FROM documents WHERE id = ? AND deleted_at IS NOT NULL').get(id)
    if (trashed) {
      const place = documentPlace(database, trashed)
      return {
        status: 'trashed', docId: trashed.id, title: trashed.title, type: trashed.type,
        cardPath: place.cardPath, nodeName: place.nodeName, sourceLabel: place.breadcrumb,
        trashName: database.prepare('SELECT trash_name FROM trash_items WHERE category = ? AND restored_at IS NULL AND payload_json LIKE ?')
          .get('topo-documents', `%${id}%`)?.trash_name || '',
      }
    }
    return missing()
  }
  /** 批量 docId 反查：一次 IPC / 一次 IN 查询；逐字段口径与 resolveDocumentById 一致。 */
  function resolveDocumentsByIds(workDir, docIds) {
    const input = Array.isArray(docIds) ? docIds : []
    const ids = input.map((raw) => String(raw ?? '').trim())
    const unique = [...new Set(ids.filter(Boolean))]
    const missing = (id) => ({
      status: 'missing', docId: id, cardPath: '', title: '', type: 'smart', nodeName: '', sourceLabel: '未知位置',
    })
    if (unique.length === 0) return ids.map(missing)
    const database = db(workDir)
    const placeOf = createDocumentPlaceResolver(database)
    const resolved = new Map()
    const encoded = JSON.stringify(unique)
    const activeRows = database.prepare(`SELECT d.id, d.node_id, d.legacy_scope, d.type, d.title, n.name AS node_name
      FROM documents d LEFT JOIN nodes n ON n.id = d.node_id
      WHERE d.id IN (SELECT value FROM json_each(?)) AND d.deleted_at IS NULL`).all(encoded)
    for (const row of activeRows) {
      const place = placeOf(row)
      resolved.set(row.id, {
        status: 'ok', docId: row.id, title: row.title, type: row.type,
        cardPath: place.cardPath, nodeName: place.nodeName, sourceLabel: place.breadcrumb,
      })
    }
    const remaining = unique.filter((id) => !resolved.has(id))
    if (remaining.length > 0) {
      const trashedRows = database.prepare(`SELECT d.id, d.node_id, d.legacy_scope, d.type, d.title, n.name AS node_name
        FROM documents d LEFT JOIN nodes n ON n.id = d.node_id
        WHERE d.id IN (SELECT value FROM json_each(?)) AND d.deleted_at IS NOT NULL`).all(JSON.stringify(remaining))
      const trashNameStmt = database.prepare(
        'SELECT trash_name FROM trash_items WHERE category = ? AND restored_at IS NULL AND payload_json LIKE ?'
      )
      for (const row of trashedRows) {
        const place = placeOf(row)
        resolved.set(row.id, {
          status: 'trashed', docId: row.id, title: row.title, type: row.type,
          cardPath: place.cardPath, nodeName: place.nodeName, sourceLabel: place.breadcrumb,
          trashName: trashNameStmt.get('topo-documents', `%${row.id}%`)?.trash_name || '',
        })
      }
    }
    return ids.map((id) => resolved.get(id) ?? missing(id))
  }
  function resolveUnifiedDocumentPath(workDir, docId) {
    return unifiedTree(workDir).resolveDocumentPath(workDir, docId)
  }
  /**
   * 读取一条链接的引用次数：新写入的 doc_links 已带 ref_count，旧库 NULL 时按需从
   * 来源正文回填并写回，之后同一查询不再解析正文。语义与旧 referencesIn 同口径。
   */
  function resolveReferenceCount(database, sourceDocId, targetDocId, storedCount) {
    const known = Number(storedCount)
    if (storedCount != null && Number.isFinite(known) && known > 0) return Math.trunc(known)
    let count
    try {
      const row = database.prepare('SELECT content_json FROM documents WHERE id = ?').get(sourceDocId)
      count = countDocumentLinks(JSON.parse(row?.content_json || 'null'), targetDocId) || 1
    } catch { count = 1 }
    if (sourceDocId) {
      try {
        database.prepare('UPDATE doc_links SET ref_count = ? WHERE src_doc_id = ? AND dst_doc_id = ? AND ref_count IS NULL')
          .run(count, sourceDocId, targetDocId)
      } catch { /* 只读/旧库缺失列时忽略回填，不影响返回值 */ }
    }
    return count
  }

  function listDocumentBacklinks(workDir, docId) {
    const database = db(workDir)
    const target = String(docId)
    // 显式列出元数据列：绝不 SELECT d.*（content_json 在行尾，取它会读取整篇正文）。
    const rows = database.prepare(`SELECT l.src_doc_id, l.ref_count,
      d.id, d.node_id, d.legacy_scope, d.type, d.title, n.name AS node_name
      FROM doc_links l
      JOIN documents d ON d.id = l.src_doc_id
      LEFT JOIN nodes n ON n.id = d.node_id
      WHERE l.dst_doc_id = ? AND d.deleted_at IS NULL`).all(target)
    const placeOf = createDocumentPlaceResolver(database)
    return rows.map((row) => ({
      docId: row.src_doc_id,
      title: row.title,
      type: row.type,
      ...placeOf(row),
      references: resolveReferenceCount(database, row.src_doc_id, target, row.ref_count),
      status: 'ok',
    }))
  }

  function listDocumentRelations(workDir, docId, force = false) {
    const database = db(workDir)
    const target = String(docId)
    const incoming = listDocumentBacklinks(workDir, target)
    const current = database.prepare('SELECT id, node_id, legacy_scope, type, title FROM documents WHERE id = ? AND deleted_at IS NULL').get(target)
    let currentContentLoaded = false
    let currentContent = null
    const countInCurrent = (dstDocId) => {
      if (!current) return 1
      if (!currentContentLoaded) {
        currentContentLoaded = true
        try {
          const row = database.prepare('SELECT content_json FROM documents WHERE id = ?').get(target)
          currentContent = JSON.parse(row?.content_json || 'null')
        } catch { currentContent = null }
      }
      try { return countDocumentLinks(currentContent, dstDocId) || 1 } catch { return 1 }
    }
    const resolveOutgoingCount = (link) => {
      if (!current) return 1
      const known = Number(link.ref_count)
      if (link.ref_count != null && Number.isFinite(known) && known > 0) return Math.trunc(known)
      const count = countInCurrent(link.dst_doc_id)
      try {
        database.prepare('UPDATE doc_links SET ref_count = ? WHERE src_doc_id = ? AND dst_doc_id = ? AND ref_count IS NULL')
          .run(count, target, link.dst_doc_id)
      } catch { /* 忽略旧库回填失败 */ }
      return count
    }
    const links = database.prepare(`SELECT l.dst_doc_id, l.ref_count,
      d.id, d.node_id, d.legacy_scope, d.type, d.title, n.name AS node_name
      FROM doc_links l
      LEFT JOIN documents d ON d.id = l.dst_doc_id AND d.deleted_at IS NULL
      LEFT JOIN nodes n ON n.id = d.node_id
      WHERE l.src_doc_id = ?`).all(target)
    const placeOf = createDocumentPlaceResolver(database)
    const outgoing = links.map((link) => {
      if (!link.id) {
        return {
          docId: link.dst_doc_id, title: link.dst_doc_id, type: '', cardPath: '',
          nodeName: '', breadcrumb: '', references: resolveOutgoingCount(link), status: 'missing',
        }
      }
      return {
        docId: link.id, title: link.title, type: link.type, ...placeOf(link),
        references: resolveOutgoingCount(link), status: 'ok',
      }
    })
    return {
      incoming, outgoing,
      // SQL 即活索引：只有显式 force 才等价「重新解析全库正文」，常规查询零解析。
      parsed: force ? database.prepare('SELECT COUNT(*) n FROM documents WHERE deleted_at IS NULL AND content_json IS NOT NULL').get().n : 0,
      indexed: database.prepare('SELECT COUNT(*) n FROM doc_links').get().n,
    }
  }

  function listUnifiedTreeLevel(workDir, parentKey) {
    return unifiedTree(workDir).listTreeLevel(workDir, parentKey)
  }

  // ---------- 通用回收站 ----------

  function trashItems(workDir, category) {
    const rows = db(workDir).prepare('SELECT * FROM trash_items WHERE category = ? AND restored_at IS NULL ORDER BY deleted_at DESC').all(category)
    return rows.map((row) => {
      const meta = jsonParse(row.meta_json, {})
      return {
        trashName: row.trash_name, originalName: row.original_name, originalPath: row.original_path,
        deletedAt: row.deleted_at, size: row.size, isDirectory: Boolean(row.is_directory),
        category: row.category, meta, businessName: meta?.label || row.original_name,
        isImage: /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(String(row.original_name || '')),
        previewUrl: meta?.previewUrl || null,
        ...(meta?.documentId ? { documentId: meta.documentId, title: meta.title, type: meta.type } : {}),
      }
    })
  }
  function listAllTrashItems(workDir) {
    const rows = db(workDir).prepare('SELECT * FROM trash_items WHERE restored_at IS NULL ORDER BY deleted_at DESC').all()
    return rows.map((row) => ({
      trashName: row.trash_name, originalName: row.original_name, originalPath: row.original_path,
      deletedAt: row.deleted_at, size: row.size, isDirectory: Boolean(row.is_directory),
      category: row.category, meta: jsonParse(row.meta_json, {}),
      businessName: jsonParse(row.meta_json, {})?.label || row.original_name,
      isImage: /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(String(row.original_name || '')),
      previewUrl: null,
    }))
  }
  function clearAllTrashItems(workDir) {
    db(workDir).prepare('DELETE FROM trash_items').run()
  }
  function restoreGlobalTrashItem(workDir, category, trashNameValue) {
    const database = db(workDir)
    const item = database.prepare('SELECT * FROM trash_items WHERE category = ? AND trash_name = ? AND restored_at IS NULL').get(String(category), String(trashNameValue))
    if (!item) throw new Error('回收站条目不存在')
    switch (category) {
      case 'kbs': return restoreTrashKB(workDir, trashNameValue)
      case 'topo-documents': return self.restoreTrashDocumentById(workDir, item)
      case 'attachments': return self.restoreTrashAttachmentById(workDir, item)
      default: {
        database.prepare('UPDATE trash_items SET restored_at = ? WHERE id = ?').run(now(), item.id)
        return { restored: true }
      }
    }
  }

  // ---------- 工具 ----------

  function hasAsciiControlChar(value) {
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i)
      if (code <= 0x1f || code === 0x7f) return true
    }
    return false
  }
  /** 兼容 helper：逻辑路径串规范化（不落库，只供 cardAssetStorageKey 等过渡调用）。 */
  function normalizeScope(value) {
    const raw = String(value ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (raw === ROOT_ASSET_SCOPE || raw === '__ROOT__') return ''
    if (!raw) return ''
    const parts = raw.split('/')
    if (parts.some((part) => !part || part === '.' || part === '..' || hasAsciiControlChar(part))) {
      throw new Error(`节点作用域非法: ${raw}`)
    }
    return parts.join('/')
  }
  function firstSegmentOf(ref) {
    const slash = ref.indexOf('/')
    return slash < 0 ? ref : ref.slice(0, slash)
  }
  function trashName(category) {
    return `${Date.now()}-${category}-${randomUUID().slice(0, 8)}`
  }
  function getDocRow(workDir, docId) {
    const row = db(workDir).prepare('SELECT * FROM documents WHERE id = ? AND deleted_at IS NULL').get(String(docId))
    if (!row) throw new Error(`文档不存在: ${docId}`)
    return row
  }

  const self = {
    // 文档 / 附件仓储由 db-service 注入（避免循环依赖）
    conn, db, normalizeScope, trashName, getDocRow, trashItems, docCandidates,
    docScopeOf, docWhere, resolveDocScope, resolveRoomId, documentPlace, edgeToRow,
    requireStorage, storageKeyFor, cardKeyFor, requireWorkDir,
    readAppConfig, writeAppConfig, patchAppConfig,
    readLearningStatsData, readAllLearningStatsData, readLearningStatsSummary, writeLearningStatsData,
    flushLearningStats,
    isValidWorkDir, createWorkDir,
    listKBs, createKbsDir, deleteKbsDir, renameKB, listTrashKBs, restoreTrashKB, clearTrashKBs,
    readCardChildren, getGraphMeta, setGraphMeta, backupRoomGraph, readRoomNodeSummaries,
    listRoomNodeTargets, updateNodeLinkedDocuments,
    listDocumentCandidates, searchUnifiedDocuments, resolveDocumentById, resolveDocumentsByIds, resolveUnifiedDocumentPath,
    listDocumentBacklinks, listDocumentRelations, listUnifiedTreeLevel,
    listAllTrashItems, clearAllTrashItems, restoreGlobalTrashItem,
    MAX_ATTACHMENT_BYTES, MAX_IMPORT_FILES, MAX_IMPORT_BYTES, IMPORTABLE,
  }
  self.restoreTrashDocumentById = (workDir, item) => self.restoreDocument?.(workDir, item)
  self.restoreTrashAttachmentById = (workDir, item) => self.restoreAttachment?.(workDir, item)
  return self
}
