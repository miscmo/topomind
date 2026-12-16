/**
 * pi 引擎的请求体扩展字段构造（阶段 2B 从 ai-request-builder.js 迁移）。
 *
 * 自研 SSE 网关删除后，pi-ai 负责拼装 OpenAI-compatible 请求体；本项目仍需
 * 保留两件旧能力，否则深度思考会在多 provider 上静默失效：
 *  1. 采样参数 / 推理协议的能力位协商（volcengine.thinking / qwen.enable_thinking /
 *     ollama.think / gemini.thinking_config / openai.reasoning_effort / top_k）；
 *  2. 「开推理后剔除冲突采样参数」「未知协议不猜测、不发送」。
 *
 * pi-ai 的 `Model.samplingParams` 会把任意字段合并进请求体且**覆盖**命名字段，
 * 正好是正规的注入通道（见 pi-ai types.d.ts: "Arbitrary sampling parameters
 * merged into the request body as-is ... keys here override them"）。这里只产纯数据，
 * 零 IO、零 pi import，可以 node --test / 门禁脚本直接真跑。
 *
 * 约束（沿用 docs/design/native-ai-agent-design.md §15.6 / §15.7）：
 *  - 绝不做「用户填任意 JSON 直接塞进 body」，只认白名单字段与内置协议表；
 *  - 自动模式识别不到协议时不发送任何推理字段，降级为普通调用；
 *  - meta 只描述发了什么协议、忽略了什么，不含 prompt / 密钥。
 */

const PROTOCOL = Object.freeze({
  VOLCENGINE: 'volcengine.thinking',
  OPENAI: 'openai.reasoning_effort',
  QWEN: 'qwen.enable_thinking',
  OLLAMA: 'ollama.think',
  OPENROUTER: 'openrouter.reasoning',
  GEMINI: 'gemini.thinking_config',
});

/** 输出预算硬上限：与 ai-key-store 的 normalizeConnection 同口径。 */
export const MAX_OUTPUT_TOKENS = 32768;

/**
 * 开深度思考时 max_tokens 的放大倍数。
 *
 * 根因（实测）：reasoning token 与正文**共享**同一个 max_tokens。默认 2048 的预算
 * 被思考过程吃光后，模型一个正文字符都吐不出来，只留 stopReason:'length'。
 * 因此只要本轮真的会发推理字段，就必须给思考留出独立余量，否则「上下文窗口明明
 * 还很空」也会被截断。倍数取 2：思考与正文各占一半预算，仍受 MAX_OUTPUT_TOKENS 约束。
 */
export const REASONING_OUTPUT_MULTIPLIER = 2;

/** pi-ai 的 clampMaxTokensToContext 固定保留量：contextWindow - estimatedInput - 4096。 */
export const OUTPUT_RESERVE_TOKENS = 4096;

/** 低于这个输出预算就属于「输入把窗口挤没了」，继续硬发只会拿到 1 个 token。 */
export const MIN_OUTPUT_TOKENS = 512;

function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/**
 * 按真实窗口自适应夹取输出预算，并判定是否已被输入「饿死」。
 *
 * 语义与 pi-ai 的 clampMaxTokensToContext 同口径（窗口 − 输入 − 4096，下限 1），
 * 但**不覆盖** pi 自己的夹取结果 —— pi 用的是它那一刻的输入估算，我们这里只做
 * 诊断：把「预算被夹到多少」「是否已经饿死」如实告诉 UI，用户才知道该压缩上下文
 * 还是该调大最大输出。窗口未知时一律原样返回，绝不凭空收紧预算。
 *
 * @param {{ requested?: number, contextWindow?: number, estimatedInput?: number }} input
 * @returns {{ budget: number, capped: boolean, starved: boolean, headroom: number | null }}
 */
export function resolveOutputBudget({ requested, contextWindow, estimatedInput } = {}) {
  const want = Math.round(clampNumber(requested, 1, MAX_OUTPUT_TOKENS, 2048));
  const window = Number(contextWindow);
  if (!Number.isFinite(window) || window <= 0) {
    return { budget: want, capped: false, starved: false, headroom: null };
  }
  const used = Number(estimatedInput);
  const headroom = Math.round(window - (Number.isFinite(used) ? Math.max(0, used) : 0) - OUTPUT_RESERVE_TOKENS);
  const budget = Math.max(1, Math.min(want, headroom));
  return { budget, capped: budget < want, starved: headroom < MIN_OUTPUT_TOKENS, headroom };
}

