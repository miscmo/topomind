/**
 * AI 智能体配置存储（主进程，S1-4）。
 *
 * 设计约束（docs/design/native-ai-agent-design.md §15.8 / §15.10）：
 *  - 独立文件 <workDir>/.topomind/ai/agents.json，**不塞进 config.json**：
 *    ai-key-store.js 的 normalizeAiConfig 会丢弃未知字段，且 version 不符会整体回退，
 *    把 Agent 定义混进去会被一次配置保存悄悄冲掉；
 *  - 与 ai-key-store.js 同构：temp + rename 原子写、损坏自愈、按工作目录隔离；
 *  - normalize 只保留白名单字段、钳制范围；未知 version **写入时抛错且不回写**
 *    （读盘时则按默认配置自愈，不阻断主流程）——对齐 normalizeCardSpecContent 语义；
 *  - 明文密钥、磁盘路径、任意 URL 都不属于本文件的数据结构（决策 9）。
 *
 * 主进程是 CJS 边界，无法 import features 下的 TS 目录，因此 ALLOWED_TOOL_IDS
 * 是 toolCatalog.ts 的主进程侧镜像；scripts/verify-ai-agent-contracts.mts 会
 * 双向校验两者一致，任一漂移即门禁失败。
 */
import nodeFs from 'fs';
import nodePath from 'path';

const AGENT_CONFIG_VERSION = 1;
const AGENT_DEFINITION_SCHEMA = 'topomind.agent-definition';
const AGENT_CONFIG_SCHEMA = 'topomind.agent-config';
const FILE_NAME = 'agents.json';

const LIMITS = Object.freeze({
  systemPromptMax: 8000,
  nameMax: 60,
  descriptionMax: 200,
  maxAgents: 50,
  maxTags: 8,
  tagMax: 24,
  maxToolIds: 32,
});

const PROMPT_VAR_IDS = new Set([
  'nodeTitle', 'roomPath', 'selectedNodes', 'activeTab',
  'documentTitle', 'documentSummary', 'linkedDocuments', 'date', 'tools',
]);
const REASONING_MODES = new Set(['off', 'on', 'auto']);
const REASONING_PROTOCOLS = new Set([
  'auto', 'volcengine.thinking', 'openai.reasoning_effort',
  'qwen.enable_thinking', 'ollama.think', 'openrouter.reasoning',
  'gemini.thinking_config',
]);
const REASONING_EFFORTS = new Set(['low', 'medium', 'high']);
const KINDS = new Set(['orchestrator', 'sub']);
const ORIGINS = new Set(['template', 'user']);

/** 与 toolCatalog.ts 的可分配集合一一对应（门禁校验）。 */
const ALLOWED_TOOL_IDS = new Set([
  'workspace.getContext', 'document.read', 'document.search', 'graph.read',
  'graph.relations', 'kb.list', 'document.draft', 'document.polish',
  'document.outline', 'node.template', 'node.create', 'node.rename', 'node.link',
  'canvas.layout', 'cardspec.generate', 'sketch.generate', 'card.html',
  'kb.ask', 'agent.delegate', 'plan.update', 'skill.read',
]);
/** 破坏性工具：即使被写进 toolIds 也直接过滤，永不注册。 */
const NEVER_TOOL_IDS = new Set(['node.delete', 'node.move_room', 'document.clear']);

/**
 * 内置工具集版本。每给默认工具集新增一批工具就 +1，并登记该版本应补齐的 id。
 *
 * 【为什么必须有】`defaultConfig()` 只在 agents.json **不存在**时生效，已落盘的老
 * 工作区配置永远不会迁移到新工具集 —— 用户升级了软件，工作区里的 Agent 却还是
 * 老快照，模型于是「没有」新工具（实测：11 月落盘的配置里没有 card.html，
 * AI 直接回答「我调用不了写 HTML 节点的工具」，而它说的是实话）。
 *
 * 【迁移只补新增】只补「该 Agent 尚未见过的版本」里新增的工具，绝不重开用户
 * 手动关掉的旧工具 —— 否则用户刻意关掉的能力会被每次启动重新打开。
 */
