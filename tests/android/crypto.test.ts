import { describe, expect, it } from 'vitest'
import { createCipheriv, createHmac, hkdfSync } from 'node:crypto'
import { fromHex, toHex, utf8, xor, toBase64, fromBase64 } from '../../src/android/fxsync/bytes'
import {
  authPWFromStretched,
  decryptPayload,
  deriveTokenKeys,
  encryptPayload,
  hkdf,
  quickStretchPassword,
  syncKeyBundleFromKB,
  unbundleKeys,
  unwrapBKeyFromStretched,
} from '../../src/android/fxsync/crypto'

// Test vectors from https://github.com/mozilla/fxa-auth-server/wiki/onepw-protocol#test-vectors
const V = {
  email: 'andré@example.org',
  password: 'pässwörd',
  quickStretchedPW: 'e4e8889bd8bd61ad6de6b95c059d56e7b50dacdaf62bd84644af7e2add84345d',
  authPW: '247b675ffb4c46310bc87e26d712153abe5e1c90ef00a4784594f97ef54f2375',
  unwrapBkey: 'de6a2648b78284fcb9ffa81ba95803309cfba7af583c01a8a1a63e567234dd28',
  keyFetchToken: '808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f',
  keyFetchTokenId: '3d0a7c02a15a62a2882f76e39b6494b500c022a8816e048625a495718998ba60',
  keyFetchReqHMACkey: '87b8937f61d38d0e29cd2d5600b3f4da0aa48ac41de36a0efe84bb4a9872ceb7',
  keyRequestKey: '14f338a9e8c6324d9e102d4e6ee83b209796d5c74bb734a410e729e014a4a546',
  kA: '202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f',
  wrapkB: '7effe354abecbcb234a8dfc2d7644b4ad339b525589738f2d27341bb8622ecd8',
  response:
    'ee5c58845c7c9412b11bbd20920c2fddd83c33c9cd2c2de2d66b222613364636fc7e59d854d599f10e212801de3a47c34333f3b838ee3471e0f285649c332bbb' +
    '4c17f42a0b319bbba327d2b326ad23e937219b4de32e3ec7b3e3f740522ad6ef',
  kB: 'a095c51c1c6e384e8d5777d97e3c487a4fc2128a00ab395a73d57fedf41631f0',
  sessionToken: 'a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf',
  sessionTokenId: 'c0a29dcf46174973da1378696e4c82ae10f723cf4f4d9f75e39f4ae3851595ab',
  sessionReqHMACkey: '9d8f22998ee7f5798b887042466b72d53e56ab0c094388bf65831f702d2febc0',
}

describe('onepw key stretching (Mozilla test vectors)', () => {
  it('derives quickStretchedPW, authPW and unwrapBkey', async () => {
    const stretched = await quickStretchPassword(V.email, V.password)
    expect(toHex(stretched)).toBe(V.quickStretchedPW)
    expect(toHex(await authPWFromStretched(stretched))).toBe(V.authPW)
    expect(toHex(await unwrapBKeyFromStretched(stretched))).toBe(V.unwrapBkey)
  })

  it('derives keyFetchToken and sessionToken Hawk credentials', async () => {
    const kft = await deriveTokenKeys(fromHex(V.keyFetchToken), 'keyFetchToken')
    expect(kft.id).toBe(V.keyFetchTokenId)
    expect(toHex(kft.key)).toBe(V.keyFetchReqHMACkey)
    expect(toHex(kft.extra)).toBe(V.keyRequestKey)

    const st = await deriveTokenKeys(fromHex(V.sessionToken), 'sessionToken')
    expect(st.id).toBe(V.sessionTokenId)
    expect(toHex(st.key)).toBe(V.sessionReqHMACkey)
  })

  it('unbundles /account/keys and unwraps kB', async () => {
    const keys = await unbundleKeys(fromHex(V.keyRequestKey), fromHex(V.response))
    expect(toHex(keys.slice(0, 32))).toBe(V.kA)
    expect(toHex(keys.slice(32))).toBe(V.wrapkB)
    expect(toHex(xor(keys.slice(32), fromHex(V.unwrapBkey)))).toBe(V.kB)
  })

  it('rejects a tampered key bundle', async () => {
    const bad = fromHex(V.response)
    bad[3] ^= 1
    await expect(unbundleKeys(fromHex(V.keyRequestKey), bad)).rejects.toThrow(/HMAC/)
  })
})

describe('HKDF matches node:crypto', () => {
  it('with empty salt', async () => {
    const secret = fromHex(V.kB)
    const ours = await hkdf(secret, 'identity.mozilla.com/picl/v1/oldsync', 64)
    const theirs = new Uint8Array(hkdfSync('sha256', secret, new Uint8Array(0), utf8('identity.mozilla.com/picl/v1/oldsync'), 64))
    expect(toHex(ours)).toBe(toHex(theirs))
  })
})

describe('Sync record crypto', () => {
  it('round-trips and matches an independent AES-256-CBC + HMAC implementation', async () => {
    const bundle = await syncKeyBundleFromKB(fromHex(V.kB))
    const iv = fromHex('000102030405060708090a0b0c0d0e0f')
    const clear = JSON.stringify({ id: 'abc', extId: 'qwacky@store-v1.0.1', data: '{"a":1}' })

    const payload = await encryptPayload(clear, bundle, iv)

    const cipher = createCipheriv('aes-256-cbc', bundle.encKey, iv)
    const expectedCipher = Buffer.concat([cipher.update(clear, 'utf8'), cipher.final()]).toString('base64')
    expect(payload.ciphertext).toBe(expectedCipher)
    expect(payload.IV).toBe(toBase64(iv))
    expect(payload.hmac).toBe(createHmac('sha256', bundle.hmacKey).update(expectedCipher).digest('hex'))

    expect(await decryptPayload(payload, bundle)).toBe(clear)
  })

  it('refuses a record with a bad HMAC', async () => {
    const bundle = await syncKeyBundleFromKB(fromHex(V.kB))
    const payload = await encryptPayload('{"x":1}', bundle)
    const tampered = { ...payload, ciphertext: toBase64(fromBase64(payload.ciphertext).map((b, i) => (i === 0 ? b ^ 1 : b))) }
    await expect(decryptPayload(tampered, bundle)).rejects.toThrow(/HMAC/)
  })
})
