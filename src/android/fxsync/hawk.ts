// Hawk request signing (https://github.com/mozilla/hawk), as used by the FxA auth server and Sync storage.
import { utf8, toBase64, randomBytes } from './bytes'
import { hmacSha256, sha256 } from './crypto'

export interface HawkCredentials {
  id: string
  key: Uint8Array
}

// Seconds to add to the local clock; updated when a server reports skew.
let clockOffsetSec = 0

export const setHawkClockOffset = (offsetSec: number): void => {
  clockOffsetSec = Number.isFinite(offsetSec) ? Math.round(offsetSec) : 0
}

export const hawkNow = (): number => Math.floor(Date.now() / 1000) + clockOffsetSec

const normalizeContentType = (contentType: string): string => contentType.split(';')[0].trim().toLowerCase()

export const hawkPayloadHash = async (contentType: string, body: string): Promise<string> =>
  toBase64(await sha256(utf8(`hawk.1.payload\n${normalizeContentType(contentType)}\n${body}\n`)))

export interface HawkHeaderOptions {
  method: string
  url: string
  credentials: HawkCredentials
  body?: string
  contentType?: string
  ts?: number
  nonce?: string
  ext?: string
}

export const hawkHeader = async (opts: HawkHeaderOptions): Promise<string> => {
  const url = new URL(opts.url)
  const method = opts.method.toUpperCase()
  const ts = String(opts.ts ?? hawkNow())
  const nonce = opts.nonce ?? toBase64(randomBytes(6))
  const host = url.hostname.toLowerCase()
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  const resource = url.pathname + url.search
  const hash = opts.body ? await hawkPayloadHash(opts.contentType || 'application/json', opts.body) : ''

  const normalized = [
    'hawk.1.header',
    ts,
    nonce,
    method,
    resource,
    host,
    port,
    hash,
    opts.ext ?? '',
  ].join('\n') + '\n'

  const mac = toBase64(await hmacSha256(opts.credentials.key, utf8(normalized)))

  let header = `Hawk id="${opts.credentials.id}", ts="${ts}", nonce="${nonce}"`
  if (hash) header += `, hash="${hash}"`
  if (opts.ext) header += `, ext="${opts.ext}"`
  header += `, mac="${mac}"`
  return header
}
