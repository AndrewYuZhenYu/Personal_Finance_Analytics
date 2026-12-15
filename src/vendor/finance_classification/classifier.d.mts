export type ClassifierInput = {
  id: string; date: string; bank: string; accountKey: string; currency: string; amount: string
  summary: string; counterparty: string; counterpartyAccount: string; counterpartyBank: string
  channel: string; remark: string
}
export type Classification = {
  kind: string; category: string | null; suggestedCategory: string | null
  needsReview: boolean; confidence: string; rule: string; evidence: string
  merchantKey: string | null; merchantEvidence: string | null; paymentTags: string[]
  relatedId?: string | null
}
export type ClassifierConfig = {
  ownNames?: string[]; ownAccounts?: string[]; campusMerchants?: string[]
  campusRechargeAccounts?: { bank: string; account: string; minMinor: string; maxMinor: string }[]
  merchantRules?: { merchant: string; category: string; bank?: string; counterpartyAccount?: string }[]
  manualById?: Record<string, unknown>
}
export const CATEGORIES: readonly { id: string; name: string; color: string }[]
export function merchantIdentity(input: Partial<ClassifierInput>): Pick<Classification, 'merchantKey' | 'merchantEvidence' | 'paymentTags'>
export function classifyTransaction(input: ClassifierInput, config?: ClassifierConfig): Classification
export function classifyBatch(inputs: ClassifierInput[], config?: ClassifierConfig): Classification[]
