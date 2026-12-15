import wasmUrl from '../../node_modules/mupdf/dist/mupdf-wasm.wasm?url'

// Vite prebundles mupdf.js into a different directory. Point MuPDF at the
// emitted WASM asset before loading the original, unmodified PDF worker.
const scope = globalThis as typeof globalThis & {
  $libmupdf_wasm_Module?: { locateFile: (name: string) => string }
}
scope.$libmupdf_wasm_Module = { locateFile: () => wasmUrl }

await import('../vendor/bank_pdf_browser/worker.mjs')
