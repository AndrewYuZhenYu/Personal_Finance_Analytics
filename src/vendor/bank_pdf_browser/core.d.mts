export const VERSION: string
export type Report = { files: { file: string; status: string; parsed?: number; unparsed?: number; error?: string; account?: string; account_status?: string }[]; issues: unknown[]; duplicates: unknown[]; exact_file_duplicates: unknown[]; flagged_transactions: unknown[]; notes: string[]; summary?: Record<string, number> }
export function newReport(): Report
export function finish(files: unknown[][], report: Report, inputCount: number, enabled?: boolean): { rows: unknown[]; report: Report; requiresReview: boolean }
export function normalizeOwnAccount(value: string): string
export function maskAgrees(mask: string, full: string): boolean
export function accountCandidates(text: string): [number, string][]
export function accountCandidatesFromRows(rows: { y: number; text: string; glyphs: { x0: number; y0: number; x1: number; y1: number; c: string }[] }[]): [number, string][]
export function resolveAccount(candidates: [number, string][], manual?: string): [string, string]
export function accountReportValue(account: string): string
export function extractGeometry(pages: unknown[], name: string, options?: { bank?: string; account?: string; currency?: string; aliases?: Record<string, string[]> }, report?: Report): Promise<{ rows: unknown[]; stats: Report['files'][number] }>
