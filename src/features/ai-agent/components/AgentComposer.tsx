/**
 * AI 会话输入区（P4-C）。
 *
 * 从 AgentPanel 抽离，专治三处旧问题：
 *   1) 旧 textarea 复用单行 .tm-input（固定 28px + 上下 0 padding），文字贴顶、
 *      上下间隙不对称；现在用 .tm-composer-input，上下 padding 对称且高度随内容走。
 *   2) 旧 rows={3} 被固定 height 压住，多行只能靠原生滚动条；现在按 scrollHeight
 *      自适应，只有超过 CSS max-height 才由 .tm-scroll 细滚动条接管。
 *   3) 补齐成熟 Agent 输入区该有的辅助能力：一键快捷回复、输入历史回填。
 *
 * 兼容性契约：textarea 保留 data-tm-ai-composer（多个 GUI 冒烟用 page.type 定位），
 * 发送按钮保留「发送」文字（verify-ai-agent-gui 按按钮文本点击）；240 窄栏下
 * chips 行横向滚动、模型选择器按名字自适应宽度并在必要时截断，面板绝不产生横向溢出。
 */
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Bot, ChevronDown, Clock3, CornerDownLeft, FileText, History, ImagePlus, Plus, Send, X } from 'lucide-react'
import { TM_UI, tmUI } from '@/shared/ui/controlStyles'
import { allQuickReplies, useAgentComposerStore } from '../model/agentComposerStore'
import { resolveModelId, useAiModelStore } from '../model/aiModelStore'
import { useAgentPreferencesStore } from '../model/agentPreferencesStore'
import { useAgentDefinitionStore } from '../model/agentDefinitionStore'
import { useAiSelectionStore } from '../model/aiSelectionStore'
import { targetForBlocks, targetForDocument } from '../model/aiSelectionActions'
import {
  MAX_IMAGE_ATTACHMENTS,
  validateAttachmentCount,
  validateImageFile,
  type ImageAttachment,
} from '../model/imageAttachments'
import {
  MAX_FILE_RESOURCES,
  TEXT_FILE_ACCEPT,
  isTextFile,
  resourceFromImageAttachment,
  resourceFromTextFile,
  validateFileResourceCount,
  validateTextFile,
  type ResourceRef,
} from '../model/resourceRefs'
import { toast } from '@/shared/ui/Toaster/toastStore'

/** 读取一张图片为 data URL；读失败返回 null（调用方给提示即可）。 */
function readImageAsDataUrl(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onerror = () => resolve(null)
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
    reader.readAsDataURL(file)
  })
}

/** 读取一个纯文本文件为字符串；读失败返回 null。 */
function readFileAsText(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onerror = () => resolve(null)
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
    reader.readAsText(file)
  })
}

interface AgentComposerProps {
  value: string
  onChange: (next: string) => void
  /** Phase 3：本轮附加资源统一为 ResourceRef[]（图片 / 纯文本文件；空表示未附加）。 */
  onSend: (text: string, resources?: ResourceRef[]) => void
  onStop: () => void
  streaming: boolean
  /** 有未处理的变更预览时禁止发送，避免两份 pendingPatch 互相覆盖。 */
  blocked: boolean
  fontClass: string
  /** 底栏插槽：上下文用量环形指示器（占用 24px，浮窗 portal 到 body，不参与底栏裁剪）。 */
  contextMeter?: ReactNode
}

