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
  getDoc,
  query,
  where,
  onSnapshot,
  runTransaction,
  setDoc,
  deleteDoc,
  writeBatch,
  type Firestore,
  type Unsubscribe,
} from 'firebase/firestore'
import { emptyLedger } from '../fixtures/demo'
import { sha256, transactionFingerprint, type ImportPreview } from '../domain/import'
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
const metadataCache = new Map<string, string>()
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
] as const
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
export async function loadCloud(uid: string, trusted = cloudCacheTrusted()): Promise<Ledger> {
  initFirebase(trusted)
  const result = emptyLedger()
  const docs = await Promise.all(names.map((name) => getDocs(root(uid, name))))
  const values = docs.map((s) => s.docs.map((d) => d.data()))
  metadataCache.clear()
  docs.forEach((snapshot, index) => {
    if (!['accounts', 'categories', 'rules', 'links', 'coverage', 'settings'].includes(names[index])) return
    for (const item of snapshot.docs) metadataCache.set(`${names[index]}/${item.id}`, stable(item.data()))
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
  result.categories = ensureSevenCategories(values[3].length ? (values[3] as Ledger['categories']) : result.categories)
  result.rules = values[4].length ? (values[4] as Ledger['rules']) : result.rules
  result.links = values[5] as Ledger['links']
  result.batches = values[6] as Ledger['batches']
  result.coverage = values[7] as Ledger['coverage']
  result.settings = (values[8][0] as Ledger['settings']) ?? result.settings
  const completed = new Set(result.batches.filter((b) => b.status === 'complete').map((b) => b.batchId))
  result.transactions = result.transactions.filter((t) => t.batchIds.some((id) => completed.has(id)))
  const visibleIds = new Set(result.transactions.map(tx => tx.txId))
  result.annotations = result.annotations.filter(a => visibleIds.has(a.txId))
  result.links = result.links.filter(link => link.txIds.every(id => visibleIds.has(id)))
  result.schemaVersion = SCHEMA_VERSION
  return result
}
export function watchCloud(
  uid: string,
  update: (patch: Partial<Ledger>, status: 'cache' | 'pending' | 'synced') => void,
  onError: (message: string) => void,
): Unsubscribe {
  const states: ('cache' | 'pending' | 'synced')[] = names.map(() => 'cache')
  const subscriptions = names.map((name, index) =>
    onSnapshot(
      root(uid, name),
      { includeMetadataChanges: true },
      (snapshot) => {
        const list = snapshot.docs.map((d) => d.data())
        const key: keyof Ledger =
          name === 'importBatches' ? 'batches' : name === 'settings' ? 'settings' : (name as keyof Ledger)
        const value =
          name === 'settings'
            ? list[0]
            : name === 'transactions'
              ? list.map((x) => ({
                  ...x,
                  counterpartyIdentifier: '',
                  legacyCounterparty: '',
                  extraFields: '',
                  rawColumns: '',
                  provenance: '',
                  sourceRemark: x.sourceRemark ?? '',
                  sourceDateTimeText: '',
                  sourceReviewNote: '',
                }))
              : list
        if (['accounts', 'categories', 'rules', 'links', 'coverage', 'settings'].includes(name)) {
          for (const key of metadataCache.keys()) if (key.startsWith(`${name}/`)) metadataCache.delete(key)
          for (const item of snapshot.docs) metadataCache.set(`${name}/${item.id}`, stable(item.data()))
        }
        states[index] = snapshot.metadata.hasPendingWrites
          ? 'pending'
          : snapshot.metadata.fromCache
            ? 'cache'
            : 'synced'
        update(
          { [key]: name === 'settings' ? (value ?? emptyLedger().settings) : name === 'categories' ? ensureSevenCategories(list as Ledger['categories']) : name === 'rules' && !list.length ? emptyLedger().rules : value } as Partial<Ledger>,
          states.includes('pending') ? 'pending' : states.includes('cache') ? 'cache' : 'synced',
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
): Promise<number> {
  if (!navigator.onLine) throw new Error('正式云导入需要在线连接')
  const { db } = initFirebase()
  const rows = preview.rows.filter((r) => r.tx && r.decision === 'keep')
  if (!rows.length) throw new Error('没有可导入的交易')
  const planHash = await sha256(new TextEncoder().encode(stable({ sheet: preview.selectedSheet, rows: preview.rows.map(row => ({ sourceRow: row.sourceRow, decision: row.decision, original: row.original, parsed: row.tx ? { date: row.tx.bookingDate, time: row.tx.transactionTime, currency: row.tx.currency, amount: row.tx.amount, balance: row.tx.balance, summary: row.tx.summary, counterparty: row.tx.counterpartyName, reference: row.tx.reference } : null })) })).buffer)
  const batchId = `file-${preview.fileHash}`,
    batchRef = doc(db, 'users', uid, 'importBatches', batchId)
  const resumed = await runTransaction(db, async (transaction) => {
    const prior = await transaction.get(batchRef)
    if (prior.data()?.planHash && prior.data()?.planHash !== planHash) throw new Error('此中断批次的工作表、映射或选择已改变，请恢复原处理计划后重试')
    if (prior.data()?.status === 'complete') throw new Error('此文件已完成云端导入')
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
  if (resumed) {
    const partial = await getDocs(
      query(root(uid, 'transactions'), where('batchIds', 'array-contains', batchId)),
    )
    const rowsBySource = new Map(preview.rows.map((row) => [row.sourceRow, row]))
    const accountIds = new Map<string, string>()
    for (const snapshot of partial.docs) {
      const previous = snapshot.data() as Transaction
      const current = rowsBySource.get(previous.sourceRow)
      if (!current?.tx) continue
      if (context.accounts.some(a => a.accountId === current.tx!.accountId) && current.tx.accountId !== previous.accountId) throw new Error('重试账户映射与已提交记录不同，请恢复原映射')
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
    preview.accounts = preview.accounts.filter((account) => !accountIds.has(account.accountId))
  }
  const accountsBatch = writeBatch(db)
  for (const account of preview.accounts)
    if (rows.some((row) => row.tx?.accountId === account.accountId))
      accountsBatch.set(doc(db, 'users', uid, 'accounts', account.accountId), {
        ...account,
        sourceAccountKeys: account.sourceAccountKeys.map((key) => key.slice(-4)),
      })
  await accountsBatch.commit()
  const predictions = classifyMany(
    rows.map((row) => row.tx!),
    [...context.accounts, ...preview.accounts],
    context.rules, context.categories, context.settings.ownerName,
  )
  const appearances = new Map<string, number>()
  const occurrences = rows.map((row) => {
    const fingerprint = row.tx!.fingerprint
    const occurrence = (appearances.get(fingerprint) ?? 0) + 1
    appearances.set(fingerprint, occurrence)
    return occurrence
  })
  let added = 0, duplicates = 0,
    total = 0,
    lastCheckpoint = 0
  async function commitRow(rowIndex: number): Promise<'created' | 'existing' | 'duplicate'> {
    const row = rows[rowIndex]
    const tx = row.tx!
    const strong = Boolean(tx.reference || (tx.transactionTime && tx.balance))
    const key = strong
      ? await sha256(new TextEncoder().encode(`${tx.fingerprint}:${occurrences[rowIndex]}`).buffer)
      : null
    const identityRef = key ? doc(db, 'users', uid, 'fingerprints', key) : null
    const deterministicId = await sha256(
      new TextEncoder().encode(`${preview.fileHash}:${preview.selectedSheet}:${row.sourceRow}`)
        .buffer as ArrayBuffer,
    )
    const txRef = doc(db, 'users', uid, 'transactions', deterministicId)
    const safe = cleanTx({ ...tx, txId: deterministicId, batchIds: [batchId] })
    const annotation = { ...predictions[rowIndex], txId: deterministicId }
    return runTransaction(db, async (transaction) => {
      const prior = identityRef ? await transaction.get(identityRef) : null
      const existing = await transaction.get(txRef)
      if (existing.exists()) {
        if (identityRef && !prior?.exists())
          transaction.set(identityRef, {
            txId: deterministicId,
            batchId,
            accountId: tx.accountId,
            currency: tx.currency,
            createdAt: new Date().toISOString(),
          })
        return 'existing'
      }
      if (prior?.exists()) {
        const ownerTx = await transaction.get(
          doc(db, 'users', uid, 'transactions', String(prior.data().txId)),
        )
        const ownerBatchId = (ownerTx.data()?.batchIds as string[] | undefined)?.[0]
        if (!ownerBatchId) throw new Error('云端身份索引缺少来源批次，请先核对数据')
        const ownerBatch = await transaction.get(doc(db, 'users', uid, 'importBatches', ownerBatchId))
        if (ownerBatch.data()?.status !== 'complete')
          throw new Error('相同交易属于尚未完成的云端批次，请先恢复该批次')
        return 'duplicate'
      }
      transaction.set(txRef, safe)
      transaction.set(doc(db, 'users', uid, 'annotations', deterministicId), annotation)
      if (identityRef)
        transaction.set(identityRef, {
          txId: deterministicId,
          batchId,
          accountId: tx.accountId,
          currency: tx.currency,
          createdAt: new Date().toISOString(),
        })
      return 'created'
    })
  }
  // Keep identity checks atomic while avoiding one network round trip per row in series.
  for (let start = 0; start < rows.length; start += 8) {
    const results = await Promise.allSettled(
      rows.slice(start, start + 8).map((_, offset) => commitRow(start + offset)),
    )
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failed) throw failed.reason
    for (const result of results) {
      if (result.status !== 'fulfilled') continue
      if (result.value === 'duplicate') duplicates++
      if (result.value === 'created') added++
      if (result.value !== 'duplicate') total++
    }
    onProgress?.(Math.min(start + 8, rows.length), rows.length)
    if (total - lastCheckpoint >= 100) {
      await setDoc(batchRef, { count: total }, { merge: true })
      lastCheckpoint = total
    }
  }
  await setDoc(batchRef, { status: 'complete', count: total, duplicateCount: preview.rows.filter(row => row.status === 'duplicate').length + duplicates, skippedCount: preview.rows.filter(row => row.decision === 'skip' && row.status !== 'duplicate').length }, { merge: true })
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
export type AnnotationChange = { next: Annotation; expectedRevision: number }
export type AnnotationBatchResult = { succeeded: string[]; conflicts: string[]; failed: string[]; errors: string[] }
export async function updateCloudAnnotations(uid: string, changes: AnnotationChange[]): Promise<AnnotationBatchResult> {
  const { db } = initFirebase()
  const result: AnnotationBatchResult = { succeeded: [], conflicts: [], failed: [], errors: [] }
  // Read every revision before any writes. Conflicting rows remain untouched.
  for (let offset = 0; offset < changes.length; offset += 50) {
    const chunk = changes.slice(offset, offset + 50)
    try {
      const outcome = await runTransaction(db, async transaction => {
        const refs = chunk.map(change => doc(db, 'users', uid, 'annotations', change.next.txId))
        const snapshots = await Promise.all(refs.map(ref => transaction.get(ref)))
        const succeeded: string[] = [], conflicts: string[] = []
        chunk.forEach((change, index) => {
          if ((snapshots[index]!.data()?.revision ?? 0) !== change.expectedRevision) conflicts.push(change.next.txId)
          else { transaction.set(refs[index]!, change.next); succeeded.push(change.next.txId) }
        })
        return { succeeded, conflicts }
      })
      result.succeeded.push(...outcome.succeeded)
      result.conflicts.push(...outcome.conflicts)
    } catch (error) {
      // A transport failure may have committed. Re-read before reporting success or retrying.
      for (const change of chunk) {
        try {
          const snapshot = await getDoc(doc(db, 'users', uid, 'annotations', change.next.txId))
          if (snapshot.exists() && stable(snapshot.data()) === stable(change.next)) result.succeeded.push(change.next.txId)
          else result.failed.push(change.next.txId)
        } catch { result.failed.push(change.next.txId) }
      }
      result.errors.push(error instanceof Error ? error.message : '网络异常，请重连核对后重试')
    }
  }
  return result
}
export async function removeCloudBatch(uid: string, batchId: string): Promise<void> {
  if (!navigator.onLine) throw new Error('云端批次删除需要在线连接')
  const { db } = initFirebase()
  const batchRef = doc(db, 'users', uid, 'importBatches', batchId)
  const existing = await getDoc(batchRef)
  if (!existing.exists()) throw new Error('云端批次不存在')
  await setDoc(batchRef, { status: 'failed' }, { merge: true })
  const transactions = await getDocs(query(root(uid, 'transactions'), where('batchIds', 'array-contains', batchId)))
  const ids = new Set(transactions.docs.map((item) => item.id))
  const links = await getDocs(root(uid, 'links'))
  const fingerprints = await getDocs(query(root(uid, 'fingerprints'), where('batchId', '==', batchId)))
  const fingerprintRefs = new Map<string, typeof fingerprints.docs[number]['ref']>()
  for (const item of fingerprints.docs) fingerprintRefs.set(String(item.data().txId), item.ref)
  for (const item of transactions.docs) {
    if (fingerprintRefs.has(item.id)) continue
    const tx = item.data() as Transaction
    if (!tx.reference && !(tx.transactionTime && tx.balance)) continue
    const legacy = await getDocs(query(root(uid, 'fingerprints'), where('txId', '==', item.id)))
    for (const fingerprint of legacy.docs) fingerprintRefs.set(item.id, fingerprint.ref)
  }
  const refs = [
    ...transactions.docs.flatMap((item) => [item.ref, doc(db, 'users', uid, 'annotations', item.id)]),
    ...fingerprintRefs.values(),
    ...links.docs.filter((item) => (item.data().txIds as string[] | undefined)?.some((id) => ids.has(id))).map((item) => item.ref),
  ]
  for (let i = 0; i < refs.length; i += 100) {
    const writes = writeBatch(db)
    for (const ref of refs.slice(i, i + 100)) writes.delete(ref)
    await writes.commit()
  }
  await deleteDoc(batchRef)
}
export async function saveCloudMetadata(uid: string, ledger: Ledger) {
  const { db } = initFirebase()
  const all: [string, string, unknown][] = []
  for (const a of ledger.accounts)
    all.push([
      'accounts',
      a.accountId,
      { ...a, sourceAccountKeys: a.sourceAccountKeys.map((key) => key.slice(-4)) },
    ])
  for (const c of ledger.categories) all.push(['categories', c.categoryId, c])
  for (const r of ledger.rules) all.push(['rules', r.ruleId, r])
  for (const l of ledger.links) all.push(['links', l.linkId, l])
  for (const c of ledger.coverage) all.push(['coverage', c.coverageId, c])
  all.push(['settings', 'main', ledger.settings])
  const operations = all.filter(
    ([collectionName, id, value]) => metadataCache.get(`${collectionName}/${id}`) !== stable(value),
  )
  for (let i = 0; i < operations.length; i += 100) {
    const batch = writeBatch(db)
    for (const [collectionName, id, value] of operations.slice(i, i + 100))
      batch.set(doc(db, 'users', uid, collectionName, id), value)
    await batch.commit()
    for (const [collectionName, id, value] of operations.slice(i, i + 100))
      metadataCache.set(`${collectionName}/${id}`, stable(value))
  }
}
