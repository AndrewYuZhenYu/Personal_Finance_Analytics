import Decimal from 'decimal.js'
import { datesBetween, monthKey, weekKey, yearKey } from './dates'
import { moneyDecimal } from './money'
import { parentCategory } from './categories'
import type { Annotation, Category, Coverage, DateFilter, Ledger, Transaction } from './types'

export type Joined = { tx: Transaction; annotation: Annotation | undefined }
export type Bucket = {
  key: string
  inflow: Decimal
  outflow: Decimal
  income: Decimal
  gross: Decimal
  refund: Decimal
  net: Decimal
  count: number
  expenseCount: number
  covered: boolean
}
const zero = () => new Decimal(0)
const bucket = (key: string): Bucket => ({
  key,
  inflow: zero(),
  outflow: zero(),
  income: zero(),
  gross: zero(),
  refund: zero(),
  net: zero(),
  count: 0,
  expenseCount: 0,
  covered: false,
})
export function selected(ledger: Ledger, filter: DateFilter): Joined[] {
  const annotations = new Map(ledger.annotations.map((a) => [a.txId, a]))
  return ledger.transactions
    .filter((tx) => {
      const a = annotations.get(tx.txId)
      if ((filter.from && tx.bookingDate < filter.from) || (filter.to && tx.bookingDate > filter.to))
        return false
      if (filter.currency && tx.currency !== filter.currency) return false
      if (filter.accountIds.length && !filter.accountIds.includes(tx.accountId)) return false
      if (filter.nature && a?.nature !== filter.nature) return false
      if (
        filter.categoryId &&
        a?.categoryId !== filter.categoryId &&
        parentCategory(a?.categoryId ?? null, ledger.categories) !== filter.categoryId
      )
        return false
      if (filter.merchant && tx.counterpartyName !== filter.merchant) return false
      const query = filter.search.trim().toLowerCase()
      if (
        query &&
        ![tx.summary, tx.counterpartyName, tx.reference, a?.userNote ?? ''].some((s) =>
          s.toLowerCase().includes(query),
        )
      )
        return false
      return true
    })
    .map((tx) => ({ tx, annotation: annotations.get(tx.txId) }))
}
function isCovered(date: string, coverage: Coverage[], accountIds: string[], currency: string): boolean {
  if (!accountIds.length) return false
  return accountIds.every((id) =>
    coverage.some(
      (c) =>
        c.confirmed &&
        c.accountId === id &&
        c.currency === currency &&
        date >= c.startDate &&
        date <= c.endDate,
    ),
  )
}
export function aggregate(ledger: Ledger, filter: DateFilter) {
  const rows = selected(ledger, filter)
  const daily = new Map<string, Bucket>(),
    monthly = new Map<string, Bucket>(),
    weekly = new Map<string, Bucket>(),
    yearly = new Map<string, Bucket>()
  const categories = new Map<string, { amount: Decimal; count: number }>()
  const subcategories = new Map<string, { amount: Decimal; count: number }>()
  const merchants = new Map<string, { amount: Decimal; count: number }>()
  const banks = new Map<string, { inflow: Decimal; outflow: Decimal; expense: Decimal; count: number }>()
  const accountFlows = new Map<
    string,
    { inflow: Decimal; outflow: Decimal; expense: Decimal; count: number }
  >()
  const revenueSources = new Map<string, Decimal>()
  const expenseAmounts: Decimal[] = []
  let inflow = zero(),
    outflow = zero(),
    income = zero(),
    gross = zero(),
    refund = zero(),
    unknownOutflow = zero(),
    pendingCount = 0,
    expenseCount = 0,
    refundCount = 0,
    unknownCount = 0
  const accounts = new Map(ledger.accounts.map((a) => [a.accountId, a]))
  const confirmedRefunds = new Set(
    ledger.links
      .filter((l) => l.status === 'confirmed' && l.type === 'refund')
      .flatMap((l) => l.txIds.slice(1)),
  )
  for (const { tx, annotation } of rows) {
    const amount = moneyDecimal(tx.amount),
      abs = amount.abs(),
      nature = annotation?.nature ?? 'unknown'
    const dimensions = [
      [daily, tx.bookingDate],
      [weekly, weekKey(tx.bookingDate)],
      [monthly, monthKey(tx.bookingDate)],
      [yearly, yearKey(tx.bookingDate)],
    ] as const
    const buckets = dimensions.map(([map, key]) => {
      let b = map.get(key)
      if (!b) {
        b = bucket(key)
        map.set(key, b)
      }
      return b
    })
    const account = accounts.get(tx.accountId)
    const bankKey = account?.bankName ?? '未知银行'
    for (const [key, map] of [
      [bankKey, banks],
      [tx.accountId, accountFlows],
    ] as const) {
      let item = map.get(key)
      if (!item) {
        item = { inflow: zero(), outflow: zero(), expense: zero(), count: 0 }
        map.set(key, item)
      }
      item.count++
      if (amount.gte(0)) item.inflow = item.inflow.plus(amount)
      else item.outflow = item.outflow.plus(abs)
      if ((nature === 'expense' || nature === 'fee_or_interest_expense') && annotation?.categoryId && amount.lt(0))
        item.expense = item.expense.plus(abs)
    }
    if (amount.gte(0)) {
      inflow = inflow.plus(amount)
      for (const b of buckets) b.inflow = b.inflow.plus(amount)
    } else {
      outflow = outflow.plus(abs)
      for (const b of buckets) b.outflow = b.outflow.plus(abs)
    }
    for (const b of buckets) b.count++
    if (nature === 'income' || nature === 'investment_gain') {
      income = income.plus(amount)
      for (const b of buckets) b.income = b.income.plus(amount)
      const cat = annotation?.categoryId ?? '未分类收入'
      revenueSources.set(cat, (revenueSources.get(cat) ?? zero()).plus(amount))
    }
    if ((nature === 'expense' || nature === 'fee_or_interest_expense') && annotation?.categoryId && amount.lt(0)) {
      gross = gross.plus(abs)
      expenseCount++
      expenseAmounts.push(abs)
      for (const b of buckets) {
        b.gross = b.gross.plus(abs)
        b.expenseCount++
      }
      const sub = annotation?.categoryId ?? 'uncategorized',
        parent = parentCategory(sub, ledger.categories)
      for (const [key, map] of [
        [sub, subcategories],
        [parent, categories],
      ] as const) {
        const current = map.get(key) ?? { amount: zero(), count: 0 }
        current.amount = current.amount.plus(abs)
        current.count++
        map.set(key, current)
      }
      const merchant = annotation?.merchantKey || tx.counterpartyName.trim() || '未知商户'
      const current = merchants.get(merchant) ?? { amount: zero(), count: 0 }
      current.amount = current.amount.plus(abs)
      current.count++
      merchants.set(merchant, current)
    }
    if (nature === 'refund' && amount.gt(0) && confirmedRefunds.has(tx.txId)) {
      refund = refund.plus(amount)
      refundCount++
      for (const b of buckets) b.refund = b.refund.plus(amount)
    }
    if (nature === 'unknown') {
      unknownCount++
    }
    if (amount.lt(0) && (nature === 'unknown' || ((nature === 'expense' || nature === 'fee_or_interest_expense') && !annotation?.categoryId))) {
      unknownOutflow = unknownOutflow.plus(abs)
      pendingCount++
    }
  }
  const keys = Array.from(daily.keys()).sort()
  const from = filter.from || keys[0] || '',
    to = filter.to || keys.at(-1) || ''
  const chosenAccountIds = filter.accountIds.length
    ? filter.accountIds
    : ledger.accounts
        .filter(
          (a) =>
            a.active &&
            (ledger.transactions.some((t) => t.accountId === a.accountId && t.currency === filter.currency) ||
              ledger.coverage.some((c) => c.accountId === a.accountId && c.currency === filter.currency)),
        )
        .map((a) => a.accountId)
  if (from && to)
    for (const date of datesBetween(from, to)) {
      let b = daily.get(date)
      if (!b) {
        b = bucket(date)
        daily.set(date, b)
      }
      b.covered = isCovered(date, ledger.coverage, chosenAccountIds, filter.currency)
    }
  const orderedDaily = [...daily.values()].sort((a, b) => a.key.localeCompare(b.key))
  for (const b of [...orderedDaily, ...weekly.values(), ...monthly.values(), ...yearly.values()])
    b.net = b.gross.minus(b.refund)
  const confirmedDays = orderedDaily.filter((b) => b.covered).length
  const sortedAmounts = expenseAmounts.sort((a, b) => a.comparedTo(b))
  const median = sortedAmounts.length
    ? sortedAmounts.length % 2
      ? sortedAmounts[(sortedAmounts.length - 1) / 2]
      : sortedAmounts[sortedAmounts.length / 2 - 1].plus(sortedAmounts[sortedAmounts.length / 2]).div(2)
    : null
  const balances = ledger.accounts
    .filter((a) => chosenAccountIds.includes(a.accountId))
    .map((a) => {
      const candidates = ledger.transactions
        .filter(
          (t) =>
            t.accountId === a.accountId &&
            t.currency === filter.currency &&
            t.balance &&
            (!filter.to || t.bookingDate <= filter.to),
        )
        .sort(
          (x, y) =>
            y.bookingDate.localeCompare(x.bookingDate) ||
            (y.transactionTime ?? '').localeCompare(x.transactionTime ?? ''),
        )
      const last = candidates[0]
      const ambiguous = Boolean(
        last &&
        candidates[1] &&
        last.bookingDate === candidates[1].bookingDate &&
        (!last.transactionTime ||
          !candidates[1].transactionTime ||
          last.transactionTime === candidates[1].transactionTime),
      )
      return {
        account: a,
        value: ambiguous ? null : (last?.balance ?? null),
        date: last?.bookingDate ?? null,
        ambiguous,
      }
    })
  return {
    rows,
    inflow,
    outflow,
    netFlow: inflow.minus(outflow),
    income,
    gross,
    refund,
    netExpense: gross.minus(refund),
    surplus: income.minus(gross).plus(refund),
    savingsRate: income.gt(0) ? income.minus(gross).plus(refund).div(income) : null,
    unknownOutflow,
    pendingCount,
    unknownCount,
    expenseCount,
    refundCount,
    averageTicket: expenseCount ? gross.div(expenseCount) : null,
    median,
    dailyAverage: confirmedDays ? gross.minus(refund).div(confirmedDays) : null,
    confirmedDays,
    daily: orderedDaily,
    weekly: [...weekly.values()].sort((a, b) => a.key.localeCompare(b.key)),
    monthly: [...monthly.values()].sort((a, b) => a.key.localeCompare(b.key)),
    yearly: [...yearly.values()].sort((a, b) => a.key.localeCompare(b.key)),
    categories,
    subcategories,
    merchants,
    banks,
    accountFlows,
    revenueSources,
    balances,
  }
}
export type Analytics = ReturnType<typeof aggregate>
export function categoryLabel(id: string, categories: Category[]): string {
  return categories.find((c) => c.categoryId === id)?.name ?? id
}
