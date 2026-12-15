<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import Decimal from 'decimal.js'
import { bindPreviewAccount, STANDARD_HEADERS, type ImportPreview } from '../domain/import'
import { moneyDecimal, formatAmount } from '../domain/money'
import { useLedgerStore } from '../stores/ledger'

const store = useLedgerStore()
const files = ref<File[]>([]),
  index = ref(0),
  step = ref(0),
  loading = ref(false),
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
const counts = computed(() => ({
  new: preview.value?.rows.filter((r) => r.status === 'new').length ?? 0,
  duplicate: preview.value?.rows.filter((r) => r.status === 'duplicate').length ?? 0,
  suspected: preview.value?.rows.filter((r) => r.status === 'suspected').length ?? 0,
  error: preview.value?.rows.filter((r) => r.status === 'error').length ?? 0,
}))
const unresolved = computed(
  () => preview.value?.rows.some((r) => r.status === 'suspected' && r.decision === 'pending') ?? false,
)
const summary = computed(() => {
  const map = new Map<
    string,
    { count: number; inflow: Decimal; outflow: Decimal; min: string; max: string; balances: number }
  >()
  for (const row of preview.value?.rows ?? []) {
    const tx = row.tx
    if (!tx) continue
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
function selectFiles(event: Event) {
  const input = event.target as HTMLInputElement
  files.value = Array.from(input.files ?? [])
  index.value = 0
  step.value = 0
  message.value = ''
  preview.value = null
  generated.value = false
  autoCommit.value = false
}
function dropFiles(event: DragEvent) {
  files.value = Array.from(event.dataTransfer?.files ?? [])
  index.value = 0
  step.value = 0
  preview.value = null
  generated.value = false
  autoCommit.value = false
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
  stopWorker()
  message.value = '已取消解析'
}
function resetWizard() {
  files.value = []
  step.value = 0
}
onBeforeUnmount(stopWorker)
function startTimeout() {
  if (timer) clearTimeout(timer)
  const limit = generated.value ? 180000 : 30000
  timer = setTimeout(() => {
    stopWorker()
    message.value = `解析超过 ${Math.round(limit / 1000)} 秒，已取消。请检查文件或分批导入。`
  }, limit)
}
function ensureWorker() {
  if (worker) return worker
  worker = new Worker(new URL('../workers/import.worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = (
    event: MessageEvent<{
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
      stopWorker()
      return
    }
    if (value.kind === 'result' && value.preview) {
      preview.value = value.preview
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
          !preview.value.accounts.length &&
          preview.value.rows.some((row) => row.status === 'new') &&
          preview.value.rows.every((row) => row.status === 'new' || row.status === 'duplicate')
        ) {
          step.value = 2
          void commit()
        } else {
          message.value = '自动入库已暂停：请检查账户、表头或疑似记录，再手动确认入库。'
        }
      }
    }
  }
  return worker
}
function readCurrent() {
  const file = files.value[index.value]
  if (!file) return
  stopWorker()
  loading.value = true
  message.value = ''
  progress.value = '读取文件'
  progressPercent.value = 0
  mapping.value = {}
  ensureWorker().postMessage({ kind: 'start', file, generated: generated.value, ledger: JSON.parse(JSON.stringify(store.ledger)) })
  startTimeout()
}
function importGeneratedFile(file: File, automatic: boolean): boolean {
  if (loading.value || (files.value.length > 0 && step.value === 0) || (preview.value && (step.value === 1 || step.value === 2))) return false
  files.value = [file]
  index.value = 0
  step.value = 0
  preview.value = null
  generated.value = true
  autoCommit.value = automatic
  skipErrors.value = false
  readCurrent()
  return true
}
defineExpose({ importGeneratedFile })
function refreshPreview() {
  if (!worker) return
  loading.value = true
  progress.value = '重新解析映射'
  progressPercent.value = 0
  worker.postMessage({
    kind: 'parse',
    sheet: sheet.value,
    mapping: mapping.value,
    ledger: JSON.parse(JSON.stringify(store.ledger)),
  })
  startTimeout()
}
function bindAccount(newId: string, existingId: string) {
  if (!preview.value || !existingId) return
  try {
    bindPreviewAccount(preview.value, newId, existingId, store.ledger)
  } catch (e) {
    message.value = e instanceof Error ? e.message : '账户绑定失败'
  }
}
function gotoNext() {
  stopWorker()
  if (index.value + 1 < files.value.length) {
    index.value++
    preview.value = null
    step.value = 0
    skipErrors.value = false
  } else {
    step.value = 4
  }
}
async function commit() {
  if (!preview.value) return
  if (unresolved.value) {
    message.value = '请先决定每条疑似记录：保留或跳过'
    return
  }
  if (counts.value.error && !skipErrors.value) {
    message.value = '存在错误行，请明确确认跳过错误行'
    return
  }
  loading.value = true
  message.value = ''
  progress.value = store.mode === 'cloud' ? '正在准备云端导入…' : ''
  try {
    const count = await store.commitImport(preview.value, (completed, total) => {
      progress.value = `云端入库 ${completed}/${total}`
    })
    message.value = `成功导入 ${count} 笔；重复 ${counts.value.duplicate} 笔；疑似 ${counts.value.suspected} 笔。`
    step.value = 3
  } catch (e) {
    message.value = e instanceof Error ? e.message : '导入失败'
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <section class="panel import-wizard">
    <div class="section-heading">
      <div>
        <span class="eyebrow">IMPORT STUDIO</span>
        <h2>导入银行流水</h2>
        <p>在浏览器本地读取 Bank PDF to Excel v2.4 的 XLSX；导入前逐项预检。</p>
      </div>
      <span class="step-indicator">{{ Math.min(step + 1, 4) }} / 4</span>
    </div>
    <div v-if="store.mode === 'demo'" class="notice">
      演示模式与真实账本隔离。请先在顶部切换为“本地账本”再导入。
    </div>
    <div v-else>
      <div class="steps">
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
      <div v-if="step === 0" class="upload-zone" @dragover.prevent @drop.prevent="dropFiles">
        <div class="upload-symbol">↑</div>
        <h3>拖入 XLSX，或点击选择</h3>
        <p>可一次选择多个文件；单个文件上限 15 MB / 50,000 行。</p>
        <input aria-label="选择 XLSX 文件" type="file" multiple accept=".xlsx" @change="selectFiles" />
        <div v-if="files.length" class="file-list">
          <span v-for="f in files" :key="f.name">{{ f.name }}</span>
        </div>
        <button class="primary" type="button" :disabled="!files.length || loading" @click="readCurrent">
          {{ loading ? '正在读取…' : '开始预检' }}
        </button>
      </div>
      <div v-if="step === 1 && preview">
        <div class="import-file">
          {{ index + 1 }} / {{ files.length }} ·
          {{ store.ledger.settings.privacy ? '••••.xlsx' : preview.fileName }}
        </div>
        <div class="form-grid">
          <label
            >工作表<select v-model="sheet" @change="refreshPreview">
              <option v-for="name in preview.sheetNames" :key="name">{{ name }}</option>
            </select></label
          ><label>文件 SHA-256<input :value="fileHash.slice(0, 16) + '…'" readonly /></label>
        </div>
        <div v-if="preview.headerWarnings.length" class="notice warning">
          <p v-for="warning in preview.headerWarnings" :key="warning">{{ warning }}</p>
          <details>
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
        <div v-if="preview.accounts.length && store.ledger.accounts.length" class="binding-panel">
          <strong>新账户来源标识</strong>
          <p>如该来源属于已存在的账户，请明确绑定；不会仅凭银行名或尾号自动合并。</p>
          <label v-for="newAccount in preview.accounts" :key="newAccount.accountId"
            >{{ newAccount.displayName
            }}<select
              :aria-label="`绑定 ${newAccount.displayName}`"
              @change="bindAccount(newAccount.accountId, ($event.target as HTMLSelectElement).value)"
            >
              <option value="">作为新账户</option>
              <option
                v-for="existing in store.ledger.accounts"
                :key="existing.accountId"
                :value="existing.accountId"
              >
                绑定至 {{ existing.displayName }}
              </option>
            </select></label
          >
        </div>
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
          <button class="ghost" type="button" @click="step = 0">返回</button
          ><button
            class="primary"
            type="button"
            :disabled="preview.headerWarnings.some((x) => x.includes('必要列') || x.includes('多个同名列'))"
            @click="step = 2"
          >
            查看去重与明细
          </button>
        </div>
      </div>
      <div v-if="step === 2 && preview">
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
              <tr v-for="row in preview.rows.slice(0, 500)" :key="row.sourceRow">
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
                    row.tx ? formatAmount(row.tx.amount, row.tx.currency, store.ledger.settings.privacy) : '—'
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
          <p v-if="preview.rows.length > 500" class="muted">预览仅显示前 500 行；统计覆盖全部行。</p>
        </div>
        <label v-if="counts.error" class="checkbox"
          ><input v-model="skipErrors" type="checkbox" />我已查看异常，明确跳过 {{ counts.error }} 行</label
        >
        <div class="button-row">
          <button class="ghost" type="button" @click="step = 1">返回检查</button
          ><button
            class="primary"
            type="button"
            :disabled="loading || (!counts.new && !preview.rows.some((x) => x.decision === 'keep'))"
            @click="commit"
          >
            {{ loading ? '正在提交…' : '确认导入所选记录' }}
          </button>
        </div>
        <p v-if="loading && store.mode === 'cloud'" class="muted" role="status">{{ progress }}</p>
      </div>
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
        <p>交易总账和分析图表已根据新增数据更新。</p>
        <button class="ghost" type="button" @click="resetWizard">继续导入</button>
      </div>
      <p v-if="message && step !== 3" class="notice warning" role="alert">{{ message }}</p>
    </div>
  </section>
</template>
