import { CATEGORIES, classifyBatch, merchantIdentity, type Classification, type ClassifierInput } from '../vendor/finance_classification/classifier.mjs'
import { moneyDecimal } from './money'
import type { Account, Annotation, Category, Rule, Transaction } from './types'

const expenseIds = new Set(CATEGORIES.map((item) => item.id))
const colors: Record<string, string> = {
  meals: '#3367d6', drinks: '#b83d86', snacks: '#1e9e78', ecommerce: '#7d4bc4',
  transport: '#d56035', life: '#1b8296', other: '#4e668a',
}
export function defaultCategories(): Category[] {
  return [
    ...CATEGORIES.map((item, order) => ({
      categoryId: item.id, parentId: null, name: item.name, color: colors[item.id],
      kind: 'expense' as const, order, archived: false,
    })),
    ...['劳动收入', '家庭支持', '奖助学金', '利息/明确金融收益', '经营项目收入', '其他收入'].map((name, order) => ({
      categoryId: `income-${order + 1}`, parentId: null, name, color: '#c94b50',
      kind: 'income' as const, order, archived: false,
    })),
  ]
}
export function ensureSevenCategories(existing: Category[]): Category[] {
  const defaults = defaultCategories()
  const known = new Map(defaults.map((category) => [category.categoryId, category]))
  const result = existing.map((category) => {
    const canonical = known.get(category.categoryId)
    if (canonical && category.kind === canonical.kind) return { ...category, name: canonical.name, color: canonical.color, archived: false }
    return category.kind === 'expense' && !expenseIds.has(category.categoryId) ? { ...category, archived: true } : category
  })
  const ids = new Set(result.map((category) => category.categoryId))
  for (const category of defaults) if (!ids.has(category.categoryId)) result.push(category)
  return result
}
export function defaultRules(): Rule[] { return [] }

function toInput(tx: Transaction, accounts: Account[]): ClassifierInput {
  const account = accounts.find((item) => item.accountId === tx.accountId)
  return {
    id: tx.txId, date: tx.bookingDate, bank: account?.bankName ?? '', accountKey: tx.accountId,
    currency: tx.currency, amount: moneyDecimal(tx.amount).toFixed(tx.amount.scale),
    summary: tx.summary, counterparty: tx.counterpartyName, counterpartyAccount: tx.counterpartyIdentifier,
    counterpartyBank: tx.counterpartyBank, channel: tx.channel, remark: tx.sourceRemark,
  }
}
export function merchantKeyFor(tx: Transaction, accounts: Account[]): string | null {
  return merchantIdentity(toInput(tx, accounts)).merchantKey
}
export function normalizeMerchantRule(value: string): string | null {
  return merchantIdentity({ counterparty: value }).merchantKey
}
function toAnnotation(tx: Transaction, result: Classification, rules: Rule[]): Annotation {
  const kind = result.kind
  let nature: Annotation['nature'] = kind === 'expense' ? 'expense' : kind === 'income' ? 'income' :
    kind === 'refund' ? 'refund' : kind === 'own_transfer' ? 'internal_transfer' :
    kind === 'asset_movement' ? (moneyDecimal(tx.amount).lt(0) ? 'asset_purchase' : 'asset_redemption') :
    kind === 'cash_movement' || kind === 'zero' ? 'adjustment' : 'unknown'
  let categoryId = result.category && expenseIds.has(result.category) ? result.category : null
  let status: Annotation['classificationStatus'] = result.needsReview ? 'pending' : 'rule'
  let reason = result.evidence
  let ruleId: string | null = null
  let ruleVersion: number | null = null
  if (result.rule === 'user_merchant' && result.merchantKey) {
    const rule = rules.find((item) => item.enabled && item.field === 'merchantKey' && item.value === result.merchantKey && item.categoryId === categoryId)
    ruleId = rule?.ruleId ?? null
    ruleVersion = rule?.version ?? null
  }
  if (result.needsReview && ['unclassified_payment', 'unclassified_outflow'].includes(kind)) {
    const legacy = rules.filter((rule) => rule.enabled && !rule.ruleId.startsWith('builtin-') && rule.field !== 'merchantKey' && rule.value.trim() &&
      (rule.nature !== 'expense' || !rule.categoryId || expenseIds.has(rule.categoryId)))
      .sort((a, b) => b.priority - a.priority || b.value.length - a.value.length)
      .find((rule) => {
        if (rule.field === 'merchantKey') return false
        const value = tx[rule.field].trim().toLowerCase()
        const target = rule.value.trim().toLowerCase()
        return rule.operator === 'exact' ? value === target : value.includes(target)
      })
    if (legacy) {
      nature = legacy.nature
      categoryId = legacy.categoryId
      status = 'rule'
      reason = `用户已有规则「${legacy.value}」`
      ruleId = legacy.ruleId
      ruleVersion = legacy.version
    }
  }
  return {
    txId: tx.txId, nature, categoryId, userNote: '', tags: [], classificationStatus: status,
    confidenceTier: result.needsReview && status === 'pending' ? '未确认' : result.confidence === 'high' ? '高' : '中',
    reason, ruleId, ruleVersion, manualLocked: false, revision: 1,
    updatedAt: new Date().toISOString(), merchantKey: result.merchantKey && result.merchantKey.length <= 200 ? result.merchantKey : null,
    merchantEvidence: result.merchantEvidence, suggestedCategoryId: result.suggestedCategory,
  }
}
export function classifyMany(transactions: Transaction[], accounts: Account[], rules: Rule[]): Annotation[] {
  const config = {
    merchantRules: rules.filter((rule) => rule.enabled && rule.field === 'merchantKey' && rule.categoryId && expenseIds.has(rule.categoryId))
      .map((rule) => ({ merchant: rule.value, category: rule.categoryId! })),
  }
  const results = classifyBatch(transactions.map((tx) => toInput(tx, accounts)), config)
  return transactions.map((tx, index) => toAnnotation(tx, results[index], rules))
}
export function classify(tx: Transaction, rules: Rule[], accounts: Account[] = []): Annotation {
  return classifyMany([tx], accounts, rules)[0]
}
export function categoryName(id: string | null, categories: Category[]): string {
  return id ? (categories.find((category) => category.categoryId === id)?.name ?? '已归档类别') : '待分类'
}
export function parentCategory(id: string | null, categories: Category[]): string {
  const item = categories.find((category) => category.categoryId === id)
  return item?.parentId ?? id ?? 'pending'
}
