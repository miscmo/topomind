/**
 * 会话树「原始 JSONL」视图：磁盘文件逐行原文，只读、可筛选、可搜索、超长截断。
 *
 * 高亮只切片、不改写字符：着色后整行 textContent 仍与磁盘原文逐字一致。
 */
import { Braces, Search } from 'lucide-react'
import { TM_UI } from '@/shared/ui/controlStyles'
import {
  highlightSegments, tokenizeJson,
  type RawLineView,
} from '../sessionTree/model/sessionTreeProjection'

export interface SessionTreeRawViewProps {
  rows: RawLineView[]
  total: number
  query: string
  noFile: boolean
  truncated: boolean
  filterLabel: string
}

/** 只切片、不改写字符：高亮后整行 textContent 仍与磁盘原文逐字一致。 */
function JsonText({ text, query }: { text: string; query: string }) {
  return (
    <>
      {tokenizeJson(text).map((token, tokenIndex) => (
        <span key={tokenIndex} data-tm-tree-json-token={token.kind}>
          {highlightSegments(token.text, query).map((segment, segmentIndex) => segment.match
            ? <mark key={segmentIndex} className={TM_UI.sessionTreeMark}>{segment.text}</mark>
            : <span key={segmentIndex}>{segment.text}</span>)}
        </span>
      ))}
    </>
  )
}

function RawLine({ row, query }: { row: RawLineView; query: string }) {
  return (
    <div
      className={TM_UI.sessionTreeRawline}
      data-tm-tree-raw-type={row.type}
      data-tm-tree-raw-index={row.index}
    >
      <span>{row.index}</span>
      <span className={TM_UI.sessionTreeRawKind} data-tm-tree-tone={row.tone}>{row.kindLabel}</span>
      <span><JsonText text={row.text} query={query} /></span>
    </div>
  )
}

export function SessionTreeRawView({ rows, total, query, noFile, truncated, filterLabel }: SessionTreeRawViewProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-2" data-tm-ai-tree-raw="">
      <div className={TM_UI.sessionTreeRawBar}>
        <span data-tm-ai-tree-raw-count="">显示 {rows.length} / 共 {total} 行</span>
        <span>过滤「{filterLabel}」{query.trim() ? ` · 搜索「${query.trim()}」` : ''}</span>
        {truncated && <span>文件过大，已截断展示</span>}
        <span>原文只读，着色不改变内容；完整单条请回「会话时间线」点选查看</span>
      </div>
      {noFile || total === 0 ? (
        <div className={TM_UI.sessionTreeEmpty}>
          <Braces className={TM_UI.iconLg} />
          <span>当前会话还没有写入 JSONL 文件（发出第一条消息后出现）。</span>
        </div>
      ) : rows.length === 0 ? (
        <div className={TM_UI.sessionTreeEmpty}>
          <Search className={TM_UI.iconLg} />
          <span>没有符合当前过滤 / 搜索条件的行。</span>
        </div>
      ) : (
        <div className={TM_UI.sessionTreeRaw}>
          {rows.map((row) => <RawLine key={row.index} row={row} query={query} />)}
        </div>
      )}
    </div>
  )
}
