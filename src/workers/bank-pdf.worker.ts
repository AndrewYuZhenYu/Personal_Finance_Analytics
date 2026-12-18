import wasmUrl from '../../node_modules/mupdf/dist/mupdf-wasm.wasm?url'

// Vite prebundles mupdf.js into a different directory. Point MuPDF at the
// emitted WASM asset before loading the original, unmodified PDF worker.
const resolvedWasmUrl = new URL(wasmUrl, import.meta.url).href
const scope = globalThis as typeof globalThis & {
  $libmupdf_wasm_Module?: { locateFile: (name: string) => string }
  postMessage: (message: unknown) => void
}
scope.$libmupdf_wasm_Module = { locateFile: () => resolvedWasmUrl }

// The original worker installs onmessage when its module finishes loading.
// Keep messages posted during this async import so password probes are not lost.
const pending: MessageEvent[] = []
scope.onmessage = (event) => {
  pending.push(event)
}
try {
  const [{ HEADERS, rowValues, convertBankPdfs, makeXlsx }, { finish, newReport }] =
    await Promise.all([
      import('../vendor/bank_pdf_browser/index.mjs'),
      import('../vendor/bank_pdf_browser/core.mjs'),
    ])
  const nativePost = self.postMessage.bind(self) as unknown as (
    message: unknown,
    transfer: Transferable[],
  ) => void
  self.postMessage = ((
    message: { type?: string; result?: { rows?: unknown[]; standardRows?: unknown[] } },
    transfer?: Transferable[],
  ) => {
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
  let mupdfPromise: Promise<unknown> | null = null
  const ensureMuPDF = () => {
    if (!mupdfPromise) {
      mupdfPromise = import('mupdf').catch((err: unknown) => {
        mupdfPromise = null
        throw err
      })
    }
    return mupdfPromise
  }
  let converting = false
  scope.onmessage = async (event) => {
    if (event.data.type === 'warmup') {
      try {
        await ensureMuPDF()
        scope.postMessage({ type: 'ready' })
      } catch (err) {
        console.error('[bank-pdf.worker] MuPDF warmup failed:', err)
        scope.postMessage({
          type: 'init_error',
          error: `PDF 解析引擎加载失败：${err instanceof Error ? err.message : String(err)}`,
        })
      }
      return
    }
    if (event.data.type === 'export_xlsx') {
      try {
        const merged = finish(event.data.rows as unknown[][], newReport(), event.data.rows.length)
        scope.postMessage({ type: 'xlsx', bytes: makeXlsx(merged.rows) })
      } catch {
        scope.postMessage({ type: 'error', error: 'XLSX生成失败' })
      }
      return
    }
    if (event.data.type !== 'convertCached') {
      originalHandler?.(event)
      return
    }
    if (converting) {
      scope.postMessage({ type: 'error', error: '转换任务正在执行' })
      return
    }
    converting = true
    try {
      await ensureMuPDF()
      const inputs = event.data.inputs as {
        id: number
        sourceHash?: string
        file: File
        password?: string
        cached?: Awaited<ReturnType<typeof convertBankPdfs>>
      }[]
      const report = newReport(),
        files: unknown[][] = [],
        cachedResults: {
          id: number
          sourceHash: string
          result: Awaited<ReturnType<typeof convertBankPdfs>>
        }[] = []
      const hashes = new Map<string, string>()
      const sources: {
        id: number
        sourceHash: string
        name: string
        records: unknown[]
        requiresReview: boolean
      }[] = []
      for (const [index, input] of inputs.entries()) {
        const bytes = input.cached && input.sourceHash ? undefined : await input.file.arrayBuffer()
        const digest =
          input.cached && input.sourceHash
            ? input.sourceHash
            : Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes!)), (b) =>
                b.toString(16).padStart(2, '0'),
              ).join('')
        if (hashes.has(digest)) {
          report.exact_file_duplicates.push({ skipped: input.file.name, kept: hashes.get(digest) })
          scope.postMessage({
            type: 'progress',
            progress: { index, name: input.file.name, stage: 'duplicate', page: 0, pages: 0 },
          })
          continue
        }
        const converted =
          input.cached ??
          (await convertBankPdfs([{ name: input.file.name, bytes: bytes!, password: input.password }], {
            xlsx: false,
            onProgress: (progress) =>
              scope.postMessage({ type: 'progress', progress: { ...progress, index } }),
          }))
        if (input.cached)
          scope.postMessage({
            type: 'progress',
            progress: {
              index,
              name: input.file.name,
              stage: converted.report.files[0]?.status ?? 'ok',
              page: 0,
              pages: 0,
            },
          })
        if (converted.report.files.every((file) => ['ok', 'review'].includes(file.status))) {
          cachedResults.push({ id: input.id, sourceHash: digest, result: converted })
          hashes.set(digest, input.file.name)
        }
        const occurrences = new Map<string, number>()
        const records = converted.rows.map((row, index) => {
          const value = row as { sources?: string[]; raw?: string }
          const locator = JSON.stringify([
            (value.sources ?? [])
              .filter((source) => source.includes(input.file.name))
              .map((source) => source.replace(input.file.name, '')),
            value.raw ?? '',
          ])
          const occurrence = (occurrences.get(locator) ?? 0) + 1
          occurrences.set(locator, occurrence)
          const cells = rowValues(row),
            values = Object.fromEntries(HEADERS.map((header, i) => [header, cells[i]]))
          return {
            sourceId: JSON.stringify([locator, occurrence]),
            sourceRow: index + 2,
            values,
            original: values,
          }
        })
        if (records.length)
          sources.push({
            id: input.id,
            sourceHash: digest,
            name: input.file.name,
            records,
            requiresReview: converted.requiresReview,
          })
        files.push(structuredClone(converted.rows))
        report.files.push(...converted.report.files)
        report.issues.push(...converted.report.issues)
      }
      const result = finish(files, report, inputs.length)
      const xlsx = null
      scope.postMessage({
        type: 'result',
        result: {
          report: result.report,
          requiresReview: result.requiresReview,
          xlsx,
          cachedResults,
          sources,
        },
      })
    } catch (err) {
      console.error('[bank-pdf.worker] convertCached failed:', err)
      scope.postMessage({
        type: 'error',
        error: `转换或结果组装失败（${err instanceof Error ? err.message : '未知错误'}），请重试；已完成结果保留`,
      })
    } finally {
      converting = false
    }
  }
  for (const event of pending) (scope.onmessage as ((event: MessageEvent) => void) | null)?.(event)
} catch (err) {
  console.error('[bank-pdf.worker] init failed:', err)
  scope.onmessage = null
  scope.postMessage({
    type: 'init_error',
    error: `PDF 解析模块加载失败（${err instanceof Error ? err.message : '未知错误'}），请刷新页面后重试。`,
  })
}
