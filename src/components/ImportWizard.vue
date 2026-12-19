<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Upload } from 'lucide-vue-next'
import Decimal from 'decimal.js'
import { cloudTransactionError } from '../domain/cloudContract'
import {
  matchImportRows,
  STANDARD_HEADERS,
  importContext,
  bindPreviewAccount,
  attachAccountDigests,
  buildImportPreview,
  normalizeBank,
  type ImportResult,
  type StandardRecord,
  type ImportPreview,
} from '../domain/import'
import { moneyDecimal, formatAmount } from '../domain/money'
import { useLedgerStore } from '../stores/ledger'

const props = withDefaults(defineProps<{ showUpload?: boolean }>(), { showUpload: true })
const store = useLedgerStore()
const files = ref<File[]>([]),
  index = ref(0),
  step = ref(0),
  loading = ref(false),
  dragging = ref(false),
  message = ref(''),
  skipErrors = ref(false)
const fileHash = ref(''),
  preview = ref<ImportPreview | null>(null),
  sheet = ref('交易总表'),
  progress = ref(''),
  progressPercent = ref(0)
const mapping = ref<Record<string, number>>({})
const rawHeaders = ref<{ col: number; label: string }[]>([])
const generated = ref(false)
const autoCommit = ref(false)
let worker: Worker | null = null,
  timer: ReturnType<typeof setTimeout> | null = null
let requestId = 0
let settleGenerated: ((result: ImportResult) => void) | null = null
const committing = ref(false),
  previewPage = ref(1),
  previewStatus = ref('')
const bindingTargets = ref<Record<string, string>>({})
const visibleRows = computed(() =>
  (preview.value?.rows ?? []).filter((row) => !previewStatus.value || row.status === previewStatus.value),
)
const previewPages = computed(() => Math.max(1, Math.ceil(visibleRows.value.length / 100)))
watch(previewStatus, () => {
  previewPage.value = 1
})
watch(previewPages, (pages) => {
  if (previewPage.value > pages) previewPage.value = pages
})
function validateCloudRows(prepared: ImportPreview) {
  if (store.mode !== 'cloud') return prepared
  for (const row of prepared.rows) {
    if (!row.tx || row.status === 'duplicate') continue
    const accountError =
      row.account &&
      (row.account.bankName.length > 100 ||
        row.account.displayName.length > 100 ||
        row.account.sourceAccountKeys.length > 20)
        ? '账户名称超过云端100字限制或来源标识超过20项'
        : null
    const error = accountError ?? cloudTransactionError(row.tx)
    if (error) {
      row.error = error
      row.status = 'error'
      row.decision = 'skip'
    }
  }
  return prepared
}
const txCountByAccount = computed(() => {
  const counts = new Map<string, number>()
  for (const tx of store.ledger.transactions) {
    counts.set(tx.accountId, (counts.get(tx.accountId) ?? 0) + 1)
  }
  return counts
})
function accountOptionLabel(existing: { accountId: string; bankName: string; displayName: string }) {
  const count = txCountByAccount.value.get(existing.accountId) ?? 0
  const sameName =
    store.ledger.accounts.filter(
      (a) =>
        normalizeBank(a.bankName) === normalizeBank(existing.bankName) &&
        a.displayName === existing.displayName,
    ).length > 1
  return sameName
    ? `${existing.displayName}（${count} 笔 · ${existing.accountId.slice(0, 4)}）`
    : `${existing.displayName}（${count} 笔）`
}
function bindAccount(id: string) {
  if (committing.value || loading.value) return
  try {
    if (preview.value) {
      if (bindingTargets.value[id])
        bindPreviewAccount(preview.value, id, bindingTargets.value[id], store.ledger)
      else {
        const account = preview.value.accounts.find((a) => a.accountId === id)
        if (account)
          preview.value.headerWarnings = preview.value.headerWarnings.filter(
            (warning) => !warning.includes(account.displayName),
          )
      }
    }
  } catch (error) {
    message.value = error instanceof Error ? error.message : '账户绑定失败'
  }
}
function updateReferenceMode() {
  if (!preview.value || committing.value) return
  const decisions = new Map(
    preview.value.rows
      .filter((row) => row.status === 'suspected' && row.decision !== 'pending')
      .map((row) => [row.sourceRow, row.decision]),
  )
  matchImportRows(preview.value.rows, store.ledger, preview.value.uniqueBankReferences)
  for (const row of preview.value.rows)
    if (row.status === 'suspected' && decisions.has(row.sourceRow))
      row.decision = decisions.get(row.sourceRow)!
}
function decideSuspected(decision: 'keep' | 'skip') {
  if (committing.value) return
  for (const row of preview.value?.rows ?? []) if (row.status === 'suspected') row.decision = decision
}
function settle(result: ImportResult | string, status: ImportResult['status'] = 'failed') {
  const resolve = settleGenerated
  settleGenerated = null
  resolve?.(
    typeof result === 'string'
      ? { status, added: 0, duplicate: 0, skipped: 0, error: 0, message: result }
      : result,
  )
}
const fileReports = ref<
  Record<
    string,
    {
      name: string
      state: string
      added: number
      duplicates: number
      errors: number
      skipped: number
      message: string
    }
  >
