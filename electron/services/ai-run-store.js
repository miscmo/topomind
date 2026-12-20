/**
 * AI 运行时事件真源（Phase 0：Session 服务的主进程存储与投影层）。
 *
 * 双真源分工（docs/design/agent-runtime-v2.md §5.1）：
 *  - LLM transcript 仍由 pi JSONL 管理（pi-session-store 投影消息正文）；
 *  - 应用运行事件（过程时间线 / 工具入参结果 / 审批 / 计划 / 委托 / 通知）写 SQLite
 *    `ai_runs / ai_run_events / ai_approvals`，按 `session_id` 路由；
 *  - `sessionView()` 把两者合成 renderer 可直接 hydrate 的 `AiSessionView`：
 *    消息来自 JSONL，时间线来自事件表（按 run 分组后挂到对应助手消息 id 上）。
 *
 * 约束：
 *  - 事件只追加、按 run 内 seq 单调递增；写入前统一裁剪，避免整篇文档 / base64 塞进库；
 *  - 所有公开方法失败都吞掉（返回安全降级值）：事件存储不可用绝不能阻断对话；
 *  - 不写日志、不打印内容（C10 / C15）。
 */
import { openDatabase } from '../db/connection.js'
import { classifyFailure, failureClassLabel, normalizeFailureClass, retryPolicyOf } from '../agent-runtime.generated.js'

const LIMITS = Object.freeze({
  maxEventsPerAppend: 48,
  maxSessionEvents: 6000,
  maxPayloadChars: 48000,
  maxStringChars: 8000,
  userTextMax: 2000,
  maxRuns: 400,
  /** 提案（patch + plan）落库上限：不走事件裁剪（会截断文档正文），只做整体上限防库膨胀。 */
  maxProposalChars: 2_000_000,
})

/** 允许 renderer 上报的事件类型（主进程宿主内部事件不受此表限制）。 */
const CLIENT_EVENT_TYPES = new Set([
  'tool_call', 'tool_result', 'proposal_created', 'approval_resolved',
  'plan_update', 'delegation', 'references', 'notice',
])

const PROPOSAL_COLUMNS = 'request_id, session_id, run_id, room_path, policy_action, policy_mode, approval_keys_json, turn_index, patch_json, plan_json, status, created_at, resolved_at'

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function shortText(value, max) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

/** 深度裁剪：长字符串截断、数组 / 对象限宽限深，保证事件表不会被巨型载荷撑爆。 */
function clipValue(value, depth = 0) {
  if (value == null) return value
  if (typeof value === 'string') {
    return value.length > LIMITS.maxStringChars ? `${value.slice(0, LIMITS.maxStringChars)}…[已截断]` : value
  }
  if (typeof value !== 'object') return value
  if (depth >= 6) return '[已截断：层级过深]'
  if (Array.isArray(value)) {
    return value.slice(0, 80).map((item) => clipValue(item, depth + 1))
  }
  /** @type {Record<string, unknown>} */
  const out = {}
  let count = 0
  for (const [key, child] of Object.entries(value)) {
    if (count >= 80) break
    if (typeof child === 'function' || child === undefined) continue
    out[key] = clipValue(child, depth + 1)
    count += 1
  }
  return out
}

function safeJson(payload) {
  /** @type {string} */
  let json
  try {
    json = JSON.stringify(clipValue(payload ?? {}))
  } catch {
    json = '{"truncated":true,"preview":"（载荷无法序列化）"}'
  }
  if (json.length > LIMITS.maxPayloadChars) {
    json = JSON.stringify({ truncated: true, preview: json.slice(0, 2000) })
  }
  return json
}

function parseJson(text, fallback) {
  try {
    const parsed = JSON.parse(String(text ?? ''))
    return parsed ?? fallback
  } catch {
    return fallback
  }
}

/** 提案载荷独立序列化：绝不走 clipValue（8000 字符截断会毁掉 patch / plan 与文档正文）。 */
function proposalJson(value) {
  try {
    const json = JSON.stringify(value)
    if (typeof json !== 'string' || json.length === 0 || json.length > LIMITS.maxProposalChars) return ''
    return json
  } catch {
    return ''
  }
}

function normalizeRound(value, fallback = 0) {
  const num = Number(value)
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : fallback
}

/**
 * @param {{ getWorkDir: () => string }} deps
 */
