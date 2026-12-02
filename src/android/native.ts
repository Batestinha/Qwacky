// Bindings to the app's own native plugins (android/app/src/main/java/.../RawHttpPlugin.java, SecretStorePlugin.java).
import { registerPlugin } from '@capacitor/core'
import { HttpClient } from './fxsync/http'

interface RawHttpPlugin {
  request(options: { url: string; method: string; headers: Record<string, string>; body?: string }): Promise<{
    status: number
    headers: Record<string, string>
    body: string
  }>
}

interface SecretStorePlugin {
  get(options: { key: string }): Promise<{ value: string | null }>
  set(options: { key: string; value: string }): Promise<void>
  remove(options: { key: string }): Promise<void>
  deviceModel(): Promise<{ model: string }>
}

export const RawHttp = registerPlugin<RawHttpPlugin>('RawHttp')
export const SecretStore = registerPlugin<SecretStorePlugin>('SecretStore')

// Native HTTP: no CORS, the request body is sent byte for byte (Hawk payload hashes depend on it).
export const nativeHttp: HttpClient = async request => {
  const result = await RawHttp.request({
    url: request.url,
    method: request.method,
    headers: request.headers || {},
    ...(request.body !== undefined ? { body: request.body } : {}),
  })
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(result.headers || {})) headers[name.toLowerCase()] = value
  return { status: result.status, headers, body: result.body || '' }
}
