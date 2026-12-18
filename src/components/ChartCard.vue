<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import * as echarts from 'echarts'
import { chartDataset, type ChartSelection } from '../charts/datasets'
import { chartRegistry } from '../charts/registry'
import type { Analytics } from '../domain/analytics'
import type { DateFilter, Ledger } from '../domain/types'
import { downloadBlob, safeCell } from '../domain/backup'

const props = defineProps<{
  id: string
  analytics: Analytics
  ledger: Ledger
  filter: DateFilter
  privacy: boolean
  compact?: boolean
}>()
const emit = defineEmits<{ point: [selection: ChartSelection] }>()
const definition = computed(() => chartRegistry.find((x) => x.id === props.id)!)
const ranked = computed(() => ['C14', 'C15', 'C29', 'C30', 'C31', 'C32', 'C49'].includes(props.id))
const displayTitle = computed(() =>
  props.id === 'C10'
    ? `${props.analytics.monthly.at(-1)?.key ?? ''} 选中范围累计支出`
    : props.id === 'C12'
      ? `${props.analytics.yearly.at(-1)?.key ?? ''} 选中范围累计支出`
      : definition.value.title,
)
const visible = ref(false)
const data = computed(() =>
  visible.value || full.value || showTable.value
    ? chartDataset(props.id, props.analytics, props.ledger, props.filter)
    : { option: null, rows: [], reason: '滚动到图表后加载' },
)
const seriesColumns = computed(() => [
  ...new Set(data.value.rows.flatMap((row) => Object.keys(row.series ?? {}))),
])
const cardElement = ref<HTMLElement | null>(null)
const element = ref<HTMLDivElement | null>(null)
const full = ref(false),
  showTable = ref(false),
  zoomAxis = ref<'x' | 'y' | 'both'>('x')
const hasAxes = computed(() => Boolean(data.value.option?.xAxis && data.value.option?.yAxis))
const ready = ref(false)
let instance: echarts.ECharts | null = null
let observer: ResizeObserver | null = null
let visibleObserver: IntersectionObserver | null = null
const renderError = ref('')
let unmounted = false,
  renderScheduled = false
