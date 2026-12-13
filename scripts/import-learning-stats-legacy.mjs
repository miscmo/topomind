#!/usr/bin/env node
/**
 * 把旧 learning_stats/ 目录的历史日统计补进 SQLite 的 learning_stats 表。
 *
 *   node --experimental-sqlite scripts/import-learning-stats-legacy.mjs --work-dir D:/Document/NoteBook
 *   ... --commit            # 幂等写入（INSERT OR IGNORE，绝不覆盖 DB 已有真源）
 *   ... --out report.json
 *   ... --strict            # 有缺口时退出码 1
 *
 * 口径与 electron/db/repository.js#writeLearningStatsData 一致：
 *   date_key = 文件名（'meta' 或 YYYY-MM-DD），payload_json = 文件内容的 JSON 对象，
 *   updated_at = 文件 mtime（毫秒）。readAllLearningStatsData 只认日期形 key，
 *   所以 meta 是独立键；运行时真源优先，冲突键一律保留 DB 现有值并归档留证。
 *
 * --commit 会先在 <workDir>/backups/ 下 VACUUM INTO 一份完整备份（含 WAL），
 * 备份失败或已存在则拒绝写入。除此之外绝不删除/移动任何文件。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const args = process.argv.slice(2)
const arg = (name, fallback = '') => {
  const i = args.indexOf(name)
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback
}
const ROOT = path.resolve(arg('--work-dir', process.cwd()))
const DIR = path.resolve(arg('--dir', path.join(ROOT, 'learning_stats')))
const DB_FILE = path.join(ROOT, 'topomind.db')
const OUT = arg('--out')
const COMMIT = args.includes('--commit')
const STRICT = args.includes('--strict')

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
const normalize = (s) => JSON.stringify(JSON.parse(s))
const report = {
  workDir: ROOT, sourceDir: DIR, commitMode: COMMIT,
  scanned: 0, invalid: [], missing: [], identical: [], conflicting: [],
  backup: null, inserted: 0, verified: 0, conflictsUntouched: true,
}

if (!fs.existsSync(DB_FILE)) throw new Error(`数据库不存在: ${DB_FILE}`)
if (!fs.existsSync(DIR)) throw new Error(`旧统计目录不存在: ${DIR}`)

// 1. 扫描目录，按 repository.js 的 key 规则归一化
const entries = []
for (const e of fs.readdirSync(DIR, { withFileTypes: true })) {
  if (!e.isFile()) continue
  report.scanned += 1
  const key = e.name === 'meta.json' ? 'meta'
    : /^\d{4}-\d{2}-\d{2}\.json$/.test(e.name) ? e.name.slice(0, 10) : ''
  if (!key) { report.invalid.push({ file: e.name, reason: '非 meta.json / YYYY-MM-DD.json' }); continue }
  const file = path.join(DIR, e.name)
  let payload
  try { payload = normalize(fs.readFileSync(file, 'utf8')) }
  catch (err) { report.invalid.push({ file: e.name, reason: `JSON 解析失败: ${err.message}` }); continue }
  entries.push({ key, file, payload, mtime: Math.round(fs.statSync(file).mtimeMs) })
}

// 2. 只读对比 DB
{
  const db = new DatabaseSync(DB_FILE, { readOnly: true })
  const rows = new Map(db.prepare('SELECT date_key, payload_json FROM learning_stats').all()
    .map((r) => [r.date_key, r.payload_json]))
  report.databaseRows = rows.size
  report.databaseIntegrity = db.prepare('PRAGMA integrity_check').get().integrity_check
  for (const e of entries) {
    const cur = rows.get(e.key)
    if (cur === undefined) report.missing.push({ key: e.key, bytes: e.payload.length })
    else if (sha(normalize(cur)) === sha(e.payload)) report.identical.push(e.key)
    else report.conflicting.push({ key: e.key, dbBytes: cur.length, legacyBytes: e.payload.length,
      dbSha256: sha(normalize(cur)), legacySha256: sha(e.payload) })
  }
  db.close()
}
report.summary = { scanned: report.scanned, valid: entries.length, invalid: report.invalid.length,
  missing: report.missing.length, identical: report.identical.length, conflicting: report.conflicting.length }

// 3. 可选：备份 + 幂等写入 + 逐条复验
if (COMMIT) {
  const backupDir = path.join(ROOT, 'backups')
  fs.mkdirSync(backupDir, { recursive: true })
  const stamp = new Date().toISOString().slice(0, 10)
  const backupFile = path.join(backupDir, `${stamp}-pre-learning-stats-import.db`)
  if (fs.existsSync(backupFile)) throw new Error(`备份已存在，拒绝覆盖: ${backupFile}`)
  {
    const src = new DatabaseSync(DB_FILE)
    src.exec(`VACUUM INTO '${backupFile.replace(/'/g, "''")}'`)
    src.close()
    const chk = new DatabaseSync(backupFile, { readOnly: true })
    if (chk.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('备份完整性检查失败')
    report.backup = { file: backupFile, bytes: fs.statSync(backupFile).size,
      rows: chk.prepare('SELECT COUNT(*) n FROM learning_stats').get().n, integrity: 'ok' }
    chk.close()
  }

  const before = new DatabaseSync(DB_FILE, { readOnly: true })
  const conflictBefore = new Map(report.conflicting.map((c) => [c.key, c.dbSha256]))
  before.close()

  const db = new DatabaseSync(DB_FILE)
  const upsert = db.prepare(`INSERT OR IGNORE INTO learning_stats(date_key, payload_json, updated_at)
    VALUES (?, ?, ?)`)
  db.exec('BEGIN')
  try {
    for (const e of entries) {
      const r = upsert.run(e.key, e.payload, e.mtime)
      if (r.changes) report.inserted += 1
    }
    db.exec('COMMIT')
  } catch (err) { db.exec('ROLLBACK'); db.close(); throw err }
  db.close()

  const after = new DatabaseSync(DB_FILE, { readOnly: true })
  for (const e of entries) {
    const row = after.prepare('SELECT payload_json FROM learning_stats WHERE date_key = ?').get(e.key)
    if (!row) throw new Error(`写入后缺失: ${e.key}`)
    if (sha(normalize(row.payload_json)) !== sha(e.payload)) {
      // 冲突键允许保持 DB 真源，但必须确认它没被改动
      if (!conflictBefore.has(e.key) || conflictBefore.get(e.key) !== sha(normalize(row.payload_json))) {
        throw new Error(`写入后内容异常: ${e.key}`)
      }
      continue
    }
    report.verified += 1
  }
  report.conflictsUntouched = report.conflicting.every((c) => {
    const row = after.prepare('SELECT payload_json FROM learning_stats WHERE date_key = ?').get(c.key)
    return row && sha(normalize(row.payload_json)) === c.dbSha256
  })
  report.databaseIntegrity = after.prepare('PRAGMA integrity_check').get().integrity_check
  report.databaseRows = after.prepare('SELECT COUNT(*) n FROM learning_stats').get().n
  after.close()
  if (!report.conflictsUntouched) throw new Error('冲突键被意外改动')
}

report.verdict = report.invalid.length === 0
  && report.databaseIntegrity === 'ok'
  && (!COMMIT || (report.inserted === report.missing.length
    && report.conflictsUntouched
    && report.verified === entries.length - report.conflicting.length))
  ? 'OK' : 'CHECK'

const text = JSON.stringify(report, null, 2) + '\n'
if (OUT) fs.writeFileSync(OUT, text, 'utf8')
process.stdout.write(text)
if ((STRICT && report.missing.length && !COMMIT) || report.invalid.length || report.verdict === 'CHECK') process.exitCode = 1
