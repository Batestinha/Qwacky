// A small chrome.* implementation so upstream Qwacky's popup code runs unchanged inside the Android app.
import { ChangeMap, KvBackend, StorageArea, SyncStorageArea, SYNC_QUOTA } from './storageArea'

type Listener<A extends unknown[]> = (...args: A) => unknown

export class ChromeEvent<A extends unknown[]> {
  private listeners = new Set<Listener<A>>()
  addListener = (listener: Listener<A>): void => {
    this.listeners.add(listener)
  }
  removeListener = (listener: Listener<A>): void => {
    this.listeners.delete(listener)
  }
  hasListener = (listener: Listener<A>): boolean => this.listeners.has(listener)
  hasListeners = (): boolean => this.listeners.size > 0
  dispatch(...args: A): unknown[] {
    return Array.from(this.listeners).map(listener => {
      try {
        return listener(...args)
      } catch (error) {
        console.error('chrome event listener failed', error)
        return undefined
      }
    })
  }
}

export interface ShimOptions {
  version: string
  backend: KvBackend
}

export interface ChromeShim {
  api: any
  local: StorageArea
  sync: SyncStorageArea
  ready: Promise<void>
}

const GRANTED_PERMISSIONS = new Set(['storage', 'clipboardWrite'])

type MessageListener = (message: any, sender: any, sendResponse: (response?: unknown) => void) => unknown

export const createChromeShim = ({ version, backend }: ShimOptions): ChromeShim => {
  const onChanged = new ChromeEvent<[ChangeMap, string]>()
  const emit = (changes: ChangeMap, areaName: string) => {
    onChanged.dispatch(changes, areaName)
  }

  const local = new StorageArea('local', backend, 'local:', emit)
  const sync = new SyncStorageArea('sync', backend, 'sync:', emit, SYNC_QUOTA)

  const onMessage = new ChromeEvent<Parameters<MessageListener>>()

  // Messages go to every listener in this single context (popup + app background are one page here).
  const sendMessage = (message: unknown, callback?: (response: unknown) => void): Promise<unknown> =>
    new Promise(resolve => {
      setTimeout(() => {
        let settled = false
        const settle = (response?: unknown) => {
          if (settled) return
          settled = true
          callback?.(response)
          resolve(response)
        }
        const results = onMessage.dispatch(message, { id: 'qwacky-android' }, settle)
        const pending: Promise<unknown>[] = []
        for (const result of results) {
          if (result && typeof (result as Promise<unknown>).then === 'function') pending.push(result as Promise<unknown>)
        }
        if (pending.length > 0) {
          Promise.allSettled(pending).then(outcomes => {
            const value = outcomes.find(o => o.status === 'fulfilled' && o.value !== undefined) as PromiseFulfilledResult<unknown> | undefined
            settle(value?.value)
          })
        } else if (!results.some(r => r === true)) {
          settle(undefined)
        }
      }, 0)
    })

  const manifest = {
    manifest_version: 3,
    name: 'Qwacky',
    version,
    permissions: ['storage'],
    optional_permissions: ['clipboardWrite'],
    action: { default_title: 'Qwacky' },
  }

  const permissionsEvent = () => new ChromeEvent<[unknown]>()

  const api = {
    runtime: {
      id: 'qwacky-android',
      lastError: undefined,
      getManifest: () => manifest,
      getURL: (path: string) => `/${path.replace(/^\//, '')}`,
      sendMessage,
      onMessage,
      onInstalled: new ChromeEvent<[unknown]>(),
      onSuspend: new ChromeEvent<[]>(),
    },
    storage: {
      local,
      sync,
      onChanged,
    },
    permissions: {
      contains: (query: { permissions?: string[] }) =>
        Promise.resolve((query.permissions || []).every(p => GRANTED_PERMISSIONS.has(p))),
      request: () => Promise.resolve(false),
      remove: () => Promise.resolve(true),
      getAll: () => Promise.resolve({ permissions: Array.from(GRANTED_PERMISSIONS), origins: [] }),
      onAdded: permissionsEvent(),
      onRemoved: permissionsEvent(),
    },
  }

  const ready = Promise.all([local.load(), sync.load()]).then(() => undefined)

  return { api, local, sync, ready }
}
