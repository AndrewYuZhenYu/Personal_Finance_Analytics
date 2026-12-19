import { buildRefundIndex, transactionFactSignature } from './refunds'
import { parseBusinessDate } from './dates'
import { parseMoney, moneyDecimal, currencyScale } from './money'
import { SCHEMA_VERSION, type Ledger, type Transaction } from './types'
import { primaryAccountKey, STANDARD_HEADERS } from './import'

export function validateBackup(input: unknown): Ledger {
  if (!input || typeof input !== 'object') throw new Error('备份不是 JSON 对象')
  const obj = input as Record<string, unknown>
  if (obj.schemaVersion !== SCHEMA_VERSION) throw new Error(`不支持备份版本：${String(obj.schemaVersion)}`)
  for (const key of [
    'accounts',
    'transactions',
    'annotations',
    'categories',
    'rules',
    'links',
    'batches',
    'coverage',
    'corrections',
  ])
    if (!Array.isArray(obj[key])) throw new Error(`备份缺少 ${key}`)
  const ledger = obj as Ledger
  if (obj.refundAllocations !== undefined && !Array.isArray(obj.refundAllocations))
    throw new Error('退款分配必须为数组')
  ledger.refundAllocations ??= []
  uniqueRefundAllocations(ledger)
  if (
    !ledger.settings ||
    !['light', 'dark'].includes(ledger.settings.theme) ||
    typeof ledger.settings.privacy !== 'boolean' ||
    currencyScale[ledger.settings.currency] === undefined
  )
    throw new Error('备份设置结构无效')
  const unique = (values: string[], label: string) => {
    if (values.some((value) => typeof value !== 'string' || !value) || new Set(values).size !== values.length)
      throw new Error(`${label} ID 缺失或重复`)
  }
  unique(
    ledger.accounts.map((account) => account.accountId),
    '账户',
  )
  unique(
    ledger.categories.map((category) => category.categoryId),
    '分类',
  )
  unique(
    ledger.batches.map((batch) => batch.batchId),
    '批次',
  )
  const ids = new Set(ledger.accounts.map((a) => a.accountId))
  const categoryIds = new Set(ledger.categories.map((category) => category.categoryId))
  const txIds = new Set<string>()
  for (const tx of ledger.transactions) {
    if (!tx.txId || txIds.has(tx.txId) || !ids.has(tx.accountId))
      throw new Error('交易 ID 重复或账户引用无效')
    txIds.add(tx.txId)
    parseBusinessDate(tx.bookingDate)
    if (
      !tx.amount ||
      tx.amount.currency !== tx.currency ||
      tx.amount.scale !== currencyScale[tx.currency] ||
      (tx.balance && (tx.balance.currency !== tx.currency || tx.balance.scale !== currencyScale[tx.currency]))
    )
      throw new Error('交易金额的币种或精度无效')
    if (parseMoney(moneyDecimal(tx.amount).toString(), tx.currency).minor !== tx.amount.minor)
      throw new Error('金额结构无效')
    if (tx.balance && parseMoney(moneyDecimal(tx.balance).toString(), tx.currency).minor !== tx.balance.minor)
      throw new Error('余额结构无效')
  }
  unique(
    ledger.annotations.map((annotation) => annotation.txId),
    '交易分类',
  )
  for (const annotation of ledger.annotations) {
    if (!txIds.has(annotation.txId)) throw new Error('分类引用了不存在的交易')
    if (annotation.categoryId && !categoryIds.has(annotation.categoryId))
      throw new Error('分类 ID 引用了不存在的类别')
    if (!Number.isSafeInteger(annotation.revision) || annotation.revision < 1)
      throw new Error('分类修订版本无效')
  }
  unique(
    ledger.links.map((link) => link.linkId),
    '关联',
  )
  for (const link of ledger.links) {
    if (
      !['transfer', 'refund', 'repayment'].includes(link.type) ||
      !['confirmed', 'removed'].includes(link.status) ||
      !Array.isArray(link.txIds) ||
      link.txIds.length < 2 ||
      link.txIds.some((id) => typeof id !== 'string') ||
      !Number.isInteger(link.revision) ||
      link.revision < 1
    )
      throw new Error('关联结构或修订版本无效')
  }
  for (const link of ledger.links)
    if (link.type !== 'refund' && link.txIds.some((id) => !txIds.has(id)))
      throw new Error('关联引用了不存在的交易')
  for (const item of ledger.coverage) {
    if (!ids.has(item.accountId) || currencyScale[item.currency] === undefined)
      throw new Error('覆盖区间账户或币种无效')
    parseBusinessDate(item.startDate)
    parseBusinessDate(item.endDate)
    if (item.startDate > item.endDate) throw new Error('覆盖区间首末日期颠倒')
  }
  for (const item of ledger.corrections)
    if (!txIds.has(item.txId)) throw new Error('更正记录引用了不存在的交易')
  for (const annotation of ledger.annotations) {
    if (
      typeof annotation.userNote !== 'string' ||
      !Array.isArray(annotation.tags) ||
      annotation.tags.some((tag) => typeof tag !== 'string') ||
      typeof annotation.manualLocked !== 'boolean'
    )
      throw new Error('分类备注、标签或锁定状态结构无效')
    if (!['manual', 'rule', 'pending', 'conflict'].includes(annotation.classificationStatus))
      throw new Error('分类状态无效')
    if (
      annotation.cashflowTreatment !== undefined &&
      !['auto', 'exclude', 'include'].includes(annotation.cashflowTreatment)
    )
      throw new Error('收支统计处理标记无效')
    if (
      annotation.cashflowReason != null &&
      !['own_transfer', 'asset_adjustment', 'other'].includes(annotation.cashflowReason)
    )
      throw new Error('剔除原因无效')
    if (annotation.cashflowTreatment === 'exclude' && !annotation.cashflowReason)
      throw new Error('剔除记录缺少原因')
    if (
      annotation.cashflowNote !== undefined &&
      (typeof annotation.cashflowNote !== 'string' || annotation.cashflowNote.length > 300)
    )
      throw new Error('剔除说明无效')
  }
  for (const category of ledger.categories)
    if (
      typeof category.name !== 'string' ||
      !category.name.trim() ||
      !['expense', 'income'].includes(category.kind) ||
      typeof category.archived !== 'boolean' ||
      !Number.isInteger(category.order)
    )
      throw new Error('类别属性无效')
  for (const rule of ledger.rules)
    if (
      !['merchantKey', 'summary', 'counterpartyName', 'channel'].includes(rule.field) ||
      !['exact', 'includes'].includes(rule.operator) ||
      typeof rule.value !== 'string' ||
      typeof rule.enabled !== 'boolean' ||
      !Number.isInteger(rule.version) ||
      !Number.isInteger(rule.priority) ||
      rule.priority < 0 ||
      rule.priority > 100
    )
      throw new Error('规则属性或版本无效')
  const batchIds = new Set(ledger.batches.map((batch) => batch.batchId))
  for (const tx of ledger.transactions)
    if (!tx.batchIds.length || tx.batchIds.some((id) => !batchIds.has(id)))
      throw new Error('交易来源批次引用无效')
  for (const category of ledger.categories) {
    const visited = new Set<string>(),
      chain = [category]
    while (chain.length) {
      const item = chain.pop()!
      if (visited.has(item.categoryId)) throw new Error('类别父子存在循环')
      visited.add(item.categoryId)
      if (item.parentId) {
        const parent = ledger.categories.find((c) => c.categoryId === item.parentId && c.kind === item.kind)
        if (!parent) throw new Error('类别父级引用无效')
        chain.push(parent)
      }
    }
  }
  for (const rule of ledger.rules)
    if (rule.categoryId && !categoryIds.has(rule.categoryId)) throw new Error('规则引用不存在的类别')
  if (
    ledger.settings.ownerName !== undefined &&
    (typeof ledger.settings.ownerName !== 'string' || ledger.settings.ownerName.length > 80)
  )
    throw new Error('本人姓名设置无效')
  return ledger
}
export function planBackupMerge(current: Ledger, source: Ledger): { ledger: Ledger; conflicts: string[] } {
  const next = JSON.parse(JSON.stringify(current)) as Ledger
  const incoming = JSON.parse(JSON.stringify(source)) as Ledger
  const conflicts: string[] = [],
    mapping = new Map<string, string>()
  const equivalent = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
  for (const account of incoming.accounts) {
    const old = next.accounts.find((a) => a.accountId === account.accountId)
    if (old && old.bankName !== account.bankName) conflicts.push(`账户同ID银行不一致：${account.accountId}`)
    else if (!old) next.accounts.push(account)
    else old.sourceAccountKeys = [...new Set([...old.sourceAccountKeys, ...account.sourceAccountKeys])]
  }
  const byFingerprint = new Map<string, Transaction[]>()
  for (const tx of next.transactions) {
    const list = byFingerprint.get(tx.fingerprint) ?? []
    list.push(tx)
    byFingerprint.set(tx.fingerprint, list)
  }
  const appearances = new Map<string, number>()
  for (const tx of incoming.transactions) {
    const count = (appearances.get(tx.fingerprint) ?? 0) + 1
    appearances.set(tx.fingerprint, count)
    const sameId = next.transactions.find((old) => old.txId === tx.txId)
    const strong = !!(tx.reference || (tx.transactionTime && tx.balance))
    const identical = byFingerprint.get(tx.fingerprint)?.[count - 1]
    if (sameId && sameId.fingerprint !== tx.fingerprint) {
      conflicts.push(`交易同ID事实不一致：${tx.txId}`)
      continue
    }
    if (!sameId && identical && !strong) {
      conflicts.push(`弱身份重复需人工核对：${tx.txId}`)
      continue
    }
    const old = sameId ?? (strong ? identical : undefined)
    if (old) {
      mapping.set(tx.txId, old.txId)
      old.batchIds = [...new Set([...old.batchIds, ...tx.batchIds])]
    } else {
      next.transactions.push(tx)
      mapping.set(tx.txId, tx.txId)
    }
  }
  for (const annotation of incoming.annotations) {
    annotation.txId = mapping.get(annotation.txId) ?? annotation.txId
    const old = next.annotations.find((a) => a.txId === annotation.txId)
    if (!old) next.annotations.push(annotation)
    else {
      const content = (value: typeof annotation) =>
        Object.fromEntries(Object.entries(value).filter(([key]) => !['updatedAt', 'revision'].includes(key)))
      if (!equivalent(content(old), content(annotation)))
        conflicts.push(
          `分类/备注存在版本冲突，当前rev${old.revision}，备份rev${annotation.revision}：${annotation.txId}`,
        )
    }
  }
  for (const link of incoming.links) {
    link.txIds = link.txIds.map((id) => mapping.get(id) ?? id)
    if (link.previous)
      link.previous = link.previous.map((a) => ({ ...a, txId: mapping.get(a.txId) ?? a.txId }))
  }
  for (const correction of incoming.corrections)
    correction.txId = mapping.get(correction.txId) ?? correction.txId
  const merge = <T extends { [key: string]: unknown }>(target: T[], values: T[], id: string) => {
    for (const value of values) {
      const old = target.find((item) => item[id] === value[id])
      if (!old) target.push(value)
      else if (!equivalent(old, value)) conflicts.push(`元数据内容冲突（${id}）：${String(value[id])}`)
    }
  }
  // Existing category edits remain authoritative; incompatible kinds/parents conflict.
  for (const category of incoming.categories) {
    const old = next.categories.find((c) => c.categoryId === category.categoryId)
    if (!old) next.categories.push(category)
    else if (old.kind !== category.kind || old.parentId !== category.parentId)
      conflicts.push(`类别结构冲突：${category.categoryId}`)
  }
  merge(next.rules, incoming.rules, 'ruleId')
  merge(next.links, incoming.links, 'linkId')
  merge(next.batches, incoming.batches, 'batchId')
  merge(next.coverage, incoming.coverage, 'coverageId')
  merge(next.corrections, incoming.corrections, 'correctionId')
  next.refundAllocations ??= []
  for (const allocation of incoming.refundAllocations ?? []) {
    const refundId = mapping.get(allocation.refundTxId) ?? allocation.refundTxId,
      purchaseId = mapping.get(allocation.purchaseTxId) ?? allocation.purchaseTxId
    const remapped = { ...allocation, refundTxId: refundId, purchaseTxId: purchaseId }
    const purchase = next.transactions.find((tx) => tx.txId === purchaseId),
      refund = next.transactions.find((tx) => tx.txId === refundId)
    if (purchaseId !== allocation.purchaseTxId && purchase && allocation.purchaseFact)
      remapped.purchaseFact = transactionFactSignature(purchase)
    if (refundId !== allocation.refundTxId && refund && allocation.refundFact)
      remapped.refundFact = transactionFactSignature(refund)
    const old = next.refundAllocations.find((a) => a.refundTxId === refundId)
    if (!old) next.refundAllocations.push(remapped)
    else if (!equivalent(old, remapped)) conflicts.push(`退款占用/否决版本冲突：${refundId}`)
  }
  conflicts.push(
    ...buildRefundIndex(next).invalid.map((issue) => `退款需核对：${issue.refundTxId}：${issue.message}`),
  )
  return { ledger: next, conflicts }
}
export function backupBlob(ledger: Ledger): Blob {
  return new Blob(
    [
      JSON.stringify(
        {
          ...ledger,
          backupInfo: {
            createdAt: new Date().toISOString(),
            schemaVersion: ledger.schemaVersion,
            completeness: '当前已加载且已提交的交易视图，未完成批次不含原始交易',
            source: 'Personal Finance Analytics',
          },
        },
        null,
        2,
      ),
    ],
    { type: 'application/json' },
  )
}
export function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
export function safeCell(value: string): string {
  return /^[\s]*[=+\-@\t\r]/.test(value) ? `'${value}` : value
}
export function exportCsv(transactions: Transaction[]): Blob {
  const headers = [
    '记账日期',
    '交易时间',
    '账户ID',
    '币种',
    '交易金额',
    '交易后余额',
    '摘要',
    '对手信息',
    '交易参考号',
  ]
  const quote = (v: string) => `"${safeCell(v).replace(/"/g, '""')}"`
  const rows = transactions.map((tx) =>
    [
      tx.bookingDate,
      tx.transactionTime ?? '',
      tx.accountId,
      tx.currency,
      moneyDecimal(tx.amount).toString(),
      tx.balance ? moneyDecimal(tx.balance).toString() : '',
      tx.summary,
      tx.counterpartyName,
      tx.reference,
    ]
      .map((value, index) => ([4, 5].includes(index) ? value : quote(value)))
      .join(','),
  )
  return new Blob(['\uFEFF', headers.map(quote).join(','), '\n', rows.join('\n')], {
    type: 'text/csv;charset=utf-8',
  })
}
export async function exportStandardXlsx(
  transactions: Transaction[],
  accounts: Ledger['accounts'],
): Promise<Blob> {
  const ExcelJS = (await import('exceljs')).default
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('交易总表')
  sheet.addRow([...STANDARD_HEADERS])
  sheet.views = [{ state: 'frozen', ySplit: 1 }]
  sheet.autoFilter = 'A1:U1'
  sheet.getRow(1).height = 27
  sheet.columns.forEach((column, index) => {
    column.width = [12, 12, 16, 24, 8, 16, 16, 30, 24, 24, 24, 24, 16, 36, 24, 24, 30, 30, 24, 16, 30][index]
  })
  const excelMoney = (v: Transaction['amount']) => {
    const text = moneyDecimal(v).toString()
    return text.replace(/[^0-9]/g, '').length > 15 ? text : Number(text)
  }
  for (const tx of transactions) {
    const account = accounts.find((a) => a.accountId === tx.accountId)
    sheet.addRow([
      tx.bookingDate,
      tx.transactionTime ?? '',
      account?.bankName ?? '',
      primaryAccountKey(account),
      tx.currency,
      excelMoney(tx.amount),
      tx.balance ? excelMoney(tx.balance) : null,
      tx.summary,
      tx.counterpartyName,
      tx.counterpartyIdentifier,
      tx.counterpartyBank,
      tx.reference,
      tx.channel,
      tx.sourceRemark,
      tx.sourceDateTimeText,
      tx.legacyCounterparty,
      tx.extraFields,
      tx.rawColumns,
      tx.provenance,
      tx.sourceReviewStatus,
      tx.sourceReviewNote,
    ])
  }
  sheet.eachRow((row, index) => {
    if (index > 1) row.height = 21
    row.eachCell((cell) => {
      cell.alignment = { vertical: 'middle', wrapText: false }
    })
    for (const col of [4, 10, 12]) row.getCell(col).numFmt = '@'
  })
  for (const c of [16, 17, 18]) sheet.getColumn(c).hidden = true
  const buffer = await workbook.xlsx.writeBuffer()
  return new Blob([buffer as ArrayBuffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  })
}

function uniqueRefundAllocations(ledger: Ledger) {
  const ids = new Set<string>()
  for (const a of ledger.refundAllocations ?? []) {
    if (
      !a ||
      typeof a.refundTxId !== 'string' ||
      !a.refundTxId ||
      ids.has(a.refundTxId) ||
      typeof a.purchaseTxId !== 'string' ||
      typeof a.allocatedMinor !== 'string' ||
      !/^\d+$/.test(a.allocatedMinor) ||
      typeof a.currency !== 'string' ||
      typeof a.evidence !== 'string' ||
      !a.evidence.trim() ||
      a.evidence.length > 300 ||
      !['confirmed', 'revoked', 'rejected'].includes(a.status) ||
      !['manual', 'high-confidence'].includes(a.mode) ||
      !Number.isInteger(a.revision) ||
      a.revision < 1 ||
      typeof a.algorithmVersion !== 'string' ||
      typeof a.confirmedAt !== 'string' ||
      (a.purchaseFact !== undefined && typeof a.purchaseFact !== 'string') ||
      (a.refundFact !== undefined && typeof a.refundFact !== 'string')
    )
      throw new Error('退款分配结构或唯一占用无效')
    ids.add(a.refundTxId)
  }
}
