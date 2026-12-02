// Mozilla account (FxA) client: password login (onepw), sign-in confirmation, key fetch,
// device registration, OAuth token for Sync and the Sync tokenserver.
import { HttpClient, HttpResponse, HttpStatusError, parseJson } from './http'
import { fromHex, toHex, xor, toBase64Url } from './bytes'
import {
  authPWFromStretched,
  deriveTokenKeys,
  quickStretchPassword,
  sha256,
  unbundleKeys,
  unwrapBKeyFromStretched,
} from './crypto'
import { hawkHeader, setHawkClockOffset } from './hawk'
import { solveFastlyChallenge } from './fastly'

export const FXA_AUTH_URL = 'https://api.accounts.firefox.com/v1'
export const TOKEN_SERVER_URL = 'https://token.services.mozilla.com/1.0/sync/1.5'
// Same public OAuth client ffsclient uses for the password flow. Kept in one place so it can be
// swapped for a Qwacky-registered client_id.
export const OAUTH_CLIENT_ID = 'e7ce535d93522896'
export const OLDSYNC_SCOPE = 'https://identity.mozilla.com/apps/oldsync'

export const FXA_ERRNO = {
  INCORRECT_EMAIL_CASE: 120,
  SECONDARY_EMAIL: 142,
  INCORRECT_PASSWORD: 103,
  UNKNOWN_ACCOUNT: 102,
  INVALID_TOKEN: 110,
  INVALID_TIMESTAMP: 111,
  THROTTLED: 114,
  INVALID_PARAMETER: 107,
  INVALID_VERIFICATION_CODE: 183,
} as const

export type Verification = 'none' | 'totp' | 'email-code' | 'email-link'

export interface LoginResult {
  email: string
  uid: string
  sessionToken: string
  keyFetchToken: string
  // Kept in memory only until kB has been fetched.
  stretchedPW: Uint8Array
  verification: Verification
}

export interface OAuthToken {
  accessToken: string
  expiresAt: number
}

export interface SyncNodeToken {
  id: string
  key: string
  apiEndpoint: string
  uid: string
  expiresAt: number
}

export class FxaError extends HttpStatusError {
  constructor(message: string, status: number, body: string, errno?: number) {
    super(message, status, body, errno)
    this.name = 'FxaError'
  }
}

const describeFxaError = (status: number, json: any): string => {
  const errno = json?.errno
  if (errno === FXA_ERRNO.INCORRECT_PASSWORD) return 'Incorrect password.'
  if (errno === FXA_ERRNO.UNKNOWN_ACCOUNT) return 'No Mozilla account with that email.'
  if (errno === FXA_ERRNO.SECONDARY_EMAIL) return "That is not your Mozilla account's primary email. Sign in with the primary one."
  if (errno === FXA_ERRNO.THROTTLED) {
    const after = typeof json?.retryAfterLocalized === 'string' ? ` Try again ${json.retryAfterLocalized}.` : ''
    return `Too many attempts.${after}`
  }
  if (errno === FXA_ERRNO.INVALID_VERIFICATION_CODE) return 'That code is not valid.'
  if (typeof json?.message === 'string') return json.message
  return `Mozilla account server returned ${status}.`
}

export interface FxaClientOptions {
  authUrl?: string
  tokenServerUrl?: string
  userAgent?: string
}

export class FxaClient {
  private readonly authUrl: string
  private readonly tokenServerUrl: string
  private readonly userAgent: string
  private fastlyCookie: string | null = null

  constructor(private readonly http: HttpClient, options: FxaClientOptions = {}) {
    this.authUrl = options.authUrl || FXA_AUTH_URL
    this.tokenServerUrl = options.tokenServerUrl || TOKEN_SERVER_URL
    this.userAgent = options.userAgent || 'Mozilla/5.0 (Linux; Android) Qwacky-Android'
  }

