import Decimal from 'decimal.js'
import { moneyDecimal } from './money'
import { daysBetween, addDays } from './dates'
import { deriveTransactionFacts } from './transactionFacts'
import { merchantIdentity } from '../vendor/finance_classification/classifier.mjs'
import type { Annotation, Ledger, RefundAllocation, Transaction } from './types'

export const REFUND_ALGORITHM_VERSION = 'v3.1'
export type RefundIssue = { refundTxId: string; purchaseTxId: string; message: string }
export type RefundCandidate = {
  refund: Transaction
  purchases: Transaction[]
  confidence: 'high' | 'review' | 'ambiguous' | 'unmatched'
  evidence: string[]
  totalCandidates: number
}
export type RefundIndex = {
  byRefund: Map<string, RefundAllocation>
  byPurchase: Map<string, Decimal>
  valid: RefundAllocation[]
  invalid: RefundIssue[]
}
export type AnalysisRow = {
  tx: Transaction
  annotation: Annotation | undefined
  rawSigned: Decimal
  effectiveSigned: Decimal
  refundAllocated: Decimal
  refundStatus: 'none' | 'full' | 'partial' | 'allocated-refund' | 'excluded'
}
export const transactionFactSignature = (tx: Transaction) =>
  JSON.stringify([
    tx.accountId,
    tx.currency,
    tx.bookingDate,
    tx.transactionTime,
    tx.amount.minor,
    tx.amount.scale,
  ])
const refundWords = /退款|退货款|快捷退|退款入账|冲正入账|撤销入账|\brefund\b/i
const originalOrder = (tx: Transaction) =>
  /(?:原订单(?:号|编号)|原交易(?:流水号|号))\s*[:：]?\s*([a-z0-9_-]{4,80})/i
    .exec(`${tx.summary} ${tx.sourceRemark}`)?.[1]
    ?.toLowerCase()
const purchaseOrder = (tx: Transaction) =>
  /(?:订单号|订单编号|交易订单号)\s*[:：]?\s*([a-z0-9_-]{4,80})/i
    .exec(`${tx.summary} ${tx.sourceRemark}`)?.[1]
    ?.toLowerCase()
