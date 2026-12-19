/**
 * 会话树底部详情面板：未选中时给出使用提示与统计；选中后展示条目字段与按需读取的原始 JSON。
 *
 * 纯展示：完整 entry 原文由上层按需 IPC 取回后经 detail / detailLoading 传入。
 */
import type { ReactNode } from 'react'
import { GitBranch } from 'lucide-react'
import { TM_UI, tmUI } from '@/shared/ui/controlStyles'
import type { PiSessionEntryDetail, PiSessionTreeNode, PiSessionTreeSnapshot } from '@/core/pi-backend'
import { entryKindLabel, formatCount, formatCost, formatEntryTime } from '../sessionTree/model/sessionTreeProjection'

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={TM_UI.sessionTreeField}>
      <span>{label}</span>
      <span>{children}</span>
    </div>
  )
}

export interface SessionTreeDetailPaneProps {
  selectedNode: PiSessionTreeNode | null
  stats: PiSessionTreeSnapshot['stats']
  showRawJson: boolean
  detailLoading: boolean
  detail: PiSessionEntryDetail | null
  onToggleRawJson: () => void
}

export function SessionTreeDetailPane({
  selectedNode, stats, showRawJson, detailLoading, detail, onToggleRawJson,
}: SessionTreeDetailPaneProps) {
  return (
    <div className={TM_UI.sessionTreeDetail} data-tm-ai-tree-detail="">
      {!selectedNode ? (
        <div className={TM_UI.sessionTreeEmpty}>
          <GitBranch className={TM_UI.iconLg} />
          <strong>点击左侧任意条目，查看它的完整字段与原始 JSON</strong>
          <span>
            共 {stats.totalEntries} 条 entry · {stats.messageCount} 条消息
            · {stats.branchPoints} 个分支点 · 最大深度 {stats.maxDepth}
          </span>
          <span>主线始终平铺；只有分叉点能收起旁路，旁路默认只露首条、每次展开 10 条。</span>
          {stats.truncated && <span>节点数超出展示上限，已截断。</span>}
        </div>
      ) : (
        <>
          <div className={tmUI(TM_UI.label, 'mb-1')}>条目详情（只读）</div>
          <div className={TM_UI.sessionTreeDetailGroup}>基本信息</div>
          <Field label="类型">{entryKindLabel(selectedNode)} · {selectedNode.type}</Field>
          {selectedNode.role && <Field label="角色">{selectedNode.role}</Field>}
          <Field label="时间">{formatEntryTime(selectedNode.timestamp)} · {selectedNode.timestamp || '—'}</Field>
          <Field label="entry id">{selectedNode.id}</Field>
          <Field label="parentId">{selectedNode.parentId ?? '(根)'}</Field>

          <div className={TM_UI.sessionTreeDetailGroup}>结构与位置</div>
          <Field label="深度 / 子级">第 {selectedNode.depth} 层 · {selectedNode.childCount} 个子条目</Field>
          <Field label="生效路径">{selectedNode.inPath ? '是（root → leaf）' : '否（旁路分支）'}</Field>
          {selectedNode.label && <Field label="标记">{selectedNode.label}</Field>}

          <div className={TM_UI.sessionTreeDetailGroup}>内容与用量</div>
          {selectedNode.model && <Field label="模型">{selectedNode.model}</Field>}
          {selectedNode.stopReason && <Field label="停止原因">{selectedNode.stopReason}</Field>}
          {selectedNode.tokens !== undefined && <Field label="tokens">{formatCount(selectedNode.tokens)}</Field>}
          {selectedNode.cost !== undefined && <Field label="cost">{formatCost(selectedNode.cost)}</Field>}
          {selectedNode.toolCalls && selectedNode.toolCalls.length > 0 && (
            <Field label="工具调用">{selectedNode.toolCalls.join('、')}</Field>
          )}
          <Field label="原文字符数">{formatCount(selectedNode.chars)}</Field>

          <div className={TM_UI.sessionTreeDetailGroup}>摘要</div>
          <div className={TM_UI.sessionTreeQuote}>{selectedNode.preview || '（空）'}</div>
          <div className="mt-2 flex flex-wrap gap-1">
            <button
              type="button"
              title="按需读取这条 entry 的完整 JSON"
              onClick={onToggleRawJson}
              className={showRawJson ? TM_UI.buttonActive : TM_UI.button}
              data-tm-ai-tree-json-toggle=""
            >
              {showRawJson ? '收起原始 JSON' : '查看原始 JSON'}
            </button>
          </div>
          {showRawJson && (
            detailLoading
              ? <div className={tmUI(TM_UI.hint, 'mt-2')}>正在读取原始条目…</div>
              : (
                <pre className={TM_UI.sessionTreeJson} data-tm-ai-tree-entry-json="">
                  {detail?.json || detail?.reason || '（无内容）'}
                </pre>
              )
          )}
          {detail?.truncated && <div className={tmUI(TM_UI.hint, 'mt-1')}>原始条目过长，已截断展示。</div>}
        </>
      )}
    </div>
  )
}
