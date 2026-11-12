import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizeOpenAIUsage, openaiCompatible } from '../../src/providers/openai-compatible.ts'
import { UpstreamError } from '../../src/providers/types.ts'

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void
const servers: Array<ReturnType<typeof createServer>> = []

async function upstream(handler: Handler): Promise<string> {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => handler(req, res, body))
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections()
    await new Promise(resolve => s.close(resolve))
  }
})

const provider = (baseURL: string) =>
  openaiCompatible({ id: 'test', baseURL, apiKey: 'sk-test', parseCatalog: () => [] })

const ctx = (signal = new AbortController().signal) => ({ model: 'up-model', signal, headers: {} })

describe('openaiCompatible chat', () => {
  it('passes streamed SSE bytes through unchanged and records the sent request', async () => {
    const sse =
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"hé"}}]}\n\n' +
      ': keep-alive\n\n' +
      'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":1}}\n\n' +
      'data: [DONE]\n\n'
    let seen: { headers: IncomingMessage['headers']; body: Record<string, unknown> } | undefined
    const url = await upstream((req, res, body) => {
      seen = { headers: req.headers, body: JSON.parse(body) }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'req-1' })
      res.end(sse)
    })

    const call = await provider(url).chat({ model: 'public/name', messages: [], stream: true }, ctx())

    expect(await new Response(call.body).text()).toBe(sse)
    expect(call.stream).toBe(true)
    expect(call.upstreamRequestId).toBe('req-1')
    expect(call.upstream).toEqual({
      url: `${url}/chat/completions`,
      body: { model: 'up-model', messages: [], stream: true, stream_options: { include_usage: true } },
    })
    expect(seen?.body).toEqual(call.upstream.body)
    expect(seen?.headers.authorization).toBe('Bearer sk-test')
    expect(seen?.headers.accept).toBe('text/event-stream')
  })

  it('throws UpstreamError with status, parsed body, retry-after and request id on non-2xx', async () => {
    const url = await upstream((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7', 'x-request-id': 'req-2' })
      res.end(JSON.stringify({ error: { message: 'slow down', code: 'rate_limited' } }))
    })

    const err = await provider(url).chat({ model: 'x', messages: [] }, ctx()).catch(e => e)

    expect(err).toBeInstanceOf(UpstreamError)
    expect(err).toMatchObject({
      status: 429,
      code: 'rate_limited',
      body: { error: { message: 'slow down', code: 'rate_limited' } },
      retryAfterMs: 7000,
      requestId: 'req-2',
    })
  })

  it('cancels the upstream request when ctx.signal aborts', async () => {
    const closed = Promise.withResolvers<void>()
    const url = await upstream((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[]}\n\n')
      req.socket.on('close', () => closed.resolve())
    })

    const abort = new AbortController()
    const call = await provider(url).chat({ model: 'x', messages: [], stream: true }, ctx(abort.signal))
    const reader = call.body.getReader()
    await reader.read()
    abort.abort()

    await expect(reader.read()).rejects.toThrow()
    await closed.promise
  })
})

describe('normalizeOpenAIUsage', () => {
  it('maps OpenAI usage', () => {
    expect(
      normalizeOpenAIUsage({
        prompt_tokens: 100,
        completion_tokens: 40,
        prompt_tokens_details: { cached_tokens: 60 },
        completion_tokens_details: { reasoning_tokens: 30 },
      }),
    ).toEqual({ input: 100, output: 40, cacheRead: 60, reasoning: 30 })
  })

  it('maps DeepSeek cache hits', () => {
    expect(
      normalizeOpenAIUsage({ prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20 }),
    ).toEqual({ input: 100, output: 5, cacheRead: 80 })
  })

  it('maps OpenRouter cost', () => {
    expect(
      normalizeOpenAIUsage({ prompt_tokens: 10, completion_tokens: 2, cost: 0.00042, prompt_tokens_details: { cached_tokens: 0 } }),
    ).toEqual({ input: 10, output: 2, cacheRead: 0, costUsd: 0.00042 })
  })
})
