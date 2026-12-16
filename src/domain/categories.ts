import { deriveTransactionFacts } from './transactionFacts'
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
  const result = existing.map(category => ({ ...category }))
  const ids = new Set(result.map(category => category.categoryId))
  for (const category of defaultCategories()) if (!ids.has(category.categoryId)) result.push(category)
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
export function matchesExpenseRule(tx: Transaction, rule: Pick<Rule, 'field' | 'operator' | 'value'>, accounts: Account[], ownerName = ''): boolean {
  const facts = deriveTransactionFacts(tx, ownerName)
  if (!facts.included || facts.direction !== 'outflow' || !rule.value.trim()) return false
  const text = rule.field === 'merchantKey' ? merchantKeyFor(tx, accounts) ?? '' : tx[rule.field]
  const target = rule.field === 'merchantKey' ? normalizeMerchantRule(rule.value) ?? '' : rule.value.trim()
  if (!target) return false
  return rule.operator === 'exact' ? text.trim().toLowerCase() === target.toLowerCase() : text.toLowerCase().includes(target.toLowerCase())
}
export function classifyMany(transactions: Transaction[], accounts: Account[], rules: Rule[], dictionary = defaultCategories(), ownerName = ''): Annotation[] {
  const valid = new Set(dictionary.filter(c => c.kind === 'expense' && !c.archived).map(c => c.categoryId))
  const userRules = rules.filter(rule => rule.enabled && rule.categoryId && valid.has(rule.categoryId))
    .sort((a, b) => b.priority - a.priority || a.ruleId.localeCompare(b.ruleId))
  // Each transaction is classified independently; vendor pairing never controls eligibility.
  return transactions.map(tx => {
    const facts = deriveTransactionFacts(tx, ownerName)
    const result: Classification = classifyBatch([toInput(tx, accounts)], { merchantRules: [] })[0]
    const eligible = facts.included && facts.direction === 'outflow'
    const rule = eligible ? userRules.find(rule => matchesExpenseRule(tx, rule, accounts, ownerName)) : undefined
    const categoryId = eligible ? rule?.categoryId ?? (result.category && valid.has(result.category) && expenseIds.has(result.category) ? result.category : null) : null
    const conflict = !!rule && userRules.some(other => other.ruleId !== rule.ruleId && other.priority === rule.priority && other.categoryId !== rule.categoryId && matchesExpenseRule(tx, other, accounts, ownerName))
    return {
      txId: tx.txId, nature: facts.ownTransfer ? 'internal_transfer' : facts.direction === 'inflow' ? 'income' : facts.direction === 'outflow' ? 'expense' : 'adjustment',
      categoryId: conflict ? null : categoryId, userNote: '', tags: [], classificationStatus: conflict ? 'conflict' : categoryId ? 'rule' : 'pending',
      confidenceTier: categoryId && !conflict ? '高' : '未确认',
      reason: conflict ? '同优先级规则类别冲突，请人工选择' : rule ? `用户规则「${rule.value}」` : result.evidence,
      ruleId: rule?.ruleId ?? null, ruleVersion: rule?.version ?? null, manualLocked: false, revision: 1,
      updatedAt: new Date().toISOString(), merchantKey: result.merchantKey && result.merchantKey.length <= 200 ? result.merchantKey : null,
      merchantEvidence: result.merchantEvidence, suggestedCategoryId: result.suggestedCategory && valid.has(result.suggestedCategory) ? result.suggestedCategory : null,
    }
  })
}
export function classify(tx: Transaction, rules: Rule[], accounts: Account[] = []): Annotation {
  return classifyMany([tx], accounts, rules)[0]
}
export function categoryName(id: string | null, categories: Category[]): string {
  return id ? (categories.find((category) => category.categoryId === id)?.name ?? '已归档类别') : '待分类'
}
export function parentCategory(id: string | null, categories: Category[]): string {
  const item = categories.find((category) => category.categoryId === id)
  return item?.parentId ?? id ?? 'uncategorized'
}
