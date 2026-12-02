// Firefox Sync account + scheduling for the Android app's chrome.storage.sync.
import { HttpClient, HttpStatusError } from './http'
import { fromHex, toHex } from './bytes'
import { FXA_ERRNO, FxaClient, LoginResult, SyncNodeToken, Verification, syncKeyId } from './fxaClient'
import { CollectionKeys, SyncStorageClient } from './syncStorage'
import { syncKeyBundleFromKB } from './crypto'
import { EngineMeta, ExtStorageEngine, KeyMerger, MetaStore, SyncMirror } from './extStorageEngine'

export type SyncPhase = 'signed-out' | 'verify' | 'ready'

export interface BridgeStatus {
  phase: SyncPhase
  email?: string
  verification?: Exclude<Verification, 'none'>
  busy: boolean
  syncing: boolean
  lastSync: number | null
  error: string | null
  notice: string | null
}

export interface SecretBackend {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
}

export interface PlainBackend {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
}

interface StoredAccount {
  email: string
  uid: string
  sessionToken: string
  kB: string
  deviceId: string | null
}

interface SessionCache {
  node: SyncNodeToken
  storage: SyncStorageClient
  keys: CollectionKeys
}

export interface BridgeDeps {
  http: HttpClient
  secrets: SecretBackend
  plain: PlainBackend
  mirror: SyncMirror & { hasDirty(): boolean }
  extId: string
  merge: KeyMerger
  deviceName: () => Promise<string>
  userAgent?: string
  debounceMs?: number
}

