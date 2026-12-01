// Minimal HTTP abstraction so the Sync client can run on the native Android HTTP plugin
// (no CORS, exact request bytes) and on a fake server in unit tests.

export interface HttpRequest {
  url: string
  method: string
  headers?: Record<string, string>
  body?: string
}

export interface HttpResponse {
  status: number
  // Lower-cased header names. Repeated headers (Set-Cookie) are joined with "\n".
  headers: Record<string, string>
  body: string
}

export type HttpClient = (request: HttpRequest) => Promise<HttpResponse>

export const header = (response: HttpResponse, name: string): string | undefined =>
  response.headers[name.toLowerCase()]

export const parseJson = <T = any>(response: HttpResponse): T | null => {
  if (!response.body) return null
  try {
    return JSON.parse(response.body) as T
  } catch {
    return null
  }
}

export class HttpStatusError extends Error {
  constructor(message: string, readonly status: number, readonly body: string, readonly errno?: number) {
    super(message)
    this.name = 'HttpStatusError'
  }
}
