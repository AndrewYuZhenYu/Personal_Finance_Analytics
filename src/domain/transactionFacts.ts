import { moneyDecimal } from './money'
import type { Annotation, Category, Transaction } from './types'

const normalizeName = (value: string) => value.normalize('NFKC').replace(/\s+/g,'').trim()
export function isOwnTransfer(tx: Transaction, ownerName = ''): boolean {
  const owner = normalizeName(ownerName)
  if (!owner) return false
  const name = normalizeName(tx.counterpartyName)
    .replace(/^(?:收款人|付款人|对手户名|对方户名|户名)\s*[:：]?\s*/, '')
  if (name === owner) return true
  if (!name.startsWith(owner)) return false
  const suffix = name.slice(owner.length)
  return /^(?:[(:·-]?(?:尾号|账号|卡号)[:：]?[0-9Xx*＊-]{4,30}[)]?|\([0-9Xx*＊-]{4,30}\))$/.test(suffix)
}
export function deriveTransactionFacts(tx: Transaction, ownerName = '') {
  const amount = moneyDecimal(tx.amount)
  const direction = amount.gt(0) ? 'inflow' : amount.lt(0) ? 'outflow' : 'zero'
  const ownTransfer = isOwnTransfer(tx, ownerName)
  return { direction, ownTransfer, included: !ownTransfer && direction !== 'zero' }
}
export function effectiveExpenseCategory(tx: Transaction, annotation: Annotation | undefined, dictionary: Category[], ownerName = ''): string {
  const facts = deriveTransactionFacts(tx, ownerName)
  if (!facts.included || facts.direction !== 'outflow') return 'uncategorized'
  // Archived categories remain valid for historical transactions.
  return dictionary.find(c => c.categoryId === annotation?.categoryId && c.kind === 'expense')?.categoryId ?? 'uncategorized'
}
export function needsExpenseCategory(tx: Transaction, annotation: Annotation | undefined, dictionary: Category[], ownerName = ''): boolean {
  const facts = deriveTransactionFacts(tx, ownerName)
  return facts.included && facts.direction === 'outflow' && effectiveExpenseCategory(tx, annotation, dictionary, ownerName) === 'uncategorized'
}

export function summarizeOwnTransfers(transactions: Transaction[], ownerName = '', currency = '') {
  const rows = transactions.filter(tx => (!currency || tx.currency === currency) && isOwnTransfer(tx,ownerName))
  const inflowRows = rows.filter(tx => moneyDecimal(tx.amount).gt(0))
  const outflowRows = rows.filter(tx => moneyDecimal(tx.amount).lt(0))
  return {
    rows,
    count:rows.length,
    inflowCount:inflowRows.length,
    outflowCount:outflowRows.length,
    inflow:inflowRows.reduce((sum,tx)=>sum.plus(moneyDecimal(tx.amount)),moneyDecimal(null)),
    outflow:outflowRows.reduce((sum,tx)=>sum.plus(moneyDecimal(tx.amount).abs()),moneyDecimal(null)),
  }
}
export function transactionCategoryLabel(tx: Transaction, annotation: Annotation | undefined, dictionary: Category[], ownerName = ''): string {
  const facts = deriveTransactionFacts(tx,ownerName)
  if (facts.ownTransfer) return '个人资产调整（本人互转）'
  if (facts.direction === 'inflow') return '入账（无需支出分类）'
  if (facts.direction === 'zero') return '零金额（不计收支）'
  const category = effectiveExpenseCategory(tx,annotation,dictionary,ownerName)
  return category === 'uncategorized' ? '待分类' : dictionary.find(item=>item.categoryId === category)?.name ?? '待分类'
}
