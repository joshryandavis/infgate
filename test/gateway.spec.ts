import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { paths } from '../src/config.ts'
import { splitModelId } from '../src/gateway.ts'
import type { CatalogModel, Provider, ProviderFactory, UpstreamCall } from '../src/providers/types.ts'
import { UpstreamError } from '../src/providers/types.ts'
import { startServer, type RunningServer } from '../src/server.ts'

const SSE = [
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"hm"}}]}\n\n',
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n',
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\n',
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n',
  'data: [DONE]\n\n',
]

function bytes(parts: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part))
      controller.close()
    },
  })
}

/** First chunk, a pause, then the rest: a generated reply rather than one buffered body. */
function paced(parts: string[], gapMs: number): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode(parts[0]))
      await new Promise(resolve => setTimeout(resolve, gapMs))
      for (const part of parts.slice(1)) controller.enqueue(encoder.encode(part))
      controller.close()
    },
  })
}

const INITIAL: CatalogModel[] = [{ id: 'm', name: 'M', input: ['text'], supported: true, protocol: 'chat-completions', pricing: { input: 1, output: 2 } }]
let models: CatalogModel[] | undefined
let listCalls = 0
let chat: Provider['chat']

const fake: ProviderFactory = id => ({
  id,
  listModels: async () => {
    listCalls++
    if (!models) throw new Error('catalogue endpoint down')
    return models
  },
  chat: (body, ctx) => chat(body, ctx),
})

function upstream(stream: boolean, body: ReadableStream<Uint8Array>): UpstreamCall {
  return {
    status: 200,
    stream,
    body,
    upstream: { url: 'https://example.test/chat', body: {} },
    normalizeUsage: raw => ({ input: Number(raw.prompt_tokens), output: Number(raw.completion_tokens) }),
  }
}

let home: string
let server: RunningServer

function start(home: string): Promise<RunningServer> {
  return startServer({
    paths: paths({ INFGATE_HOME: home }),
    config: { host: '127.0.0.1', port: 0, catalog: { refreshIntervalMs: 3_600_000 }, providers: { fake: { type: 'fake' } } },
    types: { fake },
  })
}

beforeEach(async () => {
  models = INITIAL
  listCalls = 0
  home = mkdtempSync(join(tmpdir(), 'infgate-'))
  server = await start(home)
  // Let the startup refresh land.
  await post('/api/catalog/refresh', {})
})

afterEach(async () => {
  await server.close()
  rmSync(home, { recursive: true, force: true })
})

