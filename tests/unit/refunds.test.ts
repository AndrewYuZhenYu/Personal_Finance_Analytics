import { describe, expect, it } from 'vitest'
import { emptyLedger } from '../../src/fixtures/demo'
import { parseMoney, moneyDecimal } from '../../src/domain/money'
import { aggregate } from '../../src/domain/analytics'
import {
  autoRefundChanges,
  createRefundMatchCache,
  buildRefundCandidates,
  buildAnalysisRows,
  buildRefundIndex,
  getRefundState,
  makeRefundAllocation,
} from '../../src/domain/refunds'
import {
  matchImportRows,
  transactionFingerprint,
  buildImportPreview,
  importBatchId,
  sourceTransactionId,
  STANDARD_HEADERS,
  type StandardRecord,
} from '../../src/domain/import'
import { planBackupMerge, validateBackup } from '../../src/domain/backup'
import { chartDataset, chartTransactions } from '../../src/charts/datasets'
import type { DateFilter, Ledger, Transaction } from '../../src/domain/types'

// Fictitious examples only. Supplied for later execution; no real bank records.
export function refundFixture(amounts = ['-100', '100']): Ledger {
  const ledger = emptyLedger()
  ledger.settings.ownerName = '林示例'
  ledger.accounts = ['A', 'B'].map((accountId) => ({
    accountId,
    bankName: '虚构银行',
    displayName: accountId,
    sourceAccountKeys: [`SYNTHETIC-${accountId}`],
    accountType: 'bank',
    ownerType: 'self',
    active: true,
    createdAt: '2026-01-01',
  }))
  ledger.batches = [
    {
      batchId: 'fixture',
      fileHash: 'f'.repeat(64),
      status: 'complete',
      count: amounts.length,
      duplicateCount: 0,
      suspectedCount: 0,
      skippedCount: 0,
      createdAt: '2026-01-01',
      schemaVersion: 1,
    },
  ]
  ledger.transactions = amounts.map((amount, index): Transaction => ({
    schemaVersion: 1,
    txId: `t${index}`,
    accountId: 'A',
    bookingDate: index === 0 ? '2026-11-30' : '2026-12-02',
    transactionTime: '12:00:00',
    currency: 'CNY',
    amount: parseMoney(amount, 'CNY'),
    balance: null,
    summary: index === 0 ? '消费' : '快捷退款',
    counterpartyName: '虚构花园商店',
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
    fingerprint: `fiction-${index}`,
    batchIds: ['fixture'],
    sourceRow: index + 2,
    createdAt: '2026-01-01',
    quality: [],
  }))
  return ledger
}
const filter: DateFilter = {
  from: '',
  to: '',
  currency: 'CNY',
  accountIds: [],
  nature: '',
  categoryId: '',
  merchant: '',
  search: '',
}
function confirm(ledger: Ledger, refundIndex = 1) {
  ledger.refundAllocations!.push(
    makeRefundAllocation(ledger.transactions[0]!, ledger.transactions[refundIndex]!, '虚构用例人工核对'),
  )
}
describe('v3 退款有效收支', () => {
  it.each([
    ['100', '0', '0'],
    ['30', '70', '1'],
  ])('原付100，退款%s，剩余%s', (refund, remaining, count) => {
    const ledger = refundFixture(['-100', refund])
    confirm(ledger)
    const a = aggregate(ledger, filter)
    expect(a.income.toFixed(0)).toBe('0')
    expect(a.netExpense.toFixed(0)).toBe(remaining)
    expect(a.expenseCount).toBe(Number(count))
    expect(a.rawInflow.toFixed(0)).toBe(refund)
    expect(a.rawOutflow.toFixed(0)).toBe('100')
    expect(a.rows).toHaveLength(2)
    expect(a.unknownOutflow.toFixed(0)).toBe(remaining)
  })
  it('一原付可分多次，全退清空待分类，超额使关联全部暂停', () => {
    const ledger = refundFixture(['-100', '30', '70'])
    confirm(ledger)
    confirm(ledger, 2)
    expect(aggregate(ledger, filter).netExpense.toFixed()).toBe('0')
    ledger.transactions[2]!.amount = parseMoney('80', 'CNY')
    ledger.refundAllocations![1] = makeRefundAllocation(
      ledger.transactions[0]!,
      ledger.transactions[2]!,
      '虚构超额核对',
    )
    expect(buildRefundIndex(ledger).valid).toHaveLength(0)
    expect(buildRefundIndex(ledger).invalid).toHaveLength(2)
  })
  it('跨月先全局冲销，再筛原消费月份及账户；原银行流保留', () => {
    const ledger = refundFixture()
    ledger.transactions[1]!.accountId = 'B'
    confirm(ledger)
    const nov = aggregate(ledger, { ...filter, from: '2026-11-01', to: '2026-11-30', accountIds: ['A'] })
    expect(nov.netExpense.toFixed()).toBe('0')
    expect(nov.rawOutflow.toFixed()).toBe('100')
    const dec = aggregate(ledger, { ...filter, from: '2026-12-01', to: '2026-12-31', accountIds: ['B'] })
    expect(dec.income.toFixed()).toBe('0')
    expect(dec.rawInflow.toFixed()).toBe('100')
  })
  it('相同金额两个原单不暗选，普通正向无退款词不候选', () => {
    const ledger = refundFixture()
    ledger.transactions.push({ ...ledger.transactions[0]!, txId: 'other' })
    expect(getRefundState(ledger).candidates[0]!.confidence).toBe('ambiguous')
    ledger.transactions[1]!.summary = '普通转账'
    expect(getRefundState(ledger).candidates).toHaveLength(0)
  })
  it('部分候选需确认，支付平台通用名不构成商户证据', () => {
    const ledger = refundFixture(['-100', '30'])
    expect(getRefundState(ledger).candidates[0]!.confidence).toBe('review')
    ledger.transactions.forEach((tx) => {
      tx.counterpartyName = '支付宝'
      tx.sourceRemark = ''
    })
    expect(getRefundState(ledger).candidates[0]!.purchases).toHaveLength(0)
  })
  it('本人互转、人工剔除与不同币种关联不抵扣', () => {
    const ledger = refundFixture()
    confirm(ledger)
    ledger.transactions[0]!.counterpartyName = '林示例'
    expect(buildRefundIndex(ledger).valid).toHaveLength(0)
    ledger.transactions[0]!.counterpartyName = '虚构花园商店'
    ledger.transactions[1]!.currency = 'USD'
    ledger.transactions[1]!.amount = parseMoney('100', 'USD')
    expect(buildRefundIndex(ledger).valid).toHaveLength(0)
  })
  it('缺原单失效，补回恢复，修改事实需重新确认，撤销恢复原符号', () => {
    const ledger = refundFixture()
    confirm(ledger)
    const purchase = ledger.transactions.shift()!
    expect(buildRefundIndex(ledger).invalid.length).toBeGreaterThan(0)
    ledger.transactions.unshift(purchase)
    expect(buildRefundIndex(ledger).valid).toHaveLength(1)
    purchase.bookingDate = '2026-11-29'
    expect(buildRefundIndex(ledger).valid).toHaveLength(0)
    ledger.refundAllocations![0]!.status = 'revoked'
    expect(aggregate(ledger, filter).income.toFixed()).toBe('100')
  })
  it('否决持久化，撤销可重新候选；改分类备注不改变已确认金额', () => {
    const ledger = refundFixture()
    confirm(ledger)
    ledger.refundAllocations![0]!.status = 'rejected'
    expect(getRefundState(ledger).candidates).toHaveLength(0)
    ledger.refundAllocations![0]!.status = 'revoked'
    expect(getRefundState(ledger).candidates).toHaveLength(1)
    ledger.refundAllocations![0]!.status = 'confirmed'
    ledger.annotations = [
      {
        txId: 't0',
        nature: 'unknown',
        categoryId: 'meals',
        userNote: '仅改备注',
        tags: [],
        classificationStatus: 'manual',
        confidenceTier: '人工',
        reason: '虚构',
        ruleId: null,
        ruleVersion: null,
        manualLocked: true,
        revision: 1,
        updatedAt: '2026-01-01',
      },
    ]
    expect(buildAnalysisRows(ledger)[0]!.effectiveSigned.toFixed()).toBe('0')
    ledger.annotations[0]!.cashflowTreatment = 'exclude'
    ledger.annotations[0]!.cashflowReason = 'other'
    expect(buildRefundIndex(ledger).valid).toHaveLength(0)
  })
  it('旧unknown原消费可退，旧重复占用冲突隔离，备份保留否决', () => {
    const ledger = refundFixture()
    confirm(ledger)
    const restored = validateBackup(JSON.parse(JSON.stringify(ledger)))
    expect(buildRefundIndex(restored).valid).toHaveLength(1)
    ledger.links = [
      {
        linkId: 'legacy-a',
        type: 'refund',
        txIds: ['t0', 't1'],
        status: 'confirmed',
        revision: 1,
        createdAt: '2026-01-01',
      },
      {
        linkId: 'legacy-b',
        type: 'refund',
        txIds: ['other', 't1'],
        status: 'confirmed',
        revision: 1,
        createdAt: '2026-01-01',
      },
    ]
    ledger.transactions.push({ ...ledger.transactions[0]!, txId: 'other' })
    ledger.refundAllocations = []
    expect(buildRefundIndex(ledger).valid).toHaveLength(0)
    expect(planBackupMerge(emptyLedger(), ledger).conflicts.some((message) => message.includes('退款'))).toBe(
      true,
    )
  })
  it('图表、类别和下钻按有效支出；比例表以百分数输出', () => {
    const ledger = refundFixture(['-100', '30'])
    confirm(ledger)
    ledger.annotations = [
      {
        txId: 't0',
        nature: 'unknown',
        categoryId: 'meals',
        userNote: '',
        tags: [],
        classificationStatus: 'manual',
        confidenceTier: '人工',
        reason: '虚构',
        ruleId: null,
        ruleVersion: null,
        manualLocked: true,
        revision: 1,
        updatedAt: '2026-01-01',
      },
    ]
    const a = aggregate(ledger, filter),
      data = chartDataset('C19', a, ledger, filter)
    expect(a.categories.get('meals')!.amount.toFixed()).toBe('70')
    const row = data.rows.find((row) => row.label === '2026-11')!
    expect(Object.values(row.series!).reduce<number>((sum, value) => sum + (value ?? 0), 0)).toBe(100)
    expect(
      chartTransactions({ chartId: 'C19', label: '2026-11', seriesId: 'meals' }, a, ledger)
        .reduce((sum, row) => sum.plus(row.effectiveSigned.abs()), moneyDecimal(null))
        .toFixed(),
    ).toBe('70')
  })
})
describe('v3 源行和补录计划', () => {
  it('跳过后补录改变计划、不改变源行ID；独立PDF源不受其他文件失败影响', async () => {
    const ledger = emptyLedger(),
      records: StandardRecord[] = [2, 3].map((sourceRow) => ({
        sourceId: `page1-row${sourceRow}`,
        sourceRow,
        values: Object.fromEntries(
          STANDARD_HEADERS.map((header) => [
            header,
            (
              {
                记账日期: '2026-01-01',
                所属银行: '虚构银行',
                账户标识: 'SYNTHETIC-A',
                币种: 'CNY',
                交易金额: `-${sourceRow}`,
              } as Record<string, string>
            )[header] ?? '',
          ]),
        ),
        original: {},
      }))
    const first = buildImportPreview(records, 'a'.repeat(64), ledger),
      second = buildImportPreview(records, 'a'.repeat(64), ledger)
    first.rows[1]!.decision = 'skip'
    expect(await importBatchId(first)).not.toBe(await importBatchId(second))
    expect(await sourceTransactionId(first, first.rows[0]!)).toBe(
      await sourceTransactionId(second, second.rows[0]!),
    )
    second.rows[0]!.sourceRow = 999
    expect(await sourceTransactionId(first, first.rows[0]!)).toBe(
      await sourceTransactionId(second, second.rows[0]!),
    )
    second.fileHash = 'b'.repeat(64)
    expect(await sourceTransactionId(first, first.rows[0]!)).not.toBe(
      await sourceTransactionId(second, second.rows[0]!),
    )
  })
})

