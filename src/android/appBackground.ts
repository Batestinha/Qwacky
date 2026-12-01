// The parts of upstream's background.ts that make sense in the app (no tabs, menus or content scripts).
// Imported only after the chrome shim is installed.
import { Browser } from '@capacitor/browser'
import { syncService } from '../services/SyncService'

const api = chrome

api.runtime.onMessage.addListener((message: any, _sender: unknown, sendResponse: (response?: unknown) => void) => {
  if (!message || typeof message !== 'object' || typeof message.action !== 'string') return false

  if (message.action === 'getFeatureState') {
    sendResponse({ enabled: false })
    return true
  }
  if (message.action === 'toggleFeature') {
    sendResponse({ success: false, reason: 'unsupported' })
    return true
  }
  if (message.action === 'openDdgEmail') {
    void Browser.open({ url: 'https://duckduckgo.com/email/settings/account' })
    return false
  }
  return false
})

// Same wiring as upstream background.ts: changes that arrive in storage.sync are merged into local data.
api.storage.onChanged.addListener(async (changes: Record<string, chrome.storage.StorageChange>, namespace: string) => {
  if (namespace !== 'sync') return
  for (const key in changes) {
    try {
      if (key.startsWith('addresses_')) {
        await syncService.handleSyncChange(key, changes[key].newValue || [])
      } else if (key.startsWith('reverse_aliases_')) {
        await syncService.handleReverseAliasSyncChange(key, changes[key].newValue || [])
      } else if (key === 'session_data') {
        await syncService.handleSessionSyncChange(changes[key].newValue)
      }
    } catch (error) {
      console.error('Error handling sync change:', error)
    }
  }
})
