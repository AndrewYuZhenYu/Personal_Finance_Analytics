import { readFileSync } from 'node:fs'
import { expect, test, vi } from 'vitest'
import ExcelJS from 'exceljs'
import { initializeTestEnvironment } from '@firebase/rules-unit-testing'
import { doc, setDoc } from 'firebase/firestore'
import { STANDARD_HEADERS, parseWorkbook, sha256 } from '../../src/domain/import'
import { emptyLedger } from '../../src/fixtures/demo'
import {
  commitCloudImport,
  initFirebase,
  loadCloud,
  logoutCloud,
  registerEmail,
  updateCloudAnnotation,
} from '../../src/repositories/cloud'

test('Emulator 云端导入、读取、修订与重复拦截', async () => {
  vi.stubGlobal('navigator', { onLine: true })
  const env = await initializeTestEnvironment({
    projectId: 'demo-pfa',
    firestore: { host: '127.0.0.1', port: 8080, rules: readFileSync('firestore.rules', 'utf8') },
  })
  try {
    const user = await registerEmail(`test-${Date.now()}@example.invalid`, 'local-emulator-password')
    await env.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'authorizedUsers', user.uid), { allowed: true })
    })
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('交易总表')
    sheet.addRow([...STANDARD_HEADERS])
    const values = Array<string | number>(STANDARD_HEADERS.length).fill('')
    values[0] = '2026-12-01'
    values[2] = '虚构银行'
    values[3] = 'SYNTHETIC-0001'
    values[4] = 'CNY'
    values[5] = '-12.34'
    values[6] = '987.66'
    values[7] = '虚构午餐'
    values[8] = '虚构饭馆'
    values[11] = 'DEMO-REF-1'
    sheet.addRow(values)
    const preview = parseWorkbook(workbook, 'a'.repeat(64), emptyLedger())
    expect(preview.rows[0].status).toBe('new')
    expect(await commitCloudImport(user.uid, preview)).toBe(1)
    const ledger = await loadCloud(user.uid)
    expect(ledger.transactions).toHaveLength(1)
    expect(ledger.accounts).toHaveLength(1)
    expect(ledger.transactions[0].amount.minor).toBe('-1234')
    expect(ledger.transactions[0].counterpartyName).toBe('虚构饭馆')
    expect(ledger.annotations[0].nature).toBe('unknown')
    await updateCloudAnnotation(
      user.uid,
      {
        ...ledger.annotations[0],
        nature: 'expense',
        categoryId: 'food-2',
        classificationStatus: 'manual',
        confidenceTier: '人工',
        manualLocked: true,
        revision: 2,
      },
      1,
    )
    expect((await loadCloud(user.uid)).annotations[0].nature).toBe('expense')
    await expect(commitCloudImport(user.uid, preview)).rejects.toThrow('已完成')

    const resumedWorkbook = new ExcelJS.Workbook()
    const resumedSheet = resumedWorkbook.addWorksheet('交易总表')
    resumedSheet.addRow([...STANDARD_HEADERS])
    resumedSheet.addRow(values)
    const second = [...values]
    second[11] = 'DEMO-REF-2'
    resumedSheet.addRow(second)
    const secondHash = 'b'.repeat(64)
    const partialPreview = parseWorkbook(resumedWorkbook, secondHash, emptyLedger())
    const batchId = `file-${secondHash}`
    const originalAccount = partialPreview.accounts[0]
    const originalTx = partialPreview.rows[0].tx!
    const firstId = await sha256(new TextEncoder().encode(`${secondHash}:交易总表:2`).buffer as ArrayBuffer)
    const db = initFirebase().db
    await setDoc(doc(db, 'users', user.uid, 'accounts', originalAccount.accountId), {
      ...originalAccount,
      sourceAccountKeys: originalAccount.sourceAccountKeys.map((key) => key.slice(-4)),
    })
    await setDoc(doc(db, 'users', user.uid, 'importBatches', batchId), {
      batchId,
      fileHash: secondHash,
      status: 'partial',
      count: 1,
      duplicateCount: 0,
      suspectedCount: 0,
      skippedCount: 0,
      createdAt: '2026-12-01',
      schemaVersion: 1,
    })
    await setDoc(doc(db, 'users', user.uid, 'transactions', firstId), {
      ...originalTx,
      txId: firstId,
      batchIds: [batchId],
    })
    const freshPreview = parseWorkbook(resumedWorkbook, secondHash, emptyLedger())
    expect(freshPreview.accounts[0].accountId).not.toBe(originalAccount.accountId)
    expect(await commitCloudImport(user.uid, freshPreview)).toBe(1)
    const resumed = (await loadCloud(user.uid)).transactions.filter((tx) => tx.batchIds.includes(batchId))
    expect(resumed).toHaveLength(2)
    expect(resumed.every((tx) => tx.accountId === originalAccount.accountId)).toBe(true)
    await logoutCloud()
    await expect(loadCloud(user.uid)).rejects.toThrow()
  } finally {
    await env.cleanup()
    vi.unstubAllGlobals()
  }
})