function scheduleRender() {
  if (unmounted || renderScheduled) return
  renderScheduled = true
  void nextTick(() => {
    renderScheduled = false
    if (!unmounted) render()
  })
}
let zoomState: Partial<Record<'x' | 'y', { start: number; end: number }>> = {}
let instanceTheme: 'light' | 'dark' | null = null
const darkColors: Record<string, string> = {
  '#4175b5': '#73a4e2',
  '#5a86bd': '#87b0e6',
  '#269267': '#62c69a',
  '#c94b50': '#f07880',
  '#708198': '#a5b4c8',
  '#62738a': '#a5b4c8',
  '#d7e1eb': '#2a394d',
  '#e8eef4': '#2a394d',
  '#182b43': '#e6edf7',
  '#fff': '#172231',
}
function themed<T>(value: T): T {
  if (typeof value === 'string') return (darkColors[value] ?? value) as T
  if (Array.isArray(value)) return value.map(themed) as T
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, themed(item)])) as T
  return value
}
function darkOption(option: echarts.EChartsOption): echarts.EChartsOption {
  const mapped = themed(option)
  const tooltip = mapped.tooltip as Record<string, unknown> | undefined
  return {
    ...mapped,
    backgroundColor: 'transparent',
    textStyle: { color: '#e6edf7' },
    tooltip: {
      ...tooltip,
      backgroundColor: '#172231',
      borderColor: '#2a394d',
      textStyle: { color: '#e6edf7' },
    },
  }
}
function interactiveOption(option: echarts.EChartsOption): echarts.EChartsOption {
  if (!hasAxes.value) return option
  const x = zoomAxis.value !== 'y'
  const y = zoomAxis.value !== 'x'
  const baseGrid = option.grid && !Array.isArray(option.grid) ? option.grid : {}
  return {
    ...option,
    grid: { ...baseGrid, right: y ? 55 : 24, bottom: x ? 67 : 34 },
    dataZoom: [
      ...(x
        ? [
            {
              type: 'inside' as const,
              xAxisIndex: 0,
              zoomOnMouseWheel: 'ctrl' as const,
              moveOnMouseMove: true,
              moveOnMouseWheel: false,
              filterMode: 'none' as const,
            },
            { type: 'slider' as const, xAxisIndex: 0, height: 17, bottom: 7, filterMode: 'none' as const },
          ]
        : []),
      ...(y
        ? [
            {
              type: 'inside' as const,
              yAxisIndex: 0,
              zoomOnMouseWheel: 'ctrl' as const,
              moveOnMouseMove: true,
              moveOnMouseWheel: false,
              filterMode: 'none' as const,
            },
            { type: 'slider' as const, yAxisIndex: 0, width: 17, right: 5, filterMode: 'none' as const },
          ]
        : []),
    ],
  }
}
function resetZoom() {
  zoomState = {}
  instance?.dispatchAction({ type: 'dataZoom', start: 0, end: 100 })
  render()
}
function selectSeries(index: number, name: string) {
  const row = data.value.rows[index]
  if (!row) return
  const series = data.value.option?.series
  const item = (Array.isArray(series) ? series : series ? [series] : []).find((item) => item.name === name)
  emit('point', {
    chartId: props.id,
    statKey: row.statKey ?? row.label,
    label: row.label,
    seriesId: String(item?.id ?? row.key ?? ''),
    seriesName: name,
    key: row.key,
    dataIndex: index,
    value: row.series?.[name] ?? undefined,
  })
}
function captureZoom() {
  if (!instance || !ready.value || instance.isDisposed()) return
  const current = instance.getOption() as
    { dataZoom?: { xAxisIndex?: unknown; yAxisIndex?: unknown; start?: number; end?: number }[] } | undefined
  for (const zoom of current?.dataZoom ?? []) {
    const value = { start: zoom.start ?? 0, end: zoom.end ?? 100 }
    if (zoom.xAxisIndex != null) zoomState.x = value
    if (zoom.yAxisIndex != null) zoomState.y = value
  }
}
function render() {
  if (unmounted || (!visible.value && !full.value)) return
  if (!element.value || !data.value.option || props.privacy) {
    instance?.dispose()
    instance = null
    ready.value = false
    instanceTheme = null
    return
  }
  // Visibility belongs to the card; the canvas may still have no layout while a parent is hidden.
  if (!element.value.clientWidth || !element.value.clientHeight) return
  try {
    const theme = props.ledger.settings.theme
    if (instance && instanceTheme !== theme) {
      captureZoom()
      instance.dispose()
      instance = null
      ready.value = false
    }
    captureZoom()
    if (!instance) {
      instance = echarts.init(element.value, undefined, { renderer: 'canvas' })
      instanceTheme = theme
      instance.on('click', (p) => {
        const datum = p.data as { id?: string } | undefined
        const value = Array.isArray(p.value) ? p.value : null
        const label =
          props.id === 'C24' && value ? `${value[1]}-${value[0]}` : String(p.name || (value ? value[0] : ''))
        const row = data.value.rows.find((row) => row.label === label) ?? data.value.rows[p.dataIndex]
        emit('point', {
          chartId: props.id,
          statKey: row?.statKey ?? label,
          label,
          seriesName: p.seriesName,
          seriesId: String((p as unknown as { seriesId?: string }).seriesId ?? ''),
          dataIndex: p.dataIndex,
          key: datum?.id ?? row?.key,
          value: typeof p.value === 'number' ? p.value : value ? Number(value.at(-1)) : undefined,
        })
      })
    }
    const option = interactiveOption(data.value.option)
    if (Array.isArray(option.dataZoom))
      option.dataZoom = option.dataZoom.map((zoom) => {
        const z = zoom as { xAxisIndex?: unknown; yAxisIndex?: unknown }
        return {
          ...zoom,
          ...(z.xAxisIndex != null ? zoomState.x : z.yAxisIndex != null ? zoomState.y : undefined),
        }
      })
    instance.setOption(theme === 'dark' ? darkOption(option) : option, { notMerge: true })
    renderError.value = ''
    ready.value = true
  } catch {
    renderError.value = '图表绘制失败，可重试或打开数据表查看。'
    instance?.dispose()
    instance = null
    ready.value = false
    instanceTheme = null
    return
  }
  void nextTick(() => {
    if (!unmounted && instance && !instance.isDisposed()) instance.resize()
  })
}
watch([data, () => props.privacy, full, zoomAxis, () => props.ledger.settings.theme], scheduleRender, {
  deep: true,
})
watch(zoomAxis, () => {
  zoomState = {}
  instance?.dispatchAction({ type: 'dataZoom', start: 0, end: 100 })
})
onMounted(() => {
  // The canvas starts display:none until a dataset exists. Observe the card instead,
  // otherwise initial visibility can never unlock the lazy dataset.
  if (cardElement.value && typeof IntersectionObserver !== 'undefined') {
    visibleObserver = new IntersectionObserver(
      (entries) => {
        if (unmounted) return
        visible.value = entries.some((entry) => entry.isIntersecting)
        if (visible.value || full.value) scheduleRender()
        else if (instance) {
          captureZoom()
          instance.dispose()
          instance = null
          ready.value = false
          instanceTheme = null
        }
      },
      { rootMargin: '200px' },
    )
    visibleObserver.observe(cardElement.value)
  } else {
    visible.value = true
    scheduleRender()
  }
  if (typeof ResizeObserver !== 'undefined') {
    // Re-entering a hidden tab or opening fullscreen gives the canvas its size.
    observer = new ResizeObserver(scheduleRender)
    if (cardElement.value) observer.observe(cardElement.value)
    if (element.value) observer.observe(element.value)
  }
})
onBeforeUnmount(() => {
  unmounted = true
  visibleObserver?.disconnect()
  observer?.disconnect()
  instance?.dispose()
  instance = null
  ready.value = false
})
function exportPng() {
  if (!instance || props.privacy) return
  const url = instance.getDataURL({
    type: 'png',
    pixelRatio: 2,
    backgroundColor: props.ledger.settings.theme === 'dark' ? '#172231' : '#fff',
  })
  const a = document.createElement('a')
  a.href = url
  a.download = `${props.id}-${props.filter.currency}.png`
  a.click()
}
function exportCsv() {
  if (props.privacy) return
  const quote = (s: string) => `"${safeCell(s).replace(/"/g, '""')}"`
  const lines = [
    ['标签', ...(seriesColumns.value.length ? seriesColumns.value : ['数值']), '说明'].map(quote).join(','),
    ...data.value.rows.map((row) =>
      [
        quote(row.label),
        ...(seriesColumns.value.length
          ? seriesColumns.value.map((key) => row.series?.[key] ?? '')
          : [row.value]),
        quote(row.extra ?? ''),
      ].join(','),
    ),
  ]
  downloadBlob(
    new Blob(['\uFEFF', lines.join('\n')], { type: 'text/csv;charset=utf-8' }),
    `${props.id}-data.csv`,
  )
}
</script>

