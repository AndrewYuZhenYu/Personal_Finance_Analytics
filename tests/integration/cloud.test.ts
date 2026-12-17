import { readFileSync } from 'node:fs'
import { expect, test, vi } from 'vitest'
import { createUserWithEmailAndPassword } from 'firebase/auth'
import { initializeTestEnvironment } from '@firebase/rules-unit-testing'
import { doc, getDoc, getDocs, collection } from 'firebase/firestore'
import {
  attachAccountDigests,
  buildImportPreview,
  importBatchId,
  STANDARD_HEADERS,
  type StandardRecord,
} from '../../src/domain/import'
import { emptyLedger } from '../../src/fixtures/demo'
import { buildRefundIndex } from '../../src/domain/refunds'
import {
  commitCloudImport,
  initFirebase,
  loadCloud,
  logoutCloud,
  removeCloudBatch,
} from '../../src/repositories/cloud'
import { saveRefundChanges } from '../../src/repositories/refunds'

// Emulator only. The production pinned UID is mapped to a generated emulator UID;
// production rules are never deployed/edited by this fixture.
test('v3 源行补录/重复、退款竞争与可恢复批次撤销（虚构数据）', async () => {
  vi.stubGlobal('navigator', { onLine: true })
  const rules = readFileSync('firestore.rules', 'utf8')
  let env = await initializeTestEnvironment({
    projectId: 'demo-pfa',
    firestore: { host: '127.0.0.1', port: 8080, rules },
  })
  try {
    const user = (
      await createUserWithEmailAndPassword(
        initFirebase().auth,
        `test-${Date.now()}@example.invalid`,
        'local-emulator-password',
      )
    ).user
    const pinned = /request.auth.uid == '([^']+)'/.exec(rules)![1]!
    await env.cleanup()
    env = await initializeTestEnvironment({
      projectId: 'demo-pfa',
      firestore: { host: '127.0.0.1', port: 8080, rules: rules.replaceAll(pinned, user.uid) },
    })
    const records: StandardRecord[] = ['-100', '30', '80', '-100'].map((amount, index) => ({
      sourceId: `page1-row${index}`,
      sourceRow: index + 2,
      original: {},
      values: Object.fromEntries(
        STANDARD_HEADERS.map((header) => [
          header,
          (
            {
              记账日期: index === 0 || index === 3 ? '2026-11-30' : '2026-12-02',
              交易时间: '12:00:00',
              所属银行: '虚构银行',
              账户标识: 'SYNTHETIC-A',
              币种: 'CNY',
              交易金额: amount,
              交易摘要: index === 0 || index === 3 ? '虚构消费' : '虚构退款',
              对手信息: '虚构花园商店',
              交易参考号: `SYNTHETIC-${index}`,
            } as Record<string, string>
          )[header] ?? '',
        ]),
      ),
    }))
    const prepare = async (hash: string) => {
      const ledger = await loadCloud(user.uid)
      return {
        ledger,
        preview: await attachAccountDigests(buildImportPreview(records, hash, ledger), ledger),
      }
    }
    const seed = emptyLedger(),
      first = await attachAccountDigests(buildImportPreview(records, 'a'.repeat(64), seed), seed)
    first.rows.slice(1).forEach((row) => {
      row.decision = 'skip'
    })
    expect(await commitCloudImport(user.uid, first, seed)).toBe(1)
    const second = await prepare('a'.repeat(64))
    expect(await commitCloudImport(user.uid, second.preview, second.ledger)).toBe(3)
    const repeat = await prepare('a'.repeat(64))
    expect(await commitCloudImport(user.uid, repeat.preview, repeat.ledger)).toBe(0)
    const ledger = await loadCloud(user.uid)
    expect(ledger.transactions).toHaveLength(4)
    const find = (value: string, row?: number) =>
      ledger.transactions.find(
        (tx) => tx.amount.minor === value && (row === undefined || tx.sourceRow === row),
      )!.txId
    const purchase = find('-10000', 2),
      other = find('-10000', 5),
      r30 = find('3000'),
      r80 = find('8000')
    const amounts = await Promise.all([
      saveRefundChanges(user.uid, [
        { refundTxId: r30, purchaseTxId: purchase, status: 'confirmed', evidence: '虚构设备甲核对' },
      ]),
      saveRefundChanges(user.uid, [
        { refundTxId: r80, purchaseTxId: purchase, status: 'confirmed', evidence: '虚构设备乙核对' },
      ]),
    ])
    expect(amounts.reduce((sum, result) => sum + result.applied.length, 0)).toBe(1)
    expect(buildRefundIndex(await loadCloud(user.uid)).valid).toHaveLength(1)
    const current = buildRefundIndex(await loadCloud(user.uid)).valid[0]!
    await saveRefundChanges(user.uid, [
      { refundTxId: current.refundTxId, purchaseTxId: purchase, status: 'revoked', evidence: '虚构撤销核对' },
    ])
    const occupancy = await Promise.all([
      saveRefundChanges(user.uid, [
        { refundTxId: r30, purchaseTxId: purchase, status: 'confirmed', evidence: '虚构设备甲占用' },
      ]),
      saveRefundChanges(user.uid, [
        { refundTxId: r30, purchaseTxId: other, status: 'confirmed', evidence: '虚构设备乙占用' },
      ]),
    ])
    expect(occupancy.reduce((sum, result) => sum + result.applied.length, 0)).toBe(1)
    const index = buildRefundIndex(await loadCloud(user.uid))
    expect(index.valid).toHaveLength(1)
    // An overlapping source keeps all original facts, manual annotations and refunds.
    const overlap = await prepare('b'.repeat(64))
    expect(await commitCloudImport(user.uid, overlap.preview, overlap.ledger)).toBe(0)
    // Twelve overlaps must not lose each file's genuinely new row after batchIds reaches ten.
    let warning = ''
    for (let source = 0; source < 12; source++) {
      const current = await loadCloud(user.uid),
        extra: StandardRecord = {
          sourceId: 'new-row',
          sourceRow: 6,
          original: {},
          values: {
            ...records[0]!.values,
            交易金额: `-${source + 1}`,
            交易参考号: `NEW-SYNTHETIC-${source}`,
          },
        }
      const preview = await attachAccountDigests(
        buildImportPreview([...records, extra], (source + 20).toString(16).padStart(64, '0'), current),
        current,
      )
      expect(
        await commitCloudImport(user.uid, preview, current, undefined, (result) => {
          warning = result.message
        }),
      ).toBe(1)
    }
    expect(warning).toContain('未登记新来源')
    const removeId = await importBatchId(second.preview)
    await removeCloudBatch(user.uid, removeId)
    await removeCloudBatch(user.uid, removeId)
    expect((await loadCloud(user.uid)).transactions).toHaveLength(16)
    expect(
      (await getDoc(doc(initFirebase().db, 'users', user.uid, 'importBatches', removeId))).data()!.status,
    ).toBe('failed')
    expect(
      (await getDocs(collection(initFirebase().db, 'users', user.uid, 'refundAllocations'))).size,
    ).toBeGreaterThan(0)
    await logoutCloud()
    await expect(loadCloud(user.uid)).rejects.toThrow()
  } finally {
    await env.cleanup()
    vi.unstubAllGlobals()
  }
})
