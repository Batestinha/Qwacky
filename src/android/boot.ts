// Boots the Android app: installs chrome.* and browser patches, loads storage, starts Firefox Sync.
// Nothing here may import upstream modules that touch `chrome` at load time.
import { App } from '@capacitor/app'
import { createChromeShim } from './chromeShim'
import { preferencesBackend } from './prefsBackend'
import { installWebPatches } from './webPatches'
import { SecretStore, nativeHttp } from './native'
import { FirefoxSyncBridge } from './fxsync/bridge'
import { setFirefoxSyncBridge } from './bridgeInstance'
import { mergeQwackyKey } from './qwackyMerge'

// Upstream's extension ID (manifest.firefox.json, "store" variant as published on addons.mozilla.org).
// storage.sync data is keyed by it in Firefox Sync.
export const UPSTREAM_FIREFOX_EXTENSION_ID = 'qwacky@store-v1.0.1'

export const bootAndroid = async (): Promise<void> => {
  // Upstream treats "?popout=1" as "running in a full tab": hides the popout button and popup-only hints.
  if (!location.search.includes('popout=1')) history.replaceState(null, '', `${location.pathname}?popout=1${location.hash}`)

  const backend = await preferencesBackend()
  const shim = createChromeShim({ version: __APP_VERSION__, backend })
  Object.defineProperty(globalThis, 'chrome', { value: shim.api, configurable: true, writable: true })
  ;(globalThis as any).__QWACKY_ANDROID__ = true
  installWebPatches()
  await shim.ready

  const bridge = new FirefoxSyncBridge({
    http: nativeHttp,
    secrets: {
      get: async key => (await SecretStore.get({ key })).value,
      set: (key, value) => SecretStore.set({ key, value }),
      remove: key => SecretStore.remove({ key }),
    },
    plain: backend,
    mirror: shim.sync,
    extId: UPSTREAM_FIREFOX_EXTENSION_ID,
    merge: mergeQwackyKey,
    deviceName: 'Qwacky on Android',
    userAgent: `Mozilla/5.0 (Linux; Android) Qwacky-Android/${__APP_VERSION__}`,
  })
  setFirefoxSyncBridge(bridge)
  shim.sync.onLocalChange = () => bridge.scheduleSync()

  await import('./appBackground')

  await bridge.init()
  bridge.scheduleSync(1500)
  void App.addListener('resume', () => bridge.scheduleSync(500))
}
