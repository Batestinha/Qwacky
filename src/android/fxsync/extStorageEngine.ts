// Two-way sync of one extension's storage.sync area with Firefox Sync's "extension-storage" collection.
//
// Firefox desktop stores each extension's whole storage.sync area as ONE encrypted record:
//   { id: <random guid>, extId: "<extension id>", data: "<JSON object of every key>" }
// We keep a local mirror of that object (the app's chrome.storage.sync), track which keys this
// device changed since the last upload, and merge key by key. Keys we do not recognise are kept.
import { randomBytes, toBase64Url } from './bytes'
import { Bso, CollectionKeys, decryptBso, encryptCleartext, keyForCollection } from './syncStorage'
import { EncryptedPayload } from './crypto'

// The collection desktop Firefox really uses (its sync log: GET .../storage/extension-storage).
export const STORAGE_SYNC_COLLECTION = 'extension-storage'

export type StorageMap = Record<string, unknown>

export interface StorageChange {
  oldValue?: unknown
  newValue?: unknown
}

// The app-side mirror of chrome.storage.sync.
export interface SyncMirror {
  snapshot(): StorageMap
  // Keys changed on this device since their last upload, with a per-key generation number.
  dirty(): Map<string, number>
  generation(): number
  // Write values that came from the server: must NOT mark keys dirty, must emit storage.onChanged
  // ("sync"), and must skip keys dirtied after `generation`.
  applyRemote(changes: Record<string, StorageChange>, generation: number): Promise<void>
  clearDirty(keys: Iterable<string>, generation: number): Promise<void>
  markAllDirty(): Promise<void>
}

export interface EngineMeta {
  // The record contents last seen on (or written to) the server. null = never synced.
  lastRemote: StorageMap | null
  recordId: string | null
}

export interface MetaStore {
  load(): Promise<EngineMeta>
  save(meta: EngineMeta): Promise<void>
}

export type KeyMerger = (key: string, local: unknown, remote: unknown) => Promise<unknown>

export interface StorageTransport {
  listCollection(collection: string): Promise<{ records: Bso[]; lastModified: string | null }>
  putRecord(collection: string, id: string, payload: EncryptedPayload, ifUnmodifiedSince: string | null): Promise<string | null>
}

export interface SyncOutcome {
  uploaded: boolean
  downloadedKeys: string[]
  recordId: string | null
}

// Stable JSON for equality checks (object key order must not matter).
export const stableStringify = (value: unknown): string => {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.keys(value as object).sort().map(k => `${JSON.stringify(k)}:${stableStringify((value as any)[k])}`)
  return `{${entries.join(',')}}`
}

const same = (a: unknown, b: unknown): boolean => stableStringify(a) === stableStringify(b)

const has = (map: StorageMap, key: string): boolean => Object.prototype.hasOwnProperty.call(map, key)

const newGuid = (): string => toBase64Url(randomBytes(9))

interface RemoteRecord {
  id: string
  modified: number
  rawModified: string
  data: StorageMap
}

export class ExtStorageEngine {
  constructor(
    private readonly extId: string,
    private readonly transport: StorageTransport,
    private readonly keys: () => Promise<CollectionKeys>,
    private readonly mirror: SyncMirror,
    private readonly meta: MetaStore,
    private readonly mergeKey: KeyMerger,
    private readonly maxAttempts = 4
  ) {}

  private async findRecord(records: Bso[]): Promise<RemoteRecord | null> {
    const key = keyForCollection(await this.keys(), STORAGE_SYNC_COLLECTION)
    let best: RemoteRecord | null = null
    for (const bso of records) {
      let clear: any
      try {
        clear = await decryptBso(bso, key)
      } catch {
        continue // another key generation or a corrupt record: not ours to touch
      }
      if (!clear || clear.deleted || clear.extId !== this.extId) continue
      let data: StorageMap = {}
      try {
        const parsed = typeof clear.data === 'string' ? JSON.parse(clear.data) : null
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed
      } catch {
        data = {}
      }
      const modified = Number(bso.modified) || 0
      if (!best || modified > best.modified) best = { id: bso.id, modified, rawModified: String(bso.modified), data }
    }
    return best
  }

  async sync(): Promise<SyncOutcome> {
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      const meta = await this.meta.load()
      const { records, lastModified } = await this.transport.listCollection(STORAGE_SYNC_COLLECTION)
      const remote = await this.findRecord(records)
      const remoteMap: StorageMap = remote ? remote.data : {}
      const lastRemote: StorageMap = meta.lastRemote ?? {}
      const firstSync = meta.lastRemote === null

      const generation = this.mirror.generation()
      const local = this.mirror.snapshot()
      const dirty = this.mirror.dirty()

      const merged: StorageMap = { ...remoteMap }
      for (const key of dirty.keys()) {
        const remoteChanged = firstSync || has(remoteMap, key) !== has(lastRemote, key) || !same(remoteMap[key], lastRemote[key])
        if (!has(local, key)) {
          // Deleted here. A newer remote edit wins over our delete.
          if (!(remoteChanged && has(remoteMap, key))) delete merged[key]
        } else if (remoteChanged && has(remoteMap, key)) {
          merged[key] = await this.mergeKey(key, local[key], remoteMap[key])
        } else {
          merged[key] = local[key]
        }
      }

      const needUpload = remote ? !same(merged, remoteMap) : Object.keys(merged).length > 0
      const recordId = remote?.id ?? meta.recordId ?? newGuid()

      if (needUpload) {
        const key = keyForCollection(await this.keys(), STORAGE_SYNC_COLLECTION)
        const payload = await encryptCleartext({ id: recordId, extId: this.extId, data: JSON.stringify(merged) }, key)
        const ifUnmodifiedSince = remote ? remote.rawModified : lastModified
        const written = await this.transport.putRecord(STORAGE_SYNC_COLLECTION, recordId, payload, ifUnmodifiedSince)
        if (written === null) continue // 412: re-read and merge again
      }

      const changes: Record<string, StorageChange> = {}
      const allKeys = new Set([...Object.keys(merged), ...Object.keys(local)])
      for (const key of allKeys) {
        if (has(merged, key) && !has(local, key)) changes[key] = { newValue: merged[key] }
        else if (!has(merged, key) && has(local, key)) changes[key] = { oldValue: local[key] }
        else if (!same(merged[key], local[key])) changes[key] = { oldValue: local[key], newValue: merged[key] }
      }
      await this.mirror.applyRemote(changes, generation)
      await this.mirror.clearDirty(dirty.keys(), generation)
      await this.meta.save({ lastRemote: merged, recordId })

      return { uploaded: needUpload, downloadedKeys: Object.keys(changes), recordId }
    }
    throw new Error('Firefox Sync kept changing while this device was syncing. Try again in a moment.')
  }
}
