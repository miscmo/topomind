/**
 * P2：下发给模型的完整 function JSON Schema（唯一真源）。
 *
 * 与 config/toolCatalog.ts 的分工：目录只保存「可分配白名单 + 最小参数草案」，
 * 本文件才是运行时 tool calling 的 schema 来源，绝不把目录塞进请求体（§15.3）。
 *
 * 写工具的 schema 参数**直接对应 AgentPatch op 字段**：模型只产结构化数据，
 * 由 handler 映射成 op 后统一过 normalizeAgentPatch；不解析自由文本、不生成 HTML。
 * 纯数据模块，不 import React / window / IO，供门禁 esbuild 打包真跑。
 */

import { DOCUMENT_BLOCK_TYPES } from '../patch/agentPatchTypes'
import { CARDSPEC_LAYOUTS } from '../../documents/CardSpecDocument/cardSpecTypes'
import { SKETCH_ELEMENT_TYPES } from '../../documents/SketchDocument/sketchDocumentTypes'

type Schema = Record<string, unknown>

const S = (description: string, maxLength = 400): Schema => ({ type: 'string', description, maxLength })
const ID = (description: string): Schema => ({ type: 'string', description, maxLength: 128, pattern: '^[A-Za-z0-9._\\-/]+$' })
const NUMBER = (description: string): Schema => ({ type: 'number', description })
const IDS = (description: string): Schema => ({
  type: 'array', description, maxItems: 200, items: { type: 'string', maxLength: 128 },
})

const OBJ = (properties: Record<string, unknown>, required: string[] = []): Schema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const BLOCK_ITEM: Schema = OBJ({
  id: S('已有块 id（replace_blocks 时使用）', 128),
  type: { type: 'string', enum: [...DOCUMENT_BLOCK_TYPES], description: '块类型' },
  text: S('块文本，单段不超过 4000 字', 4000),
  level: { type: 'integer', minimum: 1, maximum: 3, description: '标题层级' },
  children: { type: 'array', description: '嵌套子块（最多 3 层）', maxItems: 50, items: { type: 'object' } },
}, ['type'])

const BLOCKS = (description: string): Schema => ({
  type: 'array', description, maxItems: 200, items: BLOCK_ITEM,
})

const POSITION: Schema = OBJ({
  x: NUMBER('画布 x 坐标'),
  y: NUMBER('画布 y 坐标'),
}, ['x', 'y'])

/**
 * CardSpec 的最小结构：具体组件由 normalizeCardSpecContent 二次校验。
 *
 * 阶段 2B：pi-agent-core 的 validateToolArguments() 会拿这份 JSON Schema 严格校验
 * 模型产出的 arguments。OBJ 是 additionalProperties:false，任何没在这里声明的字段
 * 都会让工具执行直接失败（旧自研链路不校验，所以 CARD_SPEC 漏掉 layout 一直没暴露）。
 * 因此这里必须与 CardSpecContent 的字段对齐：layout 是 normalizeCardSpecContent
 * 真正消费的枚举字段，schema / metadata 也会由模型带出来。
 */
const CARD_SPEC: Schema = OBJ({
  schema: S('文档 schema 标识', 128),
  version: NUMBER('CardSpec 版本'),
  title: S('卡片标题', 200),
  layout: { type: 'string', enum: [...CARDSPEC_LAYOUTS], description: '卡片布局：stack 或 grid' },
  components: {
    type: 'array',
    description: '组件列表（禁止 html 类型）',
    maxItems: 50,
    items: { type: 'object' },
  },
  theme: { type: 'object', description: '主题 token 引用' },
  metadata: { type: 'object', description: '生成元信息，由写链路覆写，不信任模型输入' },
}, ['components'])

/**
 * 画板元素。字段与 SketchElement 严格对齐 —— OBJ 是 additionalProperties:false，
 * 少声明一个字段，模型带了就会被 pi 的 validateToolArguments 直接拒掉。
 *
 * 颜色只接受 #rgb / #rrggbb / #rrggbbaa / transparent：normalize 里有同一条
 * COLOR_PATTERN，schema 层再挡一次是为了让模型早失败、少浪费一轮工具调用。
 */
