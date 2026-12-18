import { analysisRow } from '../domain/refunds'
import { effectiveExpenseCategory } from '../domain/transactionFacts'
import type { EChartsOption } from 'echarts'
import Decimal from 'decimal.js'
import type { Analytics, Bucket } from '../domain/analytics'
import { categoryLabel } from '../domain/analytics'
import { addDays, datesBetween, localToday, monthKey, weekKey } from '../domain/dates'
import { moneyDecimal } from '../domain/money'
import { latestBalanceTransaction } from '../domain/balances'
import type { DateFilter, Ledger, Transaction } from '../domain/types'

export type ChartRow = {
  statKey?: string
  key?: string
  series?: Record<string, number | null>
  label: string
  value: number
  extra?: string
  color?: string
}
export type ChartView = { option: EChartsOption | null; rows: ChartRow[]; reason?: string }
const n = (d: Decimal) => d.toNumber()
const palette = [
  '#3867e8',
  '#e83e7c',
  '#00aeb8',
  '#8950e8',
  '#ef6548',
  '#20a565',
  '#c03dd2',
  '#2362a8',
  '#e54454',
  '#00a18c',
  '#a04be1',
  '#f06f8b',
]
const present = (b: Bucket, d: Decimal) => (b.covered || b.count ? n(d) : null)
function view(option: EChartsOption | null, rows: ChartRow[], reason = '当前筛选下无可用记录'): ChartView {
  return rows.length ? { option, rows } : { option: null, rows: [], reason }
}
function axis(
  labels: string[],
  series: {
    id?: string
    name: string
    data: (number | null)[]
    type?: 'line' | 'bar'
    stack?: string
    area?: boolean
    step?: 'end'
    color?: string
  }[],
  horizontal = false,
  percent = false,
): EChartsOption {
  const positive = '#c94b50',
    negative = '#269267'
  const category = {
    type: 'category' as const,
    data: labels,
    axisLabel: { color: '#708198', hideOverlap: true },
    axisLine: { lineStyle: { color: '#d7e1eb' } },
  }
  const value = {
    type: 'value' as const,
    axisLabel: {
      color: '#708198',
      formatter: (v: number) =>
        percent ? `${v}%` : Math.abs(v) >= 10000 ? `${(v / 10000).toFixed(0)}万` : `${v}`,
    },
    splitLine: { lineStyle: { color: '#e8eef4' } },
  }
  return {
    color: palette,
    tooltip: {
      trigger: 'axis',
      valueFormatter: (v: unknown) =>
        typeof v === 'number'
          ? percent
            ? `${v.toFixed(1)}%`
            : v.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
          : '覆盖未知',
    },
    legend: { top: 2, textStyle: { color: '#62738a' } },
    grid: {
      left: horizontal ? 115 : 54,
      right: 24,
      top: 42,
      bottom: labels.length > 10 && !horizontal ? 65 : 34,
      containLabel: false,
    },
    xAxis: horizontal ? value : category,
    yAxis: horizontal ? { ...category, inverse: true } : value,
    series: series.map((s) => ({
      color:
        s.color ??
        (/收入|流入/.test(s.name) ? positive : /消费|支出|流出/.test(s.name) ? negative : undefined),
      id:
        s.id ??
        {
          '收入（正数）': 'income',
          资金流入: 'income',
          '支出（负数）': 'expense',
          资金流出: 'expense',
          结余: 'flow',
          结余率: 'flow',
        }[s.name] ??
        s.name,
      name: s.name,
      type: s.type ?? 'bar',
      data: s.data,
      stack: s.stack,
      areaStyle: s.area ? { opacity: 0.12 } : undefined,
      smooth: false,
      step: s.step,
      showSymbol: labels.length < 16,
      barMaxWidth: 28,
      lineStyle: { width: 2 },
      itemStyle: /净流|结余|余额/.test(s.name)
        ? {
            color: (params: { value: number }) => (Number(params.value) >= 0 ? positive : negative),
          }
        : undefined,
      emphasis: { focus: 'series' },
    })),
  } as EChartsOption
}
function pie(rows: ChartRow[], centerText = ''): EChartsOption {
  return {
    color: palette,
    tooltip: { trigger: 'item', formatter: '{b}: {c} ({d}%)' },
    legend: {
      type: 'scroll',
      orient: 'vertical',
      right: 0,
      top: 'middle',
      width: '34%',
      textStyle: { color: '#62738a' },
    },
    graphic: centerText
      ? [
          {
            type: 'text',
            left: '31%',
            top: '48%',
            style: { text: centerText, textAlign: 'center', fill: '#182b43', fontSize: 15, fontWeight: 600 },
          },
        ]
      : [],
    series: [
      {
        type: 'pie',
        radius: ['48%', '71%'],
        center: ['31%', '52%'],
        avoidLabelOverlap: true,
        itemStyle: { borderColor: '#fff', borderWidth: 2, borderRadius: 4 },
        label: { show: false },
        emphasis: { label: { show: true } },
        data: rows.map((x) => ({
          name: x.label,
          value: x.value,
          id: x.key,
          itemStyle: x.color ? { color: x.color } : undefined,
        })),
      },
    ],
  } as EChartsOption
}
function rank(rows: ChartRow[], label = '金额'): EChartsOption {
  const sorted = [...rows].sort((a, b) => b.value - a.value).slice(0, 12)
  const option = axis(
    sorted.map((x) => x.label),
    [{ name: label, data: sorted.map((x) => x.value) }],
    true,
  )
  if (sorted.some((row) => row.color))
    (option.series as Array<{ data: unknown[] }>)[0].data = sorted.map((row) => ({
      value: row.value,
      itemStyle: { color: row.color ?? '#4175b5' },
    }))
  return option
}
function basicRows(
  map: Map<string, { amount: Decimal; count: number }>,
  label: (key: string) => string,
  color?: (key: string) => string | undefined,
): ChartRow[] {
  return [...map]
    .filter(([, v]) => v.amount.gt(0))
    .map(([key, v]) => ({
      key,
      label: label(key),
      value: n(v.amount),
      extra: `${v.count} 笔`,
      color: color?.(key),
    }))
    .sort((a, b) => b.value - a.value)
}
function categoryColor(id: string, ledger: Ledger): string | undefined {
  return ledger.categories.find((category) => category.categoryId === id)?.color
}
function comparisonColor(key: string): string {
  let hash = 0
  for (const character of key) hash = (hash * 31 + character.codePointAt(0)!) >>> 0
  return palette[hash % palette.length]
}
function knownBalances(rows: { tx: Transaction }[]): Map<string, Map<string, Decimal | null>> {
  const grouped = new Map<string, Map<string, Transaction[]>>()
  for (const { tx } of rows) {
    if (!tx.balance) continue
    let byDate = grouped.get(tx.accountId)
    if (!byDate) {
      byDate = new Map()
      grouped.set(tx.accountId, byDate)
    }
    const hits = byDate.get(tx.bookingDate) ?? []
    hits.push(tx)
    byDate.set(tx.bookingDate, hits)
  }
  const result = new Map<string, Map<string, Decimal | null>>()
  for (const [accountId, byDate] of grouped) {
    const values = new Map<string, Decimal | null>()
    for (const [date, hits] of byDate) {
      const last = latestBalanceTransaction(hits)
      values.set(date, last ? moneyDecimal(last.balance) : null)
    }
    result.set(accountId, values)
  }
  return result
}
function balanceRows(ledger: Ledger, filter: DateFilter): { tx: Transaction; annotation: undefined }[] {
  return ledger.transactions
    .filter(
      (tx) =>
        tx.currency === filter.currency &&
        (!filter.to || tx.bookingDate <= filter.to) &&
        (!filter.accountIds.length || filter.accountIds.includes(tx.accountId)),
    )
    .map((tx) => ({ tx, annotation: undefined }))
}
function balanceTimeline(ledger: Ledger, filter: DateFilter) {
  const balances = knownBalances(balanceRows(ledger, filter))
  const dates = [...new Set([...balances.values()].flatMap((items) => [...items.keys()]))].filter(
    (date) => !filter.from || date >= filter.from,
  )
  if (filter.from) dates.push(filter.from)
  if (filter.to) dates.push(filter.to)
  dates.sort()
  const uniqueDates = [...new Set(dates)]
  const carried = new Map<string, Map<string, { value: Decimal | null; asOf: string }>>()
  for (const [id, observations] of balances) {
    const ordered = [...observations].sort((a, b) => a[0].localeCompare(b[0]))
    const byDate = new Map<string, { value: Decimal | null; asOf: string }>()
    let index = 0,
      last: { value: Decimal | null; asOf: string } = { value: null, asOf: '' }
    for (const date of uniqueDates) {
      while (index < ordered.length && ordered[index]![0] <= date) {
        last = { value: ordered[index]![1], asOf: ordered[index]![0] }
        index++
      }
      byDate.set(date, { ...last })
    }
    carried.set(id, byDate)
  }
  return { dates: uniqueDates, carried }
}
function monthlyCategory(analytics: Analytics, ledger: Ledger, percent: boolean, line = false): ChartView {
  const months = analytics.monthly.map((x) => x.key)
  const byCategory = new Map<string, Map<string, Decimal>>()
  for (const { tx, annotation, effectiveSigned } of analytics.expenseRows)
    if (effectiveSigned.lt(0)) {
      const parent =
        ledger.categories.find(
          (c) =>
            c.categoryId ===
            effectiveExpenseCategory(tx, annotation, ledger.categories, ledger.settings.ownerName),
        )?.parentId ?? effectiveExpenseCategory(tx, annotation, ledger.categories, ledger.settings.ownerName)
      const month = monthKey(tx.bookingDate)
      let values = byCategory.get(parent)
      if (!values) {
        values = new Map()
        byCategory.set(parent, values)
      }
      values.set(month, (values.get(month) ?? new Decimal(0)).plus(effectiveSigned.abs()))
    }
  const keys = [...byCategory]
    .sort((a, b) =>
      (analytics.categories.get(b[0])?.amount ?? new Decimal(0)).comparedTo(
        analytics.categories.get(a[0])?.amount ?? new Decimal(0),
      ),
    )
    .map((x) => x[0])
  const visible = line ? keys.slice(0, 5) : keys
  const series = visible.map((key) => ({
    id: key,
    name: categoryLabel(key, ledger.categories),
    color: categoryColor(key, ledger),
    type: (line ? 'line' : 'bar') as 'line' | 'bar',
    stack: line ? undefined : 'categories',
    data: months.map((m) => {
      const value = byCategory.get(key)?.get(m) ?? new Decimal(0)
      const total = analytics.monthly.find((x) => x.key === m)?.gross ?? new Decimal(0)
      return percent ? (total.gt(0) ? n(value.div(total).mul(100)) : null) : n(value)
    }),
  }))
  const rows = months.map((month, index) => ({
    statKey: month,
    label: month,
    value: series.reduce((sum, item) => sum + (item.data[index] ?? 0), 0),
    series: Object.fromEntries(series.map((item) => [item.name, item.data[index] ?? null])),
    extra: percent ? '单位：%，以当月有效支出为分母' : '单位：当前币种有效支出',
  }))
  return view(axis(months, series, false, percent), rows)
}
function calendar(analytics: Analytics, month = false): ChartView {
  const dates = analytics.daily.filter((d) => d.covered || d.count)
  if (!dates.length) return { option: null, rows: [], reason: '没有确认覆盖或已记录的日期' }
  const last = dates.at(-1)!.key
  const range = month ? last.slice(0, 7) : last.slice(0, 4)
  const chosen = dates.filter((d) => d.key.startsWith(range))
  const rows = chosen.map((d) => ({ label: d.key, value: n(d.gross) }))
  const max = Math.max(...rows.map((x) => x.value), 1)
  return view(
    {
      tooltip: {
        formatter: (p: { data?: [string, number] }) =>
          `${p.data?.[0] ?? ''}<br/>支出总额：${p.data?.[1] ?? 0}`,
      },
      visualMap: {
        min: 0,
        max,
        calculable: true,
        orient: 'horizontal',
        left: 'center',
        bottom: 4,
        inRange: { color: ['#e7f0f7', '#b5d1e7', '#719fc8', '#255b91'] },
      },
      calendar: {
        range,
        top: 35,
        left: 38,
        right: 25,
        cellSize: month ? [37, 37] : [16, 17],
        yearLabel: { show: false },
        monthLabel: { color: '#62738a' },
        dayLabel: { firstDay: 1, color: '#62738a' },
        itemStyle: { borderColor: '#fff', borderWidth: 3 },
      },
      series: [{ type: 'heatmap', coordinateSystem: 'calendar', data: rows.map((x) => [x.label, x.value]) }],
    } as EChartsOption,
    rows,
  )
}
function rawChartDataset(id: string, analytics: Analytics, ledger: Ledger, filter: DateFilter): ChartView {
  const d = analytics.daily,
    m = analytics.monthly,
    w = analytics.weekly,
    y = analytics.yearly
  const dailyRows = (get: (b: Bucket) => Decimal) =>
    d.filter((b) => b.count || b.covered).map((b) => ({ label: b.key, value: n(get(b)) }))
  const monthDisplay = (key: string) => {
    const first = `${key}-01`
    const [year, month] = key.split('-').map(Number)
    const last = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10)
    const recordedFrom = filter.from || d[0]?.key || first
    const start = recordedFrom > first ? recordedFrom : first
    const to = filter.to || d.at(-1)?.key || localToday()
    const end = to < last ? to : last
    return {
      label: start > first || end < last ? `${key}（部分）` : key,
      extra: `${start} 至 ${end}；${d.filter((day) => day.key.startsWith(key)).every((day) => day.covered) ? '确认覆盖' : '仅已记录范围，未记录日期未知'}`,
    }
  }
  const monthRows = (get: (b: Bucket) => Decimal) =>
    m.map((b) => ({ ...monthDisplay(b.key), value: n(get(b)) }))
  const monthLabels = m.map((b) => monthDisplay(b.key).label)
  const monthBase = m.at(-1)?.key ?? ''
  const monthDays = d.filter((b) => b.key.startsWith(monthBase))
  switch (id) {
    case 'C01': {
      const rows = d.filter((b) => b.count || b.covered).map((b) => ({ label: b.key, value: n(b.gross) }))
      return view(
        axis(
          d.map((b) => b.key),
          [{ name: '支出总额', data: d.map((b) => present(b, b.gross)) }],
        ),
        rows,
      )
    }
    case 'C02':
      return view(
        axis(
          d.map((x) => x.key),
          [
            { name: '收入（正数）', data: d.map((x) => present(x, x.inflow)) },
            { name: '支出（负数）', data: d.map((x) => present(x, x.outflow)) },
          ],
        ),
        d
          .filter((b) => b.count || b.covered)
          .map((b) => ({
            label: b.key,
            value: n(b.inflow.minus(b.outflow)),
            extra: `收入 ${n(b.inflow)}；支出 ${n(b.outflow)}`,
          })),
      )
    case 'C03':
      return view(
        axis(
          d.map((x) => x.key),
          [{ name: '结余', data: d.map((x) => present(x, x.inflow.minus(x.outflow))) }],
        ),
        dailyRows((b) => b.inflow.minus(b.outflow)),
      )
    case 'C04':
      return view(
        axis(
          w.map((x) => x.key),
          [{ name: '支出总额', data: w.map((x) => n(x.gross)) }],
        ),
        w.map((x) => ({ label: x.key, value: n(x.gross) })),
      )
    case 'C05':
      return view(
        axis(monthLabels, [{ name: '支出总额', type: 'line', data: m.map((x) => n(x.gross)) }]),
        monthRows((b) => b.gross),
      )
    case 'C06':
      return view(
        axis(monthLabels, [
          { name: '收入（正数）', data: m.map((x) => n(x.inflow)) },
          { name: '支出（负数）', data: m.map((x) => n(x.outflow)) },
        ]),
        m.map((b) => ({
          ...monthDisplay(b.key),
          value: n(b.inflow.minus(b.outflow)),
          extra: `收入 ${n(b.inflow)}；支出 ${n(b.outflow)}；统计 ${monthDisplay(b.key).extra}`,
        })),
      )
    case 'C07':
      return view(
        axis(monthLabels, [{ name: '结余', data: m.map((x) => n(x.inflow.minus(x.outflow))) }]),
        monthRows((b) => b.inflow.minus(b.outflow)),
      )
    case 'C08': {
      const rows = m
        .filter((x) => x.income.gt(0))
        .map((x) => ({
          ...monthDisplay(x.key),
          value: n(x.inflow.minus(x.outflow).div(x.inflow).mul(100)),
        }))
      return view(
        axis(
          monthLabels,
          [
            {
              name: '结余率',
              type: 'line',
              data: m.map((x) =>
                x.inflow.gt(0) ? n(x.inflow.minus(x.outflow).div(x.inflow).mul(100)) : null,
              ),
            },
          ],
          false,
          true,
        ),
        rows,
      )
    }
    case 'C09': {
      const averages = d.map((b, i) => {
        const window = d.slice(Math.max(0, i - 6), i + 1)
        return {
          label: b.key,
          value:
            window.length === 7
              ? n(window.reduce((sum, day) => sum.plus(day.net), new Decimal(0)).div(7))
              : null,
        }
      })
      const rows = averages.filter((row): row is { label: string; value: number } => row.value !== null)
      return view(
        axis(
          averages.map((x) => x.label),
          [
            {
              name: '七日平均',
              type: 'line',
              data: averages.map((x) => x.value),
            },
          ],
        ),
        rows,
        '选中范围不足连续七个自然日',
      )
    }
    case 'C10': {
      let total = new Decimal(0)
      const rows = monthDays.map((b) => ({ label: b.key, value: n((total = total.plus(b.net))) }))
      return view(
        axis(
          rows.map((x) => x.label),
          [
            {
              name: '累计支出',
              type: 'line',
              area: true,
              data: rows.map((x) => x.value),
            },
          ],
        ),
        rows,
      )
    }
    case 'C11': {
      const months = m.slice(-2).map((b) => b.key)
      if (months.length < 2 || addDays(`${months[1]}-01`, -1).slice(0, 7) !== months[0])
        return { option: null, rows: [], reason: '需要两个相邻自然月' }
      const monthLength = (month: string) => {
        const [year, number] = month.split('-').map(Number)
        return new Date(Date.UTC(year!, number!, 0)).getUTCDate()
      }
      const firstDay = Math.max(
        ...months.map((month) => Number(d.find((day) => day.key.startsWith(month))?.key.slice(8) ?? 1)),
      )
      const lastDay = Math.min(
        ...months.map(monthLength),
        ...months.map((month) =>
          Number(
            d
              .filter((day) => day.key.startsWith(month))
              .at(-1)
              ?.key.slice(8) ?? 31,
          ),
        ),
      )
      if (firstDay > lastDay) return { option: null, rows: [], reason: '选中范围没有相同日序的可比较区间' }
      const days = Array.from({ length: lastDay - firstDay + 1 }, (_, i) =>
        String(firstDay + i).padStart(2, '0'),
      )
      const series = months.map((month) => {
        let total = new Decimal(0)
        return {
          id: month,
          name: month,
          type: 'line' as const,
          data: days.map((day) => {
            const bucket = d.find((b) => b.key === `${month}-${day}`)
            total = total.plus(bucket?.gross ?? 0)
            return bucket && (bucket.count || bucket.covered) ? n(total) : null
          }),
        }
      })
      const rows = days.map((day, index) => ({
        statKey: day,
        label: day,
        value: series[1]!.data[index] ?? 0,
        series: Object.fromEntries(series.map((item) => [item.name, item.data[index]!])),
        extra: `相同日序 ${firstDay}—${lastDay} 日；选中区间内已记录支出累计，非完整月`,
      }))
      return view(axis(days, series), rows)
    }
    case 'C12': {
      const year = y.at(-1)?.key ?? ''
      let total = new Decimal(0)
      const rows = d
        .filter((b) => b.key.startsWith(year))
        .map((b) => ({ label: b.key, value: n((total = total.plus(b.net))) }))
      return view(
        axis(
          rows.map((x) => x.label),
          [{ name: '选中范围累计支出', type: 'line', area: true, data: rows.map((x) => x.value) }],
        ),
        rows,
      )
    }
    case 'C13': {
      const rows = basicRows(
        analytics.categories,
        (k) => categoryLabel(k, ledger.categories),
        (k) => categoryColor(k, ledger),
      )
      return view(pie(rows, '支出总额'), rows)
    }
    case 'C14': {
      const rows = basicRows(
        analytics.categories,
        (k) => categoryLabel(k, ledger.categories),
        (k) => categoryColor(k, ledger),
      )
      return view(rank(rows), rows)
    }
    case 'C15': {
      const rows = [...analytics.categories].map(([k, v]) => ({
        key: k,
        label: categoryLabel(k, ledger.categories),
        value: v.count,
        extra: `${n(v.amount)} ${filter.currency}`,
        color: categoryColor(k, ledger),
      }))
      rows.sort((a, b) => b.value - a.value || a.key.localeCompare(b.key))
      return view(rank(rows, '笔数'), rows)
    }
    case 'C16':
    case 'C17': {
      const rows = basicRows(
        analytics.categories,
        (k) => categoryLabel(k, ledger.categories),
        (k) => categoryColor(k, ledger),
      )
      const children = [...analytics.categories].map(([categoryId, total]) => {
        const descendants = [...analytics.subcategories]
          .filter(([id]) => ledger.categories.find((c) => c.categoryId === id)?.parentId === categoryId)
          .map(([id, v]) => ({ id, name: categoryLabel(id, ledger.categories), value: n(v.amount) }))
        const direct = analytics.subcategories.get(categoryId)?.amount
        if (direct?.gt(0) && descendants.length)
          descendants.push({ id: `${categoryId}:direct`, name: '本级直接支出', value: n(direct) })
        return {
          id: categoryId,
          name: categoryLabel(categoryId, ledger.categories),
          value: n(total.amount),
          itemStyle: { color: categoryColor(categoryId, ledger) },
          ...(descendants.length ? { children: descendants } : {}),
        }
      })
      return view(
        {
          color: palette,
          tooltip: { formatter: '{b}: {c}' },
          series: [
            id === 'C16'
              ? {
                  type: 'treemap',
                  data: children,
                  roam: false,
                  leafDepth: 1,
                  breadcrumb: { show: true },
                  label: { show: true, formatter: '{b}' },
                }
              : { type: 'sunburst', data: children, radius: ['18%', '85%'], label: { rotate: 'radial' } },
          ],
        } as EChartsOption,
        rows,
      )
    }
    case 'C18':
      return monthlyCategory(analytics, ledger, false)
    case 'C19':
      return monthlyCategory(analytics, ledger, true)
    case 'C20':
      return monthlyCategory(analytics, ledger, false, true)
    case 'C21':
      return calendar(analytics)
    case 'C22':
      return calendar(analytics, true)
    case 'C23': {
      const days = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
      const values = days.map(() => new Decimal(0))
      for (const b of d) {
        const day = new Date(`${b.key}T00:00:00Z`).getUTCDay()
        values[day === 0 ? 6 : day - 1] = values[day === 0 ? 6 : day - 1].plus(b.gross)
      }
      const rows = days.map((label, i) => ({ label, value: n(values[i]) }))
      return view(axis(days, [{ name: '支出总额', data: rows.map((x) => x.value) }]), rows)
    }
    case 'C24': {
      const matrix = new Map<string, Decimal>()
      let count = 0
      for (const { tx, effectiveSigned } of analytics.flowRows)
        if (effectiveSigned.lt(0) && tx.transactionTime) {
          const day = new Date(`${tx.bookingDate}T00:00:00Z`).getUTCDay()
          const key = `${day === 0 ? 6 : day - 1}-${Number(tx.transactionTime.slice(0, 2))}`
          matrix.set(key, (matrix.get(key) ?? new Decimal(0)).plus(effectiveSigned.abs()))
          count++
        }
      const rows = [...matrix].map(([label, value]) => ({ label, value: n(value) }))
      return view(
        {
          tooltip: { position: 'top' },
          grid: { top: 20, bottom: 60, left: 60, right: 25 },
          xAxis: { type: 'category', data: Array.from({ length: 24 }, (_, i) => `${i}时`) },
          yAxis: { type: 'category', data: ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] },
          visualMap: {
            min: 0,
            max: Math.max(...rows.map((x) => x.value), 1),
            calculable: true,
            orient: 'horizontal',
            bottom: 0,
            left: 'center',
            inRange: { color: ['#e8f0f7', '#4175b5'] },
          },
          series: [
            {
              type: 'heatmap',
              data: [...matrix].map(([key, value]) => [
                Number(key.split('-')[1]),
                Number(key.split('-')[0]),
                n(value),
              ]),
            },
          ],
        } as EChartsOption,
        rows,
        `仅 ${count} 笔有可信时间`,
      )
    }
    case 'C25':
      return view(
        axis(
          d.map((x) => x.key),
          [{ name: '消费笔数', data: d.map((x) => (x.covered || x.count ? x.expenseCount : null)) }],
        ),
        d.filter((x) => x.covered || x.count).map((x) => ({ label: x.key, value: x.expenseCount })),
      )
    case 'C26': {
      const bounds = [0, 20, 50, 100, 200, 500, 1000, Infinity]
      const counts = Array(7).fill(0) as number[]
      for (const { effectiveSigned } of analytics.flowRows)
        if (effectiveSigned.lt(0)) {
          const v = effectiveSigned.abs()
          const i = bounds.findIndex((b, j) => j < bounds.length - 1 && v.gte(b) && v.lt(bounds[j + 1]!))
          if (i >= 0) counts[i]++
        }
      const rows = counts.map((value, i) => ({
        label: i === 6 ? '1000+' : `${bounds[i]}–${bounds[i + 1]}`,
        value,
      }))
      return view(
        axis(
          rows.map((x) => x.label),
          [{ name: '笔数', data: counts }],
        ),
        analytics.expenseCount ? rows : [],
      )
    }
    case 'C28': {
      const rows = analytics.flowRows
        .filter((row) => row.effectiveSigned.lt(0))
        .map(({ tx, effectiveSigned }) => ({
          key: tx.txId,
          label: tx.bookingDate,
          value: n(effectiveSigned.abs()),
        }))
      return view(
        {
          tooltip: { trigger: 'item' },
          xAxis: { type: 'time' },
          yAxis: { type: 'value' },
          dataZoom: [{ type: 'inside' }, { type: 'slider' }],
          series: [{ type: 'scatter', symbolSize: 8, data: rows.map((x) => [x.label, x.value]) }],
        } as EChartsOption,
        rows,
      )
    }
    case 'C29': {
      const rows = analytics.flowRows
        .filter((row) => row.effectiveSigned.lt(0))
        .map(({ tx, effectiveSigned }) => ({
          key: tx.txId,
          label: `${tx.bookingDate} · ${tx.counterpartyName || tx.summary || '未知'}`,
          value: n(effectiveSigned.abs()),
        }))
        .sort((a, b) => b.value - a.value)
        .slice(0, 10)
      return view(rank(rows), rows)
    }
    case 'C30': {
      const rows = basicRows(analytics.merchants, (k) => k, comparisonColor)
      return view(rank(rows), rows)
    }
    case 'C31': {
      const rows = [...analytics.merchants]
        .map(([k, v]) => ({
          label: k,
          value: v.count,
          extra: `金额 ${n(v.amount)}`,
          color: comparisonColor(k),
        }))
        .sort((a, b) => b.value - a.value)
      return view(rank(rows, '笔数'), rows)
    }
    case 'C32': {
      const rows = [...analytics.merchants]
        .filter(([, v]) => v.count >= 2)
        .map(([k, v]) => ({
          label: k,
          value: n(v.amount.div(v.count)),
          extra: `${v.count} 笔`,
          color: comparisonColor(k),
        }))
        .sort((a, b) => b.value - a.value)
      return view(rank(rows, '客单价'), rows, '没有交易次数至少两笔的商户')
    }
    case 'C33': {
      const merchant = [...analytics.merchants].sort((a, b) => b[1].amount.comparedTo(a[1].amount))[0]?.[0]
      const rows = m.map((b) => ({
        label: b.key,
        value: n(
          analytics.expenseRows
            .filter(
              ({ tx, annotation }) =>
                (annotation?.merchantKey || tx.counterpartyName.trim() || '未知商户') === merchant &&
                monthKey(tx.bookingDate) === b.key &&
                moneyDecimal(tx.amount).lt(0),
            )
            .reduce((a, row) => a.plus(row.effectiveSigned.abs()), new Decimal(0)),
        ),
      }))
      return view(
        axis(
          rows.map((x) => x.label),
          [{ name: merchant || '商户', type: 'line', data: rows.map((x) => x.value) }],
        ),
        merchant ? rows : [],
        '没有已确认消费商户',
      )
    }
    case 'C34': {
      const sorted = basicRows(analytics.merchants, (k) => k)
      let cumulative = 0
      const total = sorted.reduce((a, x) => a + x.value, 0)
      const rows = sorted.map((x) => ({
        label: x.label,
        value: total ? Math.round(((cumulative += x.value) / total) * 10000) / 100 : 0,
        extra: `金额 ${x.value}`,
      }))
      return view(
        axis(
          rows.map((x) => x.label),
          [{ name: '累计占比', type: 'line', data: rows.map((x) => x.value) }],
          false,
          true,
        ),
        rows,
      )
    }
    case 'C35': {
      const rows = analytics.balances
        .filter((x) => x.value !== null)
        .map((x) => ({
          key: x.account.accountId,
          label: x.account.displayName,
          value: n(moneyDecimal(x.value)),
          extra: `截至 ${x.date}`,
        }))
      const useBars = rows.some((row) => row.value <= 0)
      return view(
        useBars
          ? axis(
              rows.map((row) => row.label),
              [
                { name: '非负余额', data: rows.map((row) => Math.max(0, row.value)) },
                { name: '负余额', data: rows.map((row) => Math.min(0, row.value)) },
              ],
              true,
            )
          : pie(
              rows.filter((row) => row.value > 0),
              '账户余额',
            ),
        rows,
        '没有可确定的账户余额',
      )
    }
    case 'C36': {
      const { dates, carried } = balanceTimeline(ledger, filter)
      const ids = [...carried.keys()]
      const series = ids.map((id) => ({
        id,
        name: ledger.accounts.find((a) => a.accountId === id)?.displayName ?? id,
        type: 'line' as const,
        step: 'end' as const,
        data: dates.map((date) => {
          const value = carried.get(id)?.get(date)?.value
          return value == null ? null : n(value)
        }),
      }))
      const rows = dates.flatMap((date) =>
        ids.flatMap((id) => {
          const observation = carried.get(id)?.get(date)
          return observation?.value == null
            ? []
            : [
                {
                  key: id,
                  label: `${date} · ${ledger.accounts.find((a) => a.accountId === id)?.displayName ?? id}`,
                  value: n(observation.value),
                  extra: `截至最近记录 ${observation.asOf}；期间无新记录时沿用，不代表每日银行实测`,
                },
              ]
        }),
      )
      return view(axis(dates, series), rows, '没有可确定顺序的历史余额依据')
    }
    case 'C37': {
      const { dates, carried } = balanceTimeline(ledger, filter)
      const ids = ledger.accounts
        .filter(
          (a) =>
            (!filter.accountIds.length || filter.accountIds.includes(a.accountId)) &&
            ledger.transactions.some((tx) => tx.accountId === a.accountId && tx.currency === filter.currency),
        )
        .map((a) => a.accountId)
      const rows = dates.flatMap((date) => {
        const coveredAll = ids.every((id) =>
          ledger.coverage.some(
            (c) =>
              c.confirmed &&
              c.accountId === id &&
              c.currency === filter.currency &&
              c.startDate <= date &&
              c.endDate >= date,
          ),
        )
        const observations = ids.map((id) => carried.get(id)?.get(date))
        return ids.length && coveredAll && observations.every((item) => item?.value != null)
          ? [
              {
                label: date,
                value: n(observations.reduce((sum, item) => sum.plus(item!.value!), new Decimal(0))),
                extra: `各账户截至最近记录合计；依据日期：${observations.map((item) => item!.asOf).join('、')}`,
              },
            ]
          : []
      })
      return view(
        axis(dates, [
          {
            name: '截至最近记录余额合计',
            type: 'line',
            step: 'end',
            data: dates.map((date) => rows.find((row) => row.label === date)?.value ?? null),
          },
        ]),
        rows,
        '部分账户缺少可信余额，不能计算合计',
      )
    }
    case 'C38': {
      const rows = [...analytics.banks].map(([label, v]) => ({
        label,
        value: n(v.inflow.minus(v.outflow)),
        extra: `流入 ${n(v.inflow)}；流出 ${n(v.outflow)}`,
      }))
      return view(
        axis(
          rows.map((x) => x.label),
          [
            { name: '资金流入', data: [...analytics.banks].map(([, v]) => n(v.inflow)) },
            { name: '资金流出', data: [...analytics.banks].map(([, v]) => n(v.outflow)) },
          ],
        ),
        rows,
      )
    }
    case 'C39': {
      const rows = [...analytics.banks]
        .filter(([, v]) => v.expense.gt(0))
        .map(([label, v]) => ({ label, value: n(v.expense) }))
      return view(pie(rows, '支出总额'), rows)
    }
    case 'C40': {
      const rows = [...analytics.revenueSources]
        .filter(([, v]) => v.gt(0))
        .map(([k, v]) => ({ key: k, label: categoryLabel(k, ledger.categories), value: n(v) }))
      return view(pie(rows, '收入（正数）'), rows)
    }
    case 'C48': {
      const counts = new Map<string, number>()
      for (const { tx, annotation } of analytics.expenseRows) {
        const key =
          effectiveExpenseCategory(tx, annotation, ledger.categories, ledger.settings.ownerName) ===
          'uncategorized'
            ? '待分类'
            : annotation?.classificationStatus === 'manual'
              ? '人工确认'
              : annotation?.classificationStatus === 'rule'
                ? '规则建议'
                : '待确认'
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
      const rows = [...counts].map(([label, value]) => ({ label, value }))
      return view(pie(rows, '笔数'), rows)
    }
    case 'C49': {
      const covered = new Map<string, Set<string>>()
      for (const c of ledger.coverage) {
        if (
          !c.confirmed ||
          c.currency !== filter.currency ||
          (filter.accountIds.length && !filter.accountIds.includes(c.accountId))
        )
          continue
        const from = filter.from && filter.from > c.startDate ? filter.from : c.startDate
        const to = filter.to && filter.to < c.endDate ? filter.to : c.endDate
        if (from > to) continue
        const days = covered.get(c.accountId) ?? new Set<string>()
        for (const date of datesBetween(from, to)) days.add(date)
        covered.set(c.accountId, days)
      }
      const rows = [...covered].map(([id, days]) => ({
        key: id,
        label: ledger.accounts.find((a) => a.accountId === id)?.displayName ?? id,
        value: days.size,
        extra: '所选范围内覆盖区间并集，重叠日期仅计一次',
      }))
      return view(rank(rows, '确认覆盖天数'), rows, '尚未登记确认的账单覆盖区间')
    }
    case 'C50':
      return view(
        axis(
          y.map((x) => x.key),
          [
            { name: '收入（正数）', data: y.map((x) => n(x.inflow)) },
            { name: '支出（负数）', data: y.map((x) => n(x.outflow)) },
          ],
        ),
        y.map((x) => ({ label: x.key, value: n(x.inflow.minus(x.outflow)) })),
      )
    default:
      return { option: null, rows: [], reason: '此分析视图需要更多数据或尚未实现' }
  }
}

