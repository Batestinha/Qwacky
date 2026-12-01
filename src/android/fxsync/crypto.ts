// WebCrypto primitives for the FxA onepw protocol and Firefox Sync record encryption.
import { utf8, fromUtf8, toHex, fromHex, toBase64, fromBase64, equalBytes, randomBytes } from './bytes'

const subtle = (): SubtleCrypto => {
  if (!globalThis.crypto?.subtle) throw new Error('WebCrypto is not available')
  return globalThis.crypto.subtle
}

// TS 4.9 lib typings want ArrayBuffer-backed views; copy to be safe and explicit.
const buf = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer as ArrayBuffer

export const sha256 = async (data: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await subtle().digest('SHA-256', buf(data)))

export const hmacSha256 = async (key: Uint8Array, data: Uint8Array): Promise<Uint8Array> => {
  const k = await subtle().importKey('raw', buf(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return new Uint8Array(await subtle().sign('HMAC', k, buf(data)))
}

// HKDF-SHA256 with an empty salt (RFC 5869: equivalent to HashLen zero bytes), as FxA uses.
export const hkdf = async (secret: Uint8Array, info: string, length: number): Promise<Uint8Array> => {
  const k = await subtle().importKey('raw', buf(secret), 'HKDF', false, ['deriveBits'])
  const bits = await subtle().deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new ArrayBuffer(0), info: buf(utf8(info)) },
    k,
    length * 8
  )
  return new Uint8Array(bits)
}

export const pbkdf2Sha256 = async (password: Uint8Array, salt: Uint8Array, iterations: number, length: number): Promise<Uint8Array> => {
  const k = await subtle().importKey('raw', buf(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await subtle().deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: buf(salt), iterations },
    k,
    length * 8
  )
  return new Uint8Array(bits)
}

const PICL = 'identity.mozilla.com/picl/v1/'

// ---- onepw client-side key stretching ----

export const quickStretchPassword = (email: string, password: string): Promise<Uint8Array> =>
  pbkdf2Sha256(utf8(password), utf8(`${PICL}quickStretch:${email}`), 1000, 32)

export const deriveOnepw = (secret: Uint8Array, name: string, size: number): Promise<Uint8Array> =>
  hkdf(secret, PICL + name, size)

export const authPWFromStretched = (stretched: Uint8Array): Promise<Uint8Array> => deriveOnepw(stretched, 'authPW', 32)

export const unwrapBKeyFromStretched = (stretched: Uint8Array): Promise<Uint8Array> => deriveOnepw(stretched, 'unwrapBkey', 32)

// Token (sessionToken / keyFetchToken) → Hawk id, Hawk key and an extra 32-byte key (keyRequestKey for keyFetchToken).
export const deriveTokenKeys = async (token: Uint8Array, tokenType: string): Promise<{ id: string; key: Uint8Array; extra: Uint8Array }> => {
  const material = await deriveOnepw(token, tokenType, 96)
  return { id: toHex(material.subarray(0, 32)), key: material.slice(32, 64), extra: material.slice(64, 96) }
}

// /account/keys response: ciphertext || HMAC(32). Returns kA || wrap(kB).
export const unbundleKeys = async (keyRequestKey: Uint8Array, bundle: Uint8Array): Promise<Uint8Array> => {
  if (bundle.length < 32 + 1) throw new Error('Key bundle too short')
  const ciphertext = bundle.subarray(0, bundle.length - 32)
  const mac = bundle.subarray(bundle.length - 32)
  const material = await deriveOnepw(keyRequestKey, 'account/keys', 32 + ciphertext.length)
  const hmacKey = material.subarray(0, 32)
  const xorKey = material.subarray(32)
  const expected = await hmacSha256(hmacKey, ciphertext)
  if (!equalBytes(expected, mac)) throw new Error('Key bundle HMAC mismatch')
  return ciphertext.map((b, i) => b ^ xorKey[i])
}

// ---- Firefox Sync record crypto ----

export interface KeyBundle {
  encKey: Uint8Array
  hmacKey: Uint8Array
}

// kSync bundle: HKDF(kB, "identity.mozilla.com/picl/v1/oldsync", 64)
export const syncKeyBundleFromKB = async (kB: Uint8Array): Promise<KeyBundle> => {
  const material = await hkdf(kB, `${PICL}oldsync`, 64)
  return { encKey: material.slice(0, 32), hmacKey: material.slice(32, 64) }
}

export const keyBundleFromB64Pair = (pair: unknown): KeyBundle => {
  if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
    throw new Error('Invalid key bundle')
  }
  return { encKey: fromBase64(pair[0]), hmacKey: fromBase64(pair[1]) }
}

export interface EncryptedPayload {
  ciphertext: string
  IV: string
  hmac: string
}

export const decryptPayload = async (payload: EncryptedPayload, bundle: KeyBundle): Promise<string> => {
  if (!payload || typeof payload.ciphertext !== 'string' || typeof payload.IV !== 'string' || typeof payload.hmac !== 'string') {
    throw new Error('Malformed encrypted payload')
  }
  const expected = await hmacSha256(bundle.hmacKey, utf8(payload.ciphertext))
  if (!equalBytes(expected, fromHex(payload.hmac))) throw new Error('Record HMAC mismatch')
  const key = await subtle().importKey('raw', buf(bundle.encKey), { name: 'AES-CBC' }, false, ['decrypt'])
  const plain = await subtle().decrypt({ name: 'AES-CBC', iv: buf(fromBase64(payload.IV)) }, key, buf(fromBase64(payload.ciphertext)))
  return fromUtf8(new Uint8Array(plain))
}

export const encryptPayload = async (cleartext: string, bundle: KeyBundle, iv: Uint8Array = randomBytes(16)): Promise<EncryptedPayload> => {
  const key = await subtle().importKey('raw', buf(bundle.encKey), { name: 'AES-CBC' }, false, ['encrypt'])
  const cipher = new Uint8Array(await subtle().encrypt({ name: 'AES-CBC', iv: buf(iv) }, key, buf(utf8(cleartext))))
  const ciphertext = toBase64(cipher)
  const hmac = toHex(await hmacSha256(bundle.hmacKey, utf8(ciphertext)))
  return { ciphertext, IV: toBase64(iv), hmac }
}
