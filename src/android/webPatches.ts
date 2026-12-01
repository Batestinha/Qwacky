// Patches for browser features the extension popup relies on but an Android WebView lacks.
import { Browser } from '@capacitor/browser'
import { Clipboard } from '@capacitor/clipboard'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import { Share } from '@capacitor/share'
import { nativeHttp } from './native'

const NATIVE_HTTP_HOSTS = new Set(['quack.duckduckgo.com'])

// DuckDuckGo's API has no CORS for our origin: route those calls through native HTTP.
const patchFetch = () => {
  const originalFetch = window.fetch.bind(window)
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    let host = ''
    try {
      host = new URL(url, location.href).hostname
    } catch {
      return originalFetch(input, init)
    }
    if (!NATIVE_HTTP_HOSTS.has(host)) return originalFetch(input, init)

    const headers: Record<string, string> = {}
    new Headers(init?.headers || (input instanceof Request ? input.headers : undefined)).forEach((value, key) => {
      headers[key] = value
    })
    const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase()
    let body: string | undefined
    if (init?.body !== undefined && init.body !== null) {
      body = typeof init.body === 'string' ? init.body : await new Response(init.body).text()
    }
    const result = await nativeHttp({ url, method, headers, body })
    const responseHeaders = new Headers()
    for (const [key, value] of Object.entries(result.headers)) {
      if (key !== 'set-cookie') responseHeaders.set(key, value.split('\n').join(', '))
    }
    const nullBody = result.status === 204 || result.status === 205 || result.status === 304
    return new Response(nullBody ? null : result.body, { status: result.status, headers: responseHeaders })
  }
}

// Links (signup, GitHub, DuckDuckGo settings) open in a Custom Tab instead of replacing the app.
const patchWindowOpen = () => {
  window.open = ((url?: string | URL) => {
    const href = url ? String(url) : ''
    if (/^https?:\/\//i.test(href)) void Browser.open({ url: href })
    return null
  }) as typeof window.open
  window.close = () => {}
}

const patchClipboard = () => {
  const writeText = (text: string) => Clipboard.write({ string: text })
  if (navigator.clipboard) {
    try {
      Object.defineProperty(navigator.clipboard, 'writeText', { value: writeText, configurable: true })
      return
    } catch {
      // fall through
    }
  }
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
}

// Backup export uses <a download href="blob:..."> and revokes the URL right away.
// Keep the blob, write it to the cache directory and open the share sheet.
const patchDownloads = () => {
  const blobs = new Map<string, Blob>()
  const create = URL.createObjectURL.bind(URL)
  const revoke = URL.revokeObjectURL.bind(URL)
  URL.createObjectURL = (obj: Blob | MediaSource) => {
    const url = create(obj)
    if (obj instanceof Blob) blobs.set(url, obj)
    return url
  }
  URL.revokeObjectURL = (url: string) => {
    setTimeout(() => {
      blobs.delete(url)
      revoke(url)
    }, 60_000)
  }

  const originalClick = HTMLAnchorElement.prototype.click
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    const href = this.getAttribute('href') || ''
    const name = this.getAttribute('download')
    const blob = blobs.get(href)
    if (!name || !blob) return originalClick.call(this)
    void (async () => {
      try {
        const fileName = name.replace(/[^\w.\-]+/g, '_')
        const written = await Filesystem.writeFile({
          path: fileName,
          data: await blob.text(),
          directory: Directory.Cache,
          encoding: Encoding.UTF8,
        })
        await Share.share({ title: fileName, files: [written.uri], dialogTitle: 'Save Qwacky backup' })
      } catch (error) {
        console.error('Export failed', error)
      }
    })()
  }
}

export const installWebPatches = (): void => {
  patchFetch()
  patchWindowOpen()
  patchClipboard()
  patchDownloads()
}