export type ChartSelection = {
  statKey?: string
  chartId: string
  label: string
  seriesName?: string
  seriesId?: string
  dataIndex?: number
  key?: string
  value?: number
}
export function chartDataset(
  id: string,
  analytics: Analytics,
  ledger: Ledger,
  filter: DateFilter,
): ChartView {
  const result = rawChartDataset(id, analytics, ledger, filter)
  const option = result.option as {
    xAxis?: { data?: string[] }
    yAxis?: { data?: string[] }
    series?: { name?: string; data?: unknown[] }[]
  } | null
  const series = Array.isArray(option?.series)
    ? option.series.filter((item) => item.name && Array.isArray(item.data))
    : []
  const labels = option?.xAxis?.data ?? option?.yAxis?.data
  if (series.length > 1 && labels)
    for (const row of result.rows) {
      const index = labels.indexOf(row.label)
      if (index < 0) continue
      row.series = Object.fromEntries(
        series.map((item) => {
          const value = item.data?.[index]
          return [item.name!, typeof value === 'number' ? value : null]
        }),
      )
    }
  for (const row of result.rows) row.statKey ??= row.label
  return result
}
export function chartTransactions(
  selection: ChartSelection,
  analytics: Analytics,
  ledger: Ledger,
): Analytics['rows'] {
  const { chartId: id, seriesName = '' } = selection
  const label = selection.statKey ?? selection.label
  const income = selection.seriesId === 'income'
  const expense = selection.seriesId === 'expense'
  let rows = ['C02', 'C03', 'C06', 'C07', 'C08', 'C38', 'C50'].includes(id)
    ? income
      ? analytics.incomeRows
      : expense
        ? analytics.expenseRows
        : analytics.flowRows
    : id === 'C40'
      ? analytics.incomeRows
      : analytics.expenseRows
  const date = /^\d{4}-\d{2}(?:-\d{2})?/.exec(label)?.[0] ?? ''
  const categoryKey = (row: Analytics['rows'][number]) => {
    const sub = effectiveExpenseCategory(row.tx, row.annotation, ledger.categories, ledger.settings.ownerName)
    return ledger.categories.find((c) => c.categoryId === sub)?.parentId ?? sub
  }
  const merchantKey = (row: Analytics['rows'][number]) =>
    row.annotation?.merchantKey || row.tx.counterpartyName.trim() || '未知商户'
  if (['C01', 'C02', 'C03', 'C21', 'C22', 'C25'].includes(id))
    return rows.filter((row) => row.tx.bookingDate === date)
  if (id === 'C04') return rows.filter((row) => weekKey(row.tx.bookingDate) === date)
  if (['C05', 'C06', 'C07', 'C08'].includes(id))
    return rows.filter((row) => row.tx.bookingDate.startsWith(date.slice(0, 7)))
  if (id === 'C09')
    return rows.filter((row) => row.tx.bookingDate >= addDays(date, -6) && row.tx.bookingDate <= date)
  if (id === 'C11') {
    const months = analytics.monthly.slice(-2).map((month) => month.key),
      firstDay = Math.max(
        ...months.map((month) =>
          Number(analytics.daily.find((day) => day.key.startsWith(month))?.key.slice(8) ?? 1),
        ),
      )
    return rows.filter(
      (row) =>
        (seriesName
          ? row.tx.bookingDate.startsWith(selection.seriesId || seriesName)
          : months.some((month) => row.tx.bookingDate.startsWith(month))) &&
        Number(row.tx.bookingDate.slice(8)) >= firstDay &&
        Number(row.tx.bookingDate.slice(8)) <= Number(label),
    )
  }
  if (['C10'].includes(id))
    return rows.filter(
      (row) =>
        row.tx.bookingDate.startsWith(
          selection.seriesName && /^\d{4}-\d{2}$/.test(selection.seriesName)
            ? selection.seriesName
            : date.slice(0, 7),
        ) &&
        row.tx.bookingDate <=
          (date.length === 10 ? date : `${selection.seriesName}-${label.padStart(2, '0')}`),
    )
  if (id === 'C12')
    return rows.filter((row) => row.tx.bookingDate.startsWith(date.slice(0, 4)) && row.tx.bookingDate <= date)
  if (id === 'C50') return rows.filter((row) => row.tx.bookingDate.startsWith(label.slice(0, 4)))
  if (['C13', 'C14', 'C15', 'C16', 'C17'].includes(id)) {
    const key =
      selection.key ??
      chartDataset(id, analytics, ledger, {
        from: '',
        to: '',
        accountIds: [],
        currency: '',
        nature: '',
        categoryId: '',
        merchant: '',
        search: '',
      }).rows.find((row) => row.label === label)?.key
    if (!key) return []
    return rows.filter((row) =>
      key.endsWith(':direct')
        ? effectiveExpenseCategory(row.tx, row.annotation, ledger.categories, ledger.settings.ownerName) ===
          key.slice(0, -7)
        : categoryKey(row) === key ||
          effectiveExpenseCategory(row.tx, row.annotation, ledger.categories, ledger.settings.ownerName) ===
            key,
    )
  }
  if (['C18', 'C19', 'C20'].includes(id)) {
    const key = selection.seriesId || selection.key
    return rows.filter(
      (row) =>
        row.tx.bookingDate.startsWith(date.slice(0, 7)) &&
        (key ? categoryKey(row) === key : categoryLabel(categoryKey(row), ledger.categories) === seriesName),
    )
  }
  if (id === 'C23')
    return rows.filter(
      (row) =>
        ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][
          new Date(`${row.tx.bookingDate}T00:00:00Z`).getUTCDay()
        ] === label,
    )
  if (id === 'C24')
    return rows.filter((row) => {
      const weekday = new Date(`${row.tx.bookingDate}T00:00:00Z`).getUTCDay()
      return (
        `${weekday === 0 ? 6 : weekday - 1}-${Number(row.tx.transactionTime?.slice(0, 2))}` === label &&
        row.tx.transactionTime
      )
    })
  if (id === 'C26') {
    const bounds = [0, 20, 50, 100, 200, 500, 1000, Infinity],
      index = selection.dataIndex ?? -1
    return rows.filter(
      (row) =>
        index >= 0 &&
        row.effectiveSigned.abs().gte(bounds[index]!) &&
        (bounds[index + 1] === Infinity || row.effectiveSigned.abs().lt(bounds[index + 1]!)),
    )
  }
  if (['C28', 'C29'].includes(id)) {
    const key =
      selection.key ??
      rawChartDataset(id, analytics, ledger, {
        from: '',
        to: '',
        accountIds: [],
        currency: '',
        nature: '',
        categoryId: '',
        merchant: '',
        search: '',
      }).rows[selection.dataIndex ?? -1]?.key
    return rows.filter((row) => row.tx.txId === key)
  }
  if (id === 'C34') {
    const merchants = [...analytics.merchants]
      .sort((a, b) => b[1].amount.comparedTo(a[1].amount))
      .map(([key]) => key)
    const index = merchants.indexOf(label)
    return rows.filter((row) => merchants.slice(0, index + 1).includes(merchantKey(row)))
  }
  if (['C30', 'C31', 'C32'].includes(id)) return rows.filter((row) => merchantKey(row) === label)
  if (id === 'C33') {
    const merchant = [...analytics.merchants].sort((a, b) => b[1].amount.comparedTo(a[1].amount))[0]?.[0]
    return rows.filter(
      (row) => merchantKey(row) === merchant && row.tx.bookingDate.startsWith(date.slice(0, 7)),
    )
  }
  if (['C38', 'C39'].includes(id))
    return rows.filter(
      (row) =>
        (ledger.accounts.find((a) => a.accountId === row.tx.accountId)?.bankName ?? '未知银行') === label,
    )
  if (id === 'C40')
    return rows.filter((row) => {
      const key =
        ledger.categories.find(
          (category) => category.categoryId === row.annotation?.categoryId && category.kind === 'income',
        )?.categoryId ?? '未分类流入'
      return selection.key ? key === selection.key : categoryLabel(key, ledger.categories) === label
    })
  if (id === 'C48')
    return rows.filter((row) => {
      const category = effectiveExpenseCategory(
        row.tx,
        row.annotation,
        ledger.categories,
        ledger.settings.ownerName,
      )
      return (
        (category === 'uncategorized'
          ? '待分类'
          : row.annotation?.classificationStatus === 'manual'
            ? '人工确认'
            : row.annotation?.classificationStatus === 'rule'
              ? '规则建议'
              : '待确认') === label
      )
    })
  // Balance and coverage values are evidence metrics, not sums of transaction amounts.
  rows = analytics.rows
  if (['C35', 'C36', 'C37'].includes(id)) {
    const accountIds =
      id === 'C37'
        ? analytics.balances.map((item) => item.account.accountId)
        : [
            id === 'C35'
              ? (selection.key ?? ledger.accounts.find((a) => a.displayName === label)?.accountId)
              : ledger.accounts.find(
                  (a) =>
                    a.accountId === selection.seriesId ||
                    a.displayName === seriesName ||
                    a.displayName === label.split(' · ')[1],
                )?.accountId,
          ]
    return accountIds.flatMap((accountId) => {
      const candidates = ledger.transactions.filter(
        (tx) =>
          tx.accountId === accountId &&
          tx.currency === (analytics.rows[0]?.tx.currency ?? analytics.balances[0]?.value?.currency) &&
          tx.balance &&
          (!date || tx.bookingDate <= date),
      )
      const lastDate = candidates
        .map((tx) => tx.bookingDate)
        .sort()
        .at(-1)
      const last = latestBalanceTransaction(candidates.filter((tx) => tx.bookingDate === lastDate))
      return last
        ? [
            analysisRow(
              last,
              ledger.annotations.find((a) => a.txId === last.txId),
              ledger.settings.ownerName,
              analytics.refundIndex,
            ),
          ]
        : []
    })
  }
  return []
}
