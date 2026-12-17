import { buildRefundIndex, buildRefundCandidates, createRefundMatchCache } from '../domain/refunds'
import type { Ledger } from '../domain/types'
const cache = createRefundMatchCache()
self.onmessage = (event: MessageEvent<{ ledger: Ledger; epoch: number }>) => {
  const { ledger, epoch } = event.data
  try {
    self.postMessage({ epoch, candidates: buildRefundCandidates(ledger, buildRefundIndex(ledger), cache) })
  } catch (error) {
    self.postMessage({ epoch, error: error instanceof Error ? error.message : '退款候选分析失败' })
  }
}
