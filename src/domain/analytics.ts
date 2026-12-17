import { deriveTransactionFacts, effectiveExpenseCategory, needsExpenseCategory, summarizeOwnTransfers } from './transactionFacts'
import Decimal from 'decimal.js'
import { datesBetween, daysBetween, monthKey, weekKey, yearKey } from './dates'
import { moneyDecimal } from './money'
import { parentCategory } from './categories'
import { latestBalanceTransaction } from './balances'
import { internalTransferIds } from './reconciliation'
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
  excludedCount: number
  excludedInflow: Decimal
  excludedOutflow: Decimal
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
  excludedCount: 0,
  excludedInflow: zero(),
  excludedOutflow: zero(),
  covered: false,
})
export function selected(ledger: Ledger, filter: DateFilter, local = false): Joined[] {
  if (filter.from && filter.to && filter.from > filter.to) return []
  const annotations = new Map(ledger.annotations.map((a) => [a.txId, a]))
  return ledger.transactions
    .filter((tx) => {
      const a = annotations.get(tx.txId)
      if ((filter.from && tx.bookingDate < filter.from) || (filter.to && tx.bookingDate > filter.to))
        return false
      if (filter.currency && tx.currency !== filter.currency) return false
      if (filter.accountIds.length && !filter.accountIds.includes(tx.accountId)) return false
      if (!local) return true
      const facts = deriveTransactionFacts(tx, ledger.settings.ownerName, a)
      if (filter.cashflow === 'included' && !facts.included) return false
      if (filter.cashflow === 'excluded' && !facts.excluded) return false
      if (filter.cashflow === 'manual' && !facts.manuallyExcluded) return false
      if (filter.direction && (filter.direction === 'own' ? !facts.ownTransfer : facts.ownTransfer || facts.direction !== filter.direction)) return false
      const effectiveCategory = facts.excluded ? '__excluded__' : facts.direction === 'outflow' ? effectiveExpenseCategory(tx,a,ledger.categories,ledger.settings.ownerName) : ledger.categories.find(category=>category.categoryId === a?.categoryId && category.kind === 'income')?.categoryId ?? ''
      if (
        filter.categoryId &&
        effectiveCategory !== filter.categoryId &&
        parentCategory(effectiveCategory || null, ledger.categories) !== filter.categoryId
      )
        return false
      if (filter.merchant && (a?.merchantKey || tx.counterpartyName.trim()) !== filter.merchant) return false
      const query = filter.search.trim().toLowerCase()
      if (
        query &&
        ![tx.summary, tx.counterpartyName, tx.sourceRemark, a?.merchantKey ?? '', tx.reference, a?.userNote ?? ''].some((s) =>
          (s ?? '').toLowerCase().includes(query),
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
  const transfers = internalTransferIds(ledger)
  const flowRows = rows.filter(({ tx, annotation }) => deriveTransactionFacts(tx, ledger.settings.ownerName, annotation).included)
  const excludedRows = rows.filter(({tx,annotation})=>deriveTransactionFacts(tx,ledger.settings.ownerName,annotation).excluded)
  const excludedInflow = excludedRows.reduce((sum,{tx})=>moneyDecimal(tx.amount).gt(0) ? sum.plus(moneyDecimal(tx.amount)) : sum,zero())
  const excludedOutflow = excludedRows.reduce((sum,{tx})=>moneyDecimal(tx.amount).lt(0) ? sum.plus(moneyDecimal(tx.amount).abs()) : sum,zero())
  const expenseRows = flowRows.filter(({ tx }) => moneyDecimal(tx.amount).lt(0))
  const incomeRows = flowRows.filter(({ tx }) => moneyDecimal(tx.amount).gt(0))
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
    for (const b of buckets) b.count++
    const facts = deriveTransactionFacts(tx,ledger.settings.ownerName,annotation)
    if (!facts.included) {
      if (facts.excluded) for (const b of buckets) { b.excludedCount++; if (amount.gt(0)) b.excludedInflow = b.excludedInflow.plus(amount); else if (amount.lt(0)) b.excludedOutflow = b.excludedOutflow.plus(abs) }
      continue
    }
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
      if (amount.lt(0)) item.expense = item.expense.plus(abs)
    }
    if (amount.gte(0)) {
      inflow = inflow.plus(amount)
      for (const b of buckets) b.inflow = b.inflow.plus(amount)
    } else {
      outflow = outflow.plus(abs)
      for (const b of buckets) b.outflow = b.outflow.plus(abs)
    }
    if (amount.gt(0)) {
      income = income.plus(amount)
      for (const b of buckets) b.income = b.income.plus(amount)
      const cat = annotation?.categoryId ?? '未分类流入'
      revenueSources.set(cat, (revenueSources.get(cat) ?? zero()).plus(amount))
    }
    if (amount.lt(0)) {
      gross = gross.plus(abs)
      expenseCount++
      expenseAmounts.push(abs)
      for (const b of buckets) {
        b.gross = b.gross.plus(abs)
        b.expenseCount++
      }
      const sub = effectiveExpenseCategory(tx, annotation, ledger.categories, ledger.settings.ownerName),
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
    if (needsExpenseCategory(tx, annotation, ledger.categories, ledger.settings.ownerName)) {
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
  for (const date of daily.keys()) {
    const key = monthKey(date)
    if (!monthly.has(key)) monthly.set(key, bucket(key))
    const week = weekKey(date), year = yearKey(date)
    if (!weekly.has(week)) weekly.set(week,bucket(week))
    if (!yearly.has(year)) yearly.set(year,bucket(year))
  }
  const selectedDays = from && to && from <= to ? daysBetween(from,to)+1 : 0
  const rangeTruncated = selectedDays > 36526
  const orderedDaily = [...daily.values()].sort((a, b) => a.key.localeCompare(b.key))
  for (const b of [...orderedDaily, ...weekly.values(), ...monthly.values(), ...yearly.values()])
    b.net = b.gross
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
      const latestDate = candidates[0]?.bookingDate
      const last = latestBalanceTransaction(candidates.filter((t) => t.bookingDate === latestDate))
      const ambiguous = Boolean(latestDate && !last)
      return {
        account: a,
        value: last?.balance ?? null,
        date: latestDate ?? null,
        ambiguous,
      }
    })
  return {
    rows,
    flowRows,
    excludedRows,
    excludedCashflowCount: excludedRows.length,
    excludedInflow,
    excludedOutflow,
    expenseRows,
    incomeRows,
    ownTransfers: summarizeOwnTransfers(rows.map(row=>row.tx),ledger.settings.ownerName,'',ledger.annotations),
    excludedTransferCount: transfers.size ? rows.filter(({ tx }) => transfers.has(tx.txId)).length : 0,
    inflow,
    outflow,
    netFlow: inflow.minus(outflow),
    income,
    gross,
    refund,
    netExpense: gross,
    surplus: inflow.minus(outflow),
    savingsRate: inflow.gt(0) ? inflow.minus(outflow).div(inflow) : null,
    unknownOutflow,
    pendingCount,
    unknownCount,
    expenseCount,
    refundCount,
    averageTicket: expenseCount ? gross.div(expenseCount) : null,
    median,
    dailyAverage: selectedDays ? gross.div(selectedDays) : null,
    confirmedDays,
    selectedDays,
    rangeTruncated,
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
  if (id === 'uncategorized') return '待分类'
  if (id === '未分类流入') return '未分类流入'
  return categories.find((c) => c.categoryId === id)?.name ?? id
}