function post(path: string, body: unknown): Promise<Response> {
  return fetch(server.url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
}

async function records(): Promise<Array<Record<string, any>>> {
  const calls = (await (await fetch(server.url + '/api/calls')).json()) as { calls: Array<{ id: string }> }
  return Promise.all(calls.calls.map(async c => (await fetch(`${server.url}/api/calls/${c.id}`)).json()))
}

describe('splitModelId', () => {
  it('splits at the first slash only', () => {
    expect(splitModelId('openrouter/anthropic/claude-x')).toEqual(['openrouter', 'anthropic/claude-x'])
    expect(splitModelId('deepseek/deepseek-flash')).toEqual(['deepseek', 'deepseek-flash'])
    expect(splitModelId('noprefix')).toBeUndefined()
    expect(splitModelId('/x')).toBeUndefined()
  })
})

describe('gateway', () => {
  it('streams bytes unchanged and records one assembled call', async () => {
    chat = async () => upstream(true, bytes(SSE))
    const res = await post('/v1/chat/completions', { model: 'fake/m', stream: true, messages: [{ role: 'user', content: 'hi' }] })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe(SSE.join(''))
    const [record, ...rest] = await records()
    expect(rest).toHaveLength(0)
    expect(record?.response.choices[0].message).toEqual({ role: 'assistant', content: 'Hello', reasoning_content: 'hm' })
    expect(record?.usage).toEqual({ input: 10, output: 2 })
    expect(record?.costUsd).toBeCloseTo((10 * 1 + 2 * 2) / 1e6)
    expect(record?.upstream.url).toBe('https://example.test/chat')
    expect(res.headers.get('x-infgate-call-id')).toBe(record?.id)
    const line = readFileSync(join(home, 'data', 'calls', `${new Date().toISOString().slice(0, 10)}.jsonl`), 'utf8')
    expect(line.trim().split('\n')).toHaveLength(1)
  })

  it('records request headers but never secret values', async () => {
    chat = async () => upstream(false, bytes([JSON.stringify({ id: 'c4', usage: { prompt_tokens: 1, completion_tokens: 0 } })]))
    await fetch(server.url + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-client-app': 'test', 'x-session-id': ' sess-1 ', 'user-agent': 'probe/1', authorization: 'Bearer sekrit', 'x-api-key': 'alsosekrit' },
      body: JSON.stringify({ model: 'fake/m', messages: [] }),
    })
    const [record] = await records()
    expect(record?.client.headers['x-client-app']).toBe('test')
    expect(record?.sessionId).toBe('sess-1')
    expect(record?.client.headers['user-agent']).toBe('probe/1')
    expect(record?.client.headers.authorization).toBe('[redacted]')
    expect(record?.client.headers['x-api-key']).toBe('[redacted]')
    expect(JSON.stringify(record)).not.toMatch(/sekrit/)
  })

  it('lists the calls of one session and leaves the others untagged', async () => {
    chat = async () => upstream(false, bytes([JSON.stringify({ id: 'c5', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })]))
    const send = (session?: string) => fetch(server.url + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(session ? { 'x-session-id': session } : {}) },
      body: JSON.stringify({ model: 'fake/m', messages: [] }),
    })
    await send('sess-a')
    await send('sess-a')
    await send('sess-b')
    await send()

    const listed = async (session: string) =>
      (await (await fetch(`${server.url}/api/calls?session=${session}`)).json()) as { calls: Array<{ session_id: string }> }
    expect((await listed('sess-a')).calls.map(c => c.session_id)).toEqual(['sess-a', 'sess-a'])
    expect((await listed('sess-b')).calls).toHaveLength(1)
    expect((await records()).map(r => r.sessionId)).toEqual([undefined, 'sess-b', 'sess-a', 'sess-a'])
  })

  it('passes a non-streaming completion through and records usage', async () => {
    const doc = { id: 'c2', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }
    chat = async () => upstream(false, bytes([JSON.stringify(doc)]))
    const res = await post('/v1/chat/completions', { model: 'fake/m', messages: [] })
    expect(await res.json()).toEqual(doc)
    const [record] = await records()
    expect(record?.usage).toEqual({ input: 3, output: 1 })
  })

  it('records upstream-reported credits in the call and in stats', async () => {
    const usage = { prompt_tokens: 5, completion_tokens: 1, credits: 0.25 }
    const body = [
      `data: {"id":"c3","object":"chat.completion.chunk","created":1,"model":"m","choices":[],"usage":${JSON.stringify(usage)}}\n\n`,
      'data: [DONE]\n\n',
    ].join('')
    chat = async () => ({
      ...upstream(true, bytes([body])),
      normalizeUsage: raw => ({ input: Number(raw.prompt_tokens), output: Number(raw.completion_tokens), credits: Number(raw.credits) }),
    })
    await post('/v1/chat/completions', { model: 'fake/m', stream: true, messages: [] })
    const [record] = await records()
    expect(record?.usage).toEqual({ input: 5, output: 1, credits: 0.25 })
    const stats = (await (await fetch(server.url + '/api/stats?since=0')).json()) as { rows: Array<{ credits: number }>; totals: { credits: number } }
    expect(stats.rows[0]?.credits).toBeCloseTo(0.25)
    expect(stats.totals.credits).toBeCloseTo(0.25)
  })

  it('rates streamed output after the first token, per model', async () => {
    chat = async () => upstream(true, paced(SSE, 60))
    // Read the body to the end: the record is written once the stream finishes.
    await (await post('/v1/chat/completions', { model: 'fake/m', stream: true, messages: [] })).text()

    const stats = (await (await fetch(server.url + '/api/stats?since=0')).json()) as {
      rows: Array<{ provider: string; model: string; calls: number; output_tps: number | null }>
      totals: { output_tps: number | null }
    }
    const row = stats.rows[0]!
    expect(row).toMatchObject({ provider: 'fake', model: 'm', calls: 1 })
    // Two output tokens over the 60 ms after the first byte.
    expect(row.output_tps).toBeGreaterThan(0)
    expect(row.output_tps).toBeLessThan(200)
    expect(stats.totals.output_tps).toBeCloseTo(row.output_tps!)

    const view = (await (await fetch(`${server.url}/api/overview?since=${Date.now() - 60_000}&until=${Date.now() + 1000}&bucket=60000`)).json()) as {
      totals: { output_tps: number | null }
      models: Array<{ output_tps: number | null }>
    }
    expect(view.totals.output_tps).toBeCloseTo(row.output_tps!)
    expect(view.models[0]?.output_tps).toBeCloseTo(row.output_tps!)
  })

  it('leaves a buffered reply without a rate, because it has no generation window', async () => {
    const doc = { id: 'c7', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 2, completion_tokens: 8 } }
    chat = async () => upstream(false, bytes([JSON.stringify(doc)]))
    await post('/v1/chat/completions', { model: 'fake/m', messages: [] })

    const stats = (await (await fetch(server.url + '/api/stats?since=0')).json()) as {
      rows: Array<{ calls: number; output_tps: number | null }>
      totals: { output_tps: number | null }
    }
    expect(stats.rows[0]).toMatchObject({ calls: 1, output_tps: null })
    expect(stats.totals.output_tps).toBeNull()
  })

  it('summarises a window: totals, the window before it, a bucketed series and top models', async () => {
    const doc = { id: 'c4', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 6, completion_tokens: 2 } }
    chat = async () => upstream(false, bytes([JSON.stringify(doc)]))
    await post('/v1/chat/completions', { model: 'fake/m', messages: [] })

    const since = Date.now() - 3_600_000
    const view = (await (await fetch(`${server.url}/api/overview?since=${since}&until=${Date.now() + 1000}&bucket=3600000`)).json()) as {
      totals: { calls: number; input_tokens: number; output_tokens: number }
      previous: { calls: number }
      series: Array<{ calls: number; input_tokens: number }>
      models: Array<{ provider: string; model: string; calls: number }>
    }
    expect(view.totals).toMatchObject({ calls: 1, input_tokens: 6, output_tokens: 2 })
    expect(view.previous.calls).toBe(0)
    expect(view.series.reduce((n, s) => n + s.calls, 0)).toBe(1)
    expect(view.series.reduce((n, s) => n + s.input_tokens, 0)).toBe(6)
    expect(view.models[0]).toMatchObject({ provider: 'fake', model: 'm', calls: 1 })
  })

  it('returns the upstream status and records pre-stream errors', async () => {
    chat = async () => {
      throw new UpstreamError('rate limited', { status: 429, body: { error: { message: 'slow down' } }, retryAfterMs: 2000 })
    }
    const res = await post('/v1/chat/completions', { model: 'fake/m', messages: [] })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('2')
    expect(await res.json()).toEqual({ error: { message: 'slow down' } })
    const [record] = await records()
    expect(record?.status).toBe(429)
  })

  it('emits an error frame and records a mid-stream failure', async () => {
    const encoder = new TextEncoder()
    let sent = false
    chat = async () =>
      upstream(true, new ReadableStream({
        pull(controller) {
          if (sent) return controller.error(new Error('socket reset'))
          sent = true
          controller.enqueue(encoder.encode(SSE[1]!))
        },
      }))
    const res = await post('/v1/chat/completions', { model: 'fake/m', stream: true, messages: [] })
    const text = await res.text()
    expect(text).toContain('"error"')
    const [record] = await records()
    expect(record?.error).toBe('socket reset')
    expect(record?.response.choices[0].message.content).toBe('Hel')
  })

  it('does not record a disconnect when the client hangs up after the answer', async () => {
    const encoder = new TextEncoder()
    // The real upstream read rejects once the caller aborts; mirror that here.
    chat = async (_body, ctx) =>
      upstream(true, new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(SSE[2]!))
          ctx.signal.addEventListener('abort', () => controller.error(new Error('aborted')))
        },
      }))
    const url = new URL(server.url)
    await new Promise<void>(resolve => {
      const req = request(
        { host: url.hostname, port: url.port, path: '/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json' } },
        res => {
          let body = ''
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => {
            body += chunk
            if (body.includes('"finish_reason":"stop"')) {
              req.destroy()
              resolve()
            }
          })
        },
      )
      req.on('error', () => {})
      req.end(JSON.stringify({ model: 'fake/m', stream: true, messages: [] }))
    })
    for (let attempt = 0; attempt < 50 && (await records()).length === 0; attempt++) await new Promise(r => setTimeout(r, 20))
    const [record] = await records()
    expect(record?.response.choices[0].message.content).toBe('lo')
    expect(record?.error).toBeUndefined()
  })

  it('rejects unknown providers, foreign hosts and non-JSON posts', async () => {
    expect((await post('/v1/chat/completions', { model: 'nope/m', messages: [] })).status).toBe(404)
    const url = new URL(server.url)
    const foreign = await new Promise<number>((resolve, reject) =>
      request({ host: '127.0.0.1', port: url.port, path: '/health', headers: { host: `evil.example:${url.port}` } }, res => {
        res.resume()
        resolve(res.statusCode ?? 0)
      }).on('error', reject).end(),
    )
    expect(foreign).toBe(403)
    const form = await fetch(server.url + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })
    expect(form.status).toBe(415)
  })
})

