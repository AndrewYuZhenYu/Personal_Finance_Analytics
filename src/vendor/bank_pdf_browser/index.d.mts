export const HEADERS: string[]
export function rowValues(row: unknown): unknown[]
import type { Report } from './core.mjs'
export function convertBankPdfs(inputs: ({ file: File; password?: string } | {name:string;bytes:ArrayBuffer|Uint8Array;password?:string})[], options?: { xlsx?: boolean; onProgress?: (progress: { index: number; name: string; stage: string; page: number; pages: number }) => void }): Promise<{ rows: unknown[]; report: Report; requiresReview: boolean }>
export function makeXlsx(rows: unknown[]): Uint8Array
