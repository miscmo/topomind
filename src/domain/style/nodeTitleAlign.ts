/**
 * 节点标题文字水平对齐（2026-12-10）。
 *
 * 模板级外观项 `headerTextAlign` 的唯一解析真源，零 import，可被 Node 侧专项
 * 验收脚本直接 bundle 真跑：
 *  - 只对横向标题栏（titleLayout='horizontal'）生效；
 *  - 竖向标题栏恒回落 'center'，保持本次改动前的逐像素表现；
 *  - 缺省 / 脏值一律回落 'center'（= 历史默认值），老档零跳变。
 */
export const NODE_TITLE_ALIGN_VALUES = ['left', 'center', 'right'] as const

export type NodeTitleAlign = (typeof NODE_TITLE_ALIGN_VALUES)[number]

export const DEFAULT_NODE_TITLE_ALIGN: NodeTitleAlign = 'center'

/** _config.json / 老档 nodeStyle 读回边界：非法值一律回落历史默认（居中）。 */
export function normalizeNodeTitleAlign(raw: unknown): NodeTitleAlign {
  return raw === 'left' || raw === 'center' || raw === 'right' ? raw : DEFAULT_NODE_TITLE_ALIGN
}

/**
 * 渲染层唯一入口：竖向恒居中，横向按模板配置。
 * titleLayout 缺省按横向处理（与 useKnowledgeCardModel 的历史口径一致）。
 */
export function resolveNodeTitleAlign(
  rawAlign: unknown,
  titleLayout: 'horizontal' | 'vertical' | undefined,
): NodeTitleAlign {
  if (titleLayout === 'vertical') return DEFAULT_NODE_TITLE_ALIGN
  return normalizeNodeTitleAlign(rawAlign)
}
