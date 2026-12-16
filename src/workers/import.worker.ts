import type ExcelJS from 'exceljs'
import { attachAccountDigests, parseWorkbook, readWorkbook, type ImportPreview } from '../domain/import'
import type { ImportContext } from '../domain/import'

let workbook: ExcelJS.Workbook | null = null,
  fileHash = '',
  fileName = '',
  ledger: ImportContext
type Start = { requestId: number; kind: 'start'; file: File; ledger: ImportContext; generated?: boolean }
type Parse = { requestId: number; kind: 'parse'; sheet: string; mapping: Record<string, number>; ledger: ImportContext }
function headers(sheet: string) {
  const ws = workbook?.getWorksheet(sheet)
  if (!ws) return []
  return Array.from({ length: ws.getRow(1).cellCount }, (_, i) => ({
    col: i + 1,
    label: ws.getRow(1).getCell(i + 1).text,
  }))
}
async function parse(sheet: string, mapping: Record<string, number>, requestId: number) {
  if (!workbook) throw new Error('工作簿未读取')
  postMessage({
    requestId, kind: 'stage',
    label: '解析工作表',
    current: 0,
    total: workbook.getWorksheet(sheet)?.rowCount ?? 0,
  })
  const preview: ImportPreview = parseWorkbook(workbook, fileHash, ledger, sheet, mapping, (current, total) =>
    postMessage({ requestId, kind: 'progress', current, total }),
  )
  await attachAccountDigests(preview, ledger)
  preview.fileName = fileName
  postMessage({ requestId, kind: 'result', preview, headers: headers(sheet) })
}
self.onmessage = async (event: MessageEvent<Start | Parse>) => {
  const requestId = event.data.requestId
  try {
    if (event.data.kind === 'start') {
      ledger = event.data.ledger
      fileName = event.data.file.name
      postMessage({ requestId, kind: 'stage', label: '读取与校验 XLSX', current: 0, total: 0 })
      const result = await readWorkbook(event.data.file, event.data.generated ? 100 * 1024 * 1024 : undefined)
      workbook = result.workbook
      fileHash = result.fileHash
      const sheet = workbook.getWorksheet('交易总表') ? '交易总表' : (workbook.worksheets[0]?.name ?? '')
      await parse(sheet, {}, requestId)
    } else {
      ledger = event.data.ledger
      await parse(event.data.sheet, event.data.mapping, requestId)
    }
  } catch (error) {
    postMessage({ requestId, kind: 'error', message: error instanceof Error ? error.message : '导入解析失败' })
  }
}
