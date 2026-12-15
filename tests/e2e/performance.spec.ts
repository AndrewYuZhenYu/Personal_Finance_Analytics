import { test, expect } from '@playwright/test'
import ExcelJS from 'exceljs'

for (const size of [1000, 10000, 50000]) {
  test(`浏览器导入 ${size} 笔合成流水`, async ({ page }) => {
    test.skip(!process.env.RUN_LARGE_IMPORT, '按需执行浏览器大文件性能检查')
    test.setTimeout(180000)
    await page.goto('/')
    await page.getByRole('button', { name: '设置与同步' }).click()
    await page.getByRole('button', { name: /本地账本/ }).click()
    await page.getByRole('button', { name: '数据中心' }).click()
    const workbook = new ExcelJS.Workbook(),
      sheet = workbook.addWorksheet('交易总表')
    sheet.addRow([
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
    for (let i = 0; i < size; i++)
      sheet.addRow([
        '2026-12-01',
        `${String(Math.floor(i / 3600) % 24).padStart(2, '0')}:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`,
        '虚构银行',
        'SYNTHETIC-0001',
        'CNY',
        -1.25,
        100000 - i * 1.25,
        '合成测试消费',
        '虚构商户',
        '',
        '',
        `SYN-${i}`,
        '',
        '',
        '',
        '',
        '',
        '',
        '未发现规则异常',
        '',
      ])
    const buffer = await workbook.xlsx.writeBuffer()
    const started = Date.now()
    await page.getByLabel('选择 XLSX 文件').setInputFiles({
      name: `synthetic-${size}.xlsx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: Buffer.from(buffer),
    })
    await page.getByRole('button', { name: '开始预检' }).click()
    await expect(page.getByText(`${size} 笔`).first()).toBeVisible({ timeout: 120000 })
    await page.getByRole('button', { name: '查看去重与明细' }).click()
    await page.getByRole('button', { name: '确认导入所选记录' }).click()
    await expect(page.getByText('当前文件导入完成')).toBeVisible({ timeout: 120000 })
    const elapsed = Date.now() - started
    console.log(`BROWSER_IMPORT size=${size} elapsed_ms=${elapsed} bytes=${buffer.byteLength}`)
    await page.getByRole('button', { name: '交易总账' }).click()
    await expect(page.getByRole('heading', { name: /交易明细/ })).toBeVisible()
    await page.getByRole('button', { name: '财务总览' }).click()
    await expect(page.locator('.chart-card canvas').first()).toBeVisible({ timeout: 120000 })
  })
}
