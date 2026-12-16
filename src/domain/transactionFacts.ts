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