describe('v3 增量索引与银行唯一号', () => {
  it('补原单重新考虑旧退款，竞争解除后恢复高可信，不复用被污染候选', () => {
    const ledger = refundFixture(),
      cache = createRefundMatchCache(),
      purchase = ledger.transactions.shift()!
    const candidates = () => buildRefundCandidates(ledger, buildRefundIndex(ledger), cache)
    expect(candidates()[0]!.confidence).toBe('unmatched')
    ledger.transactions.unshift(purchase)
    expect(candidates()[0]!.confidence).toBe('high')
    ledger.transactions.push({ ...ledger.transactions[1]!, txId: 'competing-refund' })
    expect(candidates().every((candidate) => candidate.confidence === 'ambiguous')).toBe(true)
    ledger.transactions.pop()
    expect(candidates()[0]!.confidence).toBe('high')
    expect(candidates()).toEqual(buildRefundCandidates(ledger, buildRefundIndex(ledger)))
  })
  it('三层退款识别：一级同日锁定、二级前15天唯一锁定、三级宽范围复核与撤销不复发', () => {
    // Tier 1: same day, same account, same merchant & counterpartyIdentifier, exact amount, unique
    const t1Ledger = refundFixture(['-25', '25'])
    t1Ledger.transactions[0]!.bookingDate = '2026-11-22'
    t1Ledger.transactions[0]!.transactionTime = '07:23:47'
    t1Ledger.transactions[0]!.counterpartyName = '广州市动景计算机科技有限公司'
    t1Ledger.transactions[0]!.counterpartyIdentifier = '20888117221183840156'
    t1Ledger.transactions[1]!.bookingDate = '2026-11-22'
    t1Ledger.transactions[1]!.transactionTime = '20:02:09'
    t1Ledger.transactions[1]!.counterpartyName = '广州市动景计算机科技有限公司'
    t1Ledger.transactions[1]!.counterpartyIdentifier = '20888117221183840156'
    t1Ledger.transactions[1]!.summary = '退款'
    const t1Cand = getRefundState(t1Ledger).candidates[0]!
    expect(t1Cand.tier).toBe(1)
    expect(t1Cand.confidence).toBe('high')
    expect(autoRefundChanges(t1Ledger)).toHaveLength(1)

    // Tier 2: within [T - 15, T] (e.g. 11-22 purchase, 11-23 refund), unique
    t1Ledger.transactions[1]!.bookingDate = '2026-11-23'
    const t2Cand = getRefundState(t1Ledger).candidates[0]!
    expect(t2Cand.tier).toBe(2)
    expect(t2Cand.confidence).toBe('high')
    expect(autoRefundChanges(t1Ledger)).toHaveLength(1)

    // Manually revoked refund must NOT be auto-cleared again
    t1Ledger.refundAllocations = [
      {
        ...makeRefundAllocation(t1Ledger.transactions[0]!, t1Ledger.transactions[1]!, '用户手动撤销'),
        status: 'revoked',
      },
    ]
    expect(autoRefundChanges(t1Ledger)).toHaveLength(0)

    // Tier 3: >15 days same merchant (unlimited history) + within 15 days different merchant same amount
    const t3Ledger = refundFixture(['-25', '25'])
    t3Ledger.transactions[0]!.bookingDate = '2026-10-01' // > 15 days before 2026-11-23
    t3Ledger.transactions[0]!.counterpartyName = '广州市动景计算机科技有限公司'
    t3Ledger.transactions[1]!.bookingDate = '2026-11-23'
    t3Ledger.transactions[1]!.counterpartyName = '广州市动景计算机科技有限公司'
    t3Ledger.transactions[1]!.summary = '退款'
    t3Ledger.transactions.push({
      ...t3Ledger.transactions[0]!,
      txId: 't-other-merchant',
      bookingDate: '2026-11-20', // within 15 days, different merchant, same amount
      counterpartyName: '第三方代收商户',
      accountId: 'B',
    })
    const t3Cand = getRefundState(t3Ledger).candidates[0]!
    expect(t3Cand.tier).toBe(3)
    expect(t3Cand.confidence).not.toBe('high')
    expect(t3Cand.purchases.map((p) => p.txId)).toEqual(['t0', 't-other-merchant'])
    expect(t3Cand.candidateHints?.['t0']).toContain('同对手')
    expect(t3Cand.candidateHints?.['t-other-merchant']).toContain('前15天')
    expect(autoRefundChanges(t3Ledger)).toHaveLength(0)
  })
  it('明确唯一参考号可跨摘要匹配，但日期/金额冲突不认作重复', () => {
    const ledger = refundFixture()
    ledger.transactions = ledger.transactions.slice(0, 1)
    const old = ledger.transactions[0]!
    old.reference = 'SYNTHETIC-UNIQUE'
    old.fingerprint = transactionFingerprint(old)
    const tx = { ...old, txId: 'new-source', summary: '不同来源的消费文本' }
    tx.fingerprint = transactionFingerprint(tx)
    const rows = [{ sourceRow: 2, tx, status: 'new' as const, original: {}, decision: 'keep' as const }]
    expect(matchImportRows(rows, ledger)[0]!.status).toBe('new')
    const matched = matchImportRows(rows, ledger, true)[0]!
    expect(matched.status).toBe('duplicate')
    expect(matched.matchedTxId).toBe(old.txId)
    tx.amount = parseMoney('-101', 'CNY')
    expect(matchImportRows(rows, ledger, true)[0]!.status).toBe('suspected')
  })
})
