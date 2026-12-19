import { doc, collection, query, where, getDocsFromServer, runTransaction } from 'firebase/firestore'
import { initFirebase } from './cloud'
import { emptyLedger } from '../fixtures/demo'
import { buildRefundIndex, makeRefundAllocation, REFUND_ALGORITHM_VERSION } from '../domain/refunds'
import type { Annotation, Ledger, Link, RefundAllocation, Transaction } from '../domain/types'
export type RefundChange = {
  refundTxId: string
  purchaseTxId?: string
  status: 'confirmed' | 'revoked' | 'rejected'
  evidence: string
  mode?: 'manual' | 'high-confidence'
}
export async function saveRefundChanges(uid: string, changes: RefundChange[], ownerName = '') {
  const { db } = initFirebase(),
    applied: string[] = [],
    failed: string[] = [],
    errors: string[] = []
  // New confirmed legacy links are disabled by v3 Rules. Re-read existing links
  // in every transaction so revocation races participate in conflict detection.
  const legacySnapshot = await getDocsFromServer(
    query(collection(db, 'users', uid, 'links'), where('type', '==', 'refund')),
  )
  const legacy = legacySnapshot.docs.map((snapshot) => snapshot.data() as Link)
  for (let offset = 0; offset < changes.length; offset += 4) {
    const chunk = changes.slice(offset, offset + 4)
    try {
      const targetIds = [
        ...new Set(chunk.map((change) => change.purchaseTxId).filter((id): id is string => !!id)),
      ]
      const related = targetIds.length
        ? await getDocsFromServer(
            query(collection(db, 'users', uid, 'refundAllocations'), where('purchaseTxId', 'in', targetIds)),
          )
        : null
      await runTransaction(db, async (transaction) => {
        const requestedRefs = chunk.map((change) =>
          doc(db, 'users', uid, 'refundAllocations', change.refundTxId),
        )
        const requested = await Promise.all(requestedRefs.map((ref) => transaction.get(ref)))
        const purchaseIds = new Set(
          chunk.flatMap((change, index) =>
            [change.purchaseTxId, requested[index]?.data()?.purchaseTxId].filter((id): id is string => !!id),
          ),
        )
        const relevantLegacy = legacy.filter((link) =>
          link.txIds.some((id) => purchaseIds.has(id) || chunk.some((change) => change.refundTxId === id)),
        )
        const linkSnapshots = await Promise.all(
          relevantLegacy.map((link) => transaction.get(doc(db, 'users', uid, 'links', link.linkId))),
        )
        const links = linkSnapshots
          .filter((snapshot) => snapshot.exists())
          .map((snapshot) => snapshot.data() as Link)
        const indexRefs = [...purchaseIds].map((id) => doc(db, 'users', uid, 'refundPurchases', id))
        const purchaseIndexes = await Promise.all(indexRefs.map((ref) => transaction.get(ref)))
        const allRefundIds = new Set([
          ...(related?.docs.map((snapshot) => snapshot.id) ?? []),
          ...chunk.map((change) => change.refundTxId),
          ...purchaseIndexes.flatMap(
            (snapshot) => (snapshot.data()?.refundTxIds as string[] | undefined) ?? [],
          ),
          ...links.flatMap((link) => link.txIds),
        ])
        const allocationSnapshots = await Promise.all(
          [...allRefundIds].map((id) => transaction.get(doc(db, 'users', uid, 'refundAllocations', id))),
        )
        const allocations = allocationSnapshots
          .filter((snapshot) => snapshot.exists())
          .map((snapshot) => snapshot.data() as RefundAllocation)
        const txIds = new Set(
          [...allRefundIds, ...purchaseIds, ...allocations.map((a) => a.purchaseTxId)].filter(Boolean),
        )
        const txSnapshots = await Promise.all(
          [...txIds].map((id) => transaction.get(doc(db, 'users', uid, 'transactions', id))),
        )
        const annotationSnapshots = await Promise.all(
          [...txIds].map((id) => transaction.get(doc(db, 'users', uid, 'annotations', id))),
        )
        const settings = await transaction.get(doc(db, 'users', uid, 'settings', 'main'))
        const context: Ledger = {
          ...emptyLedger(),
          transactions: txSnapshots
            .filter((snapshot) => snapshot.exists())
            .map((snapshot) => snapshot.data() as Transaction),
          annotations: annotationSnapshots
            .filter((snapshot) => snapshot.exists())
            .map((snapshot) => snapshot.data() as Annotation),
          links,
          refundAllocations: allocations,
          settings: {
            ...emptyLedger().settings,
            ownerName: settings.exists() ? (settings.data().ownerName ?? '') : ownerName,
          },
        }
        const before = buildRefundIndex(context),
          txs = new Map(context.transactions.map((tx) => [tx.txId, tx])),
          next = new Map(allocations.map((a) => [a.refundTxId, a]))
        const removedLinks = new Set<string>()
        for (const [index, change] of chunk.entries()) {
          const current = requested[index]?.data() as RefundAllocation | undefined
          const refund = txs.get(change.refundTxId),
            prior = current ?? before.byRefund.get(change.refundTxId)
          if (change.status === 'confirmed') {
            const purchase = txs.get(change.purchaseTxId ?? '')
            if (!refund || !purchase) throw new Error('退款或原支付已删除，请刷新核对')
            if (
              (current?.status === 'confirmed' && current.purchaseTxId !== purchase.txId) ||
              (before.byRefund.has(refund.txId) &&
                before.byRefund.get(refund.txId)!.purchaseTxId !== purchase.txId)
            )
              throw new Error('此退款已被另一原支付占用，请先撤销')
            if (change.evidence.trim().length < 3) throw new Error('请填写退款依据或人工确认理由')
            next.set(refund.txId, {
              ...makeRefundAllocation(purchase, refund, change.evidence, (current?.revision ?? 0) + 1),
              mode: change.mode ?? 'manual',
            })
          } else {
            if (change.status === 'rejected' && before.byRefund.has(change.refundTxId))
              throw new Error('该退款已确认，请先撤销再否决')
            next.set(change.refundTxId, {
              refundTxId: change.refundTxId,
              purchaseTxId: prior?.purchaseTxId ?? change.purchaseTxId ?? '',
              allocatedMinor: prior?.allocatedMinor ?? '0',
              currency: prior?.currency ?? refund?.currency ?? '',
              evidence: change.evidence.trim().slice(0, 300) || '用户撤销/否决',
              algorithmVersion: REFUND_ALGORITHM_VERSION,
              status: change.status,
              revision: (current?.revision ?? 0) + 1,
              mode: 'manual',
              confirmedAt: new Date().toISOString(),
            })
            for (const link of links)
              if (link.status === 'confirmed' && link.txIds.includes(change.refundTxId)) {
                removedLinks.add(link.linkId)
                // Preserve other valid refunds before retiring a multi-refund legacy link.
                for (const a of before.valid)
                  if (
                    link.txIds.includes(a.refundTxId) &&
                    a.refundTxId !== change.refundTxId &&
                    !next.has(a.refundTxId)
                  )
                    next.set(a.refundTxId, { ...a, revision: 1, algorithmVersion: REFUND_ALGORITHM_VERSION })
              }
          }
        }
        const nextLinks = links.map((link) =>
          removedLinks.has(link.linkId)
            ? { ...link, status: 'removed' as const, revision: link.revision + 1 }
            : link,
        )
        const after = buildRefundIndex({
          ...context,
          links: nextLinks,
          refundAllocations: [...next.values()],
        })
        for (const change of chunk)
          if (change.status === 'confirmed') {
            if (!after.byRefund.has(change.refundTxId))
              throw new Error(
                after.invalid.find((issue) => issue.refundTxId === change.refundTxId)?.message ??
                  '退款分配无效或额度冲突',
              )
          }
        // All reads above; allocation occupancy and each purchase quota share the
        // same transaction, so different random client operations cannot overbook.
        for (const a of next.values())
          if (
            !allocations.some(
              (old) => old.refundTxId === a.refundTxId && JSON.stringify(old) === JSON.stringify(a),
            )
          )
            transaction.set(doc(db, 'users', uid, 'refundAllocations', a.refundTxId), a)
        for (const [index, id] of [...purchaseIds].entries())
          transaction.set(indexRefs[index]!, {
            purchaseTxId: id,
            currency: txs.get(id)?.currency ?? purchaseIndexes[index]?.data()?.currency ?? '',
            totalMinor: (after.byPurchase.get(id) ?? 0).toString(),
            refundTxIds: after.valid.filter((a) => a.purchaseTxId === id).map((a) => a.refundTxId),
            revision: (purchaseIndexes[index]?.data()?.revision ?? 0) + 1,
          })
        for (const link of nextLinks)
          if (removedLinks.has(link.linkId))
            transaction.set(doc(db, 'users', uid, 'links', link.linkId), link)
      })
      applied.push(...chunk.map((change) => change.refundTxId))
    } catch (error) {
      failed.push(...chunk.map((change) => change.refundTxId))
      errors.push(error instanceof Error ? error.message : '退款保存失败')
    }
  }
  const [allocationSnapshot, linkSnapshot] = await Promise.all([
    getDocsFromServer(collection(db, 'users', uid, 'refundAllocations')),
    getDocsFromServer(collection(db, 'users', uid, 'links')),
  ])
  return {
    applied,
    failed,
    errors,
    allocations: allocationSnapshot.docs.map((snapshot) => snapshot.data() as RefundAllocation),
    links: linkSnapshot.docs.map((snapshot) => snapshot.data() as Link),
  }
}