const SKETCH_ELEMENT: Schema = OBJ({
  id: S('元素 id；同一画板内必须唯一，省略则由写链路按顺序补确定性 id', 128),
  type: { type: 'string', enum: [...SKETCH_ELEMENT_TYPES], description: '元素类型' },
  x: NUMBER('左上角 x（逻辑像素）'),
  y: NUMBER('左上角 y（逻辑像素）'),
  w: NUMBER('宽；line / arrow / path 可留 0'),
  h: NUMBER('高；line / arrow / path 可留 0'),
  stroke: S('描边颜色 #rrggbb 或 transparent', 32),
  strokeWidth: NUMBER('描边粗细 0~64'),
  fill: S('填充颜色 #rrggbb 或 transparent', 32),
  opacity: NUMBER('不透明度 0~1'),
  points: {
    type: 'array',
    description: 'line / arrow / path 必填：相对 (x, y) 的折线点，至少 2 个',
    maxItems: 4096,
    items: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'number' } },
  },
  text: S('text 必填：单行文本', 2000),
  fontSize: NUMBER('text 字号 8~200'),
}, ['type', 'x', 'y'])

/**
 * 画板块。schema 层把元素数上限定在 500（normalize 的硬上限是 2000）：
 * AI 写的是整篇 JSON，元素数直接等于 token 成本，放到 2000 只会让模型
 * 在超长输出里截断出半张画板，而半张画板会被 normalize 判为「元素被丢弃」直接拒绝。
 */
const SKETCH_BLOCK: Schema = OBJ({
  id: S('块 id；省略则由写链路补确定性 id', 128),
  type: { type: 'string', enum: ['sketch'], description: '固定为 sketch' },
  props: OBJ({
    width: NUMBER('逻辑画布宽（默认 960）'),
    height: NUMBER('逻辑画布高（默认 600）'),
    background: S('画布底色 #rrggbb', 32),
    gridSize: NUMBER('网格间距；0 表示不画网格'),
    elements: { type: 'array', description: '元素列表', maxItems: 500, items: SKETCH_ELEMENT },
  }, ['elements']),
}, ['type', 'props'])

const SKETCH_CONTENT: Schema = OBJ({
  schema: S('文档 schema 标识', 128),
  version: NUMBER('画板文档版本'),
  title: S('画板标题', 200),
  blocks: { type: 'array', description: '画板块，v1 只允许 1 个', maxItems: 1, items: SKETCH_BLOCK },
}, ['blocks'])

export interface ToolSchemaEntry {
  description: string
  parameters: Schema
}

