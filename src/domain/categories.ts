import { buildAnalysisRows } from './refunds'
import { deriveTransactionFacts } from './transactionFacts'
import {
  CATEGORIES,
  classifyBatch,
  merchantIdentity,
  type Classification,
  type ClassifierInput,
} from '../vendor/finance_classification/classifier.mjs'
import { moneyDecimal } from './money'
import type { Account, Annotation, Category, Ledger, Rule, Transaction } from './types'

const expenseIds = new Set(CATEGORIES.map((item) => item.id))
const colors: Record<string, string> = {
  meals: '#3367d6',
  drinks: '#b83d86',
  snacks: '#1e9e78',
  ecommerce: '#7d4bc4',
  transport: '#d56035',
  life: '#1b8296',
  other: '#4e668a',
}
export function defaultCategories(): Category[] {
  return [
    ...CATEGORIES.map((item, order) => ({
      categoryId: item.id,
      parentId: null,
      name: item.name,
      color: colors[item.id],
      kind: 'expense' as const,
      order,
      archived: false,
    })),
    ...['劳动收入', '家庭支持', '奖助学金', '利息/明确金融收益', '经营项目收入', '其他收入'].map(
      (name, order) => ({
        categoryId: `income-${order + 1}`,
        parentId: null,
        name,
        color: '#c94b50',
        kind: 'income' as const,
        order,
        archived: false,
      }),
    ),
  ]
}
export function ensureSevenCategories(existing: Category[]): Category[] {
  const result = existing.map((category) => ({ ...category }))
  const ids = new Set(result.map((category) => category.categoryId))
  for (const category of defaultCategories()) if (!ids.has(category.categoryId)) result.push(category)
  return result
}
export function defaultRules(): Rule[] {
  return []
}

