// Fastly's non-interactive anti-bot challenge in front of api.accounts.firefox.com.
// The login endpoint answers 406 with an empty body until a "_fs_ch_cp_*" cookie is presented.
// Port of the solver in ffsclient (github.com/Mikescher/firefox-sync-client, Apache-2.0).
import { HttpClient, HttpResponse, parseJson } from './http'
import { utf8, toHex } from './bytes'
import { sha256 } from './crypto'

export const FASTLY_CHALLENGE_PAGE = 'https://accounts.firefox.com/'
const UA = 'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36'
const ACCEPT_LANGUAGE = 'en-US,en;q=0.9'
const POW_CHARSET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const POW_MAX_SUFFIX = 3

export const solveProofOfWork = async (base: string, targetHex: string): Promise<string | null> => {
  const target = targetHex.toLowerCase()
  for (let length = 1; length <= POW_MAX_SUFFIX; length++) {
    const idx = new Array(length).fill(0)
    for (;;) {
      const suffix = idx.map(i => POW_CHARSET[i]).join('')
      if (toHex(await sha256(utf8(base + suffix))) === target) return suffix
      let p = length - 1
      for (; p >= 0; p--) {
        idx[p]++
        if (idx[p] < POW_CHARSET.length) break
        idx[p] = 0
      }
      if (p < 0) break
    }
  }
  return null
}

// Tiny cookie jar: name → value, fed from Set-Cookie headers.
class CookieJar {
  private cookies = new Map<string, string>()

  absorb(response: HttpResponse): void {
    const raw = response.headers['set-cookie']
    if (!raw) return
    raw.split('\n').forEach(line => {
      const pair = line.split(';')[0]
      const eq = pair.indexOf('=')
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
    })
  }

  header(): string {
    return Array.from(this.cookies, ([k, v]) => `${k}=${v}`).join('; ')
  }

  challengeCookie(): string | null {
    for (const [k, v] of this.cookies) if (k.startsWith('_fs_ch_cp_')) return `${k}=${v}`
    const first = this.cookies.entries().next()
    return first.done ? null : `${first.value[0]}=${first.value[1]}`
  }
}

interface PostBackResponse {
  ch?: Array<{ ty: string; data?: { base: string; hash: string; hmac: string; expires: string } }>
  tok?: string
  status?: string
}

export const solveFastlyChallenge = async (http: HttpClient, pageUrl: string = FASTLY_CHALLENGE_PAGE): Promise<string> => {
  const jar = new CookieJar()
  const origin = new URL(pageUrl).origin
  const baseHeaders = () => ({ 'User-Agent': UA, 'Accept-Language': ACCEPT_LANGUAGE, Referer: pageUrl, ...(jar.header() ? { Cookie: jar.header() } : {}) })

  const page = await http({ url: pageUrl, method: 'GET', headers: { ...baseHeaders(), Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' } })
  jar.absorb(page)
  const scriptId = page.body.match(/_fs-ch-([^/'"?\s]+)/)?.[1]
  if (!scriptId) throw new Error('Firefox login protection: challenge script not found')

  const script = await http({ url: `${origin}/_fs-ch-${scriptId}/script.js?reload=true`, method: 'GET', headers: { ...baseHeaders(), Accept: '*/*' } })
  jar.absorb(script)
  if (script.body.includes('"ty":"captcha"')) throw new Error('Firefox login protection asked for a captcha. Try again later.')
  let token = script.body.match(/init\(\[[^\]]*\],\s*"([^"]+)"/)?.[1]
  if (!token) throw new Error('Firefox login protection: challenge token not found')

  try {
    const pat = await http({ url: `${origin}/_fs-ch-${scriptId}/pat?token=${encodeURIComponent(token)}`, method: 'POST', headers: { ...baseHeaders(), Accept: 'text/plain', 'Content-Type': 'application/json' } })
    jar.absorb(pat)
  } catch {
    // optional step
  }

  const postBack = async (data: unknown): Promise<PostBackResponse> => {
    const res = await http({
      url: `${origin}/_fs-ch-${scriptId}/fst-post-back`,
      method: 'POST',
      headers: { ...baseHeaders(), Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, data }),
    })
    jar.absorb(res)
    if (res.status !== 200) throw new Error(`Firefox login protection: post-back returned ${res.status}`)
    return parseJson<PostBackResponse>(res) || {}
  }

  const init = await postBack([{ ty: 'pat', auth: '' }])
  token = init.tok || token
  const solutions: unknown[] = []
  for (const challenge of init.ch || []) {
    if (challenge.ty === 'pow' && challenge.data) {
      const answer = await solveProofOfWork(challenge.data.base, challenge.data.hash)
      if (answer === null) throw new Error('Firefox login protection: proof-of-work not solved')
      solutions.push({ ty: 'pow', base: challenge.data.base, answer, hmac: challenge.data.hmac, expires: challenge.data.expires })
    } else if (challenge.ty === 'clientmetrics') {
      solutions.push({
        ty: 'clientmetrics',
        webdriver: false,
        bot_detection_result: { bot_detected: false, bot_kind: null },
        browser_metrics: { client_data: '{}', error_trace: '""' },
      })
    }
  }

  const final = await postBack(solutions)
  if (final.status !== 'success') throw new Error(`Firefox login protection not passed (${final.status || 'no status'})`)
  const cookie = jar.challengeCookie()
  if (!cookie) throw new Error('Firefox login protection: no cookie after solving')
  return cookie
}
