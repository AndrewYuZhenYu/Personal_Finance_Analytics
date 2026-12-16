import type { Batch, Transaction } from './types'

export function completeBatchIds(transactions: Transaction[], batches: Batch[]): Set<string> {
  const counts = new Map<string, number>()
  for (const tx of transactions) {
    const batchId = tx.batchIds[0]
    if (!batchId) continue
    counts.set(batchId, (counts.get(batchId) ?? 0) + 1)
  }
  return new Set(batches.filter(batch => batch.status === 'complete' &&
    (counts.get(batch.batchId) ?? 0) >= batch.count).map(batch => batch.batchId))
}
