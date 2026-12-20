import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { aggregate } from '../../src/domain/analytics'
import { backupBlob, exportStandardXlsx, validateBackup } from '../../src/domain/backup'
import { chartDataset } from '../../src/charts/datasets'
import { p0Charts } from '../../src/charts/registry'
import { parseBusinessDate } from '../../src/domain/dates'
import { parseMoney } from '../../src/domain/money'
import {
  accountIdFor,
  attachAccountDigests,
  buildImportPreview,
  defaultAccountDisplayName,
  matchImportRows,
  parseWorkbook,
  STANDARD_HEADERS,
  transactionFingerprint,
  type PreviewRow,
} from '../../src/domain/import'
import {
  accountCandidates,
  accountCandidatesFromRows,
  accountReportValue,
  maskAgrees,
  normalizeOwnAccount,
  resolveAccount,
} from '../../src/vendor/bank_pdf_browser/core.mjs'
import { latestBalanceTransaction } from '../../src/domain/balances'
import {
  balanceChecks,
  internalTransferIds,
  refundCandidates,
  transferCandidates,
} from '../../src/domain/reconciliation'
import { demoLedger, emptyLedger } from '../../src/fixtures/demo'
import type { Account, Annotation, DateFilter, Ledger, Nature, Transaction } from '../../src/domain/types'