describe('routes', () => {
  it('publishes the custom id, forwards the target model, and changes the /v1/models ETag', async () => {
    const etag = (await fetch(server.url + '/v1/models')).headers.get('etag')!
    let seen: string | undefined
    const doc = { id: 'c', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }
    chat = async (_body, ctx) => {
      seen = ctx.model
      return upstream(false, bytes([JSON.stringify(doc)]))
    }

    expect((await post('/api/routes', { id: 'fast', provider: 'fake', model: 'm' })).status).toBe(200)
    const refreshed = await fetch(server.url + '/v1/models', { headers: { 'if-none-match': etag } })
    expect(refreshed.status).toBe(200)
    const models = (await refreshed.json()) as { data: Array<{ id: string; name: string; pricing: unknown }> }
    expect(models.data.find(m => m.id === 'fast')).toMatchObject({ name: 'fast · M', pricing: { input: 1, output: 2 } })
    expect(models.data.find(m => m.id === 'fake/m')).toBeDefined()
    expect((await (await fetch(server.url + '/v1/models/fast')).json() as { id: string }).id).toBe('fast')

    const res = await post('/v1/chat/completions', { model: 'fast', messages: [] })
    expect(res.status).toBe(200)
    expect(seen).toBe('m')
    const [record] = await records()
    expect(record?.provider).toBe('fake')
    expect(record?.model).toBe('m')
    expect(record?.request.model).toBe('fast')
    expect(record?.usage).toEqual({ input: 3, output: 1 })
    expect(record?.costUsd).toBeCloseTo(5 / 1e6)
  })

  it('forwards a target the provider has not listed yet, model id unchanged', async () => {
    let seen: string | undefined
    chat = async (_body, ctx) => {
      seen = ctx.model
      return upstream(false, bytes(['{}']))
    }
    expect((await post('/api/routes', { id: 'new', provider: 'fake', model: 'vendor/unlisted' })).status).toBe(200)
    const models = (await (await fetch(server.url + '/v1/models')).json()) as { data: Array<{ id: string; name: string }> }
    expect(models.data.find(m => m.id === 'new')?.name).toBe('new · fake/vendor/unlisted')
    expect((await post('/v1/chat/completions', { model: 'new', messages: [] })).status).toBe(200)
    expect(seen).toBe('vendor/unlisted')
  })

  it('drops a route when its target model is disabled and restores it', async () => {
    expect((await post('/api/routes', { id: 'fast', provider: 'fake', model: 'm' })).status).toBe(200)
    await post('/api/catalog/disabled', { provider: 'fake', model: 'm', disabled: true })

    const listed = (await (await fetch(server.url + '/v1/models')).json()) as { data: unknown[] }
    expect(listed.data).toEqual([])
    const res = await post('/v1/chat/completions', { model: 'fast', messages: [] })
    expect(res.status).toBe(404)
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain('target "fake/m" is disabled')
    const view = (await (await fetch(server.url + '/api/routes')).json()) as { routes: Array<{ served: boolean; reason?: string }> }
    expect(view.routes[0]).toMatchObject({ served: false, reason: 'target "fake/m" is disabled' })

    await post('/api/catalog/disabled', { provider: 'fake', model: 'm', disabled: false })
    expect(((await (await fetch(server.url + '/v1/models')).json()) as { data: Array<{ id: string }> }).data.map(m => m.id)).toContain('fast')
  })

  it('drops a route whose target protocol is unsupported', async () => {
    models = [...INITIAL, { id: 'u', name: 'U', input: ['text'], supported: false, protocol: 'messages' }]
    await post('/api/catalog/refresh', {})
    expect((await post('/api/routes', { id: 'u-route', provider: 'fake', model: 'u' })).status).toBe(200)
    expect(((await (await fetch(server.url + '/v1/models')).json()) as { data: Array<{ id: string }> }).data.map(m => m.id)).toEqual(['fake/m'])
    const res = await post('/v1/chat/completions', { model: 'u-route', messages: [] })
    expect(res.status).toBe(404)
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain('uses unsupported protocol "messages"')
  })

  it('drops a route when its provider is disabled', async () => {
    expect((await post('/api/routes', { id: 'fast', provider: 'fake', model: 'm' })).status).toBe(200)
    await post('/api/providers/disabled', { provider: 'fake', disabled: true })
    expect(((await (await fetch(server.url + '/v1/models')).json()) as { data: unknown[] }).data).toEqual([])
    const res = await post('/v1/chat/completions', { model: 'fast', messages: [] })
    expect(res.status).toBe(404)
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain('provider "fake" is disabled')
  })

  it('retargets an existing id and deletes it', async () => {
    expect((await post('/api/routes', { id: 'fast', provider: 'fake', model: 'm' })).status).toBe(200)
    expect((await post('/api/routes', { id: 'fast', provider: 'fake', model: 'n' })).status).toBe(200)
    const view = (await (await fetch(server.url + '/api/routes')).json()) as { routes: Array<{ id: string; model: string }> }
    expect(view.routes).toEqual([{ id: 'fast', provider: 'fake', model: 'n', served: true }])

    expect((await fetch(server.url + '/api/routes/fast', { method: 'DELETE' })).status).toBe(200)
    expect(((await (await fetch(server.url + '/api/routes')).json()) as { routes: unknown[] }).routes).toEqual([])
    expect(((await (await fetch(server.url + '/v1/models')).json()) as { data: Array<{ id: string }> }).data.map(m => m.id)).toEqual(['fake/m'])
    expect((await post('/v1/chat/completions', { model: 'fast', messages: [] })).status).toBe(404)
  })

  it('rejects ids and targets that would be ambiguous', async () => {
    expect((await post('/api/routes', { id: 'fake', provider: 'fake', model: 'm' })).status).toBe(400)
    expect((await post('/api/routes', { id: 'a/b', provider: 'fake', model: 'm' })).status).toBe(400)
    expect((await post('/api/routes', { id: '', provider: 'fake', model: 'm' })).status).toBe(400)
    expect((await post('/api/routes', { id: '.fast', provider: 'fake', model: 'm' })).status).toBe(400)
    expect((await post('/api/routes', { id: 'fast', provider: 'nope', model: 'm' })).status).toBe(400)
    expect((await post('/api/routes', { id: 'fast', provider: 'fake', model: '' })).status).toBe(400)
    expect((await post('/api/routes', { id: 'fast', provider: 'fake', model: ' m' })).status).toBe(400)
    expect((await fetch(server.url + '/api/routes/nope', { method: 'DELETE' })).status).toBe(404)
  })

  it('keeps routes across a restart', async () => {
    expect((await post('/api/routes', { id: 'fast', provider: 'fake', model: 'm' })).status).toBe(200)
    await server.close()
    server = await start(home)
    const view = (await (await fetch(server.url + '/api/routes')).json()) as { routes: unknown[] }
    expect(view.routes).toEqual([{ id: 'fast', provider: 'fake', model: 'm', served: true }])
    expect(((await (await fetch(server.url + '/v1/models')).json()) as { data: Array<{ id: string }> }).data.map(m => m.id)).toContain('fast')
  })
})

