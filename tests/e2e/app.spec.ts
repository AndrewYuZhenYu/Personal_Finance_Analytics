import { test, expect } from '@playwright/test'
import ExcelJS from 'exceljs'

test('演示图表有真实数据和可用尺寸', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '财务总览' })).toBeVisible()
  await expect(page.getByText('虚构演示账本')).toBeVisible()
  const canvas = page.locator('.chart-card canvas').first()
  await expect(canvas).toBeVisible()
  const box = await canvas.boundingBox()
  expect(box?.width).toBeGreaterThan(250)
  expect(box?.height).toBeGreaterThan(200)
  await page.screenshot({ path: 'test-results/desktop-overview.png', fullPage: true })
  await page.getByRole('button', { name: '图表工作台' }).click()
  await expect(page.getByText('C16 · 矩形树图 · P0').first()).toBeVisible()
  await expect(page.locator('.chart-card canvas').first()).toBeVisible()
})

test('本地导入、分类与统计更新', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: '设置与同步' }).click()
  await page.getByRole('button', { name: /本地账本/ }).click()
  await page.getByRole('button', { name: '数据中心' }).click()
  const wb = new ExcelJS.Workbook(),
    ws = wb.addWorksheet('交易总表')
  ws.addRow([
    '记账日期',
    '交易时间',
    '所属银行',
    '账户标识',
    '币种',
    '交易金额',
    '交易后余额',
    '交易摘要',
    '对手信息',
    '对方账号/卡号',
    '对方开户行',
    '交易参考号',
    '交易渠道',
    '交易用途/备注',
    '原始交易时间',
    '对方账户/银行',
    '其他原始字段',
    '原始列数据',
    '原始凭证定位',
    '核对状态',
    '核对说明',
  ])
  ws.addRow([
    '2026-12-01',
    '12:30:00',
    '虚构银行',
    'DEMO-0001',
    'CNY',
    -25.5,
    974.5,
    '午餐',
    '虚构饭馆',
    '',
    '',
    'ref-1',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '未发现规则异常',
    '',
  ])
  ws.addRow([
    '2026-12-02',
    '09:00:00',
    '虚构银行',
    'DEMO-0001',
    'CNY',
    1000,
    1974.5,
    '生活支持',
    '虚构亲友',
    '',
    '',
    'ref-2',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '未发现规则异常',
    '',
  ])
  const buffer = await wb.xlsx.writeBuffer()
  await page.getByLabel('选择 XLSX 文件').setInputFiles({
    name: 'synthetic.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.from(buffer),
  })
  await page.getByRole('button', { name: '开始预检' }).click()
  await expect(page.getByText('虚构银行 · 0001')).toBeVisible()
  await page.getByRole('button', { name: '查看去重与明细' }).click()
  await expect(page.getByText('新增', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: '确认导入所选记录' }).click()
  await expect(page.getByText('当前文件导入完成')).toBeVisible()
  await page.getByRole('button', { name: '交易总账' }).click()
  await expect(page.getByText('虚构饭馆').first()).toBeVisible()
  await page.getByText('虚构饭馆').first().click()
  await page.getByRole('dialog', { name: '交易详情' }).getByLabel('交易性质').selectOption('expense')
  await page.getByRole('dialog', { name: '交易详情' }).getByLabel('分类').selectOption('food-2')
  await page.getByRole('button', { name: '保存人工确认' }).click()
  await page.getByRole('button', { name: '财务总览' }).click()
  await expect(page.getByText('CNY 25.50').first()).toBeVisible()
})

test('手机布局没有页面级横向滚动', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '财务总览' })).toBeVisible()
  const widths = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    viewport: window.innerWidth,
  }))
  expect(widths.scroll).toBeLessThanOrEqual(widths.viewport + 1)
  await page.screenshot({ path: 'test-results/mobile-overview.png', fullPage: true })
})

test('平板、深色主题、图表数据表与明细可操作', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 })
  await page.goto('/')
  const widths = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    viewport: window.innerWidth,
  }))
  expect(widths.scroll).toBeLessThanOrEqual(widths.viewport + 1)
  await page.screenshot({ path: 'test-results/tablet-overview.png', fullPage: true })
  await page.getByTitle('切换主题').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  const first = page.locator('.chart-card').first()
  await first.getByTitle('查看数据表').click()
  await expect(first.locator('table tbody tr').first()).toBeVisible()
  await first.getByTitle('全屏').click()
  await expect(first).toHaveClass(/chart-fullscreen/)
  await page.screenshot({ path: 'test-results/tablet-dark-chart.png', fullPage: true })
  await first.locator('table tbody tr').first().click()
  await expect(page.getByRole('dialog', { name: '图表明细' })).toBeVisible()
  await page.getByLabel('关闭明细').click()
  await first.getByTitle('退出全屏').click()
  await expect(first).not.toHaveClass(/chart-fullscreen/)
  await page.getByTitle('开启隐私模式').click()
  await expect(first.getByText('隐私模式已隐藏图表金额和明细')).toBeVisible()
  await expect(first.getByTitle('导出 CSV')).toBeDisabled()
})
