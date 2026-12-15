import { parseBusinessDate } from './dates'
import { parseMoney, moneyDecimal, currencyScale } from './money'
import { SCHEMA_VERSION, type Ledger, type Transaction } from './types'
import { STANDARD_HEADERS } from './import'

export function validateBackup(input: unknown): Ledger {
  if (!input || typeof input !== 'object') throw new Error('备份不是 JSON 对象')
  const obj = input as Record<string, unknown>
  if (obj.schemaVersion !== SCHEMA_VERSION) throw new Error(`不支持备份版本：${String(obj.schemaVersion)}`)
  for (const key of [
    'accounts',
    'transactions',
    'annotations',
    'categories',
    'rules',
    'links',
    'batches',
    'coverage',
    'corrections',
  ])
    if (!Array.isArray(obj[key])) throw new Error(`备份缺少 ${key}`)
  const ledger = obj as Ledger
  if (
    !ledger.settings ||
    !['light', 'dark'].includes(ledger.settings.theme) ||
    typeof ledger.settings.privacy !== 'boolean' ||
    currencyScale[ledger.settings.currency] === undefined
  )
    throw new Error('备份设置结构无效')
  const unique = (values: string[], label: string) => {
    if (values.some((value) => typeof value !== 'string' || !value) || new Set(values).size !== values.length)
      throw new Error(`${label} ID 缺失或重复`)
  }
  unique(
    ledger.accounts.map((account) => account.accountId),
    '账户',
  )
  unique(
    ledger.categories.map((category) => category.categoryId),
    '分类',
  )
  unique(
    ledger.batches.map((batch) => batch.batchId),
    '批次',
  )
  const ids = new Set(ledger.accounts.map((a) => a.accountId))
  const categoryIds = new Set(ledger.categories.map((category) => category.categoryId))
  const txIds = new Set<string>()
  for (const tx of ledger.transactions) {
    if (!tx.txId || txIds.has(tx.txId) || !ids.has(tx.accountId))
      throw new Error('交易 ID 重复或账户引用无效')
    txIds.add(tx.txId)
    parseBusinessDate(tx.bookingDate)
    if (
      !tx.amount ||
      tx.amount.currency !== tx.currency ||
      tx.amount.scale !== currencyScale[tx.currency] ||
      (tx.balance && (tx.balance.currency !== tx.currency || tx.balance.scale !== currencyScale[tx.currency]))
    )
      throw new Error('交易金额的币种或精度无效')
    if (parseMoney(moneyDecimal(tx.amount).toString(), tx.currency).minor !== tx.amount.minor)
      throw new Error('金额结构无效')
    if (tx.balance && parseMoney(moneyDecimal(tx.balance).toString(), tx.currency).minor !== tx.balance.minor)
      throw new Error('余额结构无效')
  }
  unique(
    ledger.annotations.map((annotation) => annotation.txId),
    '交易分类',
  )
  for (const annotation of ledger.annotations) {
    if (!txIds.has(annotation.txId)) throw new Error('分类引用了不存在的交易')
    if (annotation.categoryId && !categoryIds.has(annotation.categoryId))
      throw new Error('分类 ID 引用了不存在的类别')
    if (!Number.isSafeInteger(annotation.revision) || annotation.revision < 1)
      throw new Error('分类修订版本无效')
  }
  unique(
    ledger.links.map((link) => link.linkId),
    '关联',
  )
  for (const link of ledger.links)
    if (link.txIds.some((id) => !txIds.has(id))) throw new Error('关联引用了不存在的交易')
  for (const item of ledger.coverage) {
    if (!ids.has(item.accountId) || currencyScale[item.currency] === undefined)
      throw new Error('覆盖区间账户或币种无效')
    parseBusinessDate(item.startDate)
    parseBusinessDate(item.endDate)
    if (item.startDate > item.endDate) throw new Error('覆盖区间首末日期颠倒')
  }
  for (const item of ledger.corrections)
    if (!txIds.has(item.txId)) throw new Error('更正记录引用了不存在的交易')
  return ledger
}
export function backupBlob(ledger: Ledger): Blob {
  return new Blob([JSON.stringify(ledger, null, 2)], { type: 'application/json' })
}
export function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
export function safeCell(value: string): string {
  return /^[\s]*[=+\-@\t\r]/.test(value) ? `'${value}` : value
}
export function exportCsv(transactions: Transaction[]): Blob {
  const headers = [
    '记账日期',
    '交易时间',
    '账户ID',
    '币种',
    '交易金额',
    '交易后余额',
    '摘要',
    '对手信息',
    '交易参考号',
  ]
  const quote = (v: string) => `"${safeCell(v).replace(/"/g, '""')}"`
  const rows = transactions.map((tx) =>
    [
      tx.bookingDate,
      tx.transactionTime ?? '',
      tx.accountId,
      tx.currency,
      moneyDecimal(tx.amount).toString(),
      tx.balance ? moneyDecimal(tx.balance).toString() : '',
      tx.summary,
      tx.counterpartyName,
      tx.reference,
    ]
      .map(quote)
      .join(','),
  )
  return new Blob(['\uFEFF', headers.map(quote).join(','), '\n', rows.join('\n')], {
    type: 'text/csv;charset=utf-8',
  })
}
export async function exportStandardXlsx(
  transactions: Transaction[],
  accounts: Ledger['accounts'],
): Promise<Blob> {
  const ExcelJS = (await import('exceljs')).default
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('交易总表')
  sheet.addRow([...STANDARD_HEADERS])
  const excelMoney = (v: Transaction['amount']) => {
    const text = moneyDecimal(v).toString()
    return text.replace(/[^0-9]/g, '').length > 15 ? text : Number(text)
  }
  for (const tx of transactions) {
    const account = accounts.find((a) => a.accountId === tx.accountId)
    sheet.addRow([
      tx.bookingDate,
      tx.transactionTime ?? '',
      safeCell(account?.bankName ?? ''),
      safeCell(account?.sourceAccountKeys[0] ?? ''),
      tx.currency,
      excelMoney(tx.amount),
      tx.balance ? excelMoney(tx.balance) : null,
      safeCell(tx.summary),
      safeCell(tx.counterpartyName),
      safeCell(tx.counterpartyIdentifier),
      safeCell(tx.counterpartyBank),
      safeCell(tx.reference),
      safeCell(tx.channel),
      safeCell(tx.sourceRemark),
      safeCell(tx.sourceDateTimeText),
      safeCell(tx.legacyCounterparty),
      safeCell(tx.extraFields),
      safeCell(tx.rawColumns),
      safeCell(tx.provenance),
      safeCell(tx.sourceReviewStatus),
      safeCell(tx.sourceReviewNote),
    ])
  }
  for (const c of [16, 17, 18]) sheet.getColumn(c).hidden = true
  const buffer = await workbook.xlsx.writeBuffer()
  return new Blob([buffer as ArrayBuffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  })
}
