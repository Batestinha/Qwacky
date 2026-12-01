// chrome.storage.local / chrome.storage.sync for the Android app.
// Values live in memory (authoritative) and are persisted through a small key-value backend.

export interface KvBackend {
  keys(): Promise<string[]>
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
}

export type ChangeMap = Record<string, { oldValue?: unknown; newValue?: unknown }>
export type ChangeEmitter = (changes: ChangeMap, areaName: string) => void

type Keys = string | string[] | Record<string, unknown> | null | undefined
type Callback<T> = ((result: T) => void) | undefined

const clone = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)))

const byteLength = (text: string): number => new TextEncoder().encode(text).length

export interface Quota {
  QUOTA_BYTES: number
  QUOTA_BYTES_PER_ITEM: number
  MAX_ITEMS: number
}

export const SYNC_QUOTA: Quota = { QUOTA_BYTES: 102400, QUOTA_BYTES_PER_ITEM: 8192, MAX_ITEMS: 512 }

export class StorageArea {
  protected data = new Map<string, unknown>()
  private writeChain: Promise<void> = Promise.resolve()

  constructor(
    readonly areaName: 'local' | 'sync',
    protected readonly backend: KvBackend,
    protected readonly prefix: string,
    protected readonly emit: ChangeEmitter,
    readonly quota?: Quota
  ) {
    if (quota) Object.assign(this, quota)
  }

  private loading: Promise<void> | null = null

  // Loads persisted values once. Every API call waits for it, so callers never see an empty area at startup.
  load(): Promise<void> {
    if (!this.loading) this.loading = this.loadFromBackend()
    return this.loading
  }

  protected async loadFromBackend(): Promise<void> {
    const keys = (await this.backend.keys()).filter(k => k.startsWith(this.prefix))
    for (const storedKey of keys) {
      const raw = await this.backend.get(storedKey)
      if (raw === null) continue
      try {
        this.data.set(storedKey.slice(this.prefix.length), JSON.parse(raw))
      } catch {
        // skip unreadable entry
      }
    }
  }

  protected persist(task: () => Promise<void>): Promise<void> {
    this.writeChain = this.writeChain.then(task, task)
    return this.writeChain
  }

  private resolveKeys(keys: Keys): { names: string[] | null; defaults: Record<string, unknown> } {
    if (keys === null || keys === undefined) return { names: null, defaults: {} }
    if (typeof keys === 'string') return { names: [keys], defaults: {} }
    if (Array.isArray(keys)) return { names: keys, defaults: {} }
    return { names: Object.keys(keys), defaults: keys }
  }

  read(keys?: Keys): Record<string, any> {
    const { names, defaults } = this.resolveKeys(keys)
    const result: Record<string, any> = {}
    const wanted = names ?? Array.from(this.data.keys())
    for (const name of wanted) {
      if (this.data.has(name)) result[name] = clone(this.data.get(name))
      else if (Object.prototype.hasOwnProperty.call(defaults, name)) result[name] = clone(defaults[name])
    }
    return result
  }

  protected checkQuota(items: Record<string, unknown>): void {
    if (!this.quota) return
    const next = new Map(this.data)
    for (const [key, value] of Object.entries(items)) {
      const size = byteLength(key) + byteLength(JSON.stringify(value))
      if (size > this.quota.QUOTA_BYTES_PER_ITEM) throw new Error('QUOTA_BYTES_PER_ITEM quota exceeded')
      next.set(key, value)
    }
    if (next.size > this.quota.MAX_ITEMS) throw new Error('MAX_ITEMS quota exceeded')
    if (this.bytesOf(next, null) > this.quota.QUOTA_BYTES) throw new Error('QUOTA_BYTES quota exceeded')
  }

  private bytesOf(map: Map<string, unknown>, keys: string[] | null): number {
    let total = 0
    for (const [key, value] of map) {
      if (keys && !keys.includes(key)) continue
      total += byteLength(key) + byteLength(JSON.stringify(value))
    }
    return total
  }

  // Core write used by both the extension-facing API and remote sync. Returns the effective changes.
  protected async write(items: Record<string, unknown>, removals: string[]): Promise<ChangeMap> {
    const changes: ChangeMap = {}
    for (const [key, raw] of Object.entries(items)) {
      if (raw === undefined) continue
      const value = clone(raw)
      const old = this.data.get(key)
      if (this.data.has(key) && JSON.stringify(old) === JSON.stringify(value)) continue
      changes[key] = this.data.has(key) ? { oldValue: old, newValue: value } : { newValue: value }
      this.data.set(key, value)
    }
    for (const key of removals) {
      if (!this.data.has(key)) continue
      changes[key] = { oldValue: this.data.get(key) }
      this.data.delete(key)
    }
    const changed = Object.keys(changes)
    if (changed.length > 0) {
      await this.persist(async () => {
        for (const key of changed) {
          if (this.data.has(key)) await this.backend.set(this.prefix + key, JSON.stringify(this.data.get(key)))
          else await this.backend.remove(this.prefix + key)
        }
      })
      setTimeout(() => this.emit(clone(changes), this.areaName), 0)
    }
    return changes
  }

