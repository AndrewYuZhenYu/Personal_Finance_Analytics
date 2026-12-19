<script setup lang="ts">
import {
  cashflowTreatmentLabel,
  deriveTransactionFacts,
  effectiveExpenseCategory,
  needsExpenseCategory,
  summarizeOwnTransfers,
  transactionCategoryLabel,
} from './domain/transactionFacts'
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, nextTick, ref, watch } from 'vue'
import Decimal from 'decimal.js'
import { prepareUserRule, planRuleChanges } from './domain/categories'
import {
  LayoutDashboard,
  ChartNoAxesCombined,
  CircleDollarSign,
  ReceiptText,
  Landmark,
  Store,
  Database,
  Tags,
  ChartColumnIncreasing,
  Settings2,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Shield,
  Moon,
  Sun,
  Download,
  Upload,
  RotateCcw,
  BookOpen,
  Wallet,
  ListFilter,
} from 'lucide-vue-next'
import ChartCard from './components/ChartCard.vue'
import ImportWizard from './components/ImportWizard.vue'
const PdfImportPanel = defineAsyncComponent(() => import('./components/PdfImportPanel.vue'))
const CloudPanel = defineAsyncComponent(() => import('./components/CloudPanel.vue'))
const RefundPanel = defineAsyncComponent(() => import('./components/RefundPanel.vue'))
const ReconciliationPanel = defineAsyncComponent(() => import('./components/ReconciliationPanel.vue'))
const CategoryManager = defineAsyncComponent(() => import('./components/CategoryManager.vue'))
import { chartTransactions, type ChartSelection } from './charts/datasets'
import { chartRegistry, p0Charts } from './charts/registry'
import type { ImportResult, StandardRecord } from './domain/import'
import { selected } from './domain/analytics'
import { buildRefundIndex } from './domain/refunds'
import {
  backupBlob,
  downloadBlob,
  exportCsv,
  exportStandardXlsx,
  planBackupMerge,
  validateBackup,
} from './domain/backup'
import { categoryName, merchantKeyFor } from './domain/categories'
import { addDays, localToday } from './domain/dates'
import { formatAmount, moneyDecimal } from './domain/money'
import type { CashflowTreatment, CashflowExclusionReason, Ledger, Transaction } from './domain/types'
import { useLedgerStore } from './stores/ledger'

const brandMarkUrl = `${import.meta.env.BASE_URL}brand-mark.webp?v=2`
const store = useLedgerStore()
const authReady = ref(false)
const importWizard = ref<{
  importStructuredRows: (
    records: StandardRecord[],
    sourceHash: string,
    sourceName?: string,
  ) => Promise<ImportResult>
} | null>(null)
const pdfImportError = ref('')
const importFormat = ref<'pdf' | 'xlsx'>('pdf')
const pdfPanel = ref<{ clearPasswords: () => void } | null>(null)
async function acceptPdfXlsx(
  records: StandardRecord[],
  sourceHash: string,
  sourceName?: string,
): Promise<ImportResult> {
  if (!importWizard.value)
    return {
      status: 'busy',
      added: 0,
      duplicate: 0,
      skipped: 0,
      error: 0,
      message: '入库组件尚未就绪，请重试',
    }
  pdfImportError.value = ''
  return importWizard.value.importStructuredRows(records, sourceHash, sourceName)
}
const nav = [
  { id: 'overview', name: '财务总览', icon: LayoutDashboard, group: '分析' },
  { id: 'cashflow', name: '收支分析', icon: ChartNoAxesCombined, group: '分析' },
  { id: 'spending', name: '消费分析', icon: CircleDollarSign, group: '分析' },
  { id: 'merchants', name: '商户分析', icon: Store, group: '分析' },
  { id: 'charts', name: '图表工作台', icon: ChartColumnIncreasing, group: '分析' },
  { id: 'ledger', name: '交易总账', icon: ReceiptText, group: '管理' },
  { id: 'accounts', name: '账户中心', icon: Landmark, group: '管理' },
  { id: 'classification', name: '分类与规则', icon: Tags, group: '管理' },
  { id: 'data', name: '数据中心', icon: Database, group: '管理' },
  { id: 'settings', name: '设置与同步', icon: Settings2, group: '管理' },
] as const
type PageId = (typeof nav)[number]['id']
const page = ref<PageId>('overview'),
  navCollapsed = ref(false),
  mobileNav = ref(false)
const chartSearch = ref(''),
  chartGroup = ref('全部'),
  classifyTab = ref<'pending' | 'rules' | 'categories' | 'links' | 'quality' | 'refunds'>('pending')
const ledgerPage = ref(1),
  ledgerSort = ref<'date-desc' | 'date-asc' | 'amount-desc' | 'amount-asc'>('date-desc')
const checked = ref<string[]>([]),
  drawerTx = ref<Transaction | null>(null),
  drillLabel = ref('')
const drawerAnnotation = computed(() => store.ledger.annotations.find((a) => a.txId === drawerTx.value?.txId))
const drawerFacts = computed(() =>
  drawerTx.value
    ? deriveTransactionFacts(drawerTx.value, store.ledger.settings.ownerName, drawerAnnotation.value)
    : null,
)
const cashflowSaving = ref(false)
const bulkExclusionReason = ref<CashflowExclusionReason>('own_transfer'),
  detailExclusionReason = ref<CashflowExclusionReason>('own_transfer')
const bulkExclusionNote = ref(''),
  detailExclusionNote = ref('')
const editCategory = ref(''),
  editNote = ref(''),
  editError = ref('')
const correctionField = ref<'amount' | 'balance' | 'bookingDate'>('amount'),
  correctionValue = ref(''),
  correctionReason = ref(''),
  correctionError = ref('')
const bulkCategory = ref('')
const ruleDraftId = ref(crypto.randomUUID())
const ruleField = ref<'summary' | 'counterpartyName' | 'channel' | 'merchantKey'>('merchantKey'),
  ruleValue = ref(''),
  ruleCategory = ref(''),
  rulePriority = ref(20)
const merchantCategory = ref<Record<string, string>>({}),
  merchantRemember = ref<Record<string, boolean>>({})
const coverageAccount = ref(''),
  coverageFrom = ref(''),
  coverageTo = ref(''),
  coverageCurrency = ref('CNY')
const restoreFile = ref<File | null>(null),
  restorePlan = ref<Ledger | null>(null),
  restoreMode = ref<'merge' | 'replace'>('merge'),
  restoreIdentity = ref<'current' | 'backup'>('current'),
  feedback = ref('')
const preset = ref('全部')
const cashflowView = ref<'effective' | 'raw'>('effective')
const today = localToday()
const title = computed(() => nav.find((x) => x.id === page.value)?.name ?? '')
const subtitle = computed(
  () =>
    ({
      overview: '把每笔流水，变成可解释的财务视角。',
      cashflow: '分清银行资金流与真实收支。',
      spending: '从类别、日期与金额分布理解消费。',
      merchants: '了解消费流向与商户集中度。',
      charts: '按主题探索完整的分析视图。',
      ledger: '查询、核对与修正每笔交易。',
      accounts: '账户映射、余额与覆盖区间。',
      classification: '保留人工判断，建立可解释规则。',
      data: '导入、备份与数据质量。',
      settings: '隐私、主题和跨设备同步。',
    })[page.value],
)
const filteredRows = computed(() =>
  selected(store.ledger, store.filter, true).sort((a, b) => {
    const date =
      a.tx.bookingDate.localeCompare(b.tx.bookingDate) ||
      (a.tx.transactionTime ?? '').localeCompare(b.tx.transactionTime ?? '') ||
      a.tx.sourceRow - b.tx.sourceRow ||
      a.tx.txId.localeCompare(b.tx.txId)
    const amount = moneyDecimal(a.tx.amount).comparedTo(moneyDecimal(b.tx.amount))
    return ledgerSort.value === 'date-desc'
      ? -date
      : ledgerSort.value === 'date-asc'
        ? date
        : ledgerSort.value === 'amount-desc'
          ? -amount
          : amount
  }),
)
const pagedRows = computed(() => filteredRows.value.slice((ledgerPage.value - 1) * 50, ledgerPage.value * 50))
const pendingRows = computed(() =>
  store.analysisRows.filter(
    (row) =>
      row.effectiveSigned.lt(0) &&
      needsExpenseCategory(row.tx, row.annotation, store.ledger.categories, store.ledger.settings.ownerName),
  ),
)
const classificationCurrency = ref('CNY'),
  pendingPage = ref(1),
  pendingSearch = ref(''),
  pendingUnrecognized = ref(false)
const classificationView = ref('pending')
const classificationExpenseRows = computed(() =>
  store.analysisRows.filter(
    (row) => row.tx.currency === classificationCurrency.value && row.effectiveSigned.lt(0),
  ),
)
const classifiedRows = computed(() =>
  classificationExpenseRows.value.filter(
    (row) =>
      effectiveExpenseCategory(
        row.tx,
        row.annotation,
        store.ledger.categories,
        store.ledger.settings.ownerName,
      ) !== 'uncategorized',
  ),
)
const ownAssetAdjustments = computed(() =>
  summarizeOwnTransfers(
    store.ledger.transactions,
    store.ledger.settings.ownerName,
    classificationCurrency.value,
    store.ledger.annotations,
  ),
)
const scopedPendingRows = computed(() =>
  pendingRows.value.filter(({ tx }) => tx.currency === classificationCurrency.value),
)
const pendingAmount = computed(() =>
  scopedPendingRows.value.reduce((sum, row) => sum.plus(row.effectiveSigned.abs()), new Decimal(0)),
)
const filteredPendingRows = computed(() =>
  (classificationView.value === 'pending'
    ? scopedPendingRows.value
    : classifiedRows.value.filter(
        (row) =>
          classificationView.value === 'all' ||
          row.annotation?.classificationStatus === classificationView.value,
      )
  ).filter(
    ({ tx, annotation }) =>
      (!pendingUnrecognized.value ||
        !(annotation?.merchantKey ?? merchantKeyFor(tx, store.ledger.accounts))) &&
      (!pendingSearch.value ||
        [tx.summary, tx.counterpartyName, tx.sourceRemark, annotation?.userNote].some((text) =>
          text?.toLowerCase().includes(pendingSearch.value.toLowerCase()),
        )),
  ),
)
watch([pendingSearch, pendingUnrecognized, classificationCurrency, classificationView], () => {
  pendingPage.value = 1
  pendingChecked.value = []
  expandedMerchant.value = ''
  merchantExcluded.value = []
})
watch(
  () => filteredPendingRows.value.length,
  (count) => {
    pendingPage.value = Math.min(pendingPage.value, Math.max(1, Math.ceil(count / 100)))
  },
)
const pendingChecked = ref<string[]>([]),
  pendingCategory = ref(''),
  pendingSaving = ref(false)
const qualityPage = ref(1),
  qualitySearch = ref('')
const qualityRows = computed(() => {
  const annotations = new Map(store.ledger.annotations.map((a) => [a.txId, a]))
  return store.ledger.transactions.filter(
    (tx) =>
      tx.quality.length &&
      !annotations.get(tx.txId)?.tags.includes('quality-reviewed') &&
      (!qualitySearch.value ||
        [tx.summary, tx.counterpartyName, ...tx.quality].some((text) => text.includes(qualitySearch.value))),
  )
})
watch(qualitySearch, () => {
  qualityPage.value = 1
})
async function classifyPendingSelection() {
  if (pendingSaving.value) return
  pendingSaving.value = true
  try {
    const result = await store.applyCategoryBatch([...pendingChecked.value], pendingCategory.value)
    feedback.value = resultMessage(result)
    pendingChecked.value = [...result.failed, ...result.conflicts]
  } catch (error) {
    feedback.value = error instanceof Error ? error.message : '批量分类失败'
  } finally {
    pendingSaving.value = false
  }
}
async function reviewQuality(txId: string) {
  const tags = store.ledger.annotations.find((a) => a.txId === txId)?.tags ?? []
  await store.updateAnnotation(txId, { tags: [...new Set([...tags, 'quality-reviewed'])] })
}
const merchantOrder = new Map<string, number>()
const pendingMerchantGroups = computed(() => {
  const groups = new Map<string, { key: string; count: number; amount: Decimal; ids: string[] }>()
  for (const row of scopedPendingRows.value) {
    const key = row.annotation?.merchantKey ?? merchantKeyFor(row.tx, store.ledger.accounts)
    if (!key) continue
    const current = groups.get(key) ?? { key, count: 0, amount: new Decimal(0), ids: [] }
    current.count++
    current.ids.push(row.tx.txId)
    current.amount = current.amount.plus(row.effectiveSigned.abs())
    groups.set(key, current)
  }
  const initial = [...groups.values()].sort(
    (a, b) => b.count - a.count || b.amount.comparedTo(a.amount) || a.key.localeCompare(b.key),
  )
  for (const group of initial)
    if (!merchantOrder.has(group.key)) merchantOrder.set(group.key, merchantOrder.size)
  const excluded = new Set(merchantExcluded.value)
  return initial
    .sort((a, b) => merchantOrder.get(a.key)! - merchantOrder.get(b.key)!)
    .map((group) => ({ ...group, targetCount: group.ids.filter((id) => !excluded.has(id)).length }))
})
const expandedMerchantRows = computed(() => {
  const ids = new Set(
    pendingMerchantGroups.value.find((group) => group.key === expandedMerchant.value)?.ids ?? [],
  )
  return pendingRows.value.filter((row) => ids.has(row.tx.txId))
})
const chartGroups = ['全部', ...new Set(chartRegistry.filter((x) => x.priority === 'P0').map((x) => x.group))]
const visibleCharts = computed(() =>
  p0Charts.filter(
    (c) =>
      (chartGroup.value === '全部' || c.group === chartGroup.value) &&
      (!chartSearch.value ||
        `${c.id} ${c.title} ${c.description}`.toLowerCase().includes(chartSearch.value.toLowerCase())),
  ),
)
const drillSelection = ref<ChartSelection | null>(null)
const drillRows = computed(() =>
  drillSelection.value ? chartTransactions(drillSelection.value, store.analytics, store.ledger) : [],
)
const drillCoverageRows = computed(() => {
  if (drillSelection.value?.chartId !== 'C49') return []
  const accountId =
    drillSelection.value.key ??
    store.ledger.accounts.find((account) => account.displayName === drillSelection.value!.label)?.accountId
  return store.ledger.coverage
    .filter(
      (c) =>
        c.confirmed &&
        c.accountId === accountId &&
        c.currency === store.filter.currency &&
        (!store.filter.from || c.endDate >= store.filter.from) &&
        (!store.filter.to || c.startDate <= store.filter.to),
    )
    .map((c) => ({
      ...c,
      startDate: store.filter.from && store.filter.from > c.startDate ? store.filter.from : c.startDate,
      endDate: store.filter.to && store.filter.to < c.endDate ? store.filter.to : c.endDate,
    }))
})
const categoryOptions = computed(() =>
  store.ledger.categories
    .filter((c) => !c.archived && c.kind === 'expense')
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name)),
)
const drawerEffective = computed(() => store.analysisRows.find((row) => row.tx.txId === drawerTx.value?.txId))
const drawerEligible = computed(() => drawerEffective.value?.effectiveSigned.lt(0) ?? false)
const rulePreview = ref(0)
let rulePreviewTimer: ReturnType<typeof setTimeout> | null = null
watch(
  [ruleField, ruleValue, ruleCategory, rulePriority, () => store.ledger.annotations],
  () => {
    if (rulePreviewTimer) clearTimeout(rulePreviewTimer)
    rulePreviewTimer = setTimeout(() => {
      try {
        if (!ruleCategory.value) {
          rulePreview.value = 0
          return
        }
        const rule = prepareUserRule(
          {
            enabled: true,
            priority: rulePriority.value,
            field: ruleField.value,
            operator: ruleField.value === 'merchantKey' ? 'exact' : 'includes',
            value: ruleValue.value,
            nature: 'expense',
            categoryId: ruleCategory.value,
          },
          store.ledger.rules,
          ruleDraftId.value,
        )
        rulePreview.value = planRuleChanges(store.ledger, [
          ...store.ledger.rules.filter((item) => item.ruleId !== rule.ruleId),
          rule,
        ]).length
      } catch {
        rulePreview.value = 0
        return
      }
    }, 300)
  },
  { immediate: true },
)
onBeforeUnmount(() => {
  if (rulePreviewTimer) clearTimeout(rulePreviewTimer)
})
const bulkSaving = ref(false),
  ruleSaving = ref(false),
  txSaving = ref(false)
