<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch, nextTick, markRaw } from 'vue'
import { Upload } from 'lucide-vue-next'
import { type ImportResult, type StandardRecord } from '../domain/import'
import { VERSION as PDF_ENGINE_VERSION, normalizeOwnAccount } from '../vendor/bank_pdf_browser/core.mjs'
import { useLedgerStore } from '../stores/ledger'

type PdfEntry = {
  id: number
  file: File
  password: string
  account: string
  needsAccount: boolean
  needsPassword: boolean | 'unknown' | null
  state: string
  detail: string
  parsed: number
  unparsed: number
  sourceHash?: string
  cached?: { rows: unknown[]; report: PdfReport; requiresReview: boolean }
}
type PdfReport = {
  files: {
    file: string
    status: string
    parsed?: number
    unparsed?: number
    error?: string
    account?: string
    account_status?: string
  }[]
  summary: { exported: number; duplicate_files: number; failed_files: number }
  issues?: unknown[]
}
type PdfResult = {
  sources?: {
    id: number
    sourceHash: string
    name: string
    records: StandardRecord[]
    requiresReview: boolean
  }[]
  cachedResults?: {
    id: number
    sourceHash: string
    result: { rows: unknown[]; report: PdfReport; requiresReview: boolean }
  }[]
  standardRows?: StandardRecord[]
  rows?: unknown[]
  xlsx: Uint8Array | null
  report: PdfReport
  requiresReview: boolean
}
type PdfMessage = {
  type: string
  id?: number
  requestId?: number
  needsPassword?: boolean
  percent?: number
  text?: string
  progress?: { index: number; name: string; stage: string; page: number; pages: number }
  result?: PdfResult
  bytes?: Uint8Array
  error?: string
}

const emit = defineEmits<{ reset: [] }>()
const props = defineProps<{
  importError?: string
  onImport: (records: StandardRecord[], sourceHash: string, sourceName?: string) => Promise<ImportResult>
}>()
const store = useLedgerStore()
const entries = ref<PdfEntry[]>([])
const importing = ref(false),
  importOutcome = ref<ImportResult | null>(null)
const busy = ref(false)
const dragging = ref(false)
const autoImport = ref(false)
const reviewConfirmed = ref(false)
const result = ref<PdfResult | null>(null)
const message = ref('')
const progressText = ref('')
const progressPercent = ref(0)
const tally = ref({ ok: 0, failed: 0, review: 0, duplicate: 0, unknown: 0 })
let serial = 0,
  sourceEpoch = 0,
  workerRequestId = 0
let pdfWorker: Worker | null = null
let probeTimer: ReturnType<typeof setTimeout> | null = null
let convertTimer: ReturnType<typeof setTimeout> | null = null
let exportTimer: ReturnType<typeof setTimeout> | null = null
let activeConversion: { requestId: number; batch: PdfEntry[]; outcomes: Map<number, string> } | null = null
let activeExport: { requestId: number; current: PdfResult; epoch: number } | null = null
const engineStatus = ref<'loading' | 'ready' | 'error'>('loading')
const engineProgressText = ref('引擎加载中…')