function pick(override, fallback) {
  return override === undefined || override === null || override === '' ? fallback : override;
}

/** 静态能力表：不做网络探测、不拉模型列表（§15.7）。 */
export function detectReasoningProtocol(config) {
  const base = String(config?.baseURL ?? '').toLowerCase();
  const model = String(config?.model ?? '').toLowerCase();
  if (base.includes('volces') || base.includes('volcengine') || model.includes('doubao')) return PROTOCOL.VOLCENGINE;
  if (base.includes('generativelanguage') || base.includes('googleapis')) return PROTOCOL.GEMINI;
  if (base.includes('openrouter.ai')) return PROTOCOL.OPENROUTER;
  if (base.includes('11434') || base.includes('ollama')) return PROTOCOL.OLLAMA;
  if (base.includes('dashscope') || base.includes('siliconflow') || model.includes('qwen')) return PROTOCOL.QWEN;
  // 仅凭 baseURL 判 OpenAI 会误伤普通 chat 模型；只认推理模型名前缀。
  if (/^(o1|o3|o4|gpt-5)/.test(model)) return PROTOCOL.OPENAI;
  return null;
}

function resolveProtocol(config, reasoning) {
  const requested = reasoning?.protocol;
  return !requested || requested === 'auto'
    ? detectReasoningProtocol(config)
    : String(requested);
}

function reasoningFields(protocol, enabled, effort) {
  if (!protocol) return {};
  switch (protocol) {
    case PROTOCOL.VOLCENGINE:
      return { thinking: { type: enabled ? 'enabled' : 'disabled' } };
    case PROTOCOL.OPENAI:
      return enabled ? { reasoning_effort: effort || 'medium' } : {};
    case PROTOCOL.QWEN:
      return { enable_thinking: enabled };
    case PROTOCOL.OLLAMA:
      return { think: enabled };
    case PROTOCOL.OPENROUTER:
      return { reasoning: { enabled } };
    case PROTOCOL.GEMINI:
      return { extra_body: { google: { thinking_config: { include_thoughts: enabled } } } };
    default:
      // 用户手选了表里没有的协议：不猜测、不发送，避免污染请求体。
      return {};
  }
}

/**
 * @param {object} config 全局公开配置（keyStore.resolveModel().config，不含明文密钥）
 * @param {object|null} agent 渲染层已合并会话覆盖后的 { model, reasoning }
 * @returns {{ fields: object, meta: object }}
 */
