import { describe, expect, it } from 'vitest'
import { StorageArea, SyncStorageArea, SYNC_QUOTA } from '../../src/android/storageArea'
import { memoryBackend, tick } from './helpers'


describe('StorageArea (chrome.storage semantics)', () => {
  it('supports every get() key form and returns copies', async () => {
    const area = new StorageArea('local', memoryBackend(), 'local:', () => {})
    await area.set({ a: 1, b: { c: [1, 2] } })
    expect(await area.get('a')).toEqual({ a: 1 })
    expect(await area.get(['a', 'missing'])).toEqual({ a: 1 })
    expect(await area.get({ a: 0, z: 'default' })).toEqual({ a: 1, z: 'default' })
    expect(await area.get(null)).toEqual({ a: 1, b: { c: [1, 2] } })
    const copy = (await area.get('b')).b
    copy.c.push(3)
    expect((await area.get('b')).b.c).toEqual([1, 2])
  })

  it('persists and reloads', async () => {
    const backend = memoryBackend()
    const area = new StorageArea('local', backend, 'local:', () => {})
    await area.set({ token: 'x', list: [1] })
    await area.remove('token')
    const reloaded = new StorageArea('local', backend, 'local:', () => {})
    await reloaded.load()
    expect(await reloaded.get(null)).toEqual({ list: [1] })
  })

  it('emits onChanged only for real changes', async () => {
    const events: Array<[Record<string, unknown>, string]> = []
    const area = new StorageArea('local', memoryBackend(), 'local:', (c, a) => events.push([c, a]))
    await area.set({ a: 1 })
    await area.set({ a: 1 })
    await area.set({ a: 2 })
    await tick()
    expect(events).toEqual([
      [{ a: { newValue: 1 } }, 'local'],
      [{ a: { oldValue: 1, newValue: 2 } }, 'local'],
    ])
  })

  it('enforces sync quotas with chrome-compatible messages', async () => {
    const area = new SyncStorageArea('sync', memoryBackend(), 'sync:', () => {}, SYNC_QUOTA)
    await expect(area.set({ big: 'x'.repeat(9000) })).rejects.toThrow(/QUOTA_BYTES/)
    expect((area as any).QUOTA_BYTES).toBe(102400)
  })
})

describe('SyncStorageArea dirty tracking', () => {
  it('marks local writes dirty, not remote ones, and protects newer local edits', async () => {
    const backend = memoryBackend()
    const area = new SyncStorageArea('sync', backend, 'sync:', () => {}, SYNC_QUOTA)
    let localChanges = 0
    area.onLocalChange = () => localChanges++

    await area.set({ a: 'local' })
    expect(Array.from(area.dirty().keys())).toEqual(['a'])
    const gen = area.generation()

    await area.applyRemote({ b: { newValue: 'remote' } }, gen)
    expect(Array.from(area.dirty().keys())).toEqual(['a'])
    expect(localChanges).toBe(1)

    await area.set({ a: 'newer' }) // happens while a sync is in flight
    await area.applyRemote({ a: { newValue: 'stale' } }, gen)
    expect((await area.get('a')).a).toBe('newer')

    await area.clearDirty(['a'], gen)
    expect(area.dirty().has('a')).toBe(true) // still dirty: changed after `gen`

    const reloaded = new SyncStorageArea('sync', backend, 'sync:', () => {}, SYNC_QUOTA)
    await reloaded.load()
    expect(reloaded.dirty().has('a')).toBe(true)
    expect(await reloaded.get(null)).toEqual({ a: 'newer', b: 'remote' })
  })
})