describe('catalogue', () => {
  it('serves prefixed supported models with an ETag and tracks changes', async () => {
    const first = await fetch(server.url + '/v1/models')
    const etag = first.headers.get('etag')!
    expect(((await first.json()) as { data: Array<{ id: string }> }).data.map(m => m.id)).toEqual(['fake/m'])
    expect((await fetch(server.url + '/v1/models', { headers: { 'if-none-match': etag } })).status).toBe(304)

    models = [
      { id: 'm', name: 'M', input: ['text', 'image'], supported: true, protocol: 'chat-completions' },
      { id: 'n', name: 'N', input: ['text'], supported: false, protocol: 'messages' },
    ]
    const refreshed = (await (await post('/api/catalog/refresh', {})).json()) as { results: unknown[] }
    expect(refreshed.results).toEqual([{ provider: 'fake', added: 1, removed: 0, changed: 1 }])
    const after = await fetch(server.url + '/v1/models', { headers: { 'if-none-match': etag } })
    expect(after.status).toBe(200)
    expect(((await after.json()) as { data: unknown[] }).data).toHaveLength(1)
  })

  it('keeps the snapshot when a refresh fails', async () => {
    models = undefined
    const failing = (await (await post('/api/catalog/refresh', {})).json()) as { results: Array<{ error?: string }> }
    expect(failing.results[0]?.error).toBe('catalogue endpoint down')
    expect(((await (await fetch(server.url + '/v1/models')).json()) as { data: unknown[] }).data).toHaveLength(1)
  })
})

