import type ExcelJS from 'exceljs'
import { parseBusinessDate } from './dates'
import { normalizeCurrency, parseMoney } from './money'
import type { Account, Transaction } from './types'
import { SCHEMA_VERSION } from './types'

export const STANDARD_HEADERS = [
  '记账日期',
  '交易时间',
  '所属银行',
  '账户标识',
  '币种',
  '交易金额',
  '交易后余额',
  '交易摘要',
  '对手信息',
  '对方账号/卡号',
  '对方开户行',
  '交易参考号',
  '交易渠道',
  '交易用途/备注',
  '原始交易时间',
  '对方账户/银行',
  '其他原始字段',
  '原始列数据',
  '原始凭证定位',
  '核对状态',
  '核对说明',
] as const
type Field = (typeof STANDARD_HEADERS)[number]
const aliases: Partial<Record<Field, string[]>> = {
  记账日期: ['交易日期', '账务日期'],
  交易时间: ['交易时刻'],
  所属银行: ['银行'],
  账户标识: ['账号标识'],
  币种: ['交易币种'],
  交易金额: ['发生金额'],
  交易后余额: ['余额'],
  交易摘要: ['摘要'],
  对手信息: ['交易对手'],
  '对方账号/卡号': ['对方账号'],
  交易参考号: ['银行流水号'],
  '交易用途/备注': ['备注'],
}
const cleanHeader = (v: unknown) =>
  String(v ?? '')
    .normalize('NFKC')
    .replace(/^\uFEFF/, '')
    .replace(/\s+/g, '')
    .trim()
const normalizeText = (v: unknown) =>
  String(v ?? '')
    .normalize('NFKC')
    .trim()
