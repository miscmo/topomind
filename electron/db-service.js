/**
 * SQLite 唯一真源：主进程能力门面。
 *
 * 69 个 db:* IPC handler 全部落到这里。业务层不再有「文件系统目录树」概念：
 *  - 知识库 / 图 / 文档 / 引用 / 配置 / 回收站 → SQLite（electron/db/）；
 *  - 附件二进制 → COS（blob_key 由冻结的 assetScope + path-v1 生成）；
 *  - 与知识库无关的 AI 会话 / pi JSONL / 日志 / 凭证 / windowState → 暂留目录。
 */
import nodePath from 'node:path'
import { dialog, shell } from 'electron'
import { getStorageFacade } from './services/storage/storage-runtime.js'
import { readAppConfigFile, writeAppConfigFile } from './services/workspace-config-io.js'
import { cardAssetStorageKey as cardAssetKey } from './services/storage/storage-key.js'
import { closeAllDatabases, openDatabase, inspectDatabase, getActiveDatabase, requireWorkDir } from './db/connection.js'
import { createRepository } from './db/repository.js'
import { createDocumentRepository } from './db/documents.js'
import { createAttachmentRepository } from './db/attachments.js'
import { ensureLegacyWorkspaceMigrated } from './db/legacy-bootstrap.js'

/** 原生文件选择：只在「外部文件导入」链路使用，不是知识库目录语义。 */
async function showDialog(options) {
  const result = await dialog.showOpenDialog({
    properties: options?.properties || ['openFile'],
    filters: options?.filters,
  })
  return result.canceled ? [] : (result.filePaths || [])
}

const core = createRepository({
  getStorage: (workDir) => getStorageFacade(workDir),
  shell,
  showDialog,
  readLegacyConfig: (workDir) => {
    try { return readAppConfigFile(workDir) } catch { return {} }
  },
  writeLegacyConfig: (workDir, config) => writeAppConfigFile(workDir, config),
  ensureLegacy: (root) => ensureLegacyWorkspaceMigrated(root),
})
const documents = createDocumentRepository(core)
const attachments = createAttachmentRepository(core)
Object.assign(core, {
  restoreDocument: documents.restoreTrashDocument,
  restoreAttachment: attachments.restoreTrashAttachmentById,
  showDialog,
})

/** 方法名与旧 fileService 对齐，main.js 只需换数据源；语义全部是 SQLite 能力。 */
export const dbService = {
  ...Object.fromEntries(Object.entries(core).filter(([, value]) => typeof value === 'function')),
  ...documents,
  ...attachments,

  // 别名：main.js 的 handler 用 readGraphMeta / writeGraphMeta 等命名。
  readGraphMeta: core.getGraphMeta,
  writeGraphMeta: core.setGraphMeta,
  cardAssetStorageKey: (workDir, scope, rel) => cardAssetKey(core.normalizeScope(scope) || '__ROOT__', rel),

  readWindowState: (workDir) => readAppConfigFile(workDir).windowState || null,
  writeWindowState: (workDir, state) => {
    const config = readAppConfigFile(workDir)
    writeAppConfigFile(workDir, { ...config, windowState: state })
  },

  /** 导入 KB：从旧目录一次性导入 SQLite（迁移器契约，运行时不读目录树）。 */
  importKB: async (workDir, sourcePath) => {
    const { importLegacyKB } = await import('./db/migrate-legacy.js')
    return importLegacyKB(workDir, sourcePath, core)
  },
}

export function requireValidWorkDir(workDir) {
  const root = requireWorkDir(workDir)
  ensureLegacyWorkspaceMigrated(root)
  const info = inspectDatabase(root)
  if (!info.exists) throw new Error(`SQLite 知识库不存在: ${root}`)
  if (!info.valid) throw new Error('SQLite 知识库版本或完整性校验失败')
  return root
}

export { closeAllDatabases, openDatabase, getActiveDatabase, inspectDatabase }
export const databaseFilePath = (workDir) => nodePath.join(requireWorkDir(workDir), 'topomind.db')
