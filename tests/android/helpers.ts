import { KvBackend } from '../../src/android/storageArea'

export const memoryBackend = (): KvBackend & { map: Map<string, string> } => {
  const map = new Map<string, string>()
  return {
    map,
    keys: async () => Array.from(map.keys()),
    get: async key => map.get(key) ?? null,
    set: async (key, value) => void map.set(key, value),
    remove: async key => void map.delete(key),
  }
}

export const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms))
