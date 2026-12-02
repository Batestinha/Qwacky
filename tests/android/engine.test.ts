import { describe, expect, it, vi } from 'vitest'
import { SyncStorageArea, SYNC_QUOTA } from '../../src/android/storageArea'
import { EngineMeta, ExtStorageEngine, StorageTransport, STORAGE_SYNC_COLLECTION } from '../../src/android/fxsync/extStorageEngine'
import { Bso, CollectionKeys, decryptBso, encryptCleartext } from '../../src/android/fxsync/syncStorage'
import { EncryptedPayload } from '../../src/android/fxsync/crypto'
import { randomBytes } from '../../src/android/fxsync/bytes'
import { memoryBackend } from './helpers'

const EXT = 'qwacky@store-v1.0.1'

const keys: CollectionKeys = { default: { encKey: randomBytes(32), hmacKey: randomBytes(32) }, collections: {} }

// In-memory Sync 1.5 collection with X-If-Unmodified-Since semantics.
class FakeServer implements StorageTransport {
  records = new Map<string, Bso>()
  clock = 1000
  lastModified = 0
  beforePut: (() => Promise<void>) | null = null
  puts = 0

  async listCollection(_collection: string) {
    return { records: Array.from(this.records.values()), lastModified: this.lastModified ? this.lastModified.toFixed(2) : null }
  }

  async putRecord(_collection: string, id: string, payload: EncryptedPayload, ifUnmodifiedSince: string | null) {
    if (this.beforePut) {
      const hook = this.beforePut
      this.beforePut = null
      await hook()
    }
    const existing = this.records.get(id)
    const reference = existing ? existing.modified : this.lastModified
    if (ifUnmodifiedSince !== null && reference > Number(ifUnmodifiedSince)) return null
    this.puts++
    return this.write(id, payload)
  }

  write(id: string, payload: EncryptedPayload): string {
    this.clock += 1.5
    this.records.set(id, { id, modified: this.clock, payload: JSON.stringify(payload) })
    this.lastModified = this.clock
    return this.clock.toFixed(2)
  }

  // What Firefox desktop would upload for the extension.
  async desktopWrites(data: Record<string, unknown>, id = 'desktopguid1') {
    this.write(id, await encryptCleartext({ id, extId: EXT, data: JSON.stringify(data) }, keys.default))
  }

  async ourData(): Promise<Record<string, unknown> | null> {
    for (const bso of this.records.values()) {
      let clear: any
      try {
        clear = await decryptBso(bso, keys.default)
      } catch {
        continue
      }
      if (clear.extId === EXT) return JSON.parse(clear.data)
    }
    return null
  }
}

const setup = async (server = new FakeServer()) => {
  const mirror = new SyncStorageArea('sync', memoryBackend(), 'sync:', () => {}, SYNC_QUOTA)
  let meta: EngineMeta = { lastRemote: null, recordId: null }
  const metaStore = { load: async () => meta, save: async (m: EngineMeta) => void (meta = m) }
  const merge = vi.fn(async (_key: string, local: unknown, remote: unknown) => `${local}+${remote}`)
  const engine = new ExtStorageEngine(EXT, server, async () => keys, mirror, metaStore, merge)
  return { server, mirror, engine, merge, meta: () => meta }
}

