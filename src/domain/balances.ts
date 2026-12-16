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
  const endpoints = hits.filter((row) =>
    !hits.some((next) =>
      next !== row &&
      moneyDecimal(next.balance).eq(moneyDecimal(row.balance).plus(moneyDecimal(next.amount))),
    ),
  )
  return endpoints.length === 1 ? endpoints[0] : null
}
