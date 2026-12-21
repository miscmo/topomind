/**
 * 面向用户的展示层「内部 id → 业务名称」投影。
 *
 * 背景：工具入参 / 返回结果 / 变更 ops 里必然带 docId / nodeId 等稳定主键
 * （模型定位实体要靠它），但这些东西不该出现在用户能看到的文本里。
 * 本模块只做**展示时替换**：不改请求载荷、不改工具协议、不碰事件真源，
 * 因此「工具调用用 id、给人看用业务名」两侧互不干扰。
 *
 * 纯函数：不读 store、不碰 React / IPC / 磁盘，可被门禁 esbuild 打包真跑。
 */
export type InternalIdKind = 'node' | 'document' | 'group' | 'edge' | 'reference' | 'task'

/** 查不到业务名时的可读兜底（按实体类别，绝不回显 id）。 */
export const INTERNAL_ID_KIND_LABEL: Record<InternalIdKind, string> = {
  node: '节点',
  document: '文档',
  group: '编组',
  edge: '连线',
  reference: '引用',
  task: '任务',
}

/** 从工作区当前数据构造的 id → 业务名查找表。 */
export type DisplayLabelLookup = (id: string) => string | undefined

/**
 * 候选 token：只切出可能含内部 id 的连续串。
 * 用字符类而不是 \b，兼容 JSON 引号 / 冒号 / 逗号等分隔符与中文混排。
 */
const ID_TOKEN_RE = /[A-Za-z0-9_:-]{6,}/g

const UUIDISH = /[0-9a-f]{8,}(?:-[0-9a-f]{4,})*/i

/** 判定一个 token 是不是本项目生成的内部标识，并给出业务类别。 */
export function classifyInternalId(token: string): InternalIdKind | null {
  if (/^card-/i.test(token) && UUIDISH.test(token.slice(5))) return 'node'
  if (/^grp-/i.test(token) && UUIDISH.test(token.slice(4))) return 'group'
  if (/^e-/i.test(token) && UUIDISH.test(token.slice(2))) return 'edge'
  if (/^doc_[0-9a-f]{32}$/i.test(token)) return 'document'
  if (/^ref-(?:document|node|block)-/i.test(token)) return 'reference'
  if (/^nodes:/i.test(token) || /^blocks:/i.test(token)) return 'reference'
  if (/^ai-[0-9a-z]{6,}-[0-9a-z]{6,}$/i.test(token)) return 'task'
  return null
}

/**
 * 把一段即将展示给用户的文本里的内部 id 换成业务名称。
 *
 * - lookup 命中 → `「业务名称」`（文档标题 / 节点标题）；
 * - 未命中（历史会话、实体已删除、换了工作区）→ 类别名（「文档」「节点」…），
 *   仍是可读的业务描述，不会漏出任何 id；
 * - 非 id token 原样保留，参数名、正文内容、数值都不受影响。
 */
export function humanizeDisplayText(text: string, lookup?: DisplayLabelLookup): string {
  if (typeof text !== 'string' || text.length === 0) return text
  return text.replace(ID_TOKEN_RE, (token) => {
    const kind = classifyInternalId(token)
    if (!kind) return token
    const name = lookup?.(token)
    const label = typeof name === 'string' ? name.trim() : ''
    return label ? `「${label}」` : INTERNAL_ID_KIND_LABEL[kind]
  })
}
