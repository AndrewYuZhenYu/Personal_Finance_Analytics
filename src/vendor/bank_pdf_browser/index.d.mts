export const VERSION: string
export const HEADERS: string[]
export function rowValues(row: unknown): unknown[]
import type { Report } from './core.mjs'
export function convertBankPdfs(inputs: ({ file: File; password?: string; bank?: string; account?: string; currency?: string } | {name:string;bytes:ArrayBuffer|Uint8Array;password?:string;bank?:string;account?:string;currency?:string})[], options?: { xlsx?: boolean; deduplicate?: boolean; onProgress?: (progress: { index: number; name: string; stage: string; page: number; pages: number }) => void }): Promise<{ rows: unknown[]; report: Report; requiresReview: boolean }>
export function makeXlsx(rows: unknown[]): Uint8Array
