import { Preferences } from '@capacitor/preferences'
import { KvBackend } from './storageArea'

export const preferencesBackend = async (group = 'QwackyStorage'): Promise<KvBackend> => {
  await Preferences.configure({ group })
  return {
    keys: async () => (await Preferences.keys()).keys,
    get: async key => (await Preferences.get({ key })).value,
    set: (key, value) => Preferences.set({ key, value }),
    remove: key => Preferences.remove({ key }),
  }
}