describe('extension-storage engine', () => {
  it('creates the extension record from local data on first sync', async () => {
    const { server, mirror, engine } = await setup()
    await mirror.set({ addresses_bob: '[]', lastSyncTime: 5 })
    const outcome = await engine.sync()
    expect(outcome.uploaded).toBe(true)
    expect(await server.ourData()).toEqual({ addresses_bob: '[]', lastSyncTime: 5 })
    expect(mirror.dirty().size).toBe(0)
  })

  it('downloads desktop data into the mirror and emits storage changes', async () => {
    const server = new FakeServer()
    await server.desktopWrites({ addresses_bob: '[{"value":"x"}]' })
    const { mirror, engine } = await setup(server)
    const outcome = await engine.sync()
    expect(outcome.uploaded).toBe(false)
    expect(outcome.downloadedKeys).toEqual(['addresses_bob'])
    expect(await mirror.get(null)).toEqual({ addresses_bob: '[{"value":"x"}]' })
  })

  it('merges a key both sides changed and keeps keys it does not know', async () => {
    const server = new FakeServer()
    await server.desktopWrites({ addresses_bob: 'D', someOtherKey: { keep: true } })
    const { mirror, engine, merge } = await setup(server)
    await mirror.set({ addresses_bob: 'P' })
    await engine.sync()
    expect(merge).toHaveBeenCalledWith('addresses_bob', 'P', 'D')
    expect(await server.ourData()).toEqual({ addresses_bob: 'P+D', someOtherKey: { keep: true } })
    expect((await mirror.get('addresses_bob')).addresses_bob).toBe('P+D')
    // record id of the desktop's record is reused
    expect(server.records.size).toBe(1)
  })

  it('local edit of a key the server did not change wins without merging', async () => {
    const server = new FakeServer()
    await server.desktopWrites({ a: '1', b: '1' })
    const { mirror, engine, merge } = await setup(server)
    await engine.sync()
    await mirror.set({ a: '2' })
    await engine.sync()
    expect(merge).not.toHaveBeenCalled()
    expect(await server.ourData()).toEqual({ a: '2', b: '1' })
  })

  it('retries after a 412 and merges the concurrent desktop write', async () => {
    const server = new FakeServer()
    await server.desktopWrites({ a: '1' })
    const { mirror, engine, merge } = await setup(server)
    await engine.sync()
    await mirror.set({ a: 'phone' })
    server.beforePut = () => server.desktopWrites({ a: 'desk', b: 'new' })
    await engine.sync()
    expect(merge).toHaveBeenCalledWith('a', 'phone', 'desk')
    expect(await server.ourData()).toEqual({ a: 'phone+desk', b: 'new' })
    expect(await mirror.get(null)).toEqual({ a: 'phone+desk', b: 'new' })
  })

  it('propagates deletions both ways', async () => {
    const server = new FakeServer()
    await server.desktopWrites({ a: '1', b: '1' })
    const { mirror, engine } = await setup(server)
    await engine.sync()
    await mirror.remove('a')
    await engine.sync()
    expect(await server.ourData()).toEqual({ b: '1' })
    await server.desktopWrites({})
    await engine.sync()
    expect(await mirror.get(null)).toEqual({})
  })

  it('ignores other extensions and undecryptable records', async () => {
    const server = new FakeServer()
    server.write('other1', await encryptCleartext({ id: 'other1', extId: 'someone@else', data: '{"x":1}' }, keys.default))
    server.write('junk1', { ciphertext: 'AAAA', IV: 'AAAAAAAAAAAAAAAAAAAAAA==', hmac: '00' })
    const { mirror, engine } = await setup(server)
    await mirror.set({ mine: 1 })
    await engine.sync()
    expect(server.records.size).toBe(3)
    expect(await server.ourData()).toEqual({ mine: 1 })
    const other = await decryptBso(server.records.get('other1')!, keys.default)
    expect(JSON.parse(other.data)).toEqual({ x: 1 })
  })

  it('treats every key as changed on the first sync after sign-in', async () => {
    const server = new FakeServer()
    await server.desktopWrites({ addresses_bob: 'D' })
    const { mirror, engine, merge } = await setup(server)
    await mirror.applyRemote({ addresses_bob: { newValue: 'P' } }, 0) // pre-existing, not dirty
    await mirror.markAllDirty()
    await engine.sync()
    expect(merge).toHaveBeenCalledWith('addresses_bob', 'P', 'D')
  })

  it('uses the collection desktop Firefox uses', () => {
    expect(STORAGE_SYNC_COLLECTION).toBe('extension-storage')
  })
})
