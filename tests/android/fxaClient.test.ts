import { describe, expect, it } from 'vitest'
import { FxaClient } from '../../src/android/fxsync/fxaClient'
import { HttpRequest, HttpResponse } from '../../src/android/fxsync/http'
import { toHex } from '../../src/android/fxsync/bytes'
import { solveProofOfWork } from '../../src/android/fxsync/fastly'
import { sha256 } from '../../src/android/fxsync/crypto'
import { utf8 } from '../../src/android/fxsync/bytes'

// onepw test vectors (see crypto.test.ts)
const EMAIL = 'andré@example.org'
const PASSWORD = 'pässwörd'
const AUTH_PW = '247b675ffb4c46310bc87e26d712153abe5e1c90ef00a4784594f97ef54f2375'
const KEY_FETCH_TOKEN = '808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f'
const KEY_FETCH_TOKEN_ID = '3d0a7c02a15a62a2882f76e39b6494b500c022a8816e048625a495718998ba60'
const BUNDLE =
  'ee5c58845c7c9412b11bbd20920c2fddd83c33c9cd2c2de2d66b222613364636fc7e59d854d599f10e212801de3a47c34333f3b838ee3471e0f285649c332bbb' +
  '4c17f42a0b319bbba327d2b326ad23e937219b4de32e3ec7b3e3f740522ad6ef'
const KB = 'a095c51c1c6e384e8d5777d97e3c487a4fc2128a00ab395a73d57fedf41631f0'

const json = (status: number, body: unknown): HttpResponse => ({ status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

describe('FxaClient against a fake auth server', () => {
  it('logs in with the stretched password and unwraps kB', async () => {
    const seen: HttpRequest[] = []
    const client = new FxaClient(async request => {
      seen.push(request)
      if (request.url.endsWith('/account/login?keys=true')) {
        const body = JSON.parse(request.body || '{}')
        if (body.authPW !== AUTH_PW || body.email !== EMAIL) return json(400, { errno: 103 })
        return json(200, { uid: 'u1', sessionToken: 'aa'.repeat(32), keyFetchToken: KEY_FETCH_TOKEN, verified: false, verificationMethod: 'email-otp' })
      }
      if (request.url.endsWith('/account/keys')) {
        expect(request.headers?.Authorization).toContain(`id="${KEY_FETCH_TOKEN_ID}"`)
        return json(200, { bundle: BUNDLE })
      }
      return json(404, {})
    }, { authUrl: 'https://auth.example/v1' })

    const login = await client.login(EMAIL, PASSWORD)
    expect(login.verification).toBe('email-code')
    expect(JSON.parse(seen[0].body || '{}').verificationMethod).toBe('email-otp')
    const kB = await client.fetchKB(login.keyFetchToken, login.stretchedPW)
    expect(toHex(kB)).toBe(KB)
  })

  it('retries with the signup email as salt when the primary email differs (errno 120)', async () => {
    const PRIMARY = 'new-primary@example.org'
    const bodies: any[] = []
    const client = new FxaClient(async request => {
      const body = JSON.parse(request.body || '{}')
      bodies.push(body)
      // Same checks as fxa-auth-server: checkEmailAddress, then the password.
      if ((body.originalLoginEmail || body.email) !== PRIMARY) return json(400, { errno: 142, message: 'Sign in with this email type is not currently supported' })
      if (body.authPW !== AUTH_PW) return json(400, body.originalLoginEmail ? { errno: 103 } : { errno: 120, email: EMAIL })
      return json(200, { uid: 'u', sessionToken: 'aa', keyFetchToken: 'bb', verified: true })
    }, { authUrl: 'https://auth.example/v1' })
    const login = await client.login(PRIMARY, PASSWORD)
    expect(bodies.map(b => [b.email, b.originalLoginEmail])).toEqual([[PRIMARY, undefined], [PRIMARY, PRIMARY]])
    expect(login.email).toBe(PRIMARY)
    expect(login.verification).toBe('none')

    bodies.length = 0
    await expect(client.login(PRIMARY, 'wrong')).rejects.toThrow('Incorrect password.')
    expect(bodies).toHaveLength(2)
  })

  it('explains a secondary email (errno 142)', async () => {
    const client = new FxaClient(async () => json(400, { errno: 142 }), { authUrl: 'https://a/v1' })
    await expect(client.login('x@y.z', 'pw')).rejects.toThrow(/primary email/)
  })

  it('maps verification methods', async () => {
    for (const [method, expected] of [['totp-2fa', 'totp'], ['email', 'email-link'], ['email-2fa', 'email-code']] as const) {
      const client = new FxaClient(async () => json(200, { uid: 'u', sessionToken: 'aa', keyFetchToken: 'bb', verified: false, verificationMethod: method }), { authUrl: 'https://a/v1' })
      expect((await client.login('x@y.z', 'pw')).verification).toBe(expected)
    }
  })

  it('reports a wrong password clearly', async () => {
    const client = new FxaClient(async () => json(400, { errno: 103, message: 'Incorrect password' }), { authUrl: 'https://a/v1' })
    await expect(client.login('x@y.z', 'pw')).rejects.toThrow('Incorrect password.')
  })
})

describe('Fastly proof of work', () => {
  it('finds the suffix', async () => {
    const target = toHex(await sha256(utf8('base-' + 'xY')))
    expect(await solveProofOfWork('base-', target)).toBe('xY')
  })
})
