export const SCHEMA_VERSION = 1
export type Nature =
  | 'expense'
  | 'income'
  | 'internal_transfer'
  | 'refund'
  | 'asset_purchase'
  | 'asset_redemption'
  | 'investment_gain'
  | 'debt_inflow'
  | 'debt_principal_payment'
  | 'credit_card_payment'
  | 'fee_or_interest_expense'
  | 'adjustment'
  | 'unknown'
export type Money = { currency: string; minor: string; scale: number }
export type Account = {
  accountId: string
  bankName: string
  sourceAccountKeys: string[]
  displayName: string
  accountType: string
  ownerType: 'self' | 'other'
  active: boolean
  createdAt: string
}
export type Transaction = {
  schemaVersion: number
  txId: string
  accountId: string
  bookingDate: string
  transactionTime: string | null
  currency: string
  amount: Money
  balance: Money | null
  summary: string
  counterpartyName: string
  counterpartyIdentifier: string
  counterpartyBank: string
  reference: string
  channel: string
  sourceRemark: string
  sourceDateTimeText: string
  legacyCounterparty: string
  extraFields: string
  rawColumns: string
  provenance: string
  sourceReviewStatus: string
  sourceReviewNote: string
  fingerprintVersion: number
  fingerprint: string
  batchIds: string[]
  sourceRow: number
  createdAt: string
  quality: string[]
}
export type CashflowTreatment = 'auto' | 'exclude' | 'include'
export type CashflowExclusionReason = 'own_transfer' | 'asset_adjustment' | 'other'
export type Annotation = {
  cashflowTreatment?: CashflowTreatment
  cashflowReason?: CashflowExclusionReason | null
  cashflowNote?: string
  txId: string
  nature: Nature
  categoryId: string | null
  userNote: string
  tags: string[]
  classificationStatus: 'manual' | 'rule' | 'pending' | 'conflict'
  confidenceTier: '人工' | '高' | '中' | '低' | '未确认'
  reason: string
  ruleId: string | null
  ruleVersion: number | null
  manualLocked: boolean
  revision: number
  updatedAt: string
  merchantKey?: string | null
  merchantEvidence?: string | null
  suggestedCategoryId?: string | null
}
export type Category = {
  categoryId: string
  parentId: string | null
  name: string
  color: string
  kind: 'expense' | 'income'
  order: number
  archived: boolean
}
export type Rule = {
  ruleId: string
  enabled: boolean
  priority: number
  field: 'summary' | 'counterpartyName' | 'channel' | 'merchantKey'
  operator: 'includes' | 'exact'
  value: string
  nature: Nature
  categoryId: string | null
  version: number
  createdAt: string
  updatedAt: string
}
export type RefundAllocation = {
  refundTxId: string
  purchaseTxId: string
  allocatedMinor: string
  currency: string
  evidence: string
  algorithmVersion: string
  status: 'confirmed' | 'revoked' | 'rejected'
  revision: number
  mode: 'manual' | 'high-confidence'
  confirmedAt: string
  purchaseFact?: string
  refundFact?: string
}
export type Link = {
  linkId: string
  type: 'transfer' | 'refund' | 'repayment'
  txIds: string[]
  status: 'confirmed' | 'removed'
  revision: number
  createdAt: string
  previous?: { txId: string; nature: Nature; categoryId: string | null }[]
}
export type Batch = {
  planHash?: string
  batchId: string
  fileHash: string
  status: 'complete' | 'partial' | 'failed' | 'revoking'
  count: number
  duplicateCount: number
  suspectedCount: number
  skippedCount: number
  createdAt: string
  schemaVersion: number
}
export type Coverage = {
  coverageId: string
  accountId: string
  currency: string
  startDate: string
  endDate: string
  confirmed: boolean
  source: string
}
export type Correction = {
  correctionId: string
  txId: string
  field: 'amount' | 'balance' | 'bookingDate'
  before: string
  after: string
  reason: string
  at: string
}
export type Settings = {
  ownerName?: string
  theme: 'light' | 'dark'
  privacy: boolean
  currency: string
  trustedDevice: boolean
  syncConfirmed: boolean
}
export type Ledger = {
  refundAllocations?: RefundAllocation[]
  schemaVersion: number
  accounts: Account[]
  transactions: Transaction[]
  annotations: Annotation[]
  categories: Category[]
  rules: Rule[]
  links: Link[]
  batches: Batch[]
  coverage: Coverage[]
  corrections: Correction[]
  settings: Settings
}
export type DateFilter = {
  cashflow?: '' | 'included' | 'excluded' | 'manual'
  direction?: '' | 'inflow' | 'outflow' | 'own' | 'zero'
  from: string
  to: string
  accountIds: string[]
  currency: string
  nature: Nature | ''
  categoryId: string
  merchant: string
  search: string
}
