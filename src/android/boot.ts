// Starts Firefox Sync for the app's chrome.storage.sync. Imported after installChrome.
import { App } from '@capacitor/app'
import { backend, shim } from './installChrome'
import { SecretStore, nativeHttp } from './native'
import { randomBytes } from './fxsync/bytes'
import { FirefoxSyncBridge } from './fxsync/bridge'
import { setFirefoxSyncBridge } from './bridgeInstance'
import { mergeQwackyKey } from './qwackyMerge'

// Upstream's extension ID (manifest.firefox.json, "store" variant as published on addons.mozilla.org).
// storage.sync data is keyed by it in Firefox Sync.
export const UPSTREAM_FIREFOX_EXTENSION_ID = 'qwacky@store-v1.0.1'

// Mozilla's settings page groups connected devices by name and signs out every device with that name
// at once, so each install needs its own: "Qwacky on Pixel 7a (k3f9)".
const deviceName = async (): Promise<string> => {
  let model = 'Android'
  try {
    model = (await SecretStore.deviceModel()).model || model
  } catch {
    // keep the generic name
  }
  let suffix = await backend.get('fxsync.deviceSuffix')
  if (!suffix) {
    suffix = Array.from(randomBytes(4), b => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('')
    await backend.set('fxsync.deviceSuffix', suffix)
  }
  return `Qwacky on ${model} (${suffix})`
}

export const startFirefoxSync = async (): Promise<void> => {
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
    deviceName,
    userAgent: `Mozilla/5.0 (Linux; Android) Qwacky-Android/${__APP_VERSION__}`,
  })
  setFirefoxSyncBridge(bridge)
  shim.sync.onLocalChange = () => bridge.scheduleSync()

  await shim.ready
  await bridge.init()
  bridge.scheduleSync(1500)
  void App.addListener('resume', () => bridge.scheduleSync(500))
}
