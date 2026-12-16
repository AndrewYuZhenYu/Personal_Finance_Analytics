import Decimal from 'decimal.js'
import type { Money } from './types'

Decimal.set({ precision: 50, rounding: Decimal.ROUND_HALF_UP })

export const currencyScale: Record<string, number> = {
  CNY: 2,
  CNH: 2,
  USD: 2,
  EUR: 2,
  HKD: 2,
  GBP: 2,
  SGD: 2,
  AUD: 2,
  CAD: 2,
  CHF: 2,
  JPY: 0,
  KRW: 0,
  MOP: 2,
  TWD: 2,
}
export const normalizeCurrency = (v: unknown) =>
  String(v ?? '')
    .trim()
    .toUpperCase()
    .replace(/^RMB$/, 'CNY')
export function parseMoney(value: unknown, currency: string): Money {
  const scale = currencyScale[currency]
  if (scale === undefined) throw new Error(`不支持的币种：${currency || '空'}`)
  if (value === null || value === undefined || String(value).trim() === '') throw new Error('金额为空')
  if (
    typeof value === 'number' &&
    (!Number.isFinite(value) || String(value).replace(/[^0-9]/g, '').length > 15)
  )
    throw new Error('Excel 数字金额可能已丢失精度，请使用文本金额')
  let raw = String(value).trim().replace(/−|–/g, '-').replace(/[￥¥]/g, '').replace(/\s/g, '')
  const bracket = raw.startsWith('(') && raw.endsWith(')')
  if (bracket) raw = raw.slice(1, -1)
  raw = raw.replace(/^(RMB|CNY|CNH|USD|EUR|HKD|JPY)/i, '').replace(/(RMB|CNY|CNH|USD|EUR|HKD|JPY)$/i, '')
  if (!/^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(raw))
    throw new Error(`金额格式错误：${String(value)}`)
  if (bracket && /^[+-]/.test(raw)) throw new Error('金额符号冲突')
  const decimal = new Decimal((bracket ? '-' : '') + raw.replace(/,/g, ''))
  if (!decimal.isFinite()) throw new Error('金额不是有限数')
  const minor = decimal.mul(new Decimal(10).pow(scale))
  if (!minor.isInteger()) throw new Error(`${currency} 金额超过 ${scale} 位小数精度`)
  if (minor.abs().toFixed(0).length > 20) throw new Error('金额超过支持的20位最小货币单位上限')
  return { currency, minor: minor.toFixed(0), scale }
}
export const moneyDecimal = (v: Money | null | undefined) =>
  v ? new Decimal(v.minor).div(new Decimal(10).pow(v.scale)) : new Decimal(0)
export const sumMoney = (values: (Money | null | undefined)[]) =>
  values.reduce<Decimal>((a, b) => a.plus(moneyDecimal(b)), new Decimal(0))
export const signed = (v: Money) => new Decimal(v.minor)
export const amountNumber = (v: Decimal) => v.toNumber()
export function formatAmount(
  value: Money | Decimal | number | string,
  currency = 'CNY',
  masked = false,
): string {
  if (masked) return '••••••'
  const v =
    value instanceof Decimal ? value : typeof value === 'object' ? moneyDecimal(value) : new Decimal(value)
  const digits = currencyScale[currency] ?? 2
  return `${currency} ${v.toFixed(digits).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`
}
