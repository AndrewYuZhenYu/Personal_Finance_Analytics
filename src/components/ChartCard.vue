<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import * as echarts from 'echarts'
import { chartDataset } from '../charts/datasets'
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
const emit = defineEmits<{ point: [label: string] }>()
const definition = computed(() => chartRegistry.find((x) => x.id === props.id)!)
const data = computed(() => chartDataset(props.id, props.analytics, props.ledger, props.filter))
const element = ref<HTMLDivElement | null>(null)
const full = ref(false),
  showTable = ref(false),
  zoomAxis = ref<'x' | 'y' | 'both'>('x')
const hasAxes = computed(() => Boolean(data.value.option?.xAxis && data.value.option?.yAxis))
let instance: echarts.ECharts | null = null
let observer: ResizeObserver | null = null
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
              zoomOnMouseWheel: true,
              moveOnMouseMove: true,
              moveOnMouseWheel: true,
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
              zoomOnMouseWheel: true,
              moveOnMouseMove: true,
              moveOnMouseWheel: true,
              filterMode: 'none' as const,
            },
            { type: 'slider' as const, yAxisIndex: 0, width: 17, right: 5, filterMode: 'none' as const },
          ]
        : []),
    ],
  }
}
function resetZoom() {
  render()
}
function render() {
  if (!element.value || !data.value.option || props.privacy) {
    instance?.dispose()
    instance = null
    instanceTheme = null
    return
  }
  const theme = props.ledger.settings.theme
  if (instance && instanceTheme !== theme) {
    instance.dispose()
    instance = null
  }
  if (!instance) {
    instance = echarts.init(element.value, undefined, { renderer: 'canvas' })
    instanceTheme = theme
    instance.on('click', (p) => emit('point', String(p.name ?? '')))
  }
  const option = interactiveOption(data.value.option)
  instance.setOption(theme === 'dark' ? darkOption(option) : option, { notMerge: true })
  nextTick(() => instance?.resize())
}
watch(
  [data, () => props.privacy, full, zoomAxis, () => props.ledger.settings.theme],
  () => nextTick(render),
  {
    deep: true,
  },
)
onMounted(() => {
  render()
  if (element.value) {
    observer = new ResizeObserver(() => instance?.resize())
    observer.observe(element.value)
  }
})
onBeforeUnmount(() => {
  observer?.disconnect()
  instance?.dispose()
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
  const quote = (s: string) => `"${safeCell(s).replace(/"/g, '""')}"`
  const lines = [
    '标签,数值,说明',
    ...data.value.rows.map((x) => [x.label, String(x.value), x.extra ?? ''].map(quote).join(',')),
  ]
  downloadBlob(
    new Blob(['\uFEFF', lines.join('\n')], { type: 'text/csv;charset=utf-8' }),
    `${props.id}-data.csv`,
  )
}
</script>

<template>
  <article class="chart-card" :class="{ 'chart-fullscreen': full, compact }" :aria-label="definition.title">
    <header class="chart-head">
      <div>
        <div class="chart-eyebrow">{{ id }} · {{ definition.shape }} · {{ definition.priority }}</div>
        <h3>{{ definition.title }}</h3>
        <p>{{ definition.description }}</p>
      </div>
      <div class="chart-actions">
        <select v-if="hasAxes" v-model="zoomAxis" aria-label="拖动缩放方向" title="拖动平移、滚轮缩放">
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
          title="导出 PNG"
          :disabled="!data.option || privacy"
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
    <div
      v-show="!privacy && data.option"
      ref="element"
      class="chart-canvas"
      role="img"
      :aria-label="`${definition.title}，${definition.description}`"
    ></div>
    <div v-if="showTable && !privacy" class="chart-table-wrap">
      <table>
        <thead>
          <tr>
            <th>项目</th>
            <th>数值</th>
            <th>说明</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="(row, index) in data.rows"
            :key="`${row.label}-${index}`"
            @click="emit('point', row.label)"
          >
            <td>{{ row.label }}</td>
            <td>{{ row.value.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) }}</td>
            <td>{{ row.extra }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </article>
</template>
