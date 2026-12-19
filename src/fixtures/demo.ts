import { defaultCategories, defaultRules, classify } from '../domain/categories'
import { addDays } from '../domain/dates'
import { parseMoney } from '../domain/money'
import { SCHEMA_VERSION } from '../domain/types'
import type { Account, Ledger, Nature, Transaction } from '../domain/types'
import { transactionFingerprint } from '../domain/import'

export function emptyLedger(): Ledger {
  return {
    schemaVersion: SCHEMA_VERSION,
    accounts: [],
    transactions: [],
    annotations: [],
    refundAllocations: [],
    categories: defaultCategories(),
    rules: defaultRules(),
    links: [],
    batches: [],
    coverage: [],
    corrections: [],
    settings: { theme: 'light', privacy: false, currency: 'CNY', trustedDevice: false, syncConfirmed: false },
  }
}
export function demoLedger(): Ledger {
  const ledger = emptyLedger()
  const accounts: Account[] = [
    {
      accountId: 'demo-a',
      bankName: '星河银行',
      sourceAccountKeys: ['6222000000000001'],
      displayName: '星河银行0001',
      accountType: 'bank',
      ownerType: 'self',
      active: true,
      createdAt: '2026-01-01',
    },
    {
      accountId: 'demo-b',
      bankName: '青云银行',
      sourceAccountKeys: ['6222000000000002'],
      displayName: '青云银行0002',
      accountType: 'bank',
      ownerType: 'self',
      active: true,
      createdAt: '2026-01-01',
    },
    {
      accountId: 'demo-usd',
      bankName: '星河银行',
      sourceAccountKeys: ['6222000000000003'],
      displayName: '星河银行0003',
      accountType: 'bank',
      ownerType: 'self',
      active: true,
      createdAt: '2026-01-01',
    },
  ]
  ledger.accounts = accounts
  const add = (
    date: string,
    accountId: string,
    amount: string,
    merchant: string,
    nature: Nature,
    categoryId: string | null,
    summary = merchant,
    currency = 'CNY',
  ) => {
    const tx: Transaction = {
      schemaVersion: SCHEMA_VERSION,
      txId: `demo-${ledger.transactions.length + 1}`,
      accountId,
      bookingDate: date,
      transactionTime: `12:${String(ledger.transactions.length % 60).padStart(2, '0')}:00`,
      currency,
      amount: parseMoney(amount, currency),
      balance: null,
      summary,
      counterpartyName: merchant,
      counterpartyIdentifier: '',
      counterpartyBank: '',
      reference: '',
      channel: '演示',
      sourceRemark: '',
      sourceDateTimeText: '',
      legacyCounterparty: '',
      extraFields: '',
      rawColumns: '',
      provenance: '虚构样本',
      sourceReviewStatus: '未发现规则异常',
      sourceReviewNote: '',
      fingerprintVersion: 2,
      fingerprint: '',
      batchIds: ['demo-batch'],
      sourceRow: ledger.transactions.length + 2,
      createdAt: '2026-12-01',
      quality: [],
    }
    tx.fingerprint = transactionFingerprint(tx)
    ledger.transactions.push(tx)
    const a = classify(tx, ledger.rules, ledger.accounts)
    a.nature = nature
    a.categoryId = categoryId
      ? ((
          {
            'food-1': 'meals',
            'food-6': 'drinks',
            'food-7': 'snacks',
            'transport-1': 'transport',
            'home-1': 'life',
            'home-3': 'life',
            'education-2': 'other',
            'education-4': 'other',
          } as Record<string, string>
        )[categoryId] ?? categoryId)
      : null
    a.classificationStatus = 'manual'
    a.confidenceTier = '人工'
    a.manualLocked = true
    a.reason = '演示样本预设分类'
    ledger.annotations.push(a)
  }
  for (let m = 0; m < 12; m++) {
    const month = String(m + 1).padStart(2, '0')
    const base = `2026-${month}-01`
    add(base, 'demo-a', '8000.00', '虚构生活支持', 'income', 'income-2')
    add(addDays(base, 2), 'demo-a', '-2500.00', '虚构房屋租赁', 'expense', 'home-1')
    for (let d = 0; d < 25; d++) {
      const date = addDays(base, d)
      if (!date.startsWith(`2026-${month}`)) break
      const merchants: [string, string, string][] = [
        ['早阳包子', 'food-1', '12.00'],
        ['瑞幸咖啡', 'food-6', '19.00'],
        ['小猴云印', 'education-4', '8.50'],
        ['清泉洗衣', 'home-3', '22.00'],
        ['虚构地铁', 'transport-1', '4.00'],
        ['虚构书店', 'education-2', '46.00'],
        ['虚构超市', 'food-7', '58.50'],
      ]
      const [merchant, category, price] = merchants[(d * 3 + m) % merchants.length]
      add(date, 'demo-a', `-${price}`, merchant, 'expense', category)
      if (d % 6 === 0) add(date, 'demo-b', '-35.00', '虚构公交', 'expense', 'transport-1')
    }
    if (m % 3 === 0) {
      add(addDays(base, 9), 'demo-a', '-500.00', '本人储蓄转出', 'internal_transfer', null)
      add(addDays(base, 9), 'demo-b', '500.00', '本人储蓄转入', 'internal_transfer', null)
    }
    if (m % 4 === 0) {
      const expense = ledger.transactions.find(
        (t) =>
          t.bookingDate.startsWith(`2026-${month}`) &&
          t.counterpartyName === '瑞幸咖啡' &&
          t.amount.minor.startsWith('-'),
      )
      add(addDays(base, 15), 'demo-a', '19.00', '瑞幸咖啡', 'refund', 'food-6', '消费退款')
      if (expense)
        ledger.links.push({
          linkId: `demo-refund-${m}`,
          type: 'refund',
          txIds: [expense.txId, ledger.transactions.at(-1)!.txId],
          status: 'confirmed',
          revision: 1,
          createdAt: '2026-12-01',
        })
    }
    if (m % 5 === 0) add(addDays(base, 18), 'demo-a', '-100.00', '虚构理财', 'asset_purchase', null)
  }
  add('2026-10-10', 'demo-usd', '25.00', '虚构海外汇入', 'income', 'income-6', '测试多币种', 'USD')
  ledger.coverage = accounts.map((a) => ({
    coverageId: `coverage-${a.accountId}`,
    accountId: a.accountId,
    currency: a.accountId === 'demo-usd' ? 'USD' : 'CNY',
    startDate: '2026-01-01',
    endDate: '2026-11-30',
    confirmed: true,
    source: '虚构演示覆盖',
  }))
  ledger.batches = [
    {
      batchId: 'demo-batch',
      fileHash: 'demo',
      status: 'complete',
      count: ledger.transactions.length,
      duplicateCount: 0,
      suspectedCount: 0,
      skippedCount: 0,
      createdAt: '2026-12-01',
      schemaVersion: SCHEMA_VERSION,
    },
  ]
  return ledger
}
