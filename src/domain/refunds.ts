import Decimal from 'decimal.js'
import { moneyDecimal } from './money'
import { addDays } from './dates'
import { normalizeAccountKey } from './import'
import { deriveTransactionFacts } from './transactionFacts'
import { merchantIdentity } from '../vendor/finance_classification/classifier.mjs'
import type { Annotation, Ledger, RefundAllocation, Transaction } from './types'

export const REFUND_ALGORITHM_VERSION = 'v3.2'
export type RefundIssue = { refundTxId: string; purchaseTxId: string; message: string }
export type RefundCandidate = {
  refund: Transaction
  purchases: Transaction[]
  tier: 1 | 2 | 3
  confidence: 'high' | 'review' | 'ambiguous' | 'unmatched'
  evidence: string[]
  candidateHints?: Record<string, string>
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
function counterpartyAccountConsistent(purchase: Transaction, refund: Transaction): boolean {
  const a = normalizeAccountKey(purchase.counterpartyIdentifier)
  const b = normalizeAccountKey(refund.counterpartyIdentifier)
  return !a || !b || a === b
}
export function buildRefundCandidates(
  ledger: Ledger,
  index: RefundIndex,
  incremental?: RefundMatchCache,
): RefundCandidate[] {
  const annotations = new Map(ledger.annotations.map((a) => [a.txId, a])),
    merchantByCurrency = new Map<string, Transaction[]>(),
    exactByAccountMerchant = new Map<string, Transaction[]>(),
    exactByCurrencyAmount = new Map<string, Transaction[]>(),
    orders = new Map<string, Transaction[]>()
  const merchants = new Map(ledger.transactions.map((tx) => [tx.txId, refundMerchant(tx)]))
  for (const tx of ledger.transactions)
    if (
      moneyDecimal(tx.amount).lt(0) &&
      deriveTransactionFacts(tx, ledger.settings.ownerName, annotations.get(tx.txId)).included
    ) {
      const absMinor = new Decimal(tx.amount.minor).abs().toFixed(0)
      const amtKey = `${tx.currency}|${absMinor}`
      const amtList = exactByCurrencyAmount.get(amtKey) ?? []
      amtList.push(tx)
      exactByCurrencyAmount.set(amtKey, amtList)
      const merchant = merchants.get(tx.txId)
      if (merchant) {
        const cmKey = `${tx.currency}|${merchant}`
        const cmList = merchantByCurrency.get(cmKey) ?? []
        cmList.push(tx)
        merchantByCurrency.set(cmKey, cmList)
        const amKey = `${tx.accountId}|${tx.currency}|${merchant}|${absMinor}`
        const amList = exactByAccountMerchant.get(amKey) ?? []
        amList.push(tx)
        exactByAccountMerchant.set(amKey, amList)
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
    ['merchant', merchantByCurrency],
    ['exact', exactByAccountMerchant],
    ['amount', exactByCurrencyAmount],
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
          tx.counterpartyIdentifier,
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
    const merchant = merchants.get(refund.txId)
    const orderList = order ? (orders.get(`${refund.currency}|${order}`) ?? []) : []
    const exactAccountList = merchant
      ? (exactByAccountMerchant.get(`${refund.accountId}|${refund.currency}|${merchant}|${refund.amount.minor}`) ?? [])
      : []
    const merchantAllList = merchant ? (merchantByCurrency.get(`${refund.currency}|${merchant}`) ?? []) : []
    const amountAllList = exactByCurrencyAmount.get(`${refund.currency}|${refund.amount.minor}`) ?? []
    const candidateSignature = JSON.stringify([
      transactionFactSignature(refund),
      refund.summary,
      refund.counterpartyName,
      refund.counterpartyIdentifier,
      refund.sourceRemark,
      poolVersions.get(orderList) ?? 0,
      poolVersions.get(exactAccountList) ?? 0,
      poolVersions.get(merchantAllList) ?? 0,
      poolVersions.get(amountAllList) ?? 0,
    ])
    const cachedCandidate = incremental?.refunds.get(refund.txId)
    if (cachedCandidate?.signature === candidateSignature) {
      result.push({
        ...cachedCandidate.candidate,
        evidence: [...cachedCandidate.candidate.evidence],
        candidateHints: cachedCandidate.candidate.candidateHints
          ? { ...cachedCandidate.candidate.candidateHints }
          : undefined,
      })
      continue
    }
    const nextDay = addDays(refund.bookingDate, 1)
    const window15Start = addDays(refund.bookingDate, -15)
    // Explicit order-number match takes precedence when unique in same account.
    const orderMatches = orderList.length
      ? orderList
          .slice(lowerBound(orderList, addDays(refund.bookingDate, -90)), lowerBound(orderList, nextDay))
          .filter(available)
      : []
    let candidate: RefundCandidate | null = null
    if (orderMatches.length === 1 && orderMatches[0]!.accountId === refund.accountId) {
      const p = orderMatches[0]!
      candidate = {
        refund,
        purchases: [p],
        tier: 1,
        confidence: 'high',
        totalCandidates: 1,
        candidateHints: { [p.txId]: '原订单号精确匹配' },
        evidence: ['一级·原订单号锁定：含退款标识与可信原订单号，同账户唯一匹配'],
      }
    }
    if (!candidate && exactAccountList.length) {
      // Tier 1: same day, same account, same currency, exact amount, same counterparty (and account consistent), unique.
      const dayStart = lowerBound(exactAccountList, refund.bookingDate)
      const dayEnd = lowerBound(exactAccountList, nextDay)
      const tier1Matches = exactAccountList
        .slice(dayStart, dayEnd)
        .filter((tx) => available(tx) && counterpartyAccountConsistent(tx, refund))
      if (tier1Matches.length === 1) {
        const p = tier1Matches[0]!
        candidate = {
          refund,
          purchases: [p],
          tier: 1,
          confidence: 'high',
          totalCandidates: 1,
          candidateHints: { [p.txId]: '一级·同日同对手等额' },
          evidence: ['一级·同日锁定：含退款标识，同账户同币种，同日金额与对手一致且唯一'],
        }
      } else if (tier1Matches.length === 0) {
        // Tier 2: [T - 15, T], same account, same currency, exact amount, same counterparty, unique.
        const winStart = lowerBound(exactAccountList, window15Start)
        const winEnd = lowerBound(exactAccountList, nextDay)
        const tier2Matches = exactAccountList
          .slice(winStart, winEnd)
          .filter((tx) => available(tx) && counterpartyAccountConsistent(tx, refund))
        if (tier2Matches.length === 1) {
          const p = tier2Matches[0]!
          candidate = {
            refund,
            purchases: [p],
            tier: 2,
            confidence: 'high',
            totalCandidates: 1,
            candidateHints: { [p.txId]: '二级·前15天同对手等额' },
            evidence: ['二级·15天内唯一锁定：含退款标识，同账户同币种，前15天内同对手等额出账唯一'],
          }
        }
      }
    }
    if (!candidate) {
      // Tier 3: manual review only.
      // 1) Same counterparty, unlimited historical time (exact first, then partial).
      const merchantHistory = merchantAllList
        .slice(0, lowerBound(merchantAllList, nextDay))
        .filter((tx) => available(tx) && counterpartyAccountConsistent(tx, refund))
      const byRecent = (a: Transaction, b: Transaction) =>
        b.bookingDate.localeCompare(a.bookingDate) || b.txId.localeCompare(a.txId)
      const sameMerchantExact = merchantHistory
        .filter((tx) => new Decimal(tx.amount.minor).abs().eq(refund.amount.minor))
        .sort(byRecent)
      const sameMerchantPartial = merchantHistory
        .filter((tx) => new Decimal(tx.amount.minor).abs().gt(refund.amount.minor))
        .sort(byRecent)
      const seenIds = new Set(sameMerchantExact.map((tx) => tx.txId))
      // 2) Any counterparty / any account within [T - 15, T] matching exact amount.
      const anyCounterparty15d = amountAllList
        .slice(lowerBound(amountAllList, window15Start), lowerBound(amountAllList, nextDay))
        .filter((tx) => !seenIds.has(tx.txId) && available(tx))
        .sort(byRecent)
      for (const tx of anyCounterparty15d) seenIds.add(tx.txId)
      const partialUnique = sameMerchantPartial.filter((tx) => !seenIds.has(tx.txId))
      const combined = [...sameMerchantExact, ...anyCounterparty15d, ...partialUnique]
      const hints: Record<string, string> = {}
      for (const tx of sameMerchantExact) hints[tx.txId] = '同对手·历史等额'
      for (const tx of anyCounterparty15d) hints[tx.txId] = '前15天·跨对手/跨卡等额'
      for (const tx of partialUnique) hints[tx.txId] = '同对手·部分退款候选'
      const exactTotal = sameMerchantExact.length + anyCounterparty15d.length
      const evidence: string[] = []
      if (sameMerchantExact.length > 1) {
        evidence.push(`三级·人工复核：同对手存在 ${sameMerchantExact.length} 笔等额出账，无法自动锁定`)
      } else {
        const parts: string[] = []
        if (sameMerchantExact.length) parts.push(`同对手历史等额 ${sameMerchantExact.length} 笔`)
        if (anyCounterparty15d.length) parts.push(`前15天跨对手等额 ${anyCounterparty15d.length} 笔`)
        if (partialUnique.length) parts.push(`同对手部分退款候选 ${partialUnique.length} 笔`)
        evidence.push(
          parts.length
            ? `三级·人工复核：${parts.join('，')}；请核对后选择原支付，或标记为非退款`
            : '三级·人工复核：未找到匹配出账；可人工搜索原支付，或标记为非退款（计入正常收入）',
        )
      }
      candidate = {
        refund,
        purchases: combined.slice(0, 30),
        tier: 3,
        confidence:
          sameMerchantExact.length > 1 || (sameMerchantExact.length === 0 && exactTotal > 1)
            ? 'ambiguous'
            : combined.length
              ? 'review'
              : 'unmatched',
        totalCandidates: combined.length,
        candidateHints: hints,
        evidence,
      }
    }
    incremental?.refunds.set(refund.txId, { signature: candidateSignature, candidate })
    result.push({
      ...candidate,
      evidence: [...candidate.evidence],
      candidateHints: candidate.candidateHints ? { ...candidate.candidateHints } : undefined,
    })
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
      candidate.tier = 3
      candidate.confidence = 'ambiguous'
      candidate.evidence.push('多笔退款竞争同一支付，请人工分配')
    }
  return result
}
export function autoRefundChanges(ledger: Ledger): {
  refundTxId: string
  purchaseTxId: string
  status: 'confirmed'
  evidence: string
  mode: 'high-confidence'
}[] {
  const manuallyHandled = new Set(
    (ledger.refundAllocations ?? [])
      .filter((a) => a.status === 'revoked' || a.status === 'rejected')
      .map((a) => a.refundTxId),
  )
  const index = buildRefundIndex(ledger)
  const candidates = buildRefundCandidates(ledger, index)
  return candidates
    .filter(
      (c) =>
        c.confidence === 'high' &&
        (c.tier === 1 || c.tier === 2) &&
        c.purchases.length === 1 &&
        !manuallyHandled.has(c.refund.txId),
    )
    .map((c) => ({
      refundTxId: c.refund.txId,
      purchaseTxId: c.purchases[0]!.txId,
      status: 'confirmed' as const,
      evidence: c.evidence.join('；').slice(0, 300),
      mode: 'high-confidence' as const,
    }))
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
