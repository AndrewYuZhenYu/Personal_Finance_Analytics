export type Report = { files: { file: string; status: string; parsed?: number; unparsed?: number; error?: string }[]; issues: unknown[]; duplicates: unknown[]; exact_file_duplicates: unknown[]; flagged_transactions: unknown[]; notes: string[]; summary?: Record<string, number> }
export function newReport(): Report
export function finish(files: unknown[][], report: Report, inputCount: number, enabled?: boolean): { rows: unknown[]; report: Report; requiresReview: boolean }
