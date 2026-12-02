import { describe, expect, it } from 'vitest'
import { createHash, createHmac } from 'node:crypto'
import { utf8 } from '../../src/android/fxsync/bytes'
import { hawkHeader, hawkPayloadHash } from '../../src/android/fxsync/hawk'

const credentials = { id: 'dh37fgj492je', key: utf8('werxhqb98rpaxn39848xrunpaw3489ruxnpa98w4rxn') }

describe('Hawk', () => {
  // Vectors from the Hawk protocol README (github.com/mozilla/hawk).
  it('computes the README payload hash', async () => {
    expect(await hawkPayloadHash('text/plain', 'Thank you for flying Hawk')).toBe('Yi9LfIIFRtBEPt74PVmbTF/xVAwPn7ub15ePICfgnuY=')
  })

  it('computes the README request MAC', async () => {
    const header = await hawkHeader({
      method: 'GET',
      url: 'http://example.com:8000/resource/1?b=1&a=2',
      credentials,
      ts: 1353832234,
      nonce: 'j4h3g2',
      ext: 'some-app-ext-data',
    })
    expect(header).toContain('mac="6R4rV5iE+NPoym+WwjeHzjAGXUtLNIxmo1vpMofpLAE="')
  })

  it('signs a JSON body like an independent implementation', async () => {
    const body = JSON.stringify({ id: 'x', payload: '{"ciphertext":"a/b+c=="}' })
    const header = await hawkHeader({
      method: 'PUT',
      url: 'https://sync-1-us-west1-g.sync.services.mozilla.com/1.5/123/storage/extension-storage/x',
      credentials,
      body,
      contentType: 'application/json; charset=utf-8',
      ts: 1700000000,
      nonce: 'abc123',
    })
    const hash = createHash('sha256').update(`hawk.1.payload\napplication/json\n${body}\n`).digest('base64')
    const normalized = ['hawk.1.header', '1700000000', 'abc123', 'PUT', '/1.5/123/storage/extension-storage/x', 'sync-1-us-west1-g.sync.services.mozilla.com', '443', hash, ''].join('\n') + '\n'
    const mac = createHmac('sha256', Buffer.from(credentials.key)).update(normalized).digest('base64')
    expect(header).toBe(`Hawk id="dh37fgj492je", ts="1700000000", nonce="abc123", hash="${hash}", mac="${mac}"`)
  })
})
