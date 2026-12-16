// Observed server values, keyed by UID/collection/document. Snapshots are frozen
// before asynchronous module loading so a later listener cannot change the base.
export const metadataCache = new Map<string, string>()
export const captureMetadataBaseline = () => new Map(metadataCache)
