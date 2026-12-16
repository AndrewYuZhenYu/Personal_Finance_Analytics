import { moneyDecimal } from './money'
import type { Transaction } from './types'

// A statement may omit times while still providing the balance after each row.
// A unique balance-chain endpoint identifies the last row of that day.
export function latestBalanceTransaction(rows: Transaction[]): Transaction | null {
  const hits = rows.filter((row) => row.balance)
  if (hits.length === 1) return hits[0]
  if (!hits.length) return null
  if (hits.every((row) => row.transactionTime)) {
    const ordered = [...hits].sort((a, b) => b.transactionTime!.localeCompare(a.transactionTime!))
    if (ordered[0].transactionTime !== ordered[1].transactionTime) return ordered[0]
  }
  const canFollow = (row: Transaction, next: Transaction) => row !== next &&
    !(row.transactionTime && next.transactionTime && row.transactionTime > next.transactionTime) &&
    moneyDecimal(next.balance).eq(moneyDecimal(row.balance).plus(moneyDecimal(next.amount)))
  const starts = hits.filter(row => !hits.some(previous => canFollow(previous, row)))
  if (starts.length !== 1) return null
  const visited = new Set<string>(), ordered: Transaction[] = []
  let current: Transaction | undefined = starts[0]
  while (current) {
    visited.add(current.txId); ordered.push(current)
    const successors: Transaction[] = hits.filter(next => !visited.has(next.txId) && canFollow(current!, next))
    if (successors.length > 1) return null
    current = successors[0]
  }
  return ordered.length === hits.length ? ordered.at(-1)! : null
}