describe('disabled models', () => {
  it('hides a disabled model from listings and the gateway, and re-enables it', async () => {
    const etag = (await fetch(server.url + '/v1/models')).headers.get('etag')!
    let called = false
    chat = async () => {
      called = true
      return upstream(false, bytes(['{}']))
    }

    expect((await post('/api/catalog/disabled', { provider: 'fake', model: 'm', disabled: true })).status).toBe(200)
    const listed = await fetch(server.url + '/v1/models', { headers: { 'if-none-match': etag } })
    expect(listed.status).toBe(200)
    expect(((await listed.json()) as { data: unknown[] }).data).toEqual([])
    expect((await fetch(server.url + '/v1/models/fake/m')).status).toBe(404)

    const res = await post('/v1/chat/completions', { model: 'fake/m', messages: [] })
    expect(res.status).toBe(404)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('model_not_found')
    expect(called).toBe(false)
    expect(((await (await fetch(server.url + '/api/calls')).json()) as { calls: unknown[] }).calls).toHaveLength(0)

    await post('/api/catalog/disabled', { provider: 'fake', model: 'm', disabled: false })
    expect(((await (await fetch(server.url + '/v1/models')).json()) as { data: Array<{ id: string }> }).data.map(m => m.id)).toEqual(['fake/m'])
  })

  it('keeps the choice across a restart', async () => {
    await post('/api/catalog/disabled', { provider: 'fake', model: 'm', disabled: true })
    await server.close()
    server = await start(home)
    expect(((await (await fetch(server.url + '/v1/models')).json()) as { data: unknown[] }).data).toHaveLength(0)
  })

  it('rejects unknown models and malformed toggles', async () => {
    expect((await post('/api/catalog/disabled', { provider: 'fake', model: 'nope', disabled: true })).status).toBe(404)
    expect((await post('/api/catalog/disabled', { provider: 'fake', model: 'm', disabled: 'yes' })).status).toBe(400)
  })
})

