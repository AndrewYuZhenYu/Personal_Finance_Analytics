import Dexie, { type Table } from 'dexie'
import type { Ledger } from '../domain/types'
import { emptyLedger } from '../fixtures/demo'
import { ensureSevenCategories } from '../domain/categories'

class FinanceDatabase extends Dexie {
  snapshot!: Table<{ key: string; ledger: Ledger }, string>
  constructor() {
    super('personal-finance-analytics-v1')
    this.version(1).stores({ snapshot: 'key' })
  }
}
const db = new FinanceDatabase()
export async function loadLocal(): Promise<Ledger> {
  const ledger = (await db.snapshot.get('local'))?.ledger ?? emptyLedger()
  ledger.categories = ensureSevenCategories(ledger.categories)
  return ledger
}
export async function saveLocal(ledger: Ledger): Promise<void> {
  await db.snapshot.put({ key: 'local', ledger: JSON.parse(JSON.stringify(ledger)) as Ledger })
}
export async function clearLocal(): Promise<void> {
  await db.snapshot.clear()
}
