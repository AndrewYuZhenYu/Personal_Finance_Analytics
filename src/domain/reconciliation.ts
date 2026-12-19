import { getRefundState } from './refunds'
import { deriveTransactionFacts } from './transactionFacts'
import { addDays, daysBetween } from './dates'
import { normalizeAccountKey } from './import'
import { moneyDecimal } from './money'
import Decimal from 'decimal.js'
import type { Ledger, Transaction } from './types'

export type TransferCandidate = { from: Transaction; to: Transaction; reasons: string[]; score: number }
export type RefundCandidate = { expense: Transaction; refund: Transaction; reasons: string[] }
export type BalanceCheck = {
  accountId: string
  currency: string
  previousId: string
  currentId: string
  status: 'pass' | 'difference' | 'insufficient'
  difference: string
  reason: string
}
export function transferCandidates(ledger: Ledger): TransferCandidate[] {
  const accounts = new Map(ledger.accounts.filter((a) => a.ownerType === 'self').map((a) => [a.accountId, a]))
  const linked = new Set(
    ledger.links.filter((l) => l.status === 'confirmed' && l.type === 'transfer').flatMap((l) => l.txIds),
  )
  const out: TransferCandidate[] = []
  const incoming = new Map<string, Transaction[]>()
  const key = (tx: Transaction) => `${tx.currency}|${tx.amount.minor}|${tx.bookingDate}`
  for (const tx of ledger.transactions) {
    if (!accounts.has(tx.accountId) || linked.has(tx.txId) || moneyDecimal(tx.amount).lte(0)) continue
    const k = key(tx)
    const list = incoming.get(k) ?? []
    list.push(tx)
    incoming.set(k, list)
  }
  for (const from of ledger.transactions) {
    if (!accounts.has(from.accountId) || linked.has(from.txId) || moneyDecimal(from.amount).gte(0)) continue
    const positiveMinor = new Decimal(from.amount.minor).negated().toFixed(0)
    const candidates = [
      addDays(from.bookingDate, -1),
      from.bookingDate,
      addDays(from.bookingDate, 1),
    ].flatMap((date) => incoming.get(`${from.currency}|${positiveMinor}|${date}`) ?? [])
    for (const to of candidates) {
      if (
        from.txId === to.txId ||
        from.accountId === to.accountId ||
        !accounts.has(to.accountId) ||
        linked.has(to.txId) ||
        from.currency !== to.currency ||
        moneyDecimal(to.amount).lte(0) ||
        !moneyDecimal(from.amount).negated().eq(moneyDecimal(to.amount))
      )
        continue
      const gap = Math.abs(daysBetween(from.bookingDate, to.bookingDate))
      if (gap > 1) continue
      const toAccount = accounts.get(to.accountId)!,
        fromAccount = accounts.get(from.accountId)!
      const identifiers = [
        ...toAccount.sourceAccountKeys.filter((x) => !x.startsWith('sha256:')),
        toAccount.displayName,
      ].filter(Boolean)
      const reverse = [
        ...fromAccount.sourceAccountKeys.filter((x) => !x.startsWith('sha256:')),
        fromAccount.displayName,
      ].filter(Boolean)
      const source = [from.counterpartyIdentifier, from.counterpartyName, from.summary].join(' ')
      const target = [to.counterpartyIdentifier, to.counterpartyName, to.summary].join(' ')
      const sourceId = normalizeAccountKey(from.counterpartyIdentifier)
      const targetId = normalizeAccountKey(to.counterpartyIdentifier)
      const matched =
        identifiers.some((x) => x.length >= 4 && (source.includes(x) || (sourceId && sourceId === normalizeAccountKey(x)))) ||
        reverse.some((x) => x.length >= 4 && (target.includes(x) || (targetId && targetId === normalizeAccountKey(x))))
      const selfHint = /本人|自己|同名|自有|储蓄转/.test(source + target)
      if (!matched && !selfHint) continue
      const reasons = [
        `同币种、相反方向且金额相等：${moneyDecimal(to.amount).toString()}`,
        `日期相差 ${gap} 天`,
        matched ? '对手标识或账户别名匹配' : '摘要含自有账户线索',
      ]
      out.push({ from, to, reasons, score: (matched ? 3 : 1) + (gap === 0 ? 1 : 0) })
    }
  }
  return out.sort((a, b) => b.score - a.score)
}
export function internalTransferIds(ledger: Ledger): Set<string> {
  const annotations = new Map(ledger.annotations.map((a) => [a.txId, a]))
  return new Set(
    ledger.transactions
      .filter(
        (tx) => deriveTransactionFacts(tx, ledger.settings.ownerName, annotations.get(tx.txId)).ownTransfer,
      )
      .map((tx) => tx.txId),
  )
}
export function refundCandidates(ledger: Ledger): RefundCandidate[] {
  return getRefundState(ledger)
    .candidates.filter((c) => c.purchases.length === 1)
    .map((c) => ({ expense: c.purchases[0]!, refund: c.refund, reasons: c.evidence }))
}
export function balanceChecks(ledger: Ledger): BalanceCheck[] {
  const groups = new Map<string, Transaction[]>()
  for (const tx of ledger.transactions) {
    const key = `${tx.accountId}/${tx.currency}`
    const list = groups.get(key) ?? []
    list.push(tx)
    groups.set(key, list)
  }
  const result: BalanceCheck[] = []
  for (const list of groups.values()) {
    list.sort(
      (a, b) =>
        a.bookingDate.localeCompare(b.bookingDate) ||
        (a.transactionTime ?? '').localeCompare(b.transactionTime ?? ''),
    )
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1],
        current = list[i],
        base = {
          accountId: prev.accountId,
          currency: prev.currency,
          previousId: prev.txId,
          currentId: current.txId,
        }
      const covered = ledger.coverage.some(
        (c) =>
          c.confirmed &&
          c.accountId === prev.accountId &&
          c.currency === prev.currency &&
          c.startDate <= prev.bookingDate &&
          c.endDate >= current.bookingDate,
      )
      if (
        !prev.balance ||
        !current.balance ||
        !covered ||
        (prev.bookingDate === current.bookingDate &&
          (!prev.transactionTime ||
            !current.transactionTime ||
            prev.transactionTime === current.transactionTime))
      ) {
        result.push({
          ...base,
          status: 'insufficient',
          difference: '0',
          reason: '余额、顺序或连续覆盖证据不足',
        })
        continue
      }
      const diff = moneyDecimal(current.balance)
        .minus(moneyDecimal(prev.balance))
        .minus(moneyDecimal(current.amount))
      result.push({
        ...base,
        status: diff.eq(0) ? 'pass' : 'difference',
        difference: diff.toString(),
        reason: diff.eq(0) ? '余额链相符' : '余额差异，未自动修正',
      })
    }
  }
  return result
}