describe('disabled providers', () => {
  it('hides every model of a disabled provider and rejects its calls, and turns back on', async () => {
    let called = false
    chat = async () => {
      called = true
      return upstream(false, bytes(['{}']))
    }
    const etag = (await fetch(server.url + '/v1/models')).headers.get('etag')!

    expect((await post('/api/providers/disabled', { provider: 'fake', disabled: true })).status).toBe(200)
    const listed = await fetch(server.url + '/v1/models', { headers: { 'if-none-match': etag } })
    expect(listed.status).toBe(200)
    expect(((await listed.json()) as { data: unknown[] }).data).toEqual([])
    expect((await fetch(server.url + '/v1/models/fake/m')).status).toBe(404)

    const res = await post('/v1/chat/completions', { model: 'fake/m', messages: [] })
    expect(res.status).toBe(404)
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain('provider "fake" is disabled')
    expect(called).toBe(false)

    const status = (await (await fetch(server.url + '/api/providers')).json()) as { providers: Array<{ id: string; disabled: boolean }> }
    expect(status.providers[0]?.disabled).toBe(true)

    await post('/api/providers/disabled', { provider: 'fake', disabled: false })
    await post('/api/catalog/refresh', {})
    expect(((await (await fetch(server.url + '/v1/models')).json()) as { data: Array<{ id: string }> }).data.map(m => m.id)).toEqual(['fake/m'])
  })

  it('pauses automatic refreshes while off but still allows an explicit one', async () => {
    await post('/api/providers/disabled', { provider: 'fake', disabled: true })
    listCalls = 0
    const skipped = (await (await post('/api/catalog/refresh', {})).json()) as { results: unknown[] }
    expect(skipped.results).toEqual([])
    expect(listCalls).toBe(0)

    await post('/api/catalog/refresh?provider=fake', {})
    expect(listCalls).toBe(1)
  })

  it('keeps the choice across a restart', async () => {
    await post('/api/providers/disabled', { provider: 'fake', disabled: true })
    await server.close()
    server = await start(home)
    expect(((await (await fetch(server.url + '/v1/models')).json()) as { data: unknown[] }).data).toHaveLength(0)
  })

  it('rejects unknown providers and malformed toggles', async () => {
    expect((await post('/api/providers/disabled', { provider: 'nope', disabled: true })).status).toBe(404)
    expect((await post('/api/providers/disabled', { provider: 'fake', disabled: 1 })).status).toBe(400)
  })
})