export function buildRequestBody(config, agent) {
  const agentModel = agent && typeof agent.model === 'object' && agent.model ? agent.model : {};
  const reasoning = agent && typeof agent.reasoning === 'object' && agent.reasoning
    ? agent.reasoning
    : (agentModel.reasoning ?? {});
  const mode = ['off', 'on', 'auto'].includes(reasoning.mode) ? reasoning.mode : 'auto';
  const protocol = resolveProtocol(config, reasoning);
  const warnings = [];

  const fields = {
    model: typeof agentModel.model === 'string' && agentModel.model.trim()
      ? agentModel.model.trim().slice(0, 120)
      : String(config.model),
    temperature: clampNumber(pick(agentModel.temperature, config.temperature), 0, 2, 0.7),
  };
  if (agentModel.topP !== undefined) fields.top_p = clampNumber(agentModel.topP, 0, 1, 1);
  if (agentModel.presencePenalty !== undefined) {
    fields.presence_penalty = clampNumber(agentModel.presencePenalty, -2, 2, 0);
  }

  let reasoningSent = false;
  if (mode === 'off') {
    // 对「默认开思考」的服务显式发 disabled，其它服务什么都不发。
    const disabled = reasoningFields(protocol, false, reasoning.effort);
    if (Object.keys(disabled).length > 0) Object.assign(fields, disabled);
  } else {
    const extras = reasoningFields(protocol, true, reasoning.effort);
    if (Object.keys(extras).length > 0) {
      Object.assign(fields, extras);
      reasoningSent = true;
    } else if (mode === 'auto' && !protocol) {
      warnings.push('未识别推理协议，已按普通模式发送');
    } else if (mode === 'on') {
      warnings.push('未识别推理协议，已忽略深度思考设置');
    }
  }

  // max_tokens 必须在「是否真的发推理字段」之后决定：reasoning token 与正文共享
  // 这一个预算，不放大就会出现「思考把预算吃光、正文 0 token、stopReason:length」。
  const baseMaxTokens = Math.round(
    clampNumber(pick(agentModel.maxTokens, config.maxTokens), 1, MAX_OUTPUT_TOKENS, 2048),
  );
  fields.max_tokens = reasoningSent
    ? Math.min(MAX_OUTPUT_TOKENS, Math.round(baseMaxTokens * REASONING_OUTPUT_MULTIPLIER))
    : baseMaxTokens;

  // 开推理后的采样冲突：reasoning_effort 体系不允许携带采样参数。
  if (reasoningSent && protocol === PROTOCOL.OPENAI) {
    delete fields.temperature;
    delete fields.top_p;
    delete fields.top_k;
    delete fields.presence_penalty;
    warnings.push('该协议下已剔除 temperature / top_p 等采样参数');
  }

  // top_k 能力位：仅 Ollama / 自建 vLLM 兼容端点接受，其余一律不发。
  if (agentModel.topK !== undefined) {
    const allowTopK = protocol === PROTOCOL.OLLAMA
      || String(config.baseURL ?? '').toLowerCase().includes('vllm');
    if (allowTopK) fields.top_k = Math.round(clampNumber(agentModel.topK, 1, 1000, 40));
    else warnings.push('top_k 非当前供应商支持字段，已忽略');
  }

  return {
    fields,
    meta: {
      mode,
      protocol: protocol ?? null,
      reasoningSent,
      /** 用户 / Agent 配置的原始预算（未做深度思考放大）。 */
      baseMaxTokens,
      /** 本轮真正下发的输出预算。 */
      outputBudget: fields.max_tokens,
      /** 预算是否因深度思考被放大。 */
      reasoningBudgetBoost: reasoningSent,
      warnings,
    },
  };
}

/**
 * 把旧链路的 fields 投影成 pi-ai 的 Model 覆盖项。
 *
 * - `model.id` 由 provider 注册决定，忽略 fields.model（Agent 的模型切换走 modelId）；
 * - maxTokens 交给 Model 命名字段（pi-ai 用 `options.maxTokens ?? model.maxTokens`
 *   落成 max_tokens / max_completion_tokens，由 compat 决定字段名）；
 * - temperature **既**写进 Model 命名字段（供其它 API 使用）**也**写进
 *   samplingParams：pi-coding-agent 的 createLoopConfig 不下发 Model.temperature，
 *   只有 samplingParams 在 buildParams 末尾合并进请求体（2B 实测）；
 * - 其余字段（推理协议、top_p / top_k / extra_body …）同样进 samplingParams，
 *   pi-ai 合并时同名 key 优先，语义与旧请求体一致；
 * - compat 只补 pi 需要知道的能力位，thinkingFormat 保持 pi 自动检测，
 *   避免未经真实端点验证就强行改写推理协议（方案 §12 #3）。
 */
export function buildPiModelOverrides(config, agent) {
  const { fields, meta } = buildRequestBody(config, agent)
  const samplingParams = {}
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'model' || key === 'max_tokens') continue
    // pi-coding-agent 的 Agent.createLoopConfig() 只下发 model / reasoning /
    // toolChoice 之类的 loop 参数，**不会**把 Model.temperature 传进 provider
    // options；pi-ai 的 buildParams 只在 options.temperature !== undefined 时写
    // params.temperature。因此 Model.temperature 单独设会被静默忽略（2B 实测）。
    // samplingParams 在 buildParams 末尾用 Object.assign 覆盖命名字段，是唯一
    // 可靠的注入通道：普通模式带 temperature，openai.reasoning_effort 模式下
    // buildRequestBody 已删掉该字段，自然不会写出冲突的采样参数。
    samplingParams[key] = value
  }
  const compat = {}
  if (meta.protocol === PROTOCOL.OPENAI) compat.supportsReasoningEffort = true
  return {
    temperature: fields.temperature,
    maxTokens: fields.max_tokens,
    samplingParams,
    compat,
    meta,
  }
}

export default buildPiModelOverrides;