function toInput(tx: Transaction, accounts: Account[]): ClassifierInput {
  const account = accounts.find((item) => item.accountId === tx.accountId)
  return {
    id: tx.txId,
    date: tx.bookingDate,
    bank: account?.bankName ?? '',
    accountKey: tx.accountId,
    currency: tx.currency,
    amount: moneyDecimal(tx.amount).toFixed(tx.amount.scale),
    summary: tx.summary,
    counterparty: tx.counterpartyName,
    counterpartyAccount: tx.counterpartyIdentifier,
    counterpartyBank: tx.counterpartyBank,
    channel: tx.channel,
    remark: tx.sourceRemark,
  }
}
export function merchantKeyFor(tx: Transaction, accounts: Account[]): string | null {
  return merchantIdentity(toInput(tx, accounts)).merchantKey
}
export function normalizeMerchantRule(value: string): string | null {
  return merchantIdentity({ counterparty: value }).merchantKey
}
export function matchesExpenseRule(
  tx: Transaction,
  rule: Pick<Rule, 'field' | 'operator' | 'value'>,
  accounts: Account[],
  ownerName = '',
  annotation?: Annotation,
): boolean {
  const facts = deriveTransactionFacts(tx, ownerName, annotation)
  if (!facts.included || facts.direction !== 'outflow' || !rule.value.trim()) return false
  const text = rule.field === 'merchantKey' ? (merchantKeyFor(tx, accounts) ?? '') : tx[rule.field]
  const target = rule.field === 'merchantKey' ? (normalizeMerchantRule(rule.value) ?? '') : rule.value.trim()
  if (!target) return false
  return rule.operator === 'exact'
    ? text.trim().toLowerCase() === target.toLowerCase()
    : text.toLowerCase().includes(target.toLowerCase())
}
export function classifyMany(
  transactions: Transaction[],
  accounts: Account[],
  rules: Rule[],
  dictionary = defaultCategories(),
  ownerName = '',
  annotations: Annotation[] = [],
): Annotation[] {
  const byId = new Map(annotations.map((a) => [a.txId, a]))
  const valid = new Set(
    dictionary.filter((c) => c.kind === 'expense' && !c.archived).map((c) => c.categoryId),
  )
  const userRules = rules
    .filter((rule) => rule.enabled && rule.categoryId && valid.has(rule.categoryId))
    .sort((a, b) => b.priority - a.priority || a.ruleId.localeCompare(b.ruleId))
  const targets = new Map(
    userRules.map((rule) => [
      rule.ruleId,
      (rule.field === 'merchantKey'
        ? (normalizeMerchantRule(rule.value) ?? '')
        : rule.value.trim()
      ).toLowerCase(),
    ]),
  )
  // Each transaction is classified independently; vendor pairing never controls eligibility.
  return transactions.map((tx) => {
    const annotation = byId.get(tx.txId)
    const facts = deriveTransactionFacts(tx, ownerName, annotation)
    const result: Classification = classifyBatch([toInput(tx, accounts)], { merchantRules: [] })[0]
    const eligible = facts.included && facts.direction === 'outflow'
    const matches = (rule: Rule) => {
      const value = (rule.field === 'merchantKey' ? (result.merchantKey ?? '') : tx[rule.field])
          .trim()
          .toLowerCase(),
        target = targets.get(rule.ruleId) ?? ''
      return !!target && (rule.operator === 'exact' ? value === target : value.includes(target))
    }
    const rule = eligible ? userRules.find(matches) : undefined
    const categoryId = eligible
      ? (rule?.categoryId ??
        (result.category && valid.has(result.category) && expenseIds.has(result.category)
          ? result.category
          : null))
      : null
    const conflict =
      !!rule &&
      userRules.some(
        (other) =>
          other.ruleId !== rule.ruleId &&
          other.priority === rule.priority &&
          other.categoryId !== rule.categoryId &&
          matches(other),
      )
    return {
      txId: tx.txId,
      nature: facts.ownTransfer
        ? 'internal_transfer'
        : facts.direction === 'inflow'
          ? 'income'
          : facts.direction === 'outflow'
            ? 'expense'
            : 'adjustment',
      categoryId: conflict ? null : categoryId,
      userNote: '',
      tags: [],
      classificationStatus: conflict ? 'conflict' : categoryId ? 'rule' : 'pending',
      confidenceTier: categoryId && !conflict ? '高' : '未确认',
      reason: (conflict
        ? '同优先级规则类别冲突，请人工选择'
        : rule
          ? `用户规则「${rule.value}」`
          : result.evidence
      ).slice(0, 300),
      ruleId: rule?.ruleId ?? null,
      ruleVersion: rule?.version ?? null,
      manualLocked: false,
      revision: 1,
      updatedAt: new Date().toISOString(),
      merchantKey: result.merchantKey && result.merchantKey.length <= 200 ? result.merchantKey : null,
      merchantEvidence: result.merchantEvidence,
      suggestedCategoryId:
        result.suggestedCategory && valid.has(result.suggestedCategory) ? result.suggestedCategory : null,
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

export function prepareUserRule(
  input: Omit<Rule, 'ruleId' | 'version' | 'createdAt' | 'updatedAt'>,
  existing: Rule[],
  newId: string,
): Rule {
  const value = input.field === 'merchantKey' ? normalizeMerchantRule(input.value) : input.value.trim()
  if (!value) throw new Error('需要明确商户或匹配文字，不能只用支付机构建立规则')
  if (value.length > 100) throw new Error('规则匹配文字不能超过100字')
  if (!Number.isInteger(input.priority) || input.priority < 0 || input.priority > 100)
    throw new Error('优先级需要0至100的整数')
  const operator = input.field === 'merchantKey' ? 'exact' : input.operator
  const previous = existing.find(
    (rule) =>
      rule.field === input.field &&
      rule.operator === operator &&
      rule.value.toLowerCase() === value.toLowerCase(),
  )
  const now = new Date().toISOString()
  return {
    ...input,
    nature: 'expense',
    value,
    operator,
    ruleId: previous?.ruleId ?? newId,
    version: (previous?.version ?? 0) + 1,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  }
}
export function planRuleChanges(
  ledger: Ledger,
  rules = ledger.rules,
): { next: Annotation; expectedRevision: number }[] {
  const amounts = new Map(buildAnalysisRows(ledger).map((row) => [row.tx.txId, row.effectiveSigned]))
  const predictions = classifyMany(
    ledger.transactions,
    ledger.accounts,
    rules,
    ledger.categories,
    ledger.settings.ownerName,
    ledger.annotations,
  )
  const annotations = new Map(ledger.annotations.map((a) => [a.txId, a]))
  return ledger.transactions.flatMap((tx, index) => {
    const old = annotations.get(tx.txId),
      facts = deriveTransactionFacts(tx, ledger.settings.ownerName, old)
    if (old?.manualLocked || !facts.included || facts.direction !== 'outflow' || !amounts.get(tx.txId)?.lt(0))
      return []
    const next: Annotation = {
      ...old,
      ...predictions[index]!,
      userNote: old?.userNote ?? '',
      tags: old?.tags ?? [],
      revision: (old?.revision ?? 0) + 1,
    }
    if (
      old &&
      Object.keys(next)
        .filter((key) => !['updatedAt', 'revision'].includes(key))
        .every(
          (key) =>
            JSON.stringify(old[key as keyof Annotation]) === JSON.stringify(next[key as keyof Annotation]),
        )
    )
      return []
    return [{ next, expectedRevision: old?.revision ?? 0 }]
  })
}
