/**
 * Sketch 画板全屏编辑器（P2）。
 *
 * 分层（与设计文档 §4 一致）：
 *   - Canvas 2D 图形层：已提交元素 + 拖拽中的草稿 + 选中框，全部走 sketchRenderer，
 *     与画布态预览**共用同一套绘制代码**（否则「编辑时好看、回到画布不一样」）。
 *   - HTML 浮层：只有文本输入用 textarea —— 中文输入法必须交给浏览器，
 *     在 canvas 里自绘光标 + 处理 IME 是纯自找麻烦。
 *   - 视口：v1 恒「等比铺满内容区」，不做平移 / 缩放，因此**没有任何视口状态**，
 *     也就不存在「视口瞬态被写进落盘内容」这类隐患。
 *
 * onChange 纪律（唯一硬约束）：**只有内容真正改变才调 onChange**。
 *   - 拖拽中的每一帧：只改本地 draft state，绝不 onChange（否则 400ms debounce
 *     会被高频喂脏数据，退出时还可能落一份半成品）。
 *   - 选中 / hover / 工具切换 / 文本框开关：一律不 onChange。
 *   - 指针抬起（元素定稿）、文本失焦提交、删除、改样式、撤销重做：才 onChange。
 * 宿主 handleChange 还会按 getSceneVersion 去重，双保险。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ContainerEditorProps } from '../containerRenderers'
import {
  SKETCH_DEFAULT_STROKE,
  SKETCH_LIMITS,
  normalizeSketchDocumentContent,
  sketchSceneVersion,
  withElementRev,
  type SketchBlock,
  type SketchDocumentContent,
  type SketchElement,
  type SketchElementType,
} from '@/features/documents/public'
import {
  drawSketchBlock,
  drawSketchElement,
  getElementBounds,
  hitTestSketchElements,
  resolveSketchBackground,
  resolveSketchStroke,
  resolveSketchViewTransform,
} from './sketchRenderer'
import { readSketchCanvasTheme } from './sketchCanvasTheme'
import { SKETCH_STROKE_SWATCHES, SKETCH_STROKE_WIDTHS } from './sketchPalette'
import { useThemeStore } from '@/stores/themeStore'

type Tool = 'select' | SketchElementType

interface Draft {
  type: SketchElementType
  /** 逻辑坐标下的起点。 */
  startX: number
  startY: number
  /** path 专用：相对起点的已采点。 */
  points: number[][]
  /** 当前指针位置（逻辑坐标）。 */
  curX: number
  curY: number
}

interface TextDraft {
  id: string
  x: number
  y: number
  value: string
}

const TOOLS: { id: Tool; label: string; hint: string }[] = [
  { id: 'select', label: '选择', hint: '点选元素，拖拽移动，Delete 删除' },
  { id: 'rect', label: '矩形', hint: '拖拽画矩形' },
  { id: 'ellipse', label: '椭圆', hint: '拖拽画椭圆' },
  { id: 'line', label: '直线', hint: '拖拽画直线' },
  { id: 'arrow', label: '箭头', hint: '拖拽画箭头' },
  { id: 'path', label: '画笔', hint: '按住自由绘制' },
  { id: 'text', label: '文本', hint: '点击落字，回车提交' },
]

const DEFAULT_FONT_SIZE = 20
/** 撤销栈上限：画板是「整篇 JSON」，栈太深没有意义，反而占内存。 */
const HISTORY_LIMIT = 50
/** 画笔采点的最小间距（逻辑像素）：太密只会让 JSON 体积和重绘成本一起涨。 */
const PATH_MIN_STEP = 2