export function createAiRunStore({ getWorkDir }) {
  /** 打开（或复用）当前工作区库；未进入工作目录时返回 null。 */
  function conn() {
    try {
      const workDir = getWorkDir()
      if (typeof workDir !== 'string' || !workDir.trim()) return null
      return openDatabase(workDir)
    } catch {
      return null
    }
  }

  /**
   * 按会话写侧裁剪（上限的真正执行点）：
   *  - 事件保留最新 maxSessionEvents 条、run 保留最新 maxRuns 条（查询端同样取最新 N 条再按正序返回）；
   *  - 仍有 pending 审批 / 提案的 run 及其事件永不裁剪（重启后仍要恢复人工审批）。
   * 只在写入事务内调用，和追加事件同生共死。
   */
  function pruneSessionHistory(info, sessionId) {
    const db = info.db
    const pendingRuns = new Set()
    for (const row of db.prepare("SELECT run_id FROM ai_approvals WHERE session_id = ? AND status = 'pending'").all(sessionId)) {
      pendingRuns.add(String(row.run_id))
    }
    for (const row of db.prepare("SELECT run_id FROM ai_patch_proposals WHERE session_id = ? AND status = 'pending'").all(sessionId)) {
      pendingRuns.add(String(row.run_id))
    }
    const staleEvents = db.prepare(
      'SELECT id, run_id FROM ai_run_events WHERE session_id = ? ORDER BY rowid DESC LIMIT -1 OFFSET ?',
    ).all(sessionId, LIMITS.maxSessionEvents)
    if (staleEvents.length > 0) {
      const deleteEvent = db.prepare('DELETE FROM ai_run_events WHERE id = ?')
      for (const row of staleEvents) {
        if (pendingRuns.has(String(row.run_id))) continue
        deleteEvent.run(String(row.id))
      }
    }
    const staleRuns = db.prepare(
      'SELECT id FROM ai_runs WHERE session_id = ? ORDER BY started_at DESC, rowid DESC LIMIT -1 OFFSET ?',
    ).all(sessionId, LIMITS.maxRuns)
    if (staleRuns.length > 0) {
      const deleteRunEvents = db.prepare('DELETE FROM ai_run_events WHERE run_id = ?')
      const deleteRun = db.prepare('DELETE FROM ai_runs WHERE id = ?')
      for (const row of staleRuns) {
        const runId = String(row.id)
        if (pendingRuns.has(runId)) continue
        deleteRunEvents.run(runId)
        deleteRun.run(runId)
      }
    }
  }

  /**
   * 单事务写入：事件 + 可能的审批行 + 运行状态。
   * @param {{ sessionId: string, runId: string, events: Array<{ type: string, payload?: unknown, at?: number, turnIndex?: number }>, finish?: { status: string, errorCode?: string, errorMessage?: string, usage?: unknown } }} input
   */
  function writeRunEvent(info, input) {
    const db = info.db
    const now = Date.now()
    let appended = 0
    for (const raw of input.events) {
      const type = typeof raw?.type === 'string' ? raw.type.trim() : ''
      if (!type) continue
      const seqRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM ai_run_events WHERE run_id = ?').get(input.runId)
      const seq = Number(seqRow?.seq ?? 0) + 1
      const at = Number.isFinite(raw.at) ? Number(raw.at) : now
      const turnIndex = Number.isFinite(raw.turnIndex) ? Number(raw.turnIndex) : null
      let payload = raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload)
        ? { ...raw.payload }
        : { value: raw.payload }
      if (type === 'proposal_created') {
        const summary = clipValue({
          opCount: Number(payload.opCount) || 0,
          opKinds: Array.isArray(payload.opKinds) ? payload.opKinds : [],
          readyCount: Number(payload.readyCount) || 0,
          blockedCount: Number(payload.blockedCount) || 0,
          message: typeof payload.message === 'string' ? payload.message : undefined,
        })
        const approvalId = newId('apr')
        db.prepare(`INSERT INTO ai_approvals(id, session_id, run_id, kind, status, request_id, summary_json, created_at)
          VALUES (?, ?, ?, 'patch', 'pending', ?, ?, ?)`)
          .run(approvalId, input.sessionId, input.runId, shortText(String(payload.requestId ?? ''), 120) || null, JSON.stringify(summary), at)
        payload = { ...payload, approvalId }
      } else if (type === 'approval_resolved') {
        const decision = String(payload.decision ?? '')
        const status = decision === 'approved' ? 'approved' : decision === 'failed' ? 'rejected' : 'discarded'
        const requestedId = shortText(String(payload.approvalId ?? ''), 80)
        const requestedRequestId = shortText(String(payload.requestId ?? ''), 120)
        let approvalId = requestedId
        if (approvalId) {
          // 只能解自己 run 名下的审批，防止越权改别的运行。
          const owned = db.prepare('SELECT id FROM ai_approvals WHERE id = ? AND run_id = ?').get(approvalId, input.runId)
          if (!owned) approvalId = ''
        }
        if (!approvalId && requestedRequestId) {
          const row = db.prepare("SELECT id FROM ai_approvals WHERE run_id = ? AND request_id = ? AND status = 'pending' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(input.runId, requestedRequestId)
          approvalId = typeof row?.id === 'string' ? row.id : ''
        }
        if (!approvalId) {
          const row = db.prepare("SELECT id FROM ai_approvals WHERE run_id = ? AND status = 'pending' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(input.runId)
          approvalId = typeof row?.id === 'string' ? row.id : ''
        }
        if (approvalId) {
          const selected = Array.isArray(payload.selectedOpIds) ? clipValue(payload.selectedOpIds) : []
          db.prepare('UPDATE ai_approvals SET status = ?, selected_op_ids_json = ?, resolved_at = ? WHERE id = ?')
            .run(status, JSON.stringify(selected), at, approvalId)
        }
        payload = { ...payload, approvalId: approvalId || undefined, status }
      }
      const id = newId('evt')
      db.prepare(`INSERT INTO ai_run_events(id, session_id, run_id, seq, type, at, turn_index, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, input.sessionId, input.runId, seq, type, at, turnIndex, safeJson(payload))
      appended += 1
    }
    if (input.finish) {
      const finish = input.finish
      const usageJson = finish.usage === undefined ? null : safeJson(finish.usage)
      db.prepare(`UPDATE ai_runs
        SET status = ?, finished_at = ?, error_code = ?, error_message = ?, usage_json = ?
        WHERE id = ? AND status = 'running'`)
        .run(
          finish.status,
          now,
          shortText(String(finish.errorCode ?? ''), 80) || null,
          shortText(String(finish.errorMessage ?? ''), 500) || null,
          usageJson,
          input.runId,
        )
    }
    pruneSessionHistory(info, input.sessionId)
    return appended
  }

  /**
   * 记录一次主会话 run 开始：写 ai_runs 行 + run_started 事件。
   * @param {{ sessionId: string, taskId: string, agentId?: string, modelId?: string, userText?: string }} input
   */
  function recordRunStart(input) {
    try {
      const sessionId = shortText(String(input?.sessionId ?? ''), 100)
      const taskId = shortText(String(input?.taskId ?? ''), 100)
      if (!sessionId || !taskId) return { ok: false }
      const info = conn()
      if (!info) return { ok: false }
      const db = info.db
      const now = Date.now()
      info.transaction(() => {
        db.prepare(`INSERT OR IGNORE INTO ai_runs(id, session_id, agent_id, model_id, user_text, status, started_at)
          VALUES (?, ?, ?, ?, ?, 'running', ?)`)
          .run(
            taskId,
            sessionId,
            shortText(String(input.agentId ?? ''), 80) || null,
            shortText(String(input.modelId ?? ''), 120) || null,
            shortText(String(input.userText ?? ''), LIMITS.userTextMax) || null,
            now,
          )
        writeRunEvent(info, {
          sessionId,
          runId: taskId,
          events: [{
            type: 'run_started',
            payload: {
              agentId: shortText(String(input.agentId ?? ''), 80) || undefined,
              modelId: shortText(String(input.modelId ?? ''), 120) || undefined,
            },
            at: now,
            turnIndex: 0,
          }],
        })
      })
      return { ok: true }
    } catch {
      return { ok: false }
    }
  }

  /**
   * 追加事件（宿主内部与 renderer 上报共用）。run 行缺失时用调用方给的 sessionId 补建占位行。
   * @param {{ taskId: string, sessionId?: string, events: Array<{ type: string, payload?: unknown, at?: number, turnIndex?: number }> }} input
   */
  function appendEvents(input) {
    try {
      const taskId = shortText(String(input?.taskId ?? ''), 100)
      if (!taskId) return { ok: false, appended: 0 }
      const rawEvents = Array.isArray(input.events) ? input.events.slice(0, LIMITS.maxEventsPerAppend) : []
      if (rawEvents.length === 0) return { ok: true, appended: 0 }
      const info = conn()
      if (!info) return { ok: false, appended: 0 }
      const db = info.db
      const row = db.prepare('SELECT id, session_id, status FROM ai_runs WHERE id = ?').get(taskId)
      let sessionId = typeof row?.session_id === 'string' ? row.session_id : shortText(String(input.sessionId ?? ''), 100)
      if (!sessionId) return { ok: false, appended: 0 }
      if (!row) {
        const now = Date.now()
        db.prepare(`INSERT OR IGNORE INTO ai_runs(id, session_id, status, started_at) VALUES (?, ?, 'running', ?)`)
          .run(taskId, sessionId, now)
      }
      let appended = 0
      info.transaction(() => {
        appended = writeRunEvent(info, { sessionId, runId: taskId, events: rawEvents })
      })
      return { ok: true, appended }
    } catch {
      return { ok: false, appended: 0 }
    }
  }

  /** renderer 上报入口：只接受白名单事件类型，防越权写入任意事件。 */
  function appendClientEvents(input) {
    const rawEvents = Array.isArray(input?.events) ? input.events : []
    const events = rawEvents
      .filter((event) => event && typeof event.type === 'string' && CLIENT_EVENT_TYPES.has(event.type))
      .map((event) => ({
        type: event.type,
        payload: event.payload,
        at: event.at,
        turnIndex: event.turnIndex,
      }))
    return appendEvents({ taskId: input?.taskId, sessionId: input?.sessionId, events })
  }

  /**
   * 记录 run 终态：追加 run_settled / run_aborted / run_failed 事件并更新 ai_runs。
   * @param {{ taskId: string, sessionId?: string, status: 'settled' | 'aborted' | 'failed', payload?: unknown, errorCode?: string, errorMessage?: string, failureClass?: string, usage?: unknown }} input
   */
  function recordRunFinish(input) {
    try {
      const taskId = shortText(String(input?.taskId ?? ''), 100)
      if (!taskId) return { ok: false }
      const info = conn()
      if (!info) return { ok: false }
      const db = info.db
      const row = db.prepare('SELECT id, session_id, status FROM ai_runs WHERE id = ?').get(taskId)
      const sessionId = typeof row?.session_id === 'string' ? row.session_id : shortText(String(input.sessionId ?? ''), 100)
      if (!sessionId) return { ok: false }
      if (!row) {
        db.prepare(`INSERT OR IGNORE INTO ai_runs(id, session_id, status, started_at) VALUES (?, ?, 'running', ?)`)
          .run(taskId, sessionId, Date.now())
      }
      const status = input.status === 'aborted' ? 'aborted' : input.status === 'failed' ? 'failed' : 'settled'
      const type = status === 'aborted' ? 'run_aborted' : status === 'failed' ? 'run_failed' : 'run_settled'
      // Phase 4（§5.8）：失败 / 中止落七分类之一（settled 不记）；只写事件载荷，不改表结构。
      const failureClass = status === 'settled'
        ? null
        : (normalizeFailureClass(input.failureClass) ?? classifyFailure(input.errorCode || (status === 'aborted' ? 'cancelled' : '')))
      info.transaction(() => {
        writeRunEvent(info, {
          sessionId,
          runId: taskId,
          events: [{
            type,
            payload: {
              ...(input.payload && typeof input.payload === 'object' ? input.payload : {}),
              ...(input.errorCode ? { code: input.errorCode } : {}),
              ...(input.errorMessage ? { message: input.errorMessage } : {}),
              ...(failureClass ? { failureClass } : {}),
            },
            at: Date.now(),
          }],
          finish: {
            status,
            errorCode: input.errorCode,
            errorMessage: input.errorMessage,
            usage: input.usage,
          },
        })
      })
      return { ok: true }
    } catch {
      return { ok: false }
    }
  }

  /**
   * 应用启动时清理上次进程遗留的运行态：
   *  - 把 running 行置为 failed（interrupted），避免崩溃后时间线永远停在「执行中」；
   *  - 仍未决的审批：只有 requestId 在 ai_patch_proposals 里仍有 pending 提案（已持久化、
   *    重启后可恢复人工审批提交）的才保留；没有持久化提案的遗留审批（旧数据 / 提案落库
   *    失败的降级）置为 discarded 并补一条 approval_resolved 事件，避免永远挂在
   *    sessionView.pendingApprovals 上、时间线也停在「等待确认」；
   *  - 没有对应 pending 审批的孤儿提案（审批已解或从未建成）一并置 discarded，
   *    杜绝「可提交载荷」与「审批状态」分叉。
   */
  function markInterruptedRuns() {
    try {
      const info = conn()
      if (!info) return { ok: false, count: 0, expiredApprovals: 0 }
      const db = info.db
      const rows = db.prepare("SELECT id, session_id FROM ai_runs WHERE status = 'running'").all()
      const pendingApprovals = db.prepare(
        "SELECT id, session_id, run_id, request_id FROM ai_approvals WHERE status = 'pending' ORDER BY created_at ASC, rowid ASC",
      ).all()
      const pendingProposals = db.prepare(
        "SELECT request_id, session_id FROM ai_patch_proposals WHERE status = 'pending'",
      ).all()
      const proposalKeys = new Set()
      for (const proposal of pendingProposals) {
        if (proposal.request_id && proposal.session_id) proposalKeys.add(`${String(proposal.session_id)}\u0000${String(proposal.request_id)}`)
      }
      const approvalKeys = new Set()
      for (const approval of pendingApprovals) {
        if (approval.request_id && approval.session_id) approvalKeys.add(`${String(approval.session_id)}\u0000${String(approval.request_id)}`)
      }
      const liveKeys = new Set([...proposalKeys].filter((key) => approvalKeys.has(key)))
      const expiredApprovals = pendingApprovals.filter((approval) => {
        const key = approval.request_id && approval.session_id ? `${String(approval.session_id)}\u0000${String(approval.request_id)}` : ''
        return !key || !liveKeys.has(key)
      })
      const orphanProposals = pendingProposals.filter((proposal) => {
        const key = proposal.request_id && proposal.session_id ? `${String(proposal.session_id)}\u0000${String(proposal.request_id)}` : ''
        return !key || !liveKeys.has(key)
      })
      if (rows.length === 0 && expiredApprovals.length === 0 && orphanProposals.length === 0) {
        return { ok: true, count: 0, expiredApprovals: 0, expiredProposals: 0, keptApprovals: pendingApprovals.length }
      }
      const now = Date.now()
      info.transaction(() => {
        for (const approval of expiredApprovals) {
          writeRunEvent(info, {
            sessionId: String(approval.session_id),
            runId: String(approval.run_id),
            events: [{
              type: 'approval_resolved',
              payload: {
                decision: 'discarded',
                approvalId: String(approval.id),
                ...(approval.request_id ? { requestId: String(approval.request_id) } : {}),
                selectedOpIds: [],
                reason: 'interrupted',
              },
              at: now,
            }],
          })
        }
        for (const proposal of orphanProposals) {
          db.prepare("UPDATE ai_patch_proposals SET status = 'discarded', resolved_at = ? WHERE request_id = ? AND status = 'pending'")
            .run(now, String(proposal.request_id ?? ''))
        }
        for (const row of rows) {
          writeRunEvent(info, {
            sessionId: String(row.session_id),
            runId: String(row.id),
            events: [{
              type: 'run_failed',
              payload: { code: 'interrupted', message: '应用重启，上次运行已中断', failureClass: classifyFailure('interrupted') },
              at: now,
            }],
            finish: { status: 'failed', errorCode: 'interrupted', errorMessage: '应用重启，上次运行已中断' },
          })
        }
      })
      return {
        ok: true,
        count: rows.length,
        expiredApprovals: expiredApprovals.length,
        expiredProposals: orphanProposals.length,
        keptApprovals: pendingApprovals.length - expiredApprovals.length,
      }
    } catch {
      return { ok: false, count: 0, expiredApprovals: 0 }
    }
  }

  function mapRun(row) {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      status: /** @type {'running' | 'settled' | 'aborted' | 'failed'} */ (String(row.status)),
      ...(row.agent_id ? { agentId: String(row.agent_id) } : {}),
      ...(row.model_id ? { modelId: String(row.model_id) } : {}),
      startedAt: Number(row.started_at) || 0,
      ...(row.finished_at != null ? { finishedAt: Number(row.finished_at) || 0 } : {}),
      ...(row.error_code ? { errorCode: String(row.error_code) } : {}),
      ...(row.error_message ? { errorMessage: String(row.error_message) } : {}),
    }
  }

  function mapApproval(row) {
    const selected = parseJson(row.selected_op_ids_json, [])
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      runId: String(row.run_id),
      kind: /** @type {'patch' | 'question'} */ (row.kind === 'question' ? 'question' : 'patch'),
      status: String(row.status),
      ...(row.request_id ? { requestId: String(row.request_id) } : {}),
      createdAt: Number(row.created_at) || 0,
      ...(row.resolved_at != null ? { resolvedAt: Number(row.resolved_at) || 0 } : {}),
      ...(Array.isArray(selected) && selected.length > 0 ? { selectedOpIds: selected.map(String) } : {}),
      summary: parseJson(row.summary_json, null),
    }
  }

  function mapEvent(row) {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      runId: String(row.run_id),
      seq: Number(row.seq) || 0,
      type: String(row.type),
      at: Number(row.at) || 0,
      ...(row.turn_index != null ? { turnIndex: Number(row.turn_index) || 0 } : {}),
      payload: parseJson(row.payload_json, {}),
    }
  }

  /** 查询一个会话的全部运行事件（按写入顺序，上限 6000 条）。 */
  function listEvents(sessionId) {
    try {
      const valid = shortText(String(sessionId ?? ''), 100)
      if (!valid) return []
      const info = conn()
      if (!info) return []
      const rows = info.db.prepare(
        'SELECT id, session_id, run_id, seq, type, at, turn_index, payload_json FROM ai_run_events WHERE session_id = ? ORDER BY rowid DESC LIMIT ?',
      ).all(valid, LIMITS.maxSessionEvents)
      // 取最新 N 条再翻回时间正序：超过上限时丢掉的是最旧事件，而不是最新事件。
      return rows.reverse().map(mapEvent)
    } catch {
      return []
    }
  }

  function listRuns(sessionId) {
    try {
      const valid = shortText(String(sessionId ?? ''), 100)
      if (!valid) return []
      const info = conn()
      if (!info) return []
      return info.db.prepare(
        'SELECT id, session_id, agent_id, model_id, status, started_at, finished_at, error_code, error_message FROM ai_runs WHERE session_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?',
      ).all(valid, LIMITS.maxRuns).reverse().map(mapRun)
    } catch {
      return []
    }
  }

  function listApprovals(sessionId) {
    try {
      const valid = shortText(String(sessionId ?? ''), 100)
      if (!valid) return []
      const info = conn()
      if (!info) return []
      return info.db.prepare(
        'SELECT id, session_id, run_id, kind, status, request_id, summary_json, selected_op_ids_json, created_at, resolved_at FROM ai_approvals WHERE session_id = ? ORDER BY created_at ASC, rowid ASC',
      ).all(valid).map(mapApproval)
    } catch {
      return []
    }
  }

  /**
   * Phase 2：读取用户显式记住的工具授权（跨会话生效）。
   * 返回按授予时间倒序；库不可用时返回空数组（策略按无授权处理）。
   */
  function listPolicyGrants() {
    try {
      const info = conn()
      if (!info) return []
      return info.db.prepare(
        'SELECT key, capability_id, granted_at, source_session_id, source_run_id FROM ai_policy_grants ORDER BY granted_at DESC, key ASC',
      ).all().map((row) => ({
        key: String(row.key),
        capabilityId: String(row.capability_id),
        grantedAt: Number(row.granted_at) || 0,
        ...(row.source_session_id ? { sourceSessionId: String(row.source_session_id) } : {}),
        ...(row.source_run_id ? { sourceRunId: String(row.source_run_id) } : {}),
      }))
    } catch {
      return []
    }
  }

  /**
   * 写入一批工具授权键（幂等 upsert，重复授予只刷新时间与来源）。
   * 只接受 `tool:<capabilityId>` 形状；能力合法性由调用方（主进程写闸门 / 策略引擎）校验。
   * @param {readonly unknown[]} keys
   * @param {{ sessionId?: string, runId?: string }} [meta]
   */
  function grantPolicyKeys(keys, meta) {
    /** @type {string[]} */
    const list = []
    for (const raw of Array.isArray(keys) ? keys : []) {
      const key = shortText(String(raw ?? ''), 120)
      if (!key || list.includes(key)) continue
      list.push(key)
    }
    if (list.length === 0) return { ok: false, granted: [] }
    try {
      const info = conn()
      if (!info) return { ok: false, granted: [] }
      const now = Date.now()
      const source = meta && typeof meta === 'object' ? meta : {}
      const sessionId = shortText(String(source.sessionId ?? ''), 100) || null
      const runId = shortText(String(source.runId ?? ''), 100) || null
      /** @type {string[]} */
      const granted = []
      info.transaction(() => {
        const upsert = info.db.prepare(`INSERT INTO ai_policy_grants(key, capability_id, granted_at, source_session_id, source_run_id)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET capability_id = excluded.capability_id, granted_at = excluded.granted_at,
            source_session_id = excluded.source_session_id, source_run_id = excluded.source_run_id`)
        for (const key of list) {
          const capabilityId = key.startsWith('tool:') ? key.slice(5) : ''
          if (!capabilityId) continue
          upsert.run(key, capabilityId, now, sessionId, runId)
          granted.push(key)
        }
      })
      return { ok: granted.length > 0, granted }
    } catch {
      return { ok: false, granted: [] }
    }
  }

  /**
   * 撤销一条工具授权。
   * @param {unknown} key
   */
  function revokePolicyGrant(key) {
    try {
      const valid = shortText(String(key ?? ''), 120)
      if (!valid) return { ok: false, removed: false }
      const info = conn()
      if (!info) return { ok: false, removed: false }
      const result = info.db.prepare('DELETE FROM ai_policy_grants WHERE key = ?').run(valid)
      return { ok: true, removed: Number(result?.changes ?? 0) > 0 }
    } catch {
      return { ok: false, removed: false }
    }
  }

  /**
   * Phase 2（②）：把一份待审批提案（patch / plan + 策略快照）持久化到 SQLite，
   * 让它跨 run dispose 与进程重启保留，重启后仍可人工审批提交。
   * 载荷独立序列化（不走事件裁剪），超限 / 序列化失败返回 { ok:false }，调用方降级为仅内存待审。
   * @param {{ requestId: string, sessionId: string, runId: string, roomPath?: string, policyAction?: string, policyMode?: string, approvalKeys?: readonly string[], turnIndex?: number, patch: unknown, plan: unknown }} input
   */
  function savePatchProposal(input) {
    try {
      const requestId = shortText(String(input?.requestId ?? ''), 120)
      const sessionId = shortText(String(input?.sessionId ?? ''), 100)
      const runId = shortText(String(input?.runId ?? ''), 100)
      if (!requestId || !sessionId || !runId) return { ok: false }
      const patchJson = proposalJson(input?.patch)
      const planJson = proposalJson(input?.plan)
      if (!patchJson || !planJson) return { ok: false }
      if (patchJson.length + planJson.length > LIMITS.maxProposalChars) return { ok: false }
      const info = conn()
      if (!info) return { ok: false }
      const approvalKeys = Array.isArray(input?.approvalKeys)
        ? input.approvalKeys.map((key) => shortText(String(key ?? ''), 120)).filter(Boolean)
        : []
      const turnIndex = Number.isFinite(Number(input?.turnIndex)) ? Number(input.turnIndex) : null
      info.db.prepare(`INSERT INTO ai_patch_proposals(request_id, session_id, run_id, room_path, policy_action, policy_mode, approval_keys_json, turn_index, patch_json, plan_json, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
        ON CONFLICT(request_id) DO UPDATE SET session_id = excluded.session_id, run_id = excluded.run_id,
          room_path = excluded.room_path, policy_action = excluded.policy_action, policy_mode = excluded.policy_mode,
          approval_keys_json = excluded.approval_keys_json, turn_index = excluded.turn_index,
          patch_json = excluded.patch_json, plan_json = excluded.plan_json, status = 'pending',
          created_at = excluded.created_at, resolved_at = NULL`)
        .run(
          requestId,
          sessionId,
          runId,
          shortText(String(input?.roomPath ?? ''), 400) || null,
          shortText(String(input?.policyAction ?? ''), 40) || null,
          shortText(String(input?.policyMode ?? ''), 40) || null,
          JSON.stringify(approvalKeys),
          turnIndex,
          patchJson,
          planJson,
          Date.now(),
        )
      return { ok: true, requestId }
    } catch {
      return { ok: false }
    }
  }

  /**
   * 提案行 → 公开形状；载荷损坏（JSON 不可解析）时返回 null，当作不存在。
   * @param {any} row
   * @param {boolean} withPayload
   * @returns {Record<string, any> | null}
   */
  function mapPatchProposal(row, withPayload) {
    if (!row) return null
    const approvalKeys = parseJson(row.approval_keys_json, [])
    const base = {
      requestId: String(row.request_id),
      sessionId: String(row.session_id),
      runId: String(row.run_id),
      ...(row.room_path ? { roomPath: String(row.room_path) } : {}),
      ...(row.policy_action ? { policyAction: String(row.policy_action) } : {}),
      ...(row.policy_mode ? { policyMode: String(row.policy_mode) } : {}),
      ...(Array.isArray(approvalKeys) && approvalKeys.length > 0 ? { approvalKeys: approvalKeys.map(String) } : {}),
      ...(row.turn_index != null ? { turnIndex: Number(row.turn_index) || 0 } : {}),
      status: String(row.status),
      createdAt: Number(row.created_at) || 0,
      ...(row.resolved_at != null ? { resolvedAt: Number(row.resolved_at) || 0 } : {}),
    }
    if (!withPayload) return base
    const patch = parseJson(row.patch_json, null)
    const plan = parseJson(row.plan_json, null)
    if (!patch || typeof patch !== 'object' || !plan || typeof plan !== 'object') return null
    return { ...base, patch, plan }
  }

  /** 按 requestId 读取提案（含 patch / plan 载荷，供跨轮恢复提交）。 */
  function getPatchProposal(requestId) {
    try {
      const valid = shortText(String(requestId ?? ''), 120)
      if (!valid) return null
      const info = conn()
      if (!info) return null
      const row = info.db.prepare(`SELECT ${PROPOSAL_COLUMNS} FROM ai_patch_proposals WHERE request_id = ?`).get(valid)
      return mapPatchProposal(row, true)
    } catch {
      return null
    }
  }

  /** 取会话最新一条 pending 提案（供 sessionView 投影与重启后恢复）。 */
  function getPendingPatchProposal(sessionId) {
    try {
      const valid = shortText(String(sessionId ?? ''), 100)
      if (!valid) return null
      const info = conn()
      if (!info) return null
      const row = info.db.prepare(
        `SELECT ${PROPOSAL_COLUMNS} FROM ai_patch_proposals WHERE session_id = ? AND status = 'pending' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      ).get(valid)
      return mapPatchProposal(row, true)
    } catch {
      return null
    }
  }

  /** 列出一个会话的全部提案（按创建顺序，含终态；供审计与门禁）。 */
  function listPatchProposals(sessionId) {
    try {
      const valid = shortText(String(sessionId ?? ''), 100)
      if (!valid) return []
      const info = conn()
      if (!info) return []
      return info.db.prepare(
        `SELECT ${PROPOSAL_COLUMNS} FROM ai_patch_proposals WHERE session_id = ? ORDER BY created_at ASC, rowid ASC`,
      ).all(valid).map((row) => mapPatchProposal(row, true)).filter(Boolean)
    } catch {
      return []
    }
  }

  /**
   * 把 pending 提案置为终态（approved / discarded / failed），幂等：非 pending 行不覆盖。
   * @param {unknown} requestId
   * @param {unknown} status
   */
  function resolvePatchProposal(requestId, status) {
    try {
      const valid = shortText(String(requestId ?? ''), 120)
      if (!valid) return { ok: false, resolved: false }
      const terminal = status === 'approved' ? 'approved' : status === 'failed' ? 'failed' : 'discarded'
      const info = conn()
      if (!info) return { ok: false, resolved: false }
      const result = info.db.prepare("UPDATE ai_patch_proposals SET status = ?, resolved_at = ? WHERE request_id = ? AND status = 'pending'")
        .run(terminal, Date.now(), valid)
      return { ok: true, resolved: Number(result?.changes ?? 0) > 0, status: terminal }
    } catch {
      return { ok: false, resolved: false }
    }
  }

  /** 把某个 run 的事件投影成 renderer 可渲染的时间线条目（thinking / text / tool / note）。 */
  function buildRunTimeline(runId, events) {
    /** @type {any[]} */
    const entries = []
    for (const event of events) {
      const payload = event.payload && typeof event.payload === 'object' ? event.payload : {}
      const round = normalizeRound(event.turnIndex ?? payload.round, 0)
      if (event.type === 'thinking') {
        const text = String(payload.text ?? '')
        if (!text) continue
        const last = entries[entries.length - 1]
        if (last && last.kind === 'thinking' && last.round === round) {
          // 宿主按长度阈值分片落库；同一轮相邻思考分片还原成一个思考块。
          entries[entries.length - 1] = { ...last, text: last.text + text }
        } else {
          entries.push({ id: event.id, kind: 'thinking', round, text, at: event.at, done: true })
        }
      } else if (event.type === 'text') {
        const text = String(payload.text ?? '')
        if (!text) continue
        const last = entries[entries.length - 1]
        if (last && last.kind === 'text' && last.round === round) {
          entries[entries.length - 1] = { ...last, text: last.text + text }
        } else {
          entries.push({ id: event.id, kind: 'text', round, text, at: event.at })
        }
      } else if (event.type === 'tool_call') {
        entries.push({
          id: event.id,
          kind: 'tool',
          round,
          callId: String(payload.callId ?? ''),
          toolId: String(payload.toolId ?? ''),
          args: String(payload.args ?? ''),
          status: 'running',
          outcome: 'pending',
          result: '',
          ops: [],
          at: event.at,
          durationMs: 0,
        })
      } else if (event.type === 'tool_result') {
        const callId = String(payload.callId ?? '')
        const index = entries.findIndex((entry) => entry.kind === 'tool' && entry.callId === callId && entry.status === 'running')
        if (index >= 0) {
          const current = entries[index]
          const outcome = typeof payload.outcome === 'string' ? payload.outcome : 'result'
          entries[index] = {
            ...current,
            status: outcome === 'error' ? 'error' : 'done',
            outcome,
            result: String(payload.result ?? ''),
            ops: Array.isArray(payload.ops) ? payload.ops : [],
            durationMs: Number(payload.durationMs) || 0,
          }
        }
      } else if (event.type === 'proposal_created') {
        const opCount = Number(payload.opCount) || 0
        const auto = Boolean(
          payload.policy && typeof payload.policy === 'object' && payload.policy.action === 'auto',
        )
        entries.push({
          id: event.id, kind: 'note', round, tone: 'approval', at: event.at,
          text: opCount > 0
            ? `变更建议：${opCount} 项操作，${auto ? '按策略自动应用' : '等待确认'}`
            : (auto ? '变更建议：按策略自动应用' : '变更建议：等待确认'),
        })
      } else if (event.type === 'approval_resolved') {
        const label = payload.status === 'approved'
          ? (payload.auto === true ? '已自动应用' : '已应用')
          : payload.status === 'rejected' ? '应用失败'
            : '已放弃'
        entries.push({ id: event.id, kind: 'note', round, tone: 'approval', at: event.at, text: `变更建议：${label}` })
      } else if (event.type === 'plan_update') {
        const steps = Array.isArray(payload.steps) ? payload.steps.length : Number(payload.stepCount) || 0
        entries.push({ id: event.id, kind: 'note', round, tone: 'plan', at: event.at, text: `任务计划：${steps} 步` })
      } else if (event.type === 'delegation') {
        const name = String(payload.agentName ?? payload.agentId ?? payload.title ?? '子智能体')
        entries.push({ id: event.id, kind: 'note', round, tone: 'delegation', at: event.at, text: `子智能体委托：${name}` })
      } else if (event.type === 'notice') {
        const text = String(payload.text ?? '').trim()
        if (text) entries.push({ id: event.id, kind: 'note', round, tone: 'notice', at: event.at, text })
      }
    }
    return entries
  }

  /**
   * 把 run 按顺序对应到 JSONL 投影出的消息上：
   *  - 每个 run 从匹配其 userText 的下一条用户消息开始，直到下一条用户消息之前；
   *  - 时间线挂在区间内最后一条助手消息上；失败 / 未产出助手消息的 run 用合成归档 id；
   *  - 仍在运行中的 run 用 `assistant-live-<runId>`（renderer 会补一条流式占位气泡）。
   */
  function mapTimelines(messages, runs, timelinesByRun, liveRunIds) {
    /** @type {Record<string, any[]>} */
    const timelines = {}
    let cursor = 0
    for (const run of runs) {
      const entries = timelinesByRun.get(run.id) || []
      const isLive = liveRunIds.has(run.id)
      let start = cursor
      let userIndex = -1
      const targetText = shortText(String(run.userText ?? ''), LIMITS.userTextMax).replace(/\s+/g, ' ').trim()
      for (let i = cursor; i < messages.length; i += 1) {
        if (messages[i]?.role !== 'user') continue
        if (!targetText || String(messages[i].content ?? '').replace(/\s+/g, ' ').trim() === targetText) {
          userIndex = i
          break
        }
      }
      if (userIndex < 0) {
        for (let i = cursor; i < messages.length; i += 1) {
          if (messages[i]?.role === 'user') { userIndex = i; break }
        }
      }
      if (userIndex >= 0) start = userIndex + 1
      let lastAssistantId = ''
      let nextCursor = messages.length
      for (let i = start; i < messages.length; i += 1) {
        const message = messages[i]
        if (message?.role === 'user') { nextCursor = i; break }
        if (message?.role === 'assistant') lastAssistantId = String(message.id ?? '')
      }
      cursor = nextCursor
      if (entries.length === 0) continue
      if (isLive) {
        timelines[`assistant-live-${run.id}`] = entries
        continue
      }
      if (lastAssistantId) {
        timelines[lastAssistantId] = entries
      } else {
        timelines[`assistant-archived-${run.id}`] = entries
      }
    }
    return timelines
  }

  /**
   * 派生 SessionViewModel（Phase 0 形态）：消息由调用方从 piSessionStore 取出，
   * 时间线 / 审批 / 运行状态从事件表重建。
   * @param {string} sessionId
   * @param {Array<Record<string, any>>} messages
   * @param {{ liveRunIds?: Set<string> }} [options]
   */
  function sessionView(sessionId, messages, options = {}) {
    const valid = shortText(String(sessionId ?? ''), 100)
    const liveRunIds = options.liveRunIds instanceof Set ? options.liveRunIds : new Set()
    const blank = {
      sessionId: valid,
      runs: [],
      timelines: {},
      approvals: [],
      pendingApprovals: [],
      pendingProposal: null,
      contextManifest: null,
      recovery: null,
      references: [],
      activeRun: null,
    }
    if (!valid) return blank
    const info = conn()
    if (!info) return blank
    const db = info.db
    /** @type {Array<any>} */
    let runs
    /** @type {Array<any>} */
    let events
    /** @type {Array<any>} */
    let approvals
    try {
      // 先取最新 N 条再翻回时间正序：超限时保留最新 run / 事件，旧数据由写侧裁剪。
      const runRows = db.prepare(
        'SELECT id, session_id, agent_id, model_id, user_text, status, started_at, finished_at, error_code, error_message FROM ai_runs WHERE session_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?',
      ).all(valid, LIMITS.maxRuns).reverse()
      runs = runRows.map((row) => ({ ...mapRun(row), userText: String(row.user_text ?? '') }))
      const eventRows = db.prepare(
        'SELECT id, session_id, run_id, seq, type, at, turn_index, payload_json FROM ai_run_events WHERE session_id = ? ORDER BY rowid DESC LIMIT ?',
      ).all(valid, LIMITS.maxSessionEvents).reverse()
      events = eventRows.map(mapEvent)
      approvals = listApprovals(valid)
    } catch {
      return blank
    }
    const eventsByRun = new Map()
    for (const event of events) {
      if (!eventsByRun.has(event.runId)) eventsByRun.set(event.runId, [])
      eventsByRun.get(event.runId).push(event)
    }
    const timelinesByRun = new Map()
    for (const run of runs) timelinesByRun.set(run.id, buildRunTimeline(run.id, eventsByRun.get(run.id) || []))
    const list = Array.isArray(messages) ? messages : []
    const timelines = mapTimelines(list, runs, timelinesByRun, liveRunIds)
    const liveRun = runs.find((run) => liveRunIds.has(run.id))
    let activeRun = null
    if (liveRun) {
      const runEvents = eventsByRun.get(liveRun.id) || []
      let round = 0
      for (const event of runEvents) round = Math.max(round, normalizeRound(event.turnIndex, 0))
      activeRun = {
        runId: liveRun.id,
        startedAt: liveRun.startedAt,
        round,
        timelineKey: `assistant-live-${liveRun.id}`,
      }
    }
    const references = collectReferences(events)
    const contextManifest = collectContextManifest(events)
    // Phase 4（§5.8）：失败分类取终态事件 payload；旧数据（无该字段）按 errorCode 回退推导。
    const terminalEventByRun = new Map()
    for (const event of events) {
      if (event.type === 'run_failed' || event.type === 'run_aborted' || event.type === 'run_settled') {
        terminalEventByRun.set(event.runId, event)
      }
    }
    const failureClassOfRun = (run) => {
      if (run.status !== 'failed' && run.status !== 'aborted') return null
      const payload = terminalEventByRun.get(run.id)?.payload
      const fromEvent = payload && typeof payload === 'object' ? normalizeFailureClass(payload.failureClass) : null
      if (fromEvent) return fromEvent
      return classifyFailure(run.errorCode || (run.status === 'aborted' ? 'cancelled' : ''))
    }
    const publicRuns = runs.map((run) => {
      const failureClass = failureClassOfRun(run)
      return {
        id: run.id,
        sessionId: run.sessionId,
        status: run.status,
        ...(run.agentId ? { agentId: run.agentId } : {}),
        ...(run.modelId ? { modelId: run.modelId } : {}),
        startedAt: run.startedAt,
        ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
        ...(run.errorCode ? { errorCode: run.errorCode } : {}),
        ...(run.errorMessage ? { errorMessage: run.errorMessage } : {}),
        ...(failureClass ? { failureClass } : {}),
      }
    })
    const pendingApprovals = approvals.filter((item) => item.status === 'pending')
    const pendingRequestIds = new Set(pendingApprovals.map((item) => item.requestId).filter((id) => typeof id === 'string' && id))
    let pendingProposal = null
    if (pendingRequestIds.size > 0) {
      const proposal = getPendingPatchProposal(valid)
      if (proposal && pendingRequestIds.has(proposal.requestId)) {
        pendingProposal = {
          requestId: proposal.requestId,
          sessionId: proposal.sessionId,
          runId: proposal.runId,
          ...(Array.isArray(proposal.approvalKeys) && proposal.approvalKeys.length > 0 ? { approvalKeys: proposal.approvalKeys } : {}),
          patch: proposal.patch,
          plan: proposal.plan,
          createdAt: proposal.createdAt,
        }
      }
    }
    // Phase 4（§5.8）：最小 checkpoint 恢复投影 —— 仅当会话最后一轮以失败 / 中止收尾时给出，
    // 汇总已完成的步骤数、未决审批 / 待确认提案与是否可继续（按失败分类的重试策略判定）。
    const lastRun = runs.length > 0 ? runs[runs.length - 1] : null
    let recovery = null
    if (lastRun && (lastRun.status === 'failed' || lastRun.status === 'aborted')) {
      const failureClass = failureClassOfRun(lastRun) || classifyFailure('')
      const runEntries = timelinesByRun.get(lastRun.id) || []
      const completedSteps = runEntries.filter((entry) => entry.kind !== 'tool' || entry.status !== 'running').length
      const runPendingApprovals = pendingApprovals.filter((item) => item.runId === lastRun.id).length
      const pendingProposalRequestId = pendingProposal && pendingProposal.runId === lastRun.id ? pendingProposal.requestId : undefined
      const retryPolicy = retryPolicyOf(failureClass)
      recovery = {
        runId: lastRun.id,
        status: lastRun.status,
        failureClass,
        completedSteps,
        pendingApprovals: runPendingApprovals,
        ...(pendingProposalRequestId ? { pendingProposalRequestId } : {}),
        resumable: retryPolicy !== 'non_retryable' || runPendingApprovals > 0 || Boolean(pendingProposalRequestId),
        message: lastRun.errorCode === 'interrupted'
          ? '应用重启，上次运行已中断'
          : pendingProposalRequestId
            ? '上次运行未完成，仍有待确认的变更建议'
            : `上次运行失败：${failureClassLabel(failureClass)}`,
      }
    }
    return {
      sessionId: valid,
      runs: publicRuns,
      timelines,
      approvals,
      pendingApprovals,
      pendingProposal,
      contextManifest,
      recovery,
      references,
      activeRun,
    }
  }

  /** Phase 3：取最近一次上下文装配清单（每轮一条 context_manifest，多次以最新一轮为准）。 */
  function collectContextManifest(events) {
    /** @type {Record<string, any> | null} */
    let latest = null
    for (const event of events) {
      if (event.type !== 'context_manifest') continue
      const manifest = event.payload && typeof event.payload === 'object' ? event.payload.manifest : null
      if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) latest = manifest
    }
    return latest
  }

  /** 引用映射取最近一次 references 事件（多次检索以最新一轮为准）。 */
  function collectReferences(events) {
    /** @type {Map<number, any>} */
    const merged = new Map()
    for (const event of events) {
      if (event.type !== 'references') continue
      const list = event.payload && Array.isArray(event.payload.references) ? event.payload.references : []
      for (const ref of list) {
        if (ref && typeof ref === 'object' && Number.isFinite(Number(ref.ref))) merged.set(Number(ref.ref), ref)
      }
    }
    return [...merged.values()].sort((a, b) => Number(a.ref) - Number(b.ref)).slice(-20)
  }

  /** 删除会话时一并清理它的事件 / 运行 / 审批（不留孤儿行）。 */
  function deleteSession(sessionId) {
    try {
      const valid = shortText(String(sessionId ?? ''), 100)
      if (!valid) return { ok: false }
      const info = conn()
      if (!info) return { ok: false }
      const db = info.db
      info.transaction(() => {
        db.prepare('DELETE FROM ai_patch_proposals WHERE session_id = ?').run(valid)
        db.prepare('DELETE FROM ai_run_events WHERE session_id = ?').run(valid)
        db.prepare('DELETE FROM ai_approvals WHERE session_id = ?').run(valid)
        db.prepare('DELETE FROM ai_runs WHERE session_id = ?').run(valid)
      })
      return { ok: true }
    } catch {
      return { ok: false }
    }
  }

  return {
    recordRunStart,
    appendEvents,
    appendClientEvents,
    recordRunFinish,
    markInterruptedRuns,
    listEvents,
    listRuns,
    listApprovals,
    listPolicyGrants,
    grantPolicyKeys,
    revokePolicyGrant,
    savePatchProposal,
    getPatchProposal,
    getPendingPatchProposal,
    listPatchProposals,
    resolvePatchProposal,
    sessionView,
    deleteSession,
  }
}

export default createAiRunStore
