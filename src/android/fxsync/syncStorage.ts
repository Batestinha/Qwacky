// Sync 1.5 storage node client (Hawk-signed), crypto/keys, and BSO helpers.
import { HttpClient, HttpResponse, HttpStatusError, header, parseJson } from './http'
import { utf8 } from './bytes'
import { hawkHeader } from './hawk'
import { EncryptedPayload, KeyBundle, decryptPayload, encryptPayload, keyBundleFromB64Pair } from './crypto'
import { SyncNodeToken } from './fxaClient'

export interface Bso {
  id: string
  modified: number
  payload: string
}

export interface CollectionKeys {
  default: KeyBundle
  collections: Record<string, KeyBundle>
}

export const keyForCollection = (keys: CollectionKeys, collection: string): KeyBundle =>
  keys.collections[collection] || keys.default

export class SyncStorageClient {
  constructor(private readonly http: HttpClient, private readonly node: SyncNodeToken, private readonly userAgent = 'Qwacky-Android') {}

  async request(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<HttpResponse> {
    const url = this.node.apiEndpoint + path
    const bodyText = body === undefined ? undefined : JSON.stringify(body)
    const authorization = await hawkHeader({
      method,
      url,
      credentials: { id: this.node.id, key: utf8(this.node.key) },
      body: bodyText,
      contentType: 'application/json',
    })
    return this.http({
      url,
      method,
      body: bodyText,
      headers: {
        Authorization: authorization,
        Accept: 'application/json',
        'User-Agent': this.userAgent,
        ...(bodyText !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...extraHeaders,
      },
    })
  }

  async getCryptoKeys(syncKey: KeyBundle): Promise<CollectionKeys> {
    const response = await this.request('GET', '/storage/crypto/keys')
    if (response.status === 404) {
      throw new Error('This Mozilla account has no Firefox Sync data yet. Turn on Sync in Firefox on your computer first.')
    }
    ensure(response, 'crypto/keys')
    const bso = parseJson<Bso>(response)
    if (!bso?.payload) throw new Error('crypto/keys is malformed')
    const clear = JSON.parse(await decryptPayload(JSON.parse(bso.payload) as EncryptedPayload, syncKey))
    const collections: Record<string, KeyBundle> = {}
    for (const [name, pair] of Object.entries(clear.collections || {})) collections[name] = keyBundleFromB64Pair(pair)
    return { default: keyBundleFromB64Pair(clear.default), collections }
  }

  async listCollection(collection: string): Promise<{ records: Bso[]; lastModified: string | null }> {
    const response = await this.request('GET', `/storage/${encodeURIComponent(collection)}?full=1`)
    if (response.status === 404) return { records: [], lastModified: null }
    ensure(response, collection)
    const records = parseJson<Bso[]>(response)
    return { records: Array.isArray(records) ? records : [], lastModified: header(response, 'x-last-modified') ?? null }
  }

  // Returns the new modified timestamp, or null on 412 (someone else wrote first).
  async putRecord(collection: string, id: string, payload: EncryptedPayload, ifUnmodifiedSince: string | null): Promise<string | null> {
    const response = await this.request(
      'PUT',
      `/storage/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`,
      { id, payload: JSON.stringify(payload) },
      ifUnmodifiedSince ? { 'X-If-Unmodified-Since': ifUnmodifiedSince } : {}
    )
    if (response.status === 412) return null
    ensure(response, `${collection}/${id}`)
    return header(response, 'x-last-modified') || response.body.trim() || null
  }
}

const ensure = (response: HttpResponse, what: string): void => {
  if (response.status >= 200 && response.status < 300) return
  throw new HttpStatusError(`Firefox Sync ${what} request failed with ${response.status}`, response.status, response.body)
}

export const decryptBso = async (bso: Bso, key: KeyBundle): Promise<any> =>
  JSON.parse(await decryptPayload(JSON.parse(bso.payload) as EncryptedPayload, key))

export const encryptCleartext = (cleartext: unknown, key: KeyBundle): Promise<EncryptedPayload> =>
  encryptPayload(JSON.stringify(cleartext), key)
