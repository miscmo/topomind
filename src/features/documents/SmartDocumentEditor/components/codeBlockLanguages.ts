/**
 * 代码块语言注册表（轻量纯数据，无 shiki 依赖）。
 *
 * 编辑器 `CustomCodeBlock` 与节点正文静态序列化 `smartDocumentStaticSchema` 共用同一份：
 * 未注册的语言 BlockNote 会静默跳过高亮、语言选择器也认不出；两边同源可保证
 * 静态只读渲染出的 <select> 选项与编辑器逐项一致，同时不让静态序列化链路拉入 shiki。
 */
export const supportedLanguages: Record<string, { name: string; aliases: string[] }> = {
  text: { name: 'Plain Text', aliases: ['text', 'txt', 'plaintext'] },
  javascript: { name: 'JavaScript', aliases: ['js'] },
  typescript: { name: 'TypeScript', aliases: ['ts'] },
  tsx: { name: 'TSX', aliases: [] },
  jsx: { name: 'JSX', aliases: [] },
  json: { name: 'JSON', aliases: [] },
  html: { name: 'HTML', aliases: [] },
  css: { name: 'CSS', aliases: [] },
  markdown: { name: 'Markdown', aliases: ['md'] },
  python: { name: 'Python', aliases: ['py'] },
  java: { name: 'Java', aliases: [] },
  c: { name: 'C', aliases: [] },
  cpp: { name: 'C++', aliases: ['c++'] },
  rust: { name: 'Rust', aliases: ['rs'] },
  go: { name: 'Go', aliases: [] },
  shellscript: { name: 'Shell', aliases: ['shell', 'bash', 'sh'] },
  sql: { name: 'SQL', aliases: [] },
  yaml: { name: 'YAML', aliases: ['yml'] },
  // 历史文档里实际出现过的语言（全库扫描得出）。未注册时 getLanguageId 返回
  // undefined，BlockNote 会静默跳过语法高亮、语言选择器也认不出该值。shiki 都有
  // 对应 grammar，统一补上；全部是动态 import，只有遇到该语言才加载，不影响首屏。
  csharp: { name: 'C#', aliases: [] },
  http: { name: 'HTTP', aliases: [] },
  lua: { name: 'Lua', aliases: [] },
  matlab: { name: 'MATLAB', aliases: [] },
  mermaid: { name: 'Mermaid', aliases: [] },
  objectivec: { name: 'Objective-C', aliases: [] },
  perl: { name: 'Perl', aliases: [] },
  ruby: { name: 'Ruby', aliases: [] },
  scss: { name: 'SCSS', aliases: [] },
}
