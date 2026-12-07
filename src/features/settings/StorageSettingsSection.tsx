/**
 * 全局设置页「附件存储」分区。
 *
 * 只负责展示与提交草稿：非敏感配置写进工作区 `_config.json` 的 storage 段
 * （可随工作区同步），SecretId / SecretKey 单向交给主进程加密凭证库，
 * 读回来的永远只有 hasKey / mode / locked 状态，不含任何明文。
 *
 * 兼容契约（GUI 冒烟按这些属性定位，勿动）：
 *  - 根 `data-tm-storage-settings`；驱动标识 `data-tm-storage-driver="cos"`；
 *  - 输入 `#storage-bucket` / `#storage-region` / `#storage-secret-id` /
 *    `#storage-secret-key` / `#storage-key-prefix` / `#storage-passphrase` / `#storage-unlock`；
 *  - 按钮文字「测试连接」「保存并启用」「清除密钥」「解锁」。
 */
import { useCallback, useEffect, useState } from 'react'
import { Cloud, HardDrive } from 'lucide-react'
import { TM_UI, tmUI } from '@/shared/ui/controlStyles'
import { useWorkspaceStore } from '@/stores/workspaceStore'

const SECTION = 'mt-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-5'
const SECTION_TITLE = 'mb-1 flex items-center gap-2 text-[length:var(--font-size-lg)] font-medium text-[var(--color-text-primary)]'
const SECTION_HINT = 'mb-4 text-[length:var(--font-size-base)] leading-relaxed text-[var(--color-text-muted)]'
const ROW = 'flex items-center justify-between gap-4 border-b border-[var(--color-border-light)] py-3 last:border-b-0'
const LABEL = 'text-[length:var(--font-size-md)] text-[var(--color-text-primary)]'
const DESC = 'mt-0.5 text-[length:var(--font-size-sm)] text-[var(--color-text-muted)]'
const BTN = 'h-8 shrink-0 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-[length:var(--font-size-base)] text-[var(--color-text-primary)] cursor-pointer hover:bg-[var(--color-hover-bg)] disabled:cursor-not-allowed disabled:opacity-50'
const SEG_BTN = (active: boolean) =>
  `h-8 rounded-md border px-3 text-[length:var(--font-size-base)] cursor-pointer transition-colors ${active
    ? 'border-[var(--color-accent)] bg-[var(--color-accent-soft)] text-[var(--color-accent)]'
    : 'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text-secondary)] hover:bg-[var(--color-hover-bg)]'}`
const FIELD = 'flex flex-col gap-1.5 py-2'
const INPUT = 'w-full'
// 与 electron/services/storage/storage-config.js 的 REQUIRED_STORAGE_DRIVER 一致。
// 强制云策略下界面不再提供本地驱动入口，本地适配器代码仍完整保留。
const STORAGE_DRIVER = 'cos'

interface CredentialStatus {
  mode: 'device' | 'portable'
  hasCredentials: boolean
  locked: boolean
  portableAvailable: boolean
  source: string
  envFallback: boolean
}

interface StorageConfig {
  driver: string
  bucket: string
  region: string
  keyPrefix: string
  cacheEnabled: boolean
  stsUrl: string
  credentials: CredentialStatus
  ready: boolean
}

interface FormState {
  bucket: string
  region: string
  keyPrefix: string
  secretId: string
  secretKey: string
  passphrase: string
  credentialMode: 'device' | 'portable'
  cacheEnabled: boolean
}

const EMPTY_FORM: FormState = {
  bucket: '', region: '', keyPrefix: '', secretId: '', secretKey: '', passphrase: '',
  credentialMode: 'device', cacheEnabled: true,
}

function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  return window.electronAPI!.invoke(channel, ...args) as Promise<T>
}

function formFromConfig(config: StorageConfig): FormState {
  return {
    bucket: config.bucket,
    region: config.region,
    keyPrefix: config.keyPrefix,
    secretId: '',
    secretKey: '',
    passphrase: '',
    credentialMode: config.credentials.mode,
    cacheEnabled: config.cacheEnabled,
  }
}