function clearPendingProbes(detail = '密码预检未完成；可直接转换，遇到加密文件时再输入密码') {
  if (probeTimer) clearTimeout(probeTimer)
  probeTimer = null
  for (const entry of entries.value.filter((item) => item.needsPassword === null)) {
    entry.needsPassword = 'unknown'
    entry.detail = detail
  }
}
function stopWorker(nextStatus: 'loading' | 'error' = 'loading') {
  clearPendingProbes()
  if (convertTimer) clearTimeout(convertTimer)
  convertTimer = null
  if (exportTimer) clearTimeout(exportTimer)
  exportTimer = null
  pdfWorker?.terminate()
  pdfWorker = null
  activeConversion = null
  activeExport = null
  busy.value = false
  exportingXlsx.value = false
  engineStatus.value = nextStatus
  if (nextStatus === 'loading') engineProgressText.value = '引擎待初始化'
}
const stages: Record<string, string> = {
  reading: '读取文件',
  extracting: '提取页面',
  normalizing: '整理流水',
  ok: '转换成功',
  review: '需要核对',
  no_transactions: '未提取到交易',
  duplicate: '重复文件，已跳过',
  password_required: '需要打开密码',
  wrong_password: '密码错误',
  failed: '转换失败',
}
function resetResult() {
  stopExport()
  emit('reset')
  result.value = null
  sourceEpoch++
  importOutcome.value = null
  reviewConfirmed.value = false
  tally.value = { ok: 0, failed: 0, review: 0, duplicate: 0, unknown: 0 }
}
function ensurePdfWorker(): Worker {
  if (pdfWorker) return pdfWorker
  engineStatus.value = 'loading'
  engineProgressText.value = '引擎加载中…'
  const worker = new Worker(new URL('../workers/bank-pdf.worker.ts', import.meta.url), { type: 'module' })
  pdfWorker = worker
  worker.onmessage = (event: MessageEvent<PdfMessage>) => {
    if (pdfWorker !== worker) return
    const data = event.data
    if (data.type === 'engine_progress') {
      engineStatus.value = 'loading'
      if (data.text) engineProgressText.value = data.text
      return
    }
    if (data.type === 'ready') {
      engineStatus.value = 'ready'
      engineProgressText.value = '引擎就绪'
      if (!activeConversion) {
        let reprobed = false
        for (const entry of entries.value) {
          if (entry.needsPassword === 'unknown') {
            entry.needsPassword = null
            entry.detail = '正在检查密码要求…'
            try {
              worker.postMessage({ type: 'probe', id: entry.id, file: entry.file })
              reprobed = true
            } catch {
              entry.needsPassword = 'unknown'
              entry.detail = '无法预检，转换时再次检查'
            }
          }
        }
        if (reprobed && !probeTimer) probeTimer = setTimeout(() => clearPendingProbes(), 90000)
      }
      return
    }
    if (data.type === 'init_error') {
      engineProgressText.value = '引擎加载失败'
      clearPendingProbes('PDF 解析引擎加载失败，请点击重试')
      message.value = data.error || 'PDF 解析模块加载失败，请点击重试。'
      stopWorker('error')
      return
    }
    if (data.type === 'probe_result' || data.type === 'probe_error') {
      engineStatus.value = 'ready'
      const entry = entries.value.find((item) => item.id === data.id)
      if (!entry) return
      if (data.type === 'probe_result') {
        entry.needsPassword = Boolean(data.needsPassword)
        entry.detail = entry.needsPassword ? '需要打开密码，请填写' : '无需密码'
      } else {
        entry.needsPassword = 'unknown'
        entry.detail = '无法预检，转换时再次检查'
      }
      if (!entries.value.some((item) => item.needsPassword === null) && probeTimer) {
        clearTimeout(probeTimer)
        probeTimer = null
      }
      return
    }
    if (
      data.type === 'progress' &&
      data.progress &&
      activeConversion &&
      (data.requestId === undefined || data.requestId === activeConversion.requestId)
    ) {
      engineStatus.value = 'ready'
      armConversionTimeout(worker)
      const { batch, outcomes } = activeConversion
      const progress = data.progress
      const entry = batch[progress.index]
      if (entry) {
        outcomes.set(entry.id, progress.stage)
        entry.state = progress.stage
        entry.detail =
          progress.stage === 'wrong_password'
            ? '密码错误，请重新输入'
            : stages[progress.stage] || progress.stage
        if (progress.stage === 'wrong_password' || progress.stage === 'password_required')
          entry.needsPassword = true
      }
      progressText.value = `${progress.index + 1}/${batch.length} 份 · ${progress.name}：${stages[progress.stage] || progress.stage}${progress.pages ? ` ${progress.page}/${progress.pages}` : ''}`
      progressPercent.value = progress.pages
        ? Math.round(((progress.index + progress.page / progress.pages) / batch.length) * 100)
        : 0
      return
    }
    if (
      data.type === 'result' &&
      data.result &&
      activeConversion &&
      (data.requestId === undefined || data.requestId === activeConversion.requestId)
    ) {
      engineStatus.value = 'ready'
      const { batch, outcomes } = activeConversion
      finishResult(batch, outcomes, data.result)
      return
    }
    if (
      data.type === 'xlsx' &&
      data.bytes &&
      activeExport &&
      (data.requestId === undefined || data.requestId === activeExport.requestId)
    ) {
      const { current, epoch } = activeExport
      stopExport()
      if (epoch === sourceEpoch) {
        current.xlsx = data.bytes
        download(
          data.bytes,
          '银行流水总表.xlsx',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        )
      }
      return
    }
    if (data.type === 'error' || data.type === 'cancelled') {
      if (activeConversion && (data.requestId === undefined || data.requestId === activeConversion.requestId)) {
        stopConversion()
        message.value = data.error || '转换未完成，请重试。'
      } else if (activeExport && (data.requestId === undefined || data.requestId === activeExport.requestId)) {
        stopExport()
        message.value = data.error || 'XLSX生成失败，可重试'
      }
    }
  }
  worker.onerror = () => {
    if (pdfWorker !== worker) return
    engineProgressText.value = '引擎异常'
    clearPendingProbes('PDF 解析引擎异常，转换时将重试')
    if (activeConversion) message.value = 'PDF Worker 或 WASM 加载失败，请检查依赖或重试。'
    else if (activeExport) message.value = 'XLSX导出线程失败，可重试'
    stopWorker('error')
  }
  worker.onmessageerror = () => {
    if (pdfWorker !== worker) return
    if (activeConversion) {
      stopConversion()
      message.value = 'PDF返回数据无法读取，请重试'
    } else if (activeExport) {
      stopExport()
      message.value = 'XLSX返回数据无法读取，请重试'
    }
  }
  worker.postMessage({ type: 'warmup' })
  return worker
}
function addFiles(files: FileList | File[]) {
  if (busy.value || importing.value) return
  const incoming = Array.from(files)
  const pdfs = incoming.filter((file) => /\.pdf$/i.test(file.name) || file.type === 'application/pdf')
  if (pdfs.length) resetResult()
  for (const file of pdfs) {
    const entry: PdfEntry = {
      id: ++serial,
      file,
      password: '',
      account: '',
      needsAccount: false,
      needsPassword: null,
      state: '',
      detail: '正在检查密码要求…',
      parsed: 0,
      unparsed: 0,
    }
    entries.value.push(entry)
    try {
      ensurePdfWorker().postMessage({ type: 'probe', id: entry.id, file })
    } catch {
      entry.needsPassword = 'unknown'
      entry.detail = '无法预检，转换时再次检查'
    }
  }
  if (entries.value.some((entry) => entry.needsPassword === null) && !probeTimer)
    probeTimer = setTimeout(() => clearPendingProbes(), 90000)
  message.value =
    incoming.length > pdfs.length
      ? '已忽略非 PDF 文件；其他文件已追加。'
      : pdfs.length
        ? '文件已追加，已填写的密码保持不变。'
        : '请选择 PDF 文件。'
}
function selectFiles(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.files) addFiles(input.files)
  input.value = ''
}
function dropFiles(event: DragEvent) {
  dragging.value = false
  if (event.dataTransfer?.files) addFiles(event.dataTransfer.files)
}
function removeFile(id: number) {
  if (busy.value || importing.value) return
  const entry = entries.value.find((item) => item.id === id)
  if (entry) {
    entry.password = ''
    entry.account = ''
  }
  entries.value = entries.value.filter((item) => item.id !== id)
  resetResult()
}
function clearFiles() {
  if (busy.value || importing.value) return
  for (const entry of entries.value) {
    entry.password = ''
    entry.account = ''
  }
  entries.value = []
  clearPendingProbes()
  resetResult()
  message.value = '文件列表已清空。'
}
function stopConversion(terminate = false) {
  if (convertTimer) clearTimeout(convertTimer)
  convertTimer = null
  activeConversion = null
  busy.value = false
  if (terminate) stopWorker()
}
function armConversionTimeout(worker: Worker) {
  if (convertTimer) clearTimeout(convertTimer)
  convertTimer = setTimeout(() => {
    if (pdfWorker !== worker || !activeConversion) return
    stopConversion(true)
    message.value = `PDF 转换超过 120 秒没有进度（${progressText.value || '模块初始化'}）。请重新转换；若仍失败，请提供浏览器控制台错误及脱敏样本。`
  }, 120000)
}
function cancelConversion() {
  stopConversion(true)
  resetResult()
  message.value = '转换已取消，可重新填写密码后再试。'
}
function finishResult(batch: PdfEntry[], outcomes: Map<number, string>, converted: PdfResult) {
  for (const cache of converted.cachedResults ?? []) {
    const entry = entries.value.find((entry) => entry.id === cache.id)
    if (entry) {
      entry.cached = markRaw(cache.result)
      entry.sourceHash = cache.sourceHash
    }
  }
  result.value = converted
  const counts = { ok: 0, failed: 0, review: 0, duplicate: 0, unknown: 0 }
  let fileIndex = 0
  for (const entry of batch) {
    const stage = outcomes.get(entry.id)
    const report = stage === 'duplicate' ? null : converted.report.files[fileIndex++]
    const state = stage === 'duplicate' ? 'duplicate' : (report?.status ?? stage ?? 'unknown')
    entry.state = state
    entry.parsed = report?.parsed ?? 0
    entry.unparsed = report?.unparsed ?? 0
    const accountNeedsInput =
      report?.account_status === 'missing' ||
      report?.account_status === 'masked' ||
      report?.account_status === 'manual_mismatch'
    entry.needsAccount = accountNeedsInput
    entry.detail =
      state === 'review'
        ? accountNeedsInput
          ? `已提取 ${entry.parsed} 笔，缺少完整本方卡号/账号，请补充后重新转换`
          : `已提取 ${entry.parsed} 笔，异常 ${entry.unparsed} 条；请核对`
        : state === 'ok'
          ? `转换成功 · ${entry.parsed} 笔${report?.account ? ` · ${report.account}` : ''}`
          : state === 'duplicate'
            ? '重复文件，已跳过'
            : state === 'wrong_password'
              ? '密码错误，请重新输入'
              : state === 'password_required'
                ? '缺少密码，请填写后重试'
                : report?.error || stages[state] || '状态未知，请查看报告'
    if (state === 'ok' || state === 'review' || state === 'duplicate') counts[state]++
    else if (['failed', 'no_transactions', 'password_required', 'wrong_password'].includes(state))
      counts.failed++
    else counts.unknown++
    if (['ok', 'review', 'duplicate'].includes(state)) entry.password = ''
    if (state === 'wrong_password' || state === 'password_required') entry.needsPassword = true
  }
  tally.value = counts
  progressPercent.value = 100
  message.value = converted.requiresReview
    ? '部分文件失败或存在解析异常。XLSX 仅包含已提取结果；请下载检查报告并确认后再入库。'
    : `转换完成，共提取 ${converted.report.summary.exported} 笔。`
  stopConversion()
  if (autoImport.value && !converted.requiresReview && converted.sources?.length && store.mode !== 'demo')
    sendToDatabase()
}
function startConversion() {
  if (busy.value || !entries.value.length) return
  const invalidAccount = entries.value.find((entry) => {
    const raw = entry.account.trim()
    return raw && !/^\d{8,30}$/.test(normalizeOwnAccount(raw))
  })
  if (invalidAccount) {
    invalidAccount.detail = '请输入 8–30 位完整数字卡号/账号，不能使用尾号、掩码或别名'
    message.value = invalidAccount.detail
    void nextTick(() => {
      const input = document.getElementById(`pdf-account-${invalidAccount.id}`)
      input?.scrollIntoView({ block: 'center' })
      input?.focus()
    })
    return
  }
  const missing = entries.value.filter(
    (entry) => entry.needsPassword === true && !entry.password && !entry.cached,
  )
  if (missing.length) {
    for (const entry of missing) entry.detail = '缺少密码：请填写后再转换'
    message.value = `有 ${missing.length} 份加密 PDF 尚未填写密码。`
    void nextTick(() => {
      const input = document.getElementById(`pdf-password-${missing[0]!.id}`)
      input?.scrollIntoView({ block: 'center' })
      input?.focus()
    })
    return
  }
  resetResult()
  message.value = ''
  const batch = [...entries.value]
  const outcomes = new Map<number, string>()
  let worker: Worker
  try {
    worker = ensurePdfWorker()
  } catch {
    message.value = '无法启动 PDF Worker，请检查依赖是否安装。'
    return
  }
  const requestId = ++workerRequestId
  activeConversion = { requestId, batch, outcomes }
  busy.value = true
  progressText.value =
    engineStatus.value === 'ready' ? '正在读取 PDF 文件…' : '正在加载 PDF 解析引擎（首次约 10 MB）…'
  progressPercent.value = 0
  armConversionTimeout(worker)
  try {
    worker.postMessage({
      type: 'convertCached',
      requestId,
      id: 1,
      inputs: batch.map((entry) => ({
        id: entry.id,
        file: entry.file,
        password: entry.password || undefined,
        account: entry.account.trim() || undefined,
        sourceHash: entry.sourceHash,
        cached: entry.cached ? entry.cached : undefined,
      })),
    })
  } catch {
    stopConversion()
    message.value = '无法提交转换任务，请重试。'
  }
}
function download(bytes: Uint8Array, name: string, mime: string) {
  const buffer = bytes.slice().buffer as ArrayBuffer
  const url = URL.createObjectURL(new Blob([buffer], { type: mime }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
const exportingXlsx = ref(false)
function stopExport() {
  if (exportTimer) clearTimeout(exportTimer)
  exportTimer = null
  activeExport = null
  exportingXlsx.value = false
}
function downloadXlsx() {
  const current = result.value
  if (!current || exportingXlsx.value) return
  const deliver = (bytes: Uint8Array) =>
    download(bytes, '银行流水总表.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  if (current.xlsx) {
    deliver(current.xlsx)
    return
  }
  const epoch = sourceEpoch
  exportingXlsx.value = true
  try {
    const worker = ensurePdfWorker()
    const requestId = ++workerRequestId
    activeExport = { requestId, current, epoch }
    exportTimer = setTimeout(() => {
      message.value = 'XLSX生成超时，可重试'
      stopExport()
    }, 60000)
    worker.postMessage({
      type: 'export_xlsx',
      requestId,
      rows: (current.cachedResults ?? []).map((cache) => cache.result.rows),
    })
  } catch {
    message.value = '无法启动XLSX生成'
    stopExport()
  }
}
function downloadReport() {
  if (result.value)
    download(
      new TextEncoder().encode(JSON.stringify(result.value.report, null, 2)),
      'PDF流水检查报告.json',
      'application/json',
    )
}
async function sendToDatabase() {
  if (
    !result.value?.sources?.length ||
    store.mode === 'demo' ||
    importing.value ||
    importOutcome.value?.status === 'success'
  )
    return
  if (result.value.requiresReview && !reviewConfirmed.value) {
    message.value = '请先查看报告并确认导入成功提取的来源'
    return
  }
  const epoch = sourceEpoch,
    scope = store.sessionVersion,
    sources = result.value.sources
  importing.value = true
  const total: ImportResult = { status: 'success', added: 0, duplicate: 0, skipped: 0, error: 0, message: '' }
  try {
    for (const source of sources) {
      if (epoch !== sourceEpoch || scope !== store.sessionVersion) {
        total.status = 'cancelled'
        total.message = '账本或文件任务已变化，剩余来源未提交'
        break
      }
      const entry = entries.value.find((entry) => entry.id === source.id)
      if (entry?.state === 'imported') continue
      if (entry) entry.detail = '结构化预检/等待确认/入库中…'
      const outcome = await props.onImport(source.records, source.sourceHash, source.name)
      if (epoch !== sourceEpoch || scope !== store.sessionVersion) {
        total.status = 'cancelled'
        break
      }
      total.added += outcome.added
      total.duplicate += outcome.duplicate
      total.skipped += outcome.skipped
      total.error += outcome.error
      if (entry) {
        entry.detail = outcome.message
        if (outcome.status === 'success') entry.state = 'imported'
      }
      if (outcome.status !== 'success') {
        total.status = outcome.status
        break
      }
    }
    total.message = `本次新增${total.added}笔，重复${total.duplicate}笔，跳过${total.skipped}行，错误${total.error}行；${total.status === 'success' ? '所选成功来源处理完成' : '仍有取消/失败来源，可重试未完成文件'}`
    importOutcome.value = total
    message.value = total.message
  } catch (error) {
    message.value = error instanceof Error ? error.message : '来源入库失败'
    importOutcome.value = { ...total, status: 'failed', message: message.value }
  } finally {
    importing.value = false
  }
}
function clearPasswords() {
  for (const entry of entries.value) entry.password = ''
}
defineExpose({ clearPasswords })
onMounted(() => {
  try {
    ensurePdfWorker()
  } catch {
    engineStatus.value = 'error'
  }
})
watch(
  () => store.sessionVersion,
  () => {
    stopWorker()
    clearPasswords()
    resetResult()
  },
)
onBeforeUnmount(() => {
  stopWorker()
  for (const entry of entries.value) {
    entry.password = ''
    entry.account = ''
  }
})
</script>

<template>
  <section class="panel pdf-import-panel">
    <div class="section-heading">
      <div>
        <span class="eyebrow">PDF IMPORT</span>
        <h2>PDF 银行流水一站式导入</h2>
        <p>在浏览器本地转换 PDF，再进入现有财务数据库预检；原文件和密码不会上传。</p>
      </div>
      <span class="step-indicator">
        v{{ PDF_ENGINE_VERSION }} ·
        {{
          engineStatus === 'ready'
            ? '引擎就绪'
            : engineStatus === 'error'
              ? '引擎异常'
              : engineProgressText
        }}
        <button
          v-if="engineStatus === 'error'"
          class="text-button"
          type="button"
          style="margin-left: 6px; padding: 0"
          @click="ensurePdfWorker()"
        >
          重试
        </button>
      </span>
    </div>
    <div v-if="store.mode === 'demo'" class="notice">
      演示模式可转换和下载；入库前请切换为本地账本或云账本。
    </div>
    <div
      class="upload-zone pdf-drop-zone"
      :class="{ 'is-dragging': dragging }"
      @dragenter.prevent="dragging = true"
      @dragover.prevent="dragging = true"
      @dragleave.self="dragging = false"
      @drop.prevent="dropFiles"
    >
      <div class="upload-symbol">PDF</div>
      <h3>拖入多份 PDF，或多次选择追加</h3>
      <p>每份最多 50 MiB、1000 页；加密文件会单独提示密码。</p>
      <label class="file-button" :class="{ 'is-disabled': busy || importing }">
        <Upload :size="15" />
        选择 PDF 文件
        <input
          aria-label="选择 PDF 文件"
          type="file"
          accept=".pdf,application/pdf"
          multiple
          :disabled="busy || importing"
          @change="selectFiles"
        />
      </label>
    </div>
    <div v-if="entries.length" class="pdf-queue">
      <div v-for="entry in entries" :key="entry.id" class="pdf-entry">
        <div class="pdf-entry-main">
          <strong>{{ store.ledger.settings.privacy ? '••••.pdf' : entry.file.name }}</strong>
          <small>{{ (entry.file.size / 1048576).toFixed(1) }} MiB</small>
          <span
            :class="{ 'error-text': ['wrong_password', 'password_required', 'failed'].includes(entry.state) }"
            role="status"
            >{{ entry.detail }}</span
          >
        </div>
        <input
          v-if="entry.needsPassword !== false"
          :id="`pdf-password-${entry.id}`"
          v-model="entry.password"
          type="password"
          autocomplete="off"
          :aria-label="`${entry.file.name} 的打开密码`"
          :placeholder="entry.needsPassword === true ? '必填：PDF 打开密码' : '如有需要，输入密码'"
          :disabled="busy || importing"
        />
        <input
          v-if="entry.needsAccount"
          :id="`pdf-account-${entry.id}`"
          v-model="entry.account"
          type="text"
          inputmode="numeric"
          autocomplete="off"
          :aria-label="`${entry.file.name} 的完整卡号或账号`"
          placeholder="补充 8–30 位完整卡号/账号"
          :disabled="busy || importing"
          @input="entry.cached = undefined"
        />
        <button class="ghost" type="button" :disabled="busy || importing" @click="removeFile(entry.id)">
          移除
        </button>
      </div>
    </div>
    <div class="pdf-actions button-row">
      <button
        class="primary"
        type="button"
        :disabled="busy || importing || !entries.length"
        @click="startConversion"
      >
        {{
          busy
            ? '正在转换…'
            : entries.some((entry) => entry.cached)
              ? '复用成功结果，重试未完成文件'
              : '开始转换'
        }}
      </button>
      <button class="ghost" type="button" :disabled="!busy" @click="cancelConversion">取消</button>
      <button
        class="ghost"
        type="button"
        :disabled="busy || importing || !entries.length"
        @click="clearFiles"
      >
        清空文件
      </button>
      <label class="checkbox"
        ><input
          v-model="autoImport"
          type="checkbox"
          :disabled="busy || importing"
        />转换无异常时自动入库</label
      >
    </div>
    <div v-if="busy" class="import-progress">
      <span>{{ progressText }} · {{ progressPercent }}%</span>
      <div><i :style="{ width: progressPercent + '%' }"></i></div>
    </div>
    <div v-if="result" class="pdf-result">
      <h3>本次转换结果</h3>
      <div class="pdf-stats">
        <span
          >文件总数 <b>{{ entries.length }}</b></span
        ><span
          >成功 <b>{{ tally.ok }}</b></span
        >
        <span
          >失败 <b>{{ tally.failed }}</b></span
        ><span
          >待核对 <b>{{ tally.review }}</b></span
        >
        <span
          >重复跳过 <b>{{ tally.duplicate }}</b></span
        ><span v-if="tally.unknown"
          >状态未知 <b>{{ tally.unknown }}</b></span
        >
        <span
          >导出交易 <b>{{ result.report.summary.exported }}</b></span
        >
      </div>
      <label v-if="result.requiresReview && result.sources?.length" class="checkbox pdf-review"
        ><input
          v-model="reviewConfirmed"
          type="checkbox"
        />我已查看检查报告，确认继续导入已提取的部分或待核对结果</label
      >
      <div class="button-row">
        <button
          class="ghost"
          type="button"
          :disabled="exportingXlsx || !result.sources?.length || store.ledger.settings.privacy"
          @click="downloadXlsx"
        >
          {{ exportingXlsx ? '正在生成 XLSX…' : '下载 XLSX' }}
        </button>
        <button class="ghost" type="button" :disabled="store.ledger.settings.privacy" @click="downloadReport">
          下载检查报告
        </button>
        <button
          class="primary"
          type="button"
          :disabled="
            importing ||
            importOutcome?.status === 'success' ||
            !result.sources?.length ||
            store.mode === 'demo' ||
            (result.requiresReview && !reviewConfirmed)
          "
          @click="sendToDatabase()"
        >
          {{
            importing
              ? '正在预检/等待入库确认…'
              : importOutcome?.status === 'success'
                ? '已处理入库'
                : '导入财务数据库'
          }}
        </button>
      </div>
    </div>
    <p
      v-if="message || props.importError"
      class="notice"
      :class="{ warning: result?.requiresReview || !!props.importError }"
      role="status"
    >
      {{ props.importError || message }}
    </p>
  </section>
</template>
