import {
  autoRefundChanges,
  buildAnalysisRows,
  buildRefundIndex,
  getRefundState,
  makeRefundAllocation,
  REFUND_ALGORITHM_VERSION,
  type RefundCandidate,
} from '../domain/refunds'
import type { RefundChange } from '../repositories/refunds'
import { readOwnerIdentity, writeOwnerIdentity } from '../repositories/ownerIdentity'
import { completeBatchIds } from '../domain/importVisibility'
import { captureMetadataBaseline } from '../repositories/metadataState'
import { defineStore } from 'pinia'
import { computed, ref, watch, onScopeDispose } from 'vue'
import { classifyMany, merchantKeyFor, prepareUserRule, planRuleChanges } from '../domain/categories'
import { deriveTransactionFacts, needsExpenseCategory } from '../domain/transactionFacts'
import { aggregate } from '../domain/analytics'
import {
  SCHEMA_VERSION,
  type Annotation,
  type CashflowTreatment,
  type CashflowExclusionReason,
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
import {
  importBatchId,
  sourceTransactionId,
  transactionFingerprint,
  type ImportResult,
} from '../domain/import'

export const useLedgerStore = defineStore('ledger', () => {
  const mode = ref<'guest' | 'demo' | 'local' | 'cloud'>(import.meta.env.PROD ? 'guest' : 'demo')
  const cloudUid = ref('')
  const cloudStatus = ref('未登录'),
    cloudLastSync = ref('')
  let cloudStop: Unsubscribe | null = null
  let cloudWatchGeneration = 0
  const ledger = ref<Ledger>(import.meta.env.PROD ? emptyLedger() : demoLedger())
  const busy = ref(false)
  const importing = ref(false)
  const error = ref('')
  const lastImportResult = ref<ImportResult | null>(null)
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
  let session = 0,
    metadataTasks = 0
  const sessionVersion = ref(0)
  const annotationTasks = new Set<string>()
  const annotationConfirmed = new Map<string, Annotation>(),
    annotationAffected = new Set<string>()
  let lastCloudState: 'cache' | 'pending' | 'synced' = 'cache'
  let deferredAnnotations: Annotation[] | null = null
  const ownerIdentitySaving = ref(false)
  const ownerIdentityStatus = ref<'unconfigured' | 'saved' | 'saving' | 'local-only' | 'conflict'>(
    'unconfigured',
  )
  const ownerIdentityError = ref('')
  let observedOwnerName = ''
  const ownerScope = () => (mode.value === 'cloud' ? `cloud:${cloudUid.value}` : mode.value)
  function reconcileOwnerIdentity(settings: Ledger['settings'], trusted = true): Ledger['settings'] {
    if (trusted) observedOwnerName = settings.ownerName ?? ''
    const cached = readOwnerIdentity(ownerScope())
    if (cached && (!trusted || cached.pendingSync)) {
      if (cached.name === observedOwnerName) {
        ownerIdentityStatus.value = ownerIdentitySaving.value ? 'saving' : 'saved'
        ownerIdentityError.value = ''
        try {
          writeOwnerIdentity(ownerScope(), { name: cached.name, pendingSync: false, baseName: cached.name })
        } catch {
          /* Cloud identity remains authoritative. */
        }
      } else {
        ownerIdentityStatus.value = ownerIdentitySaving.value
          ? 'saving'
          : observedOwnerName !== cached.baseName && observedOwnerName
            ? 'conflict'
            : 'local-only'
        if (!cached.pendingSync) {
          try {
            writeOwnerIdentity(ownerScope(), { ...cached, pendingSync: true })
          } catch {
            /* Effective identity is retained in memory. */
          }
        }
        if (ownerIdentityStatus.value === 'conflict')
          ownerIdentityError.value = '云端本人身份与本机不同；当前使用本机明确确认的身份，请核对后重试同步。'
      }
      return { ...settings, ownerName: cached.name }
    }
    if (trusted) {
      try {
        writeOwnerIdentity(ownerScope(), {
          name: observedOwnerName,
          pendingSync: false,
          baseName: observedOwnerName,
        })
      } catch {
        /* Server remains authoritative. */
      }
    }
    ownerIdentityStatus.value = observedOwnerName.trim() ? 'saved' : 'unconfigured'
    ownerIdentityError.value = ''
    return settings
  }
  async function setOwnerIdentity(value: string) {
    if (busy.value || ownerIdentitySaving.value || importing.value || annotationTasks.size || metadataTasks)
      throw new Error('有保存或入库正在进行，请完成后设置本人身份')
    const name = value.normalize('NFKC').trim()
    if (name.length > 80) throw new Error('本人姓名最多80字')
    const currentSession = session,
      scope = ownerScope(),
      uid = cloudUid.value,
      targetMode = mode.value
    const expectedName = observedOwnerName
    // Cache first: a rejected/offline cloud write must not silently undo the
    // identity the user just confirmed or reintroduce their transfers as spending.
    writeOwnerIdentity(scope, { name, pendingSync: true, baseName: expectedName })
    ledger.value.settings = { ...ledger.value.settings, ownerName: name }
    ownerIdentitySaving.value = true
    ownerIdentityStatus.value = 'saving'
    ownerIdentityError.value = ''
    metadataTasks++
    try {
      if (targetMode === 'cloud') {
        if (!navigator.onLine) throw new Error('当前离线')
        const { saveCloudOwnerIdentity } = await import('../repositories/cloud')
        const result = await saveCloudOwnerIdentity(uid, name, expectedName)
        if (session !== currentSession) throw new Error('账本已切换，请回原账本核对身份保存结果')
        observedOwnerName = result.settings.ownerName ?? ''
        if (!result.saved) {
          ownerIdentityStatus.value = 'conflict'
          ownerIdentityError.value = '另一设备已修改本人身份；本机排除已生效，请核对后重试同步。'
          return { synced: false }
        }
      } else if (targetMode === 'local') await saveLocal(ledger.value)
      try {
        writeOwnerIdentity(scope, { name, pendingSync: false, baseName: name })
      } catch {
        /* The ledger save has already been confirmed. */
      }
      observedOwnerName = name
      if (session === currentSession) {
        ledger.value.settings = { ...ledger.value.settings, ownerName: name }
        ownerIdentityStatus.value = name ? 'saved' : 'unconfigured'
      }
      return { synced: true }
    } catch (error) {
      try {
        writeOwnerIdentity(scope, { name, pendingSync: true, baseName: expectedName })
      } catch {
        /* Preserve the effective in-memory identity. */
      }
      if (session === currentSession) {
        ledger.value.settings = { ...ledger.value.settings, ownerName: name }
        ownerIdentityStatus.value = 'local-only'
        ownerIdentityError.value = `本机已生效，尚未同步到账本：${error instanceof Error ? error.message : '保存失败'}。可重试同步；请检查网络及现有安全规则是否允许本人姓名字段。`
      }
      return { synced: false }
    } finally {
      metadataTasks--
      ownerIdentitySaving.value = false
    }
  }
  ledger.value.settings = reconcileOwnerIdentity(ledger.value.settings)
  const refundBusy = ref(false)
  const refundBase = computed(() => getRefundState(ledger.value))
  const refundCandidates = ref<RefundCandidate[]>([]),
    refundMatching = ref(false),
    refundMatchError = ref('')
  let refundWorker: Worker | null = null,
    refundWorkerEpoch = 0,
    refundWorkerSession = -1
  function startRefundMatching(base: ReturnType<typeof getRefundState>) {
    const epoch = ++refundWorkerEpoch,
      currentSession = session
    if (refundWorkerSession !== session) {
      refundWorker?.terminate()
      refundWorker = null
    }
    refundMatchError.value = ''
    if (ledger.value.transactions.length < 5000) {
      refundWorker?.terminate()
      refundWorker = null
      refundMatching.value = false
      refundCandidates.value = base.candidates
      return
    }
    refundCandidates.value = []
    refundMatching.value = true
    try {
      const worker =
        refundWorker ??
        new Worker(new URL('../workers/refund.worker.ts', import.meta.url), { type: 'module' })
      refundWorkerSession = currentSession
      refundWorker = worker
      worker.onmessage = (
        event: MessageEvent<{ epoch: number; candidates?: RefundCandidate[]; error?: string }>,
      ) => {
        if (event.data.epoch !== epoch || epoch !== refundWorkerEpoch || session !== currentSession) return
        refundCandidates.value = event.data.candidates ?? []
        refundMatchError.value = event.data.error ?? ''
        refundMatching.value = false
      }
      worker.onerror = worker.onmessageerror = () => {
        if (epoch !== refundWorkerEpoch) return
        refundMatching.value = false
        refundMatchError.value = '退款候选线程失败，可重试；已确认抵扣及人工搜索仍可用'
        worker.terminate()
        if (refundWorker === worker) refundWorker = null
      }
      worker.postMessage({ epoch, ledger: JSON.parse(JSON.stringify(ledger.value)) })
    } catch (error) {
      refundMatching.value = false
      refundMatchError.value = error instanceof Error ? error.message : '退款候选启动失败'
    }
  }
  watch(refundBase, startRefundMatching, { immediate: true })
  function retryRefundMatching() {
    startRefundMatching(refundBase.value)
  }
  onScopeDispose(() => {
    refundWorker?.terminate()
    cloudStop?.()
    cloudStop = null
  })
  const refundState = computed(() => ({ index: refundBase.value.index, candidates: refundCandidates.value }))
  const analysisRows = computed(() => buildAnalysisRows(ledger.value, refundState.value.index))
  let deferredRefunds: Ledger['refundAllocations'] | null = null,
    deferredRefundLinks: Link[] | null = null
  const analytics = computed(() => aggregate(ledger.value, filter.value, refundCandidates.value))
  async function switchMode(next: 'guest' | 'demo' | 'local') {
    if (busy.value || importing.value || metadataTasks || annotationTasks.size || refundBusy.value)
      throw new Error('有写入正在进行，请完成后切换账本')
    const currentSession = ++session
    sessionVersion.value = session
    deferredAnnotations = null
    annotationAffected.clear()
    annotationConfirmed.clear()
    busy.value = true
    error.value = ''
    try {
      const loaded = next === 'local' ? await loadLocal() : next === 'demo' ? demoLedger() : emptyLedger()
      if (session !== currentSession) return
      cloudStop?.()
      cloudStop = null
      cloudUid.value = ''
      cloudStatus.value = '未登录'
      ledger.value = loaded
      mode.value = next
      ledger.value.settings = reconcileOwnerIdentity(ledger.value.settings)
      localStorage.setItem('pfa-ledger-mode', next)
      filter.value.accountIds = []
      filter.value.currency = ledger.value.settings.currency
    } catch (e) {
      error.value = e instanceof Error ? e.message : '读取失败'
    } finally {
      busy.value = false
    }
  }
  async function enterCloud(uid: string, next: Ledger, preserveTaskSession = false) {
    if (
      (importing.value && !preserveTaskSession) ||
      metadataTasks ||
      annotationTasks.size ||
      refundBusy.value
    )
      throw new Error('有写入正在进行，请完成后切换账本')
    const { watchCloud, cloudLedgerTrusted } = await import('../repositories/cloud')
    if (ownerIdentitySaving.value || metadataTasks || annotationTasks.size)
      throw new Error('有写入正在进行，请完成后切换账本')
    const previousAccounts =
      mode.value === 'cloud' && cloudUid.value === uid ? [...filter.value.accountIds] : []
    if (!preserveTaskSession) {
      session++
      sessionVersion.value = session
      annotationAffected.clear()
      annotationConfirmed.clear()
    }
    const cloudSession = ++cloudWatchGeneration
    deferredAnnotations = null
    cloudStop?.()
    cloudUid.value = uid
    ledger.value = next
    mode.value = 'cloud'
    ledger.value.settings = reconcileOwnerIdentity(
      ledger.value.settings,
      cloudLedgerTrusted.get(next) ?? false,
    )
    localStorage.setItem('pfa-ledger-mode', 'cloud')
    filter.value.accountIds = previousAccounts
    filter.value.currency = next.settings.currency
    let allTransactions: Transaction[] = next.transactions,
      allBatches: Batch[] = next.batches,
      allAnnotations = next.annotations,
      allLinks = next.links
    cloudStatus.value = '正在连接'
    cloudStop = watchCloud(
      uid,
      (patch, status, source) => {
        if (mode.value !== 'cloud' || cloudUid.value !== uid || cloudWatchGeneration !== cloudSession) return
        if (patch.settings)
          patch = { ...patch, settings: reconcileOwnerIdentity(patch.settings, source?.trusted ?? false) }
        if (refundBusy.value) {
          if (patch.refundAllocations) {
            deferredRefunds = patch.refundAllocations
            patch = { ...patch }
            delete patch.refundAllocations
          }
          if (patch.links) {
            deferredRefundLinks = patch.links
            patch = { ...patch }
            delete patch.links
          }
        }
        if (patch.annotations) allAnnotations = patch.annotations
        if (patch.links) allLinks = patch.links
        if (patch.annotations && annotationTasks.size) {
          deferredAnnotations = patch.annotations
          patch = { ...patch }
          delete patch.annotations
        }
        if (patch.transactions) allTransactions = patch.transactions
        if (patch.batches) allBatches = patch.batches
        const visibleChanged = !!(patch.transactions || patch.batches)
        const complete = visibleChanged ? completeBatchIds(allTransactions, allBatches) : null
        const visibleTransactions = complete
          ? allTransactions.filter((t) => t.batchIds.some((id) => complete.has(id)))
          : ledger.value.transactions
        const visibleIds = new Set(visibleTransactions.map((tx) => tx.txId))
        Object.assign(ledger.value, patch, {
          ...(visibleChanged ? { transactions: visibleTransactions } : {}),
          ...(!annotationTasks.size && (patch.annotations || visibleChanged)
            ? { annotations: allAnnotations.filter((a) => visibleIds.has(a.txId)) }
            : {}),
          ...(patch.links || visibleChanged ? { links: allLinks } : {}),
        })
        lastCloudState = status
        cloudStatus.value = annotationTasks.size
          ? '分类保存中，等待确认'
          : status === 'synced'
            ? '已同步'
            : status === 'pending'
              ? '有待提交写入'
              : '离线缓存'
        if (status === 'synced') cloudLastSync.value = new Date().toLocaleString('zh-CN')
      },
      (message) => {
        if (cloudWatchGeneration !== cloudSession || mode.value !== 'cloud' || cloudUid.value !== uid) return
        error.value = message
        cloudStatus.value = '同步失败'
      },
    )
  }
  async function restoreCloudSession() {
    const startedSession = session
    const { firebaseConfigured, currentCloudUser, loadCloud } = await import('../repositories/cloud')
    const preferred = localStorage.getItem('pfa-ledger-mode')
    if (preferred && ['guest', 'demo', 'local'].includes(preferred)) {
      await switchMode(preferred as 'guest' | 'demo' | 'local')
      return
    }
    if (!firebaseConfigured) return
    try {
      const user = await currentCloudUser()
      if (user && mode.value !== 'cloud') {
        const fresh = await loadCloud(user.uid)
        if (session === startedSession) await enterCloud(user.uid, fresh)
      }
    } catch (e) {
      error.value = e instanceof Error ? e.message : '恢复云账本失败'
      cloudStatus.value = '连接失败'
    }
  }
  async function reconnectCloud() {
    if (mode.value !== 'cloud' || !cloudUid.value) throw new Error('请先登录云账本')
    const uid = cloudUid.value,
      startedSession = session
    const { loadCloud } = await import('../repositories/cloud')
    const fresh = await loadCloud(uid)
    if (session === startedSession && mode.value === 'cloud' && cloudUid.value === uid) {
      await enterCloud(uid, fresh)
      error.value = ''
    }
  }
  async function persist() {
    const target = JSON.parse(JSON.stringify(ledger.value)) as Ledger,
      targetMode = mode.value,
      uid = cloudUid.value
    const baseline = captureMetadataBaseline()
    // Generic preference saves must not accidentally upload an unsynced local identity.
    if (
      targetMode === 'cloud' &&
      (readOwnerIdentity(ownerScope())?.pendingSync || ownerIdentityStatus.value !== 'saved')
    ) {
      if (observedOwnerName) target.settings.ownerName = observedOwnerName
      else delete target.settings.ownerName
    }
    metadataTasks++
    try {
      if (targetMode === 'local') await saveLocal(target)
      if (targetMode === 'cloud' && uid) {
        const { saveCloudMetadata } = await import('../repositories/cloud')
        await saveCloudMetadata(uid, target, baseline)
      }
    } finally {
      metadataTasks--
    }
  }
  async function commitImport(
    preview: ImportPreview,
    onProgress?: (completed: number, total: number) => void,
  ) {
    if (ownerIdentitySaving.value || busy.value || importing.value)
      throw new Error('本人身份保存、账本切换或入库正在进行，请完成后重试')
    if (mode.value === 'demo') throw new Error('演示模式不接收真实流水，请切换本地账本')
    const startedSession = session
    importing.value = true
    let batchId: string
    try {
      batchId = await importBatchId(preview)
    } catch (err) {
      importing.value = false
      throw err
    }
    if (startedSession !== session) {
      importing.value = false
      throw new Error('账本已切换，请重新预检')
    }
    preview = JSON.parse(JSON.stringify(preview)) as ImportPreview
    lastImportResult.value = null
    if (mode.value === 'cloud') {
      if (!cloudUid.value) {
        importing.value = false
        throw new Error('尚未登录云账本')
      }
      const { commitCloudImport, loadCloud } = await import('../repositories/cloud')
      if (startedSession !== session || mode.value !== 'cloud' || !cloudUid.value) {
        importing.value = false
        throw new Error('账本已切换或已登出，请重试')
      }
      const uid = cloudUid.value
      cloudStop?.()
      cloudStop = null
      cloudStatus.value = '正在导入'
      let count = 0,
        failure: unknown
      try {
        count = await commitCloudImport(
          uid,
          preview,
          ledger.value,
          (completed, total) => {
            cloudStatus.value = `正在导入 ${completed}/${total}`
            onProgress?.(completed, total)
          },
          (result) => {
            lastImportResult.value = result
          },
        )
      } catch (error) {
        failure = error
      }
      try {
        if (mode.value === 'cloud' && cloudUid.value === uid) {
          const refreshed = await loadCloud(uid)
          const autoChanges = autoRefundChanges(refreshed)
          if (autoChanges.length) {
            try {
              const { saveRefundChanges } = await import('../repositories/refunds')
              const autoResult = await saveRefundChanges(uid, autoChanges, refreshed.settings.ownerName)
              refreshed.refundAllocations = autoResult.allocations
              refreshed.links = autoResult.links
              const importResult = lastImportResult.value as ImportResult | null
              if (autoResult.applied.length && importResult) {
                importResult.message += `；已自动冲销一/二级退款 ${autoResult.applied.length} 笔（可在退款核对查看或撤销）`
              }
            } catch {
              // Auto-refund is best-effort; pending refunds remain visible in RefundPanel.
            }
          }
          if (mode.value === 'cloud' && cloudUid.value === uid) await enterCloud(uid, refreshed, true)
        }
      } catch (error) {
        cloudStatus.value = '入库后刷新失败，请重连核对实际结果'
        failure = new Error(
          `云端可能已写入，请重连核对后重试：${error instanceof Error ? error.message : '刷新失败'}${failure instanceof Error ? '；' + failure.message : ''}`,
        )
      } finally {
        importing.value = false
      }
      if (failure) throw failure
      return count
    }

    try {
      const selected = preview.rows.filter((r) => r.tx && r.decision === 'keep')
      const duplicates = preview.rows.filter((row) => row.tx && row.status === 'duplicate')
      if (!selected.length && !duplicates.length) throw new Error('没有可导入的交易')
      const next = JSON.parse(JSON.stringify(ledger.value)) as Ledger
      const sourceIds = new Map(
        await Promise.all(
          preview.rows
            .filter((row) => row.tx)
            .map(async (row) => [row.sourceRow, await sourceTransactionId(preview, row)] as const),
        ),
      )
      if (startedSession !== session) throw new Error('账本已切换，请重新预检')
    for (const account of preview.accounts)
      if (selected.some((r) => r.tx?.accountId === account.accountId)) next.accounts.push(account)
    for (const binding of preview.bindings) {
      const account = next.accounts.find((a) => a.accountId === binding.accountId)
      if (account && !account.sourceAccountKeys.includes(binding.sourceKey))
        account.sourceAccountKeys.push(binding.sourceKey)
    }
    const byId = new Map(next.transactions.map((tx) => [tx.txId, tx])),
      byFingerprint = new Map<string, Transaction[]>()
    for (const tx of next.transactions) {
      const list = byFingerprint.get(tx.fingerprint) ?? []
      list.push(tx)
      byFingerprint.set(tx.fingerprint, list)
    }
    for (const list of byFingerprint.values())
      list.sort((a, b) => a.sourceRow - b.sourceRow || a.txId.localeCompare(b.txId))
    const duplicateAppearances = new Map<string, number>()
    for (const row of duplicates) {
      const fingerprint = row.tx!.fingerprint,
        occurrence = duplicateAppearances.get(fingerprint) ?? 0
      duplicateAppearances.set(fingerprint, occurrence + 1)
      const existing = row.matchedTxId
        ? byId.get(row.matchedTxId)
        : byFingerprint.get(fingerprint)?.[occurrence]
      if (existing) {
        if (!existing.batchIds.includes(batchId)) existing.batchIds.push(batchId)
      } else {
        row.status = 'new'
        row.decision = 'keep'
        selected.push(row)
      }
    }
    const addedRows: typeof selected = []
    let sourceDuplicates = 0
    for (const row of selected) {
      const tx = row.tx!,
        id = sourceIds.get(row.sourceRow)!
      const old = byId.get(id)
      if (old) {
        if (old.fingerprint !== tx.fingerprint)
          throw new Error('同源行解析结果与已入库事实不一致，已停止覆盖')
        if (!old.batchIds.includes(batchId)) old.batchIds.push(batchId)
        sourceDuplicates++
        continue
      }
      tx.txId = id
      tx.batchIds = [batchId]
      next.transactions.push(tx)
      byId.set(id, tx)
      addedRows.push(row)
    }
    next.annotations.push(
      ...classifyMany(
        addedRows.map((row) => row.tx!),
        next.accounts,
        next.rules,
        next.categories,
        next.settings.ownerName,
      ),
    )
      next.batches = next.batches.filter((batch) => batch.batchId !== batchId)
      next.batches.push({
        batchId,
        fileHash: preview.fileHash,
        status: 'complete',
        count: next.transactions.filter((tx) => tx.batchIds[0] === batchId).length,
        duplicateCount: preview.rows.filter((r) => r.status === 'duplicate').length,
        suspectedCount: preview.rows.filter((r) => r.status === 'suspected').length,
        skippedCount: preview.rows.filter((r) => r.decision === 'skip' && r.status !== 'duplicate').length,
        createdAt: new Date().toISOString(),
        schemaVersion: SCHEMA_VERSION,
      })
      const autoChanges = autoRefundChanges(next)
      let autoCleared = 0
      if (autoChanges.length) {
        next.refundAllocations ??= []
        const byRefundId = new Map(next.refundAllocations.map((a) => [a.refundTxId, a]))
        const txMap = new Map(next.transactions.map((tx) => [tx.txId, tx]))
        for (const change of autoChanges) {
          const purchase = txMap.get(change.purchaseTxId)
          const refund = txMap.get(change.refundTxId)
          if (!purchase || !refund) continue
          const old = byRefundId.get(refund.txId)
          byRefundId.set(refund.txId, {
            ...makeRefundAllocation(purchase, refund, change.evidence, (old?.revision ?? 0) + 1),
            mode: 'high-confidence',
          })
          autoCleared++
        }
        next.refundAllocations = [...byRefundId.values()]
      }
      await setLedger(next)
      lastImportResult.value = {
        status: 'success',
        added: addedRows.length,
        duplicate: duplicates.length + sourceDuplicates,
        skipped: preview.rows.filter((row) => row.decision === 'skip' && row.status !== 'duplicate').length,
        error: preview.rows.filter((row) => row.status === 'error').length,
        message: autoCleared
          ? `本次实际入库结果（已自动冲销一/二级退款 ${autoCleared} 笔，可在退款核对查看或撤销）`
          : '本次实际入库结果',
      }
      return addedRows.length
    } finally {
      importing.value = false
    }
  }
  async function updateAnnotation(
    txId: string,
    patch: { nature?: Nature; categoryId?: string | null; userNote?: string; tags?: string[] },
  ) {
    if (patch.userNote !== undefined && patch.userNote.length > 1000) throw new Error('备注不能超过1000字')
    if (patch.tags && (patch.tags.length > 30 || patch.tags.some((tag) => typeof tag !== 'string')))
      throw new Error('标签最多30个，且必须是文字')
    if (annotationTasks.has(txId)) throw new Error('该交易正在保存，请稍后重试')
    const tx = ledger.value.transactions.find((tx) => tx.txId === txId)
    if (!tx) throw new Error('交易不存在')
    const old = ledger.value.annotations.find((a) => a.txId === txId)
    const base =
      old ??
      classifyMany(
        [tx],
        ledger.value.accounts,
        ledger.value.rules,
        ledger.value.categories,
        ledger.value.settings.ownerName,
      )[0]!
    const classifying = Object.hasOwn(patch, 'categoryId') && patch.categoryId !== base.categoryId
    if (classifying && patch.categoryId) validateExpenseCategory(patch.categoryId)
    const facts = deriveTransactionFacts(tx, ledger.value.settings.ownerName, old)
    if (classifying && (!facts.included || facts.direction !== 'outflow'))
      throw new Error('仅纳入收支统计的负数交易可设置支出类别；已剔除记录请先恢复纳入')
    const next: Annotation = {
      ...base,
      ...patch,
      nature: facts.ownTransfer
        ? 'internal_transfer'
        : facts.direction === 'inflow'
          ? 'income'
          : facts.direction === 'outflow'
            ? 'expense'
            : 'adjustment',
      ...(classifying
        ? ({
            manualLocked: true,
            classificationStatus: 'manual',
            confidenceTier: '人工',
            reason: '用户手工确认',
          } as const)
        : {}),
      revision: (old?.revision ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    }
    const result = await saveAnnotationChanges([{ next, expectedRevision: old?.revision ?? 0 }])
    if (!result.succeeded.length)
      throw new Error(
        result.conflicts.length
          ? '分类版本冲突，请核对最新记录后重试'
          : result.errors.join('；') || '保存失败',
      )
  }
  function validateExpenseCategory(id: string) {
    if (!ledger.value.categories.some((c) => c.categoryId === id && c.kind === 'expense' && !c.archived))
      throw new Error('请选择有效且未归档的支出类别')
  }
  async function saveAnnotationChanges(changes: { next: Annotation; expectedRevision: number }[]) {
    const currentSession = session,
      currentLedger = ledger.value,
      uid = cloudUid.value
    if (changes.some((c) => annotationTasks.has(c.next.txId))) throw new Error('目标交易正在处理中')
    for (const c of changes) {
      annotationTasks.add(c.next.txId)
      annotationAffected.add(c.next.txId)
    }
    try {
      let result = {
        succeeded: changes.map((c) => c.next.txId),
        conflicts: [] as string[],
        failed: [] as string[],
        errors: [] as string[],
      }
      if (mode.value === 'cloud') {
        const { updateCloudAnnotations } = await import('../repositories/cloud')
        result = await updateCloudAnnotations(uid, changes)
      }
      if (session !== currentSession || ledger.value !== currentLedger)
        throw new Error('账本已切换，操作结果请回原账本核对')
      const succeeded = new Set(result.succeeded)
      const updates = new Map(
        changes.filter((c) => succeeded.has(c.next.txId)).map((c) => [c.next.txId, c.next]),
      )
      const before = ledger.value.annotations
      const source = deferredAnnotations ?? before
      const merged = new Map(source.map((a) => [a.txId, a]))
      for (const [id, a] of annotationConfirmed)
        if ((merged.get(id)?.revision ?? 0) < a.revision) merged.set(id, a)
      for (const [id, next] of updates)
        if ((merged.get(id)?.revision ?? 0) <= next.revision) merged.set(id, next)
      for (const [id, next] of updates) annotationConfirmed.set(id, next)
      const visible = new Set(ledger.value.transactions.map((tx) => tx.txId))
      ledger.value.annotations = [...merged.values()].filter((a) => visible.has(a.txId))
      if (mode.value === 'local') {
        try {
          await persist()
        } catch (error) {
          ledger.value.annotations = before
          throw error
        }
      }
      return result
    } finally {
      for (const c of changes) annotationTasks.delete(c.next.txId)
      if (session === currentSession && !annotationTasks.size) {
        if (mode.value === 'cloud') {
          try {
            const ids = [...annotationAffected],
              { readServerAnnotations } = await import('../repositories/cloud'),
              actual = await readServerAnnotations(uid, ids)
            if (session === currentSession) {
              const map = new Map(ledger.value.annotations.map((a) => [a.txId, a])),
                server = new Map(actual.map((a) => [a.txId, a]))
              for (const id of ids)
                if (!annotationTasks.has(id)) {
                  if (server.has(id)) map.set(id, server.get(id)!)
                  else map.delete(id)
                  annotationAffected.delete(id)
                  annotationConfirmed.delete(id)
                }
              const visible = new Set(ledger.value.transactions.map((tx) => tx.txId))
              ledger.value.annotations = [...map.values()].filter((a) => visible.has(a.txId))
              cloudStatus.value = lastCloudState === 'synced' ? '已同步' : '等待同步快照'
            }
          } catch {
            cloudStatus.value = '分类保存结果待服务器复核'
            error.value = '服务器复核失败，请重连核对，未声称已同步'
          }
        } else {
          annotationAffected.clear()
          annotationConfirmed.clear()
        }
        if (!annotationTasks.size) deferredAnnotations = null
      }
    }
  }
  async function setCashflowTreatment(
    ids: string[],
    treatment: CashflowTreatment,
    reason: CashflowExclusionReason = 'other',
    note = '',
  ) {
    if (!['auto', 'exclude', 'include'].includes(treatment)) throw new Error('收支统计处理方式无效')
    if (!['own_transfer', 'asset_adjustment', 'other'].includes(reason)) throw new Error('请选择剔除原因')
    if (note.trim().length > 300) throw new Error('剔除说明不能超过300字')
    if (busy.value || importing.value || ownerIdentitySaving.value)
      throw new Error('账本正在切换或入库，请完成后操作')
    const selected = new Set(ids),
      existing = new Map(ledger.value.annotations.map((a) => [a.txId, a]))
    const changes: { next: Annotation; expectedRevision: number }[] = [],
      skipped: string[] = []
    for (const tx of ledger.value.transactions) {
      if (!selected.delete(tx.txId)) continue
      const old = existing.get(tx.txId),
        now = new Date().toISOString()
      const base: Annotation = old ?? {
        txId: tx.txId,
        nature: moneyDecimal(tx.amount).gt(0)
          ? 'income'
          : moneyDecimal(tx.amount).lt(0)
            ? 'expense'
            : 'adjustment',
        categoryId: null,
        userNote: '',
        tags: [],
        classificationStatus: 'pending',
        confidenceTier: '未确认',
        reason: '尚未分类',
        ruleId: null,
        ruleVersion: null,
        manualLocked: false,
        revision: 0,
        updatedAt: now,
      }
      const cashflowReason = treatment === 'exclude' ? reason : null,
        cashflowNote = treatment === 'exclude' ? note.trim() : ''
      if (
        (old?.cashflowTreatment ?? 'auto') === treatment &&
        (old?.cashflowReason ?? null) === cashflowReason &&
        (old?.cashflowNote ?? '') === cashflowNote
      ) {
        skipped.push(tx.txId)
        continue
      }
      changes.push({
        next: {
          ...base,
          cashflowTreatment: treatment,
          cashflowReason,
          cashflowNote,
          revision: (old?.revision ?? 0) + 1,
          updatedAt: now,
        },
        expectedRevision: old?.revision ?? 0,
      })
    }
    const result = changes.length
      ? await saveAnnotationChanges(changes)
      : { succeeded: [], conflicts: [], failed: [], errors: [] }
    if (
      mode.value === 'cloud' &&
      result.failed.length &&
      result.errors.some((message) => /permission|insufficient|权限/i.test(message))
    )
      result.errors.push(
        '云端安全规则尚未允许此统计标记；请发布本次firestore.rules后重试。失败记录的统计状态没有改变。',
      )
    return { ...result, skipped: [...skipped, ...selected] }
  }
  async function applyCategoryBatch(ids: string[], categoryId: string) {
    validateExpenseCategory(categoryId)
    const annotations = new Map(ledger.value.annotations.map((a) => [a.txId, a]))
    const effective = new Map(analysisRows.value.map((row) => [row.tx.txId, row.effectiveSigned]))
    const targets = new Set(ids),
      changes: { next: Annotation; expectedRevision: number }[] = [],
      skipped: string[] = []
    for (const tx of ledger.value.transactions) {
      if (!targets.delete(tx.txId)) continue
      const facts = deriveTransactionFacts(tx, ledger.value.settings.ownerName, annotations.get(tx.txId))
      if (!facts.included || facts.direction !== 'outflow' || !effective.get(tx.txId)?.lt(0)) {
        skipped.push(tx.txId)
        continue
      }
      const old = annotations.get(tx.txId)
      const base =
        old ??
        classifyMany(
          [tx],
          ledger.value.accounts,
          [],
          ledger.value.categories,
          ledger.value.settings.ownerName,
        )[0]!
      changes.push({
        next: {
          ...base,
          nature: 'expense',
          categoryId,
          manualLocked: true,
          classificationStatus: 'manual',
          confidenceTier: '人工',
          reason: '用户批量确认',
          revision: (old?.revision ?? 0) + 1,
          updatedAt: new Date().toISOString(),
        },
        expectedRevision: old?.revision ?? 0,
      })
    }
    return { ...(await saveAnnotationChanges(changes)), skipped: [...skipped, ...targets] }
  }
  async function bulkClassify(ids: string[], _nature: Nature, categoryId: string | null) {
    if (!categoryId) throw new Error('请选择支出类别')
    return applyCategoryBatch(ids, categoryId)
  }
  async function addRule(
    rule: Omit<Rule, 'ruleId' | 'version' | 'createdAt' | 'updatedAt'>,
    requestedId = crypto.randomUUID(),
  ) {
    if (!rule.categoryId) throw new Error('请选择支出类别')
    validateExpenseCategory(rule.categoryId)
    const next = prepareUserRule(rule, ledger.value.rules, requestedId)
    const previous = ledger.value.rules.find((item) => item.ruleId === next.ruleId)
    ledger.value.rules = [...ledger.value.rules.filter((item) => item.ruleId !== next.ruleId), next]
    try {
      await persist()
    } catch (error) {
      ledger.value.rules = ledger.value.rules.filter((item) => item.ruleId !== next.ruleId)
      if (previous) ledger.value.rules.push(previous)
      throw error
    }
  }
  async function applyRules() {
    return saveAnnotationChanges(planRuleChanges(ledger.value))
  }

  async function confirmMerchantGroup(
    merchantKey: string,
    categoryId: string,
    remember: boolean,
    ids: string[],
  ) {
    validateExpenseCategory(categoryId)
    const selectedIds = new Set(ids)
    const annotations = new Map(ledger.value.annotations.map((a) => [a.txId, a]))
    const effective = new Map(analysisRows.value.map((row) => [row.tx.txId, row.effectiveSigned]))
    const rows = ledger.value.transactions.filter(
      (tx) =>
        selectedIds.has(tx.txId) &&
        (effective.get(tx.txId)?.lt(0) ?? false) &&
        needsExpenseCategory(
          tx,
          annotations.get(tx.txId),
          ledger.value.categories,
          ledger.value.settings.ownerName,
        ) &&
        (annotations.get(tx.txId)?.merchantKey ?? merchantKeyFor(tx, ledger.value.accounts)) === merchantKey,
    )
    if (!merchantKey || !rows.length) throw new Error('没有可批量确认的同商户交易')
    const result = await applyCategoryBatch(
      rows.map((tx) => tx.txId),
      categoryId,
    )
    let ruleSaved = false,
      ruleError = ''
    if (remember && result.succeeded.length && !result.failed.length && !result.conflicts.length) {
      try {
        await addRule({
          enabled: true,
          priority: 80,
          field: 'merchantKey',
          operator: 'exact',
          value: merchantKey,
          nature: 'expense',
          categoryId,
        })
        ruleSaved = true
      } catch (error) {
        ruleError = error instanceof Error ? error.message : '规则保存失败'
      }
    }
    return { ...result, ruleSaved, ruleError }
  }

  async function changeRefunds(changes: RefundChange[]) {
    if (refundBusy.value || importing.value || metadataTasks || annotationTasks.size)
      throw new Error('有写入进行中，请完成后处理退款')
    const currentSession = session,
      uid = cloudUid.value
    refundBusy.value = true
    try {
      if (mode.value === 'cloud') {
        const { saveRefundChanges } = await import('../repositories/refunds')
        const result = await saveRefundChanges(uid, changes, ledger.value.settings.ownerName)
        if (session !== currentSession || cloudUid.value !== uid)
          throw new Error('账本已切换，请回原账本核对退款结果')
        ledger.value.refundAllocations = result.allocations
        ledger.value.links = result.links
        return { applied: result.applied, failed: result.failed, errors: result.errors }
      }
      const next = JSON.parse(JSON.stringify(ledger.value)) as Ledger,
        allocations = new Map((next.refundAllocations ?? []).map((a) => [a.refundTxId, a]))
      const before = buildRefundIndex(next),
        txs = new Map(next.transactions.map((tx) => [tx.txId, tx]))
      for (const change of changes) {
        const old = allocations.get(change.refundTxId),
          refund = txs.get(change.refundTxId),
          prior = old ?? before.byRefund.get(change.refundTxId)
        if (change.status === 'confirmed') {
          const purchase = txs.get(change.purchaseTxId ?? '')
          if (!purchase || !refund) throw new Error('退款端点已不存在')
          if (
            (old?.status === 'confirmed' && old.purchaseTxId !== purchase.txId) ||
            (before.byRefund.has(refund.txId) &&
              before.byRefund.get(refund.txId)!.purchaseTxId !== purchase.txId)
          )
            throw new Error('退款已被占用，请先撤销')
          allocations.set(refund.txId, {
            ...makeRefundAllocation(purchase, refund, change.evidence, (old?.revision ?? 0) + 1),
            mode: change.mode ?? 'manual',
          })
        } else {
          if (change.status === 'rejected' && before.byRefund.has(change.refundTxId))
            throw new Error('请先撤销已确认退款')
          allocations.set(change.refundTxId, {
            refundTxId: change.refundTxId,
            purchaseTxId: prior?.purchaseTxId ?? change.purchaseTxId ?? '',
            allocatedMinor: prior?.allocatedMinor ?? '0',
            currency: prior?.currency ?? refund?.currency ?? '',
            evidence: change.evidence,
            algorithmVersion: REFUND_ALGORITHM_VERSION,
            status: change.status,
            revision: (old?.revision ?? 0) + 1,
            mode: 'manual',
            confirmedAt: new Date().toISOString(),
          })
        }
      }
      next.refundAllocations = [...allocations.values()]
      const after = buildRefundIndex(next)
      for (const change of changes)
        if (change.status === 'confirmed' && !after.byRefund.has(change.refundTxId))
          throw new Error(
            after.invalid.find((issue) => issue.refundTxId === change.refundTxId)?.message ??
              '退款额度或关联无效',
          )
      if (mode.value === 'demo') ledger.value = next
      else await setLedger(next)
      return {
        applied: changes.map((change) => change.refundTxId),
        failed: [] as string[],
        errors: [] as string[],
      }
    } finally {
      if (session === currentSession) {
        if (deferredRefunds) {
          const merged = new Map((ledger.value.refundAllocations ?? []).map((a) => [a.refundTxId, a]))
          for (const a of deferredRefunds) {
            const old = merged.get(a.refundTxId)
            if (!old || a.revision > old.revision) merged.set(a.refundTxId, a)
          }
          ledger.value.refundAllocations = [...merged.values()]
        }
        if (deferredRefundLinks) {
          const merged = new Map(ledger.value.links.map((a) => [a.linkId, a]))
          for (const a of deferredRefundLinks) {
            const old = merged.get(a.linkId)
            if (!old || a.revision > old.revision) merged.set(a.linkId, a)
          }
          ledger.value.links = [...merged.values()]
        }
      }
      deferredRefunds = null
      deferredRefundLinks = null
      refundBusy.value = false
    }
  }
  async function addLink(type: Link['type'], ids: string[]) {
    if (type === 'refund') {
      if (ids.length !== 2) throw new Error('请选择原支付和一笔退款')
      return changeRefunds([
        {
          purchaseTxId: ids[0],
          refundTxId: ids[1]!,
          status: 'confirmed',
          evidence: '用户核对原支付与退款后人工确认',
        },
      ])
    }
    if (new Set(ids).size !== ids.length) throw new Error('不能关联同一笔交易')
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
    const linkId = crypto.randomUUID()
    ledger.value.links.push({
      linkId,
      type,
      txIds: ids,
      status: 'confirmed',
      revision: 1,
      createdAt: new Date().toISOString(),
      previous,
    })
    // Auxiliary links do not change direction or expense classification.
    try {
      await persist()
    } catch (error) {
      ledger.value.links = ledger.value.links.filter((link) => link.linkId !== linkId)
      throw error
    }
  }
  async function removeLink(id: string) {
    const link = ledger.value.links.find((x) => x.linkId === id)
    if (!link) return
    if (link.type === 'refund') {
      const refunds = buildRefundIndex(ledger.value).valid.filter((a) => link.txIds.includes(a.refundTxId))
      if (refunds.length)
        return changeRefunds(
          refunds.map((a) => ({
            refundTxId: a.refundTxId,
            purchaseTxId: a.purchaseTxId,
            status: 'revoked',
            evidence: '用户撤销旧退款关联',
          })),
        )
    }
    const oldStatus = link.status,
      oldRevision = link.revision
    link.status = 'removed'
    link.revision++
    // Removing an auxiliary link leaves existing manual annotations intact.
    try {
      await persist()
    } catch (error) {
      link.status = oldStatus
      link.revision = oldRevision
      throw error
    }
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
    const originalTx = JSON.parse(JSON.stringify(tx)) as Transaction
    const originalCorrections = [...ledger.value.corrections]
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
    try {
      await persist()
    } catch (error) {
      Object.assign(tx, originalTx)
      ledger.value.corrections = originalCorrections
      throw error
    }
  }
  function validateCategoryName(
    name: string,
    kind: 'expense' | 'income',
    parentId: string | null,
    except = '',
  ) {
    const trimmed = name.trim()
    if (!trimmed || trimmed.length > 80) throw new Error('类别名称需要1至80字')
    if (
      ledger.value.categories.some(
        (c) =>
          c.categoryId !== except && c.kind === kind && c.parentId === parentId && c.name.trim() === trimmed,
      )
    )
      throw new Error('同级已有同名类别')
    return trimmed
  }
  async function renameCategory(id: string, name: string) {
    const category = ledger.value.categories.find((c) => c.categoryId === id)
    if (!category) throw new Error('类别不存在')
    const nextName = validateCategoryName(name, category.kind, category.parentId, id),
      before = category.name
    category.name = nextName
    try {
      await persist()
    } catch (error) {
      category.name = before
      throw error
    }
  }
  async function addCategory(
    name: string,
    kind: 'expense' | 'income',
    parentId: string | null,
    color: string,
  ) {
    const normalized = validateCategoryName(name, kind, parentId)
    if (!/^#[0-9a-f]{6}$/i.test(color)) throw new Error('类别颜色格式无效')
    if (
      parentId &&
      !ledger.value.categories.some((c) => c.categoryId === parentId && c.kind === kind && !c.archived)
    )
      throw new Error('父类别不存在或已归档')
    const categoryId = `custom-${crypto.randomUUID()}`
    ledger.value.categories.push({
      categoryId,
      parentId,
      name: normalized,
      color,
      kind,
      order: ledger.value.categories.length,
      archived: false,
    })
    try {
      await persist()
    } catch (error) {
      ledger.value.categories = ledger.value.categories.filter((c) => c.categoryId !== categoryId)
      throw error
    }
    return categoryId
  }
  async function archiveCategory(id: string, archived = true) {
    const category = ledger.value.categories.find((c) => c.categoryId === id)
    if (!category) throw new Error('类别不存在')
    const before = category.archived
    category.archived = archived
    try {
      await persist()
    } catch (error) {
      category.archived = before
      throw error
    }
  }
  async function updateSettings(patch: Partial<Ledger['settings']>) {
    if (Object.hasOwn(patch, 'ownerName')) {
      await setOwnerIdentity(patch.ownerName ?? '')
      return
    }
    const before = { ...ledger.value.settings },
      oldCurrency = filter.value.currency
    Object.assign(ledger.value.settings, patch)
    if (patch.currency) filter.value.currency = patch.currency
    try {
      await persist()
    } catch (error) {
      Object.assign(ledger.value.settings, before)
      filter.value.currency = oldCurrency
      throw error
    }
  }
  async function updateAccount(
    id: string,
    patch: { displayName?: string; ownerType?: 'self' | 'other'; active?: boolean },
  ) {
    const account = ledger.value.accounts.find((a) => a.accountId === id)
    if (!account) throw new Error('账户不存在')
    if (patch.displayName !== undefined) {
      patch.displayName = patch.displayName.trim()
      if (!patch.displayName || patch.displayName.length > 100) throw new Error('账户名称需要1至100字')
    }
    const before = { ...account }
    Object.assign(account, patch)
    try {
      await persist()
    } catch (error) {
      Object.assign(account, before)
      throw error
    }
  }
  async function updateRule(id: string, patch: Partial<Pick<Rule, 'enabled' | 'categoryId' | 'priority'>>) {
    const rule = ledger.value.rules.find((rule) => rule.ruleId === id)
    if (!rule) throw new Error('规则不存在')
    if (patch.categoryId) validateExpenseCategory(patch.categoryId)
    if (
      patch.priority !== undefined &&
      (!Number.isInteger(patch.priority) || patch.priority < 0 || patch.priority > 100)
    )
      throw new Error('优先级需要0至100的整数')
    const before = { ...rule }
    Object.assign(rule, patch, { version: rule.version + 1, updatedAt: new Date().toISOString() })
    try {
      await persist()
    } catch (error) {
      Object.assign(rule, before)
      throw error
    }
  }
  async function disableCoverage(id: string) {
    const coverage = ledger.value.coverage.find((c) => c.coverageId === id)
    if (!coverage) throw new Error('覆盖区间不存在')
    const before = coverage.confirmed
    coverage.confirmed = false
    try {
      await persist()
    } catch (error) {
      coverage.confirmed = before
      throw error
    }
  }
  async function updateCategoryStyle(id: string, patch: { color?: string; order?: number }) {
    const category = ledger.value.categories.find((c) => c.categoryId === id)
    if (!category) throw new Error('类别不存在')
    if (patch.color && !/^#[0-9a-f]{6}$/i.test(patch.color)) throw new Error('颜色格式不正确')
    if (patch.order !== undefined && (!Number.isInteger(patch.order) || patch.order < 0))
      throw new Error('排序需要非负整数')
    const before = { ...category }
    Object.assign(category, patch)
    try {
      await persist()
    } catch (error) {
      Object.assign(category, before)
      throw error
    }
  }
  async function mergeCategory(sourceId: string, targetId: string) {
    if (sourceId === targetId) throw new Error('不能合并到自身')
    const source = ledger.value.categories.find((c) => c.categoryId === sourceId)
    const target = ledger.value.categories.find((c) => c.categoryId === targetId)
    if (
      !source ||
      !target ||
      target.archived ||
      source.kind !== target.kind ||
      source.parentId !== target.parentId
    )
      throw new Error('请选择同级同类且未归档的目标类别')
    if (ledger.value.categories.some((c) => c.parentId === sourceId))
      throw new Error('请先处理该类别的子类别，再合并，避免层级引用冲突')
    const changes = ledger.value.annotations
      .filter((a) => a.categoryId === sourceId || a.suggestedCategoryId === sourceId)
      .map((a) => ({
        expectedRevision: a.revision,
        next: {
          ...a,
          categoryId: a.categoryId === sourceId ? targetId : a.categoryId,
          suggestedCategoryId: a.suggestedCategoryId === sourceId ? targetId : a.suggestedCategoryId,
          revision: a.revision + 1,
          updatedAt: new Date().toISOString(),
        },
      }))
    const result = await saveAnnotationChanges(changes)
    if (result.failed.length || result.conflicts.length)
      throw new Error(
        `合并部分完成：成功${result.succeeded.length}，冲突${result.conflicts.length}，失败${result.failed.length}；原类别未归档，可核对后重试`,
      )
    const before = ledger.value.rules,
      archived = source.archived
    ledger.value.rules = before.map((rule) =>
      rule.categoryId === sourceId
        ? { ...rule, categoryId: targetId, version: rule.version + 1, updatedAt: new Date().toISOString() }
        : rule,
    )
    source.archived = true
    try {
      await persist()
    } catch (error) {
      ledger.value.rules = before
      source.archived = archived
      throw new Error(
        `交易已迁移，规则/归档保存失败，请重试：${error instanceof Error ? error.message : '保存失败'}`,
      )
    }
  }
  async function setLedger(next: Ledger, restoreIdentity = false) {
    if (ownerIdentitySaving.value) throw new Error('本人身份正在保存，请完成后恢复账本')
    if (mode.value !== 'local') throw new Error('恢复账本只支持本地模式')
    const previous = ledger.value
    next = { ...next, settings: { ...next.settings } }
    if (!restoreIdentity) next.settings.ownerName = previous.settings.ownerName
    ledger.value = next
    try {
      await persist()
      if (restoreIdentity) {
        writeOwnerIdentity(ownerScope(), {
          name: next.settings.ownerName ?? '',
          pendingSync: false,
          baseName: next.settings.ownerName ?? '',
        })
        ownerIdentityStatus.value = next.settings.ownerName ? 'saved' : 'unconfigured'
      }
    } catch (error) {
      ledger.value = previous
      throw error
    }
  }
  async function removeBatch(id: string, onProgress?: (done: number, total: number) => void) {
    if (mode.value === 'demo') throw new Error('演示账本不能撤销批次')
    if (mode.value === 'cloud') {
      if (
        busy.value ||
        importing.value ||
        ownerIdentitySaving.value ||
        annotationTasks.size ||
        refundBusy.value ||
        metadataTasks
      )
        throw new Error('有进行中的写入，请完成后撤销批次')
      const uid = cloudUid.value
      const startedSession = session
      importing.value = true
      let result: { removed: number; retained: number } | undefined
      let failure: unknown
      try {
        const { removeCloudBatch, loadCloud } = await import('../repositories/cloud')
        if (session !== startedSession || mode.value !== 'cloud' || cloudUid.value !== uid)
          throw new Error('账本已切换，请重试')
        try {
          result = await removeCloudBatch(uid, id, onProgress)
        } catch (err) {
          failure = err
        }
        try {
          if (session === startedSession && mode.value === 'cloud' && cloudUid.value === uid) {
            const refreshed = await loadCloud(uid)
            if (session === startedSession && mode.value === 'cloud' && cloudUid.value === uid)
              await enterCloud(uid, refreshed, true)
          }
        } catch (err) {
          cloudStatus.value = '撤销后刷新失败，请重连核对实际结果'
          if (!failure)
            failure = new Error(
              `批次撤销可能已完成，但刷新失败，请重连核对：${err instanceof Error ? err.message : '网络异常'}`,
            )
        }
      } finally {
        importing.value = false
      }
      if (failure) throw failure
      return result!
    }
    const next = JSON.parse(JSON.stringify(ledger.value)) as Ledger
    const affected = next.transactions.filter((t) => t.batchIds.includes(id))
    const ids = new Set(affected.filter((t) => t.batchIds.length === 1).map((t) => t.txId))
    next.transactions = next.transactions
      .filter((t) => !ids.has(t.txId))
      .map((t) => ({ ...t, batchIds: t.batchIds.filter((b) => b !== id) }))
    next.annotations = next.annotations.filter((a) => !ids.has(a.txId))
    next.links = next.links.filter((l) => !l.txIds.some((x) => ids.has(x)))
    next.refundAllocations = (next.refundAllocations ?? []).filter(
      (a) => !ids.has(a.refundTxId) && !ids.has(a.purchaseTxId),
    )
    next.corrections = next.corrections.filter((c) => !ids.has(c.txId))
    next.batches = next.batches.filter((b) => b.batchId !== id)
    await setLedger(next)
    return { removed: ids.size, retained: affected.length - ids.size }
  }
  function transactionById(id: string): Transaction | undefined {
    return ledger.value.transactions.find((t) => t.txId === id)
  }
  return {
    mode,
    cloudUid,
    cloudStatus,
    cloudLastSync,
    sessionVersion,
    ledger,
    busy,
    importing,
    error,
    filter,
    analytics,
    analysisRows,
    refundState,
    refundBusy,
    refundMatching,
    refundMatchError,
    retryRefundMatching,
    changeRefunds,
    ownerIdentityStatus,
    ownerIdentityError,
    ownerIdentitySaving,
    setOwnerIdentity,
    switchMode,
    enterCloud,
    restoreCloudSession,
    reconnectCloud,
    persist,
    commitImport,
    lastImportResult,
    updateAnnotation,
    bulkClassify,
    applyCategoryBatch,
    setCashflowTreatment,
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
    updateSettings,
    updateRule,
    disableCoverage,
    setLedger,
    removeBatch,
    transactionById,
  }
})