>({})
function reportFile(state: string, added = 0, duplicates = counts.value.duplicate) {
  const file = files.value[index.value]
  const key = file ? `${file.name}:${file.size}:${file.lastModified}:${index.value}` : `pdf:${fileHash.value}`
  fileReports.value[key] = {
    name: file?.name ?? 'PDF结构化结果',
    state,
    added,
    duplicates,
    errors: counts.value.error,
    skipped:
      preview.value?.rows.filter((row) => row.decision === 'skip' && row.status !== 'duplicate').length ?? 0,
    message: message.value,
  }
}
const counts = computed(() => ({
  new: preview.value?.rows.filter((r) => r.status === 'new').length ?? 0,
  duplicate: preview.value?.rows.filter((r) => r.status === 'duplicate').length ?? 0,
  suspected: preview.value?.rows.filter((r) => r.status === 'suspected').length ?? 0,
  error: preview.value?.rows.filter((r) => r.status === 'error').length ?? 0,
}))
const unresolved = computed(
  () => preview.value?.rows.some((r) => r.status === 'suspected' && r.decision === 'pending') ?? false,
)
const statusAmounts = computed(() => {
  const totals = new Map<string, { count: number; inflow: Decimal; outflow: Decimal }>()
  for (const row of preview.value?.rows ?? []) {
    if (!row.tx) continue
    const status =
        row.status === 'error'
          ? '错误'
          : row.status === 'duplicate'
            ? '重复'
            : row.decision === 'skip'
              ? '跳过'
              : row.decision === 'pending'
                ? '待决定'
                : '选中新入库',
      key = `${status} · ${row.tx.currency}`,
      value = moneyDecimal(row.tx.amount),
      sum = totals.get(key) ?? { count: 0, inflow: new Decimal(0), outflow: new Decimal(0) }
    sum.count++
    if (value.gt(0)) sum.inflow = sum.inflow.plus(value)
    else if (value.lt(0)) sum.outflow = sum.outflow.plus(value.abs())
    totals.set(key, sum)
  }
  return [...totals].map(([label, value]) => ({ label, ...value }))
})
const summaryScope = ref<'source' | 'selected'>('selected')
const summary = computed(() => {
  const map = new Map<
    string,
    { count: number; inflow: Decimal; outflow: Decimal; min: string; max: string; balances: number }
  >()
  for (const row of preview.value?.rows ?? []) {
    const tx = row.tx
    if (
      !tx ||
      (summaryScope.value === 'selected' &&
        (row.decision !== 'keep' || row.status === 'duplicate' || row.status === 'error'))
    )
      continue
    const key = `${row.account?.displayName ?? tx.accountId} · ${tx.currency}`
    const current = map.get(key) ?? {
      count: 0,
      inflow: new Decimal(0),
      outflow: new Decimal(0),
      min: tx.bookingDate,
      max: tx.bookingDate,
      balances: 0,
    }
    current.count++
    const v = moneyDecimal(tx.amount)
    if (v.gte(0)) current.inflow = current.inflow.plus(v)
    else current.outflow = current.outflow.minus(v)
    current.min = tx.bookingDate < current.min ? tx.bookingDate : current.min
    current.max = tx.bookingDate > current.max ? tx.bookingDate : current.max
    if (tx.balance) current.balances++
    map.set(key, current)
  }
  return [...map].map(([key, value]) => ({ key, ...value }))
})
function appendFiles(incoming: File[]) {
  if (loading.value || committing.value) {
    message.value = '任务处理中，请完成后追加文件'
    return
  }
  files.value.push(...incoming.filter((file) => /\.xlsx$/i.test(file.name)))
  if (step.value >= 3 && index.value >= files.value.length - incoming.length - 1) gotoNext()
}
function removeQueuedFile(fileIndex: number) {
  if (loading.value || committing.value || fileIndex < index.value || fileIndex >= files.value.length) return
  files.value.splice(fileIndex, 1)
  if (fileIndex === index.value) {
    preview.value = null
    step.value = 0
  }
}
function selectFiles(event: Event) {
  const input = event.target as HTMLInputElement
  appendFiles(Array.from(input.files ?? []))
  input.value = ''
}
function dropFiles(event: DragEvent) {
  appendFiles(Array.from(event.dataTransfer?.files ?? []))
}
function stopWorker() {
  worker?.terminate()
  worker = null
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
  loading.value = false
}
function cancelParsing() {
  requestId++
  preview.value = null
  autoCommit.value = false
  settle('解析已取消', 'cancelled')
  stopWorker()
  message.value = '已取消解析'
}
function resetWizard() {
  if (committing.value) return
  requestId++
  stopWorker()
  settle('任务已清空', 'cancelled')
  files.value = []
  index.value = 0
  step.value = 0
  preview.value = null
  mapping.value = {}
  rawHeaders.value = []
  fileHash.value = ''
  skipErrors.value = false
  previewPage.value = 1
  previewStatus.value = ''
  bindingTargets.value = {}
  generated.value = false
  autoCommit.value = false
  message.value = ''
  progress.value = ''
  progressPercent.value = 0
  fileReports.value = {}
}
onBeforeUnmount(() => {
  stopWorker()
  settle('导入界面已关闭，请核对账本后重试', committing.value ? 'failed' : 'cancelled')
})
watch(
  () => store.sessionVersion,
  () => {
    if (!committing.value) resetWizard()
  },
)
function cancelTask() {
  if (committing.value) {
    message.value = '云端可能已提交，不能声称取消；请等待实际结果'
    return
  }
  cancelParsing()
  step.value = 0
  generated.value = false
  files.value = []
}
function startTimeout() {
  if (timer) clearTimeout(timer)
  const limit = generated.value ? 180000 : 30000
  timer = setTimeout(() => {
    requestId++
    preview.value = null
    autoCommit.value = false
    stopWorker()
    message.value = `连续 ${Math.round(limit / 1000)} 秒没有解析进度，已停止本地解析。请检查文件或分批导入。`
    settle(message.value)
  }, limit)
}
function ensureWorker() {
  if (worker) return worker
  worker = new Worker(new URL('../workers/import.worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = (
    event: MessageEvent<{
      requestId: number
      kind: string
      label?: string
      current?: number
      total?: number
      preview?: ImportPreview
      headers?: { col: number; label: string }[]
      message?: string
    }>,
  ) => {
    const value = event.data
    if (value.requestId !== requestId) return
    startTimeout()
    if (value.kind === 'stage') {
      progress.value = value.label ?? '正在处理'
      progressPercent.value = 0
      return
    }
    if (value.kind === 'progress') {
      progress.value = '解析工作表'
      progressPercent.value = value.total ? Math.round(((value.current ?? 0) / value.total) * 100) : 0
      return
    }
    if (value.kind === 'error') {
      message.value = value.message ?? '解析失败'
      settle(message.value)
      stopWorker()
      return
    }
    if (value.kind === 'result' && value.preview) {
      preview.value = validateCloudRows(value.preview)
      sheet.value = value.preview.selectedSheet
      fileHash.value = value.preview.fileHash
      rawHeaders.value = value.headers ?? []
      step.value = 1
      progress.value = '预检完成'
      progressPercent.value = 100
      loading.value = false
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (autoCommit.value) {
        autoCommit.value = false
        if (
          !preview.value.headerWarnings.length &&
          preview.value.rows.every((row) => row.status === 'new' || row.status === 'duplicate')
        ) {
          step.value = 2
          void commit()
        } else {
          message.value = `自动入库暂停：${preview.value.headerWarnings.join('；') || `错误${counts.value.error}行、疑似${counts.value.suspected}行，请明确处理后继续`}`
        }
      }
    }
  }
  worker.onerror = worker.onmessageerror = () => {
    stopWorker()
    preview.value = null
    message.value = '读取线程异常，请重新预检'
    settle(message.value)
  }
  return worker
}
function readCurrent() {
  if (committing.value) return
  previewPage.value = 1
  previewStatus.value = ''
  bindingTargets.value = {}
  const file = files.value[index.value]
  if (!file) return
  stopWorker()
  loading.value = true
  message.value = ''
  progress.value = '读取文件'
  progressPercent.value = 0
  mapping.value = {}
  previewPage.value = 1
  previewStatus.value = ''
  bindingTargets.value = {}
  preview.value = null
  requestId++
  try {
    ensureWorker().postMessage({
      requestId,
      kind: 'start',
      file,
      generated: generated.value,
      ledger: importContext(store.ledger),
    })
    startTimeout()
  } catch (error) {
    stopWorker()
    message.value = error instanceof Error ? error.message : '无法启动读取线程'
    settle(message.value)
  }
}
async function importGeneratedFile(file: File, automatic: boolean): Promise<ImportResult> {
  if (loading.value || committing.value || (files.value.length > 0 && step.value < 3))
    return {
      status: 'busy',
      added: 0,
      duplicate: 0,
      skipped: 0,
      error: 0,
      message: '已有待处理文件，请先完成或取消当前任务',
    }
  files.value = [file]
  index.value = 0
  step.value = 0
  preview.value = null
  generated.value = true
  autoCommit.value = automatic
  skipErrors.value = false
  return new Promise((resolve) => {
    settleGenerated = resolve
    readCurrent()
  })
}
async function importStructuredRows(
  records: StandardRecord[],
  sourceHash: string,
  sourceName = 'PDF结构化流水',
): Promise<ImportResult> {
  if (
    loading.value ||
    committing.value ||
    ((files.value.length || preview.value || settleGenerated) && step.value < 3)
  )
    return {
      status: 'busy',
      added: 0,
      duplicate: 0,
      skipped: 0,
      error: 0,
      message: '已有待处理文件，请先完成或取消当前任务',
    }
  resetWizard()
  generated.value = true
  fileHash.value = sourceHash
  loading.value = true
  const taskId = ++requestId
  const targetLedger = store.ledger,
    targetSession = store.sessionVersion
  try {
    const prepared = await attachAccountDigests(
      buildImportPreview(records, sourceHash, targetLedger),
      targetLedger,
    )
    if (taskId !== requestId || targetSession !== store.sessionVersion || store.ledger !== targetLedger)
      return {
        status: 'cancelled',
        added: 0,
        duplicate: 0,
        skipped: 0,
        error: 0,
        message: '账本已切换，请重新预检',
      }
    preview.value = validateCloudRows(prepared)
  } catch (error) {
    return {
      status: 'failed',
      added: 0,
      duplicate: 0,
      skipped: 0,
      error: 1,
      message: error instanceof Error ? error.message : '预检失败',
    }
  } finally {
    if (taskId === requestId) loading.value = false
  }
  preview.value.fileName = sourceName
  step.value = 2
  const ready =
    preview.value.rows.every((row) => row.status === 'new' || row.status === 'duplicate') &&
    !preview.value.headerWarnings.length
  return new Promise((resolve) => {
    settleGenerated = resolve
    if (ready) void commit()
    else
      message.value = `PDF预检需要确认：${preview.value?.headerWarnings.join('；') || `错误${counts.value.error}行、疑似${counts.value.suspected}行`}`
  })
}
defineExpose({ importGeneratedFile, importStructuredRows })
function refreshPreview() {
  if (!worker || committing.value) return
  loading.value = true
  preview.value = null
  progress.value = '重新解析映射'
  progressPercent.value = 0
  requestId++
  try {
    worker.postMessage({
      requestId,
      kind: 'parse',
      sheet: sheet.value,
      mapping: { ...mapping.value },
      ledger: importContext(store.ledger),
    })
    startTimeout()
  } catch (error) {
    stopWorker()
    message.value = error instanceof Error ? error.message : '无法提交映射'
    settle(message.value)
  }
}
function gotoNext() {
  if (committing.value) return
  if (generated.value) {
    cancelTask()
    return
  }
  if (step.value < 3) reportFile(message.value ? '失败后跳过' : '跳过')
  stopWorker()
  if (index.value + 1 < files.value.length) {
    index.value++
    preview.value = null
    step.value = 0
    skipErrors.value = false
    readCurrent()
  } else {
    step.value = 4
  }
}
async function commit() {
  if (!preview.value || loading.value || committing.value) return
  if (preview.value.headerWarnings.some((warning) => warning.includes('账户'))) {
    message.value = '请先明确处理账户映射：绑定已有账户或明确保留新账户'
    return
  }
  if (unresolved.value) {
    message.value = '请先决定每条疑似记录：保留或跳过'
    return
  }
  if (counts.value.error && !skipErrors.value) {
    message.value = '存在错误行，请明确确认跳过错误行'
    return
  }
  loading.value = true
  committing.value = true
  message.value = ''
  progress.value = store.mode === 'cloud' ? '正在准备云端导入…' : ''
  try {
    if (!preview.value.rows.some((row) => row.tx) && counts.value.error)
      throw new Error('所有记录均无法解析，请修正文件或跳过当前文件')
    const kept = preview.value.rows.some(
      (row) => row.tx && (row.decision === 'keep' || row.status === 'duplicate'),
    )
    const frozen = JSON.parse(JSON.stringify(preview.value)) as ImportPreview
    const count = kept
      ? await store.commitImport(frozen, (completed, total) => {
          progress.value = `云端入库 ${completed}/${total}`
        })
      : 0
    const actual = kept ? store.lastImportResult : null
    const duplicates = actual?.duplicate ?? counts.value.duplicate
    message.value = `${actual?.message ?? ''}。成功导入 ${count} 笔；重复 ${duplicates} 笔；错误 ${counts.value.error} 行；跳过 ${preview.value.rows.filter((row) => row.decision === 'skip' && row.status !== 'duplicate').length} 行。`
    reportFile(count ? '成功' : '重复/无新增', count, duplicates)
    step.value = 3
    settle(
      actual ?? {
        status: 'success',
        added: count,
        duplicate: duplicates,
        skipped: preview.value.rows.filter((row) => row.decision === 'skip' && row.status !== 'duplicate')
          .length,
        error: counts.value.error,
        message: message.value,
      },
    )
    if (index.value + 1 < files.value.length) queueMicrotask(gotoNext)
  } catch (e) {
    message.value = e instanceof Error ? e.message : '导入失败'
    reportFile('失败/待核对')
    settle('入库未完成：' + message.value)
  } finally {
    loading.value = false
    committing.value = false
  }
}
</script>

<template>
  <section
    v-show="props.showUpload || (step > 0 && step < 3) || (files.length && step === 0)"
    class="panel import-wizard"
  >
    <div class="section-heading">
      <div>
        <span class="eyebrow">IMPORT STUDIO</span>
        <h2>{{ generated ? '导入预检与确认' : 'Excel 流水导入' }}</h2>
        <p>
          {{
            generated
              ? 'PDF结构化结果直接预检，无需重新读取Excel。'
              : '读取标准XLSX，共用账户、去重、分类和入库流程。'
          }}
        </p>
      </div>
      <span v-if="!generated" class="step-indicator">{{ Math.min(step + 1, 4) }} / 4</span>
    </div>
    <div v-if="store.mode === 'demo'" class="notice">
      演示模式与真实账本隔离。请先在顶部切换为“本地账本”再导入。
    </div>
    <div v-else>
      <div v-if="!generated" class="steps">
        <span :class="{ active: step === 0 }">1 选择文件</span
        ><span :class="{ active: step === 1 }">2 结构与账户</span
        ><span :class="{ active: step === 2 }">3 去重与预览</span
        ><span :class="{ active: step >= 3 }">4 结果</span>
      </div>
      <div v-if="loading && step < 2" class="import-progress">
        <span>{{ progress }} · {{ progressPercent }}%</span>
        <div><i :style="{ width: progressPercent + '%' }"></i></div>
        <button class="text-button" type="button" @click="cancelParsing">取消</button>
      </div>
      <div
        v-if="step === 0 && props.showUpload"
        class="upload-zone"
        :class="{ 'is-dragging': dragging }"
        @dragenter.prevent="dragging = true"
        @dragover.prevent="dragging = true"
        @dragleave.self="dragging = false"
        @drop.prevent="
          (e) => {
            dragging = false
            dropFiles(e)
          }
        "
      >
        <div class="upload-symbol">
          <Upload :size="20" />
        </div>
        <h3>拖入 XLSX，或点击选择</h3>
        <p>可一次选择多个文件；单个文件上限 15 MB / 50,000 行。</p>
        <label class="file-button" :class="{ 'is-disabled': loading }">
          <Upload :size="15" />
          选择 XLSX 文件
          <input aria-label="选择 XLSX 文件" type="file" multiple accept=".xlsx" @change="selectFiles" />
        </label>
        <div v-if="files.length" class="file-list">
          <span v-for="(f, fileIndex) in files" :key="fileIndex"
            >{{ store.ledger.settings.privacy ? '••••.xlsx' : f.name
            }}<button
              type="button"
              :disabled="loading || committing || fileIndex < index"
              @click="removeQueuedFile(fileIndex)"
            >
              移除
            </button></span
          >
        </div>
        <button class="primary" type="button" :disabled="!files.length || loading" @click="readCurrent">
          {{ loading ? '正在读取…' : '开始预检' }}
        </button>
      </div>
      <button
        v-if="!props.showUpload && step === 0 && files.length"
        class="ghost"
        type="button"
        :disabled="loading"
        @click="readCurrent"
      >
        继续已有Excel队列预检
      </button>
      <fieldset :disabled="committing || loading" class="import-lock">
        <div v-if="(step === 1 || (generated && step === 2)) && preview">
          <div v-for="account in preview.accounts" :key="account.accountId" class="setting-row">
            <span>新账户：{{ account.displayName.startsWith(account.bankName) ? account.displayName : `${account.bankName} · ${account.displayName}` }}</span
            ><select v-model="bindingTargets[account.accountId]">
              <option value="">保留为新账户</option>
              <option
                v-for="existing in store.ledger.accounts.filter(
                  (a) => normalizeBank(a.bankName) === normalizeBank(account.bankName),
                )"
                :key="existing.accountId"
                :value="existing.accountId"
              >
                {{ accountOptionLabel(existing) }}
              </option></select
            ><button type="button" @click="bindAccount(account.accountId)">
              {{ bindingTargets[account.accountId] ? '确认绑定已有账户' : '明确保留新账户' }}
            </button>
          </div>
          <div class="import-file">
            {{ index + 1 }} / {{ files.length }} ·
            {{ store.ledger.settings.privacy ? '••••.xlsx' : preview.fileName }}
          </div>
          <div v-if="!generated" class="form-grid">
            <label
              >工作表<select v-model="sheet" @change="refreshPreview">
                <option v-for="name in preview.sheetNames" :key="name">{{ name }}</option>
              </select></label
            ><label>文件 SHA-256<input :value="fileHash.slice(0, 16) + '…'" readonly /></label>
          </div>
          <div v-if="preview.headerWarnings.length" class="notice warning">
            <p v-for="warning in preview.headerWarnings" :key="warning">{{ warning }}</p>
            <details v-if="!generated">
              <summary>手工映射表头</summary>
              <div class="mapping-grid">
                <label v-for="field in STANDARD_HEADERS" :key="field"
                  >{{ field
                  }}<select v-model.number="mapping[field]" @change="refreshPreview">
                    <option :value="0">自动匹配</option>
                    <option v-for="h in rawHeaders" :key="h.col" :value="h.col">
                      {{ h.col }} · {{ h.label }}
                    </option>
                  </select></label
                >
              </div>
            </details>
          </div>
          <div class="notice">
            <p v-for="total in statusAmounts" :key="total.label">
              {{ total.label }}：{{ total.count }}笔 · 入{{
                store.ledger.settings.privacy ? '••••' : total.inflow.toFixed(2)
              }}
              · 出{{ store.ledger.settings.privacy ? '••••' : total.outflow.toFixed(2) }}
            </p>
            <p>无法解析的错误行无可靠金额，仅计错误行数。</p>
          </div>
          <label
            >金额预览口径<select v-model="summaryScope">
              <option value="selected">选中新入库（疑似保留仍待提交去重）</option>
              <option value="source">源文件全部可解析行（含重复/跳过）</option>
            </select></label
          >
          <p>
            新增 {{ counts.new }} · 重复 {{ counts.duplicate }} · 疑似 {{ counts.suspected }} · 错误
            {{ counts.error }}；最终以入库结果为准。
          </p>
          <div class="account-summary">
            <div v-for="item in summary" :key="item.key" class="summary-item">
              <strong>{{ item.key }}</strong><span>{{ item.count }} 笔 · {{ item.min }} → {{ item.max }}</span
              ><span
                >流入 {{ store.ledger.settings.privacy ? '••••' : item.inflow.toFixed(2) }} · 流出
                {{ store.ledger.settings.privacy ? '••••' : item.outflow.toFixed(2) }}</span
              ><span>余额可用 {{ item.balances }} / {{ item.count }}</span>
            </div>
          </div>
          <div class="button-row">
            <button class="ghost" type="button" @click="generated ? cancelTask() : (step = 0)">
              {{ generated ? '取消本次PDF预检' : '返回' }}</button><button
              class="primary"
              type="button"
              :disabled="
                preview.headerWarnings.some(
                  (x) => x.includes('必要列') || x.includes('多个同名列') || x.includes('同一列'),
                )
              "
              @click="step = 2"
            >
              查看去重与明细
            </button>
          </div>
        </div>
        <div v-if="step === 2 && preview">
          <details>
            <summary>银行参考号身份核对（可选）</summary>
            <label
              ><input
                v-model="preview.uniqueBankReferences"
                type="checkbox"
                @change="updateReferenceMode"
              />我已核实本来源的银行参考号是每笔交易的唯一编号</label
            >
            <p>
              仅明确保证唯一时启用；按账户、币种、参考号匹配并校验日期及金额。重复参考号或事实冲突仍需人工核对；未启用时保持复合指纹和疑似确认。
            </p>
          </details>
          <div class="stat-strip">
            <span
              >新增 <b>{{ counts.new }}</b></span
            ><span
              >重复 <b>{{ counts.duplicate }}</b></span
            ><span
              >疑似 <b>{{ counts.suspected }}</b></span
            ><span
              >异常 <b>{{ counts.error }}</b></span
            >
          </div>
          <p class="muted">
            疑似记录不会自动删除。逐条选择保留或跳过；同账户、币种、日期、金额之外的证据不足时必须人工判断。
          </p>
          <div class="button-row">
            <select v-model="previewStatus">
              <option value="">全部记录</option>
              <option value="suspected">疑似</option>
              <option value="error">错误</option>
              <option value="new">新增</option>
              <option value="duplicate">重复</option></select
            ><button class="ghost" type="button" @click="decideSuspected('keep')">全部疑似保留</button
            ><button class="ghost" type="button" @click="decideSuspected('skip')">全部疑似跳过</button>
          </div>
          <div class="preview-table">
            <table>
              <thead>
                <tr>
                  <th>行</th>
                  <th>状态 / 决定</th>
                  <th>日期</th>
                  <th>账户</th>
                  <th>金额</th>
                  <th>摘要 / 对手</th>
                  <th>问题与原始值</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="row in visibleRows.slice((previewPage - 1) * 100, previewPage * 100)"
                  :key="row.sourceRow"
                >
                  <td>{{ row.sourceRow }}</td>
                  <td>
                    <span class="status" :class="row.status">{{
                      { new: '新增', duplicate: '重复', suspected: '疑似', error: '错误' }[row.status]
                    }}</span><select
                      v-if="row.status === 'suspected'"
                      v-model="row.decision"
                      :aria-label="`第 ${row.sourceRow} 行处理`"
                    >
                      <option value="pending">待决定</option>
                      <option value="keep">保留</option>
                      <option value="skip">跳过</option>
                    </select>
                  </td>
                  <td>{{ row.tx?.bookingDate }}</td>
                  <td>{{ row.account?.displayName }}</td>
                  <td>
                    {{
                      row.tx
                        ? formatAmount(row.tx.amount, row.tx.currency, store.ledger.settings.privacy)
                        : '—'
                    }}
                  </td>
                  <td>
                    {{ store.ledger.settings.privacy ? '••••' : row.tx?.summary
                    }}<small>{{ store.ledger.settings.privacy ? '••••' : row.tx?.counterpartyName }}</small>
                  </td>
                  <td>
                    <span class="error-text">{{ row.error }}</span>
                    <details v-if="!store.ledger.settings.privacy">
                      <summary>原始单元格</summary>
                      <pre>{{ JSON.stringify(row.original, null, 2) }}</pre>
                    </details>
                  </td>
                </tr>
              </tbody>
            </table>
            <div class="pagination">
              <button type="button" :disabled="previewPage <= 1" @click="previewPage--">上一页</button
              ><span>{{ previewPage }} / {{ previewPages }} 页 · {{ visibleRows.length }} 条</span
              ><button type="button" :disabled="previewPage >= previewPages" @click="previewPage++">
                下一页
              </button>
            </div>
          </div>
          <label v-if="counts.error" class="checkbox"
            ><input v-model="skipErrors" type="checkbox" />我已查看异常，明确跳过 {{ counts.error }} 行</label
          >
          <div class="button-row">
            <button class="ghost" type="button" @click="step = 1">返回检查</button
            ><button
              class="primary"
              type="button"
              :disabled="loading || unresolved || (counts.error > 0 && !skipErrors)"
              @click="commit"
            >
              {{ loading ? '正在提交…' : '确认导入所选记录' }}
            </button>
          </div>
          <p v-if="loading && store.mode === 'cloud'" class="muted" role="status">{{ progress }}</p>
        </div>
      </fieldset>
      <div v-if="step === 3" class="result-card">
        <div class="result-icon">✓</div>
        <h3>当前文件导入完成</h3>
        <p>{{ message }}</p>
        <button class="primary" type="button" @click="gotoNext">
          {{ index + 1 < files.length ? '继续下一个文件' : '查看完成状态' }}
        </button>
      </div>
      <div v-if="step === 4" class="result-card">
        <div class="result-icon">✓</div>
        <h3>本批文件已处理</h3>
        <p>请按下方逐文件结果核对；失败或跳过文件不代表已入库。</p>
        <button class="ghost" type="button" @click="resetWizard">继续导入</button>
      </div>
      <div v-if="!loading && files.length && step < 3" class="button-row">
        <button class="ghost" type="button" @click="gotoNext">跳过当前文件，继续</button
        ><button class="ghost" type="button" @click="resetWizard">清空队列</button>
      </div>
      <div v-if="Object.keys(fileReports).length" class="file-results">
        <h3>逐文件处理结果</h3>
        <div v-for="(report, key) in fileReports" :key="key">
          <strong>{{ store.ledger.settings.privacy ? '••••' : report.name }} · {{ report.state }}</strong>
          <p>
            新增 {{ report.added }} · 重复 {{ report.duplicates }} · 错误 {{ report.errors }} · 跳过
            {{ report.skipped }}
          </p>
          <p>{{ report.message }}</p>
        </div>
      </div>
      <button v-if="preview && !committing && step < 3" class="ghost" type="button" @click="cancelTask">
        取消本次预检并释放任务
      </button>
      <p v-if="message && step !== 3" class="notice warning" role="alert">{{ message }}</p>
    </div>
  </section>
</template>