function sample(): { ledger: Ledger; filter: DateFilter } {
  const ledger = emptyLedger()
  ledger.settings.ownerName = '林示例'
  const accounts: Account[] = ['A', 'B'].map((x) => ({
    accountId: x,
    bankName: `虚构银行${x}`,
    sourceAccountKeys: [`DEMO-${x}`],
    displayName: `账户${x}`,
    accountType: 'bank',
    ownerType: 'self',
    active: true,
    createdAt: '2026-01-01',
  }))
  ledger.accounts = accounts
  const add = (date: string, accountId: string, value: string, nature: Nature, categoryId: string | null) => {
    const tx: Transaction = {
      schemaVersion: 1,
      txId: `tx-${ledger.transactions.length}`,
      accountId,
      bookingDate: date,
      transactionTime: null,
      currency: 'CNY',
      amount: parseMoney(value, 'CNY'),
      balance: null,
      summary: '虚构交易',
      counterpartyName: '虚构对手',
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
      fingerprint: '',
      batchIds: ['sample'],
      sourceRow: ledger.transactions.length + 2,
      createdAt: '2026-01-01',
      quality: [],
    }
    tx.fingerprint = transactionFingerprint(tx)
    ledger.transactions.push(tx)
    const annotation: Annotation = {
      txId: tx.txId,
      nature,
      categoryId,
      userNote: '',
      tags: [],
      classificationStatus: 'manual',
      confidenceTier: '人工',
      reason: '测试',
      ruleId: null,
      ruleVersion: null,
      manualLocked: true,
      revision: 1,
      updatedAt: '2026-01-01',
    }
    ledger.annotations.push(annotation)
  }
  add('2026-01-01', 'A', '1000', 'income', 'income-2')
  add('2026-01-01', 'A', '-40', 'expense', 'meals')
  add('2026-01-02', 'A', '-200', 'internal_transfer', null)
  add('2026-01-02', 'B', '200', 'internal_transfer', null)
  ledger.transactions[2].counterpartyName = '林示例'
  ledger.transactions[3].counterpartyName = '林示例'
  add('2026-01-02', 'B', '-30', 'expense', 'transport')
  add('2026-01-03', 'A', '-50', 'expense', 'meals')
  add('2026-01-03', 'A', '10', 'refund', 'meals')
  add('2026-01-04', 'A', '-100', 'asset_purchase', null)
  add('2026-01-04', 'A', '-5', 'unknown', null)
  add('2026-01-05', 'A', '-10', 'expense', null)
  ledger.links.push({
    linkId: 'refund-1',
    type: 'refund',
    txIds: ['tx-1', 'tx-6'],
    status: 'confirmed',
    revision: 1,
    createdAt: '2026-01-05',
  })
  ledger.batches = [
    {
      batchId: 'sample',
      fileHash: '0'.repeat(64),
      status: 'complete',
      count: ledger.transactions.length,
      duplicateCount: 0,
      suspectedCount: 0,
      skippedCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      schemaVersion: 1,
    },
  ]
  ledger.coverage = accounts.map((a) => ({
    coverageId: a.accountId,
    accountId: a.accountId,
    currency: 'CNY',
    startDate: '2026-01-01',
    endDate: '2026-01-05',
    confirmed: true,
    source: '虚构测试',
  }))
  return {
    ledger,
    filter: {
      from: '2026-01-01',
      to: '2026-01-05',
      accountIds: [],
      currency: 'CNY',
      nature: '',
      categoryId: '',
      merchant: '',
      search: '',
    },
  }
}
describe('精确金额与业务日期', () => {
  it('保留零、符号和币种精度，拒绝非法金额', () => {
    expect(parseMoney('0', 'CNY').minor).toBe('0')
    expect(parseMoney('(1,234.56)', 'CNY').minor).toBe('-123456')
    expect(parseMoney('￥1,200.00', 'CNY').minor).toBe('120000')
    expect(() => parseMoney('1.001', 'CNY')).toThrow('精度')
    expect(() => parseMoney('hello', 'CNY')).toThrow()
  })
  it('解析 1900/1904 序列并拒绝虚构闰日', () => {
    expect(parseBusinessDate(1)).toBe('1900-01-01')
    expect(parseBusinessDate(61)).toBe('1900-03-01')
    expect(parseBusinessDate(1, true)).toBe('1904-01-02')
    expect(() => parseBusinessDate(60)).toThrow()
    expect(parseBusinessDate('2024年2月29日')).toBe('2024-02-29')
    expect(() => parseBusinessDate('2025-02-29')).toThrow()
  })
})
describe('统一统计引擎', () => {
  it('十笔交易按金额正负号核算，跨账户互转保留两端', () => {
    const { ledger, filter } = sample()
    const a = aggregate(ledger, filter)
    expect(a.rows).toHaveLength(10)
    expect(a.inflow.toFixed(2)).toBe('1000.00')
    expect(a.outflow.toFixed(2)).toBe('225.00')
    expect(a.netFlow.toFixed(2)).toBe('775.00')
    expect(a.income.toFixed(2)).toBe('1000.00')
    expect(a.gross.toFixed(2)).toBe('225.00')
    expect(a.refund.toFixed(2)).toBe('10.00')
    expect(a.netExpense.toFixed(2)).toBe('225.00')
    expect(a.surplus.toFixed(2)).toBe('775.00')
    expect(a.savingsRate?.mul(100).toFixed(0)).toBe('78')
    expect(a.expenseCount).toBe(6)
    expect(a.excludedTransferCount).toBe(2)
    expect(a.unknownOutflow.toFixed(2)).toBe('115.00')
    expect(a.categories.get('meals')?.amount.toFixed(2)).toBe('80.00')
    expect(a.categories.get('transport')?.amount.toFixed(2)).toBe('30.00')
    expect(a.categories.get('uncategorized')?.amount.toFixed(2)).toBe('115.00')
    expect(a.confirmedDays).toBe(5)
    expect(a.dailyAverage?.toFixed(2)).toBe('45.00')
    expect(a.median?.toFixed(2)).toBe('30.00')
  })
  it('币种隔离、无收入比率为 N/A、未覆盖日为空', () => {
    const { ledger, filter } = sample()
    const usd = { ...ledger.transactions[0], txId: 'usd', currency: 'USD', amount: parseMoney('50', 'USD') }
    ledger.transactions.push(usd)
    expect(aggregate(ledger, filter).inflow.toFixed(2)).toBe('1000.00')
    filter.from = '2026-01-04'
    filter.to = '2026-01-06'
    const a = aggregate(ledger, filter)
    expect(a.savingsRate).toBeNull()
    expect(a.daily.find((x) => x.key === '2026-01-06')?.covered).toBe(false)
  })
  it('图表总额和明细口径一致', () => {
    const { ledger, filter } = sample()
    const a = aggregate(ledger, filter)
    const c13 = chartDataset('C13', a, ledger, filter)
    expect(c13.rows.reduce((s, x) => s + x.value, 0)).toBe(225)
    const c26 = chartDataset('C26', a, ledger, filter)
    expect(c26.rows.reduce((s, x) => s + x.value, 0)).toBe(6)
    const c06 = chartDataset('C06', a, ledger, filter)
    expect(c06.rows[0].label).toBe('2026-01（部分）')
    expect(c06.rows[0].value).toBe(775)
    expect(c06.rows[0].extra).toContain('统计 2026-01-01 至 2026-01-05')
    expect(p0Charts.length).toBeGreaterThan(30)
  })
  it('全部 P0 图表在固定合成账本下可生成数据或解释空状态', () => {
    const ledger = demoLedger()
    const filter: DateFilter = {
      from: '2026-01-01',
      to: '2026-12-31',
      accountIds: [],
      currency: 'CNY',
      nature: '',
      categoryId: '',
      merchant: '',
      search: '',
    }
    const data = aggregate(ledger, filter)
    for (const chart of p0Charts) {
      const result = chartDataset(chart.id, data, ledger, filter)
      expect(Boolean(result.option || result.reason), chart.id).toBe(true)
    }
  })
  it('余额图只合计同币种且同日可确定的账户余额', () => {
    const { ledger, filter } = sample()
    ledger.transactions[2].balance = parseMoney('760', 'CNY')
    ledger.transactions[3].balance = parseMoney('200', 'CNY')
    const usd = {
      ...ledger.transactions[3],
      txId: 'usd-balance',
      currency: 'USD',
      amount: parseMoney('10', 'USD'),
      balance: parseMoney('1000', 'USD'),
    }
    ledger.transactions.push(usd)
    const total = chartDataset('C37', aggregate(ledger, filter), ledger, filter)
    expect(total.rows.find((row) => row.label === '2026-01-02')?.value).toBe(960)
    ledger.transactions[3].balance = parseMoney('-20', 'CNY')
    const balances = chartDataset('C35', aggregate(ledger, filter), ledger, filter)
    expect(balances.rows.some((row) => row.value === -20)).toBe(true)
    ledger.coverage[1].confirmed = false
    expect(chartDataset('C37', aggregate(ledger, filter), ledger, filter).rows).toHaveLength(0)
  })
  it('同日缺少交易时间时用唯一余额链末端确定最新余额', () => {
    const { ledger, filter } = sample()
    ledger.transactions[0].balance = parseMoney('1000', 'CNY')
    ledger.transactions[1].balance = parseMoney('960', 'CNY')
    expect(latestBalanceTransaction([ledger.transactions[0], ledger.transactions[1]])?.txId).toBe('tx-1')
    expect(aggregate(ledger, filter).balances.find((x) => x.account.accountId === 'A')?.value?.minor).toBe(
      '96000',
    )
    ledger.transactions[1].balance = parseMoney('950', 'CNY')
    expect(latestBalanceTransaction([ledger.transactions[0], ledger.transactions[1]])).toBeNull()
  })
  it('无收入和不完整七日窗口不显示虚假零值', () => {
    const { ledger, filter } = sample()
    filter.from = '2026-01-04'
    expect(chartDataset('C08', aggregate(ledger, filter), ledger, filter).rows).toHaveLength(0)
    filter.from = '2026-01-01'
    expect(chartDataset('C09', aggregate(ledger, filter), ledger, filter).rows).toHaveLength(0)
    filter.to = '2026-01-07'
    for (const item of ledger.coverage) item.endDate = '2026-01-07'
    expect(chartDataset('C09', aggregate(ledger, filter), ledger, filter).rows).toHaveLength(1)
  })
})
describe('Excel 合同与去重', () => {
  it('完整卡号唯一识别归类，同银行同尾号不同卡号不误合并，默认名称为银行名+后四位', async () => {
    expect(defaultAccountDisplayName('兴业银行', '622908323242017598')).toBe('兴业银行7598')
    expect(defaultAccountDisplayName('招商银行', '6214833761628513')).toBe('招商银行8513')
    const { ledger } = sample()
    ledger.accounts = [
      {
        accountId: 'cib-1',
        bankName: '兴业银行',
        sourceAccountKeys: ['622908323242017598'],
        displayName: '兴业银行7598',
        accountType: 'bank',
        ownerType: 'self',
        active: true,
        createdAt: '2026-01-01',
      },
    ]
    expect(accountIdFor('兴业银行', '622908323242017598', ledger.accounts)).toBe('cib-1')
    expect(accountIdFor('兴业银行', '622908999999997598', ledger.accounts)).toBeNull()
    const first = await attachAccountDigests(
      buildImportPreview(
        [
          {
            sourceRow: 2,
            values: {
              记账日期: '2026-10-22',
              所属银行: '兴业银行',
              账户标识: '622908323242017598',
              币种: 'CNY',
              交易金额: '-1.50',
              交易后余额: '1930.51',
              交易摘要: '快捷支付',
            },
            original: { 账户标识: '622908323242017598' },
          },
        ],
        'h1',
        emptyLedger(),
      ),
      emptyLedger(),
    )
    expect(first.accounts[0]?.displayName).toBe('兴业银行7598')
    const cloudAccount = {
      ...first.accounts[0]!,
      sourceAccountKeys: first.accounts[0]!.sourceAccountKeys.map((k) =>
        k.startsWith('sha256:') ? k : k.slice(-4),
      ),
    }
    const cloudLedger = { ...emptyLedger(), accounts: [cloudAccount] }
    const sameCard = await attachAccountDigests(
      buildImportPreview(
        [
          {
            sourceRow: 2,
            values: {
              记账日期: '2026-10-23',
              所属银行: '兴业银行',
              账户标识: '622908323242017598',
              币种: 'CNY',
              交易金额: '-5.00',
              交易后余额: '1925.51',
              交易摘要: '快捷支付',
            },
            original: { 账户标识: '622908323242017598' },
          },
        ],
        'h2',
        cloudLedger,
      ),
      cloudLedger,
    )
    expect(sameCard.accounts).toHaveLength(0)
    expect(sameCard.rows[0]?.tx?.accountId).toBe(cloudAccount.accountId)
    const otherCardSameTail = await attachAccountDigests(
      buildImportPreview(
        [
          {
            sourceRow: 2,
            values: {
              记账日期: '2026-10-23',
              所属银行: '兴业银行',
              账户标识: '622908999999997598',
              币种: 'CNY',
              交易金额: '-5.00',
              交易后余额: '100.00',
              交易摘要: '快捷支付',
            },
            original: { 账户标识: '622908999999997598' },
          },
        ],
        'h3',
        cloudLedger,
      ),
      cloudLedger,
    )
    expect(otherCardSameTail.accounts).toHaveLength(1)
    expect(otherCardSameTail.rows[0]?.tx?.accountId).not.toBe(cloudAccount.accountId)
  })
  it('PDF 浏览器引擎 v2.4.2 账户识别与完整卡号归一化', () => {
    expect(normalizeOwnAccount('6229 0832 3242 0175 98')).toBe('622908323242017598')
    expect(normalizeOwnAccount('2026-10-09')).toBe('')
    expect(maskAgrees('6229****7598', '622908323242017598')).toBe(true)
    expect(maskAgrees('6214****7598', '622908323242017598')).toBe(false)
    const candidates = accountCandidates(
      '银行卡号：622908323242017598\n对方账号：6214833761628513\n账号：6229****7598',
    )
    expect(resolveAccount(candidates)).toEqual(['622908323242017598', 'detected'])
    expect(accountReportValue('622908323242017598')).toBe('尾号7598')
    // 平安银行多列双语居中布局（卡号/账号与数值不在同一视觉基线）
    const makeRow = (y: number, parts: [number, string][]) => {
      const glyphs = parts.flatMap(([startX, text]) =>
        [...text].map((c, idx) => ({ x0: startX + idx * 5, y0: y - 4, x1: startX + idx * 5 + 4.5, y1: y + 4, c })),
      )
      return { y, glyphs, text: parts.map(([, text]) => text).join(' ') }
    }
    const pinganMeta = [
      makeRow(158, [
        [44, '户名：'],
        [230, '卡号/账号：'],
        [430, '存款类型：'],
      ]),
      makeRow(163, [
        [120, '余震宇'],
        [295, '6230580220003625059'],
        [490, '活期'],
      ]),
      makeRow(170, [
        [44, 'Account Name:'],
        [230, 'A/C No:'],
        [430, 'Deposit Type:'],
      ]),
    ]
    expect(resolveAccount(accountCandidatesFromRows(pinganMeta))).toEqual([
      '6230580220003625059',
      'detected',
    ])
  })
  it('按银行和唯一尾号自动复用已有账户，拒绝同银行尾号冲突', () => {
    const { ledger } = sample()
    ledger.accounts[0].bankName = '中国银行'
    ledger.accounts[0].sourceAccountKeys = ['1234']
    expect(accountIdFor('中国银行股份有限公司', '00001234', ledger.accounts)).toBe('A')
    ledger.accounts.push({ ...ledger.accounts[0], accountId: 'C', sourceAccountKeys: ['99991234'] })
    expect(accountIdFor('中国银行', '00001234', ledger.accounts)).toBeNull()
    ledger.accounts.push({
      ...ledger.accounts[0],
      accountId: 'D',
      bankName: '中国工商银行',
      sourceAccountKeys: ['6222020000005678'],
    })
    expect(accountIdFor('工商银行', '6222****5678', ledger.accounts)).toBe('D')
  })
  it('按表头而非列号解析，保留账号前导零和原始字段', () => {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('交易总表')
    const headers = [...STANDARD_HEADERS].reverse()
    ws.addRow(headers)
    const fields: Record<string, unknown> = {
      记账日期: '2026-01-01',
      交易时间: '',
      所属银行: '虚构银行',
      账户标识: '00001234',
      币种: 'RMB',
      交易金额: '-12.30',
      交易后余额: 0,
      交易摘要: '原文Ａ',
      对手信息: '虚构商户',
      '对方账号/卡号': '00009999',
      核对状态: '待核对',
    }
    ws.addRow(headers.map((h) => fields[h] ?? ''))
    const p = parseWorkbook(wb, 'hash', emptyLedger())
    expect(p.rows).toHaveLength(1)
    expect(p.rows[0].status).toBe('new')
    expect(p.rows[0].tx?.amount.minor).toBe('-1230')
    expect(p.rows[0].tx?.balance?.minor).toBe('0')
    expect(p.rows[0].tx?.counterpartyIdentifier).toBe('00009999')
    expect(p.rows[0].tx?.summary).toBe('原文Ａ')
    expect(p.rows[0].tx?.transactionTime).toBeNull()
  })
  it('已入库重复交易自动跳过，同文件多条相同交易标记疑似', () => {
    const { ledger } = sample()
    ledger.transactions = []
    const t = { ...sample().ledger.transactions[0], amount: parseMoney('-12', 'CNY') }
    t.fingerprint = transactionFingerprint(t)
    const rows: PreviewRow[] = [1, 2].map((i) => ({
      sourceRow: i,
      status: 'new',
      tx: { ...t, txId: `copy-${i}` },
      original: {},
      decision: 'keep',
    }))
    matchImportRows(rows, ledger)
    expect(rows.map((x) => x.status)).toEqual(['new', 'suspected'])
    expect(rows[1].decision).toBe('pending')
    ledger.transactions.push(t)
    matchImportRows(rows, ledger)
    expect(rows.map((x) => x.status)).toEqual(['duplicate', 'suspected'])
    expect(rows.map((x) => x.decision)).toEqual(['skip', 'pending'])
    t.reference = 'unique-bank-ref'
    t.fingerprint = transactionFingerprint(t)
    const strongRows: PreviewRow[] = [1, 2].map((i) => ({
      sourceRow: i,
      status: 'new',
      tx: { ...t, txId: `strong-${i}` },
      original: {},
      decision: 'keep',
    }))
    matchImportRows(strongRows, { ...ledger, transactions: [] })
    expect(strongRows.map((x) => x.status)).toEqual(['new', 'suspected'])
    expect(strongRows[1].decision).toBe('pending')
  })
})
describe('备份', () => {
  it('验证结构与引用，保留统计结果', async () => {
    const { ledger, filter } = sample()
    const input = JSON.parse(await backupBlob(ledger).text())
    const restored = validateBackup(input)
    expect(aggregate(restored, filter).netExpense.toFixed(2)).toBe('225.00')
    input.transactions[0].accountId = 'missing'
    expect(() => validateBackup(input)).toThrow('引用')
    input.transactions[0].accountId = 'A'
    input.transactions[0].amount.currency = 'USD'
    expect(() => validateBackup(input)).toThrow('币种')
    input.transactions[0].amount.currency = 'CNY'
    input.settings.currency = 'JPY'
    expect(validateBackup(input).settings.currency).toBe('JPY')
  })
})
describe('标准 XLSX 导出', () => {
  it('保持 21 列、账户标识和金额往返', async () => {
    const { ledger } = sample()
    const blob = await exportStandardXlsx(ledger.transactions, ledger.accounts)
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(await blob.arrayBuffer())
    const sheet = workbook.getWorksheet('交易总表')!
    expect(sheet.getRow(1).getCell(19).text).toBe('原始凭证定位')
    expect(sheet.getRow(1).getCell(20).text).toBe('核对状态')
    expect(sheet.getRow(1).getCell(21).text).toBe('核对说明')
    expect(sheet.getRow(2).getCell(4).text).toBe('DEMO-A')
    const imported = parseWorkbook(workbook, 'new-hash', emptyLedger())
    expect(imported.rows).toHaveLength(10)
    expect(imported.rows[1].tx?.amount.minor).toBe('-4000')
  })
})
describe('关联与余额核对', () => {
  it('仅排除明确本人姓名的交易，保留同额的真实收入', () => {
    const { ledger, filter } = sample()
    ledger.annotations[2].nature = 'unknown'
    ledger.annotations[3].nature = 'unknown'
    ledger.transactions[2].counterpartyName = '收款人：林示例 (尾号1234)'
    ledger.transactions[3].counterpartyName = '余朝门'
    expect([...internalTransferIds(ledger)]).toEqual(['tx-2'])
    expect(aggregate(ledger, filter).inflow.toFixed(2)).toBe('1200.00')
    ledger.transactions.push({ ...ledger.transactions[3], txId: 'competing' })
    expect([...internalTransferIds(ledger)]).toEqual(['tx-2'])
    ledger.transactions[2].counterpartyName = '林示例商店'
    expect(internalTransferIds(ledger).size).toBe(0)
  })
  it('相同金额和自有账户线索只产生候选，不自动剔除收入', () => {
    const { ledger } = sample()
    ledger.annotations[2].nature = 'unknown'
    ledger.annotations[3].nature = 'unknown'
    ledger.transactions[2].counterpartyName = '虚构对手'
    ledger.transactions[3].counterpartyName = '虚构对手'
    ledger.transactions[2].summary = '本人储蓄转出'
    expect(internalTransferIds(ledger).size).toBe(0)
    ledger.annotations[2].nature = 'internal_transfer'
    ledger.annotations[3].nature = 'internal_transfer'
    ledger.links.push({
      linkId: 'old-transfer',
      type: 'transfer',
      txIds: ['tx-2', 'tx-3'],
      status: 'confirmed',
      revision: 1,
      createdAt: '2026-01-03',
    })
    expect(internalTransferIds(ledger).size).toBe(0)
    ledger.transactions.push({ ...ledger.transactions[3], txId: 'competing' })
    expect(internalTransferIds(ledger).size).toBe(0)
  })
  it('只有额外自有账户证据才提出互转候选', () => {
    const { ledger } = sample()
    expect(transferCandidates(ledger)).toHaveLength(0)
    ledger.transactions[2].summary = '本人储蓄转出'
    const candidates = transferCandidates(ledger)
    expect(candidates).toHaveLength(1)
    expect(candidates[0].from.accountId).toBe('A')
    expect(candidates[0].to.accountId).toBe('B')
  })
  it('部分退款和余额差异保持可核对', () => {
    const { ledger } = sample()
    ledger.links = []
    ledger.transactions[1].counterpartyName = '特定餐饮商户'
    ledger.transactions[6].summary = '快捷退款'
    ledger.transactions[6].counterpartyName = ledger.transactions[1].counterpartyName
    expect(refundCandidates(ledger).some((x) => x.refund.txId === 'tx-6')).toBe(true)
    ledger.transactions[0].balance = parseMoney('1000', 'CNY')
    ledger.transactions[1].balance = parseMoney('959', 'CNY')
    const check = balanceChecks(ledger).find((x) => x.currentId === 'tx-1')
    expect(check?.status).toBe('insufficient')
    ledger.transactions[0].transactionTime = '09:00:00'
    ledger.transactions[1].transactionTime = '10:00:00'
    expect(balanceChecks(ledger).find((x) => x.currentId === 'tx-1')?.difference).toBe('-1')
  })
})