const merchantSaving = ref<Record<string, boolean>>({}),
  merchantErrors = ref<Record<string, string>>({})
const categoryCreateTarget = ref('')
const newCategoryName = ref(''),
  newCategorySaving = ref(false)
async function addInlineCategory() {
  if (newCategorySaving.value) return
  newCategorySaving.value = true
  try {
    const id = await store.addCategory(newCategoryName.value, 'expense', null, '#4779b9')
    if (
      categoryCreateTarget.value &&
      pendingMerchantGroups.value.some((group) => group.key === categoryCreateTarget.value)
    )
      merchantCategory.value[categoryCreateTarget.value] = id
    categoryCreateTarget.value = ''
    newCategoryName.value = ''
    feedback.value = '支出类别已新增，可立即选择'
  } catch (error) {
    feedback.value = error instanceof Error ? error.message : '新增失败'
  } finally {
    newCategorySaving.value = false
  }
}
const actionSaving = ref<Record<string, boolean>>({})
async function saveAction(key: string, action: () => Promise<unknown>) {
  if (actionSaving.value[key]) return
  actionSaving.value[key] = true
  try {
    await action()
    feedback.value = '保存完成'
  } catch (error) {
    feedback.value = error instanceof Error ? error.message : '保存失败'
  } finally {
    actionSaving.value[key] = false
  }
}
const drillPage = ref(1)
watch(drillLabel, () => {
  drillPage.value = 1
})
watch(
  () => drillRows.value.length,
  (count) => {
    drillPage.value = Math.min(drillPage.value, Math.max(1, Math.ceil(count / 100)))
  },
)
const recentOverviewRows = computed(() =>
  [...store.analytics.rows]
    .sort(
      (a, b) =>
        b.tx.bookingDate.localeCompare(a.tx.bookingDate) ||
        (b.tx.transactionTime ?? '').localeCompare(a.tx.transactionTime ?? '') ||
        b.tx.sourceRow - a.tx.sourceRow,
    )
    .slice(0, 6),
)
const expandedMerchant = ref(''),
  merchantDetailPage = ref(1),
  merchantExcluded = ref<string[]>([])
