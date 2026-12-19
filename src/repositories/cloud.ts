import {
  bankReferenceIdentity,
  extractAccountTail,
  sameReferenceFacts,
  importPlanHash,
  sourceTransactionId,
  type ImportResult,
} from '../domain/import'
import { completeBatchIds } from '../domain/importVisibility'
import { cloudTransactionError } from '../domain/cloudContract'
import { metadataCache } from './metadataState'
import { initializeApp, getApps, type FirebaseApp } from 'firebase/app'
import {
  getAuth,
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  signOut,
  connectAuthEmulator,
  type Auth,
  type User,
} from 'firebase/auth'
import {
  initializeFirestore,
  getFirestore,
  memoryLocalCache,
  persistentLocalCache,
  persistentMultipleTabManager,
  connectFirestoreEmulator,
  collection,
  doc,
  getDocs,
  getDocsFromServer,
  documentId,
  getDoc,
  query,
  where,
  onSnapshot,
  runTransaction,
  setDoc,
  writeBatch,
  type Firestore,
  type Unsubscribe,
} from 'firebase/firestore'
import { emptyLedger } from '../fixtures/demo'
import { importBatchId, sha256, transactionFingerprint, type ImportPreview } from '../domain/import'
import { classifyMany, ensureSevenCategories } from '../domain/categories'
import type { Annotation, Ledger, Transaction } from '../domain/types'
import { SCHEMA_VERSION } from '../domain/types'

const configured = Boolean(
  import.meta.env.VITE_FIREBASE_API_KEY &&
  import.meta.env.VITE_FIREBASE_PROJECT_ID &&
  import.meta.env.VITE_FIREBASE_APP_ID,
)
let app: FirebaseApp | null = null,
  auth: Auth | null = null,
  db: Firestore | null = null
const cachePreferenceKey = 'pfa-cloud-trusted-cache'
export function cloudCacheTrusted(): boolean {
  return localStorage.getItem(cachePreferenceKey) === 'true'
}
export function setCloudCacheTrusted(trusted: boolean): void {
  localStorage.setItem(cachePreferenceKey, String(trusted))
}

