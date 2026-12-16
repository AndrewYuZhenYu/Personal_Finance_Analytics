import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { classifyMany, merchantKeyFor, normalizeMerchantRule } from '../domain/categories'
import { deriveTransactionFacts, needsExpenseCategory } from '../domain/transactionFacts'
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
  const importing = ref(false)
  const error = ref('')
  const filter = ref<DateFilter>({
    from: '',
    to: '',
    accountIds: [],
    currency: 'CNY',
    nature: '',
    categoryId: '',
    merchant: '',
    search: '',
  })
  let session = 0
  const annotationTasks = new Set<string>()
  let deferredAnnotations: Annotation[] | null = null
  const analytics = computed(() => aggregate(ledger.value, filter.value))
  async function switchMode(next: 'guest' | 'demo' | 'local') {
    if (importing.value) throw new Error('入库进行中，请等待完成后切换账本')
    session++
    deferredAnnotations = null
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
    if (importing.value) throw new Error('入库进行中，请等待完成后切换账本')
    const { watchCloud } = await import('../repositories/cloud')
    session++
    deferredAnnotations = null
    cloudStop?.()
    cloudUid.value = uid
    ledger.value = next
    mode.value = 'cloud'
    filter.value.accountIds = []
    filter.value.currency = next.settings.currency
    let allTransactions: Transaction[] = next.transactions,
      allBatches: Batch[] = next.batches,
      allAnnotations = next.annotations, allLinks = next.links
    cloudStatus.value = '正在连接'
    cloudStop = watchCloud(
      uid,
      (patch, status) => {
        if (mode.value !== 'cloud' || cloudUid.value !== uid) return
        if (patch.annotations) allAnnotations = patch.annotations
        if (patch.links) allLinks = patch.links
        if (patch.annotations && annotationTasks.size) { deferredAnnotations = patch.annotations; patch = { ...patch }; delete patch.annotations }
        if (patch.transactions) allTransactions = patch.transactions
        if (patch.batches) allBatches = patch.batches
        const complete = new Set(allBatches.filter((b) => b.status === 'complete').map((b) => b.batchId))
        const visibleTransactions = allTransactions.filter(t => t.batchIds.some(id => complete.has(id)))
        const visibleIds = new Set(visibleTransactions.map(tx => tx.txId))
        Object.assign(ledger.value, patch, {
          transactions: visibleTransactions,
          ...(!annotationTasks.size ? { annotations: allAnnotations.filter(a => visibleIds.has(a.txId)) } : {}),
          links: allLinks.filter(link => link.txIds.every(id => visibleIds.has(id))),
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
      return 0
    if (mode.value === 'cloud') {
      if (!cloudUid.value) throw new Error('尚未登录云账本')
      if (importing.value) throw new Error('已有入库任务正在执行')
      const { commitCloudImport, loadCloud } = await import('../repositories/cloud')
      if (importing.value || mode.value !== 'cloud') throw new Error('账本已切换或已有任务，请重试')
      importing.value = true
      const uid = cloudUid.value
      cloudStop?.()
      cloudStop = null
      cloudStatus.value = '正在导入'
      let count = 0, failure: unknown
      try {
        count = await commitCloudImport(uid, preview, ledger.value, (completed, total) => {
          cloudStatus.value = `正在导入 ${completed}/${total}`
          onProgress?.(completed, total)
        })
      } catch (error) { failure = error }
      try {
        if (mode.value === 'cloud' && cloudUid.value === uid) {
          const refreshed = await loadCloud(uid)
          importing.value = false
          if (mode.value === 'cloud' && cloudUid.value === uid) await enterCloud(uid, refreshed)
        }
      } catch (error) {
        cloudStatus.value = '入库后刷新失败，请重连核对实际结果'
        failure = new Error(`云端可能已写入，请重连核对后重试：${error instanceof Error ? error.message : '刷新失败'}${failure instanceof Error ? '；' + failure.message : ''}`)
      } finally { importing.value = false }
      if (failure) throw failure
      return count
    }

    const selected = preview.rows.filter((r) => r.tx && r.decision === 'keep')
    const duplicates = preview.rows.filter(row => row.tx && row.status === 'duplicate')
    if (!selected.length && !duplicates.length) throw new Error('没有可导入的交易')
    const batchId = crypto.randomUUID()
    const next = JSON.parse(JSON.stringify(ledger.value)) as Ledger
    for (const account of preview.accounts)
      if (selected.some((r) => r.tx?.accountId === account.accountId)) next.accounts.push(account)
    for (const binding of preview.bindings) {
      const account = next.accounts.find((a) => a.accountId === binding.accountId)
      if (account && !account.sourceAccountKeys.includes(binding.sourceKey))
        account.sourceAccountKeys.push(binding.sourceKey)
    }
    for (const row of duplicates) { const existing = next.transactions.find(tx => tx.fingerprint === row.tx!.fingerprint); if (existing && !existing.batchIds.includes(batchId)) existing.batchIds.push(batchId) }
    for (const row of selected) {
      const tx = row.tx!
      tx.batchIds = [batchId]
      next.transactions.push(tx)
    }
    next.annotations.push(...classifyMany(selected.map(row => row.tx!), next.accounts, next.rules, next.categories, next.settings.ownerName))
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
    importing.value = true
    try { await setLedger(next) } finally { importing.value = false }
    return selected.length
  }
  async function updateAnnotation(
    txId: string,
    patch: { nature?: Nature; categoryId?: string | null; userNote?: string; tags?: string[] },
  ) {
    if (annotationTasks.has(txId)) throw new Error('该交易正在保存，请稍后重试')
    const tx = ledger.value.transactions.find(tx => tx.txId === txId)
    if (!tx) throw new Error('交易不存在')
    const old = ledger.value.annotations.find(a => a.txId === txId)
    const base = old ?? classifyMany([tx], ledger.value.accounts, ledger.value.rules, ledger.value.categories, ledger.value.settings.ownerName)[0]!
    const classifying = Object.hasOwn(patch, 'categoryId') && patch.categoryId !== base.categoryId
    if (classifying && patch.categoryId) validateExpenseCategory(patch.categoryId)
    const facts = deriveTransactionFacts(tx, ledger.value.settings.ownerName)
    if (classifying && (!facts.included || facts.direction !== 'outflow')) throw new Error('仅非本人负数交易可设置支出类别')
    const next: Annotation = {
      ...base, ...patch,
      nature: facts.ownTransfer ? 'internal_transfer' : facts.direction === 'inflow' ? 'income' : facts.direction === 'outflow' ? 'expense' : 'adjustment',
      ...(classifying ? { manualLocked: true, classificationStatus: 'manual', confidenceTier: '人工', reason: '用户手工确认' } as const : {}),
      revision: (old?.revision ?? 0) + 1, updatedAt: new Date().toISOString(),
    }
    const result = await saveAnnotationChanges([{ next, expectedRevision: old?.revision ?? 0 }])
    if (!result.succeeded.length) throw new Error(result.conflicts.length ? '分类版本冲突，请核对最新记录后重试' : result.errors.join('；') || '保存失败')
  }
  function validateExpenseCategory(id: string) {
    if (!ledger.value.categories.some(c => c.categoryId === id && c.kind === 'expense' && !c.archived)) throw new Error('请选择有效且未归档的支出类别')
  }
  async function saveAnnotationChanges(changes: { next: Annotation; expectedRevision: number }[]) {
    const currentSession = session, currentLedger = ledger.value, uid = cloudUid.value
    if (changes.some(c => annotationTasks.has(c.next.txId))) throw new Error('目标交易正在处理中')
    for (const c of changes) annotationTasks.add(c.next.txId)
    try {
      let result = { succeeded: changes.map(c => c.next.txId), conflicts: [] as string[], failed: [] as string[], errors: [] as string[] }
      if (mode.value === 'cloud') {
        const { updateCloudAnnotations } = await import('../repositories/cloud')
        result = await updateCloudAnnotations(uid, changes)
      }
      if (session !== currentSession || ledger.value !== currentLedger) throw new Error('账本已切换，操作结果请回原账本核对')
      const succeeded = new Set(result.succeeded)
      const updates = new Map(changes.filter(c => succeeded.has(c.next.txId)).map(c => [c.next.txId, c.next]))
      const before = ledger.value.annotations
      const source = deferredAnnotations ?? before
      const merged = new Map(source.map(a => [a.txId, a]))
      for (const a of before) if ((merged.get(a.txId)?.revision ?? 0) < a.revision) merged.set(a.txId, a)
      for (const [id, next] of updates) if ((merged.get(id)?.revision ?? 0) <= next.revision) merged.set(id, next)
      ledger.value.annotations = [...merged.values()]
      if (mode.value === 'local') {
        try { await persist() } catch (error) { ledger.value.annotations = before; throw error }
      }
      return result
    } finally {
      for (const c of changes) annotationTasks.delete(c.next.txId)
      if (session === currentSession && !annotationTasks.size) deferredAnnotations = null
    }
  }
  async function applyCategoryBatch(ids: string[], categoryId: string) {
    validateExpenseCategory(categoryId)
    const annotations = new Map(ledger.value.annotations.map(a => [a.txId, a]))
    const targets = new Set(ids), changes: { next: Annotation; expectedRevision: number }[] = [], skipped: string[] = []
    for (const tx of ledger.value.transactions) {
      if (!targets.delete(tx.txId)) continue
      const facts = deriveTransactionFacts(tx, ledger.value.settings.ownerName)
      if (!facts.included || facts.direction !== 'outflow') { skipped.push(tx.txId); continue }
      const old = annotations.get(tx.txId)
      const base = old ?? classifyMany([tx], ledger.value.accounts, [], ledger.value.categories, ledger.value.settings.ownerName)[0]!
      changes.push({ next: { ...base, nature: 'expense', categoryId, manualLocked: true, classificationStatus: 'manual', confidenceTier: '人工', reason: '用户批量确认', revision: (old?.revision ?? 0) + 1, updatedAt: new Date().toISOString() }, expectedRevision: old?.revision ?? 0 })
    }
    return { ...await saveAnnotationChanges(changes), skipped: [...skipped, ...targets] }
  }
  async function bulkClassify(ids: string[], _nature: Nature, categoryId: string | null) {
    if (!categoryId) throw new Error('请选择支出类别')
    return applyCategoryBatch(ids, categoryId)
  }
  async function addRule(rule: Omit<Rule, 'ruleId' | 'version' | 'createdAt' | 'updatedAt'>) {
    const at = new Date().toISOString()
    if (!rule.categoryId) throw new Error('请选择支出类别')
    validateExpenseCategory(rule.categoryId)
    const value = rule.field === 'merchantKey' ? normalizeMerchantRule(rule.value) : rule.value.trim()
    if (!value) throw new Error('需要可辨认的商户名称，不能只用支付机构名称建立规则')
    const previous = ledger.value.rules.find(item => item.field === rule.field && item.operator === (rule.field === 'merchantKey' ? 'exact' : rule.operator) && item.value.toLowerCase() === value.toLowerCase())
    const next: Rule = {
      ...rule,
      nature: 'expense',
      operator: rule.field === 'merchantKey' ? 'exact' : rule.operator,
      value,
      ruleId: previous?.ruleId ?? crypto.randomUUID(),
      version: (previous?.version ?? 0) + 1,
      createdAt: at,
      updatedAt: at,
    }
    ledger.value.rules = [...ledger.value.rules.filter(item => item.ruleId !== next.ruleId), next]
    try { await persist() } catch (error) {
      ledger.value.rules = ledger.value.rules.filter((item) => item.ruleId !== next.ruleId)
      if (previous) ledger.value.rules.push(previous)
      throw error
    }
  }
  async function applyRules() {
    const predictions = classifyMany(ledger.value.transactions, ledger.value.accounts, ledger.value.rules, ledger.value.categories, ledger.value.settings.ownerName)
    const annotations = new Map(ledger.value.annotations.map(a => [a.txId, a]))
    const changes: { next: Annotation; expectedRevision: number }[] = []
    for (const [index, tx] of ledger.value.transactions.entries()) {
      const a = annotations.get(tx.txId), facts = deriveTransactionFacts(tx, ledger.value.settings.ownerName)
      if (a?.manualLocked || !facts.included || facts.direction !== 'outflow') continue
      const result: Annotation = { ...predictions[index]!, userNote: a?.userNote ?? '', tags: a?.tags ?? [], revision: (a?.revision ?? 0) + 1 }
      if (a && Object.keys(result).filter(key => !['updatedAt', 'revision'].includes(key)).every(key => JSON.stringify(a[key as keyof Annotation]) === JSON.stringify(result[key as keyof Annotation]))) continue
      changes.push({ next: result, expectedRevision: a?.revision ?? 0 })
    }
    return saveAnnotationChanges(changes)
  }
  async function confirmMerchantGroup(merchantKey: string, categoryId: string, remember: boolean, ids: string[]) {
    validateExpenseCategory(categoryId)
    const selectedIds = new Set(ids)
    const rows = ledger.value.transactions.filter((tx) =>
      selectedIds.has(tx.txId) &&
      needsExpenseCategory(tx, ledger.value.annotations.find(item => item.txId === tx.txId), ledger.value.categories, ledger.value.settings.ownerName) &&
      (ledger.value.annotations.find((item) => item.txId === tx.txId)?.merchantKey ?? merchantKeyFor(tx, ledger.value.accounts)) === merchantKey,
    )
    if (!merchantKey || !rows.length) throw new Error('没有可批量确认的同商户交易')
    const result = await applyCategoryBatch(rows.map(tx => tx.txId), categoryId)
    let ruleSaved = false, ruleError = ''
    if (remember && result.succeeded.length) {
      try { await addRule({ enabled: true, priority: 80, field: 'merchantKey', operator: 'exact', value: merchantKey, nature: 'expense', categoryId }); ruleSaved = true }
      catch (error) { ruleError = error instanceof Error ? error.message : '规则保存失败' }
    }
    return { ...result, ruleSaved, ruleError }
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
    // Auxiliary links do not change direction or expense classification.
    await persist()
  }
  async function removeLink(id: string) {
    const link = ledger.value.links.find((x) => x.linkId === id)
    if (!link) return
    link.status = 'removed'
    link.revision++
    // Removing an auxiliary link leaves existing manual annotations intact.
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
  function validateCategoryName(name: string, kind: 'expense' | 'income', parentId: string | null, except = '') {
    const trimmed = name.trim()
    if (!trimmed || trimmed.length > 80) throw new Error('类别名称需要1至80字')
    if (ledger.value.categories.some(c => c.categoryId !== except && c.kind === kind && c.parentId === parentId && c.name.trim() === trimmed)) throw new Error('同级已有同名类别')
    return trimmed
  }
  async function renameCategory(id: string, name: string) {
    const category = ledger.value.categories.find(c => c.categoryId === id)
    if (!category) throw new Error('类别不存在')
    const nextName = validateCategoryName(name, category.kind, category.parentId, id), before = category.name
    category.name = nextName
    try { await persist() } catch (error) { category.name = before; throw error }
  }
  async function addCategory(name: string, kind: 'expense' | 'income', parentId: string | null, color: string) {
    const normalized = validateCategoryName(name, kind, parentId)
    if (parentId && !ledger.value.categories.some(c => c.categoryId === parentId && c.kind === kind && !c.archived)) throw new Error('父类别不存在或已归档')
    const categoryId = `custom-${crypto.randomUUID()}`
    ledger.value.categories.push({ categoryId, parentId, name: normalized, color, kind, order: ledger.value.categories.length, archived: false })
    try { await persist() } catch (error) { ledger.value.categories = ledger.value.categories.filter(c => c.categoryId !== categoryId); throw error }
    return categoryId
  }
  async function archiveCategory(id: string, archived = true) {
    const category = ledger.value.categories.find(c => c.categoryId === id)
    if (!category) throw new Error('类别不存在')
    const before = category.archived
    category.archived = archived
    try { await persist() } catch (error) { category.archived = before; throw error }
  }
  async function updateAccount(id: string, patch: { displayName?: string; ownerType?: 'self' | 'other'; active?: boolean }) {
    const account = ledger.value.accounts.find(a => a.accountId === id)
    if (!account) throw new Error('账户不存在')
    if (patch.displayName !== undefined) {
      patch.displayName = patch.displayName.trim()
      if (!patch.displayName || patch.displayName.length > 100) throw new Error('账户名称需要1至100字')
    }
    const before = { ...account }; Object.assign(account, patch)
    try { await persist() } catch (error) { Object.assign(account, before); throw error }
  }
  async function updateRule(id: string, patch: Partial<Pick<Rule, 'enabled' | 'categoryId' | 'priority'>>) {
    const rule = ledger.value.rules.find(rule => rule.ruleId === id)
    if (!rule) throw new Error('规则不存在')
    if (patch.categoryId) validateExpenseCategory(patch.categoryId)
    if (patch.priority !== undefined && (!Number.isInteger(patch.priority) || patch.priority < 0 || patch.priority > 100)) throw new Error('优先级需要0至100的整数')
    const before = { ...rule }; Object.assign(rule, patch, { version: rule.version + 1, updatedAt: new Date().toISOString() })
    try { await persist() } catch (error) { Object.assign(rule, before); throw error }
  }
  async function disableCoverage(id: string) {
    const coverage = ledger.value.coverage.find(c => c.coverageId === id)
    if (!coverage) throw new Error('覆盖区间不存在')
    const before = coverage.confirmed; coverage.confirmed = false
    try { await persist() } catch (error) { coverage.confirmed = before; throw error }
  }
  async function updateCategoryStyle(id: string, patch: { color?: string; order?: number }) {
    const category = ledger.value.categories.find(c => c.categoryId === id)
    if (!category) throw new Error('类别不存在')
    if (patch.color && !/^#[0-9a-f]{6}$/i.test(patch.color)) throw new Error('颜色格式不正确')
    if (patch.order !== undefined && (!Number.isInteger(patch.order) || patch.order < 0)) throw new Error('排序需要非负整数')
    const before = { ...category }; Object.assign(category, patch)
    try { await persist() } catch (error) { Object.assign(category, before); throw error }
  }
  async function mergeCategory(sourceId: string, targetId: string) {
    if (sourceId === targetId) throw new Error('不能合并到自身')
    const source = ledger.value.categories.find(c => c.categoryId === sourceId)
    const target = ledger.value.categories.find(c => c.categoryId === targetId)
    if (!source || !target || target.archived || source.kind !== target.kind || source.parentId !== target.parentId) throw new Error('请选择同级同类且未归档的目标类别')
    if (ledger.value.categories.some(c => c.parentId === sourceId)) throw new Error('请先处理该类别的子类别，再合并，避免层级引用冲突')
    const changes = ledger.value.annotations.filter(a => a.categoryId === sourceId || a.suggestedCategoryId === sourceId).map(a => ({
      expectedRevision: a.revision,
      next: { ...a, categoryId: a.categoryId === sourceId ? targetId : a.categoryId, suggestedCategoryId: a.suggestedCategoryId === sourceId ? targetId : a.suggestedCategoryId, revision: a.revision + 1, updatedAt: new Date().toISOString() },
    }))
    const result = await saveAnnotationChanges(changes)
    if (result.failed.length || result.conflicts.length) throw new Error(`合并部分完成：成功${result.succeeded.length}，冲突${result.conflicts.length}，失败${result.failed.length}；原类别未归档，可核对后重试`)
    const before = ledger.value.rules, archived = source.archived
    ledger.value.rules = before.map(rule => rule.categoryId === sourceId ? { ...rule, categoryId: targetId, version: rule.version + 1, updatedAt: new Date().toISOString() } : rule)
    source.archived = true
    try { await persist() } catch (error) { ledger.value.rules = before; source.archived = archived; throw new Error(`交易已迁移，规则/归档保存失败，请重试：${error instanceof Error ? error.message : '保存失败'}`) }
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
      if (importing.value || annotationTasks.size) throw new Error('有进行中的写入，请完成后撤销批次')
      const uid = cloudUid.value
      const { removeCloudBatch, loadCloud } = await import('../repositories/cloud')
      await removeCloudBatch(uid, id)
      if (mode.value === 'cloud' && cloudUid.value === uid) await enterCloud(uid, await loadCloud(uid))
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
    importing,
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
    applyCategoryBatch,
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
    updateCategoryStyle,
    updateAccount,
    updateRule,
    disableCoverage,
    setLedger,
    removeBatch,
    transactionById,
  }
})