  private baseHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': this.userAgent,
    }
    if (this.fastlyCookie) headers.Cookie = this.fastlyCookie
    return headers
  }

  private async send(method: string, path: string, body: unknown, token?: { hex: string; type: string }, allowFastly = true): Promise<{ response: HttpResponse; json: any; extraKey?: Uint8Array }> {
    const url = this.authUrl + path
    const bodyText = body === undefined ? undefined : JSON.stringify(body)
    const headers = this.baseHeaders()
    let extraKey: Uint8Array | undefined
    if (token) {
      const keys = await deriveTokenKeys(fromHex(token.hex), token.type)
      extraKey = keys.extra
      headers.Authorization = await hawkHeader({ method, url, credentials: { id: keys.id, key: keys.key }, body: bodyText, contentType: 'application/json' })
    }
    const response = await this.http({ url, method, headers, body: bodyText })
    const json = parseJson(response)

    if (response.status === 406 && !response.body && allowFastly) {
      this.fastlyCookie = await solveFastlyChallenge(this.http)
      return this.send(method, path, body, token, false)
    }
    if (response.status === 401 && json?.errno === FXA_ERRNO.INVALID_TIMESTAMP && typeof json.serverTime === 'number' && allowFastly) {
      setHawkClockOffset(json.serverTime - Math.floor(Date.now() / 1000))
      return this.send(method, path, body, token, false)
    }
    return { response, json, extraKey }
  }

  private ensureOk(result: { response: HttpResponse; json: any }): any {
    const { response, json } = result
    if (response.status >= 200 && response.status < 300) return json ?? {}
    throw new FxaError(describeFxaError(response.status, json), response.status, response.body, json?.errno)
  }

  async login(email: string, password: string): Promise<LoginResult> {
    let stretchEmail = email
    let askForCode = true
    for (let attempt = 0; attempt < 3; attempt++) {
      const stretchedPW = await quickStretchPassword(stretchEmail, password)
      const authPW = toHex(await authPWFromStretched(stretchedPW))
      const result = await this.send('POST', '/account/login?keys=true', {
        email,
        authPW,
        // Retry after errno 120: the password is salted with the signup email, while the account is
        // identified by the current primary email. Without this field the server answers errno 142.
        ...(stretchEmail !== email ? { originalLoginEmail: email } : {}),
        reason: 'signin',
        // Ask for a 6-digit code rather than a link: easier to confirm on a phone.
        ...(askForCode ? { verificationMethod: 'email-otp' } : {}),
      })
      if (result.response.status === 400 && result.json?.errno === FXA_ERRNO.INCORRECT_EMAIL_CASE && typeof result.json.email === 'string' && stretchEmail !== result.json.email) {
        stretchEmail = result.json.email
        continue
      }
      if (result.response.status === 400 && result.json?.errno === FXA_ERRNO.INVALID_PARAMETER && askForCode) {
        askForCode = false
        continue
      }
      const json = this.ensureOk(result)
      if (typeof json.sessionToken !== 'string' || typeof json.keyFetchToken !== 'string') {
        throw new Error('Mozilla account login did not return the expected tokens.')
      }
      let verification: Verification = 'none'
      if (json.verified === false) {
        const method = String(json.verificationMethod || 'email')
        if (method === 'totp-2fa') verification = 'totp'
        else if (method === 'email-otp' || method === 'email-2fa') verification = 'email-code'
        else if (method === 'email') verification = 'email-link'
        else if (method === 'email-captcha') throw new Error('Mozilla asked for an email captcha. Open the email from Mozilla first, then try again.')
        else verification = 'email-code'
      }
      return { email, uid: String(json.uid || ''), sessionToken: json.sessionToken, keyFetchToken: json.keyFetchToken, stretchedPW, verification }
    }
    throw new Error('Mozilla account login failed.')
  }

  async verifyTotp(sessionToken: string, code: string): Promise<void> {
    const json = this.ensureOk(await this.send('POST', '/session/verify/totp', { code: code.trim(), service: 'sync' }, { hex: sessionToken, type: 'sessionToken' }))
    if (json.success === false) throw new Error('That code is not valid.')
  }

  async verifyEmailCode(sessionToken: string, code: string): Promise<void> {
    this.ensureOk(await this.send('POST', '/session/verify_code', { code: code.trim() }, { hex: sessionToken, type: 'sessionToken' }))
  }

  async resendEmailCode(sessionToken: string): Promise<void> {
    this.ensureOk(await this.send('POST', '/session/resend_code', {}, { hex: sessionToken, type: 'sessionToken' }))
  }

  async sessionStatus(sessionToken: string): Promise<{ verified: boolean }> {
    const json = this.ensureOk(await this.send('GET', '/session/status', undefined, { hex: sessionToken, type: 'sessionToken' }))
    return { verified: json.state === 'verified' || json.verified === true }
  }

  async fetchKB(keyFetchToken: string, stretchedPW: Uint8Array): Promise<Uint8Array> {
    const result = await this.send('GET', '/account/keys', undefined, { hex: keyFetchToken, type: 'keyFetchToken' })
    const json = this.ensureOk(result)
    if (typeof json.bundle !== 'string' || !result.extraKey) throw new Error('Mozilla account did not return keys.')
    const keys = await unbundleKeys(result.extraKey, fromHex(json.bundle))
    const wrapKB = keys.slice(32, 64)
    return xor(wrapKB, await unwrapBKeyFromStretched(stretchedPW))
  }

  async registerDevice(sessionToken: string, name: string): Promise<string> {
    const json = this.ensureOk(await this.send('POST', '/account/device', { name, type: 'mobile' }, { hex: sessionToken, type: 'sessionToken' }))
    return String(json.id || '')
  }

  async destroySession(sessionToken: string): Promise<void> {
    this.ensureOk(await this.send('POST', '/session/destroy', {}, { hex: sessionToken, type: 'sessionToken' }))
  }

  async oauthToken(sessionToken: string): Promise<OAuthToken> {
    const json = this.ensureOk(await this.send('POST', '/oauth/token', {
      grant_type: 'fxa-credentials',
      client_id: OAUTH_CLIENT_ID,
      scope: OLDSYNC_SCOPE,
      access_type: 'online',
    }, { hex: sessionToken, type: 'sessionToken' }))
    if (typeof json.access_token !== 'string') throw new Error('Mozilla account did not return an access token.')
    const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : 3600
    return { accessToken: json.access_token, expiresAt: Date.now() + expiresIn * 1000 }
  }

  async keyRotationTimestamp(sessionToken: string): Promise<number> {
    const json = this.ensureOk(await this.send('POST', '/account/scoped-key-data', { client_id: OAUTH_CLIENT_ID, scope: OLDSYNC_SCOPE }, { hex: sessionToken, type: 'sessionToken' }))
    const data = json[OLDSYNC_SCOPE]
    if (!data || typeof data.keyRotationTimestamp !== 'number') throw new Error('Mozilla account did not return Sync key data.')
    return data.keyRotationTimestamp
  }

  async syncNodeToken(accessToken: string, keyId: string): Promise<SyncNodeToken> {
    const response = await this.http({
      url: this.tokenServerUrl,
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, 'X-KeyID': keyId, Accept: 'application/json', 'User-Agent': this.userAgent },
    })
    const json = parseJson(response)
    if (response.status !== 200 || !json) {
      const reason = json?.status || json?.errors?.[0]?.description || `status ${response.status}`
      throw new HttpStatusError(`Firefox Sync token server refused access (${reason}).`, response.status, response.body)
    }
    if (json.hashalg && json.hashalg !== 'sha256') throw new Error(`Unsupported Sync hash algorithm ${json.hashalg}`)
    const duration = typeof json.duration === 'number' ? json.duration : 300
    return { id: json.id, key: json.key, apiEndpoint: String(json.api_endpoint).replace(/\/$/, ''), uid: String(json.uid ?? ''), expiresAt: Date.now() + duration * 1000 }
  }
}

// X-KeyID for the tokenserver: "<keyRotationTimestamp>-<base64url(sha256(kB)[0:16])>"
export const syncKeyId = async (kB: Uint8Array, keyRotationTimestamp: number): Promise<string> =>
  `${keyRotationTimestamp}-${toBase64Url((await sha256(kB)).slice(0, 16))}`

