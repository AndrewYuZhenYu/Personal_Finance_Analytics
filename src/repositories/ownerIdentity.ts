// Browser-private, scoped to the ledger and Firebase UID. Never bundled as a
// default identity or inferred from merchant text without a user's action.
export type OwnerIdentity = { name: string; pendingSync: boolean; baseName: string }
const prefix = 'pfa-owner-identity-v1:'
export function readOwnerIdentity(scope: string): OwnerIdentity | null {
  try {
    const value = JSON.parse(localStorage.getItem(prefix + scope) ?? 'null') as OwnerIdentity | null
    return value &&
      typeof value.name === 'string' &&
      value.name.length <= 80 &&
      typeof value.pendingSync === 'boolean' &&
      typeof value.baseName === 'string'
      ? value
      : null
  } catch {
    return null
  }
}
export function writeOwnerIdentity(scope: string, value: OwnerIdentity): void {
  localStorage.setItem(prefix + scope, JSON.stringify(value))
}