<template>
  <article
    ref="cardElement"
    tabindex="-1"
    @keydown.esc="full = false"
    class="chart-card"
    :class="{ 'chart-fullscreen': full, compact }"
    :aria-label="definition.title"
  >
    <header class="chart-head">
      <div>
        <div class="chart-eyebrow">{{ definition.shape }} · {{ filter.currency }}</div>
        <h3>{{ displayTitle }}{{ ranked ? (id === 'C29' ? '（前10项）' : '（前12项）') : '' }}</h3>
        <p>{{ definition.description }}</p>
      </div>
      <div class="chart-actions">
        <select v-if="hasAxes" v-model="zoomAxis" aria-label="拖动缩放方向" title="拖动平移，Ctrl加滚轮缩放">
          <option value="x">横向</option>
          <option value="y">纵向</option>
          <option value="both">双轴</option>
        </select>
        <button v-if="hasAxes" class="icon-button" type="button" title="重置图表缩放" @click="resetZoom">
          重置
        </button>
        <button class="icon-button" type="button" title="查看数据表" @click="showTable = !showTable">
          表</button
        ><button
          class="icon-button"
          type="button"
          title="导出 CSV"
          :disabled="!data.rows.length || privacy"
          @click="exportCsv"
        >
          CSV</button
        ><button
          class="icon-button"
          type="button"
          :title="ready ? '导出 PNG' : '图表尚未初始化，请先滚动到图表'"
          :disabled="!ready || privacy"
          @click="exportPng"
        >
          PNG</button
        ><button class="icon-button" type="button" :title="full ? '退出全屏' : '全屏'" @click="full = !full">
          {{ full ? '收起' : '⛶' }}
        </button>
      </div>
    </header>
    <div v-if="privacy" class="chart-placeholder">隐私模式已隐藏图表金额和明细</div>
    <div v-else-if="!data.option" class="chart-placeholder">{{ data.reason }}<slot name="empty" /></div>
    <p v-if="renderError && !privacy && data.option" class="notice warning" role="alert">
      {{ renderError }} <button class="ghost" type="button" @click="render">重试绘图</button>
    </p>
    <div
      v-show="!privacy && data.option"
      ref="element"
      class="chart-canvas"
      role="img"
      :aria-label="`${definition.title}，${definition.description}`"
    ></div>
    <div v-if="showTable && !privacy" class="chart-table-wrap">
      <p v-if="ranked">表格展示当前数据集全部项目；图形展示标题所示前N项。</p>
      <table>
        <thead>
          <tr>
            <th>项目</th>
            <th v-if="!seriesColumns.length">数值</th>
            <th v-for="name in seriesColumns" :key="name">{{ name }}</th>
            <th>说明</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="(row, index) in data.rows"
            :key="`${row.label}-${index}`"
            @click="
              emit('point', {
                chartId: id,
                statKey: row.statKey,
                label: row.label,
                dataIndex: index,
                key: row.key,
                seriesId: row.key,
                value: row.value,
              })
            "
          >
            <td>{{ row.label }}</td>
            <td v-if="!seriesColumns.length">
              {{ row.value.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) }}
            </td>
            <td v-for="name in seriesColumns" :key="name" @click.stop="selectSeries(index, name)">
              {{ row.series?.[name] ?? '—' }}
            </td>
            <td>{{ row.extra }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </article>
</template>
