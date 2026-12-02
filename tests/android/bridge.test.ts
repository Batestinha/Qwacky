import { describe, expect, it } from 'vitest'
import { FirefoxSyncBridge } from '../../src/android/fxsync/bridge'
import { HttpRequest, HttpResponse } from '../../src/android/fxsync/http'
import { SyncStorageArea, SYNC_QUOTA } from '../../src/android/storageArea'
import { memoryBackend } from './helpers'

const ACCOUNT = JSON.stringify({ email: 'a@b.c', uid: 'u', sessionToken: 'aa'.repeat(32), kB: 'bb'.repeat(32), deviceId: 'd' })

const memory = (initial: Record<string, string> = {}) => {
  const map = new Map(Object.entries(initial))
  return { map, get: async (k: string) => map.get(k) ?? null, set: async (k: string, v: string) => void map.set(k, v), remove: async (k: string) => void map.delete(k) }
}

const setup = async (status: HttpResponse) => {
  const seen: HttpRequest[] = []
  const secrets = memory({ 'fxsync.account': ACCOUNT })
  const mirror = new SyncStorageArea('sync', memoryBackend(), 'sync:', () => {}, SYNC_QUOTA)
  await mirror.set({ addresses_bob: '[]' })
  const bridge = new FirefoxSyncBridge({
    http: async request => {
      seen.push(request)
      if (request.url.endsWith('/session/status')) return status
      throw new Error(`unexpected request ${request.url}`)
    },
    secrets,
    plain: memory(),
    mirror,
    extId: 'x@y',
    merge: async (_key, local) => local,
    deviceName: async () => 'test',
  })
  await bridge.init()
  let listed = 0
  // A storage token that is still valid for an hour.
  ;(bridge as any).session = {
    node: { expiresAt: Date.now() + 3_600_000 },
    keys: { default: { encKey: new Uint8Array(32), hmacKey: new Uint8Array(32) }, collections: {} },
    storage: { listCollection: async () => (listed++, { records: [], lastModified: null }), putRecord: async () => '1.00' },
  }
  return { bridge, secrets, mirror, seen, listed: () => listed }
}

describe('FirefoxSyncBridge with a cached storage token', () => {
  it('signs out at the next sync after the device was removed, and keeps the data', async () => {
    const { bridge, secrets, mirror, listed } = await setup({ status: 401, headers: {}, body: JSON.stringify({ code: 401, errno: 110, message: 'Invalid authentication token' }) })
    await bridge.syncNow()
    expect(bridge.status.phase).toBe('signed-out')
    expect(bridge.status.error).toMatch(/disconnected/)
    expect(secrets.map.has('fxsync.account')).toBe(false)
    expect(listed()).toBe(0)
    expect(await mirror.get(null)).toEqual({ addresses_bob: '[]' })
  })

  it('syncs when the session is still valid', async () => {
    const { bridge, seen, listed } = await setup({ status: 200, headers: {}, body: JSON.stringify({ state: 'verified', uid: 'u' }) })
    await bridge.syncNow()
    expect(bridge.status.phase).toBe('ready')
    expect(bridge.status.error).toBeNull()
    expect(seen).toHaveLength(1)
    expect(listed()).toBe(1)
  })
})