function cellValue(cell: ExcelJS.Cell): unknown {
  const value = cell.value
  if (value && typeof value === 'object' && 'result' in value) return value.result
  if (value && typeof value === 'object' && 'richText' in value)
    return value.richText.map((x) => x.text).join('')
  if (value && typeof value === 'object' && 'text' in value) return value.text
  return value
}
export type ImportContext = {
  accounts: Account[]
  transactions: (Pick<Transaction, 'fingerprint'> &
    Partial<Pick<Transaction, 'txId' | 'accountId' | 'currency' | 'reference' | 'bookingDate' | 'amount'>>)[]
}
export function importContext(ledger: ImportContext): ImportContext {
  return {
    accounts: ledger.accounts.map((account) => ({
      ...account,
      sourceAccountKeys: [...account.sourceAccountKeys],
    })),
    transactions: ledger.transactions.map((tx) => ({ fingerprint: tx.fingerprint })),
  }
}
export function normalizeTransactionTime(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(11, 19)
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || value >= 1)
      throw new Error('Excel时间数值需为0至1之间的日内小数')
    const seconds = Math.round(value * 86400)
    if (seconds >= 86400) throw new Error('Excel时间跨越日界，请保留原始文本时间')
    const hours = String(Math.floor(seconds / 3600)).padStart(2, '0'),
      minutes = String(Math.floor(seconds / 60) % 60).padStart(2, '0')
    return `${hours}:${minutes}${seconds % 60 ? ':' + String(seconds % 60).padStart(2, '0') : ''}`
  }
  const time = normalizeText(value)
  if (time && !/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(time)) throw new Error('交易时间无效')
  return time
}
export type ImportResult = {
  status: 'success' | 'cancelled' | 'failed' | 'busy'
  added: number
  duplicate: number
  skipped: number
  error: number
  message: string
}
export type PreviewRow = {
  sourceId?: string
  sourceAccountKey?: string
  matchedTxId?: string
  uniqueReference?: boolean
  sourceRow: number
  status: 'new' | 'duplicate' | 'suspected' | 'error'
  tx?: Transaction
  account?: Account
  error?: string
  original: Record<string, unknown>
  decision: 'keep' | 'skip' | 'pending'
}
export type ImportPreview = {
  uniqueBankReferences?: boolean
  fileHash: string
  sheetNames: string[]
  selectedSheet: string
  rows: PreviewRow[]
  accounts: Account[]
  bindings: { sourceBank: string; sourceKey: string; accountId: string }[]
  headerWarnings: string[]
  fileName: string
}
export async function sha256(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}
export async function importPlanHash(preview: ImportPreview): Promise<string> {
  return sha256(
    new TextEncoder().encode(
      JSON.stringify([
        preview.selectedSheet,
        preview.uniqueBankReferences ?? false,
        preview.rows.map((row) => [
          row.sourceId ?? row.sourceRow,
          row.decision === 'keep' || row.status === 'duplicate' ? 'import' : 'skip',
          row.tx
            ? [
                row.tx.bookingDate,
                row.tx.transactionTime,
                row.tx.currency,
                row.tx.amount,
                row.tx.balance,
                row.tx.summary,
                row.tx.counterpartyName,
              ]
            : null,
        ]),
      ]),
    ).buffer,
  )
}
export async function importBatchId(preview: ImportPreview): Promise<string> {
  const sheet = await sha256(new TextEncoder().encode(preview.selectedSheet).buffer),
    plan = await importPlanHash(preview)
  return `file-${preview.fileHash}-${sheet.slice(0, 12)}-${plan.slice(0, 12)}`
}
export async function sourceTransactionId(preview: ImportPreview, row: PreviewRow): Promise<string> {
  return sha256(
    new TextEncoder().encode(
      JSON.stringify([preview.fileHash, preview.selectedSheet, row.sourceId ?? row.sourceRow]),
    ).buffer,
  )
}
const BANK_ALIASES: Record<string, string> = {
  工行: '工商银行',
  中国工商银行: '工商银行',
  建行: '建设银行',
  中国建设银行: '建设银行',
  农行: '农业银行',
  中国农业银行: '农业银行',
  中行: '中国银行',
  交行: '交通银行',
  招行: '招商银行',
  邮储: '邮政储蓄银行',
  邮储银行: '邮政储蓄银行',
  中国邮政储蓄银行: '邮政储蓄银行',
  中国民生银行: '民生银行',
  中国光大银行: '光大银行',
  浦发: '浦发银行',
  上海浦东发展银行: '浦发银行',
  兴业: '兴业银行',
  中信: '中信银行',
  平安: '平安银行',
  广发: '广发银行',
  华夏: '华夏银行',
  北京: '北京银行',
  南京: '南京银行',
}
export function normalizeBank(value: string) {
  const cleaned = normalizeText(value)
    .replace(/\s+/g, '')
    .replace(/(?:股份)?有限公司$/, '')
  return BANK_ALIASES[cleaned] ?? cleaned
}
export function normalizeAccountKey(value: string) {
  return normalizeText(value)
    .replace(/[\s·-]/g, '')
    .replace(/[＊×•●]/g, '*')
    .toUpperCase()
}
export function isFullAccountNumber(value: string): boolean {
  return /^\d{8,30}$/.test(normalizeAccountKey(value))
}
export function maskAccountAgrees(mask: string, full: string): boolean {
  const normalizedMask = normalizeAccountKey(mask).replace(/X/g, '*')
  const normalizedFull = normalizeAccountKey(full)
  if (!normalizedMask.includes('*')) return normalizedMask === normalizedFull
  if (normalizedMask.length === normalizedFull.length) {
    for (let i = 0; i < normalizedMask.length; i++) {
      if (normalizedMask[i] !== '*' && normalizedMask[i] !== normalizedFull[i]) return false
    }
    return true
  }
  const parts = normalizedMask.match(/\*+|[0-9]+/g) ?? []
  if (!parts.length) return false
  const pattern = parts
    .map((part) => (part.startsWith('*') ? '[0-9]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('')
  return new RegExp(`^${pattern}$`).test(normalizedFull)
}
export function defaultAccountDisplayName(bankName: string, accountKey: string): string {
  const bank = normalizeText(bankName)
  const tail = extractAccountTail(accountKey) || normalizeAccountKey(accountKey).slice(-4)
  return tail ? `${bank}${tail}` : bank
}
export function primaryAccountKey(account?: Pick<Account, 'sourceAccountKeys'> | null): string {
  if (!account?.sourceAccountKeys?.length) return ''
  return (
    account.sourceAccountKeys.find((key) => isFullAccountNumber(key)) ??
    account.sourceAccountKeys.find((key) => !key.startsWith('sha256:')) ??
    ''
  )
}
export async function readWorkbook(
  file: File,
  maxBytes = 15 * 1024 * 1024,
): Promise<{ workbook: ExcelJS.Workbook; fileHash: string }> {
  if (file.size > maxBytes) throw new Error('文件超过导入大小限制')
  const data = await file.arrayBuffer()
  const fileHash = await sha256(data)
  const ExcelJS = (await import('exceljs')).default
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(data)
  return { workbook, fileHash }
}
export function extractAccountTail(value: string): string {
  const normalized = normalizeAccountKey(value)
  const tailMatch = normalized.match(/尾号([0-9A-Z]{4})/)
  if (tailMatch) return tailMatch[1]!
  return normalized.length >= 4 ? normalized.slice(-4) : normalized
}
function pickUniqueActiveAccount(
  candidates: Account[],
  transactions?: ImportContext['transactions'],
): Account | null {
  if (candidates.length === 1) return candidates[0]!
  if (candidates.length <= 1 || !transactions?.length) return null
  const active = candidates.filter((account) =>
    transactions.some((tx) => tx.accountId === account.accountId),
  )
  return active.length === 1 ? active[0]! : null
}
export function accountIdFor(
  bank: string,
  key: string,
  accounts: Account[],
  transactions?: ImportContext['transactions'],
): string | null {
  const bankName = normalizeBank(bank)
  const source = normalizeAccountKey(key)
  const sameBank = accounts.filter((account) => normalizeBank(account.bankName) === bankName)
  const exact = sameBank.filter((account) =>
    account.sourceAccountKeys.some(
      (value) => !value.startsWith('sha256:') && normalizeAccountKey(value) === source,
    ),
  )
  if (exact.length >= 1) return pickUniqueActiveAccount(exact, transactions)?.accountId ?? null
  const tail = extractAccountTail(key)
  if (tail.length < 4) return null
  const suffixMatches = sameBank.filter((account) =>
    account.sourceAccountKeys.some((value) => {
      if (value.startsWith('sha256:')) return false
      const normalized = normalizeAccountKey(value)
      return (
        normalized.length >= 4 &&
        (extractAccountTail(value) === tail || normalized.endsWith(tail) || source.endsWith(normalized))
      )
    }),
  )
  if (isFullAccountNumber(source)) {
    if (suffixMatches.length !== 1) return null
    const candidate = suffixMatches[0]!
    if (
      candidate.sourceAccountKeys.some(
        (value) => value.startsWith('sha256:') || isFullAccountNumber(value),
      )
    ) {
      return null
    }
    const maskedKeys = candidate.sourceAccountKeys.filter(
      (value) => !value.startsWith('sha256:') && normalizeAccountKey(value).includes('*'),
    )
    if (maskedKeys.length && !maskedKeys.some((mask) => maskAccountAgrees(mask, source))) {
      return null
    }
    return candidate.accountId
  }
  const eligible = source.includes('*')
    ? suffixMatches.filter((account) => {
        const fullKeys = account.sourceAccountKeys.filter((value) => isFullAccountNumber(value))
        return !fullKeys.length || fullKeys.some((full) => maskAccountAgrees(source, full))
      })
    : suffixMatches
  return pickUniqueActiveAccount(eligible, transactions)?.accountId ?? null
}
export function transactionFingerprint(tx: Transaction): string {
  const norm = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
  return JSON.stringify([
    2,
    tx.accountId,
    tx.currency,
    tx.bookingDate,
    tx.transactionTime?.replace(/:00$/, (time) => (tx.transactionTime!.length === 8 ? '' : time)) ?? '~',
    tx.amount.minor,
    tx.balance?.minor ?? '~',
    norm(tx.summary),
    norm(tx.counterpartyName),
    norm(tx.reference),
  ])
}
export function bankReferenceIdentity(tx: Pick<Transaction, 'accountId' | 'currency' | 'reference'>): string {
  return JSON.stringify([
    'bank-reference-v1',
    tx.accountId,
    tx.currency,
    tx.reference.normalize('NFKC').trim(),
  ])
}
export function sameReferenceFacts(
  a: Pick<Transaction, 'accountId' | 'currency' | 'bookingDate' | 'amount'>,
  b: Pick<Transaction, 'accountId' | 'currency' | 'bookingDate' | 'amount'>,
) {
  return (
    a.accountId === b.accountId &&
    a.currency === b.currency &&
    a.bookingDate === b.bookingDate &&
    a.amount.minor === b.amount.minor
  )
}
export function matchImportRows(
  rows: PreviewRow[],
  ledger: ImportContext,
  uniqueBankReferences = false,
): PreviewRow[] {
  const sourceReferences = new Map<string, number>(),
    historicalReferences = new Map<string, typeof ledger.transactions>()
  if (uniqueBankReferences) {
    for (const row of rows)
      if (row.tx?.reference) {
        const key = bankReferenceIdentity(row.tx)
        sourceReferences.set(key, (sourceReferences.get(key) ?? 0) + 1)
      }
    for (const tx of ledger.transactions)
      if (tx.reference && tx.accountId && tx.currency) {
        const key = bankReferenceIdentity(tx as Transaction),
          list = historicalReferences.get(key) ?? []
        list.push(tx)
        historicalReferences.set(key, list)
      }
  }
  const existing = new Map<string, number>()
  for (const tx of ledger.transactions) {
    existing.set(tx.fingerprint, (existing.get(tx.fingerprint) ?? 0) + 1)
  }
  const seen = new Map<string, number>()
  for (const row of rows) {
    const tx = row.tx
    if (!tx || row.status === 'error') continue
    delete row.matchedTxId
    delete row.uniqueReference
    if (uniqueBankReferences && tx.reference) {
      const key = bankReferenceIdentity(tx),
        history = historicalReferences.get(key) ?? []
      if (sourceReferences.get(key) === 1 && history.length <= 1) {
        const old = history[0]
        row.uniqueReference = true
        if (old) {
          if (!old.amount || !old.bookingDate || !sameReferenceFacts(tx, old as Transaction)) {
            row.status = 'suspected'
            row.decision = 'pending'
            row.uniqueReference = false
            continue
          }
          row.status = 'duplicate'
          row.decision = 'skip'
          row.matchedTxId = old.txId
          continue
        }
      } else {
        row.status = 'suspected'
        row.decision = 'pending'
        continue
      }
    }
    const count = (seen.get(tx.fingerprint) ?? 0) + 1
    seen.set(tx.fingerprint, count)
    const historyCount = existing.get(tx.fingerprint) ?? 0
    const matched = count <= historyCount
    const suspected = count > 1 && count > historyCount
    row.status = suspected ? 'suspected' : matched ? 'duplicate' : 'new'
    row.decision = suspected ? 'pending' : matched ? 'skip' : 'keep'
  }
  return rows
}
export function parseWorkbook(
  workbook: ExcelJS.Workbook,
  fileHash: string,
  ledger: ImportContext,
  sheetName = '交易总表',
  mapping: Partial<Record<Field, number>> = {},
  onProgress?: (current: number, total: number) => void,
): ImportPreview {
  const sheetNames = workbook.worksheets.map((x) => x.name)
  const sheet = workbook.getWorksheet(sheetName)
  if (!sheet)
    return {
      fileHash,
      sheetNames,
      selectedSheet: sheetName,
      rows: [],
      accounts: [],
      bindings: [],
      headerWarnings: ['未找到所选工作表，请选择 Sheet'],
      fileName: '',
    }
  const header = sheet.getRow(1)
  const found = new Map<Field, number>()
  const warnings: string[] = []
  const used = new Set<number>()
  for (const field of STANDARD_HEADERS) {
    const override = mapping[field]
    const matches: number[] = []
    for (let col = 1; col <= Math.min(header.cellCount, 100); col++) {
      const name = cleanHeader(cellValue(header.getCell(col)))
      if (name && [field, ...(aliases[field] ?? [])].some((a) => cleanHeader(a) === name)) matches.push(col)
    }
    if (override) matches.splice(0, matches.length, override)
    if (matches.length > 1) warnings.push(`「${field}」有多个同名列，需手工映射`)
    if (matches.length === 1 && used.has(matches[0]))
      warnings.push(`「${field}」与其他字段映射到同一列，请重新映射`)
    if (matches.length === 1 && !used.has(matches[0])) {
      found.set(field, matches[0])
      used.add(matches[0])
    }
  }
  for (const field of ['记账日期', '所属银行', '账户标识', '币种', '交易金额'] as Field[])
    if (!found.has(field)) warnings.push(`缺少必要列「${field}」`)
  if (sheet.rowCount > 50001) throw new Error('工作表超过 50,000 行限制')
  const records: StandardRecord[] = []
  for (let n = 2; n <= sheet.rowCount; n++) {
    const row = sheet.getRow(n)
    if (!row.hasValues) continue
    const original: Record<string, unknown> = {},
      values: Partial<Record<Field, unknown>> = {}
    for (let col = 1; col <= Math.min(header.cellCount, 100); col++)
      original[normalizeText(cellValue(header.getCell(col))) || `列${col}`] = cellValue(row.getCell(col))
    for (const [field, col] of found) values[field] = cellValue(row.getCell(col))
    records.push({ sourceRow: n, values, original })
  }
  return buildImportPreview(records, fileHash, ledger, {
    sheetNames,
    sheetName,
    warnings,
    date1904: Boolean(workbook.properties.date1904),
    onProgress,
  })
}
export type StandardRecord = {
  sourceId?: string
  sourceRow: number
  values: Partial<Record<Field, unknown>>
  original: Record<string, unknown>
}
export function buildImportPreview(
  records: StandardRecord[],
  fileHash: string,
  ledger: ImportContext,
  options: {
    sheetName?: string
    sheetNames?: string[]
    warnings?: string[]
    date1904?: boolean
    onProgress?: (current: number, total: number) => void
  } = {},
): ImportPreview {
  const accounts = [...ledger.accounts],
    rows: PreviewRow[] = [],
    bindings: ImportPreview['bindings'] = []
  const warnings = options.warnings ?? [],
    date1904 = options.date1904 ?? false
  for (const [index, record] of records.entries()) {
    const n = record.sourceRow,
      original = record.original
    const get = (field: Field) => record.values[field] ?? null
    if (index % 500 === 0) options.onProgress?.(index, records.length)
    try {
      if (warnings.some((w) => w.includes('必要列') || w.includes('多个同名列') || w.includes('同一列')))
        throw new Error('请先修复表头映射')
      const bank = String(get('所属银行') ?? '').trim()
      const key = String(get('账户标识') ?? '').trim()
      if (!bank || !key) throw new Error('银行或账户标识缺失，请在原文件补充后重试')
      for (const field of ['账户标识', '对方账号/卡号', '交易参考号'] as Field[]) {
        const v = get(field)
        if (typeof v === 'number' && Math.abs(v) >= 1e15)
          throw new Error(`「${field}」以长数字存储，可能已丢失精度`)
      }
      const currency = normalizeCurrency(get('币种'))
      const amount = parseMoney(get('交易金额'), currency)
      const balanceRaw = get('交易后余额')
      const balance =
        balanceRaw === null || balanceRaw === undefined || String(balanceRaw).trim() === ''
          ? null
          : parseMoney(balanceRaw, currency)
      const bookingDate = parseBusinessDate(get('记账日期'), date1904)
      const time = normalizeTransactionTime(get('交易时间'))
      let accountId = accountIdFor(bank, key, accounts, ledger.transactions)
      if (!accountId) {
        accountId = crypto.randomUUID()
        accounts.push({
          accountId,
          bankName: bank,
          sourceAccountKeys: [key],
          displayName: defaultAccountDisplayName(bank, key),
          accountType: 'bank',
          ownerType: 'self',
          active: true,
          createdAt: new Date().toISOString(),
        })
      } else {
        const known = accounts.find((account) => account.accountId === accountId)!
        if (
          !known.sourceAccountKeys.includes(key) &&
          !bindings.some((item) => item.sourceBank === bank && item.sourceKey === key)
        )
          bindings.push({ sourceBank: bank, sourceKey: key, accountId })
      }
      const text = (field: Field) => String(get(field) ?? '')
      const tx: Transaction = {
        schemaVersion: SCHEMA_VERSION,
        txId: crypto.randomUUID(),
        accountId,
        bookingDate,
        transactionTime: time || null,
        currency,
        amount,
        balance,
        summary: text('交易摘要'),
        counterpartyName: text('对手信息'),
        counterpartyIdentifier: text('对方账号/卡号'),
        counterpartyBank: text('对方开户行'),
        reference: text('交易参考号'),
        channel: text('交易渠道'),
        sourceRemark: text('交易用途/备注'),
        sourceDateTimeText: text('原始交易时间'),
        legacyCounterparty: text('对方账户/银行'),
        extraFields: text('其他原始字段'),
        rawColumns: text('原始列数据'),
        provenance: text('原始凭证定位'),
        sourceReviewStatus: text('核对状态'),
        sourceReviewNote: text('核对说明'),
        fingerprintVersion: 2,
        fingerprint: '',
        batchIds: [],
        sourceRow: n,
        createdAt: new Date().toISOString(),
        quality: [],
      }
      if (!tx.summary && !tx.counterpartyName) tx.quality.push('摘要与对手均为空')
      if (tx.sourceReviewStatus && tx.sourceReviewStatus !== '未发现规则异常')
        tx.quality.push('原工具标记待核对')
      tx.fingerprint = transactionFingerprint(tx)
      rows.push({
        sourceId: record.sourceId,
        sourceAccountKey: key,
        sourceRow: n,
        status: 'new',
        tx,
        account: accounts.find((a) => a.accountId === accountId),
        original,
        decision: 'keep',
      })
    } catch (err) {
      rows.push({
        sourceId: record.sourceId,
        sourceRow: n,
        status: 'error',
        error: err instanceof Error ? err.message : '未知解析错误',
        original,
        decision: 'skip',
      })
    }
  }
  options.onProgress?.(records.length, records.length)
  return {
    fileHash,
    sheetNames: options.sheetNames ?? ['交易总表'],
    selectedSheet: options.sheetName ?? '交易总表',
    rows: matchImportRows(rows, ledger),
    accounts: accounts.filter((a) => !ledger.accounts.some((old) => old.accountId === a.accountId)),
    bindings,
    headerWarnings: warnings,
    fileName: '',
  }
}
export async function attachAccountDigests(
  preview: ImportPreview,
  ledger: ImportContext,
): Promise<ImportPreview> {
  const accountMap = new Map(preview.accounts.map((account) => [account.accountId, account]))
  const aliases = new Map<string, string>()
  for (const row of preview.rows) {
    if (!row.tx || !row.account) continue
    const key = normalizeAccountKey(
      String(row.sourceAccountKey ?? row.original['账户标识'] ?? primaryAccountKey(row.account)),
    )
    const aliasKey = `${normalizeBank(row.account.bankName)}:${key}`
    let digest = aliases.get(aliasKey)
    if (!digest) {
      digest = `sha256:${await sha256(new TextEncoder().encode(aliasKey).buffer)}`
      aliases.set(aliasKey, digest)
    }
    const matches = ledger.accounts.filter(
      (account) =>
        normalizeBank(account.bankName) === normalizeBank(row.account!.bankName) &&
        account.sourceAccountKeys.includes(digest!),
    )
    const picked = pickUniqueActiveAccount(matches, ledger.transactions)
    if (matches.length > 1 && !picked) {
      preview.headerWarnings.push('账户摘要标识存在多个匹配，请明确绑定')
      continue
    }
    const target = picked ?? matches[0] ?? row.account
    if (target.accountId !== row.tx.accountId) {
      row.tx.accountId = target.accountId
      row.account = target
      row.tx.fingerprint = transactionFingerprint(row.tx)
    }
    const candidate = accountMap.get(target.accountId)
    if (candidate && !candidate.sourceAccountKeys.includes(digest)) candidate.sourceAccountKeys.push(digest)
    if (
      !candidate &&
      !target.sourceAccountKeys.includes(digest) &&
      !preview.bindings.some((binding) => binding.sourceKey === digest)
    )
      preview.bindings.push({ sourceBank: target.bankName, sourceKey: digest, accountId: target.accountId })
  }
  preview.accounts = preview.accounts.filter((account) =>
    preview.rows.some((row) => row.tx?.accountId === account.accountId),
  )
  for (const account of preview.accounts) {
    const primary = primaryAccountKey(account)
    const suffix = extractAccountTail(primary)
    const incomingIsFull = isFullAccountNumber(primary)
    if (
      suffix.length >= 4 &&
      ledger.accounts.some(
        (existing) =>
          normalizeBank(existing.bankName) === normalizeBank(account.bankName) &&
          !(incomingIsFull && existing.sourceAccountKeys.some((key) => isFullAccountNumber(key))) &&
          existing.sourceAccountKeys.some(
            (key) => !key.startsWith('sha256:') && extractAccountTail(key) === suffix,
          ),
      )
    )
      preview.headerWarnings.push(
        `新账户「${account.displayName}」仅尾号与历史相似，请明确绑定或确认保留为新账户`,
      )
  }
  matchImportRows(preview.rows, ledger, preview.uniqueBankReferences)
  return preview
}
export function bindPreviewAccount(
  preview: ImportPreview,
  newId: string,
  existingId: string,
  ledger: ImportContext,
) {
  const candidate = preview.accounts.find((a) => a.accountId === newId)
  const existing = ledger.accounts.find((a) => a.accountId === existingId)
  if (!candidate || !existing) throw new Error('账户映射不存在')
  for (const key of candidate.sourceAccountKeys)
    preview.bindings.push({ sourceBank: candidate.bankName, sourceKey: key, accountId: existingId })
  for (const row of preview.rows)
    if (row.tx?.accountId === newId) {
      row.tx.accountId = existingId
      row.account = existing
      row.tx.fingerprint = transactionFingerprint(row.tx)
    }
  preview.accounts = preview.accounts.filter((a) => a.accountId !== newId)
  const decisions = new Map(
    preview.rows
      .filter((row) => row.status === 'suspected' && row.decision !== 'pending')
      .map((row) => [row.sourceRow, row.decision]),
  )
  matchImportRows(preview.rows, ledger, preview.uniqueBankReferences)
  for (const row of preview.rows)
    if (row.status === 'suspected' && decisions.has(row.sourceRow))
      row.decision = decisions.get(row.sourceRow)!
  preview.headerWarnings = preview.headerWarnings.filter(
    (message) => !message.includes(candidate.displayName),
  )
}
