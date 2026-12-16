/**
 * 工作区上下文漂移检测（纯函数，无 import、无 IO，可在门禁里脱离 React 真跑）。
 *
 * 背景：发问瞬间会「冻结」一份选中快照 —— 选中信封、systemPrompt 变量、随附的
 * 目标内容都取自那一刻。这是为了让模型一轮之内看到的 docId / nodeIds / blockIds
 * 不随用户中途点击而漂移（否则工具调用会打到移动了的目标上）。
 *
 * 代价是：用户在 agent 跑的过程中换了选中、切了房间 / 标签页，模型并不知道，
 * 面板也没有任何提示 —— 用户会以为「我明明选了这个」，模型却在改另一个东西。
 *
 * 这里只负责「判断有没有漂移、漂移在哪」，不做任何同步动作：
 * 同步由调用方决定（运行中走 pi 官方 steer 插话，空闲时回填输入框）。
 *
 * 注意：工具 handler 读的是**实时**状态（runtime.getContext() / read.readDocument
 * 每次调用都现读 store 与磁盘），所以漂移只影响「本轮已冻结的信封与提示词变量」，
 * 不影响后续工具调用看到的数据。
 */
import type { SelectionContextSnapshot, SelectionTargetRef, ToolWorkspaceContext } from '../tools/toolTypes'

/** 一份可比较的上下文指纹：只取会进信封 / 提示词变量的字段，顺序保持原样。 */
export interface ContextFingerprint {
  documentId: string
  documentNodeId: string
  nodeIds: string[]
  blockIds: string[]
  pinned: string[]
  activeDocumentId: string
  activeTabId: string
  roomPath: string
}

function pinnedKey(target: SelectionTargetRef): string {
  const parts = [target.kind, target.id]
  if (target.docId) parts.push(`doc=${target.docId}`)
  if (target.nodeIds?.length) parts.push(`nodes=${target.nodeIds.join('|')}`)
  if (target.blockIds?.length) parts.push(`blocks=${target.blockIds.join('|')}`)
  return parts.join(';')
}

const EMPTY_SELECTION: SelectionContextSnapshot = {
  documentId: null,
  documentTitle: '',
  documentNodeId: null,
  nodeIds: [],
  nodeLabels: [],
  containerDocs: [],
  blockIds: [],
  blockExcerpt: '',
  pinned: [],
}

/** 从工具运行时的工作区上下文冻结一份指纹。字段缺失一律归一为空值，绝不抛错。 */
export function buildContextFingerprint(context: Partial<ToolWorkspaceContext> | null | undefined): ContextFingerprint {
  const selection = context?.selection ?? EMPTY_SELECTION
  const list = (value: readonly unknown[] | undefined): string[] =>
    (Array.isArray(value) ? value : []).filter((item): item is string => typeof item === 'string' && item.trim() !== '')
  return {
    documentId: selection.documentId ?? '',
    documentNodeId: selection.documentNodeId ?? '',
    nodeIds: list(selection.nodeIds),
    blockIds: list(selection.blockIds),
    pinned: (Array.isArray(selection.pinned) ? selection.pinned : []).map(pinnedKey),
    activeDocumentId: context?.activeDocumentId ?? '',
    activeTabId: context?.activeTabId ?? '',
    roomPath: context?.roomPath ?? '',
  }
}

/** 指纹的稳定字符串形式：同一份上下文两次计算必须完全一致。 */
export function contextFingerprintKey(fingerprint: ContextFingerprint): string {
  return JSON.stringify([
    fingerprint.documentId,
    fingerprint.documentNodeId,
    fingerprint.nodeIds,
    fingerprint.blockIds,
    fingerprint.pinned,
    fingerprint.activeDocumentId,
    fingerprint.activeTabId,
    fingerprint.roomPath,
  ])
}

export interface ContextDrift {
  /** 是否有任何一项漂移。 */
  changed: boolean
  /** 面向用户的变化说明；无漂移时为空数组。 */
  reasons: string[]
}

const NO_DRIFT: ContextDrift = { changed: false, reasons: [] }

function sameList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false
  }
  return true
}

/**
 * 比较「发问时冻结的指纹」与「当前实时指纹」。
 *
 * 顺序敏感：节点 / 块的选中顺序变了也算漂移，因为信封里的顺序就是模型看到的顺序。
 * 只报告真正影响定位的项；标题、片段这类展示性字段变化不计入。
 */
export function diffContextFingerprint(
  sent: ContextFingerprint | null | undefined,
  live: ContextFingerprint | null | undefined,
): ContextDrift {
  if (!sent || !live) return NO_DRIFT
  const reasons: string[] = []
  if (sent.documentId !== live.documentId || sent.activeDocumentId !== live.activeDocumentId) {
    reasons.push('当前文档已切换')
  }
  if (!sameList(sent.nodeIds, live.nodeIds)) reasons.push('选中节点已变化')
  if (!sameList(sent.blockIds, live.blockIds)) reasons.push('选中内容块已变化')
  if (!sameList(sent.pinned, live.pinned)) reasons.push('附加引用已变化')
  if (sent.roomPath !== live.roomPath) reasons.push('房间已切换')
  if (sent.activeTabId !== live.activeTabId) reasons.push('标签页已切换')
  return reasons.length > 0 ? { changed: true, reasons } : NO_DRIFT
}
