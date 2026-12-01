// Qwacky-aware merge of one storage.sync key when this device and the server both changed it.
// Values use upstream SyncService's exact wire format: a JSON string, or "__COMPRESSED__" + base64(gzip(JSON))
// once the JSON is longer than 4096 characters.
import { syncService, pruneTombstones } from '../services/SyncService'
import { Address, ReverseAlias } from '../types'
import { fromBase64, toBase64 } from './fxsync/bytes'

const COMPRESSED_PREFIX = '__COMPRESSED__'
const COMPRESSION_THRESHOLD = 4096

const pipe = async (bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> => {
  const out = new Blob([bytes.slice().buffer as ArrayBuffer]).stream().pipeThrough(stream)
  return new Uint8Array(await new Response(out).arrayBuffer())
}

export const decodeSyncValue = async (value: unknown): Promise<unknown> => {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') return value
  let json = value
  if (value.startsWith(COMPRESSED_PREFIX)) {
    const raw = await pipe(fromBase64(value.slice(COMPRESSED_PREFIX.length)), new DecompressionStream('gzip'))
    json = new TextDecoder().decode(raw)
  }
  try {
    return JSON.parse(json)
  } catch {
    return null
  }
}

export const encodeSyncValue = async (data: unknown): Promise<string> => {
  const json = JSON.stringify(data)
  if (json.length <= COMPRESSION_THRESHOLD) return json
  const gz = await pipe(new TextEncoder().encode(json), new CompressionStream('gzip'))
  return COMPRESSED_PREFIX + toBase64(gz)
}

const asArray = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : [])

interface SessionData {
  accounts: Array<{ username: string; lastUsed: number; [k: string]: unknown }>
  [k: string]: unknown
}

export const mergeQwackyKey = async (key: string, local: unknown, remote: unknown): Promise<unknown> => {
  try {
    if (key.startsWith('addresses_')) {
      const merged = await syncService.mergeAddresses(
        asArray<Address>(await decodeSyncValue(local)),
        asArray<Address>(await decodeSyncValue(remote))
      )
      return encodeSyncValue(pruneTombstones(merged))
    }
    if (key.startsWith('reverse_aliases_')) {
      const merged = await syncService.mergeReverseAliases(
        asArray<ReverseAlias>(await decodeSyncValue(local)),
        asArray<ReverseAlias>(await decodeSyncValue(remote))
      )
      return encodeSyncValue(pruneTombstones(merged))
    }
    if (key.startsWith('total_count_') || key === 'lastSyncTime') {
      const a = Number(local) || 0
      const b = Number(remote) || 0
      return Math.max(a, b)
    }
    if (key === 'session_data') {
      const l = (await decodeSyncValue(local)) as SessionData | null
      const r = (await decodeSyncValue(remote)) as SessionData | null
      if (!l || !Array.isArray(l.accounts)) return remote
      if (!r || !Array.isArray(r.accounts)) return local
      const byName = new Map<string, SessionData['accounts'][number]>()
      for (const acc of [...r.accounts, ...l.accounts]) {
        const existing = byName.get(acc.username)
        if (!existing || (acc.lastUsed || 0) >= (existing.lastUsed || 0)) byName.set(acc.username, acc)
      }
      return encodeSyncValue({ ...l, accounts: Array.from(byName.values()) })
    }
  } catch (error) {
    console.error('Qwacky merge failed for', key, error)
  }
  return local
}
