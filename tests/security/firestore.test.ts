import { beforeAll, afterAll, describe, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing'
import { doc, getDoc, setDoc, updateDoc } from 'firebase/firestore'

let env: RulesTestEnvironment
beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-pfa',
    firestore: {
      host: '127.0.0.1',
      port: 8080,
      rules: (() => {
        const rules = readFileSync('firestore.rules', 'utf8')
        return rules.replaceAll(/request.auth.uid == '([^']+)'/.exec(rules)![1]!, 'user-a')
      })(),
    },
  })
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore()
    await setDoc(doc(db, 'authorizedUsers', 'user-a'), { allowed: true })
    await setDoc(doc(db, 'authorizedUsers', 'user-b'), { allowed: true })
    await setDoc(doc(db, 'authorizedUsers', 'blocked'), { allowed: false })
  })
})
afterAll(async () => env?.cleanup())
const account = {
  accountId: 'account-a',
  bankName: '虚构银行',
  sourceAccountKeys: ['0001'],
  displayName: '测试账户',
  accountType: 'bank',
  ownerType: 'self',
  active: true,
  createdAt: '2026-01-01',
}
const transaction = {
  schemaVersion: 1,
  txId: 'tx-a',
  accountId: 'account-a',
  bookingDate: '2026-01-01',
  transactionTime: null,
  currency: 'CNY',
  amount: { currency: 'CNY', minor: '-1234', scale: 2 },
  balance: null,
  summary: '虚构交易',
  counterpartyName: '虚构商户',
  counterpartyIdentifier: '',
  counterpartyBank: '',
  reference: '',
  channel: '',
  sourceRemark: '',
  sourceDateTimeText: '',
  legacyCounterparty: '',
  extraFields: '',
  rawColumns: '',
  provenance: '',
  sourceReviewStatus: '',
  sourceReviewNote: '',
  fingerprintVersion: 2,
  fingerprint: 'test',
  batchIds: ['batch-a'],
  sourceRow: 2,
  createdAt: '2026-01-01',
  quality: [],
}
const annotation = {
  txId: 'tx-a',
  nature: 'unknown',
  categoryId: null,
  userNote: '',
  tags: [],
  classificationStatus: 'pending',
  confidenceTier: '未确认',
  reason: '待确认',
  ruleId: null,
  ruleVersion: null,
  manualLocked: false,
  revision: 1,
  updatedAt: '2026-01-01',
}
describe('Firestore 私有账本规则', () => {
  it('匿名用户不能读取或写入', async () => {
    const db = env.unauthenticatedContext().firestore()
    await assertFails(getDoc(doc(db, 'users', 'user-a', 'accounts', 'account-a')))
    await assertFails(setDoc(doc(db, 'users', 'user-a', 'accounts', 'account-a'), account))
  })
  it('授权用户只能访问自己且拒绝未在允许名单的 UID', async () => {
    const a = env.authenticatedContext('user-a', { firebase: { sign_in_provider: 'password' } }).firestore()
    await assertSucceeds(setDoc(doc(a, 'users', 'user-a', 'accounts', 'account-a'), account))
    await assertSucceeds(getDoc(doc(a, 'users', 'user-a', 'accounts', 'account-a')))
    await assertFails(getDoc(doc(a, 'users', 'user-b', 'accounts', 'account-a')))
    await assertFails(setDoc(doc(a, 'users', 'user-b', 'accounts', 'account-a'), account))
    const other = env
      .authenticatedContext('outsider', { firebase: { sign_in_provider: 'password' } })
      .firestore()
    await assertFails(setDoc(doc(other, 'users', 'outsider', 'accounts', 'account-a'), account))
    const blocked = env
      .authenticatedContext('blocked', { firebase: { sign_in_provider: 'password' } })
      .firestore()
    await assertFails(setDoc(doc(blocked, 'users', 'blocked', 'accounts', 'account-a'), account))
  })
  it('拒绝非法字段、金额、日期及修改原始交易', async () => {
    const db = env.authenticatedContext('user-a', { firebase: { sign_in_provider: 'password' } }).firestore()
    await assertFails(
      setDoc(doc(db, 'users', 'user-a', 'accounts', 'invalid'), {
        ...account,
        accountId: 'invalid',
        unexpected: true,
      }),
    )
    await assertFails(
      setDoc(doc(db, 'users', 'user-a', 'transactions', 'bad'), {
        ...transaction,
        txId: 'bad',
        amount: { currency: 'CNY', minor: 'not-a-number', scale: 2 },
      }),
    )
    await assertFails(
      setDoc(doc(db, 'users', 'user-a', 'transactions', 'bad-date'), {
        ...transaction,
        txId: 'bad-date',
        bookingDate: '2026-99-99',
      }),
    )
    await assertFails(
      setDoc(doc(db, 'users', 'user-a', 'transactions', 'bad-february'), {
        ...transaction,
        txId: 'bad-february',
        bookingDate: '2025-02-29',
      }),
    )
    await assertFails(
      setDoc(doc(db, 'users', 'user-a', 'transactions', 'unexpected'), {
        ...transaction,
        txId: 'unexpected',
        unexpected: true,
      }),
    )
    await assertFails(
      setDoc(doc(db, 'users', 'user-a', 'transactions', 'too-long'), {
        ...transaction,
        txId: 'too-long',
        summary: 'x'.repeat(501),
      }),
    )
    await assertSucceeds(
      setDoc(doc(db, 'users', 'user-a', 'transactions', 'leap'), {
        ...transaction,
        txId: 'leap',
        bookingDate: '2024-02-29',
      }),
    )
    await assertSucceeds(setDoc(doc(db, 'users', 'user-a', 'transactions', 'tx-a'), transaction))
    await assertFails(
      updateDoc(doc(db, 'users', 'user-a', 'transactions', 'tx-a'), {
        amount: { currency: 'CNY', minor: '-999', scale: 2 },
      }),
    )
  })
  it('分类更新须逐版递增', async () => {
    const db = env.authenticatedContext('user-a', { firebase: { sign_in_provider: 'password' } }).firestore()
    await assertSucceeds(setDoc(doc(db, 'users', 'user-a', 'annotations', 'tx-a'), annotation))
    await assertFails(updateDoc(doc(db, 'users', 'user-a', 'annotations', 'tx-a'), { revision: 1 }))
    await assertSucceeds(
      updateDoc(doc(db, 'users', 'user-a', 'annotations', 'tx-a'), {
        revision: 2,
        nature: 'expense',
        classificationStatus: 'manual',
        confidenceTier: '人工',
        manualLocked: true,
      }),
    )
    await assertFails(updateDoc(doc(db, 'users', 'user-a', 'annotations', 'tx-a'), { revision: 4 }))
  })
})
