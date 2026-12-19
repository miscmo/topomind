import type { DefaultReactSuggestionItem } from '@blocknote/react'

/**
 * 斜杠菜单分组归一化：默认项（中文词典）、多列扩展、mermaid 与自定义项来自不同数据源，
 * group 名混杂中英文（「基本块 / 基础 / 基础区块 / Other / Media」会同时出现），且直接
 * 拼接时同名分组交替出现——菜单按「相邻项 group 变化」插入分组标题并以 group 为 key，
 * 重复出现会报 React duplicate key、同一分组显示多次。
 * 这里把所有项归到一套固定的中文分组，按固定顺序稳定排列（组内保持原顺序），
 * 既解决 key 冲突，也让菜单结构清爽一致。filterSuggestionItems 只过滤不改序，过滤后依然成立。
 */
export const SLASH_MENU_GROUP_ORDER = ['标题', '列表', '基础', '媒体', '布局', '高级'] as const
export type SlashMenuGroup = (typeof SLASH_MENU_GROUP_ORDER)[number]

const SLASH_MENU_GROUP_BY_KEY: Record<string, SlashMenuGroup> = {
  heading: '标题', heading_2: '标题', heading_3: '标题',
  heading_4: '标题', heading_5: '标题', heading_6: '标题',
  toggle_heading: '标题', toggle_heading_2: '标题', toggle_heading_3: '标题',
  bullet_list: '列表', numbered_list: '列表', check_list: '列表', toggle_list: '列表',
  paragraph: '基础', quote: '基础', divider: '基础', code_block: '基础', table: '基础',
  image: '媒体', video: '媒体', audio: '媒体', file: '媒体', emoji: '媒体',
}

export function normalizeSlashMenuItems(items: DefaultReactSuggestionItem[]): DefaultReactSuggestionItem[] {
  const rankOf = (group: string | undefined) => {
    const index = SLASH_MENU_GROUP_ORDER.indexOf(group as SlashMenuGroup)
    return index === -1 ? SLASH_MENU_GROUP_ORDER.length : index
  }
  return items
    .map((item) => {
      const key = (item as { key?: string }).key
      const group = (key && SLASH_MENU_GROUP_BY_KEY[key]) || item.group
      return { ...item, group }
    })
    .sort((a, b) => rankOf(a.group) - rankOf(b.group))
}