const TOOL_SET_VERSION = 2;
const TOOL_SET_ADDITIONS = Object.freeze({
  1: ['sketch.generate', 'card.html', 'plan.update'],
  2: ['skill.read'],
});

/**
 * 已改名的工具 id：老配置里的旧 id 映射到新 id，而不是被 ALLOWED_TOOL_IDS
 * 静默丢弃（用户既拿不到新工具，也不知道自己配的东西失效了）。
 */
const TOOL_ID_ALIASES = Object.freeze({
  'node.style': 'node.template',
});

/**
 * 补齐 card.html / plan.update 时一并补的提示词规范。
 *
 * 工具能用但没有沙箱约束，模型会写出越界 HTML（网络请求 / localStorage / alert），
 * 然后被 htmlCardGuard 拒绝 —— 用户看到的是「生成失败」而不是「工具没有」。
 * 只在 systemPrompt 里没有对应关键字时**插入**，绝不覆盖用户自定义内容。
 */
const HTML_CARD_PROMPT_SECTION = [
  '编写 HTML 卡片（card.html）时：卡片跑在隔离的沙箱 iframe 里，只能通过 window.tm 与宿主通信；',
  '同时适配明暗主题（优先用 var(--tm-*) 变量）；不得使用网络请求、localStorage / cookie、parent / top、alert / confirm / prompt；',
  '必须同时产出 summary 纯文本摘要（宿主拿不到卡片 DOM，搜索 / 导出 / 降级占位全靠它）。',
].join('\n');
const PLAN_PROMPT_SECTION =
  '任务需要两步以上（多文档处理、先检索再改、多处修改）时，先用 plan.update 提交完整步骤清单，每完成一步就更新状态；一步能答完的问题不要提交清单。';

const DEFAULT_ORCHESTRATOR_ID = 'orchestrator.default';

/** P2 + S3 + P3 + §5.6：默认开放 8 个读 + 10 个写 + 2 个调度元工具；写工具一律只产预览。 */
const DEFAULT_TOOL_IDS = [
  'workspace.getContext', 'document.read', 'document.search', 'graph.read',
  'graph.relations', 'kb.list', 'kb.ask', 'skill.read', 'document.draft', 'document.polish',
  'document.outline', 'node.template', 'node.create', 'node.rename', 'node.link',
  'canvas.layout', 'cardspec.generate', 'sketch.generate', 'card.html', 'agent.delegate',
  'plan.update',
];

function defaultConfig() {
  return {
    schema: AGENT_CONFIG_SCHEMA,
    version: AGENT_CONFIG_VERSION,
    agents: [{
      schema: AGENT_DEFINITION_SCHEMA,
      version: AGENT_CONFIG_VERSION,
      id: DEFAULT_ORCHESTRATOR_ID,
      name: '通用助手',
      description: '默认对话 Agent，可调用工具检索工作区并生成变更建议',
      kind: 'orchestrator',
      systemPrompt: [
        '你是 TopoMind 内置的 AI 助手。TopoMind 是一款本地优先的拓扑知识管理工具。',
        '需要了解当前工作区、文档或图谱时，优先调用已开放的工具，不要凭空猜测。',
        '写类工具只会生成变更建议，必须由用户在预览中确认后才会写入；不要声称已经修改任何数据。',
        '编写 HTML 卡片（card.html）时：卡片跑在隔离的沙箱 iframe 里，只能通过 window.tm 与宿主通信；',
        '同时适配明暗主题（优先用 var(--tm-*) 变量）；不得使用网络请求、localStorage / cookie、parent / top、alert / confirm / prompt；',
        '必须同时产出 summary 纯文本摘要（宿主拿不到卡片 DOM，搜索 / 导出 / 降级占位全靠它）。',
        '任务需要两步以上（多文档处理、先检索再改、多处修改）时，先用 plan.update 提交完整步骤清单，每完成一步就更新状态；一步能答完的问题不要提交清单。',
        '本次会话可用工具：{{tools}}。',
        '回答使用简体中文，简洁准确，不确定的地方明确说明。',
      ].join('\n'),
      promptVars: ['tools'],
      model: { reasoning: { mode: 'auto', protocol: 'auto' } },
      toolIds: [...DEFAULT_TOOL_IDS],
      toolIdsVersion: TOOL_SET_VERSION,
      enabled: true,
      origin: 'template',
      templateId: 'builtin.general',
      tags: ['内置'],
    }],
    orchestratorId: DEFAULT_ORCHESTRATOR_ID,
    allowedSubAgentIds: [],
  };
}

