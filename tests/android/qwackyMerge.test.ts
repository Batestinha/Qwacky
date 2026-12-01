import { describe, expect, it } from 'vitest'
import { decodeSyncValue, encodeSyncValue, mergeQwackyKey } from '../../src/android/qwackyMerge'

const addr = (value: string, ts: number, extra: Record<string, unknown> = {}) => ({ value, timestamp: ts, lastModified: ts, ...extra })

describe('Qwacky sync value format', () => {
  it('keeps short values as plain JSON strings', async () => {
    const encoded = await encodeSyncValue([addr('a', 1)])
    expect(encoded).toBe(JSON.stringify([addr('a', 1)]))
    expect(await decodeSyncValue(encoded)).toEqual([addr('a', 1)])
  })

  it('gzips long values like upstream SyncService (__COMPRESSED__ + base64)', async () => {
    const many = Array.from({ length: 200 }, (_, i) => addr(`alias${i}xyz`, 1700000000000 + i, { notes: 'note' }))
    const encoded = await encodeSyncValue(many)
    expect(typeof encoded).toBe('string')
    expect((encoded as string).startsWith('__COMPRESSED__')).toBe(true)
    expect(await decodeSyncValue(encoded)).toEqual(many)
  })

  it('reads raw (non-string) arrays too', async () => {
    expect(await decodeSyncValue([1, 2])).toEqual([1, 2])
  })
})

describe('mergeQwackyKey', () => {
  it('unions addresses and lets the newer edit win', async () => {
    const local = JSON.stringify([addr('a', 1), addr('b', 2, { notes: 'old', lastModified: 2 })])
    const remote = JSON.stringify([addr('b', 2, { notes: 'new', lastModified: 5 }), addr('c', 3)])
    const merged = (await decodeSyncValue(await mergeQwackyKey('addresses_bob', local, remote))) as any[]
    expect(merged.map(a => a.value).sort()).toEqual(['a', 'b', 'c'])
    expect(merged.find(a => a.value === 'b').notes).toBe('new')
  })

  it('merges send addresses by recipient', async () => {
    const ra = (recipientEmail: string, ts: number) => ({ recipientEmail, alias: `${recipientEmail}_x@duck.com`, timestamp: ts })
    const merged = (await decodeSyncValue(await mergeQwackyKey('reverse_aliases_bob', JSON.stringify([ra('p@q.r', 1)]), JSON.stringify([ra('s@t.u', 2)])))) as any[]
    expect(merged.map(r => r.recipientEmail).sort()).toEqual(['p@q.r', 's@t.u'])
  })

  it('takes the maximum generated count', async () => {
    expect(await mergeQwackyKey('total_count_bob', 7, 12)).toBe(12)
  })

  it('keeps every account in session data', async () => {
    const local = JSON.stringify({ accounts: [{ username: 'a', lastUsed: 1 }], currentAccount: 'a', settings: {} })
    const remote = JSON.stringify({ accounts: [{ username: 'b', lastUsed: 2 }, { username: 'a', lastUsed: 0 }], currentAccount: 'b', settings: {} })
    const merged = (await decodeSyncValue(await mergeQwackyKey('session_data', local, remote))) as any
    expect(merged.accounts.map((a: any) => a.username).sort()).toEqual(['a', 'b'])
    expect(merged.currentAccount).toBe('a')
  })

  it('falls back to the local value for unknown keys', async () => {
    expect(await mergeQwackyKey('somethingElse', 'L', 'R')).toBe('L')
  })
})
