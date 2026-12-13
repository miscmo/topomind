/**
 * 旧档升级引导（迁移期唯一运行时入口）。
 *
 * 进入工作区时若发现旧 `kbs/` 归档且本库尚未打迁移戳，调用一次性导入器把
 * 知识库数据搬进 SQLite；之后 `kbs/` 只是只读归档，所有 db:* 能力只读 SQLite。
 * 这里不实现任何目录读取逻辑，只做「是否需要迁移」的判定与迁移器调用。
 */
import nodeFs from 'node:fs'
import nodePath from 'node:path'
import { openDatabase, requireWorkDir } from './connection.js'
import { storageKeyFromAttachmentRef } from '../services/storage/storage-key.js'
import { importLegacyWorkspace } from './migrate-legacy.js'

/** 已判定过的工作目录，避免每次 db:* 调用都重复探测。 */
const checked = new Set()

export function resetLegacyBootstrapCache() {
  checked.clear()
}

export function ensureLegacyWorkspaceMigrated(workDir) {
  const root = requireWorkDir(workDir)
  if (checked.has(root)) return null
  if (!nodeFs.existsSync(nodePath.join(root, 'kbs'))) {
    checked.add(root)
    return null
  }
  const conn = openDatabase(root)
  const stamp = conn.db.prepare("SELECT value FROM meta WHERE key = 'legacy_migrated_at'").get()
  if (stamp?.value) {
    checked.add(root)
    return null
  }
  const stats = importLegacyWorkspace(root, {
    verify: true,
    keyFor: (scope, ref) => storageKeyFromAttachmentRef(scope, ref),
  })
  checked.add(root)
  return stats
}
