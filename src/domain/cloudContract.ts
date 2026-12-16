import type { Transaction } from './types'

// Validate fields actually retained by cloud serialization. Private raw fields
// are omitted there; local statements retain their full evidence.
export function cloudTransactionError(tx: Transaction): string | null {
  const limits = { summary:500, counterpartyName:300, counterpartyBank:120, reference:120, channel:100, sourceReviewStatus:100, fingerprint:1500 } as const
  const labels: Record<string,string> = {summary:'交易摘要',counterpartyName:'对手信息',counterpartyBank:'对方开户行',reference:'交易参考号',channel:'交易渠道',sourceReviewStatus:'核对状态',fingerprint:'交易身份信息'}
  for (const [field,max] of Object.entries(limits)) if (tx[field as keyof typeof limits].length > max) return `${labels[field]}超过云端${max}字限制，请修正源行后重试`
  if (!/^20\d{2}-/.test(tx.bookingDate)) return '云端目前支持2000—2099年日期，请使用本地账本保存该历史记录'
  if (tx.amount.minor.replace('-','').length > 20 || (tx.balance && tx.balance.minor.replace('-','').length > 20)) return '金额或余额超过云端精度上限'
  return null
}
