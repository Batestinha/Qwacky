import type { FirefoxSyncBridge } from './fxsync/bridge'

let instance: FirefoxSyncBridge | null = null

export const setFirefoxSyncBridge = (bridge: FirefoxSyncBridge): void => {
  instance = bridge
}

export const getFirefoxSyncBridge = (): FirefoxSyncBridge | null => instance
