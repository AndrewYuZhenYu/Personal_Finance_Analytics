import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { classifyMany, merchantKeyFor, normalizeMerchantRule } from '../domain/categories'
import { localToday, addDays } from '../domain/dates'
import { aggregate } from '../domain/analytics'
import {
  SCHEMA_VERSION,
  type Annotation,
  type DateFilter,
  type Ledger,
  type Link,
  type Nature,
  type Rule,
  type Transaction,
} from '../domain/types'
import type { ImportPreview } from '../domain/import'
import { demoLedger, emptyLedger } from '../fixtures/demo'
import { loadLocal, saveLocal } from '../repositories/local'
import type { Unsubscribe } from 'firebase/firestore'
import type { Batch } from '../domain/types'
import { moneyDecimal } from '../domain/money'
import { parseMoney } from '../domain/money'
import { parseBusinessDate } from '../domain/dates'
import { transactionFingerprint } from '../domain/import'

export const useLedgerStore = defineStore('ledger', () => {
  const mode = ref<'guest' | 'demo' | 'local' | 'cloud'>(import.meta.env.PROD ? 'guest' : 'demo')
  const cloudUid = ref('')
  const cloudStatus = ref('未登录'),
    cloudLastSync = ref('')
  let cloudStop: Unsubscribe | null = null
  const ledger = ref<Ledger>(import.meta.env.PROD ? emptyLedger() : demoLedger())
  const busy = ref(false)
  const error = ref('')
  const today = localToday()
  const filter = ref<DateFilter>({
    from: addDays(today, -89),
    to: today,
    accountIds: [],
    currency: 'CNY',
    nature: '',
    categoryId: '',
    merchant: '',
    search: '',
  })
  const analytics = computed(() => aggregate(ledger.value, filter.value))
  async function switchMode(next: 'guest' | 'demo' | 'local') {
    busy.value = true
    error.value = ''
    try {
      cloudStop?.()
      cloudStop = null
      cloudUid.value = ''
      cloudStatus.value = '未登录'
      if (next === 'local') ledger.value = await loadLocal()
      else ledger.value = next === 'demo' ? demoLedger() : emptyLedger()
      mode.value = next
      filter.value.accountIds = []
      filter.value.currency = ledger.value.settings.currency
    } catch (e) {
      error.value = e instanceof Error ? e.message : '读取失败'
    } finally {
      busy.value = false
    }
  }
  async function enterCloud(uid: string, next: Ledger) {
    const { watchCloud } = await import('../repositories/cloud')
    cloudStop?.()
    cloudUid.value = uid
    ledger.value = next
    mode.value = 'cloud'
    filter.value.accountIds = []
    filter.value.currency = next.settings.currency
    let allTransactions: Transaction[] = next.transactions,
      allBatches: Batch[] = next.batches
    cloudStatus.value = '正在连接'
    cloudStop = watchCloud(
      uid,
      (patch, status) => {
        if (mode.value !== 'cloud' || cloudUid.value !== uid) return
        if (patch.transactions) allTransactions = patch.transactions
        if (patch.batches) allBatches = patch.batches
        const complete = new Set(allBatches.filter((b) => b.status === 'complete').map((b) => b.batchId))
        Object.assign(ledger.value, patch, {
          transactions: allTransactions.filter((t) => t.batchIds.some((id) => complete.has(id))),
        })
        cloudStatus.value =
          status === 'synced' ? '已同步' : status === 'pending' ? '有待提交写入' : '离线缓存'
        if (status === 'synced') cloudLastSync.value = new Date().toLocaleString('zh-CN')
      },
      (message) => {
        error.value = message
        cloudStatus.value = '同步失败'
      },
    )
  }
  async function restoreCloudSession() {
    const { firebaseConfigured, currentCloudUser, loadCloud } = await import('../repositories/cloud')
    if (!firebaseConfigured) return
    try {
      const user = await currentCloudUser()
      if (user && mode.value !== 'cloud') {
        await enterCloud(user.uid, await loadCloud(user.uid))
        await persist()
      }
    } catch (e) {
      error.value = e instanceof Error ? e.message : '恢复云账本失败'
      cloudStatus.value = '连接失败'
    }
  }
  async function persist() {
    if (mode.value === 'local') await saveLocal(ledger.value)
    if (mode.value === 'cloud' && cloudUid.value) {
      const { saveCloudMetadata } = await import('../repositories/cloud')
      await saveCloudMetadata(cloudUid.value, ledger.value)
    }
  }
  async function commitImport(preview: ImportPreview, onProgress?: (completed: number, total: number) => void) {
    if (mode.value === 'demo') throw new Error('演示模式不接收真实流水，请切换本地账本')
    if (ledger.value.batches.some((b) => b.fileHash === preview.fileHash && b.status === 'complete'))
      throw new Error('相同字节文件已经成功导入')
    if (mode.value === 'cloud') {
      if (!cloudUid.value) throw new Error('尚未登录云账本')
      const { commitCloudImport } = await import('../repositories/cloud')
      const uid = cloudUid.value
      const previousFilter = { ...filter.value, accountIds: [...filter.value.accountIds] }
      cloudStop?.()
      cloudStop = null
      cloudStatus.value = '正在导入'
      try {
        const count = await commitCloudImport(uid, preview, ledger.value, (completed, total) => {
          cloudStatus.value = `正在导入 ${completed}/${total}`
          onProgress?.(completed, total)
        })
        return count
      } finally {
        if (mode.value === 'cloud' && cloudUid.value === uid) {
          await enterCloud(uid, ledger.value)
          filter.value = previousFilter
        }
      }
    }
    const selected = preview.rows.filter((r) => r.tx && r.decision === 'keep')
    if (!selected.length) throw new Error('没有可导入的交易')
    const batchId = crypto.randomUUID()
    const next = JSON.parse(JSON.stringify(ledger.value)) as Ledger
    for (const account of preview.accounts)
      if (selected.some((r) => r.tx?.accountId === account.accountId)) next.accounts.push(account)
    for (const binding of preview.bindings) {
      const account = next.accounts.find((a) => a.accountId === binding.accountId)
      if (account && !account.sourceAccountKeys.includes(binding.sourceKey))
        account.sourceAccountKeys.push(binding.sourceKey)
    }
    for (const row of selected) {
      const tx = row.tx!
      tx.batchIds = [batchId]
      next.transactions.push(tx)
    }
    next.annotations.push(...classifyMany(next.transactions, next.accounts, next.rules).slice(-selected.length))
    next.batches.push({
      batchId,
      fileHash: preview.fileHash,
      status: 'complete',
      count: selected.length,
      duplicateCount: preview.rows.filter((r) => r.status === 'duplicate').length,
      suspectedCount: preview.rows.filter((r) => r.status === 'suspected').length,
      skippedCount: preview.rows.filter((r) => r.decision === 'skip' && r.status !== 'duplicate').length,
      createdAt: new Date().toISOString(),
      schemaVersion: SCHEMA_VERSION,
    })
    await setLedger(next)
    return selected.length
  }
  async function updateAnnotation(
    txId: string,
    patch: { nature?: Nature; categoryId?: string | null; userNote?: string; tags?: string[] },
  ) {
    const old = ledger.value.annotations.find((a) => a.txId === txId)
    if (!old) return
    const next = {
      ...old,
      ...patch,
      manualLocked: true,
      classificationStatus: 'manual' as const,
      confidenceTier: '人工' as const,
      reason: '用户手工确认',
      revision: old.revision + 1,
      updatedAt: new Date().toISOString(),
    }
    if (mode.value === 'cloud') {
      const { updateCloudAnnotation } = await import('../repositories/cloud')
      await updateCloudAnnotation(cloudUid.value, next, old.revision)
    }
    Object.assign(old, next)
    await persist()
  }
  async function bulkClassify(ids: string[], nature: Nature, categoryId: string | null) {
    for (const id of ids) await updateAnnotation(id, { nature, categoryId })
  }
  async function addRule(rule: Omit<Rule, 'ruleId' | 'version' | 'createdAt' | 'updatedAt'>) {
    const at = new Date().toISOString()
    if (rule.field === 'merchantKey' && (rule.nature !== 'expense' || !rule.categoryId || !['meals','drinks','snacks','ecommerce','transport','life','other'].includes(rule.categoryId)))
      throw new Error('标准化商户规则必须选择七类支出中的一类')
    const value = rule.field === 'merchantKey' ? normalizeMerchantRule(rule.value) : rule.value.trim()
    if (!value) throw new Error('需要可辨认的商户名称，不能只用支付机构名称建立规则')
    const next: Rule = {
      ...rule,
      operator: rule.field === 'merchantKey' ? 'exact' : rule.operator,
      value,
      ruleId: crypto.randomUUID(),
      version: 1,
      createdAt: at,
      updatedAt: at,
    }
    ledger.value.rules.push(next)
    try { await persist() } catch (error) {
      ledger.value.rules = ledger.value.rules.filter((item) => item.ruleId !== next.ruleId)
      throw error
    }
  }
  async function applyRules() {
    const predictions = classifyMany(ledger.value.transactions, ledger.value.accounts, ledger.value.rules)
    for (const [index, tx] of ledger.value.transactions.entries()) {
      const a = ledger.value.annotations.find((x) => x.txId === tx.txId)
      if (a?.manualLocked) continue
      const result: Annotation = {
        ...predictions[index],
        userNote: a?.userNote ?? '',
        tags: a?.tags ?? [],
        revision: (a?.revision ?? 0) + 1,
      }
      if (a && ['nature','categoryId','classificationStatus','reason','merchantKey','suggestedCategoryId'].every(
        (key) => a[key as keyof Annotation] === result[key as keyof Annotation],
      )) continue
      if (a) {
        if (mode.value === 'cloud') {
          const { updateCloudAnnotation } = await import('../repositories/cloud')
          await updateCloudAnnotation(cloudUid.value, result, a.revision)
        }
        Object.assign(a, result)
      } else {
        if (mode.value === 'cloud') {
          const { updateCloudAnnotation } = await import('../repositories/cloud')
          await updateCloudAnnotation(cloudUid.value, result, 0)
        }
        ledger.value.annotations.push(result)
      }
    }
    await persist()
  }
  async function confirmMerchantGroup(merchantKey: string, categoryId: string, remember: boolean, ids: string[]) {
    if (!['meals','drinks','snacks','ecommerce','transport','life','other'].includes(categoryId))
      throw new Error('请选择七类支出中的一类')
    const selectedIds = new Set(ids)
    const rows = ledger.value.transactions.filter((tx) =>
      selectedIds.has(tx.txId) &&
      moneyDecimal(tx.amount).lt(0) &&
      (ledger.value.annotations.find((item) => item.txId === tx.txId)?.merchantKey ?? merchantKeyFor(tx, ledger.value.accounts)) === merchantKey &&
      ['unknown','expense','fee_or_interest_expense'].includes(ledger.value.annotations.find((item) => item.txId === tx.txId)?.nature ?? 'unknown') &&
      !ledger.value.annotations.find((item) => item.txId === tx.txId)?.categoryId &&
      !ledger.value.annotations.find((item) => item.txId === tx.txId)?.manualLocked,
    )
    if (!merchantKey || !rows.length) throw new Error('没有可批量确认的同商户交易')
    if (remember && !ledger.value.rules.some((rule) => rule.enabled && rule.field === 'merchantKey' && rule.value === merchantKey && rule.categoryId === categoryId))
      await addRule({ enabled: true, priority: 80, field: 'merchantKey', operator: 'exact', value: merchantKey, nature: 'expense', categoryId })
    for (const tx of rows) await updateAnnotation(tx.txId, { nature: 'expense', categoryId })
    return rows.length
  }
  async function addLink(type: Link['type'], ids: string[]) {
    if (ids.length !== 2) throw new Error('本版每次只能确认两笔关联')
    const txs = ids.map((id) => ledger.value.transactions.find((t) => t.txId === id))
    if (txs.some((x) => !x)) throw new Error('关联交易不存在')
    const [first, second] = txs as Transaction[]
    if (first.currency !== second.currency) throw new Error('关联交易币种不同')
    if (
      type === 'transfer' &&
      (first.accountId === second.accountId ||
        !moneyDecimal(first.amount).plus(moneyDecimal(second.amount)).eq(0))
    )
      throw new Error('自有账户转账需不同账户、同币种且金额相反')
    if (type === 'refund' && (moneyDecimal(first.amount).gte(0) || moneyDecimal(second.amount).lte(0)))
      throw new Error('退款关联须先选择原消费，再选择正向退款')
    if (
      ledger.value.links.some(
        (l) =>
          l.status === 'confirmed' &&
          (type === 'transfer' ? l.txIds.some((id) => ids.includes(id)) : l.txIds.includes(second.txId)),
      )
    )
      throw new Error('交易已有确认关联')
    const previous = ids.map((id) => {
      const a = ledger.value.annotations.find((x) => x.txId === id)
      return { txId: id, nature: a?.nature ?? 'unknown', categoryId: a?.categoryId ?? null }
    })
    ledger.value.links.push({
      linkId: crypto.randomUUID(),
      type,
      txIds: ids,
      status: 'confirmed',
      revision: 1,
      createdAt: new Date().toISOString(),
      previous,
    })
    if (type === 'transfer') {
      for (const id of ids) await updateAnnotation(id, { nature: 'internal_transfer', categoryId: null })
    }
    if (type === 'refund')
      await updateAnnotation(second.txId, { nature: 'refund', categoryId: previous[0].categoryId })
    await persist()
  }
  async function removeLink(id: string) {
    const link = ledger.value.links.find((x) => x.linkId === id)
    if (!link) return
    link.status = 'removed'
    link.revision++
    for (const old of link.previous ?? [])
      await updateAnnotation(old.txId, { nature: old.nature, categoryId: old.categoryId })
    await persist()
  }
  async function correctTransaction(
    txId: string,
    field: 'amount' | 'balance' | 'bookingDate',
    value: string,
    reason: string,
  ) {
    if (mode.value !== 'local') throw new Error('原始交易更正目前仅支持本地账本')
    if (reason.trim().length < 3) throw new Error('请填写至少三个字的更正原因')
    const tx = ledger.value.transactions.find((t) => t.txId === txId)
    if (!tx) throw new Error('交易不存在')
    const before =
      field === 'bookingDate'
        ? tx.bookingDate
        : field === 'balance'
          ? tx.balance
            ? moneyDecimal(tx.balance).toString()
            : ''
          : moneyDecimal(tx.amount).toString()
    if (field === 'bookingDate') tx.bookingDate = parseBusinessDate(value)
    else if (field === 'balance') tx.balance = value.trim() ? parseMoney(value, tx.currency) : null
    else tx.amount = parseMoney(value, tx.currency)
    const after =
      field === 'bookingDate'
        ? tx.bookingDate
        : field === 'balance'
          ? tx.balance
            ? moneyDecimal(tx.balance).toString()
            : ''
          : moneyDecimal(tx.amount).toString()
    if (before === after) return
    tx.fingerprint = transactionFingerprint(tx)
    ledger.value.corrections.push({
      correctionId: crypto.randomUUID(),
      txId,
      field,
      before,
      after,
      reason: reason.trim(),
      at: new Date().toISOString(),
    })
    await persist()
  }
  async function renameCategory(id: string, name: string) {
    const category = ledger.value.categories.find((c) => c.categoryId === id)
    if (category && name.trim()) {
      category.name = name.trim()
      await persist()
    }
  }
  async function addCategory(
    name: string,
    kind: 'expense' | 'income',
    parentId: string | null,
    color: string,
  ) {
    if (!name.trim()) throw new Error('类别名称不能为空')
    if (parentId && !ledger.value.categories.some((c) => c.categoryId === parentId && c.kind === kind))
      throw new Error('父类别不存在')
    ledger.value.categories.push({
      categoryId: `custom-${crypto.randomUUID()}`,
      parentId,
      name: name.trim(),
      color,
      kind,
      order: ledger.value.categories.length,
      archived: false,
    })
    await persist()
  }
  async function archiveCategory(id: string) {
    const category = ledger.value.categories.find((c) => c.categoryId === id)
    if (!category) return
    category.archived = true
    await persist()
  }
  async function mergeCategory(sourceId: string, targetId: string) {
    if (sourceId === targetId) throw new Error('不能合并到自身')
    const target = ledger.value.categories.find((c) => c.categoryId === targetId)
    if (!target) throw new Error('目标类别不存在')
    for (const a of ledger.value.annotations.filter((a) => a.categoryId === sourceId))
      await updateAnnotation(a.txId, { categoryId: targetId })
    await archiveCategory(sourceId)
  }
  async function setLedger(next: Ledger) {
    if (mode.value !== 'local') throw new Error('恢复账本只支持本地模式')
    const previous = ledger.value
    ledger.value = next
    try {
      await persist()
    } catch (error) {
      ledger.value = previous
      throw error
    }
  }
  async function removeBatch(id: string) {
    if (mode.value === 'demo') throw new Error('演示账本不能撤销批次')
    if (mode.value === 'cloud') {
      const ids = new Set(ledger.value.transactions.filter((t) => t.batchIds.includes(id)).map((t) => t.txId))
      const { removeCloudBatch } = await import('../repositories/cloud')
      await removeCloudBatch(cloudUid.value, id)
      ledger.value.transactions = ledger.value.transactions.filter((t) => !ids.has(t.txId))
      ledger.value.annotations = ledger.value.annotations.filter((a) => !ids.has(a.txId))
      ledger.value.links = ledger.value.links.filter((l) => !l.txIds.some((txId) => ids.has(txId)))
      ledger.value.batches = ledger.value.batches.filter((b) => b.batchId !== id)
      return
    }
    const next = JSON.parse(JSON.stringify(ledger.value)) as Ledger
    const affected = next.transactions.filter((t) => t.batchIds.includes(id))
    const ids = new Set(affected.filter((t) => t.batchIds.length === 1).map((t) => t.txId))
    next.transactions = next.transactions
      .filter((t) => !ids.has(t.txId))
      .map((t) => ({ ...t, batchIds: t.batchIds.filter((b) => b !== id) }))
    next.annotations = next.annotations.filter((a) => !ids.has(a.txId))
    next.links = next.links.filter((l) => !l.txIds.some((x) => ids.has(x)))
    next.batches = next.batches.filter((b) => b.batchId !== id)
    await setLedger(next)
  }
  function transactionById(id: string): Transaction | undefined {
    return ledger.value.transactions.find((t) => t.txId === id)
  }
  return {
    mode,
    cloudUid,
    cloudStatus,
    cloudLastSync,
    ledger,
    busy,
    error,
    filter,
    analytics,
    switchMode,
    enterCloud,
    restoreCloudSession,
    persist,
    commitImport,
    updateAnnotation,
    bulkClassify,
    addRule,
    applyRules,
    confirmMerchantGroup,
    addLink,
    removeLink,
    correctTransaction,
    renameCategory,
    addCategory,
    archiveCategory,
    mergeCategory,
    setLedger,
    removeBatch,
    transactionById,
  }
})
