import { Preferences } from '@capacitor/preferences'
import { KvBackend } from './storageArea'

// Synchronous to construct (the chrome shim must exist before any upstream module runs);
// every call waits for the Preferences group to be configured.
export const preferencesBackend = (group = 'QwackyStorage'): KvBackend => {
  const configured = Preferences.configure({ group })
  return {
    keys: async () => {
      await configured
      return (await Preferences.keys()).keys
    },
    get: async key => {
      await configured
      return (await Preferences.get({ key })).value
    },
    set: async (key, value) => {
      await configured
      await Preferences.set({ key, value })
    },
    remove: async key => {
      await configured
      await Preferences.remove({ key })
    },
  }
}
