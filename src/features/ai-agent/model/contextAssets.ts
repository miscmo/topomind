/**
 * Phase 3 §5.6：把主进程 `pi:context:assets` 结果投影成 `assembleContext` 的输入字段。
 *
 * 纯函数、不碰 IPC / store，供发问（sendText）与上下文检视（buildContextPayload）两处
 * 组装点共用，也可被门禁脚本打包真跑。约定：
 *  - 只读取器需要的字段：指令文本 / 版本哈希、技能元数据（过滤 disableModelInvocation）、
 *    压缩摘要文本 / 哈希；绝不做业务写入；
 *  - 请求失败（ok !== true 或抛错）返回空对象：三层保持 `not_configured`，发问不阻断；
 *  - 压缩摘要只记进 manifest（`sessionSummaryInPrompt:false`）——pi 自己已把最新
 *    compaction summary 投影进会话上下文，重复拼进 systemPrompt 会双倍注入。
 */
import type { PiContextAssetsResult } from '@/core/pi-backend'
import type { ContextAssemblySkillItem } from './contextAssembler'

export interface AssembledAssetFields {
  workspaceInstructions?: string
  workspaceInstructionsSource?: string
  skillsIndex?: ContextAssemblySkillItem[]
  skillsSource?: string
  sessionSummary?: string
  sessionSummarySource?: string
  sessionSummaryInPrompt?: boolean
}

/** 未知载荷收敛成纯数据；任何字段缺失都安全降级为空。 */
export function assembleAssetFields(assets: unknown): AssembledAssetFields {
  if (!assets || typeof assets !== 'object') return {}
  const result = assets as Partial<PiContextAssetsResult>
  if (result.ok !== true) return {}
  const fields: AssembledAssetFields = {}

  const instructions = result.instructions
  if (instructions && typeof instructions === 'object') {
    const text = typeof instructions.text === 'string' ? instructions.text : ''
    const hash = typeof instructions.hash === 'string' ? instructions.hash.slice(0, 32) : ''
    fields.workspaceInstructions = text
    if (hash) fields.workspaceInstructionsSource = `workspace:instructions@${hash}`
  }

  const rawSkills = Array.isArray(result.skills) ? result.skills : []
  fields.skillsIndex = rawSkills
    .filter((item) => item && typeof item === 'object' && item.disableModelInvocation !== true)
    .map((item) => {
      const name = typeof item.name === 'string' ? item.name.trim().slice(0, 80) : ''
      const description = typeof item.description === 'string' ? item.description : ''
      const trigger = typeof item.trigger === 'string' ? item.trigger : ''
      return {
        name,
        description,
        ...(trigger ? { trigger } : {}),
      }
    })
    .filter((item) => item.name.length > 0)

  const summary = result.sessionSummary
  if (summary && typeof summary === 'object' && typeof summary.text === 'string' && summary.text.trim()) {
    const hash = typeof summary.hash === 'string' ? summary.hash.slice(0, 32) : ''
    fields.sessionSummary = summary.text
    fields.sessionSummarySource = hash ? `session:compaction@${hash}` : 'session:compaction'
    fields.sessionSummaryInPrompt = false
  }
  return fields
}