const merchantRuleRetries = ref<Record<string, string>>({})
watch(expandedMerchant, () => {
  merchantDetailPage.value = 1
})
async function retryMerchantRule(key: string) {
  const categoryId = merchantRuleRetries.value[key]
  await store.addRule({
    enabled: true,
    priority: 80,
    field: 'merchantKey',
    operator: 'exact',
    value: key,
    nature: 'expense',
    categoryId,
  })
  delete merchantRuleRetries.value[key]
}
watch(
  () => qualityRows.value.length,
  (count) => {
    qualityPage.value = Math.min(qualityPage.value, Math.max(1, Math.ceil(count / 100)))
  },
)
watch(
  () => pendingMerchantGroups.value.find((group) => group.key === expandedMerchant.value)?.count ?? 0,
  (count) => {
    merchantDetailPage.value = Math.min(merchantDetailPage.value, Math.max(1, Math.ceil(count / 50)))
  },
)
function resultMessage(result: {
  succeeded: string[]
  conflicts: string[]
  failed: string[]
  errors: string[]
}) {
  return `成功 ${result.succeeded.length} 笔，冲突 ${result.conflicts.length} 笔，失败/待核对 ${result.failed.length} 笔${result.errors.length ? '；' + result.errors.join('；') : ''}`
}
watch(
  () => store.filter,
  () => {
    ledgerPage.value = 1
    checked.value = []
  },
  { deep: true },
)
watch(
  () => filteredRows.value.length,
  (count) => {
    ledgerPage.value = Math.min(ledgerPage.value, Math.max(1, Math.ceil(count / 50)))
  },
)
watch(page, () => {
  mobileNav.value = false
  if (page.value !== 'data') pdfPanel.value?.clearPasswords()
})
watch(
  () => [store.mode, store.cloudUid],
  () => {
    checked.value = []
    drawerTx.value = null
    merchantOrder.clear()
    merchantCategory.value = {}
    merchantRemember.value = {}
    merchantErrors.value = {}
    merchantRuleRetries.value = {}
    merchantExcluded.value = []
    expandedMerchant.value = ''
    categoryCreateTarget.value = ''
  },
)
let dialogReturnFocus: HTMLElement | null = null
watch([drawerTx, drillLabel], async () => {
  const open = !!drawerTx.value || !!drillLabel.value
  if (open) {
    if (!dialogReturnFocus) dialogReturnFocus = document.activeElement as HTMLElement | null
    await nextTick()
    document.querySelector<HTMLElement>('.detail-drawer button')?.focus()
  } else {
    dialogReturnFocus?.focus()
    dialogReturnFocus = null
  }
})
function dialogKeyboard(event: KeyboardEvent) {
  if (!drawerTx.value && !drillLabel.value) return
  if (event.key === 'Escape') {
    drawerTx.value = null
    drillLabel.value = ''
    return
  }
  if (event.key !== 'Tab') return
  const items = [
    ...document.querySelectorAll<HTMLElement>(
      '.detail-drawer button:not(:disabled), .detail-drawer input:not(:disabled), .detail-drawer select:not(:disabled), .detail-drawer textarea:not(:disabled), .detail-drawer [tabindex="0"]',
    ),
  ].filter((item) => item.offsetParent !== null)
  const first = items[0],
    last = items.at(-1)
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last?.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first?.focus()
  }
}
onMounted(() => document.addEventListener('keydown', dialogKeyboard))
onBeforeUnmount(() => document.removeEventListener('keydown', dialogKeyboard))
watch(
  () => store.sessionVersion,
  () => {
    checked.value = []
    pendingChecked.value = []
    drawerTx.value = null
    drillLabel.value = ''
    restorePlan.value = null
    restoreFile.value = null
    bulkExclusionNote.value = ''
    detailExclusionNote.value = ''
    pendingCategory.value = ''
    pendingPage.value = 1
    qualityPage.value = 1
    store.filter.search = ''
    store.filter.categoryId = ''
    store.filter.merchant = ''
    store.filter.direction = ''
    store.filter.cashflow = ''
  },
)
onMounted(() => {
  document.documentElement.dataset.theme = store.ledger.settings.theme
  void store
    .restoreCloudSession()
    .catch((error) => {
      store.error = error instanceof Error ? error.message : '恢复登录状态失败'
    })
    .finally(() => {
      authReady.value = true
    })
})
watch(
  () => store.ledger.settings.theme,
  (value) => {
    document.documentElement.dataset.theme = value
  },
)
function amount(v: Parameters<typeof formatAmount>[0], currency = store.filter.currency) {
  return formatAmount(v, currency, store.ledger.settings.privacy)
}
const ownerNameDraft = ref('')
const ownerNameSaving = ref(false)
async function saveOwnerName(candidate = ownerNameDraft.value) {
  if (ownerNameSaving.value || store.ownerIdentitySaving) return
  const current = store.ledger.settings.ownerName ?? ''
  if (candidate.normalize('NFKC').trim() !== current && (current || !candidate.trim())) {
    const preview = summarizeOwnTransfers(store.ledger.transactions, candidate)
    if (
      !confirm(
        `将${candidate.trim() ? '替换' : '清空'}本人身份；新识别${preview.count}笔互转。此操作会重算收支，是否确认？`,
      )
    )
      return
  }
  ownerNameSaving.value = true
  try {
    const result = await store.setOwnerIdentity(candidate)
    feedback.value = result.synced
      ? '本人身份已保存；同名记录按自动排除处理，逐笔手动纳入/剔除优先。'
      : '本机排除已生效，身份尚未同步到账本；请查看身份状态并重试。'
    ownerNameDraft.value = ''
    checked.value = []
    pendingChecked.value = []
  } catch (error) {
    feedback.value = error instanceof Error ? error.message : '本人身份保存失败'
  } finally {
    ownerNameSaving.value = false
  }
}
async function identifyMerchantAsOwner(name: string) {
  const matched = summarizeOwnTransfers(store.ledger.transactions, name)
  if (!matched.count) {
    feedback.value = '此商户显示名未匹配原始对手姓名，请打开交易核对后在本人姓名中填写真实户名。'
    return
  }
  await saveOwnerName(name)
}
function setPreset(value: string) {
  preset.value = value
  if (value === '自定义') return
  const date = new Date(`${today}T00:00:00Z`)
  const weekday = date.getUTCDay()
  const previousMonth = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1))
    .toISOString()
    .slice(0, 7)
  const previousYear = String(date.getUTCFullYear() - 1)
  const from: Record<string, string> = {
    今日: today,
    本周: addDays(today, -(weekday === 0 ? 6 : weekday - 1)),
    本月: today.slice(0, 7) + '-01',
    上月: previousMonth + '-01',
    近7日: addDays(today, -6),
    近30日: addDays(today, -29),
    近90日: addDays(today, -89),
    本季度: `${date.getUTCFullYear()}-${String(Math.floor(date.getUTCMonth() / 3) * 3 + 1).padStart(2, '0')}-01`,
    本年: today.slice(0, 4) + '-01-01',
    上年: previousYear + '-01-01',
    全部: '',
  }
  store.filter.from = from[value] ?? ''
  store.filter.to =
    value === '全部'
      ? ''
      : value === '上月'
        ? addDays(today.slice(0, 7) + '-01', -1)
        : value === '上年'
          ? previousYear + '-12-31'
          : today
}
function clearFilters() {
  store.filter = {
    from: '',
    to: '',
    accountIds: [],
    currency: store.ledger.settings.currency,
    nature: '',
    direction: '',
    cashflow: '',
    categoryId: '',
    merchant: '',
    search: '',
  }
  preset.value = '全部'
}
function openTx(tx: Transaction) {
  drawerTx.value = tx
  const a = store.ledger.annotations.find((x) => x.txId === tx.txId)
  detailExclusionReason.value = a?.cashflowReason ?? 'own_transfer'
  detailExclusionNote.value = a?.cashflowNote ?? ''
  editCategory.value = a?.categoryId ?? ''
  editNote.value = a?.userNote ?? ''
  editError.value = ''
  correctionValue.value = ''
  correctionReason.value = ''
  correctionError.value = ''
}
const correctionSaving = ref(false)
async function saveCorrection() {
  if (!drawerTx.value || correctionSaving.value) return
  correctionSaving.value = true
  try {
    await store.correctTransaction(
      drawerTx.value.txId,
      correctionField.value,
      correctionValue.value,
      correctionReason.value,
    )
    correctionError.value = '更正已记录'
    correctionValue.value = ''
    correctionReason.value = ''
  } catch (e) {
    correctionError.value = e instanceof Error ? e.message : '更正失败'
  } finally {
    correctionSaving.value = false
  }
}
async function saveTx() {
  if (!drawerTx.value || txSaving.value || cashflowSaving.value) return
  txSaving.value = true
  const tx = drawerTx.value
  try {
    const old = store.ledger.annotations.find((a) => a.txId === tx.txId)
    await store.updateAnnotation(tx.txId, {
      ...(drawerEligible.value && editCategory.value !== (old?.categoryId ?? '')
        ? { categoryId: editCategory.value || null }
        : {}),
      userNote: editNote.value,
    })
    feedback.value = '交易分类与备注已保存'
    if (drawerTx.value === tx) drawerTx.value = null
  } catch (e) {
    editError.value = e instanceof Error ? e.message : '保存失败'
  } finally {
    txSaving.value = false
  }
}
async function applyCashflowTreatment(treatment: CashflowTreatment, single = false) {
  if (cashflowSaving.value || bulkSaving.value || txSaving.value) return
  const ids = single && drawerTx.value ? [drawerTx.value.txId] : single ? [] : [...checked.value]
  if (!ids.length) {
    feedback.value = '请先选择交易记录'
    return
  }
  const reason = single ? detailExclusionReason.value : bulkExclusionReason.value
  const note = single ? detailExclusionNote.value : bulkExclusionNote.value
  cashflowSaving.value = true
  if (single) editError.value = ''
  try {
    const result = await store.setCashflowTreatment(ids, treatment, reason, note)
    const action =
      treatment === 'exclude' ? '剔除收支' : treatment === 'include' ? '手动纳入收支' : '恢复自动判断'
    const message = `${action}：${resultMessage(result)}；未改动/不存在 ${result.skipped.length} 笔。首页、月度收支和图表已按已确认的结果重新计算。`
    feedback.value = message
    if (single) editError.value = message
    else checked.value = [...result.failed, ...result.conflicts]
  } catch (error) {
    const message = error instanceof Error ? error.message : '收支统计标记保存失败'
    feedback.value = message
    if (single) editError.value = message
  } finally {
    cashflowSaving.value = false
  }
}
async function applyBulk() {
  if (!checked.value.length || bulkSaving.value || cashflowSaving.value) return
  bulkSaving.value = true
  const ids = [...checked.value],
    category = bulkCategory.value
  try {
    const result = await store.applyCategoryBatch(ids, category)
    feedback.value = `${resultMessage(result)}；跳过 ${result.skipped.length} 笔（仅处理非本人负数）`
    checked.value = [...result.failed, ...result.conflicts]
  } catch (e) {
    feedback.value = e instanceof Error ? e.message : '批量分类失败'
  } finally {
    bulkSaving.value = false
  }
}
async function saveRule() {
  if (!ruleValue.value.trim() || ruleSaving.value) return
  const count = rulePreview.value
  ruleSaving.value = true
  try {
    if (!ruleCategory.value) throw new Error('标准化商户规则必须选择一项支出类别')
    await store.addRule(
      {
        enabled: true,
        priority: rulePriority.value,
        field: ruleField.value,
        operator: ruleField.value === 'merchantKey' ? 'exact' : 'includes',
        value: ruleValue.value.trim(),
        nature: 'expense',
        categoryId: ruleCategory.value || null,
      },
      ruleDraftId.value,
    )
    ruleDraftId.value = crypto.randomUUID()
    feedback.value = `规则已保存，按当前优先级预计更新 ${count} 笔未锁定记录。点击“应用规则”后生效。`
    ruleValue.value = ''
  } catch (error) {
    feedback.value = error instanceof Error ? error.message : '规则保存失败'
  } finally {
    ruleSaving.value = false
  }
}
async function confirmMerchant(key: string) {
  if (merchantSaving.value[key]) return
  const groupIds = pendingMerchantGroups.value.find((group) => group.key === key)?.ids ?? []
  const ids = groupIds.filter((id) => !merchantExcluded.value.includes(id))
  const category = merchantCategory.value[key],
    remember = merchantRemember.value[key] !== false && ids.length === groupIds.length
  merchantSaving.value[key] = true
  merchantErrors.value[key] = ''
  try {
    if (category === '__own_transfer__') {
      const result = await store.setCashflowTreatment(ids, 'exclude', 'own_transfer')
      feedback.value = `本人互转剔除收支：${resultMessage(result)}`
      if (result.failed.length || result.conflicts.length) merchantErrors.value[key] = feedback.value
      return
    }
    const result = await store.confirmMerchantGroup(key, category, remember, ids)
    const message = `${resultMessage(result)}；${result.ruleSaved ? '未来规则已保存' : remember ? '未来规则未保存' : '仅本次分类'}${result.ruleError ? '：' + result.ruleError : ''}`
    feedback.value = message
    if (result.ruleError) merchantRuleRetries.value[key] = category
    if (result.failed.length || result.conflicts.length || result.ruleError)
      merchantErrors.value[key] = message
    else {
      delete merchantCategory.value[key]
      delete merchantRemember.value[key]
      merchantExcluded.value = merchantExcluded.value.filter((id) => !ids.includes(id))
    }
  } catch (error) {
    merchantErrors.value[key] = error instanceof Error ? error.message : '同商户确认失败'
  } finally {
    merchantSaving.value[key] = false
  }
}
async function addCoverage() {
  if (
    !coverageAccount.value ||
    !coverageFrom.value ||
    !coverageTo.value ||
    coverageFrom.value > coverageTo.value
  ) {
    feedback.value = '请填写有效的账户与起止日期'
    return
  }
  if (actionSaving.value.coverage) return
  actionSaving.value.coverage = true
  const coverageId = crypto.randomUUID()
  store.ledger.coverage.push({
    coverageId,
    accountId: coverageAccount.value,
    currency: coverageCurrency.value,
    startDate: coverageFrom.value,
    endDate: coverageTo.value,
    confirmed: true,
    source: '用户确认账单查询范围',
  })
  try {
    await store.persist()
    feedback.value = '覆盖区间已记录'
  } catch (error) {
    store.ledger.coverage = store.ledger.coverage.filter((c) => c.coverageId !== coverageId)
    feedback.value = error instanceof Error ? error.message : '覆盖区间保存失败'
  } finally {
    actionSaving.value.coverage = false
  }
}
function changeTheme() {
  void saveAction('theme', () =>
    store.updateSettings({ theme: store.ledger.settings.theme === 'light' ? 'dark' : 'light' }),
  )
}
function changePrivacy() {
  void saveAction('privacy', () => store.updateSettings({ privacy: !store.ledger.settings.privacy }))
}
function exportBackup() {
  if (store.ledger.settings.privacy || (store.mode === 'cloud' && store.cloudStatus !== '已同步')) {
    feedback.value = '请先关闭隐私模式并等待同步完成'
    return
  }
  if (store.mode === 'demo') {
    feedback.value = '演示模式不导出真实备份'
    return
  }
  downloadBlob(backupBlob(store.ledger), `finance-backup-${today}.json`)
}
async function previewRestore(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0]
  if (!file) return
  restoreFile.value = file
  try {
    if (file.size > 50 * 1024 * 1024) throw new Error('备份文件超过 50 MB，无法在浏览器安全预检')
    restorePlan.value = validateBackup(JSON.parse(await file.text()))
    feedback.value = `备份结构预检通过：${restorePlan.value.transactions.length} 笔、${restorePlan.value.accounts.length} 个账户；${buildRefundIndex(restorePlan.value).invalid.length} 项无效退款会隔离且不抵扣。选择合并或替换及本人身份后再确认。`
  } catch (e) {
    restorePlan.value = null
    feedback.value = e instanceof Error ? e.message : '备份格式错误'
  }
}
const restoringBackup = ref(false)
async function applyRestore() {
  if (!restorePlan.value || store.mode !== 'local' || restoringBackup.value) return
  restoringBackup.value = true
  try {
    const next = JSON.parse(JSON.stringify(store.ledger)) as Ledger
    if (restoreMode.value === 'replace') {
      if (!confirm(`将替换当前本地账本 ${next.transactions.length} 笔交易。请确认已备份。`)) return
      await store.setLedger(restorePlan.value, restoreIdentity.value === 'backup')
    } else {
      const merge = planBackupMerge(next, restorePlan.value)
      if (merge.conflicts.length)
        throw new Error(
          `合并已停止，未修改账本；${merge.conflicts.length}项冲突：${merge.conflicts.join('；')}。请先核对备份，或明确选择替换并确认。`,
        )
      if (restoreIdentity.value === 'backup')
        merge.ledger.settings.ownerName = restorePlan.value.settings.ownerName
      await store.setLedger(validateBackup(merge.ledger), restoreIdentity.value === 'backup')
    }
    restorePlan.value = null
    restoreFile.value = null
    feedback.value = '备份已恢复，图表已更新'
  } catch (error) {
    feedback.value = error instanceof Error ? error.message : '备份恢复失败，原账本未更改'
  } finally {
    restoringBackup.value = false
  }
}
const revokingBatchId = ref('')
const revokeProgress = ref<{ done: number; total: number } | null>(null)
const revokeMessage = ref('')
async function removeBatch(id: string) {
  if (store.mode === 'demo') {
    feedback.value = '演示账本不能撤销批次'
    return
  }
  if (revokingBatchId.value) return
  const batch = store.ledger.batches.find((b) => b.batchId === id)
  if (!batch) return
  if (
    !confirm(`撤销批次 ${id.slice(0, 8)}，可能删除仅属于此批次的 ${batch.count} 笔交易及其分类。请先备份。`)
  )
    return
  revokingBatchId.value = id
  revokeProgress.value = null
  revokeMessage.value = '正在准备撤销批次…'
  try {
    const result = await store.removeBatch(id, (done, total) => {
      revokeProgress.value = { done, total }
      revokeMessage.value = total
        ? `正在撤销批次：已处理 ${done} / ${total} 条记录…`
        : '正在清理批次记录…'
    })
    const summary = `批次已撤销：本次删除${result.removed}笔、保留其他有效来源${result.retained}笔；原有退款缺失端点会列为无效待核对`
    revokeMessage.value = summary
    feedback.value = summary
  } catch (error) {
    const msg = error instanceof Error ? error.message : '撤销失败'
    revokeMessage.value = msg
    feedback.value = msg
  } finally {
    revokingBatchId.value = ''
    revokeProgress.value = null
  }
}
async function exportXlsx() {
  const blob = await exportStandardXlsx(
    filteredRows.value.map((x) => x.tx),
    store.ledger.accounts,
  )
  downloadBlob(blob, `finance-transactions-${today}.xlsx`)
}
function chartPoint(selection: ChartSelection) {
  drillSelection.value = selection
  drillLabel.value = selection.label || selection.seriesName || '图表依据'
}
function openMerchant(name: string) {
  store.filter.merchant = name
  page.value = 'ledger'
}
async function applyRulesAndNotify() {
  try {
    if (ruleSaving.value) return
    ruleSaving.value = true
    const result = await store.applyRules()
    feedback.value = resultMessage(result)
  } catch (error) {
    feedback.value = error instanceof Error ? error.message : '规则应用失败'
  } finally {
    ruleSaving.value = false
  }
}
function openDrillTransaction(tx: Transaction) {
  drillLabel.value = ''
  openTx(tx)
}
</script>