const ACCOUNT_KEY = 'fxsync.account'
const META_KEY = 'fxsync.engine.extension-storage'
// Builds before 2026-12-02 synced with the wrong collection and kept their sync state here.
const OLD_META_KEY = 'fxsync.engine'
const LAST_SYNC_KEY = 'fxsync.lastSync'

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export class FirefoxSyncBridge {
  private readonly fxa: FxaClient
  private account: StoredAccount | null = null
  private pending: LoginResult | null = null
  private session: SessionCache | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private inFlight: Promise<void> | null = null
  private again = false
  private listeners = new Set<(status: BridgeStatus) => void>()
  private state: BridgeStatus = { phase: 'signed-out', busy: false, syncing: false, lastSync: null, error: null, notice: null }

  constructor(private readonly deps: BridgeDeps) {
    this.fxa = new FxaClient(deps.http, { userAgent: deps.userAgent })
  }

  // ---- status ----

  get status(): BridgeStatus {
    return this.state
  }

  subscribe(listener: (status: BridgeStatus) => void): () => void {
    this.listeners.add(listener)
    listener(this.state)
    return () => this.listeners.delete(listener)
  }

  private update(patch: Partial<BridgeStatus>): void {
    this.state = { ...this.state, ...patch }
    this.listeners.forEach(listener => listener(this.state))
  }

  async init(): Promise<void> {
    const raw = await this.deps.secrets.get(ACCOUNT_KEY)
    if (raw) {
      try {
        this.account = JSON.parse(raw)
      } catch {
        this.account = null
      }
    }
    if (this.account && (await this.deps.plain.get(OLD_META_KEY))) {
      // Treat everything here as a local change so it is merged with the real collection, not replaced by it.
      await this.deps.mirror.markAllDirty()
      await this.deps.plain.remove(OLD_META_KEY)
    }
    const last = Number(await this.deps.plain.get(LAST_SYNC_KEY)) || null
    this.update({ phase: this.account ? 'ready' : 'signed-out', email: this.account?.email, lastSync: last })
  }

  // ---- sign-in ----

  async signIn(email: string, password: string): Promise<void> {
    this.update({ busy: true, error: null, notice: null })
    try {
      const result = await this.fxa.login(email.trim(), password)
      if (result.verification === 'none') {
        this.pending = result
        await this.finishSignIn()
        return
      }
      this.pending = result
      this.update({ phase: 'verify', verification: result.verification, email: result.email })
    } catch (error) {
      this.update({ error: message(error) })
    } finally {
      this.update({ busy: false })
    }
  }

  async submitCode(code: string): Promise<void> {
    const pending = this.pending
    if (!pending) return
    this.update({ busy: true, error: null })
    try {
      if (pending.verification === 'totp') await this.fxa.verifyTotp(pending.sessionToken, code)
      else await this.fxa.verifyEmailCode(pending.sessionToken, code)
      await this.finishSignIn()
    } catch (error) {
      this.update({ error: message(error) })
    } finally {
      this.update({ busy: false })
    }
  }

  async confirmEmailLink(): Promise<void> {
    const pending = this.pending
    if (!pending) return
    this.update({ busy: true, error: null })
    try {
      const { verified } = await this.fxa.sessionStatus(pending.sessionToken)
      if (!verified) {
        this.update({ error: 'Not confirmed yet. Open the email from Mozilla and confirm this sign-in.' })
        return
      }
      await this.finishSignIn()
    } catch (error) {
      this.update({ error: message(error) })
    } finally {
      this.update({ busy: false })
    }
  }

  async resendCode(): Promise<void> {
    if (!this.pending) return
    try {
      await this.fxa.resendEmailCode(this.pending.sessionToken)
      this.update({ notice: 'A new code is on its way.', error: null })
    } catch (error) {
      this.update({ error: message(error) })
    }
  }

  cancelSignIn(): void {
    const pending = this.pending
    this.pending = null
    if (pending) void this.fxa.destroySession(pending.sessionToken).catch(() => {})
    this.update({ phase: 'signed-out', verification: undefined, email: undefined, error: null, notice: null })
  }

  private async finishSignIn(): Promise<void> {
    const pending = this.pending
    if (!pending) return
    const kB = await this.fxa.fetchKB(pending.keyFetchToken, pending.stretchedPW)
    pending.stretchedPW.fill(0)
    let deviceId: string | null = null
    try {
      deviceId = await this.fxa.registerDevice(pending.sessionToken, await this.deps.deviceName())
    } catch (error) {
      console.warn('Device registration failed (non-fatal):', message(error))
    }
    this.account = { email: pending.email, uid: pending.uid, sessionToken: pending.sessionToken, kB: toHex(kB), deviceId }
    kB.fill(0)
    this.pending = null
    await this.deps.secrets.set(ACCOUNT_KEY, JSON.stringify(this.account))
    await this.deps.plain.remove(META_KEY)
    // Everything already in this device's sync area counts as a local change, merged with the server copy.
    await (this.deps.mirror as SyncMirror).markAllDirty()
    this.session = null
    this.update({ phase: 'ready', email: this.account.email, verification: undefined, error: null, notice: null })
    await this.syncNow()
  }

  async signOut(reason: string | null = null): Promise<void> {
    const account = this.account
    this.cancelTimer()
    this.account = null
    this.session = null
    await this.deps.secrets.remove(ACCOUNT_KEY)
    await this.deps.plain.remove(META_KEY)
    await this.deps.plain.remove(LAST_SYNC_KEY)
    this.update({ phase: 'signed-out', email: undefined, lastSync: null, error: reason, notice: null, syncing: false })
    if (account && !reason) await this.fxa.destroySession(account.sessionToken).catch(() => {})
  }

  // ---- syncing ----

  private cancelTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  scheduleSync(delayMs: number = this.deps.debounceMs ?? 5000): void {
    if (!this.account) return
    this.cancelTimer()
    this.timer = setTimeout(() => {
      this.timer = null
      void this.syncNow()
    }, delayMs)
  }

  syncNow(): Promise<void> {
    if (!this.account) return Promise.resolve()
    if (this.inFlight) {
      this.again = true
      return this.inFlight
    }
    this.inFlight = (async () => {
      do {
        this.again = false
        await this.runOnce()
      } while (this.again && this.account)
    })().finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  private metaStore(): MetaStore {
    return {
      load: async (): Promise<EngineMeta> => {
        const raw = await this.deps.plain.get(META_KEY)
        if (!raw) return { lastRemote: null, recordId: null }
        try {
          return JSON.parse(raw)
        } catch {
          return { lastRemote: null, recordId: null }
        }
      },
      save: meta => this.deps.plain.set(META_KEY, JSON.stringify(meta)),
    }
  }

  private async ensureSession(): Promise<SessionCache> {
    const account = this.account
    if (!account) throw new Error('Not signed in')
    if (this.session && this.session.node.expiresAt - 60_000 > Date.now()) {
      // The storage token outlives a "Sign out" in Mozilla's settings, so ask before reusing it.
      // A removed device gets 401 errno 110 here, which signs the app out.
      await this.fxa.sessionStatus(account.sessionToken)
      return this.session
    }
    const kB = fromHex(account.kB)
    const { accessToken } = await this.fxa.oauthToken(account.sessionToken)
    const keyId = await syncKeyId(kB, await this.fxa.keyRotationTimestamp(account.sessionToken))
    const node = await this.fxa.syncNodeToken(accessToken, keyId)
    const storage = new SyncStorageClient(this.deps.http, node, this.deps.userAgent)
    let keys: CollectionKeys
    try {
      keys = await storage.getCryptoKeys(await syncKeyBundleFromKB(kB))
    } catch (error) {
      if (message(error).includes('HMAC')) {
        throw new Error('Your Firefox Sync keys changed (password reset?). Sign out and sign in again.')
      }
      throw error
    }
    this.session = { node, storage, keys }
    return this.session
  }

  private async runOnce(): Promise<void> {
    this.update({ syncing: true, error: null })
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const session = await this.ensureSession()
          const engine = new ExtStorageEngine(
            this.deps.extId,
            session.storage,
            async () => session.keys,
            this.deps.mirror,
            this.metaStore(),
            this.deps.merge
          )
          await engine.sync()
          const now = Date.now()
          await this.deps.plain.set(LAST_SYNC_KEY, String(now))
          this.update({ lastSync: now })
          return
        } catch (error) {
          if (error instanceof HttpStatusError && error.status === 401) {
            if (error.errno === FXA_ERRNO.INVALID_TOKEN) {
              await this.signOut('This device was disconnected from your Mozilla account. Sign in again to keep syncing.')
              return
            }
            if (attempt === 0) {
              this.session = null // storage node token expired: get a new one and retry
              continue
            }
          }
          throw error
        }
      }
    } catch (error) {
      console.error('Firefox Sync failed:', error)
      this.update({ error: message(error) })
    } finally {
      this.update({ syncing: false })
    }
  }
}
