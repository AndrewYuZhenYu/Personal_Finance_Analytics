export function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [y, m, d] = value.split('-').map(Number)
  const date = new Date(Date.UTC(y, m - 1, d))
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
}
export function parseBusinessDate(value: unknown, date1904 = false): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  if (typeof value === 'number' && Number.isFinite(value)) {
    const serial = Math.floor(value)
    if (serial < (date1904 ? 0 : 1) || serial > 2958465) throw new Error('Excel 日期序列越界')
    if (!date1904 && serial === 60) throw new Error('Excel 1900 系统中的虚构闰日无效')
    const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, serial < 60 ? 31 : 30)
    const date = new Date(base + serial * 86400000).toISOString().slice(0, 10)
    if (!validDate(date)) throw new Error('无效的 Excel 日期')
    return date
  }
  const text = String(value ?? '')
    .trim()
    .replace(/[/.年]/g, '-')
    .replace(/月/g, '-')
    .replace(/日/g, '')
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:\s.*)?$/.exec(text)
  if (!match) throw new Error(`日期格式错误：${String(value)}`)
  const date = `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`
  if (!validDate(date)) throw new Error(`无效日期：${date}`)
  return date
}
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000)
}
export function datesBetween(from: string, to: string): string[] {
  if (!validDate(from) || !validDate(to) || from > to || daysBetween(from, to) > 36525) return []
  return Array.from({ length: daysBetween(from, to) + 1 }, (_, i) => addDays(from, i))
}
export const monthKey = (date: string) => date.slice(0, 7)
export const yearKey = (date: string) => date.slice(0, 4)
export function weekKey(date: string): string {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay()
  return addDays(date, -(day === 0 ? 6 : day - 1))
}
export function localToday(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date())
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day}`
}