<template>
  <div v-if="store.mode === 'guest'" class="entry-shell">
    <div class="entry-card">
      <div class="entry-brand">
        <img :src="brandMarkUrl" alt="财务分析中心" width="58" height="58" />
        <div>
          <h1>个人财务分析中心</h1>
          <p>登录后打开你的 Firebase 云账本</p>
        </div>
      </div>
      <p v-if="!authReady" class="entry-loading" role="status">正在恢复登录状态…</p>
      <template v-else>
        <CloudPanel />
        <div class="entry-modes">
          <span>也可以主动选择独立账本：</span>
          <button class="ghost" type="button" @click="store.switchMode('local')">使用本地账本</button>
          <button class="ghost" type="button" @click="store.switchMode('demo')">查看虚构演示</button>
        </div>
      </template>
    </div>
  </div>
  <div v-else class="app-shell">
    <aside class="sidebar" :class="{ collapsed: navCollapsed, mobile: mobileNav }">
      <div class="brand">
        <img
          class="brand-mark"
          :src="brandMarkUrl"
          alt="财务分析中心"
          width="40"
          height="40"
          decoding="async"
          fetchpriority="high"
        />
        <div v-if="!navCollapsed" class="brand-copy">
          <strong>财务分析中心</strong><small>PERSONAL FINANCE</small>
        </div>
      </div>
      <div class="workspace-chip">
        <span class="workspace-dot"></span
        ><span v-if="!navCollapsed">{{
          store.mode === 'demo' ? '虚构演示账本' : store.mode === 'local' ? '本地私人账本' : 'Firebase 云账本'
        }}</span>
      </div>
      <nav aria-label="主导航">
        <template v-for="group in ['分析', '管理']" :key="group"
          ><div v-if="!navCollapsed" class="nav-group">{{ group }}</div>
          <button
            v-for="item in nav.filter((x) => x.group === group)"
            :key="item.id"
            type="button"
            :class="['nav-item', { active: page === item.id }]"
            :title="item.name"
            @click="page = item.id"
          >
            <component :is="item.icon" :size="19" :stroke-width="1.8" /><span v-if="!navCollapsed">{{
              item.name
            }}</span>
          </button></template
        >
      </nav>
      <div class="sidebar-foot">
        <button class="collapse-button" type="button" @click="navCollapsed = !navCollapsed">
          <PanelLeftOpen v-if="navCollapsed" :size="18" /><PanelLeftClose v-else :size="18" /><span
            v-if="!navCollapsed"
            >收起侧栏</span
          >
        </button>
        <div v-if="!navCollapsed" class="sidebar-note">数据留在当前模式的独立账本中</div>
      </div>
    </aside>
    <div class="main-shell">
      <header class="topbar">
        <button
          class="mobile-menu icon-button"
          type="button"
          aria-label="打开导航"
          @click="mobileNav = !mobileNav"
        >
          <ListFilter :size="20" />
        </button>
        <div class="topbar-location">
          <span class="breadcrumb">工作台 / {{ title }}</span
          ><span class="topbar-date">{{ today }}</span>
        </div>
        <div class="topbar-actions">
          <span class="mode-pill" :class="store.mode">{{
            store.mode === 'demo' ? '演示模式' : store.mode === 'local' ? '仅本地' : '云同步'
          }}</span><button
            class="icon-button"
            type="button"
            :title="store.ledger.settings.privacy ? '关闭隐私模式' : '开启隐私模式'"
            @click="changePrivacy"
          >
            <Shield :size="18" /></button
          ><button class="icon-button" type="button" title="切换主题" @click="changeTheme">
            <Sun v-if="store.ledger.settings.theme === 'dark'" :size="18" /><Moon v-else :size="18" />
          </button>
        </div>
      </header>
      <main class="main-content">
        <div class="page-title">
          <div>
            <span class="eyebrow">PERSONAL FINANCE / {{ title }}</span>
            <h1>{{ title }}</h1>
            <p>{{ subtitle }}</p>
          </div>
          <div class="title-actions">
            <button class="ghost" type="button" @click="page = 'data'"><Upload :size="17" />导入流水</button
            ><button class="primary" type="button" @click="page = 'charts'">
              <ChartColumnIncreasing :size="17" />探索图表
            </button>
          </div>
        </div>
        <p v-if="!store.ledger.settings.ownerName" role="status" class="muted">
          尚未配置本人姓名，当前收支未排除本人互转。请到设置填写户名并保存。
        </p>
        <p
          v-if="
            store.ledger.settings.ownerName &&
            (store.ownerIdentityStatus === 'local-only' || store.ownerIdentityStatus === 'conflict')
          "
          class="notice warning"
          role="status"
        >
          本人互转排除已在本机生效；身份尚未同步到账本。{{ store.ownerIdentityError }}
        </p>
        <section v-if="!['data', 'settings', 'classification'].includes(page)" class="filter-panel">
          <div class="filter-top">
            <div class="filter-title"><ListFilter :size="17" /> 全局筛选 <span>所有图表与明细共用</span></div>
            <button class="text-button" type="button" @click="clearFilters">
              <RotateCcw :size="14" /> 清除筛选
            </button>
          </div>
          <div class="filter-grid">
            <label
              >时间范围<select v-model="preset" @change="setPreset(preset)">
                <option
                  v-for="p in [
                    '今日',
                    '本周',
                    '本月',
                    '上月',
                    '近7日',
                    '近30日',
                    '近90日',
                    '本季度',
                    '本年',
                    '上年',
                    '全部',
                    '自定义',
                  ]"
                  :key="p"
                >
                  {{ p }}
                </option>
              </select></label
            ><label
              >起始日期<input v-model="store.filter.from" type="date" @change="preset = '自定义'" /></label
            ><label>结束日期<input v-model="store.filter.to" type="date" @change="preset = '自定义'" /></label
            ><label
              >币种<select v-model="store.filter.currency">
                <option
                  v-for="c in [...new Set(['CNY', ...store.ledger.transactions.map((t) => t.currency)])]"
                  :key="c"
                >
                  {{ c }}
                </option>
              </select></label
            >
            <div class="account-filter">
              <span>账户</span>
              <details>
                <summary>
                  {{
                    store.filter.accountIds.length
                      ? `已选 ${store.filter.accountIds.length} 个账户`
                      : '全部账户'
                  }}
                </summary>
                <div class="account-filter-options">
                  <label v-for="a in store.ledger.accounts" :key="a.accountId"
                    ><input v-model="store.filter.accountIds" type="checkbox" :value="a.accountId" />{{
                      a.displayName
                    }}</label
                  >
                </div>
              </details>
            </div>
          </div>
        </section>
        <div v-if="feedback" class="notice feedback" role="status">
          {{ feedback }} <button type="button" aria-label="关闭提示" @click="feedback = ''">×</button>
        </div>
        <p
          v-if="
            store.filter.from &&
            store.filter.to &&
            store.filter.from > store.filter.to &&
            !['data', 'settings', 'classification'].includes(page)
          "
          class="notice warning"
          role="alert"
        >
          起始日期不能晚于结束日期，请修正日期范围。
        </p>
        <p
          v-if="store.analytics.rangeTruncated && !['data', 'settings', 'classification'].includes(page)"
          class="notice warning"
        >
          范围超过100年，仅绘制有记录的日期；收入支出和日均仍按完整选区计算。请缩小日期以查看连续日历。
        </p>
        <p v-if="!['data', 'settings', 'classification'].includes(page)" class="muted">
          当前统计范围已剔除 {{ store.analytics.excludedCashflowCount }} 笔：转入
          {{ amount(store.analytics.excludedInflow) }}、转出
          {{ amount(store.analytics.excludedOutflow) }}；手动纳入/剔除优先于姓名自动判断。
        </p>
        <template v-if="page === 'overview'"
          ><div class="kpi-grid">
            <div class="kpi-card featured">
              <span>收入（正数）</span><strong>{{ amount(store.analytics.inflow) }}</strong
              ><small>正数交易相加；本人互转按姓名配置识别</small>
            </div>
            <div class="kpi-card">
              <span>支出（负数）</span><strong>{{ amount(store.analytics.outflow) }}</strong
              ><small>{{ store.analytics.expenseCount }} 笔负数交易；本人互转按姓名配置识别</small>
            </div>
            <div class="kpi-card">
              <span>交易笔数</span><strong>{{ store.analytics.rows.length }} 笔</strong
              ><small
                >其中 {{ store.analytics.excludedCashflowCount }} 笔已剔除收支（本人互转
                {{ store.analytics.excludedTransferCount }} 笔）</small
              >
            </div>
            <div class="kpi-card">
              <span>结余</span><strong>{{ amount(store.analytics.surplus) }}</strong
              ><small>收入减支出；本人互转按姓名配置识别</small>
            </div>
            <div class="kpi-card">
              <span>日均支出</span
              ><strong>{{
                store.analytics.dailyAverage ? amount(store.analytics.dailyAverage) : 'N/A'
              }}</strong
              ><small>{{ store.analytics.selectedDays }} 个选中自然日 · 已记录日均，完整性未必已确认</small>
            </div>
            <div class="kpi-card alert">
              <span>支出待分类</span><strong>{{ store.analytics.pendingCount }} 笔</strong
              ><small>待分类支出 {{ amount(store.analytics.unknownOutflow) }}</small>
            </div>
          </div>
          <div class="section-heading dashboard-heading">
            <div>
              <span class="eyebrow">OVERVIEW</span>
              <h2>关键趋势</h2>
            </div>
            <button class="text-button" type="button" @click="page = 'charts'">
              查看全部 {{ p0Charts.length }} 张图表 →
            </button>
          </div>
          <div class="charts-grid">
            <ChartCard
              v-for="id in ['C01', 'C06', 'C13']"
              :id="id"
              :key="id"
              :analytics="store.analytics"
              :ledger="store.ledger"
              :filter="store.filter"
              :privacy="store.ledger.settings.privacy"
              @point="chartPoint"
            />
          </div>
          <div class="dashboard-bottom">
            <section class="panel">
              <div class="section-heading">
                <div>
                  <span class="eyebrow">RECENT ACTIVITY</span>
                  <h2>最近交易</h2>
                </div>
                <button class="text-button" type="button" @click="page = 'ledger'">查看总账 →</button>
              </div>
              <div class="mini-list">
                <button
                  v-for="row in recentOverviewRows"
                  :key="row.tx.txId"
                  type="button"
                  @click="openTx(row.tx)"
                >
                  <span class="mini-icon">{{
                    store.ledger.settings.privacy ? '•' : row.tx.counterpartyName.slice(0, 1) || '账'
                  }}</span
                  ><span
                    class="mini-main"
                    ><strong>{{
                      store.ledger.settings.privacy
                        ? '••••'
                        : row.tx.counterpartyName || row.tx.summary || '未命名交易'
                    }}</strong
                    ><small
                      >{{ row.tx.bookingDate }} ·
                      {{
                        transactionCategoryLabel(
                          row.tx,
                          row.annotation,
                          store.ledger.categories,
                          store.ledger.settings.ownerName,
                        )
                      }}</small
                    ></span
                  ><span
                    class="mini-amount"
                    :class="moneyDecimal(row.tx.amount).gte(0) ? 'positive' : 'negative'"
                    >{{ amount(row.tx.amount, row.tx.currency) }}</span
                  >
                </button>
                <div v-if="!filteredRows.length" class="empty-small">
                  当前范围没有交易。可切换日期或导入流水。
                </div>
              </div>
            </section>
            <section class="panel action-panel">
              <div class="section-heading">
                <div>
                  <span class="eyebrow">NEXT STEPS</span>
                  <h2>需要处理</h2>
                </div>
              </div>
              <div class="action-item">
                <div class="action-number">{{ store.analytics.pendingCount }}</div>
                <div>
                  <strong>待分类支出</strong>
                  <p>{{ amount(store.analytics.unknownOutflow) }} 支出类别待定，金额已计入总支出。</p>
                </div>
                <button class="text-button" type="button" @click="page = 'classification'">去处理 →</button>
              </div>
              <div class="action-item">
                <div class="action-number">{{ store.ledger.coverage.filter((x) => x.confirmed).length }}</div>
                <div>
                  <strong>覆盖区间</strong>
                  <p>登记完整账单范围，可区分零消费与缺失。</p>
                </div>
                <button class="text-button" type="button" @click="page = 'accounts'">管理 →</button>
              </div>
              <div class="action-item">
                <div class="action-number">{{ store.ledger.batches.length }}</div>
                <div>
                  <strong>导入批次</strong>
                  <p>追踪数据来源、备份与恢复。</p>
                </div>
                <button class="text-button" type="button" @click="page = 'data'">查看 →</button>
              </div>
            </section>
          </div></template
        >
        <template v-else-if="page === 'cashflow'"
          ><section class="panel">
            <h2>月度收支核对</h2>
            <div class="segmented">
              <button
                type="button"
                :class="{ active: cashflowView === 'effective' }"
                @click="cashflowView = 'effective'"
              >
                实际收支（退款冲销后）</button
              ><button
                type="button"
                :class="{ active: cashflowView === 'raw' }"
                @click="cashflowView = 'raw'"
              >
                原始银行资金流
              </button>
            </div>
            <p>
              实际收支按原消费日期、原支付账户，含截至当前已确认退款；跨期/单账户实际收支不等于该期银行变动。
            </p>
            <table v-if="cashflowView === 'raw'">
              <thead>
                <tr>
                  <th>月份</th>
                  <th>原始入账</th>
                  <th>原始出账</th>
                  <th>原始笔数</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="month in store.analytics.rawMonthly" :key="month.key">
                  <td>{{ month.key }}</td>
                  <td>{{ amount(month.inflow) }}</td>
                  <td>{{ amount(month.outflow) }}</td>
                  <td>{{ month.count }}</td>
                </tr>
              </tbody>
            </table>
            <p v-if="cashflowView === 'raw'">
              原始视图含本人互转、手动剔除及退款发生额，不作为实际收入或消费。
            </p>
            <p>收入、支出和图表只计算纳入记录；剔除金额单列，原始流水仍保留。</p>
            <div v-if="cashflowView === 'effective'" class="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>月份</th>
                    <th>收入</th>
                    <th>支出</th>
                    <th>结余</th>
                    <th>已剔除笔数</th>
                    <th>剔除转入</th>
                    <th>剔除转出</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="month in store.analytics.monthly" :key="month.key">
                    <td>{{ month.key }}</td>
                    <td>{{ amount(month.inflow) }}</td>
                    <td>{{ amount(month.outflow) }}</td>
                    <td>{{ amount(month.inflow.minus(month.outflow)) }}</td>
                    <td>{{ month.excludedCount }}</td>
                    <td>{{ amount(month.excludedInflow) }}</td>
                    <td>{{ amount(month.excludedOutflow) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
          <div class="metric-ribbon">
            <span
              >收入（已执行剔除及退款冲销） <b>{{ amount(store.analytics.inflow) }}</b></span
            ><span
              >支出（已执行剔除及退款冲销） <b>{{ amount(store.analytics.outflow) }}</b></span
            ><span
              >交易笔数 <b>{{ store.analytics.rows.length }} 笔</b></span
            ><span
              >结余 <b>{{ amount(store.analytics.surplus) }}</b></span
            >
          </div>
          <div class="charts-grid">
            <ChartCard
              v-for="id in ['C02', 'C03', 'C04', 'C05', 'C07', 'C08', 'C10', 'C11', 'C12', 'C50']"
              :id="id"
              :key="id"
              :analytics="store.analytics"
              :ledger="store.ledger"
              :filter="store.filter"
              :privacy="store.ledger.settings.privacy"
              @point="chartPoint"
            /></div
        ></template>
        <template v-else-if="page === 'spending'"
          ><div class="metric-ribbon">
            <span
              >待分类
              <b
                >{{ amount(store.analytics.unknownOutflow) }} · {{ store.analytics.pendingCount }} 笔</b
              ></span
            >
            <span
              >支出总额 <b>{{ amount(store.analytics.gross) }}</b></span
            ><span
              >已标记退款流入 <b>{{ amount(store.analytics.refund) }}</b></span
            ><span
              >中位单笔 <b>{{ store.analytics.median ? amount(store.analytics.median) : 'N/A' }}</b></span
            ><span
              >平均客单
              <b>{{ store.analytics.averageTicket ? amount(store.analytics.averageTicket) : 'N/A' }}</b></span
            >
          </div>
          <div class="charts-grid">
            <ChartCard
              v-for="id in [
                'C13',
                'C14',
                'C15',
                'C16',
                'C18',
                'C19',
                'C20',
                'C21',
                'C22',
                'C23',
                'C25',
                'C26',
                'C29',
              ]"
              :id="id"
              :key="id"
              :analytics="store.analytics"
              :ledger="store.ledger"
              :filter="store.filter"
              :privacy="store.ledger.settings.privacy"
              @point="chartPoint"
            /></div
        ></template>
        <template v-else-if="page === 'merchants'"
          ><div class="metric-ribbon">
            <span
              >已识别商户 <b>{{ store.analytics.merchants.size }}</b></span
            ><span
              >负数交易笔数 <b>{{ store.analytics.expenseCount }}</b></span
            ><span
              >平均客单
              <b>{{ store.analytics.averageTicket ? amount(store.analytics.averageTicket) : 'N/A' }}</b></span
            >
          </div>
          <div class="charts-grid">
            <ChartCard
              v-for="id in ['C30', 'C31', 'C33']"
              :id="id"
              :key="id"
              :analytics="store.analytics"
              :ledger="store.ledger"
              :filter="store.filter"
              :privacy="store.ledger.settings.privacy"
              @point="chartPoint"
            />
          </div>
          <section class="panel">
            <div class="section-heading"><h2>商户明细</h2></div>
            <div class="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>商户</th>
                    <th>金额</th>
                    <th>笔数</th>
                    <th>平均客单</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="[name, item] in [...store.analytics.merchants].sort((a, b) =>
                      b[1].amount.comparedTo(a[1].amount),
                    )"
                    :key="name"
                  >
                    <td>{{ store.ledger.settings.privacy ? '••••' : name }}</td>
                    <td>{{ amount(item.amount) }}</td>
                    <td>{{ item.count }}</td>
                    <td>{{ amount(item.amount.div(item.count)) }}</td>
                    <td>
                      <button class="text-button" type="button" @click="openMerchant(name)">查看交易</button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section></template
        >
        <template v-else-if="page === 'charts'"
          ><section class="panel chart-catalog">
            <div class="section-heading">
              <div>
                <span class="eyebrow">ANALYTICS LIBRARY</span>
                <h2>图表目录</h2>
                <p>
                  {{ visibleCharts.length }} / {{ p0Charts.length }} 张图表 · 金额统一按
                  {{ store.filter.currency }} 计算
                </p>
              </div>
            </div>
            <div class="catalog-toolbar">
              <label class="search-field"
                ><Search :size="17" /><input v-model="chartSearch" placeholder="搜索图表 ID、标题或说明"
              /></label>
              <div class="chip-row">
                <button
                  v-for="g in chartGroups"
                  :key="g"
                  class="chip"
                  :class="{ active: chartGroup === g }"
                  type="button"
                  @click="chartGroup = g"
                >
                  {{ g }}
                </button>
              </div>
            </div>
          </section>
          <div class="charts-grid">
            <ChartCard
              v-for="chart in visibleCharts"
              :id="chart.id"
              :key="chart.id"
              :analytics="store.analytics"
              :ledger="store.ledger"
              :filter="store.filter"
              :privacy="store.ledger.settings.privacy"
              @point="chartPoint"
            /></div
        ></template>
        <template v-else-if="page === 'ledger'"
          ><section class="panel">
            <div class="section-heading">
              <div>
                <span class="eyebrow">TRANSACTION LEDGER</span>
                <p v-if="!store.ledger.settings.ownerName" role="status">
                  尚未配置本人姓名，当前未排除本人互转。请到设置填写并保存。
                </p>
                <p
                  v-if="store.filter.from && store.filter.to && store.filter.from > store.filter.to"
                  role="alert"
                >
                  起始日期不能晚于结束日期。
                </p>
                <h2>
                  交易明细 <span class="count">{{ filteredRows.length }}</span>
                </h2>
                <p>
                  全账本 {{ store.ledger.transactions.length }} 笔；当前统计范围原始
                  {{ store.analytics.rows.length }} 笔、已剔除收支
                  {{ store.analytics.excludedCashflowCount }} 笔（本人互转
                  {{ store.analytics.excludedTransferCount }} 笔）、纳入收支
                  {{ store.analytics.flowRows.length }} 笔；未完成批次
                  {{ store.ledger.batches.filter((b) => b.status !== 'complete').length }} 个。
                </p>
                <p>收入与支出按金额正负统计，排除已配置姓名的本人互转；分类不改变收支。</p>
              </div>
              <div class="button-row">
                <button
                  class="ghost"
                  type="button"
                  :disabled="store.ledger.settings.privacy"
                  @click="downloadBlob(exportCsv(filteredRows.map((x) => x.tx)), `finance-${today}.csv`)"
                >
                  <Download :size="16" />CSV</button
                ><button
                  class="ghost"
                  type="button"
                  :disabled="store.ledger.settings.privacy"
                  @click="exportXlsx"
                >
                  <Download :size="16" />XLSX
                </button>
              </div>
            </div>
            <div class="ledger-toolbar">
              <label class="search-field"
                ><Search :size="17" /><input
                  v-model="store.filter.search"
                  placeholder="搜索摘要、对手或备注" /></label
              ><span v-if="store.filter.merchant" class="status-pill"
                >商户：{{ store.ledger.settings.privacy ? '••••' : store.filter.merchant
                }}<button class="text-button" type="button" @click="store.filter.merchant = ''">清除</button></span
              ><select v-model="store.filter.direction" aria-label="筛选资金方向">
                <option value="">全部方向</option>
                <option value="inflow">入账（非本人）</option>
                <option value="outflow">出账（非本人）</option>
                <option value="own">个人资产调整（本人互转）</option>
                <option value="zero">零金额</option></select
              ><select v-model="store.filter.cashflow" aria-label="筛选收支统计状态">
                <option value="">全部统计状态</option>
                <option value="included">纳入收支</option>
                <option value="excluded">已剔除收支</option>
                <option value="manual">仅手动剔除</option></select
              ><select v-model="store.filter.categoryId" aria-label="筛选分类">
                <option value="">全部分类</option>
                <option value="__excluded__">已剔除收支（含本人互转）</option>
                <option value="uncategorized">支出待分类</option>
                <option v-for="c in categoryOptions" :key="c.categoryId" :value="c.categoryId">
                  {{ c.name }}
                </option></select
              ><select v-model="ledgerSort" aria-label="排序">
                <option value="date-desc">日期最新</option>
                <option value="date-asc">日期最早</option>
                <option value="amount-desc">金额最大</option>
                <option value="amount-asc">金额最小</option>
              </select>
            </div>
            <div v-if="checked.length" class="bulk-bar">
              <span>已选择 {{ checked.length }} 笔</span
              ><select v-model="bulkCategory" aria-label="批量类别">
                <option value="">无类别</option>
                <option v-for="c in categoryOptions" :key="c.categoryId" :value="c.categoryId">
                  {{ c.name }}
                </option></select
              ><button
                class="primary"
                type="button"
                :disabled="bulkSaving || cashflowSaving"
                @click="applyBulk"
              >
                {{ bulkSaving ? '正在保存…' : '确认批量分类（仅非本人负数）' }}
              </button>
              <label
                >剔除原因<select v-model="bulkExclusionReason" :disabled="cashflowSaving">
                  <option value="own_transfer">本人互转</option>
                  <option value="asset_adjustment">个人资产调整</option>
                  <option value="other">其他非资产变动</option>
                </select></label
              >
              <input
                v-if="!store.ledger.settings.privacy"
                v-model="bulkExclusionNote"
                maxlength="300"
                placeholder="剔除说明（可选，不改原备注）"
                :disabled="cashflowSaving"
              />
              <button
                type="button"
                :disabled="cashflowSaving || bulkSaving"
                @click="applyCashflowTreatment('exclude')"
              >
                {{ cashflowSaving ? '正在保存统计标记…' : '剔除所选交易的收支统计' }}
              </button>
              <button
                type="button"
                :disabled="cashflowSaving || bulkSaving"
                @click="applyCashflowTreatment('include')"
              >
                恢复纳入所选交易
              </button>
              <button
                type="button"
                :disabled="cashflowSaving || bulkSaving"
                @click="applyCashflowTreatment('auto')"
              >
                恢复自动判断
              </button>
            </div>
            <div class="table-scroll">
              <table class="ledger-table">
                <thead>
                  <tr>
                    <th>选择</th>
                    <th>日期 / 时间</th>
                    <th>账户</th>
                    <th>摘要 / 对手</th>
                    <th>方向 / 类别</th>
                    <th>金额</th>
                    <th>余额</th>
                    <th>核对</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="row in pagedRows" :key="row.tx.txId" @click="openTx(row.tx)">
                    <td @click.stop>
                      <input
                        v-model="checked"
                        type="checkbox"
                        :value="row.tx.txId"
                        :aria-label="`选择 ${row.tx.bookingDate} 交易`"
                      />
                    </td>
                    <td>
                      {{ row.tx.bookingDate }}<small>{{ row.tx.transactionTime || '时间未知' }}</small>
                    </td>
                    <td>
                      {{ store.ledger.accounts.find((a) => a.accountId === row.tx.accountId)?.displayName }}
                    </td>
                    <td>
                      <strong>{{
                        store.ledger.settings.privacy ? '••••' : row.tx.summary || '—'
                      }}</strong><small>{{
                        store.ledger.settings.privacy ? '••••' : row.tx.counterpartyName || '对手未知'
                      }}</small>
                    </td>
                    <td>
                      <span
                        class="nature-badge"
                        :class="
                          deriveTransactionFacts(row.tx, store.ledger.settings.ownerName, row.annotation)
                            .ownTransfer
                            ? 'internal_transfer'
                            : moneyDecimal(row.tx.amount).gt(0)
                              ? 'income'
                              : moneyDecimal(row.tx.amount).lt(0)
                                ? 'expense'
                                : 'zero'
                        "
                        >{{
                          deriveTransactionFacts(row.tx, store.ledger.settings.ownerName, row.annotation)
                            .ownTransfer
                            ? '个人资产调整（本人互转）'
                            : moneyDecimal(row.tx.amount).gt(0)
                              ? '入账'
                              : moneyDecimal(row.tx.amount).lt(0)
                                ? '出账'
                                : '零金额'
                        }}</span><small>{{
                        transactionCategoryLabel(
                          row.tx,
                          row.annotation,
                          store.ledger.categories,
                          store.ledger.settings.ownerName,
                        )
                      }}</small
                      ><small>{{
                        cashflowTreatmentLabel(row.tx, row.annotation, store.ledger.settings.ownerName)
                      }}</small>
                    </td>
                    <td class="numeric" :class="moneyDecimal(row.tx.amount).gte(0) ? 'positive' : 'negative'">
                      {{ amount(row.tx.amount, row.tx.currency) }}
                    </td>
                    <td class="numeric">
                      {{ row.tx.balance ? amount(row.tx.balance, row.tx.currency) : '—' }}
                    </td>
                    <td>{{ row.tx.quality.length ? '待核对' : '—' }}</td>
                  </tr>
                </tbody>
              </table>
              <div v-if="!filteredRows.length" class="empty-small">没有符合筛选条件的交易。</div>
            </div>
            <div class="pagination">
              <button type="button" @click="checked = pagedRows.map((row) => row.tx.txId)">选择当前页</button
              ><button type="button" @click="checked = []">清空选择</button>
              <span
                >第 {{ ledgerPage }} / {{ Math.max(1, Math.ceil(filteredRows.length / 50)) }} 页，每页 50 笔 ·
                当前 {{ filteredRows.length ? (ledgerPage - 1) * 50 + 1 : 0 }}—{{
                  Math.min(ledgerPage * 50, filteredRows.length)
                }}
                / {{ filteredRows.length }} 笔</span
              ><button class="ghost" type="button" :disabled="ledgerPage <= 1" @click="ledgerPage--">
                上一页</button
              ><button
                class="ghost"
                type="button"
                :disabled="ledgerPage * 50 >= filteredRows.length"
                @click="ledgerPage++"
              >
                下一页
              </button>
            </div>
          </section></template
        >
        <template v-else-if="page === 'accounts'"
          ><div class="account-grid">
            <section
              v-for="balance in store.analytics.balances"
              :key="balance.account.accountId"
              class="panel account-card"
            >
              <div class="account-card-head">
                <span class="eyebrow">{{ balance.account.bankName }}</span>
                <span class="status-pill">{{ balance.account.active ? '使用中' : '已停用' }}</span>
              </div>
              <h3>{{ balance.account.displayName }}</h3>
              <strong>{{ balance.value ? amount(balance.value) : '余额不确定' }}</strong>
              <p>
                {{
                  balance.date
                    ? `截至 ${balance.date}${balance.ambiguous ? ' · 同日顺序不明' : ''}`
                    : '没有余额记录'
                }}
              </p>
              <div class="account-card-controls">
                <input
                  :value="balance.account.displayName"
                  :disabled="actionSaving[balance.account.accountId]"
                  aria-label="账户别名"
                  @change="
                    saveAction(balance.account.accountId, () =>
                      store.updateAccount(balance.account.accountId, {
                        displayName: ($event.target as HTMLInputElement).value,
                      }),
                    )
                  "
                />
                <select
                  :value="balance.account.ownerType"
                  :disabled="actionSaving[balance.account.accountId]"
                  aria-label="账户归属"
                  @change="
                    saveAction(balance.account.accountId, () =>
                      store.updateAccount(balance.account.accountId, {
                        ownerType: ($event.target as HTMLSelectElement).value as 'self' | 'other',
                      }),
                    )
                  "
                >
                  <option value="self">本人账户</option>
                  <option value="other">他人账户</option>
                </select>
              </div>
              <button
                class="ghost account-card-action"
                type="button"
                :disabled="actionSaving[balance.account.accountId]"
                @click="
                  saveAction(balance.account.accountId, () =>
                    store.updateAccount(balance.account.accountId, { active: !balance.account.active }),
                  )
                "
              >
                {{ balance.account.active ? '停用（保留历史）' : '启用' }}
              </button>
            </section>
          </div>
          <div class="charts-grid">
            <ChartCard
              v-for="id in ['C35', 'C36', 'C37', 'C38', 'C39', 'C40', 'C49']"
              :id="id"
              :key="id"
              :analytics="store.analytics"
              :ledger="store.ledger"
              :filter="store.filter"
              :privacy="store.ledger.settings.privacy"
              @point="chartPoint"
            />
          </div>
          <section class="panel">
            <div class="section-heading">
              <div>
                <span class="eyebrow">DATA COVERAGE</span>
                <h2>登记账单覆盖</h2>
                <p>仅在确认查询起止日期后，空白日才可视为零消费。</p>
              </div>
            </div>
            <div class="form-grid">
              <label
                >账户<select v-model="coverageAccount">
                  <option value="">选择账户</option>
                  <option v-for="a in store.ledger.accounts" :key="a.accountId" :value="a.accountId">
                    {{ a.displayName }}
                  </option>
                </select></label
              ><label
                >币种<select v-model="coverageCurrency">
                  <option>CNY</option>
                  <option>USD</option>
                  <option>HKD</option>
                  <option>EUR</option>
                  <option>JPY</option>
                </select></label
              ><label>开始<input v-model="coverageFrom" type="date" /></label
              ><label>结束<input v-model="coverageTo" type="date" /></label
              ><button class="primary" type="button" :disabled="actionSaving.coverage" @click="addCoverage">
                确认覆盖区间
              </button>
            </div>
            <div class="coverage-list">
              <div v-for="c in store.ledger.coverage" :key="c.coverageId">
                <strong
                  >{{ store.ledger.accounts.find((a) => a.accountId === c.accountId)?.displayName }} ·
                  {{ c.currency }}</strong
                ><span>{{ c.startDate }} → {{ c.endDate }}</span
                ><small>{{ c.source }}</small>
              </div>
            </div>
            <div
              v-for="coverage in store.ledger.coverage.filter((c) => c.confirmed)"
              :key="coverage.coverageId"
              class="setting-row"
            >
              <span
                >{{ store.ledger.accounts.find((a) => a.accountId === coverage.accountId)?.displayName }} ·
                {{ coverage.currency }} · {{ coverage.startDate }}—{{ coverage.endDate }}</span
              ><button
                type="button"
                :disabled="actionSaving[coverage.coverageId]"
                @click="saveAction(coverage.coverageId, () => store.disableCoverage(coverage.coverageId))"
              >
                撤销此覆盖区间
              </button>
            </div>
          </section></template
        >
        <template v-else-if="page === 'classification'"
          ><section class="panel">
            <div class="section-heading">
              <div>
                <span class="eyebrow">CLASSIFICATION STUDIO</span>
                <h2>分类与规则中心</h2>
                <p>人工确认始终优先于自动规则。</p>
              </div>
            </div>
            <section
              class="notice"
              :class="{
                warning:
                  !store.ledger.settings.ownerName ||
                  store.ownerIdentityStatus === 'local-only' ||
                  store.ownerIdentityStatus === 'conflict',
              }"
            >
              <h3>个人资产调整（本人互转）</h3>
              <p v-if="store.ledger.settings.ownerName">
                本人姓名：{{
                  store.ledger.settings.privacy ? '••••' : store.ledger.settings.ownerName
                }}。同名互转默认排除收入和支出，不需要消费分类；逐笔手动纳入/剔除优先，原有消费类别不改变剔除结果。
              </p>
              <p v-else>
                尚未确认本人姓名，因此当前收支仍可能包含本人互转。可填写姓名，或直接点击本人同名组旁的“这是我本人”。
              </p>
              <div class="button-row">
                <input
                  v-model="ownerNameDraft"
                  maxlength="80"
                  placeholder="本人真实户名"
                  :disabled="ownerNameSaving || store.ownerIdentitySaving"
                /><button
                  type="button"
                  :disabled="!ownerNameDraft.trim() || ownerNameSaving || store.ownerIdentitySaving"
                  @click="saveOwnerName()"
                >
                  {{ store.ownerIdentitySaving ? '本机已生效，正在保存…' : '保存本人身份并排除同名互转' }}
                </button>
              </div>
              <p v-if="store.ledger.settings.ownerName">
                全账本当前币种 {{ classificationCurrency }}：已排除 {{ ownAssetAdjustments.count }} 笔；转入
                {{ ownAssetAdjustments.inflowCount }} 笔
                {{ amount(ownAssetAdjustments.inflow, classificationCurrency) }}，转出
                {{ ownAssetAdjustments.outflowCount }} 笔
                {{ amount(ownAssetAdjustments.outflow, classificationCurrency) }}。
              </p>
              <p
                v-if="store.ownerIdentityStatus === 'local-only' || store.ownerIdentityStatus === 'conflict'"
                role="status"
              >
                {{ store.ownerIdentityError || '本人身份仅本机生效，尚未同步到账本。' }}
                <button
                  type="button"
                  :disabled="store.ownerIdentitySaving"
                  @click="saveOwnerName(store.ledger.settings.ownerName)"
                >
                  重试同步本人身份
                </button>
              </p>
              <p v-else-if="store.ownerIdentityStatus === 'saved'">本人身份已保存。</p>
            </section>
            <div class="tab-row">
              <button
                v-for="tab in [
                  { id: 'pending', name: '支出待分类' },
                  { id: 'quality', name: '数据异常' },
                  { id: 'refunds', name: '退款核对' },
                  { id: 'rules', name: '规则' },
                  { id: 'categories', name: '类别字典' },
                  { id: 'links', name: '关联' },
                ]"
                :key="tab.id"
                :class="{ active: classifyTab === tab.id }"
                type="button"
                @click="classifyTab = tab.id as typeof classifyTab"
              >
                {{ tab.name }}
              </button>
            </div>
            <div v-if="classifyTab === 'pending'">
              <p>
                默认全账本，不受分析日期或账户筛选影响；不同币种分别统计。当前币种应分类
                {{ classificationExpenseRows.length }} 笔 = 已分类 {{ classifiedRows.length }} + 待分类
                {{ scopedPendingRows.length }}；人工/规则仅为已分类来源。
              </p>
              <div class="segmented">
                <button
                  type="button"
                  :class="{ active: classificationView === 'pending' }"
                  @click="classificationView = 'pending'"
                >
                  待分类 {{ scopedPendingRows.length }}</button
                ><button
                  type="button"
                  :class="{ active: classificationView === 'all' }"
                  @click="classificationView = 'all'"
                >
                  全部已分类 {{ classifiedRows.length }}</button
                ><button
                  type="button"
                  :class="{ active: classificationView === 'manual' }"
                  @click="classificationView = 'manual'"
                >
                  人工来源</button
                ><button
                  type="button"
                  :class="{ active: classificationView === 'rule' }"
                  @click="classificationView = 'rule'"
                >
                  规则来源
                </button>
              </div>
              <div class="button-row">
                <select v-model="classificationCurrency">
                  <option
                    v-for="currency in [
                      ...new Set(['CNY', ...store.ledger.transactions.map((tx) => tx.currency)]),
                    ]"
                    :key="currency"
                  >
                    {{ currency }}
                  </option></select
                ><input v-model="pendingSearch" placeholder="搜索全部待分类支出" /><label class="checkbox"
                  ><input v-model="pendingUnrecognized" type="checkbox" />仅无法辨认商户</label
                >
              </div>
              <div class="stat-strip">
                <span
                  >全账本待分类支出 <b>{{ amount(pendingAmount, classificationCurrency) }}</b></span
                >
                <span
                  >待分类笔数 <b>{{ scopedPendingRows.length }}</b></span
                >
                <span
                  >全部币种待分类 <b>{{ pendingRows.length }}</b></span
                ><span
                  >规则建议
                  <b>{{
                    classifiedRows.filter((x) => x.annotation?.classificationStatus === 'rule').length
                  }}</b></span
                ><span
                  >人工确认
                  <b>{{
                    classifiedRows.filter((x) => x.annotation?.classificationStatus === 'manual').length
                  }}</b></span
                >
              </div>
              <div class="button-row">
                <input
                  v-model="newCategoryName"
                  maxlength="80"
                  :placeholder="
                    categoryCreateTarget
                      ? `为 ${store.ledger.settings.privacy ? '当前组' : categoryCreateTarget} 新增类别`
                      : '新建全局支出类别（不自动分配）'
                  "
                  :disabled="newCategorySaving"
                /><button
                  type="button"
                  :disabled="newCategorySaving || !newCategoryName.trim()"
                  @click="addInlineCategory"
                >
                  {{ newCategorySaving ? '正在保存…' : '＋新增支出类别' }}
                </button>
              </div>
              <div
                v-if="classificationView === 'pending' && pendingMerchantGroups.length"
                class="merchant-confirm-list"
              >
                <h3>同一商户批量确认</h3>
                <p>
                  可归组 {{ pendingMerchantGroups.reduce((n, group) => n + group.count, 0) }} 笔；无法归组
                  {{
                    scopedPendingRows.length - pendingMerchantGroups.reduce((n, group) => n + group.count, 0)
                  }}
                  笔。两者合计等于全账本当前币种待分类。
                </p>

                <p class="muted">仅按已识别的商户名称归组；支付机构名称和不明确的交易不会自动套用。</p>
                <TransitionGroup name="merchant" tag="div">
                  <div v-for="group in pendingMerchantGroups" :key="group.key" class="merchant-confirm-row">
                    <div>
                      <strong>{{ store.ledger.settings.privacy ? '••••' : group.key }}</strong><small
                        >{{ group.count }} 笔 · {{ amount(group.amount, classificationCurrency) }}</small
                      ><button
                        class="text-button"
                        type="button"
                        style="padding-left: 0; margin-top: 4px"
                        :disabled="
                          merchantSaving[group.key] ||
                          ownerNameSaving ||
                          store.ownerIdentitySaving ||
                          group.key.length > 80
                        "
                        title="将该姓名私有保存为本人，全部同名转入和转出均从收支排除"
                        @click="identifyMerchantAsOwner(group.key)"
                      >
                        这是我本人 → 个人资产调整
                      </button>
                    </div>
                    <select
                      :disabled="merchantSaving[group.key]"
                      v-model="merchantCategory[group.key]"
                      :aria-label="`选择 ${group.key} 的类别`"
                    >
                      <option value="">选择支出类别或个人资产调整</option>
                      <option value="__own_transfer__">个人资产调整（本人互转，排除收支）</option>
                      <option
                        v-for="category in categoryOptions"
                        :key="category.categoryId"
                        :value="category.categoryId"
                      >
                        {{ category.name }}
                      </option>
                    </select>
                    <label class="checkbox"
                      ><input
                        type="checkbox"
                        :disabled="
                          merchantSaving[group.key] || merchantCategory[group.key] === '__own_transfer__'
                        "
                        :checked="merchantRemember[group.key] !== false"
                        @change="merchantRemember[group.key] = ($event.target as HTMLInputElement).checked"
                      />{{
                        merchantCategory[group.key] === '__own_transfer__'
                          ? '仅剔除本次所选，不保存商户规则'
                          : '以后同商户沿用（全部币种，按商户不按金额）'
                      }}</label
                    >
                    <button
                      class="primary"
                      type="button"
                      :disabled="
                        !merchantCategory[group.key] || merchantSaving[group.key] || store.ownerIdentitySaving
                      "
                      @click="confirmMerchant(group.key)"
                    >
                      {{
                        store.ownerIdentitySaving && merchantCategory[group.key] === '__own_transfer__'
                          ? '本机已生效，正在保存…'
                          : merchantSaving[group.key]
                            ? '正在保存…'
                            : merchantCategory[group.key] === '__own_transfer__'
                              ? '确认为本人互转，排除收支'
                              : `确认 ${group.targetCount} 笔（排除 ${group.count - group.targetCount} 笔）`
                      }}
                    </button>
                    <button class="ghost" type="button" @click="categoryCreateTarget = group.key">为此组新增类别</button
                    ><button
                      class="ghost"
                      type="button"
                      :disabled="merchantSaving[group.key]"
                      @click="expandedMerchant = expandedMerchant === group.key ? '' : group.key"
                    >
                      {{ expandedMerchant === group.key ? '收起明细' : '展开核对/排除个别记录' }}
                    </button>
                    <div v-if="expandedMerchant === group.key" class="merchant-group-details">
                      <p>勾选表示排除本次批量操作；排除个别记录时仅分类本次所选，不保存整组未来规则。</p>
                      <div
                        v-for="row in expandedMerchantRows.slice(
                          (merchantDetailPage - 1) * 50,
                          merchantDetailPage * 50,
                        )"
                        :key="row.tx.txId"
                      >
                        <label
                          ><input
                            v-model="merchantExcluded"
                            type="checkbox"
                            :value="row.tx.txId"
                            :disabled="merchantSaving[group.key]"
                          />排除</label
                        ><button class="text-button" type="button" @click="openTx(row.tx)">
                          {{ row.tx.bookingDate }} · {{ amount(row.tx.amount, row.tx.currency) }} ·
                          {{ store.ledger.settings.privacy ? '••••' : row.tx.summary }}
                        </button>
                      </div>
                      <div class="pagination">
                        <button type="button" :disabled="merchantDetailPage <= 1" @click="merchantDetailPage--">上一页</button
                        ><span>{{ merchantDetailPage }} / {{ Math.max(1, Math.ceil(group.count / 50)) }}</span
                        ><button
                          type="button"
                          :disabled="merchantDetailPage * 50 >= group.count"
                          @click="merchantDetailPage++"
                        >
                          下一页
                        </button>
                      </div>
                    </div>
                    <p v-if="merchantErrors[group.key]" role="alert">{{ merchantErrors[group.key] }}</p>
                  </div>
                </TransitionGroup>
              </div>
              <div v-for="(categoryId, key) in merchantRuleRetries" :key="key" class="notice warning">
                <span
                  >分类已处理，但未来规则尚未保存：{{ store.ledger.settings.privacy ? '••••' : key }} ·
                  {{ categoryName(categoryId, store.ledger.categories) }}</span
                ><button
                  type="button"
                  :disabled="actionSaving[key]"
                  @click="saveAction(key, () => retryMerchantRule(key))"
                >
                  重试保存未来规则
                </button>
              </div>
              <div class="button-row">
                <button
                  type="button"
                  :disabled="pendingSaving"
                  @click="
                    pendingChecked = filteredPendingRows
                      .slice((pendingPage - 1) * 100, pendingPage * 100)
                      .map((row) => row.tx.txId)
                  "
                >
                  选择本页</button
                ><button type="button" :disabled="pendingSaving" @click="pendingChecked = []">清空选择</button
                ><span>已选 {{ pendingChecked.length }} 笔</span
                ><select v-model="pendingCategory" :disabled="pendingSaving">
                  <option value="">选择支出类别</option>
                  <option
                    v-for="category in categoryOptions"
                    :key="category.categoryId"
                    :value="category.categoryId"
                  >
                    {{ category.name }}
                  </option></select
                ><button
                  type="button"
                  :disabled="pendingSaving || !pendingChecked.length || !pendingCategory"
                  @click="classifyPendingSelection"
                >
                  {{ pendingSaving ? '正在保存…' : '批量分类所选' }}
                </button>
              </div>
              <div class="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>选择</th>
                      <th>日期</th>
                      <th>摘要 / 对手</th>
                      <th>金额</th>
                      <th>现状</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr
                      v-for="row in filteredPendingRows.slice((pendingPage - 1) * 100, pendingPage * 100)"
                      :key="row.tx.txId"
                    >
                      <td>
                        <input
                          v-model="pendingChecked"
                          type="checkbox"
                          :value="row.tx.txId"
                          :disabled="pendingSaving"
                          aria-label="选择待分类交易"
                        />
                      </td>
                      <td>{{ row.tx.bookingDate }}</td>
                      <td>
                        {{ store.ledger.settings.privacy ? '••••' : row.tx.summary
                        }}<small>{{
                          store.ledger.settings.privacy ? '••••' : row.tx.counterpartyName
                        }}</small>
                      </td>
                      <td>{{ amount(row.effectiveSigned, row.tx.currency) }}</td>
                      <td>
                        {{ store.ledger.settings.privacy ? '••••' : row.annotation?.reason || '待分类' }}
                        <small v-if="row.annotation?.merchantKey"
                          >商户：{{
                            store.ledger.settings.privacy ? '••••' : row.annotation.merchantKey
                          }}</small
                        >
                        <small v-if="row.annotation?.suggestedCategoryId"
                          >仅供核对：{{
                            categoryName(row.annotation.suggestedCategoryId, store.ledger.categories)
                          }}</small
                        >
                        <small>{{ row.tx.quality.join('；') }}</small>
                      </td>
                      <td><button class="text-button" type="button" @click="openTx(row.tx)">核对</button></td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div class="pagination">
                <button type="button" :disabled="pendingPage <= 1" @click="pendingPage--">上一页</button
                ><span
                  >{{ pendingPage }} / {{ Math.max(1, Math.ceil(filteredPendingRows.length / 100)) }} 页 ·
                  {{ filteredPendingRows.length }} 条</span
                ><button
                  type="button"
                  :disabled="pendingPage * 100 >= filteredPendingRows.length"
                  @click="pendingPage++"
                >
                  下一页
                </button>
              </div>
            </div>
            <div v-else-if="classifyTab === 'quality'">
              <p>数据异常独立于支出分类。标记核对完成会保留原始质量标记，不改变收支。</p>
              <input v-model="qualitySearch" placeholder="搜索未核对数据异常" />
              <p>共 {{ qualityRows.length }} 笔</p>
              <div
                v-for="tx in qualityRows.slice((qualityPage - 1) * 100, qualityPage * 100)"
                :key="tx.txId"
                class="setting-row"
              >
                <span
                  >{{ tx.bookingDate }} · {{ store.ledger.settings.privacy ? '••••' : tx.summary }} ·
                  {{ tx.quality.join('；') }}</span
                >
                <div class="button-row">
                  <button class="ghost" type="button" @click="openTx(tx)">查看</button
                  ><button
                    class="primary"
                    type="button"
                    :disabled="actionSaving[tx.txId]"
                    @click="saveAction(tx.txId, () => reviewQuality(tx.txId))"
                  >
                    标记已核对
                  </button>
                </div>
              </div>
              <div class="pagination">
                <button type="button" :disabled="qualityPage <= 1" @click="qualityPage--">上一页</button
                ><span>{{ qualityPage }} / {{ Math.max(1, Math.ceil(qualityRows.length / 100)) }} 页</span
                ><button
                  type="button"
                  :disabled="qualityPage * 100 >= qualityRows.length"
                  @click="qualityPage++"
                >
                  下一页
                </button>
              </div>
            </div>
            <div v-else-if="classifyTab === 'rules'">
              <div class="form-grid">
                <label
                  >匹配字段<select v-model="ruleField">
                    <option value="merchantKey">标准化商户</option>
                    <option value="counterpartyName">对手信息</option>
                    <option value="summary">交易摘要</option>
                    <option value="channel">渠道</option>
                  </select></label
                ><label
                  >{{ ruleField === 'merchantKey' ? '商户名称' : '包含文字'
                  }}<input v-model="ruleValue" placeholder="例如：早阳包子" /></label
                ><label
                  >类别<select v-model="ruleCategory">
                    <option value="">不设类别</option>
                    <option v-for="c in categoryOptions" :key="c.categoryId" :value="c.categoryId">
                      {{ c.name }}
                    </option>
                  </select></label
                ><label>优先级<input v-model.number="rulePriority" type="number" min="0" max="100" /></label>
              </div>
              <p class="muted">
                预览：保存本规则后应用全部规则，按当前优先级预计更新 {{ rulePreview }} 笔未人工锁定记录。
              </p>
              <div class="button-row">
                <button class="primary" type="button" :disabled="ruleSaving" @click="saveRule">
                  保存规则</button
                ><button class="ghost" type="button" :disabled="ruleSaving" @click="applyRulesAndNotify">
                  {{ ruleSaving ? '正在保存…' : '应用全部规则' }}
                </button>
              </div>
              <div class="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>匹配</th>
                      <th>性质</th>
                      <th>类别</th>
                      <th>优先级</th>
                      <th>状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="r in store.ledger.rules" :key="r.ruleId">
                      <td>
                        {{ r.field }} {{ r.operator }} {{ store.ledger.settings.privacy ? '••••' : r.value }}
                      </td>
                      <td>支出类别规则</td>
                      <td>
                        <select
                          :value="r.categoryId"
                          :disabled="actionSaving[r.ruleId]"
                          @change="
                            saveAction(r.ruleId, () =>
                              store.updateRule(r.ruleId, {
                                categoryId: ($event.target as HTMLSelectElement).value,
                              }),
                            )
                          "
                        >
                          <option
                            v-for="category in categoryOptions"
                            :key="category.categoryId"
                            :value="category.categoryId"
                          >
                            {{ category.name }}
                          </option>
                        </select>
                      </td>
                      <td>
                        <input
                          type="number"
                          min="0"
                          max="100"
                          :value="r.priority"
                          :disabled="actionSaving[r.ruleId]"
                          @change="
                            saveAction(r.ruleId, () =>
                              store.updateRule(r.ruleId, {
                                priority: Number(($event.target as HTMLInputElement).value),
                              }),
                            )
                          "
                        />
                      </td>
                      <td>
                        <input
                          :checked="r.enabled"
                          :disabled="actionSaving[r.ruleId]"
                          type="checkbox"
                          aria-label="启用规则"
                          @change="
                            saveAction(r.ruleId, () =>
                              store.updateRule(r.ruleId, {
                                enabled: ($event.target as HTMLInputElement).checked,
                              }),
                            )
                          "
                        />
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
            <CategoryManager v-else-if="classifyTab === 'categories'" />
            <RefundPanel v-else-if="classifyTab === 'refunds'" />
            <div v-else>
              <p class="muted">已确认的互转、退款和还款关联独立保存。关联操作可在交易详情中处理。</p>
              <div
                v-for="link in store.ledger.links.filter((item) => item.status === 'confirmed')"
                :key="link.linkId"
                class="link-row"
              >
                <strong>{{ link.type }}</strong><span
                  >{{ link.txIds.length }} 笔 · {{ new Date(link.createdAt).toLocaleString('zh-CN') }}</span
                ><button
                  class="text-button"
                  type="button"
                  :disabled="actionSaving[link.linkId]"
                  @click="saveAction(link.linkId, () => store.removeLink(link.linkId))"
                >
                  解除关联
                </button>
              </div>
              <div v-if="!store.ledger.links.length" class="empty-small">暂无人工确认关联。</div>
            </div>
          </section>
          <ReconciliationPanel v-if="classifyTab === 'links'"
        /></template>
        <template v-else-if="page === 'data'">
          <div class="data-grid">
            <section class="panel">
              <div class="section-heading">
                <div>
                  <span class="eyebrow">BACKUP & RESTORE</span>
                  <h2>备份与恢复</h2>
                  <p>备份包含敏感明细，请存放在安全位置。云同步不等于备份。</p>
                </div>
              </div>
              <div class="button-row">
                <button
                  class="primary"
                  type="button"
                  :disabled="
                    store.mode === 'demo' ||
                    store.ledger.settings.privacy ||
                    (store.mode === 'cloud' && store.cloudStatus !== '已同步')
                  "
                  @click="exportBackup"
                >
                  <Download :size="16" />下载当前已加载账本备份</button
                ><label class="file-button"
                  >选择备份文件<input type="file" accept=".json" @change="previewRestore"
                /></label>
              </div>
              <div v-if="restorePlan" class="restore-plan">
                <label
                  >恢复后的本人身份<select v-model="restoreIdentity">
                    <option value="current">保留当前本人身份</option>
                    <option value="backup">明确采用备份中的本人身份（包括空配置）</option>
                  </select></label
                >
                <strong>恢复预检</strong>
                <p>
                  {{ restoreFile?.name }} · {{ restorePlan.accounts.length }} 个账户 ·
                  {{ restorePlan.transactions.length }} 笔交易
                </p>
                <label
                  ><input v-model="restoreMode" type="radio" value="merge" /> 合并，保留现有交易与分类</label
                ><label><input v-model="restoreMode" type="radio" value="replace" /> 替换当前本地账本</label
                ><button
                  class="primary"
                  type="button"
                  :disabled="store.mode !== 'local' || restoringBackup"
                  @click="applyRestore"
                >
                  {{ restoringBackup ? '正在恢复…' : '确认恢复（仅本地账本）' }}
                </button>
              </div>
            </section>
            <section class="panel">
              <div class="section-heading">
                <div>
                  <span class="eyebrow">DATA QUALITY</span>
                  <h2>数据质量</h2>
                </div>
              </div>
              <div class="quality-row">
                <span>全账本已提交交易总数</span><strong>{{ store.ledger.transactions.length }}</strong>
              </div>
              <div class="quality-row">
                <span>支出待分类</span><strong>{{ store.analytics.pendingCount }}</strong>
              </div>
              <div class="quality-row">
                <span>原工具或网站异常</span
                ><strong>{{ store.ledger.transactions.filter((x) => x.quality.length).length }}</strong>
              </div>
              <div class="quality-row">
                <span>确认覆盖区间</span
                ><strong>{{ store.ledger.coverage.filter((x) => x.confirmed).length }}</strong>
              </div>
              <button class="text-button" type="button" @click="page = 'classification'">
                进入核对工作台 →
              </button>
            </section>
          </div>
          <section class="panel">
            <div class="section-heading">
              <div>
                <span class="eyebrow">IMPORT HISTORY</span>
                <h2>导入批次</h2>
              </div>
            </div>
            <div v-if="revokeMessage" class="notice" style="margin-bottom: 12px">
              {{ revokeMessage }}
            </div>
            <div class="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>批次 ID</th>
                    <th>新增</th>
                    <th>重复</th>
                    <th>疑似</th>
                    <th>状态</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="batch in [...store.ledger.batches].reverse()" :key="batch.batchId">
                    <td>{{ new Date(batch.createdAt).toLocaleString('zh-CN') }}</td>
                    <td>
                      {{ /^file-[a-f0-9]{64}-[a-f0-9]{12}$/.test(batch.batchId) ? '来源批次' : '历史批次' }} ·
                      {{ batch.batchId.replace(/^file-/, '').slice(0, 12) }}
                    </td>
                    <td>{{ batch.count }}</td>
                    <td>{{ batch.duplicateCount }}</td>
                    <td>{{ batch.suspectedCount }}</td>
                    <td>
                      {{
                        {
                          complete: '已完成',
                          revoking: '撤销中断（可继续）',
                          partial: '部分完成',
                          failed: '已失败/空批次',
                        }[batch.status] ?? batch.status
                      }}
                    </td>
                    <td>
                      <button
                        v-if="store.mode !== 'demo'"
                        class="text-button danger"
                        type="button"
                        :disabled="Boolean(revokingBatchId) || store.importing"
                        @click="removeBatch(batch.batchId)"
                      >
                        {{
                          revokingBatchId === batch.batchId
                            ? revokeProgress?.total
                              ? `撤销中 ${revokeProgress.done}/${revokeProgress.total}`
                              : '撤销中…'
                            : batch.status === 'revoking'
                              ? '继续撤销'
                              : '撤销'
                        }}
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section></template
        >
        <template v-else-if="page === 'settings'"
          ><div class="data-grid">
            <section class="panel">
              <div class="section-heading">
                <div>
                  <span class="eyebrow">PREFERENCES</span>
                  <h2>界面与隐私</h2>
                </div>
              </div>
              <div class="setting-row">
                <div>
                  <strong>本人姓名（私有配置）</strong>
                  <p
                    v-if="
                      store.ownerIdentityStatus === 'local-only' || store.ownerIdentityStatus === 'conflict'
                    "
                    role="status"
                  >
                    {{ store.ownerIdentityError }}
                  </p>
                  <p>
                    {{
                      store.ledger.settings.ownerName
                        ? store.ledger.settings.privacy
                          ? '本人姓名已配置。'
                          : `当前本人姓名：${store.ledger.settings.ownerName}。全部同名收支自动排除。`
                        : '尚未配置，当前统计未排除本人互转。请填写真实户名并明确保存。'
                    }}
                  </p>
                </div>
                <input
                  v-model="ownerNameDraft"
                  type="text"
                  maxlength="80"
                  placeholder="本人户名"
                  :disabled="ownerNameSaving"
                />
                <button class="ghost" type="button" :disabled="ownerNameSaving" @click="saveOwnerName()">
                  {{ ownerNameSaving ? '正在保存…' : '保存本人姓名' }}
                </button>
              </div>
              <div class="setting-row">
                <div>
                  <strong>显示主题</strong>
                  <p>浅色 / 深色视觉主题</p>
                </div>
                <button class="ghost" type="button" @click="changeTheme">
                  {{ store.ledger.settings.theme === 'light' ? '切换深色' : '切换浅色' }}
                </button>
              </div>
              <div class="setting-row">
                <div>
                  <strong>隐私模式</strong>
                  <p>统一隐藏金额、商户、图表与导出操作</p>
                </div>
                <button class="ghost" type="button" @click="changePrivacy">
                  {{ store.ledger.settings.privacy ? '关闭' : '开启' }}
                </button>
              </div>
              <div class="setting-row">
                <div>
                  <strong>默认币种</strong>
                  <p>不同币种不会自动合并</p>
                </div>
                <select
                  :value="store.ledger.settings.currency"
                  :disabled="actionSaving.currency"
                  @change="
                    saveAction('currency', () =>
                      store.updateSettings({ currency: ($event.target as HTMLSelectElement).value }),
                    )
                  "
                >
                  <option>CNY</option>
                  <option>USD</option>
                  <option>HKD</option>
                  <option>EUR</option>
                  <option>JPY</option>
                </select>
              </div>
            </section>
            <section class="panel">
              <div class="section-heading">
                <div>
                  <span class="eyebrow">LEDGER MODE</span>
                  <h2>账本模式</h2>
                </div>
              </div>
              <div class="mode-choice">
                <button
                  :class="{ active: store.mode === 'demo' }"
                  type="button"
                  @click="store.switchMode('demo')"
                >
                  <BookOpen :size="23" /><strong>虚构演示</strong><small>固定样本，重置后恢复</small></button
                ><button
                  :class="{ active: store.mode === 'local' }"
                  type="button"
                  @click="store.switchMode('local')"
                >
                  <Wallet :size="23" /><strong>本地账本</strong><small>存于此浏览器 IndexedDB</small>
                </button>
              </div>
              <p class="muted">模式切换不会自动合并演示、浏览器本地与云端数据。</p>
            </section>
          </div>
          <CloudPanel
        /></template>
        <section v-show="page === 'data'" class="data-import-area">
          <div class="section-heading">
            <h2>导入流水</h2>
            <div class="segmented" role="tablist" aria-label="导入格式">
              <button type="button" :class="{ active: importFormat === 'pdf' }" @click="importFormat = 'pdf'">
                PDF</button
              ><button
                type="button"
                :class="{ active: importFormat === 'xlsx' }"
                @click="importFormat = 'xlsx'"
              >
                Excel
              </button>
            </div>
          </div>
          <div v-show="importFormat === 'pdf'">
            <PdfImportPanel
              ref="pdfPanel"
              :import-error="pdfImportError"
              :on-import="acceptPdfXlsx"
              @reset="pdfImportError = ''"
            />
          </div>
          <ImportWizard ref="importWizard" :show-upload="importFormat === 'xlsx'" />
        </section>
      </main>
    </div>
    <div
      v-if="drawerTx"
      class="drawer-backdrop"
      tabindex="-1"
      @keydown.esc="drawerTx = null"
      @click.self="drawerTx = null"
    >
      <aside class="detail-drawer" role="dialog" aria-modal="true" aria-label="交易详情">
        <div class="drawer-head">
          <div>
            <span class="eyebrow">TRANSACTION DETAIL</span>
            <h2>交易详情</h2>
          </div>
          <button class="icon-button" type="button" aria-label="关闭详情" @click="drawerTx = null">×</button>
        </div>
        <div class="drawer-body">
          <div class="detail-amount">{{ amount(drawerTx.amount, drawerTx.currency) }}</div>
          <p v-if="drawerEffective">
            原额 {{ amount(drawerEffective.rawSigned, drawerTx.currency) }} · 已退
            {{ amount(drawerEffective.refundAllocated, drawerTx.currency) }} · 有效金额
            {{ amount(drawerEffective.effectiveSigned, drawerTx.currency) }}
          </p>
          <p>{{ drawerTx.bookingDate }} {{ drawerTx.transactionTime || '时间未知' }}</p>
          <div class="detail-grid">
            <div
              v-for="[key, value] in Object.entries({
                摘要: drawerTx.summary,
                对手: drawerTx.counterpartyName,
                账户: store.ledger.accounts.find((a) => a.accountId === drawerTx?.accountId)?.displayName,
                余额: drawerTx.balance ? amount(drawerTx.balance, drawerTx.currency) : '未知',
                参考号: drawerTx.reference,
                渠道: drawerTx.channel,
                原始备注: drawerTx.sourceRemark,
                核对状态: drawerTx.sourceReviewStatus,
                核对说明: drawerTx.sourceReviewNote,
                来源定位: drawerTx.provenance,
              })"
              :key="key"
            >
              <span>{{ key }}</span><strong>{{
                store.ledger.settings.privacy ? '••••' : value || '—'
              }}</strong>
            </div>
          </div>
          <section class="cashflow-treatment-panel">
            <h3>收支统计处理</h3>
            <p>{{ cashflowTreatmentLabel(drawerTx, drawerAnnotation, store.ledger.settings.ownerName) }}</p>
            <p>
              此处按你的判断将记录标记为非资产变动并剔除收支；原始流水、银行余额和已有分类仍保留。手动纳入优先于姓名自动排除；恢复自动判断则重新按本人姓名判断。
            </p>
            <label
              >剔除原因<select v-model="detailExclusionReason" :disabled="cashflowSaving">
                <option value="own_transfer">本人互转</option>
                <option value="asset_adjustment">个人资产调整</option>
                <option value="other">其他非资产变动</option>
              </select></label
            >
            <label v-if="!store.ledger.settings.privacy"
              >剔除说明<input
                v-model="detailExclusionNote"
                maxlength="300"
                placeholder="可选，独立于银行备注和我的备注"
                :disabled="cashflowSaving"
            /></label>
            <div class="button-row">
              <button
                type="button"
                :disabled="cashflowSaving || txSaving"
                @click="applyCashflowTreatment('exclude', true)"
              >
                剔除这笔交易的收支统计</button
              ><button
                type="button"
                :disabled="cashflowSaving || txSaving"
                @click="applyCashflowTreatment('include', true)"
              >
                恢复纳入收支</button
              ><button
                type="button"
                :disabled="cashflowSaving || txSaving"
                @click="applyCashflowTreatment('auto', true)"
              >
                恢复自动判断
              </button>
            </div>
          </section>
          <h3>人工确认</h3>
          <p>
            方向：{{
              drawerTx
                ? drawerFacts?.ownTransfer
                  ? '个人资产调整（本人互转）'
                  : moneyDecimal(drawerTx.amount).gt(0)
                    ? '入账'
                    : moneyDecimal(drawerTx.amount).lt(0)
                      ? '出账'
                      : '零金额'
                : ''
            }}
          </p>
          <p v-if="drawerFacts?.ownTransfer">
            分类：个人资产调整（本人互转）。这笔记录不计收入、支出或消费待分类；原有人工标注保留审计。
          </p>
          <button
            v-else-if="drawerTx.counterpartyName.trim()"
            class="ghost wide drawer-action"
            type="button"
            :disabled="store.ownerIdentitySaving || txSaving"
            @click="identifyMerchantAsOwner(drawerTx.counterpartyName)"
          >
            对手是我本人 → 个人资产调整（排除收支）
          </button>
          <label v-if="drawerEligible"
            >分类<select v-model="editCategory">
              <option value="">未分类</option>
              <option v-for="c in categoryOptions" :key="c.categoryId" :value="c.categoryId">
                {{ c.name }}
              </option>
            </select></label
          ><label
            >我的备注<textarea
              v-if="!store.ledger.settings.privacy"
              v-model="editNote"
              rows="3"
              placeholder="与银行原始备注分开保存"
            ></textarea></label
          ><button class="primary wide" type="button" :disabled="txSaving || cashflowSaving" @click="saveTx">
            {{ txSaving ? '正在保存…' : '保存分类与备注' }}
          </button>
          <p v-if="editError" class="notice warning" role="alert">{{ editError }}</p>
          <div v-if="store.mode === 'local'" class="correction-box">
            <h3>更正原始事实</h3>
            <p>保留更正前后值、原因与时间；仅适用于本地账本。</p>
            <label
              >字段<select v-model="correctionField">
                <option value="amount">交易金额</option>
                <option value="balance">交易后余额</option>
                <option value="bookingDate">记账日期</option>
              </select></label
            ><label
              >更正值<input
                v-model="correctionValue"
                :placeholder="
                  correctionField === 'bookingDate' ? 'YYYY-MM-DD' : '按当前币种填写金额'
                " /></label
            ><label>原因<input v-model="correctionReason" placeholder="例如：对照账单发现解析错误" /></label
            ><button class="ghost" type="button" :disabled="correctionSaving" @click="saveCorrection">
              {{ correctionSaving ? '正在记录…' : '记录更正' }}
            </button>
            <p v-if="correctionError" class="notice" role="status">{{ correctionError }}</p>
            <div
              v-for="item in store.ledger.corrections.filter((c) => c.txId === drawerTx?.txId)"
              :key="item.correctionId"
              class="correction-history"
            >
              {{ item.at.slice(0, 16) }} · {{ item.field }}：{{
                store.ledger.settings.privacy ? '•••• → ••••' : `${item.before} → ${item.after}`
              }}<small>{{ store.ledger.settings.privacy ? '••••' : item.reason }}</small>
            </div>
          </div>
          <details v-if="!store.ledger.settings.privacy">
            <summary>原始字段与溯源</summary>
            <pre>{{
              JSON.stringify(
                {
                  原始列数据: drawerTx.rawColumns,
                  其他原始字段: drawerTx.extraFields,
                  对方账号: store.ledger.settings.privacy ? '••••' : drawerTx.counterpartyIdentifier,
                  原始凭证定位: drawerTx.provenance,
                },
                null,
                2,
              )
            }}</pre>
          </details>
        </div>
      </aside>
    </div>
    <div v-if="drillLabel" class="drawer-backdrop" @click.self="drillLabel = ''">
      <aside class="detail-drawer" role="dialog" aria-modal="true" aria-label="图表明细">
        <div class="drawer-head">
          <div>
            <span class="eyebrow">CHART DRILLDOWN</span>
            <h2>{{ drillLabel }}</h2>
          </div>
          <button class="icon-button" type="button" aria-label="关闭明细" @click="drillLabel = ''">×</button>
        </div>
        <div class="drawer-body">
          <div v-if="drillCoverageRows.length">
            <p>覆盖天数依据（重叠区间按日期并集计算，不重复相加）：</p>
            <p v-for="coverage in drillCoverageRows" :key="coverage.coverageId">
              {{ coverage.startDate }}—{{ coverage.endDate }} · {{ coverage.currency }}
            </p>
          </div>
          <p v-if="drillSelection">
            图表 {{ drillSelection.seriesName }} 数值：{{
              store.ledger.settings.privacy ? '••••' : (drillSelection.value ?? '—')
            }}；以下为对应交易/余额依据，比率、余额和覆盖天数不等同于流水金额合计。
          </p>
          <p>同一全局筛选条件下的关联交易 · {{ drillRows.length }} 笔</p>
          <div class="pagination">
            <button type="button" :disabled="drillPage <= 1" @click="drillPage--">上一页</button
            ><span>{{ drillPage }} / {{ Math.max(1, Math.ceil(drillRows.length / 100)) }} 页</span
            ><button type="button" :disabled="drillPage * 100 >= drillRows.length" @click="drillPage++">
              下一页
            </button>
          </div>
          <button
            v-for="row in drillRows.slice((drillPage - 1) * 100, drillPage * 100)"
            :key="row.tx.txId"
            class="drill-row"
            type="button"
            @click="openDrillTransaction(row.tx)"
          >
            {{ row.tx.bookingDate }} ·
            {{ store.ledger.settings.privacy ? '••••' : row.tx.counterpartyName || row.tx.summary }}
            <strong>有效 {{ amount(row.effectiveSigned, row.tx.currency) }}</strong
            ><small
              >原额 {{ amount(row.rawSigned, row.tx.currency) }} · 已退
              {{ amount(row.refundAllocated, row.tx.currency) }}</small
            >
          </button>
          <div v-if="!drillRows.length" class="empty-small">
            没有可直接匹配的交易。可在交易总账使用筛选查看。
          </div>
        </div>
      </aside>
    </div>
  </div>
</template>