function stable(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, x]) => [k, sort(x)]),
          )
        : v
  return JSON.stringify(sort(value))
}
export const firebaseConfigured = configured
function initAuth() {
  if (!configured) throw new Error('缺少 Firebase 环境配置')
  if (!app) {
    app =
      getApps()[0] ??
      initializeApp({
        apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
        authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
        projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
        appId: import.meta.env.VITE_FIREBASE_APP_ID,
      })
    auth = getAuth(app)
    if (import.meta.env.DEV && import.meta.env.VITE_FIREBASE_USE_EMULATORS === 'true')
      connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true })
  }
  return { app, auth: auth! }
}
export function initFirebase(trusted = cloudCacheTrusted()) {
  const { app, auth } = initAuth()
  if (!db) {
    db = initializeFirestore(app, {
      localCache: trusted
        ? persistentLocalCache({ tabManager: persistentMultipleTabManager() })
        : memoryLocalCache(),
    })
    if (import.meta.env.DEV && import.meta.env.VITE_FIREBASE_USE_EMULATORS === 'true')
      connectFirestoreEmulator(db, '127.0.0.1', 8080)
  }
  return { app, auth: auth!, db: db ?? getFirestore(app) }
}
export async function loginEmail(email: string, password: string): Promise<User> {
  const { auth } = initAuth()
  return (await signInWithEmailAndPassword(auth, email, password)).user
}
export async function resetCloudPassword(email: string): Promise<void> {
  if (!email.trim()) throw new Error('请先填写邮箱地址')
  const { auth } = initAuth()
  await sendPasswordResetEmail(auth, email.trim())
}
export async function currentCloudUser(): Promise<User | null> {
  const { auth } = initAuth()
  await auth.authStateReady()
  return auth.currentUser
}
export async function logoutCloud() {
  if (auth) await signOut(auth)
}
const names = [
  'accounts',
  'transactions',
  'annotations',
  'categories',
  'rules',
  'links',
  'importBatches',
  'coverage',
  'settings',
  'refundAllocations',
] as const
function cloudAccountKey(key: string): string {
  return key.startsWith('sha256:') ? key : extractAccountTail(key) || key.slice(-4)
}
function sanitizeCloudAccountKeys(keys: string[]): string[] {
  return [...new Set(keys.map(cloudAccountKey).filter(Boolean))]
}
function cleanTx(tx: Transaction): Transaction {
  return {
    ...tx,
    counterpartyIdentifier: '',
    legacyCounterparty: '',
    extraFields: '',
    rawColumns: '',
    provenance: '',
    sourceDateTimeText: '',
    sourceReviewNote: '',
    sourceRemark: (tx.sourceRemark ?? '').replace(/\d{8,}/g, '[已脱敏]').slice(0, 300),
    batchIds: [...tx.batchIds],
  }
}
function root(uid: string, name: string) {
  return collection(initFirebase().db, 'users', uid, name)
}
export async function ensureCloudCategories(uid: string) {
  const { db } = initFirebase()
  const defaults = emptyLedger().categories
  await runTransaction(db, async (transaction) => {
    const refs = defaults.map((category) => doc(db, 'users', uid, 'categories', category.categoryId))
    const snapshots = await Promise.all(refs.map((ref) => transaction.get(ref)))
    defaults.forEach((category, index) => {
      if (!snapshots[index]!.exists()) transaction.set(refs[index]!, category)
    })
  })
}
export async function loadCloud(uid: string, trusted = cloudCacheTrusted()): Promise<Ledger> {
  initFirebase(trusted)
  if (navigator.onLine) await ensureCloudCategories(uid)
  const result = emptyLedger()
  const docs = await Promise.all(names.map((name) => getDocs(root(uid, name))))
  const values = docs.map((s) => s.docs.map((d) => d.data()))
  metadataCache.clear()
  docs.forEach((snapshot, index) => {
    if (!['accounts', 'categories', 'rules', 'links', 'coverage', 'settings'].includes(names[index])) return
    for (const item of snapshot.docs)
      metadataCache.set(`${uid}/${names[index]}/${item.id}`, stable(item.data()))
  })
  result.accounts = values[0] as Ledger['accounts']
  result.transactions = (values[1] as Ledger['transactions']).map((tx) => ({
    ...tx,
    counterpartyIdentifier: '',
    legacyCounterparty: '',
    extraFields: '',
    rawColumns: '',
    provenance: '',
    sourceRemark: tx.sourceRemark ?? '',
    sourceDateTimeText: '',
    sourceReviewNote: '',
  }))
  result.annotations = values[2] as Ledger['annotations']
  result.categories = ensureSevenCategories(
    values[3].length ? (values[3] as Ledger['categories']) : result.categories,
  )
  result.rules = values[4].length ? (values[4] as Ledger['rules']) : result.rules
  result.links = values[5] as Ledger['links']
  result.batches = values[6] as Ledger['batches']
  result.coverage = values[7] as Ledger['coverage']
  result.settings = (values[8][0] as Ledger['settings']) ?? result.settings
  result.refundAllocations = values[9] as NonNullable<Ledger['refundAllocations']>
  const completed = completeBatchIds(result.transactions, result.batches)
  result.transactions = result.transactions.filter((t) => t.batchIds.some((id) => completed.has(id)))
  const visibleIds = new Set(result.transactions.map((tx) => tx.txId))
  result.annotations = result.annotations.filter((a) => visibleIds.has(a.txId))
  result.links = result.links.filter(
    (link) => link.type === 'refund' || link.txIds.every((id) => visibleIds.has(id)),
  )
  cloudLedgerTrusted.set(result, !docs[8]!.metadata.fromCache)
  result.schemaVersion = SCHEMA_VERSION
  return result
}
export const cloudLedgerTrusted = new WeakMap<Ledger, boolean>()
export function watchCloud(
  uid: string,
  update: (
    patch: Partial<Ledger>,
    status: 'cache' | 'pending' | 'synced',
    source?: { name: string; trusted: boolean },
  ) => void,
  onError: (message: string) => void,
): Unsubscribe {
  const states: ('cache' | 'pending' | 'synced')[] = names.map(() => 'cache')
  const initialized = names.map(() => false)
  const documents = names.map(() => new Map<string, Record<string, unknown>>())
  const subscriptions = names.map((name, index) =>
    onSnapshot(
      root(uid, name),
      { includeMetadataChanges: true },
      (snapshot) => {
        const currentStatus = snapshot.metadata.hasPendingWrites
          ? 'pending'
          : snapshot.metadata.fromCache
            ? 'cache'
            : 'synced'
        states[index] = currentStatus
        if (initialized[index] && !snapshot.docChanges().length) {
          update(
            name === 'settings'
              ? { settings: (snapshot.docs[0]?.data() ?? emptyLedger().settings) as Ledger['settings'] }
              : {},
            states.includes('pending') ? 'pending' : states.includes('cache') ? 'cache' : 'synced',
            { name, trusted: currentStatus === 'synced' },
          )
          return
        }
        initialized[index] = true
        const currentDocuments = documents[index]!
        for (const change of snapshot.docChanges()) {
          if (change.type === 'removed') currentDocuments.delete(change.doc.id)
          else {
            const data = change.doc.data()
            currentDocuments.set(
              change.doc.id,
              name === 'transactions'
                ? {
                    ...data,
                    counterpartyIdentifier: '',
                    legacyCounterparty: '',
                    extraFields: '',
                    rawColumns: '',
                    provenance: '',
                    sourceRemark: data.sourceRemark ?? '',
                    sourceDateTimeText: '',
                    sourceReviewNote: '',
                  }
                : data,
            )
          }
        }
        const list = [...currentDocuments.values()]
        const key: keyof Ledger =
          name === 'importBatches' ? 'batches' : name === 'settings' ? 'settings' : (name as keyof Ledger)
        const value = name === 'settings' ? list[0] : list
        if (['accounts', 'categories', 'rules', 'links', 'coverage', 'settings'].includes(name)) {
          for (const key of metadataCache.keys())
            if (key.startsWith(`${uid}/${name}/`)) metadataCache.delete(key)
          for (const item of snapshot.docs)
            metadataCache.set(`${uid}/${name}/${item.id}`, stable(item.data()))
        }
        states[index] = snapshot.metadata.hasPendingWrites
          ? 'pending'
          : snapshot.metadata.fromCache
            ? 'cache'
            : 'synced'
        update(
          {
            [key]:
              name === 'settings'
                ? (value ?? emptyLedger().settings)
                : name === 'categories'
                  ? ensureSevenCategories(list as Ledger['categories'])
                  : name === 'rules' && !list.length
                    ? emptyLedger().rules
                    : value,
          } as Partial<Ledger>,
          states.includes('pending') ? 'pending' : states.includes('cache') ? 'cache' : 'synced',
          { name, trusted: currentStatus === 'synced' },
        )
      },
      (err) => onError(err.message),
    ),
  )
  return () => subscriptions.forEach((x) => x())
}
export async function commitCloudImport(
  uid: string,
  preview: ImportPreview,
  context: Ledger,
  onProgress?: (completed: number, total: number) => void,
  onResult?: (result: ImportResult) => void,
): Promise<number> {
  if (!navigator.onLine) throw new Error('正式云导入需要在线连接')
  const { db } = initFirebase()
  const rows = preview.rows.filter((r) => r.tx && (r.decision === 'keep' || r.status === 'duplicate'))
  if (!rows.length) throw new Error('没有可导入的交易')
  for (const row of rows) {
    const error = cloudTransactionError(row.tx!)
    if (error) throw new Error(`第${row.sourceRow}行：${error}`)
  }
  const planHash = await importPlanHash(preview)
  let batchId = await importBatchId(preview)
  const baseBatchId = batchId
  let currentBatch = await getDoc(doc(db, 'users', uid, 'importBatches', batchId)),
    attempt = 0
  while (currentBatch.data()?.status === 'failed') {
    batchId = `${baseBatchId}-r${++attempt}`
    currentBatch = await getDoc(doc(db, 'users', uid, 'importBatches', batchId))
  }
  if (!currentBatch.exists()) {
    const legacy = await getDoc(doc(db, 'users', uid, 'importBatches', `file-${preview.fileHash}`))
    if (legacy.exists() && ['partial', 'revoking'].includes(legacy.data().status)) batchId = legacy.id
  }
  const batchRef = doc(db, 'users', uid, 'importBatches', batchId)
  const resumed = await runTransaction(db, async (transaction) => {
    const prior = await transaction.get(batchRef)
    if (prior.data()?.planHash && prior.data()?.planHash !== planHash)
      throw new Error('此中断批次的工作表、映射或选择已改变，请恢复原处理计划后重试')
    if (prior.data()?.status === 'revoking' || prior.data()?.status === 'failed')
      throw new Error('此导入计划正在撤销或已撤销，请改变明确选择生成新计划')
    if (!prior.exists())
      transaction.set(batchRef, {
        batchId,
        fileHash: preview.fileHash,
        planHash,
        status: 'partial',
        count: 0,
        duplicateCount: preview.rows.filter((r) => r.status === 'duplicate').length,
        suspectedCount: preview.rows.filter((r) => r.status === 'suspected').length,
        skippedCount: preview.rows.filter((r) => r.decision === 'skip').length,
        createdAt: new Date().toISOString(),
        schemaVersion: SCHEMA_VERSION,
      })
    return prior.exists()
  })
  const resumedIds = new Map<number, string>()
  if (resumed) {
    const partial = await getDocs(
      query(root(uid, 'transactions'), where('batchIds', 'array-contains', batchId)),
    )
    const rowsBySource = new Map(preview.rows.map((row) => [row.sourceRow, row]))
    const rowsById = new Map(
      await Promise.all(
        preview.rows
          .filter((row) => row.tx)
          .map(async (row) => [await sourceTransactionId(preview, row), row] as const),
      ),
    )
    const previewByFingerprint = new Map(
        preview.rows.filter((row) => row.tx).map((row) => [row.tx!.fingerprint, row]),
      ),
      previewByMatchedId = new Map(
        preview.rows.filter((row) => row.matchedTxId).map((row) => [row.matchedTxId!, row]),
      )
    const accountIds = new Map<string, string>()
    for (const snapshot of partial.docs) {
      const previous = snapshot.data() as Transaction
      const current =
        previous.batchIds[0] !== batchId
          ? (previewByMatchedId.get(previous.txId) ?? previewByFingerprint.get(previous.fingerprint))
          : (rowsById.get(previous.txId) ?? rowsBySource.get(previous.sourceRow))
      if (!current?.tx || (current.decision !== 'keep' && current.status !== 'duplicate'))
        throw new Error('中断批次中已写入的源行不在本次选择中，请恢复原选择')
      if (
        context.accounts.some((a) => a.accountId === current.tx!.accountId) &&
        current.tx.accountId !== previous.accountId
      )
        throw new Error('重试账户映射与已提交记录不同，请恢复原映射')
      if (previous.batchIds[0] === batchId) resumedIds.set(current.sourceRow, previous.txId)
      const oldId = accountIds.get(current.tx.accountId)
      if (oldId && oldId !== previous.accountId)
        throw new Error('中断批次的账户映射存在冲突，请先检查云端数据')
      accountIds.set(current.tx.accountId, previous.accountId)
    }
    for (const row of rows) {
      if (!row.tx) continue
      const accountId = accountIds.get(row.tx.accountId)
      if (accountId) {
        row.tx.accountId = accountId
        row.tx.fingerprint = transactionFingerprint(row.tx)
      }
    }
    for (const account of preview.accounts) {
      const target = accountIds.get(account.accountId)
      if (target)
        for (const sourceKey of account.sourceAccountKeys)
          preview.bindings.push({ sourceBank: account.bankName, sourceKey, accountId: target })
    }
    preview.accounts = preview.accounts.filter((account) => !accountIds.has(account.accountId))
    for (const snapshot of partial.docs) {
      const previous = snapshot.data() as Transaction
      const matchedRow =
        previous.batchIds[0] !== batchId
          ? (previewByMatchedId.get(previous.txId) ?? previewByFingerprint.get(previous.fingerprint))
          : (rowsById.get(previous.txId) ?? rowsBySource.get(previous.sourceRow))
      const current = matchedRow?.tx
      if (
        !current ||
        (current.fingerprint !== previous.fingerprint &&
          !(
            matchedRow?.uniqueReference &&
            bankReferenceIdentity(current) === bankReferenceIdentity(previous) &&
            sameReferenceFacts(current, previous)
          ))
      )
        throw new Error('旧中断批次与当前文件/映射不一致，已停止恢复')
    }
    await setDoc(batchRef, { planHash }, { merge: true })
  }
  const accountsBatch = writeBatch(db)
  for (const account of preview.accounts)
    if (rows.some((row) => row.tx?.accountId === account.accountId))
      accountsBatch.set(doc(db, 'users', uid, 'accounts', account.accountId), {
        ...account,
        sourceAccountKeys: sanitizeCloudAccountKeys(account.sourceAccountKeys),
      })
  await accountsBatch.commit()
  const bindingsByAccount = new Map<string, string[]>()
  for (const binding of preview.bindings) {
    const keys = bindingsByAccount.get(binding.accountId) ?? []
    keys.push(cloudAccountKey(binding.sourceKey))
    bindingsByAccount.set(binding.accountId, keys)
  }
  for (const [accountId, keys] of bindingsByAccount)
    await runTransaction(db, async (transaction) => {
      const ref = doc(db, 'users', uid, 'accounts', accountId)
      const snapshot = await transaction.get(ref)
      if (!snapshot.exists()) throw new Error('绑定账户已不存在')
      const sourceAccountKeys = [...new Set([...(snapshot.data().sourceAccountKeys as string[]), ...keys])]
      if (sourceAccountKeys.length > 20) throw new Error('账户来源标识超过20个，请检查映射')
      transaction.update(ref, { sourceAccountKeys })
    })
  const predictions = classifyMany(
    rows.map((row) => row.tx!),
    [...context.accounts, ...preview.accounts],
    context.rules,
    context.categories,
    context.settings.ownerName,
  )
  let added = 0,
    duplicates = 0,
    sourceWarnings = 0,
    total = 0,
    lastCheckpoint = 0
  const occurrenceCounts = new Map<string, number>()
  const occurrences = rows.map((row) => {
    const count = (occurrenceCounts.get(row.tx!.fingerprint) ?? 0) + 1
    occurrenceCounts.set(row.tx!.fingerprint, count)
    return count
  })
  const contextById = new Map(context.transactions.map((tx) => [tx.txId, tx])),
    contextByFingerprint = new Map<string, Transaction[]>()
  for (const tx of context.transactions) {
    const list = contextByFingerprint.get(tx.fingerprint) ?? []
    list.push(tx)
    contextByFingerprint.set(tx.fingerprint, list)
  }
  for (const list of contextByFingerprint.values())
    list.sort((a, b) => a.sourceRow - b.sourceRow || a.txId.localeCompare(b.txId))
  const plans = await Promise.all(
    rows.map(async (row, index) => {
      const tx = row.tx!
      const strong = Boolean(tx.reference || (tx.transactionTime && tx.balance))
      const key = strong
        ? await sha256(
            new TextEncoder().encode(
              row.uniqueReference ? bankReferenceIdentity(tx) : `${tx.fingerprint}:${occurrences[index]}`,
            ).buffer,
          )
        : null
      const txId = resumedIds.get(row.sourceRow) ?? (await sourceTransactionId(preview, row))
      const known = row.matchedTxId
        ? contextById.get(row.matchedTxId)
        : row.status === 'duplicate'
          ? contextByFingerprint.get(tx.fingerprint)?.[occurrences[index]! - 1]
          : undefined
      return {
        tx,
        uniqueReference: row.uniqueReference ?? false,
        txId,
        knownRef: known ? doc(db, 'users', uid, 'transactions', known.txId) : null,
        identityRef: key ? doc(db, 'users', uid, 'fingerprints', key) : null,
        txRef: doc(db, 'users', uid, 'transactions', txId),
        annotation: { ...predictions[index], txId },
        safe: cleanTx({ ...tx, txId, batchIds: [batchId] }),
      }
    }),
  )
  // Bounded transactions: all identity, row and owning-batch reads precede writes.
  for (let start = 0; start < plans.length; start += 40) {
    const chunk = plans.slice(start, start + 40)
    let outcome: { created: number; existing: number; duplicate: number; owned: number; warnings: number }
    try {
      outcome = await runTransaction(db, async (transaction) => {
        const destination = await transaction.get(batchRef)
        if (!destination.exists() || ['revoking', 'failed'].includes(destination.data().status))
          throw new Error('目标计划已撤销或正在撤销')
        const states = await Promise.all(
          chunk.map(async (plan) => ({
            plan,
            prior: plan.identityRef ? await transaction.get(plan.identityRef) : null,
            existing: await transaction.get(plan.txRef),
            known: plan.knownRef ? await transaction.get(plan.knownRef) : null,
          })),
        )
        const owners = await Promise.all(
          states.map(async (state) => {
            if (state.existing.exists() || (!state.prior?.exists() && !state.known?.exists())) return null
            const ownerTx = state.known?.exists()
              ? state.known
              : await transaction.get(
                  doc(db, 'users', uid, 'transactions', String(state.prior!.data()!.txId)),
                )
            if (
              ownerTx.exists() &&
              state.plan.uniqueReference &&
              !sameReferenceFacts(state.plan.tx, ownerTx.data() as Transaction)
            )
              throw new Error('唯一银行参考号的日期或金额冲突，请取消唯一模式并人工核对')
            const ownerBatchIds = (ownerTx.data()?.batchIds as string[] | undefined) ?? []
            const batches = await Promise.all(
              ownerBatchIds.map((id) => transaction.get(doc(db, 'users', uid, 'importBatches', id))),
            )
            if (!ownerTx.exists() || !batches.some((batch) => batch.data()?.status === 'complete'))
              throw new Error('相同交易属于未完成或不完整的批次，请先恢复原批次')
            return ownerTx
          }),
        )
        let created = 0,
          existing = 0,
          duplicate = 0,
          owned = 0,
          warnings = 0
        const writtenIdentities = new Set<string>()
        for (const [index, { plan, prior, existing: stored }] of states.entries()) {
          if (stored.exists()) {
            if (stored.data().fingerprint !== plan.safe.fingerprint)
              throw new Error('中断批次来源行与当前解析结果不一致，已停止覆盖')
            existing++
            const ids = stored.data().batchIds as string[]
            if (ids[0] === batchId) owned++
            if (!ids.includes(batchId)) {
              if (ids.length < 10) transaction.update(plan.txRef, { batchIds: [...ids, batchId] })
              else warnings++
            }
            if (plan.identityRef && !prior?.exists())
              transaction.set(plan.identityRef, {
                txId: plan.txId,
                batchId,
                accountId: plan.tx.accountId,
                currency: plan.tx.currency,
                createdAt: plan.safe.createdAt,
              })
            continue
          }
          const owner = owners[index]
          if (owner) {
            const ids = owner.data().batchIds as string[]
            if (!ids.includes(batchId)) {
              if (ids.length >= 10) warnings++
              else transaction.update(owner.ref, { batchIds: [...ids, batchId] })
            }
            if (plan.identityRef && !prior?.exists())
              transaction.set(plan.identityRef, {
                txId: owner.id,
                batchId: ids[0],
                accountId: plan.tx.accountId,
                currency: plan.tx.currency,
                createdAt: plan.safe.createdAt,
              })
            duplicate++
            continue
          }
          if (plan.identityRef && writtenIdentities.has(plan.identityRef.path)) {
            duplicate++
            continue
          }
          if (plan.identityRef) writtenIdentities.add(plan.identityRef.path)
          transaction.set(plan.txRef, plan.safe)
          transaction.set(doc(db, 'users', uid, 'annotations', plan.txId), plan.annotation)
          if (plan.identityRef)
            transaction.set(plan.identityRef, {
              txId: plan.txId,
              batchId,
              accountId: plan.tx.accountId,
              currency: plan.tx.currency,
              createdAt: plan.safe.createdAt,
            })
          created++
        }
        return { created, existing, duplicate, owned, warnings }
      })
    } catch (error) {
      throw new Error(
        `导入未完成：此前已确认新增${added}笔、本批已有${total}笔；当前分块需重连核对后恢复。${error instanceof Error ? error.message : '网络错误'}`,
      )
    }
    added += outcome.created
    total += outcome.created + outcome.owned
    duplicates += outcome.duplicate + outcome.existing
    sourceWarnings += outcome.warnings
    onProgress?.(Math.min(start + 40, plans.length), plans.length)
    if (total - lastCheckpoint >= 100) {
      await setDoc(batchRef, { count: total }, { merge: true })
      lastCheckpoint = total
    }
  }
  await setDoc(
    batchRef,
    {
      status: 'complete',
      count: total,
      duplicateCount: duplicates,
      skippedCount: preview.rows.filter((row) => row.decision === 'skip' && row.status !== 'duplicate')
        .length,
    },
    { merge: true },
  )
  onResult?.({
    status: 'success',
    added,
    duplicate: duplicates,
    skipped: preview.rows.filter((row) => row.decision === 'skip' && row.status !== 'duplicate').length,
    error: preview.rows.filter((row) => row.status === 'error').length,
    message: sourceWarnings
      ? `${sourceWarnings}条重复交易的额外来源超过10项，未登记新来源，不能据本批撤销这些交易；新增不受影响`
      : '本次实际入库结果',
  })
  return added
}
export async function updateCloudAnnotation(uid: string, next: Annotation, expectedRevision: number) {
  const { db } = initFirebase()
  const ref = doc(db, 'users', uid, 'annotations', next.txId)
  await runTransaction(db, async (transaction) => {
    const old = await transaction.get(ref)
    if ((old.data()?.revision ?? 0) !== expectedRevision) throw new Error('分类版本冲突，请刷新云账本后重试')
    transaction.set(ref, next)
  })
}
export async function readServerAnnotations(uid: string, ids: string[]) {
  const found: Annotation[] = []
  for (let offset = 0; offset < ids.length; offset += 25) {
    const snapshot = await getDocsFromServer(
      query(root(uid, 'annotations'), where(documentId(), 'in', ids.slice(offset, offset + 25))),
    )
    found.push(...snapshot.docs.map((doc) => doc.data() as Annotation))
  }
  return found
}
export type AnnotationChange = { next: Annotation; expectedRevision: number }
export type AnnotationBatchResult = {
  succeeded: string[]
  conflicts: string[]
  failed: string[]
  errors: string[]
}
export async function updateCloudAnnotations(
  uid: string,
  changes: AnnotationChange[],
): Promise<AnnotationBatchResult> {
  const { db } = initFirebase()
  const result: AnnotationBatchResult = { succeeded: [], conflicts: [], failed: [], errors: [] }
  // Read every revision before any writes. Conflicting rows remain untouched.
  for (let offset = 0; offset < changes.length; offset += 50) {
    const chunk = changes.slice(offset, offset + 50)
    try {
      const outcome = await runTransaction(db, async (transaction) => {
        const refs = chunk.map((change) => doc(db, 'users', uid, 'annotations', change.next.txId))
        const snapshots = await Promise.all(refs.map((ref) => transaction.get(ref)))
        const changedCategories = [
          ...new Map(
            chunk
              .filter(
                (change, index) =>
                  change.next.categoryId && snapshots[index]!.data()?.categoryId !== change.next.categoryId,
              )
              .map((change) => [change.next.categoryId!, change.next.nature] as const),
          ).entries(),
        ]
        const categories = await Promise.all(
          changedCategories.map(([id]) => transaction.get(doc(db, 'users', uid, 'categories', id))),
        )
        if (
          categories.some((snapshot, index) => {
            const expectedKind = changedCategories[index]![1] === 'income' ? 'income' : 'expense'
            return !snapshot.exists() || snapshot.data()?.kind !== expectedKind || snapshot.data()?.archived
          })
        )
          throw new Error('目标类别已不存在或已归档，请重新选择')
        const succeeded: string[] = [],
          conflicts: string[] = []
        chunk.forEach((change, index) => {
          if ((snapshots[index]!.data()?.revision ?? 0) !== change.expectedRevision)
            conflicts.push(change.next.txId)
          else {
            transaction.set(refs[index]!, change.next)
            succeeded.push(change.next.txId)
          }
        })
        return { succeeded, conflicts }
      })
      result.succeeded.push(...outcome.succeeded)
      result.conflicts.push(...outcome.conflicts)
    } catch (error) {
      // A transport failure may have committed. Re-read before reporting success or retrying.
      try {
        const current = new Map(
          (
            await readServerAnnotations(
              uid,
              chunk.map((change) => change.next.txId),
            )
          ).map((a) => [a.txId, a]),
        )
        for (const change of chunk) {
          const actual = current.get(change.next.txId)
          if (actual && stable(actual) === stable(change.next)) result.succeeded.push(change.next.txId)
          else if (actual && actual.revision > change.expectedRevision)
            result.conflicts.push(change.next.txId)
          else result.failed.push(change.next.txId)
        }
      } catch {
        result.failed.push(...chunk.map((change) => change.next.txId))
        result.errors.push('服务器复核未完成，结果待核对，未使用缓存冒充确认')
      }
      result.errors.push(error instanceof Error ? error.message : '网络异常，请重连核对后重试')
    }
  }
  return result
}
export async function removeCloudBatch(
  uid: string,
  batchId: string,
  onProgress?: (done: number, total: number) => void,
): Promise<{ removed: number; retained: number }> {
  const { db } = initFirebase(),
    batchRef = doc(db, 'users', uid, 'importBatches', batchId)
  await runTransaction(db, async (transaction) => {
    const batch = await transaction.get(batchRef)
    if (!batch.exists()) return
    transaction.update(batchRef, { status: 'revoking' })
  })
  // An interrupted operation remains revoking and is safe to call again.
  let removed = 0,
    retained = 0
  const [records, allBatches, allFingerprints, allLinks, allRefundAllocations] = await Promise.all([
    getDocsFromServer(query(root(uid, 'transactions'), where('batchIds', 'array-contains', batchId))),
    getDocsFromServer(root(uid, 'importBatches')),
    getDocsFromServer(root(uid, 'fingerprints')),
    getDocsFromServer(root(uid, 'links')),
    getDocsFromServer(root(uid, 'refundAllocations')),
  ])
  const validBatchIds = new Set(
    allBatches.docs
      .filter((item) => item.id !== batchId && !['failed', 'revoking'].includes(item.data().status))
      .map((item) => item.id),
  )
  const removedTxIds = new Set(
    records.docs
      .filter((record) => {
        const ids = ((record.data().batchIds as string[] | undefined) ?? []).filter((id) => id !== batchId)
        return !ids.some((id) => validBatchIds.has(id))
      })
      .map((record) => record.id),
  )
  const orphanedRefunds = allRefundAllocations.docs
    .filter((item) => {
      const data = item.data()
      return (
        data.status === 'confirmed' &&
        (removedTxIds.has(String(data.refundTxId ?? '')) || removedTxIds.has(String(data.purchaseTxId ?? '')))
      )
    })
    .map((item) => ({
      refundTxId: String(item.data().refundTxId),
      status: 'revoked' as const,
      evidence: '撤销批次时自动解除退款关联',
    }))
  if (orphanedRefunds.length) {
    const { saveRefundChanges } = await import('./refunds')
    await saveRefundChanges(uid, orphanedRefunds)
  }
  const fingerprintsByTx = new Map<string, (typeof allFingerprints.docs)[number][]>()
  for (const fp of allFingerprints.docs) {
    const txId = String(fp.data().txId ?? '')
    if (!txId) continue
    const list = fingerprintsByTx.get(txId) ?? []
    list.push(fp)
    fingerprintsByTx.set(txId, list)
  }
  const linksByTx = new Map<string, (typeof allLinks.docs)[number][]>()
  for (const link of allLinks.docs) {
    const txIds = (link.data().txIds as string[] | undefined) ?? []
    for (const txId of txIds) {
      const list = linksByTx.get(txId) ?? []
      list.push(link)
      linksByTx.set(txId, list)
    }
  }
  const total = records.docs.length
  onProgress?.(0, total)
  let batch = writeBatch(db)
  let ops = 0
  let done = 0
  const flush = async () => {
    if (!ops) return
    await batch.commit()
    batch = writeBatch(db)
    ops = 0
    onProgress?.(done, total)
  }
  const updatedLinks = new Set<string>()
  for (const record of records.docs) {
    const ids = ((record.data().batchIds as string[] | undefined) ?? []).filter((id) => id !== batchId)
    const valid = ids.filter((id) => validBatchIds.has(id))
    const fpDocs = valid.length ? [] : (fingerprintsByTx.get(record.id) ?? [])
    const linkDocs = valid.length
      ? []
      : (linksByTx.get(record.id) ?? []).filter(
          (item) =>
            !updatedLinks.has(item.id) &&
            item.data().type !== 'refund' &&
            item.data().status === 'confirmed',
        )
    const neededOps = valid.length ? 1 : 2 + fpDocs.length + linkDocs.length
    if (ops + neededOps > 400) await flush()
    if (valid.length) {
      batch.update(record.ref, { batchIds: valid })
      ops += 1
      retained++
    } else {
      batch.delete(record.ref)
      batch.delete(doc(db, 'users', uid, 'annotations', record.id))
      ops += 2
      for (const fp of fpDocs) {
        batch.delete(fp.ref)
        ops += 1
      }
      for (const link of linkDocs) {
        updatedLinks.add(link.id)
        batch.update(link.ref, { status: 'removed', revision: Number(link.data().revision ?? 0) + 1 })
        ops += 1
      }
      removed++
    }
    done++
  }
  await flush()
  await runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(batchRef)
    if (snapshot.exists()) transaction.update(batchRef, { status: 'failed', count: 0 })
  })
  await runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(batchRef)
    if (snapshot.exists() && snapshot.data().status === 'failed') transaction.delete(batchRef)
  })
  onProgress?.(total, total)
  return { removed, retained }
}
export async function saveCloudOwnerIdentity(uid: string, ownerName: string, expectedName: string) {
  const { db } = initFirebase()
  const ref = doc(db, 'users', uid, 'settings', 'main')
  const result = await runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(ref)
    const current = snapshot.exists() ? (snapshot.data() as Ledger['settings']) : emptyLedger().settings
    const currentName = current.ownerName ?? ''
    if (currentName !== expectedName && currentName !== ownerName) return { saved: false, settings: current }
    const settings = { ...current, ownerName }
    transaction.set(ref, settings)
    return { saved: true, settings }
  })
  metadataCache.set(`${uid}/settings/main`, stable(result.settings))
  return result
}
export async function saveCloudMetadata(
  uid: string,
  ledger: Ledger,
  baseline: ReadonlyMap<string, string> = new Map(metadataCache),
) {
  const { db } = initFirebase()
  const all: [string, string, unknown][] = []
  for (const a of ledger.accounts)
    all.push([
      'accounts',
      a.accountId,
      {
        ...a,
        sourceAccountKeys: sanitizeCloudAccountKeys(a.sourceAccountKeys),
      },
    ])
  for (const c of ledger.categories) all.push(['categories', c.categoryId, c])
  for (const r of ledger.rules) all.push(['rules', r.ruleId, r])
  for (const l of ledger.links) all.push(['links', l.linkId, l])
  for (const c of ledger.coverage) all.push(['coverage', c.coverageId, c])
  all.push(['settings', 'main', ledger.settings])
  // Freeze values and their observed base before the first asynchronous read.
  const operations = all
    .map(([collectionName, id, value]) => ({
      collectionName,
      id,
      value: JSON.parse(JSON.stringify(value)),
      expected: baseline.get(`${uid}/${collectionName}/${id}`),
    }))
    .filter((op) => op.expected !== stable(op.value))
  for (let i = 0; i < operations.length; i += 50) {
    const chunk = operations.slice(i, i + 50)
    try {
      await runTransaction(db, async (transaction) => {
        const refs = chunk.map((op) => doc(db, 'users', uid, op.collectionName, op.id))
        const snapshots = await Promise.all(refs.map((ref) => transaction.get(ref)))
        for (const [index, op] of chunk.entries()) {
          const current = snapshots[index]!.exists() ? stable(snapshots[index]!.data()) : undefined
          if (current !== op.expected && current !== stable(op.value))
            throw new Error(
              `云端${op.collectionName}已被其他设备修改；本次未覆盖，请重连核对后重试（${op.id}）`,
            )
        }
        for (const [index, op] of chunk.entries())
          if (stable(snapshots[index]!.data()) !== stable(op.value)) transaction.set(refs[index]!, op.value)
      })
    } catch (error) {
      throw new Error(
        `元数据保存未完成：此前已确认${i}项，当前及后续${operations.length - i}项需核对/重试；${error instanceof Error ? error.message : '网络错误'}`,
      )
    }
    for (const op of chunk) metadataCache.set(`${uid}/${op.collectionName}/${op.id}`, stable(op.value))
  }
}