  protected afterLocalWrite(_changes: ChangeMap): Promise<void> {
    return Promise.resolve()
  }

  // ---- chrome.storage.StorageArea API ----

  get = async (keys?: Keys, callback?: Callback<Record<string, any>>): Promise<Record<string, any>> => {
    await this.load()
    const result = this.read(keys)
    callback?.(result)
    return result
  }

  set = async (items: Record<string, unknown>, callback?: Callback<void>): Promise<void> => {
    await this.load()
    this.checkQuota(items)
    const changes = await this.write(items, [])
    await this.afterLocalWrite(changes)
    callback?.()
  }

  remove = async (keys: string | string[], callback?: Callback<void>): Promise<void> => {
    await this.load()
    const changes = await this.write({}, Array.isArray(keys) ? keys : [keys])
    await this.afterLocalWrite(changes)
    callback?.()
  }

  clear = async (callback?: Callback<void>): Promise<void> => {
    await this.load()
    const changes = await this.write({}, Array.from(this.data.keys()))
    await this.afterLocalWrite(changes)
    callback?.()
  }

  getBytesInUse = async (keys?: string | string[] | null, callback?: Callback<number>): Promise<number> => {
    await this.load()
    const names = keys === null || keys === undefined ? null : Array.isArray(keys) ? keys : [keys]
    const bytes = this.bytesOf(this.data, names)
    callback?.(bytes)
    return bytes
  }
}

// storage.sync: also the Firefox Sync mirror (see fxsync/extStorageEngine.ts SyncMirror).
export class SyncStorageArea extends StorageArea {
  private dirtyKeys = new Map<string, number>()
  private gen = 0
  onLocalChange: (() => void) | null = null

  private static DIRTY_KEY = '__dirty__'

  protected async loadFromBackend(): Promise<void> {
    await super.loadFromBackend()
    const raw = this.data.get(SyncStorageArea.DIRTY_KEY)
    this.data.delete(SyncStorageArea.DIRTY_KEY)
    if (raw && typeof raw === 'object') {
      for (const [k, g] of Object.entries(raw as Record<string, number>)) this.dirtyKeys.set(k, Number(g) || 0)
      this.gen = Math.max(0, ...this.dirtyKeys.values())
    }
  }

  private saveDirty(): Promise<void> {
    const snapshot = JSON.stringify(Object.fromEntries(this.dirtyKeys))
    return this.persist(() => this.backend.set(this.prefix + SyncStorageArea.DIRTY_KEY, snapshot))
  }

  protected async afterLocalWrite(changes: ChangeMap): Promise<void> {
    const keys = Object.keys(changes)
    if (keys.length === 0) return
    this.gen++
    for (const key of keys) this.dirtyKeys.set(key, this.gen)
    await this.saveDirty()
    this.onLocalChange?.()
  }

  // ---- SyncMirror ----

  snapshot(): Record<string, unknown> {
    return this.read(null)
  }

  dirty(): Map<string, number> {
    return new Map(this.dirtyKeys)
  }

  generation(): number {
    return this.gen
  }

  async applyRemote(changes: ChangeMap, generation: number): Promise<void> {
    await this.load()
    const sets: Record<string, unknown> = {}
    const removals: string[] = []
    for (const [key, change] of Object.entries(changes)) {
      if ((this.dirtyKeys.get(key) ?? 0) > generation) continue // changed here while we were syncing
      if ('newValue' in change && change.newValue !== undefined) sets[key] = change.newValue
      else removals.push(key)
    }
    await this.write(sets, removals)
  }

  async clearDirty(keys: Iterable<string>, generation: number): Promise<void> {
    let changed = false
    for (const key of keys) {
      if ((this.dirtyKeys.get(key) ?? Infinity) <= generation) {
        this.dirtyKeys.delete(key)
        changed = true
      }
    }
    if (changed) await this.saveDirty()
  }

  async markAllDirty(): Promise<void> {
    this.gen++
    for (const key of this.data.keys()) this.dirtyKeys.set(key, this.gen)
    await this.saveDirty()
  }

  hasDirty(): boolean {
    return this.dirtyKeys.size > 0
  }
}