export const TOOL_SCHEMAS: Readonly<Record<string, ToolSchemaEntry>> = Object.freeze({
  // ---- 只读（6）----
  'workspace.getContext': {
    description: '读取当前工作区上下文：活动标签、房间路径、选中节点、当前文档与视口。需要知道「现在在哪」时先调用。',
    parameters: OBJ({}),
  },
  'document.read': {
    description: '按文档 id 读取文档纯文本与块结构摘要。',
    parameters: OBJ({ docId: ID('文档 id') }, ['docId']),
  },
  'document.search': {
    description: '按关键词检索文档标题与面包屑，返回候选列表（复用统一文档检索）。',
    parameters: OBJ({ query: S('检索词', 200), limit: NUMBER('返回条数上限') }, ['query']),
  },
  'graph.read': {
    description: '读取当前房间的全量节点与边（不走 LOD 可见节点过滤）。',
    parameters: OBJ({ roomPath: S('房间路径；省略则用当前房间', 256) }),
  },
  'graph.relations': {
    description: '读取文档或节点的双链、反向链接、从属路径与画布连边。',
    parameters: OBJ({ docId: ID('文档 id'), nodeId: ID('节点 id') }),
  },
  'kb.list': {
    description: '枚举当前工作区的知识库与房间。',
    parameters: OBJ({}),
  },

  // ---- 写：只产 AgentPatch op，必须人工确认（9）----
  'document.draft': {
    description: '把起草好的结构化内容作为建议块插入文档。只生成变更建议，不会立即写入。',
    parameters: OBJ({
      documentId: ID('目标文档 id'),
      afterBlockId: ID('插入到此块之后；省略则追加到末尾'),
      blocks: BLOCKS('建议插入的块'),
    }, ['documentId', 'blocks']),
  },
  'document.polish': {
    description: '用结构化新块替换指定块，产出润色建议。只生成变更建议，不会立即写入。',
    parameters: OBJ({
      documentId: ID('目标文档 id'),
      blockIds: IDS('要替换的块 id'),
      blocks: BLOCKS('替换后的块'),
    }, ['documentId', 'blockIds', 'blocks']),
  },
  'document.outline': {
    description: '为文档生成大纲 / 摘要建议块。只生成变更建议，不会立即写入。',
    parameters: OBJ({
      documentId: ID('目标文档 id'),
      afterBlockId: ID('插入到此块之后'),
      blocks: BLOCKS('大纲块'),
    }, ['documentId', 'blocks']),
  },
  'node.template': {
    description: '把若干节点切换到全局模板库里已存在的样式模板。不能新建模板、不能改外观字段；产出预览后需人工确认。',
    parameters: OBJ({
      nodeIds: IDS('目标节点 id'),
      templateId: ID('模板库里已存在的模板 id'),
    }, ['nodeIds', 'templateId']),
  },
  'node.create': {
    description: '在当前房间创建一个知识节点。产出预览后需人工确认。',
    parameters: OBJ({
      roomPath: S('房间路径', 256),
      title: S('节点标题', 200),
      position: POSITION,
      parentId: ID('父节点 id'),
    }, ['roomPath', 'title', 'position']),
  },
  'node.rename': {
    description: '重命名一个已存在的节点。产出预览后需人工确认。',
    parameters: OBJ({ nodeId: ID('节点 id'), title: S('新标题', 200) }, ['nodeId', 'title']),
  },
  'node.link': {
    description: '在两个节点间建立关系连线。产出预览后需人工确认。',
    parameters: OBJ({
      roomPath: S('房间路径', 256),
      source: ID('起点节点 id'),
      target: ID('终点节点 id'),
      relation: { type: 'string', enum: ['related', 'subordinate'], description: '关系类型' },
      weight: { type: 'string', enum: ['main', 'minor'], description: '权重' },
    }, ['roomPath', 'source', 'target', 'relation']),
  },
  'canvas.layout': {
    description: '按网格或树形算法重排房间内节点。产出预览后需人工确认。',
    parameters: OBJ({
      roomPath: S('房间路径', 256),
      algorithm: { type: 'string', enum: ['grid', 'tree'], description: '布局算法' },
      nodeIds: IDS('仅重排这些节点；省略则全房间'),
    }, ['roomPath', 'algorithm']),
  },
  'cardspec.generate': {
    description: '生成知识卡片 CardSpec（创建或更新）。产出预览后需人工确认，禁止 html 组件。',
    parameters: OBJ({
      roomPath: S('房间路径', 256),
      title: S('卡片标题', 200),
      spec: CARD_SPEC,
      nodeId: ID('绑定到已有节点'),
      documentId: ID('更新已有卡片文档'),
    }, ['spec']),
  },
  'sketch.generate': {
    description: '生成画板容器（创建或更新）。载荷是整篇 topomind.sketch-document JSON：blocks[0].props.elements 描述矩形 / 椭圆 / 直线 / 箭头 / 文本 / 自由曲线。产出预览后需人工确认。元素 id 可省略（按顺序补确定性 id），但同一画板内不得重复；折线类元素 points 至少 2 个。',
    parameters: OBJ({
      roomPath: S('房间路径（新建时必填）', 256),
      title: S('画板标题（新建时必填）', 200),
      content: SKETCH_CONTENT,
      nodeId: ID('绑定到已有节点'),
      documentId: ID('更新已有画板文档；给了它就走 update，不给则新建'),
    }, ['content']),
  },
  'card.html': {
    description: [
      '编写一张**沙箱卡片**：一段完整的 HTML（可含 <style> 与 <script>），运行在隔离的 iframe 中。产出预览后需人工确认。',
      '可用能力：任意 HTML / CSS / SVG / Canvas / JS；CSS 变量 --tm-bg --tm-fg --tm-muted --tm-border --tm-accent --tm-danger --tm-success --tm-radius --tm-font；明暗主题通过 <html data-theme="light|dark"> 切换。',
      '与宿主通信（唯一方式）是 window.tm：读入参 tm.input（theme / size / node / room / locale），变化时用 tm.on(\'input\', fn) 订阅——tm.input 在首个入参到达前为 null，不能假设它已就绪；触发动作 tm.action(name, args)，白名单为 openDocument / openRoom / focusNode / openUrl / createDocument，动作只在卡片被选中（交互态）时才生效；声明完成 tm.ready()。',
      '必须遵守：①同时适配 light 与 dark，优先用 var(--tm-*)，写死颜色时必须提供 :root[data-theme="dark"] 覆盖；②内容只能画在卡片范围内，不得假设能弹出卡片边界（tooltip / 下拉会被裁掉，需要弹层请走 tm.action）；③不得使用网络请求、localStorage / cookie、访问 parent / top、alert / confirm / prompt（沙箱内均不可用）；④不得阻塞主线程（无无限循环、无高频 setInterval、无大面积 filter: blur）；⑤不得伪装成系统界面（系统弹窗、登录框、权限提示等）；⑥尺寸自适应：按 tm.input.size 布局，内容超出时自行滚动或收敛；**节点尺寸由用户在画布上手动调整，卡片绝不能请求或假设能改变节点大小（不要调用 tm.requestResize，宿主一律忽略）**；⑦<script> 写在整段 HTML 的最后。',
      '必须同时产出 summary：一句话纯文本，≤ 500 字，概括卡片内容（用于搜索、导出与无障碍）。',
      '【原地修改已有卡片 · 必读】用户说「改一下这张卡片 / 这个节点」时必须**更新**，不能新建：',
      '① 先用 document.read（docId）读到卡片现有源码，基于原文改写，不要凭空重写；',
      '② 传 documentId（或该卡片节点的 nodeId，两者任一即可）—— 系统会走 update 原地覆盖，并把旧版本压进可回滚历史；',
      '③ 只传 roomPath + title 是**新建一张卡片**，原卡片一个字节都不会变；',
      '④ 工具回执只代表「已生成变更建议」，用户确认后才落盘，不要回复「已经改好了」。',
    ].join('\n'),
    parameters: OBJ({
      roomPath: S('房间路径（新建时必填）', 256),
      title: S('卡片标题（新建时必填）', 200),
      html: S('整篇 HTML + CSS + JS 源码，不超过 64000 字符', 64000),
      summary: S('纯文本摘要，不超过 500 字', 500),
      nodeId: ID('绑定到已有节点'),
      documentId: ID('更新已有卡片文档；给了它就走 update，不给则新建'),
    }, ['html', 'summary']),
  },
  'agent.delegate': {
    description: '把一项子任务委托给配置白名单内的子智能体独立处理；该子智能体使用自己的系统提示词、模型参数与只读工具子集。只有真实工具调用会触发调度，不会解析自由文本。',
    parameters: OBJ({
      subAgentId: ID('调度白名单内的子智能体 id'),
      task: S('交给子智能体的任务描述', 4000),
    }, ['subAgentId', 'task']),
  },
  // ---- P3 / D：本地简版 RAG（只读，不写业务数据、不联网）----
  'kb.ask': {
    description: '在本地知识库做正文检索并返回带 [ref:i] 编号的片段。回答必须原样引用这些编号；未检索到时明确说明「未检索到」，不要编造文档或结论。',
    parameters: OBJ({
      question: S('要检索的问题', 1000),
      scope: { type: 'string', enum: ['all', 'kb', 'room'], description: '范围：全库 / 当前知识库 / 当前房间' },
      topK: { type: 'integer', minimum: 1, maximum: 10, description: '返回片段条数上限' },
    }, ['question']),
  },
  // ---- 任务计划：不碰业务数据，只维护渲染层内存里的待办清单 ----
  'plan.update': {
    description: [
      '维护本轮任务的待办清单，让用户能看到你要做哪几步、做到哪了。',
      '何时用：任务需要 2 步以上（多文档处理、先检索再改、多处修改）时，先提交完整清单再动手；每完成一步就把该步改成 done 并把下一步标成 in_progress；全部完成或任务取消时把剩余步骤标成 skipped 或直接清空。',
      '何时不用：一步就能答完的问题不要提交清单（会显得啰嗦）。',
      '每次调用都提交**完整清单**（整份覆盖，不是增量）；同一时刻最多一步是 in_progress；最多 12 步。',
      '计划只是你的待办，不写入任何业务数据，也不需要用户确认。',
    ].join('\n'),
    parameters: OBJ({
      steps: {
        type: 'array',
        description: '完整步骤清单（整份覆盖）',
        maxItems: 12,
        items: OBJ({
          id: S('步骤稳定 id；省略则按顺序自动补', 64),
          title: S('一句话说明这一步要做什么', 120),
          status: {
            type: 'string',
            enum: ['pending', 'in_progress', 'done', 'skipped'],
            description: '步骤状态',
          },
        }, ['title', 'status']),
      },
    }, ['steps']),
  },
})

export const TOOL_SCHEMA_IDS: readonly string[] = Object.keys(TOOL_SCHEMAS).sort()
