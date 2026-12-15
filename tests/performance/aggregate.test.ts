import { expect, it } from 'vitest'
import { aggregate } from '../../src/domain/analytics'
import { demoLedger } from '../../src/fixtures/demo'
import type { Ledger } from '../../src/domain/types'

it('测量 1k、10k、50k 笔聚合耗时与堆内存', () => {
  const base = demoLedger()
  for (const size of [1000, 10000, 50000]) {
    const ledger: Ledger = { ...base, transactions: [], annotations: [] }
    const annotations = new Map(base.annotations.map((a) => [a.txId, a]))
    for (let i = 0; i < size; i++) {
      const source = base.transactions[i % base.transactions.length]
      const txId = `perf-${i}`
      ledger.transactions.push({ ...source, txId })
      const annotation = annotations.get(source.txId)
      if (annotation) ledger.annotations.push({ ...annotation, txId })
    }
    const before = performance.now()
    const result = aggregate(ledger, {
      from: '2026-01-01',
      to: '2026-12-31',
      accountIds: [],
      currency: 'CNY',
      nature: '',
      categoryId: '',
      merchant: '',
      search: '',
    })
    const elapsed = Math.round(performance.now() - before)
    const heap = Math.round(process.memoryUsage().heapUsed / 1024 / 1024)
    console.log(`PERFORMANCE size=${size} elapsed_ms=${elapsed} heap_mb=${heap} count=${result.rows.length}`)
    expect(result.rows.length).toBeGreaterThan(0)
  }
})