export function refundMerchant(tx: Transaction): string | null {
  const name = tx.counterpartyName
    .normalize('NFKC')
    .replace(/^(?:支付宝|财付通|微信支付|银联)[-—:：·\s]+/, '')
    .trim()
  return merchantIdentity({ counterparty: name, summary: tx.summary, remark: tx.sourceRemark }).merchantKey
}
export function buildRefundIndex(ledger: Ledger): RefundIndex {
  const txs = new Map(ledger.transactions.map((tx) => [tx.txId, tx])),
    annotations = new Map(ledger.annotations.map((a) => [a.txId, a]))
  const explicit = ledger.refundAllocations ?? [],
    known = new Set(explicit.map((a) => a.refundTxId))
  const claims: RefundAllocation[] = explicit.filter((a) => a.status === 'confirmed').map((a) => ({ ...a }))
  const invalid: RefundIssue[] = []
  for (const link of ledger.links) {
    if (link.type !== 'refund' || link.status !== 'confirmed') continue
    const records = link.txIds.map((id) => txs.get(id)),
      purchases = records.filter((tx): tx is Transaction => !!tx && moneyDecimal(tx.amount).lt(0)),
      refunds = records.filter((tx): tx is Transaction => !!tx && moneyDecimal(tx.amount).gt(0))
    if (
      records.length !== 2 ||
      records.some((tx) => !tx) ||
      purchases.length !== 1 ||
      refunds.length !== records.length - 1 ||
      !refunds.length
    ) {
      invalid.push({
        refundTxId: link.txIds.join(','),
        purchaseTxId: '',
        message: '旧退款关联端点缺失、符号或数量无效',
      })
      continue
    }
    for (const refund of refunds)
      if (!known.has(refund.txId))
        claims.push({
          refundTxId: refund.txId,
          purchaseTxId: purchases[0]!.txId,
          allocatedMinor: refund.amount.minor,
          currency: refund.currency,
          evidence: '兼容旧人工退款关联',
          algorithmVersion: 'legacy',
          status: 'confirmed',
          revision: link.revision,
          mode: 'manual',
          confirmedAt: link.createdAt,
        })
  }
  const groups = new Map<string, RefundAllocation[]>(),
    invalidIds = new Set<string>()
  const fail = (a: RefundAllocation, message: string) => {
    invalidIds.add(a.refundTxId)
    invalid.push({ refundTxId: a.refundTxId, purchaseTxId: a.purchaseTxId, message })
  }
  for (const a of claims) {
    const list = groups.get(a.refundTxId) ?? []
    if (!list.some((old) => old.purchaseTxId === a.purchaseTxId && old.allocatedMinor === a.allocatedMinor))
      list.push(a)
    groups.set(a.refundTxId, list)
  }
  const unique: RefundAllocation[] = []
  for (const list of groups.values()) {
    if (list.length > 1) {
      for (const a of list) fail(a, '同一退款被多个购买占用，全部暂停抵扣')
      continue
    }
    unique.push(list[0]!)
  }
  for (const a of unique) {
    const purchase = txs.get(a.purchaseTxId),
      refund = txs.get(a.refundTxId)
    if (!purchase || !refund) {
      fail(a, '原支付或退款流水缺失，暂停抵扣')
      continue
    }
    if (
      !deriveTransactionFacts(purchase, ledger.settings.ownerName, annotations.get(purchase.txId)).included ||
      !deriveTransactionFacts(refund, ledger.settings.ownerName, annotations.get(refund.txId)).included
    ) {
      fail(a, '本人互转或手动剔除记录不参与退款抵扣')
      continue
    }
    if (
      purchase.currency !== refund.currency ||
      a.currency !== refund.currency ||
      moneyDecimal(purchase.amount).gte(0) ||
      moneyDecimal(refund.amount).lte(0)
    ) {
      fail(a, '符号或币种无效')
      continue
    }
    if (
      !/^\d+$/.test(a.allocatedMinor) ||
      new Decimal(a.allocatedMinor).lte(0) ||
      !new Decimal(a.allocatedMinor).eq(refund.amount.minor)
    ) {
      fail(a, '分配额必须严格等于正向退款金额')
      continue
    }
    if (
      refund.bookingDate < purchase.bookingDate ||
      (refund.bookingDate === purchase.bookingDate &&
        purchase.transactionTime &&
        refund.transactionTime &&
        refund.transactionTime < purchase.transactionTime)
    ) {
      fail(a, '退款日期或可信时间早于原支付')
      continue
    }
    if (
      (a.purchaseFact && a.purchaseFact !== transactionFactSignature(purchase)) ||
      (a.refundFact && a.refundFact !== transactionFactSignature(refund))
    ) {
      fail(a, '原始事实已更正，请重新确认关联')
      continue
    }
    if (!a.evidence.trim()) fail(a, '退款关联缺少确认依据')
  }
  const totals = new Map<string, Decimal>()
  for (const a of unique)
    if (!invalidIds.has(a.refundTxId))
      totals.set(a.purchaseTxId, (totals.get(a.purchaseTxId) ?? new Decimal(0)).plus(a.allocatedMinor))
  for (const [id, total] of totals)
    if (total.gt(new Decimal(txs.get(id)!.amount.minor).abs()))
      for (const a of unique) if (a.purchaseTxId === id) fail(a, '累计退款超过原支付，相关分配全部暂停抵扣')
  const valid = unique.filter((a) => !invalidIds.has(a.refundTxId)),
    byRefund = new Map(valid.map((a) => [a.refundTxId, a])),
    byPurchase = new Map<string, Decimal>()
  for (const a of valid)
    byPurchase.set(a.purchaseTxId, (byPurchase.get(a.purchaseTxId) ?? new Decimal(0)).plus(a.allocatedMinor))
  return { byRefund, byPurchase, valid, invalid }
}
export function analysisRow(
  tx: Transaction,
  annotation: Annotation | undefined,
  ownerName: string | undefined,
  index?: RefundIndex,
): AnalysisRow {
  const rawSigned = moneyDecimal(tx.amount),
    facts = deriveTransactionFacts(tx, ownerName, annotation)
  const refundAllocated = (index?.byPurchase.get(tx.txId) ?? new Decimal(0)).div(
    new Decimal(10).pow(tx.amount.scale),
  )
  let effectiveSigned = rawSigned,
    refundStatus: AnalysisRow['refundStatus'] = 'none'
  if (!facts.included) {
    effectiveSigned = new Decimal(0)
    refundStatus = facts.excluded ? 'excluded' : 'none'
  } else if (index?.byRefund.has(tx.txId)) {
    effectiveSigned = new Decimal(0)
    refundStatus = 'allocated-refund'
  } else if (refundAllocated.gt(0)) {
    effectiveSigned = rawSigned.plus(refundAllocated)
    refundStatus = effectiveSigned.isZero() ? 'full' : 'partial'
  }
  return { tx, annotation, rawSigned, effectiveSigned, refundAllocated, refundStatus }
}
export function buildAnalysisRows(ledger: Ledger, index = getRefundState(ledger).index): AnalysisRow[] {
  const annotations = new Map(ledger.annotations.map((a) => [a.txId, a]))
  return ledger.transactions.map((tx) =>
    analysisRow(tx, annotations.get(tx.txId), ledger.settings.ownerName, index),
  )
}
function lowerBound(rows: Transaction[], date: string): number {
  let lo = 0,
    hi = rows.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (rows[mid]!.bookingDate < date) lo = mid + 1
    else hi = mid
  }
  return lo
}
export type RefundMatchCache = {
  revision: number
  pools: Map<string, { signature: string; ids: string[]; revision: number }>
  refunds: Map<string, { signature: string; candidate: RefundCandidate }>
}
export function createRefundMatchCache(): RefundMatchCache {
  return { revision: 0, pools: new Map(), refunds: new Map() }
}
export function buildRefundCandidates(
  ledger: Ledger,
  index: RefundIndex,
  incremental?: RefundMatchCache,
): RefundCandidate[] {
  const annotations = new Map(ledger.annotations.map((a) => [a.txId, a])),
    groups = new Map<string, Transaction[]>(),
    exact = new Map<string, Transaction[]>(),
    orders = new Map<string, Transaction[]>()
  const merchants = new Map(ledger.transactions.map((tx) => [tx.txId, refundMerchant(tx)]))
  const groupKey = (tx: Transaction) => `${tx.accountId}|${tx.currency}|${merchants.get(tx.txId)}`
  for (const tx of ledger.transactions)
    if (
      moneyDecimal(tx.amount).lt(0) &&
      deriveTransactionFacts(tx, ledger.settings.ownerName, annotations.get(tx.txId)).included
    ) {
      if (merchants.get(tx.txId)) {
        const key = groupKey(tx),
          list = groups.get(key) ?? []
        list.push(tx)
        groups.set(key, list)
        const ek = `${key}|${new Decimal(tx.amount.minor).abs().toFixed(0)}`,
          el = exact.get(ek) ?? []
        el.push(tx)
        exact.set(ek, el)
      }
      const order = purchaseOrder(tx)
      if (order) {
        const key = `${tx.currency}|${order}`,
          list = orders.get(key) ?? []
        list.push(tx)
        orders.set(key, list)
      }
    }
  const poolVersions = new Map<Transaction[], number>(),
    currentPoolKeys = new Set<string>(),
    txById = new Map(ledger.transactions.map((tx) => [tx.txId, tx]))
  for (const [prefix, map] of [
    ['merchant', groups],
    ['exact', exact],
    ['order', orders],
  ] as const)
    for (const [key, list] of map) {
      const cacheKey = `${prefix}:${key}`
      currentPoolKeys.add(cacheKey)
      const signature = JSON.stringify(
        list.map((tx) => [
          tx.txId,
          transactionFactSignature(tx),
          tx.summary,
          tx.counterpartyName,
          tx.sourceRemark,
          index.byPurchase.get(tx.txId)?.toString() ?? '0',
        ]),
      )
      const old = incremental?.pools.get(cacheKey)
      if (old?.signature === signature) {
        for (let i = 0; i < old.ids.length; i++) list[i] = txById.get(old.ids[i]!)!
        list.length = old.ids.length
        poolVersions.set(list, old.revision)
      } else {
        list.sort((a, b) => a.bookingDate.localeCompare(b.bookingDate) || a.txId.localeCompare(b.txId))
        if (incremental) {
          const revision = ++incremental.revision
          incremental.pools.set(cacheKey, { signature, ids: list.map((tx) => tx.txId), revision })
          poolVersions.set(list, revision)
        }
      }
    }
  if (incremental)
    for (const key of incremental.pools.keys()) if (!currentPoolKeys.has(key)) incremental.pools.delete(key)
  const rejected = new Set(
    (ledger.refundAllocations ?? []).filter((a) => a.status === 'rejected').map((a) => a.refundTxId),
  )
  const result: RefundCandidate[] = []
  for (const refund of ledger.transactions) {
    if (
      !moneyDecimal(refund.amount).gt(0) ||
      index.byRefund.has(refund.txId) ||
      rejected.has(refund.txId) ||
      !deriveTransactionFacts(refund, ledger.settings.ownerName, annotations.get(refund.txId)).included
    )
      continue
    const order = originalOrder(refund),
      hasWords = refundWords.test(`${refund.summary} ${refund.sourceRemark}`)
    if (!order && !hasWords) continue
    const available = (tx: Transaction) =>
      tx.bookingDate <= refund.bookingDate &&
      new Decimal(tx.amount.minor)
        .abs()
        .minus(index.byPurchase.get(tx.txId) ?? 0)
        .gte(refund.amount.minor) &&
      !(
        tx.bookingDate === refund.bookingDate &&
        tx.transactionTime &&
        refund.transactionTime &&
        tx.transactionTime > refund.transactionTime
      )
    const orderList = order ? (orders.get(`${refund.currency}|${order}`) ?? []) : []
    const ek = `${groupKey(refund)}|${refund.amount.minor}`,
      exactList = exact.get(ek) ?? [],
      fallback = groups.get(groupKey(refund)) ?? []
    let source = orderList.length ? orderList : exactList,
      first = lowerBound(source, addDays(refund.bookingDate, -90)),
      last = lowerBound(source, addDays(refund.bookingDate, 1))
    if (!source.length || first === last) {
      source = fallback
      first = lowerBound(source, addDays(refund.bookingDate, -90))
      last = lowerBound(source, addDays(refund.bookingDate, 1))
    }
    if (
      !orderList.length &&
      source === exactList &&
      last - first <= 64 &&
      !source.slice(first, last).some(available)
    ) {
      source = fallback
      first = lowerBound(source, addDays(refund.bookingDate, -90))
      last = lowerBound(source, addDays(refund.bookingDate, 1))
    }
    const candidateSignature = JSON.stringify([
      transactionFactSignature(refund),
      refund.summary,
      refund.counterpartyName,
      refund.sourceRemark,
      poolVersions.get(source) ?? 0,
      first,
      last,
      !!orderList.length,
    ])
    const cachedCandidate = incremental?.refunds.get(refund.txId)
    if (cachedCandidate?.signature === candidateSignature) {
      result.push({ ...cachedCandidate.candidate, evidence: [...cachedCandidate.candidate.evidence] })
      continue
    }
    const dense = last - first > 64,
      purchases = source.slice(first, Math.min(last, first + 64)).filter(available),
      unique = purchases.length === 1 && !dense
    const p = purchases[0],
      sameDayKnown =
        p && (p.bookingDate !== refund.bookingDate || !!(p.transactionTime && refund.transactionTime)),
      full = p && new Decimal(p.amount.minor).abs().eq(refund.amount.minor)
    const high = !!(
      unique &&
      p &&
      sameDayKnown &&
      daysBetween(p.bookingDate, refund.bookingDate) <= 30 &&
      p.accountId === refund.accountId &&
      (orderList.length || full)
    )
    const candidate: RefundCandidate = {
      refund,
      purchases: purchases.slice(0, 20),
      confidence: high
        ? 'high'
        : purchases.length > 1 || dense
          ? 'ambiguous'
          : purchases.length
            ? 'review'
            : 'unmatched',
      totalCandidates: dense ? last - first : purchases.length,
      evidence: [
        orderList.length ? '可信原订单字段匹配' : '明确退款词；同账户、币种和具体商户索引',
        full ? '原额精确相等' : '部分/缺失原支付，需人工确认',
        dense ? '候选密集，仅展示前20条，不能自动配对' : '同日时间未知、跨卡或超过30天时必须人工核对',
      ],
    }
    incremental?.refunds.set(refund.txId, { signature: candidateSignature, candidate })
    result.push({ ...candidate, evidence: [...candidate.evidence] })
  }
  if (incremental) {
    const active = new Set(result.map((candidate) => candidate.refund.txId))
    for (const id of incremental.refunds.keys()) if (!active.has(id)) incremental.refunds.delete(id)
  }
  const competitions = new Map<string, number>()
  for (const candidate of result)
    if (candidate.confidence === 'high') {
      const id = candidate.purchases[0]!.txId
      competitions.set(id, (competitions.get(id) ?? 0) + 1)
    }
  for (const candidate of result)
    if (candidate.confidence === 'high' && (competitions.get(candidate.purchases[0]!.txId) ?? 0) > 1) {
      candidate.confidence = 'ambiguous'
      candidate.evidence.push('多笔退款竞争同一支付，请人工分配')
    }
  return result
}
const cache = new WeakMap<Ledger, { signature: string; index: RefundIndex; candidates: RefundCandidate[] }>()
export function getRefundState(ledger: Ledger) {
  const signature = JSON.stringify([
    ledger.settings.ownerName,
    ledger.transactions.map((tx) => [
      transactionFactSignature(tx),
      tx.txId,
      tx.summary,
      tx.counterpartyName,
      tx.sourceRemark,
    ]),
    ledger.annotations
      .filter((a) => a.cashflowTreatment && a.cashflowTreatment !== 'auto')
      .map((a) => [a.txId, a.cashflowTreatment, a.cashflowReason]),
    ledger.links.filter((l) => l.type === 'refund'),
    ledger.refundAllocations ?? [],
  ])
  const old = cache.get(ledger)
  if (old?.signature === signature) return old
  const index = buildRefundIndex(ledger)
  let candidates: RefundCandidate[] | undefined
  const value = {
    signature,
    index,
    get candidates() {
      return (candidates ??= buildRefundCandidates(ledger, index))
    },
  }
  cache.set(ledger, value)
  return value
}
export function makeRefundAllocation(
  purchase: Transaction,
  refund: Transaction,
  evidence: string,
  revision = 1,
): RefundAllocation {
  return {
    refundTxId: refund.txId,
    purchaseTxId: purchase.txId,
    allocatedMinor: refund.amount.minor,
    currency: refund.currency,
    evidence: evidence.trim().slice(0, 300),
    algorithmVersion: REFUND_ALGORITHM_VERSION,
    status: 'confirmed',
    revision,
    mode: 'manual',
    confirmedAt: new Date().toISOString(),
    purchaseFact: transactionFactSignature(purchase),
    refundFact: transactionFactSignature(refund),
  }
}
