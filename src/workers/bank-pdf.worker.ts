import wasmUrl from '../../node_modules/mupdf/dist/mupdf-wasm.wasm?url'

// Vite prebundles mupdf.js into a different directory. Point MuPDF at the
// emitted WASM asset before loading the original, unmodified PDF worker.
const scope = globalThis as typeof globalThis & {
  $libmupdf_wasm_Module?: { locateFile: (name: string) => string }
  postMessage: (message: unknown) => void
}
scope.$libmupdf_wasm_Module = { locateFile: () => wasmUrl }

// The original worker installs onmessage when its module finishes loading.
// Keep messages posted during this async import so password probes are not lost.
const pending: MessageEvent[] = []
scope.onmessage = (event) => { pending.push(event) }
try {
  const { HEADERS, rowValues } = await import('../vendor/bank_pdf_browser/index.mjs')
  const nativePost = self.postMessage.bind(self) as unknown as (message: unknown, transfer: Transferable[]) => void
  self.postMessage = ((message: { type?: string; result?: { rows?: unknown[]; standardRows?: unknown[] } }, transfer?: Transferable[]) => {
    if (message.type === 'result' && message.result?.rows) {
      message.result.standardRows = message.result.rows.map((row, index) => {
        const cells = rowValues(row)
        const values = Object.fromEntries(HEADERS.map((header: string, i: number) => [header, cells[i]]))
        return { sourceRow: index + 2, values, original: values }
      })
    }
    nativePost(message, transfer ?? [])
  }) as typeof self.postMessage
  await import('../vendor/bank_pdf_browser/worker.mjs')
  const originalHandler = scope.onmessage as ((event: MessageEvent) => void) | null
  for (const event of pending) originalHandler?.(event)
} catch {
  scope.onmessage = null
  scope.postMessage({ type: 'init_error', error: 'PDF 解析模块加载失败，请刷新页面后重试。' })
}
