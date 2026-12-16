/**
 * 延迟暴露（tool_search）开启时追加到 system prompt 的提示。
 *
 * 【为什么必须加】重工具被设为 `deferred` 后不再随每轮请求声明，模型**看不到**它们的名字。
 * 如果不告诉它「有这么几个工具、需要时先搜」，它会直接回答「我做不了画板」——
 * 声明省下来的 token 会以「能力丢失」的形式加倍还回去。
 *
 * 【边界】纯字符串拼接，无 import、无 IO；只在开关打开时追加，关闭时原样返回，
 * 保证关掉开关后退回「全部工具直接声明」的旧行为，一个字节都不变。
 */

export const TOOL_SEARCH_HINT = [
  '本轮有部分工具按需加载，暂未声明给你：生成画板用 sketch_generate，生成 HTML 卡片用 card_html，生成知识卡片用 cardspec_generate。',
  '需要用到它们时，先调用 tool_search（query 写你要做的事，例如「生成画板」）把工具加载进来，下一轮就可以正常调用了；不要在没加载之前声称自己做不到。',
].join('\n')

export function withToolSearchHint(prompt: string, enabled: boolean): string {
  if (!enabled) return prompt
  const base = typeof prompt === 'string' ? prompt : ''
  return base ? `${base}\n\n${TOOL_SEARCH_HINT}` : TOOL_SEARCH_HINT
}