function newElementId(): string {
  const uuid = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`
  return `el_${uuid.replace(/-/g, '')}`
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/** 把草稿变成一个「未提交」的元素，仅用于绘制预览。 */
function draftToElement(draft: Draft): SketchElement | null {
  const dx = draft.curX - draft.startX
  const dy = draft.curY - draft.startY
  const base = {
    id: '__draft__',
    stroke: SKETCH_DEFAULT_STROKE,
    strokeWidth: 2,
    fill: 'transparent',
    opacity: 1,
  }
  if (draft.type === 'rect' || draft.type === 'ellipse') {
    return {
      ...base,
      rev: 0,
      type: draft.type,
      x: round2(Math.min(draft.startX, draft.curX)),
      y: round2(Math.min(draft.startY, draft.curY)),
      w: round2(Math.abs(dx)),
      h: round2(Math.abs(dy)),
    }
  }
  if (draft.type === 'line' || draft.type === 'arrow') {
    return {
      ...base,
      rev: 0,
      type: draft.type,
      x: round2(draft.startX),
      y: round2(draft.startY),
      w: 0,
      h: 0,
      points: [[0, 0], [round2(dx), round2(dy)]],
    }
  }
  if (draft.type === 'path') {
    if (draft.points.length < 2) return null
    return {
      ...base,
      rev: 0,
      type: 'path',
      x: round2(draft.startX),
      y: round2(draft.startY),
      w: 0,
      h: 0,
      points: draft.points.map(([px, py]) => [round2(px), round2(py)]),
    }
  }
  return null
}

export function SketchContainerEditor({ content, title, onChange }: ContainerEditorProps) {
  // 初始值只在挂载时取一次：宿主每次 onChange 会把新内容回传成 content prop，
  // 若跟着 content 走，用户正在拖的元素会被旧快照拽回去。宿主换文档时按 key 重挂。
  const [doc, setDoc] = useState<SketchDocumentContent>(() => normalizeSketchDocumentContent(content, title))
  const [undoStack, setUndoStack] = useState<SketchDocumentContent[]>([])
  const [redoStack, setRedoStack] = useState<SketchDocumentContent[]>([])
  const [tool, setTool] = useState<Tool>('select')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null)
  const [stroke, setStroke] = useState(SKETCH_DEFAULT_STROKE)
  const [strokeWidth, setStrokeWidth] = useState(2)
  const [cssSize, setCssSize] = useState({ width: 0, height: 0 })
  // 主题 / 主题色切换后需要重绘：Canvas 颜色是绘制时取的计算值，不是 CSS 变量。
  const theme = useThemeStore((state) => state.theme)
  const accentColor = useThemeStore((state) => state.accentColor)
  const palette = useMemo(() => readSketchCanvasTheme(theme, accentColor), [theme, accentColor])

  const holderRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  /** 拖拽移动已选中元素时的起点快照（不落盘，松手才提交）。 */
  const moveRef = useRef<{ id: string; startX: number; startY: number; originX: number; originY: number } | null>(null)

  const block: SketchBlock | null = doc.blocks[0] ?? null
  const version = useMemo(() => sketchSceneVersion(doc), [doc])
  /**
   * doc 的同步镜像。commit / undo / redo 需要「当前值」而不是「上一帧的闭包值」，
   * 且**绝不能把副作用写进 setState 的 updater** —— StrictMode 下 updater 会被
   * 双调用，撤销栈会被压两次。
   */
  const docRef = useRef(doc)
  // 镜像同步放在 effect 里：commit / undo / redo / 拖拽移动都会**显式**写 docRef.current，
  // 这里只是兜底把外部重挂带来的新 doc 对齐，避免「渲染期写 ref」这条反模式。
  useEffect(() => { docRef.current = doc }, [doc])
  const view = useMemo(
    () => (block ? resolveSketchViewTransform(block, cssSize.width, cssSize.height) : { scale: 1, offsetX: 0, offsetY: 0 }),
    [block, cssSize.width, cssSize.height],
  )

  /** 唯一的写出口：压撤销栈 → 换 doc → 通知宿主。视口 / 选中 / 草稿一律不走这里。 */
  const commit = useCallback((next: SketchDocumentContent) => {
    const previous = docRef.current
    if (sketchSceneVersion(previous) === sketchSceneVersion(next)) return
    setUndoStack((stack) => [...stack.slice(-(HISTORY_LIMIT - 1)), previous])
    setRedoStack([])
    docRef.current = next
    setDoc(next)
    onChange(next)
  }, [onChange])

  const withElements = useCallback((elements: SketchElement[]): SketchDocumentContent => {
    return {
      ...doc,
      blocks: doc.blocks.map((item, index) => (index === 0 ? { ...item, props: { ...item.props, elements } } : item)),
      metadata: { ...doc.metadata, updatedAt: Date.now(), editor: 'sketch' },
    }
  }, [doc])

  const handleUndo = useCallback(() => {
    const previous = undoStack[undoStack.length - 1]
    if (!previous) return
    setUndoStack((stack) => stack.slice(0, -1))
    setRedoStack((redo) => [...redo.slice(-(HISTORY_LIMIT - 1)), docRef.current])
    docRef.current = previous
    setDoc(previous)
    onChange(previous)
  }, [onChange, undoStack])

  const handleRedo = useCallback(() => {
    const next = redoStack[redoStack.length - 1]
    if (!next) return
    setRedoStack((stack) => stack.slice(0, -1))
    setUndoStack((undo) => [...undo.slice(-(HISTORY_LIMIT - 1)), docRef.current])
    docRef.current = next
    setDoc(next)
    onChange(next)
  }, [onChange, redoStack])

  const deleteSelected = useCallback(() => {
    if (!selectedId || !block) return
    const elements = block.props.elements.filter((item) => item.id !== selectedId)
    if (elements.length === block.props.elements.length) return
    setSelectedId(null)
    commit(withElements(elements))
  }, [block, commit, selectedId, withElements])

  const commitText = useCallback(() => {
    if (!textDraft || !block) return
    const text = textDraft.value.replace(/\s+$/, '')
    const id = textDraft.id
    setTextDraft(null)
    if (!text) return
    const elements = block.props.elements.map((item) => (
      item.id === id ? withElementRev({ ...item, text: text.slice(0, SKETCH_LIMITS.maxText) }) : item
    ))
    commit(withElements(elements))
  }, [block, commit, textDraft, withElements])

  /** CSS 像素 → 逻辑坐标。 */
  const toLogical = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return {
      x: (event.clientX - rect.left - view.offsetX) / view.scale,
      y: (event.clientY - rect.top - view.offsetY) / view.scale,
    }
  }, [view])

  const handlePointerDown = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!block || event.button !== 0) return
    if (textDraft) { commitText(); return }
    const point = toLogical(event)
    event.currentTarget.setPointerCapture(event.pointerId)

    if (tool === 'select') {
      const hit = hitTestSketchElements(block.props.elements, point.x, point.y, 6 / view.scale)
      setSelectedId(hit?.id ?? null)
      if (hit) {
        moveRef.current = { id: hit.id, startX: point.x, startY: point.y, originX: hit.x, originY: hit.y }
      }
      return
    }

    if (tool === 'text') {
      if (block.props.elements.length >= SKETCH_LIMITS.maxElements) return
      const id = newElementId()
      const element = withElementRev({
        id,
        type: 'text' as const,
        x: round2(point.x),
        y: round2(point.y),
        w: 0,
        h: 0,
        stroke,
        strokeWidth,
        fill: 'transparent',
        opacity: 1,
        text: '',
        fontSize: DEFAULT_FONT_SIZE,
      })
      // 先落一个空文本元素再开输入框：这样失焦 / 切工具都不会丢位置，
      // 空文本提交时会被 commitText 丢弃成「什么都没画」。
      commit(withElements([...block.props.elements, element]))
      setSelectedId(id)
      setTextDraft({ id, x: point.x, y: point.y, value: '' })
      return
    }

    if (block.props.elements.length >= SKETCH_LIMITS.maxElements) return
    setDraft({ type: tool, startX: point.x, startY: point.y, points: [[0, 0]], curX: point.x, curY: point.y })
  }, [block, commit, commitText, stroke, strokeWidth, textDraft, tool, toLogical, view.scale, withElements])

  const handlePointerMove = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    const point = toLogical(event)
    const moving = moveRef.current
    if (moving) {
      // 拖拽移动：只改本地 doc，**不 onChange**（每帧都通知宿主会把 debounce 喂脏）。
      const dx = point.x - moving.startX
      const dy = point.y - moving.startY
      const current = docRef.current
      const next: SketchDocumentContent = {
        ...current,
        blocks: current.blocks.map((item, index) => (index === 0
          ? {
            ...item,
            props: {
              ...item.props,
              elements: item.props.elements.map((element) => (element.id === moving.id
                ? withElementRev({ ...element, x: round2(moving.originX + dx), y: round2(moving.originY + dy) })
                : element)),
            },
          }
          : item)),
      }
      docRef.current = next
      setDoc(next)
      return
    }
    setDraft((prev) => {
      if (!prev) return prev
      if (prev.type !== 'path') return { ...prev, curX: point.x, curY: point.y }
      const last = prev.points[prev.points.length - 1]
      const rx = point.x - prev.startX
      const ry = point.y - prev.startY
      if (Math.hypot(rx - last[0], ry - last[1]) < PATH_MIN_STEP) return { ...prev, curX: point.x, curY: point.y }
      if (prev.points.length >= SKETCH_LIMITS.maxPoints) return { ...prev, curX: point.x, curY: point.y }
      return { ...prev, curX: point.x, curY: point.y, points: [...prev.points, [rx, ry]] }
    })
  }, [toLogical])

  const handlePointerUp = useCallback(() => {
    const moving = moveRef.current
    if (moving) {
      moveRef.current = null
      // 拖完才提交一次：撤销栈里只留「移动前 / 移动后」两个状态。
      commit(docRef.current)
      return
    }
    if (!draft || !block) return
    setDraft(null)
    const element = draftToElement(draft)
    if (!element) return
    // 太小的图形视为误触：矩形 / 椭圆不足 2px、折线拖动距离不足 2px 一律丢弃，
    // 否则画布上会堆一堆看不见也选不中的脏图元。
    const tiny = element.type === 'rect' || element.type === 'ellipse'
      ? element.w < 2 || element.h < 2
      : Math.hypot(draft.curX - draft.startX, draft.curY - draft.startY) < 2
    if (tiny) return
    const committed = withElementRev({ ...element, id: newElementId(), stroke, strokeWidth })
    setSelectedId(committed.id)
    commit(withElements([...block.props.elements, committed]))
  }, [block, commit, draft, stroke, strokeWidth, withElements])

  const applyStyleToSelected = useCallback((patch: Partial<Pick<SketchElement, 'stroke' | 'strokeWidth'>>) => {
    if (!selectedId || !block) return
    const elements = block.props.elements.map((item) => (
      item.id === selectedId ? withElementRev({ ...item, ...patch }) : item
    ))
    commit(withElements(elements))
  }, [block, commit, selectedId, withElements])

  // 尺寸跟随内容区；编辑页不做平移缩放，所以只有窗口 resize 会触发。
  useEffect(() => {
    const holder = holderRef.current
    if (!holder) return undefined
    const observer = new ResizeObserver(() => {
      const width = holder.clientWidth
      const height = holder.clientHeight
      setCssSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }))
    })
    observer.observe(holder)
    setCssSize({ width: holder.clientWidth, height: holder.clientHeight })
    return () => observer.disconnect()
  }, [])

  // 唯一的重绘入口。依赖里没有 doc 本身，只有 version —— 内容没变就一个像素都不画。
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !block || cssSize.width <= 0 || cssSize.height <= 0) return undefined
    const dpr = window.devicePixelRatio || 1
    const pixelWidth = Math.max(1, Math.round(cssSize.width * dpr))
    const pixelHeight = Math.max(1, Math.round(cssSize.height * dpr))
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight

    const ctx = canvas.getContext('2d')
    if (!ctx) return undefined
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, pixelWidth, pixelHeight)
    // 画布外的留白用场景底色铺满：与预览同一套做法，避免出现异色边框。
    ctx.fillStyle = resolveSketchBackground(block.props.background, palette)
    ctx.fillRect(0, 0, pixelWidth, pixelHeight)

    ctx.setTransform(dpr * view.scale, 0, 0, dpr * view.scale, dpr * view.offsetX, dpr * view.offsetY)
    drawSketchBlock(ctx, block, palette)

    const draftElement = draft ? draftToElement(draft) : null
    if (draftElement) drawSketchElement(ctx, draftElement, palette)

    if (selectedId) {
      const target = block.props.elements.find((item) => item.id === selectedId)
      if (target) {
        const bounds = getElementBounds(target)
        const pad = 4 / view.scale
        ctx.save()
        ctx.globalAlpha = 1
        ctx.strokeStyle = palette.accent || SKETCH_DEFAULT_STROKE
        ctx.lineWidth = 1 / view.scale
        ctx.setLineDash([4 / view.scale, 3 / view.scale])
        ctx.strokeRect(bounds.x - pad, bounds.y - pad, bounds.w + pad * 2, bounds.h + pad * 2)
        ctx.restore()
      }
    }
    return undefined
  }, [version, cssSize.width, cssSize.height, block, draft, selectedId, view, palette])

  useEffect(() => {
    if (textDraft) textareaRef.current?.focus()
  }, [textDraft])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      // 文本框里的 Delete / Ctrl+Z 属于输入法与输入框自身，绝不能被画板抢走。
      if (target?.closest('input, textarea, [contenteditable="true"]')) return
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        if (event.shiftKey) handleRedo()
        else handleUndo()
        return
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault()
        deleteSelected()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [deleteSelected, handleRedo, handleUndo])

  if (!block) {
    return (
      <div className="flex h-full w-full items-center justify-center text-[length:var(--font-size-md)] text-[color:var(--color-text-muted)]">
        载荷缺少可绘制的块，原始数据已保留，不提供编辑入口
      </div>
    )
  }

  const selected = selectedId ? block.props.elements.find((item) => item.id === selectedId) ?? null : null

  return (
    <div className="flex h-full w-full flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-[var(--color-border)] px-4 py-2">
        <div className="flex items-center gap-1" role="radiogroup" aria-label="绘图工具">
          {TOOLS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={tool === item.id}
              title={item.hint}
              data-tm-sketch-tool={item.id}
              className={`rounded border px-2.5 py-1 text-[length:var(--font-size-sm)] ${
                tool === item.id
                  ? 'border-[var(--color-accent)] bg-[var(--color-accent)] text-[color:var(--color-text-inverse)]'
                  : 'border-[var(--color-border)] text-[color:var(--color-text-primary)] hover:bg-[var(--color-hover-bg)]'
              }`}
              onClick={() => { setTool(item.id); if (textDraft) commitText() }}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1" aria-label="描边颜色">
          {SKETCH_STROKE_SWATCHES.map((color) => (
            <button
              key={color}
              type="button"
              aria-label={`描边颜色 ${color}`}
              data-tm-sketch-stroke={color}
              className={`h-5 w-5 rounded-sm border ${
                (selected?.stroke ?? stroke) === color ? 'border-[var(--color-accent)] ring-1 ring-[var(--color-accent)]' : 'border-[var(--color-border)]'
              }`}
              style={{ backgroundColor: resolveSketchStroke(color, palette) }}
              onClick={() => {
                setStroke(color)
                if (selected) applyStyleToSelected({ stroke: color })
              }}
            />
          ))}
        </div>

        <div className="flex items-center gap-1" aria-label="描边粗细">
          {SKETCH_STROKE_WIDTHS.map((width) => (
            <button
              key={width}
              type="button"
              data-tm-sketch-width={width}
              className={`rounded border px-2 py-1 text-[length:var(--font-size-sm)] ${
                (selected?.strokeWidth ?? strokeWidth) === width
                  ? 'border-[var(--color-accent)] text-[color:var(--color-text-primary)]'
                  : 'border-[var(--color-border)] text-[color:var(--color-text-muted)] hover:bg-[var(--color-hover-bg)]'
              }`}
              onClick={() => {
                setStrokeWidth(width)
                if (selected) applyStyleToSelected({ strokeWidth: width })
              }}
            >
              {width}px
            </button>
          ))}
        </div>

        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            className="rounded border border-[var(--color-border)] px-2.5 py-1 text-[length:var(--font-size-sm)] text-[color:var(--color-text-primary)] hover:bg-[var(--color-hover-bg)] disabled:opacity-40"
            disabled={undoStack.length === 0}
            onClick={handleUndo}
          >
            撤销
          </button>
          <button
            type="button"
            className="rounded border border-[var(--color-border)] px-2.5 py-1 text-[length:var(--font-size-sm)] text-[color:var(--color-text-primary)] hover:bg-[var(--color-hover-bg)] disabled:opacity-40"
            disabled={redoStack.length === 0}
            onClick={handleRedo}
          >
            重做
          </button>
          <button
            type="button"
            className="rounded border border-[var(--color-border)] px-2.5 py-1 text-[length:var(--font-size-sm)] text-[color:var(--color-text-primary)] hover:bg-[var(--color-hover-bg)] disabled:opacity-40"
            disabled={!selectedId}
            onClick={deleteSelected}
          >
            删除
          </button>
        </div>
      </div>

      <div ref={holderRef} className="relative min-h-0 flex-1 overflow-hidden">
        <canvas
          ref={canvasRef}
          data-tm-sketch-editor-canvas="true"
          data-tm-sketch-editor-version={version}
          className={`block h-full w-full ${tool === 'select' ? 'cursor-default' : 'cursor-crosshair'}`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        />
        {textDraft && (
          <textarea
            ref={textareaRef}
            data-tm-sketch-text-input="true"
            className="absolute resize-none rounded border border-[var(--color-accent)] bg-[var(--color-surface)] px-1 outline-none"
            style={{
              left: `${view.offsetX + textDraft.x * view.scale}px`,
              top: `${view.offsetY + textDraft.y * view.scale}px`,
              minWidth: '160px',
              minHeight: '32px',
              fontSize: `${Math.max(12, DEFAULT_FONT_SIZE * view.scale)}px`,
              color: resolveSketchStroke(stroke, palette),
            }}
            value={textDraft.value}
            maxLength={SKETCH_LIMITS.maxText}
            onChange={(event) => setTextDraft({ ...textDraft, value: event.target.value })}
            onBlur={commitText}
            onKeyDown={(event) => {
              // Enter 提交、Shift+Enter 换行；Esc 只收起输入框，不关整个编辑器
              // （宿主在 window 捕获阶段按 Esc 会退出全屏，这里先吃掉）。
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                event.stopPropagation()
                commitText()
                return
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                setTextDraft(null)
              }
            }}
          />
        )}
      </div>
    </div>
  )
}

export default SketchContainerEditor