export default function StorageSettingsSection() {
  const currentWorkDir = useWorkspaceStore((state) => state.currentWorkDir)
  const [config, setConfig] = useState<StorageConfig | null>(null)
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [unlockValue, setUnlockValue] = useState('')
  const [busy, setBusy] = useState('')
  const [message, setMessage] = useState('')
  const [isError, setIsError] = useState(false)

  const load = useCallback(async () => {
    try {
      const next = await invoke<StorageConfig>('storage:config:get')
      setConfig(next)
      setForm(formFromConfig(next))
    } catch (error) {
      setIsError(true)
      setMessage(error instanceof Error ? error.message : String(error))
    }
  }, [])

  // 微任务里拉取，避免 effect 主体同步 setState 造成级联渲染。
  useEffect(() => { void Promise.resolve().then(load) }, [load, currentWorkDir])

  const report = (text: string, error = false) => {
    setMessage(text)
    setIsError(error)
  }

  const patch = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((prev) => ({ ...prev, [key]: value }))

  const credentials = config?.credentials
  const hasKey = Boolean(credentials?.hasCredentials)
  const draftKey = Boolean(form.secretId.trim() && form.secretKey.trim())
  const canEnableCos = hasKey || draftKey || Boolean(config?.stsUrl) || Boolean(credentials?.envFallback)
  const needPassphrase = form.credentialMode === 'portable'
    && !credentials?.portableAvailable && !form.passphrase.trim()

  const save = async () => {
    if (STORAGE_DRIVER === 'cos' && !canEnableCos) {
      report('必须先配置 COS 密钥才能启用 COS 存储', true)
      return
    }
    if (STORAGE_DRIVER === 'cos' && !hasKey && !config?.stsUrl && !credentials?.envFallback && !draftKey) {
      report('必须先配置 COS 密钥才能启用 COS 存储', true)
      return
    }
    if (STORAGE_DRIVER === 'cos' && needPassphrase) {
      report('随工作区同步需要设置同步口令', true)
      return
    }
    setBusy('save')
    try {
      const next = await invoke<StorageConfig>('storage:config:save', {
        driver: STORAGE_DRIVER,
        bucket: form.bucket,
        region: form.region,
        keyPrefix: form.keyPrefix,
        cacheEnabled: form.cacheEnabled,
        legacyEnabled: false,
        credentialMode: form.credentialMode,
        secretId: form.secretId,
        secretKey: form.secretKey,
        passphrase: form.passphrase,
      })
      setConfig(next)
      setForm(formFromConfig(next))
      report('已启用腾讯云 COS 存储，上传附件必须先配置 COS 密钥')
    } catch (error) {
      report(error instanceof Error ? error.message : String(error), true)
    } finally {
      setBusy('')
    }
  }

  const test = async () => {
    if (!form.bucket.trim() || !form.region.trim()) {
      report('请先填写 Bucket 与 Region', true)
      return
    }
    if (!hasKey && !draftKey && !config?.stsUrl) {
      report('请先填写 COS 密钥', true)
      return
    }
    setBusy('test')
    try {
      const result = await invoke<{ checks: string[] }>('storage:test', {
        bucket: form.bucket,
        region: form.region,
        keyPrefix: form.keyPrefix,
        secretId: form.secretId,
        secretKey: form.secretKey,
      })
      report(`连接成功：${result.checks.join(' / ')}`)
    } catch (error) {
      report(`连接失败：${error instanceof Error ? error.message : String(error)}`, true)
    } finally {
      setBusy('')
    }
  }

  const clear = async () => {
    setBusy('clear')
    try {
      const next = await invoke<StorageConfig>('storage:credentials:clear')
      setConfig(next)
      setForm(formFromConfig(next))
      report('密钥已清除，重新配置前无法上传附件')
    } catch (error) {
      report(error instanceof Error ? error.message : String(error), true)
    } finally {
      setBusy('')
    }
  }

  const unlock = async () => {
    setBusy('unlock')
    try {
      const next = await invoke<StorageConfig>('storage:credentials:unlock', unlockValue)
      setConfig(next)
      setForm(formFromConfig(next))
      setUnlockValue('')
      report('凭证包已解锁，本机之后打开会自动解锁')
    } catch (error) {
      report(error instanceof Error ? error.message : String(error), true)
    } finally {
      setBusy('')
    }
  }

  const statusText = !config ? '读取中'
    : config.ready ? '腾讯云 COS' : '未配置 COS 密钥 · 无法上传附件'

  return (
    <div className={SECTION} data-tm-storage-settings="">
      <h2 className={SECTION_TITLE}><Cloud className="h-4 w-4 text-[var(--color-accent)]" />附件存储</h2>
      <p className={SECTION_HINT}>
        附件统一存储在腾讯云 COS，必须先配置密钥才能上传。密钥经系统加密后保存在本机，
        或用一个同步口令加密后随工作区同步；明文密钥不会写进工作区配置、日志或环境变量。
      </p>

      <div className={ROW}>
        <div>
          <div className={LABEL}>当前存储</div>
          <div className={DESC} data-tm-storage-status="">
            {statusText}
            {credentials?.locked ? ' · 凭证包需解锁'
              : hasKey ? (credentials?.mode === 'portable' ? ' · 密钥随工作区同步' : ' · 密钥仅本机')
                : ' · 未配置密钥'}
          </div>
        </div>
        <div className="flex shrink-0 gap-1.5">
          <span aria-pressed={true} data-tm-storage-driver="cos"
            className="inline-flex h-8 items-center rounded-md border border-[var(--color-accent)] bg-[var(--color-accent-soft)] px-3 text-[length:var(--font-size-base)] text-[var(--color-accent)]">
            腾讯云 COS（必需）
          </span>
        </div>
      </div>

      {credentials?.locked && (
        <div className="py-3">
          <div className={LABEL}>解锁随工作区同步的凭证包</div>
          <div className={DESC}>新机器首次打开输入一次同步口令，之后本机会自动解锁。</div>
          <div className="mt-2 flex gap-2">
            <input id="storage-unlock" type="password" autoComplete="off" value={unlockValue}
              onChange={(event) => setUnlockValue(event.target.value)} placeholder="同步口令"
              className={tmUI(TM_UI.input, INPUT)} />
            <button type="button" disabled={!unlockValue.trim() || busy !== ''} onClick={() => void unlock()} className={BTN}>解锁</button>
          </div>
        </div>
      )}

      {STORAGE_DRIVER === 'cos' && (
        <div className="mt-3">
          <div className="grid grid-cols-2 gap-x-3">
            <div className={FIELD}>
              <label className="tm-label" htmlFor="storage-bucket">Bucket 名称</label>
              <input id="storage-bucket" type="text" spellCheck={false} value={form.bucket}
                onChange={(event) => patch('bucket', event.target.value)} placeholder="topomind-1253409625"
                className={tmUI(TM_UI.input, INPUT)} />
            </div>
            <div className={FIELD}>
              <label className="tm-label" htmlFor="storage-region">所属地域</label>
              <input id="storage-region" type="text" spellCheck={false} value={form.region}
                onChange={(event) => patch('region', event.target.value)} placeholder="ap-beijing"
                className={tmUI(TM_UI.input, INPUT)} />
            </div>
            <div className={FIELD}>
              <label className="tm-label" htmlFor="storage-secret-id">SecretId</label>
              <input id="storage-secret-id" type="password" autoComplete="off" value={form.secretId}
                onChange={(event) => patch('secretId', event.target.value)}
                placeholder={hasKey ? '已配置 · 留空表示保持不变' : '输入 SecretId'}
                className={tmUI(TM_UI.input, INPUT)} />
            </div>
            <div className={FIELD}>
              <label className="tm-label" htmlFor="storage-secret-key">SecretKey</label>
              <input id="storage-secret-key" type="password" autoComplete="off" value={form.secretKey}
                onChange={(event) => patch('secretKey', event.target.value)}
                placeholder={hasKey ? '已配置 · 留空表示保持不变' : '输入 SecretKey'}
                className={tmUI(TM_UI.input, INPUT)} />
            </div>
          </div>
          <div className={FIELD}>
            <label className="tm-label" htmlFor="storage-key-prefix">对象路径前缀（可选）</label>
            <input id="storage-key-prefix" type="text" spellCheck={false} value={form.keyPrefix}
              onChange={(event) => patch('keyPrefix', event.target.value)} placeholder="例如 topomind"
              className={tmUI(TM_UI.input, INPUT)} />
            <span className="tm-hint">同一存储桶下隔离不同用途的文件；留空则直接写在桶根目录。</span>
          </div>

          <div className="py-3">
            <div className={LABEL}>密钥保存位置</div>
            <div className={DESC}>
              仅本机最安全；随工作区同步适合多设备，加密后的凭证包会跟着工作区分发，新机器输入一次同步口令即可。
            </div>
            <div className="mt-2 flex gap-1.5">
              <button type="button" aria-pressed={form.credentialMode === 'device'} data-tm-storage-mode="device"
                onClick={() => patch('credentialMode', 'device')} className={SEG_BTN(form.credentialMode === 'device')}>
                <HardDrive className="mr-1 inline h-3.5 w-3.5" />仅本机
              </button>
              <button type="button" aria-pressed={form.credentialMode === 'portable'} data-tm-storage-mode="portable"
                onClick={() => patch('credentialMode', 'portable')} className={SEG_BTN(form.credentialMode === 'portable')}>
                <Cloud className="mr-1 inline h-3.5 w-3.5" />随工作区同步
              </button>
            </div>
          </div>
          {form.credentialMode === 'portable' && (
            <div className={FIELD}>
              <label className="tm-label" htmlFor="storage-passphrase">同步口令</label>
              <input id="storage-passphrase" type="password" autoComplete="off" value={form.passphrase}
                onChange={(event) => patch('passphrase', event.target.value)}
                placeholder={credentials?.portableAvailable ? '已设置 · 留空表示保持不变' : '设置一个用于加密凭证包的口令'}
                className={tmUI(TM_UI.input, INPUT)} />
              <span className="tm-hint">口令只在本机加密缓存，不会写进工作区；口令丢失需要重新填写密钥。</span>
            </div>
          )}

          <div className={ROW}>
            <div>
              <div className={LABEL}>本地回源缓存</div>
              <div className={DESC}>云端附件在本机留一份缓存，断网也能看已打开过的图片</div>
            </div>
            <input type="checkbox" aria-label="本地回源缓存" checked={form.cacheEnabled}
              onChange={(event) => patch('cacheEnabled', event.target.checked)} className="h-4 w-4 cursor-pointer" />
          </div>
          <div className={ROW}>
            <div>
              <div className={LABEL}>全量云端同步</div>
              <div className={DESC}>存量与新上传的附件统一存于 COS，本地只保留回源缓存</div>
            </div>
          </div>
          {!canEnableCos && (
            <div className="mt-2 text-[length:var(--font-size-sm)] text-[var(--color-danger, var(--color-accent))]">
              必须先填写 SecretId 与 SecretKey，才能启用 COS 存储。
            </div>
          )}
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy !== '' || (STORAGE_DRIVER === 'cos' && !canEnableCos)}
          onClick={() => void save()} className={BTN}>{busy === 'save' ? '保存中…' : '保存并启用'}</button>
        {STORAGE_DRIVER === 'cos' && (
          <button type="button" disabled={busy !== ''} onClick={() => void test()} className={BTN}>
            {busy === 'test' ? '测试中…' : '测试连接'}
          </button>
        )}
        <button type="button" disabled={busy !== '' || !hasKey} onClick={() => void clear()} className={BTN}>清除密钥</button>
      </div>
      {message && (
        <div className={`mt-3 text-[length:var(--font-size-sm)] ${isError ? 'text-[var(--color-danger, var(--color-accent))]' : 'text-[var(--color-text-muted)]'}`}
          data-tm-storage-message={isError ? 'error' : 'ok'}>{message}</div>
      )}
    </div>
  )
}