function configPath(workDir) {
  return nodePath.join(workDir, '.topomind', 'ai', FILE_NAME);
}

function readJsonSafe(filePath) {
  try {
    if (!nodeFs.existsSync(filePath)) return null;
    const parsed = JSON.parse(nodeFs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, value) {
  nodeFs.mkdirSync(nodePath.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  nodeFs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  nodeFs.renameSync(tempPath, filePath);
}

function shortString(value, max, fallback) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : fallback;
}

function boundedNumber(value, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return undefined;
  return Math.min(max, Math.max(min, num));
}

function boolOr(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function agentError(code, message) {
  /** @type {Error & { code?: string }} */
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeReasoning(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const result = {
    mode: REASONING_MODES.has(input.mode) ? input.mode : 'auto',
    protocol: REASONING_PROTOCOLS.has(input.protocol) ? input.protocol : 'auto',
  };
  if (REASONING_EFFORTS.has(input.effort)) result.effort = input.effort;
  return result;
}

/** AgentModelConfig：不含 baseURL / apiKeyRef，任何未知字段都被丢弃。 */
function normalizeModel(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const result = { reasoning: normalizeReasoning(input.reasoning) };
  if (typeof input.model === 'string' && input.model.trim()) result.model = input.model.trim().slice(0, 120);
  const fields = [
    ['temperature', 0, 2], ['topP', 0, 1], ['topK', 1, 1000],
    ['maxTokens', 1, 32768], ['presencePenalty', -2, 2],
  ];
  for (const [key, min, max] of fields) {
    const value = boundedNumber(input[key], min, max);
    if (value !== undefined) result[key] = key === 'maxTokens' || key === 'topK' ? Math.round(value) : value;
  }
  return result;
}

/**
 * 工具 id 归一化：旧 id 先映射到新 id，再按白名单过滤并去重。
 *
 * report 传入时把「改名的」与「被丢弃的」如实记下来 —— 旧实现静默丢弃，
 * 用户既拿不到新工具，也不知道自己配的东西已经失效。
 */
function normalizeToolIds(raw, report) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const id of raw) {
    if (typeof id !== 'string') continue;
    const mapped = TOOL_ID_ALIASES[id] ?? id;
    if (mapped !== id) report?.renamed.push({ from: id, to: mapped });
    if (!ALLOWED_TOOL_IDS.has(mapped) || NEVER_TOOL_IDS.has(mapped)) {
      report?.dropped.push(id);
      continue;
    }
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out.slice(0, LIMITS.maxToolIds);
}

function normalizeAgent(raw, fallbackId, report) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const systemPrompt = typeof input.systemPrompt === 'string'
    ? input.systemPrompt.slice(0, LIMITS.systemPromptMax)
    : '';
  const promptVars = Array.isArray(input.promptVars)
    ? [...new Set(input.promptVars.filter((id) => PROMPT_VAR_IDS.has(id)))].slice(0, PROMPT_VAR_IDS.size)
    : [];
  const toolIds = normalizeToolIds(input.toolIds, report);
  const tags = Array.isArray(input.tags)
    ? [...new Set(input.tags.filter((tag) => typeof tag === 'string' && tag.trim())
      .map((tag) => tag.trim().slice(0, LIMITS.tagMax)))].slice(0, LIMITS.maxTags)
    : [];
  // 工具集版本：读盘时如实保留（迁移据此判断该不该补），保存时由调用方决定。
  const rawVersion = Number(input.toolIdsVersion);
  const toolIdsVersion = Number.isFinite(rawVersion)
    ? Math.min(TOOL_SET_VERSION, Math.max(0, Math.floor(rawVersion)))
    : 0;
  const result = {
    schema: AGENT_DEFINITION_SCHEMA,
    version: AGENT_CONFIG_VERSION,
    id: shortString(input.id, 80, fallbackId),
    name: shortString(input.name, LIMITS.nameMax, '未命名 Agent'),
    description: typeof input.description === 'string' ? input.description.trim().slice(0, LIMITS.descriptionMax) : '',
    kind: KINDS.has(input.kind) ? input.kind : 'sub',
    systemPrompt,
    promptVars,
    model: normalizeModel(input.model),
    toolIds,
    toolIdsVersion,
    enabled: boolOr(input.enabled, true),
    origin: ORIGINS.has(input.origin) ? input.origin : 'user',
    tags,
  };
  if (typeof input.templateId === 'string' && input.templateId.trim()) {
    result.templateId = input.templateId.trim().slice(0, 80);
  }
  // P5：只存模型配置 id，绝不存服务地址 / 密钥；未知 id 由渲染层解析时回退默认。
  if (typeof input.modelId === 'string' && input.modelId.trim()) {
    result.modelId = input.modelId.trim().slice(0, 80);
  }
  return result;
}

/**
 * 写入归一化。校验失败抛带 code 的 Error，调用方转成 IPC 错误响应，
 * **绝不半写、绝不回写默认值**。
 */
export function normalizeAgentConfig(raw, report) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (input.version !== AGENT_CONFIG_VERSION) {
    throw agentError('agent_version_invalid', 'Agent 配置版本不兼容');
  }
  if (!Array.isArray(input.agents)) {
    throw agentError('agent_invalid_shape', 'agents 必须是数组');
  }
  if (input.agents.length > LIMITS.maxAgents) {
    throw agentError('agent_invalid_shape', `Agent 数量超过上限 ${LIMITS.maxAgents}`);
  }
  const agents = input.agents.map((agent, index) => normalizeAgent(agent, `agent.${index + 1}`, report));
  const ids = agents.map((agent) => agent.id);
  if (new Set(ids).size !== ids.length) {
    throw agentError('agent_duplicate_id', 'Agent id 重复');
  }
  const orchestrators = agents.filter((agent) => agent.kind === 'orchestrator');
  if (orchestrators.length !== 1) {
    throw agentError('agent_orchestrator_invalid', '必须有且仅有一个总调度 Agent');
  }
  const orchestratorId = typeof input.orchestratorId === 'string' && ids.includes(input.orchestratorId)
    ? input.orchestratorId
    : orchestrators[0].id;
  if (orchestrators[0].id !== orchestratorId) {
    throw agentError('agent_orchestrator_invalid', 'orchestratorId 必须指向唯一的 orchestrator');
  }
  const allowedSubAgentIds = Array.isArray(input.allowedSubAgentIds)
    ? [...new Set(input.allowedSubAgentIds.filter((id) => ids.includes(id)
      && id !== orchestratorId))].slice(0, LIMITS.maxAgents)
    : [];
  return {
    schema: AGENT_CONFIG_SCHEMA,
    version: AGENT_CONFIG_VERSION,
    agents,
    orchestratorId,
    allowedSubAgentIds,
  };
}

/**
 * @typedef {{ from: string, to: string }} MigrationRename
 * @typedef {{ added: string[], renamed: MigrationRename[], dropped: string[], promptPatched: string[] }} MigrationReport
 */

/**
 * 迁移报告去重：added / dropped / promptPatched 去元素重复，renamed 按 from->to 去重。
 * @param {MigrationReport} report
 * @returns {MigrationReport}
 */
export function dedupeMigrationReport(report) {
  const seenRenamed = new Set();
  return {
    added: [...new Set(report.added)],
    renamed: report.renamed.filter((item) => {
      const key = `${item.from}->${item.to}`;
      if (seenRenamed.has(key)) return false;
      seenRenamed.add(key);
      return true;
    }),
    dropped: [...new Set(report.dropped)],
    promptPatched: [...new Set(report.promptPatched)],
  };
}

/**
 * 把已落盘的 Agent 配置迁移到当前内置工具集。
 *
 * 只补「该 Agent 尚未见过的版本」里新增的工具，**绝不重开用户手动关掉的旧工具**；
 * 工具补齐后若 systemPrompt 缺对应规范则插入（不覆盖用户自定义内容）。
 * 迁移是幂等的：补完把 toolIdsVersion 推到当前版本并写盘，之后用户再手动关掉
 * 也不会被下次启动重新打开。
 *
 * @returns {{ config: object, report: MigrationReport, changed: boolean }}
 */
export function migrateAgentConfig(config) {
  /** @type {MigrationReport} */
  const report = { added: [], renamed: [], dropped: [], promptPatched: [] };
  let changed = false;
  const agents = config.agents.map((agent) => {
    const toolIds = [...agent.toolIds];
    const seen = Number(agent.toolIdsVersion) || 0;
    for (let version = seen + 1; version <= TOOL_SET_VERSION; version += 1) {
      for (const id of TOOL_SET_ADDITIONS[version] ?? []) {
        if (!ALLOWED_TOOL_IDS.has(id) || NEVER_TOOL_IDS.has(id) || toolIds.includes(id)) continue;
        toolIds.push(id);
        report.added.push(id);
        changed = true;
      }
    }
    if (seen < TOOL_SET_VERSION) changed = true;

    let systemPrompt = agent.systemPrompt;
    for (const [toolId, section] of [
      ['card.html', HTML_CARD_PROMPT_SECTION],
      ['plan.update', PLAN_PROMPT_SECTION],
    ]) {
      if (!toolIds.includes(toolId) || systemPrompt.includes(toolId)) continue;
      // 优先插在 {{tools}} 之前，保持「可用工具清单」仍是收尾；找不到就追加末尾。
      const next = systemPrompt.includes('{{tools}}')
        ? systemPrompt.replace('{{tools}}', `${section}\n{{tools}}`)
        : `${systemPrompt}\n${section}`;
      // 超长就不补：宁可不补规范，也不能把用户原有提示词挤掉。
      if (next.length > LIMITS.systemPromptMax) continue;
      systemPrompt = next;
      report.promptPatched.push(toolId);
      changed = true;
    }

    return { ...agent, toolIds: toolIds.slice(0, LIMITS.maxToolIds), systemPrompt, toolIdsVersion: TOOL_SET_VERSION };
  });

  return { config: { ...config, agents }, report: dedupeMigrationReport(report), changed };
}

/** @param {{ getWorkDir: () => string }} deps */
export function createAiAgentStore({ getWorkDir }) {
  function getConfig() {
    const data = readJsonSafe(configPath(getWorkDir()));
    if (!data || data.version !== AGENT_CONFIG_VERSION) return defaultConfig();
    // 归一化阶段的改名 / 丢弃也要收集，否则「失效 id 提示」永远是空的。
    const report = { added: [], renamed: [], dropped: [], promptPatched: [] };
    let config;
    try {
      config = normalizeAgentConfig(data, report);
    } catch {
      // 派生数据损坏时自愈：回退默认，不覆盖原文件，等用户主动保存再重建。
      return defaultConfig();
    }
    const migrated = migrateAgentConfig(config);
    // 报告跨 agent 聚合，去重后再给设置页，避免同一 id 重复显示。
    const migration = dedupeMigrationReport({
      added: migrated.report.added,
      renamed: report.renamed,
      dropped: report.dropped,
      promptPatched: migrated.report.promptPatched,
    });
    // 改名 / 丢弃同样要落盘：否则每次启动都会重新提示同一条失效 id。
    const dirty = migrated.changed || migration.renamed.length > 0 || migration.dropped.length > 0;
    if (dirty) {
      // 必须落盘：不写回的话，用户手动关掉的新工具会被每次启动重新打开。
      try {
        writeJsonAtomic(configPath(getWorkDir()), migrated.config);
      } catch {
        // 写不回不影响本次使用：迁移结果仍在内存里生效，下次启动再试。
      }
    }
    return { ...migrated.config, migration };
  }

  function saveConfig(payload) {
    const next = normalizeAgentConfig(payload);
    // 保存即视为「用户已确认当前工具集」，版本直接推到最新，避免下次启动再迁移。
    const stamped = {
      ...next,
      agents: next.agents.map((agent) => ({ ...agent, toolIdsVersion: TOOL_SET_VERSION })),
    };
    writeJsonAtomic(configPath(getWorkDir()), stamped);
    return stamped;
  }

  return { getConfig, saveConfig };
}

export default createAiAgentStore;
