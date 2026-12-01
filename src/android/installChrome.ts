// MUST be the first import of src/android/main.tsx: upstream modules read `chrome` while they load.
// Everything here is synchronous; storage finishes loading in the background and its API waits for it.
import { createChromeShim, ChromeShim } from './chromeShim'
import { preferencesBackend } from './prefsBackend'
import { installWebPatches } from './webPatches'
import { KvBackend } from './storageArea'

// Upstream treats "?popout=1" as "running in a full tab": hides the popout button and popup-only hints.
if (!location.search.includes('popout=1')) history.replaceState(null, '', `${location.pathname}?popout=1${location.hash}`)

export const backend: KvBackend = preferencesBackend()
export const shim: ChromeShim = createChromeShim({ version: __APP_VERSION__, backend })

Object.defineProperty(globalThis, 'chrome', { value: shim.api, configurable: true, writable: true })
;(globalThis as any).__QWACKY_ANDROID__ = true
installWebPatches()