export default function AgentComposer({
  value, onChange, onSend, onStop, streaming, blocked, fontClass, contextMeter,
}: AgentComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const modelPickerRef = useRef<HTMLDivElement | null>(null)
  const attachMenuRef = useRef<HTMLDivElement | null>(null)
  const historyPopoverRef = useRef<HTMLDivElement | null>(null)
  const historyToggleRef = useRef<HTMLButtonElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  /** 待发图片附件；只在内存，发送后清空。 */
  const [attachments, setAttachments] = useState<ImageAttachment[]>([])
  /** 待发纯文本文件资源（Phase 3 §5.5：inline_text，只读文本，不执行）；只在内存，发送后清空。 */
  const [fileResources, setFileResources] = useState<ResourceRef[]>([])
  const [showHistory, setShowHistory] = useState(false)
  const [showModels, setShowModels] = useState(false)
  const [showAttachMenu, setShowAttachMenu] = useState(false)
  const inputHistory = useAgentComposerStore((state) => state.inputHistory)
  const customQuickReplies = useAgentComposerStore((state) => state.customQuickReplies)
  const clearInputHistory = useAgentComposerStore((state) => state.clearInputHistory)
  const addQuickReply = useAgentComposerStore((state) => state.addQuickReply)
  const removeQuickReply = useAgentComposerStore((state) => state.removeQuickReply)
  const quickReplies = allQuickReplies(customQuickReplies)
  // 引用条：pinned 是用户主动附加的目标，下面两个按钮把「当前文档 / 光标所在块」
  // 一键转成引用。附加后 AI 发问会把 (docId, blockIds) 冻结进本轮信封。
  const pinned = useAiSelectionStore((state) => state.pinned)
  const documentId = useAiSelectionStore((state) => state.documentId)
  const documentTitle = useAiSelectionStore((state) => state.documentTitle)
  const documentNodeId = useAiSelectionStore((state) => state.documentNodeId)
  const blockIds = useAiSelectionStore((state) => state.blockIds)
  const blockExcerpt = useAiSelectionStore((state) => state.blockExcerpt)
  const pinTarget = useAiSelectionStore((state) => state.pinTarget)
  const unpinTarget = useAiSelectionStore((state) => state.unpinTarget)
  // P5：底栏模型选择器。显示的是「真正会生效」的模型（会话选择 > Agent 绑定 >
  // 全局默认）；切换只把短 id 存进 localStorage，下一次发问由 AgentPanel 解析并
  // 随本轮请求快照，中途切换不影响在途对话。
  const profiles = useAiModelStore((state) => state.profiles)
  const defaultModelId = useAiModelStore((state) => state.defaultModelId)
  const modelsLoaded = useAiModelStore((state) => state.loaded)
  const ensureModelsLoaded = useAiModelStore((state) => state.ensureLoaded)
  const sessionModelId = useAgentPreferencesStore((state) => state.sessionModelId)
  const setSessionModelId = useAgentPreferencesStore((state) => state.setSessionModelId)
  const agentConfig = useAgentDefinitionStore((state) => state.config)
  const activeAgentId = useAgentDefinitionStore((state) => state.activeAgentId)
  const agentModelId = agentConfig?.agents.find((item) => item.id === activeAgentId)?.modelId ?? null
  const activeModelId = resolveModelId(profiles, defaultModelId, sessionModelId, agentModelId)
  const activeModel = profiles.find((item) => item.id === activeModelId) ?? null
  const followModelId = resolveModelId(profiles, defaultModelId, null, agentModelId)
  const followModelName = profiles.find((item) => item.id === followModelId)?.name ?? '全局默认'
  // 运行中不再禁止发送：任务在跑时发出去的是「插话」，走 pi 官方 steer()。
  const canSend = !blocked
  const normalizedDraft = value.trim().replace(/\s+/g, ' ')
  const canAddQuick = Boolean(normalizedDraft) && !quickReplies.includes(normalizedDraft)

  // 工作区切换会清空模型镜像，loaded 变 false 时自动重拉新目录的配置。
  useEffect(() => { if (!modelsLoaded) void ensureModelsLoaded() }, [modelsLoaded, ensureModelsLoaded])

  // 点外部 / Esc 收起模型菜单；不拦截输入框的 Enter 发送。
  useEffect(() => {
    if (!showModels) return
    const onPointerDown = (event: PointerEvent) => {
      if (!modelPickerRef.current?.contains(event.target as Node)) setShowModels(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowModels(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [showModels])

  // 输入历史浮窗：点外部 / Esc 收起；与「+」菜单、模型菜单互斥，避免多层浮窗叠加。
  useEffect(() => {
    if (!showHistory) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && (historyPopoverRef.current?.contains(target) || historyToggleRef.current?.contains(target))) return
      setShowHistory(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowHistory(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [showHistory])

  // 「+」菜单同样支持点外部 / Esc 收起；后续加入引用、技能等条目沿用同一浮层。
  useEffect(() => {
    if (!showAttachMenu) return
    const onPointerDown = (event: PointerEvent) => {
      if (!attachMenuRef.current?.contains(event.target as Node)) setShowAttachMenu(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowAttachMenu(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [showAttachMenu])

  // 先回 auto 让浏览器量出真实内容高度，再写回 px；CSS 的 max-height 负责钳制。
  // 字号偏好变化也要重算，否则大字号下会少算一行。
  useEffect(() => {
    const node = textareaRef.current
    if (!node) return
    node.style.height = 'auto'
    node.style.height = `${node.scrollHeight}px`
  }, [value, fontClass])

  /** 接收一批文件：统一产资源（图片 / 纯文本文件），其它类型明确拒绝。 */
  const acceptFiles = async (files: FileList | File[]) => {
    const list = Array.from(files)
    if (list.length === 0) return
    const images = list.filter((file) => file.type.startsWith('image/'))
    const texts = list.filter((file) => !file.type.startsWith('image/') && isTextFile(file.name, file.type))
    const others = list.filter((file) => !file.type.startsWith('image/') && !isTextFile(file.name, file.type))
    for (const file of others) {
      toast({ level: 'warn', title: '暂不支持该文件', message: `${file.name}：目前仅支持图片与纯文本类文件（md / txt / csv / json / 代码等）` })
    }
    if (images.length > 0) {
      const countError = validateAttachmentCount(attachments.length, images.length)
      if (countError) {
        toast({ level: 'warn', title: '图片过多', message: countError })
      } else {
        const next: ImageAttachment[] = []
        for (const file of images) {
          const reason = validateImageFile(file)
          if (reason) {
            toast({ level: 'warn', title: '无法添加图片', message: `${file.name}：${reason}` })
            continue
          }
          const dataUrl = await readImageAsDataUrl(file)
          if (!dataUrl) {
            toast({ level: 'warn', title: '无法添加图片', message: `${file.name}：读取失败` })
            continue
          }
          next.push({
            id: `img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
            name: file.name,
            mimeType: file.type,
            dataUrl,
          })
        }
        if (next.length > 0) setAttachments((prev) => [...prev, ...next])
      }
    }
    if (texts.length > 0) {
      const countError = validateFileResourceCount(fileResources.length, texts.length)
      if (countError) {
        toast({ level: 'warn', title: '文件过多', message: countError })
      } else {
        const next: ResourceRef[] = []
        for (const file of texts) {
          const reason = validateTextFile(file)
          if (reason) {
            toast({ level: 'warn', title: '无法添加文件', message: `${file.name}：${reason}` })
            continue
          }
          const content = await readFileAsText(file)
          if (content === null) {
            toast({ level: 'warn', title: '无法添加文件', message: `${file.name}：读取失败` })
            continue
          }
          next.push(resourceFromTextFile({
            id: `file-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
            name: file.name,
            mimeType: file.type,
            text: content,
          }))
        }
        if (next.length > 0) setFileResources((prev) => [...prev, ...next])
      }
    }
  }

  const removeAttachment = (id: string) => {
    setAttachments((prev) => prev.filter((item) => item.id !== id))
  }

  const removeFileResource = (id: string) => {
    setFileResources((prev) => prev.filter((item) => item.id !== id))
  }

  const hasDraft = Boolean(value.trim()) || attachments.length > 0 || fileResources.length > 0

  const submit = (raw: string) => {
    const text = raw.trim()
    // 允许「只发图 / 只发文本文件不打字」：有资源时文本可以为空。
    if (!hasDraft || !canSend) return
    // Phase 3：图片与纯文本文件统一成 ResourceRef[] 随请求发出；发送后立即清空内存载荷。
    const resources: ResourceRef[] = [
      ...attachments.map(resourceFromImageAttachment),
      ...fileResources,
    ]
    onChange('')
    setAttachments([])
    setFileResources([])
    onSend(text, resources.length > 0 ? resources : undefined)
  }

  const restoreFromHistory = (text: string) => {
    onChange(text)
    setShowHistory(false)
    // 等 React 把 value 写回 DOM 后再聚焦并把光标放到末尾。
    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (!node) return
      node.focus()
      const end = node.value.length
      node.setSelectionRange(end, end)
    })
  }

  const addCurrentAsQuickReply = () => {
    if (!canAddQuick) return
    if (addQuickReply(value)) onChange('')
  }

  const pinCurrentDocument = () => {
    if (!documentId) return
    pinTarget(targetForDocument(documentId, documentTitle, documentNodeId))
  }
  const pinCurrentBlocks = () => {
    if (!documentId || blockIds.length === 0) return
    pinTarget(targetForBlocks(documentId, blockIds, `选中 ${blockIds.length} 个块`, blockExcerpt))
  }

  return (
    <div
      className="relative shrink-0 border-t border-[var(--color-border-light)] p-2"
      data-tm-ai-composer-host=""
      onDragOver={(event) => { event.preventDefault() }}
      onDrop={(event) => {
        // Phase 3：拖入统一走 acceptFiles（图片 / 纯文本文件按类型分流，其它明确提示不支持）。
        const files = Array.from(event.dataTransfer?.files ?? [])
        if (files.length > 0) {
          event.preventDefault()
          void acceptFiles(files)
        }
      }}
    >
      {pinned.length > 0 || documentId ? (
        <div className="mb-2 flex min-w-0 items-center gap-1" data-tm-ai-selection-refs="">
          <span className="tm-hint shrink-0">引用</span>
          <div className={tmUI(TM_UI.composerChips, 'min-w-0 flex-1 py-0.5')}>
            {pinned.map((target) => (
              <span key={target.id} className="inline-flex shrink-0 items-center gap-0.5">
                <span className={TM_UI.chipButton} title={`引用：${target.label}`}>
                  {target.label}
                </span>
                <button
                  type="button"
                  title={`移除引用：${target.label}`}
                  aria-label={`移除引用：${target.label}`}
                  onClick={() => unpinTarget(target.id)}
                  className={TM_UI.iconButton}
                  data-tm-ai-selection-ref-remove={target.id}
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            {documentId ? (
              <button
                type="button"
                title={`附加当前文档「${documentTitle || '未命名文档'}」`}
                onClick={pinCurrentDocument}
                className={TM_UI.chipButton}
                data-tm-ai-selection-pin-document=""
              >
                + 当前文档
              </button>
            ) : null}
            {documentId && blockIds.length > 0 ? (
              <button
                type="button"
                title={`附加选中的 ${blockIds.length} 个块`}
                onClick={pinCurrentBlocks}
                className={TM_UI.chipButton}
                data-tm-ai-selection-pin-blocks=""
              >
                + 选中块 {blockIds.length}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      {/* 快捷回复：默认项 + 用户自定义项，窄栏横向滚动，不挤占消息区宽度。 */}
      <div className="mb-2 flex min-w-0 items-center gap-1" data-tm-ai-composer-chips="">
        <div className={tmUI(TM_UI.composerChips, 'min-w-0 flex-1 py-0.5')}>
          {quickReplies.map((text) => {
            const isCustom = customQuickReplies.includes(text)
            return (
              <span key={text} className="inline-flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  disabled={!canSend}
                  title={`一键发送：${text}`}
                  onClick={() => onSend(text)}
                  className={TM_UI.chipButton}
                  data-tm-ai-quick-reply={text}
                >
                  {text}
                </button>
                {isCustom && (
                  <button
                    type="button"
                    title={`删除快捷回复：${text}`}
                    aria-label={`删除快捷回复：${text}`}
                    onClick={() => removeQuickReply(text)}
                    className={TM_UI.iconButton}
                    data-tm-ai-quick-reply-remove={text}
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </span>
            )
          })}
        </div>
        <button
          type="button"
          disabled={!canAddQuick}
          title="把当前输入存为快捷回复（会清空输入框）"
          aria-label="添加快捷回复"
          onClick={addCurrentAsQuickReply}
          className={TM_UI.iconButton}
          data-tm-ai-quick-add=""
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      {showHistory && (
        <div
          ref={historyPopoverRef}
          role="dialog"
          aria-label="输入历史"
          className={tmUI(
            TM_UI.composerHistory,
            'tm-popover-enter absolute bottom-full left-2 right-2 z-[var(--z-popover)] mb-2 flex max-h-[min(360px,55vh)] min-w-0 flex-col',
          )}
          data-tm-ai-input-history=""
        >
          <div className="flex shrink-0 items-center gap-2 border-b border-[var(--color-border-light)] bg-[var(--color-bg-muted)] px-3 py-2">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--color-accent-soft)] text-[color:var(--color-accent)]">
              <History className="h-3.5 w-3.5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="tm-label block truncate">输入历史</span>
              <span className="tm-hint block truncate">
                {inputHistory.length > 0 ? `最近 ${inputHistory.length} 条 · 点击回填输入框` : '发送过的内容会出现在这里'}
              </span>
            </span>
            <button
              type="button"
              disabled={inputHistory.length === 0}
              onClick={clearInputHistory}
              className={tmUI(TM_UI.buttonGhost, 'h-6 shrink-0 px-2 text-[length:var(--font-size-xs)] disabled:opacity-40')}
              data-tm-ai-input-history-clear=""
            >
              清空
            </button>
          </div>
          {inputHistory.length === 0 ? (
            <div className="flex flex-col items-center gap-1 px-4 py-6 text-center" data-tm-ai-input-history-empty="">
              <History className="h-5 w-5 text-[color:var(--color-text-muted)] opacity-40" />
              <span className="tm-hint">暂无历史记录</span>
              <span className="tm-hint text-[length:var(--font-size-xs)] opacity-70">发送过的输入会保存在这里，点一下即可回填</span>
            </div>
          ) : (
            <div
              className={tmUI(TM_UI.scroll, 'min-h-0 flex-1 overflow-y-auto p-1.5')}
              data-tm-ai-input-history-list=""
            >
              {inputHistory.map((text, index) => (
                <button
                  key={`${index}-${text.slice(0, 16)}`}
                  type="button"
                  title={text}
                  onClick={() => restoreFromHistory(text)}
                  className="group flex w-full min-w-0 items-start gap-2 rounded-md border border-transparent px-2 py-1.5 text-left transition-colors hover:border-[var(--color-border-light)] hover:bg-[var(--color-hover-bg)] focus-visible:outline-none focus-visible:shadow-[var(--shadow-focus-ring)]"
                  data-tm-ai-input-history-item={index}
                >
                  <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded bg-[var(--color-bg-muted)] text-[color:var(--color-text-muted)] transition-colors group-hover:text-[color:var(--color-accent)]">
                    <Clock3 className="h-3 w-3" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="line-clamp-2 break-words text-[length:var(--font-size-base)] leading-snug text-[color:var(--color-text-primary)]">
                      {text.replace(/\n/g, ' ↵ ')}
                    </span>
                  </span>
                  <CornerDownLeft className="mt-1 h-3.5 w-3.5 shrink-0 text-[color:var(--color-text-muted)] opacity-0 transition-opacity group-hover:opacity-100" aria-hidden="true" />
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {attachments.length > 0 ? (
        <div className="mb-2 flex min-w-0 flex-wrap items-center gap-1" data-tm-ai-attachments="">
          {attachments.map((item) => (
            <span key={item.id} className="relative inline-flex shrink-0">
              <img
                src={item.dataUrl}
                alt={item.name}
                title={item.name}
                className="h-10 w-10 rounded border border-[var(--color-border-light)] object-cover"
              />
              <button
                type="button"
                title={`移除图片：${item.name}`}
                aria-label={`移除图片：${item.name}`}
                onClick={() => removeAttachment(item.id)}
                className={tmUI(TM_UI.iconButton, 'absolute -right-1 -top-1 h-4 w-4 p-0')}
                data-tm-ai-attachment-remove={item.id}
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </span>
          ))}
          <span className="tm-hint shrink-0">{attachments.length}/{MAX_IMAGE_ATTACHMENTS}</span>
        </div>
      ) : null}

      {fileResources.length > 0 ? (
        <div className="mb-2 flex min-w-0 flex-wrap items-center gap-1" data-tm-ai-file-resources="">
          {fileResources.map((item) => (
            <span
              key={item.id}
              className="inline-flex min-w-0 max-w-full items-center gap-0.5"
              data-tm-ai-file-resource={item.id}
            >
              <span
                className={tmUI(TM_UI.chipButton, 'inline-flex max-w-[150px] min-w-0 items-center gap-1')}
                title={`${item.label}${item.mime ? ` · ${item.mime}` : ''}`}
              >
                <FileText className="h-3 w-3 shrink-0" />
                <span className="min-w-0 truncate">{item.label}</span>
              </span>
              <button
                type="button"
                title={`移除文件：${item.label}`}
                aria-label={`移除文件：${item.label}`}
                onClick={() => removeFileResource(item.id)}
                className={TM_UI.iconButton}
                data-tm-ai-file-resource-remove={item.id}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
          <span className="tm-hint shrink-0">{fileResources.length}/{MAX_FILE_RESOURCES}</span>
        </div>
      ) : null}

      <input
        ref={fileInputRef}
        type="file"
        aria-label="添加附件"
        accept={`image/png,image/jpeg,image/webp,image/gif,${TEXT_FILE_ACCEPT}`}
        multiple
        className="hidden"
        data-tm-ai-attachment-input=""
        onChange={(event) => {
          if (event.target.files) void acceptFiles(event.target.files)
          event.target.value = ''
        }}
      />

      <div className={TM_UI.composer}>
        <textarea
          ref={textareaRef}
          aria-label="向 AI 提问"
          data-tm-ai-composer=""
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onPaste={(event) => {
            // 直接粘贴截图 / 文件：剪贴板里的文件不进文本框，统一交给 acceptFiles 分流为资源。
            const files = Array.from(event.clipboardData?.files ?? [])
            if (files.length > 0) {
              event.preventDefault()
              void acceptFiles(files)
            }
          }}
          onKeyDown={(event) => {
            // 中文输入法选词时的 Enter 不能当成发送。
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              submit(value)
            }
          }}
          rows={1}
          placeholder={streaming ? '补充一句，纠正方向…' : '输入问题…'}
          className={tmUI(TM_UI.composerInput, TM_UI.scroll, fontClass)}
        />
        <div className={tmUI(TM_UI.composerFoot, 'relative')} data-tm-ai-composer-foot="">
          <div className="relative flex" ref={attachMenuRef} data-tm-ai-attach-menu-host="">
            <button
              type="button"
              title="添加内容（文件、引用、技能等）"
              aria-label="添加内容"
              aria-haspopup="menu"
              aria-expanded={showAttachMenu}
              onClick={() => { setShowAttachMenu((prev) => !prev); setShowModels(false); setShowHistory(false) }}
              className={showAttachMenu ? TM_UI.iconButtonActive : TM_UI.iconButton}
              data-tm-ai-attach-toggle=""
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
            {showAttachMenu && (
              <div
                role="menu"
                aria-label="选择添加内容"
                data-tm-ai-attach-menu=""
                className={tmUI(TM_UI.menu, TM_UI.scroll, TM_UI.aiModelMenu, 'absolute bottom-full left-0 mb-1 w-52 overflow-y-auto')}
              >
                <button
                  type="button"
                  role="menuitem"
                  data-tm-ai-attachment-add=""
                  onClick={() => {
                    setShowAttachMenu(false)
                    fileInputRef.current?.click()
                  }}
                  className={TM_UI.menuItem}
                >
                  <ImagePlus className="h-4 w-4 shrink-0" />
                  <span className="min-w-0 flex-1 text-left">
                    <span className="block truncate">添加文件</span>
                    <span className="tm-hint block truncate">图片 / 纯文本文件 · 也可粘贴或拖入</span>
                  </span>
                </button>
              </div>
            )}
          </div>
          <button
            ref={historyToggleRef}
            type="button"
            title="输入历史"
            aria-label="输入历史"
            aria-pressed={showHistory}
            aria-haspopup="dialog"
            onClick={() => {
              setShowHistory((prev) => !prev)
              setShowAttachMenu(false)
              setShowModels(false)
            }}
            className={showHistory ? TM_UI.iconButtonActive : TM_UI.iconButton}
            data-tm-ai-input-history-toggle=""
          >
            <History className="h-3.5 w-3.5" />
          </button>
          {contextMeter ? <div className="flex shrink-0 items-center" data-tm-ai-context-slot="">{contextMeter}</div> : null}
          <div className="ml-auto flex min-w-0" ref={modelPickerRef} data-tm-ai-model-picker-host="">
            <button
              type="button"
              title={`当前模型：${activeModel?.name ?? followModelName}（点击切换）`}
              aria-label="切换模型"
              aria-expanded={showModels}
              onClick={() => { setShowModels((prev) => !prev); setShowAttachMenu(false); setShowHistory(false) }}
              className={tmUI(TM_UI.pillButton, 'inline-flex h-6 min-w-0 items-center gap-1 px-1.5')}
              data-tm-ai-model-picker=""
            >
              <Bot className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 truncate">{activeModel?.name ?? followModelName}</span>
              <ChevronDown className="h-3 w-3 shrink-0" />
            </button>
            {showModels && (
              <div
                role="menu"
                aria-label="选择生效模型"
                data-tm-ai-model-menu=""
                className={tmUI(TM_UI.menu, TM_UI.scroll, TM_UI.aiModelMenu, 'absolute bottom-full right-0 mb-1 max-h-64 w-48 overflow-y-auto')}
              >
                <button
                  type="button"
                  role="menuitem"
                  data-tm-ai-model-option=""
                  data-active={sessionModelId === null ? 'true' : undefined}
                  onClick={() => { setSessionModelId(null); setShowModels(false) }}
                  className={TM_UI.menuItem}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">跟随 Agent / 全局默认</span>
                    <span className="tm-hint block truncate">{followModelName}</span>
                  </span>
                </button>
                {profiles.map((profile) => (
                  <button
                    key={profile.id}
                    type="button"
                    role="menuitem"
                    data-tm-ai-model-option={profile.id}
                    data-active={sessionModelId === profile.id ? 'true' : undefined}
                    onClick={() => { setSessionModelId(profile.id); setShowModels(false) }}
                    className={TM_UI.menuItem}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{profile.name}{profile.id === defaultModelId ? ' · 默认' : ''}</span>
                      <span className="tm-hint block truncate">{profile.model}{profile.hasKey ? '' : ' · 未配置 Key'}</span>
                    </span>
                  </button>
                ))}
                {profiles.length === 0 && (
                  <span className="tm-hint block px-2 py-1">尚未配置模型，请在「AI 设置 → AI 助手」新增</span>
                )}
              </div>
            )}
          </div>
          {streaming ? (
            <>
              <button type="button" onClick={onStop} className={TM_UI.button}>
                停止
              </button>
              <button
                type="button"
                onClick={() => submit(value)}
                disabled={!hasDraft || !canSend}
                title="任务进行中：这句话会在当前轮工具跑完后立刻送达，用来纠偏"
                className={tmUI(TM_UI.buttonPrimary, 'disabled:opacity-50')}
                data-tm-ai-steer=""
              >
                <Send className="mr-1 inline h-3.5 w-3.5" />插话
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => submit(value)}
              disabled={!hasDraft || !canSend}
              className={tmUI(TM_UI.buttonPrimary, 'disabled:opacity-50')}
              data-tm-ai-send=""
            >
              <Send className="mr-1 inline h-3.5 w-3.5" />发送
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
