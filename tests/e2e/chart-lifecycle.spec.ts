import { expect, test } from '@playwright/test'

// Fictitious demo ledger only. Added as regression coverage; do not run without
// permission while the existing restriction on browser/automated tests applies.
test('首次进入可见卡片即可绘图，无需先点数据表或全屏', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  const card = page.locator('.chart-card').first()
  await card.scrollIntoViewIfNeeded()
  await expect(card.locator('.chart-canvas canvas')).toBeVisible()
  await expect(card.getByTitle('导出 PNG')).toBeEnabled()
  const canvas = await card.locator('.chart-canvas canvas').boundingBox()
  expect(canvas?.width).toBeGreaterThan(250)
  expect(canvas?.height).toBeGreaterThan(200)
  expect(errors).toEqual([])
})

test('离屏释放后再次进入、切页和切缩放轴仍能绘图', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: '图表工作台' }).click()
  const card = page.locator('.chart-card').first()
  await card.scrollIntoViewIfNeeded()
  await expect(card.locator('.chart-canvas canvas')).toBeVisible()
  await page.locator('.chart-card').last().scrollIntoViewIfNeeded()
  await expect(card.locator('.chart-canvas canvas')).toHaveCount(0)
  await card.scrollIntoViewIfNeeded()
  await expect(card.locator('.chart-canvas canvas')).toBeVisible()
  for (const axis of ['y', 'both', 'x']) {
    await card.getByLabel('拖动缩放方向').selectOption(axis)
    await expect(card.getByTitle('导出 PNG')).toBeEnabled()
  }
  await page.getByRole('button', { name: '财务总览' }).click()
  await page.getByRole('button', { name: '图表工作台' }).click()
  await card.scrollIntoViewIfNeeded()
  await expect(card.locator('.chart-canvas canvas')).toBeVisible()
  expect(errors).toEqual([])
})
