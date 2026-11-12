import { randomUUID } from 'node:crypto'
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import type { Catalog } from './catalog.ts'
import { priceFactor } from './pricing.ts'
import type { CallRecord, Recorder } from './record.ts'
import { routeStatus, type Routes } from './routes.ts'
import { SseParser, StreamAccumulator, sseData } from './sse.ts'
import { UpstreamError, type ChatRequest, type Provider, type UpstreamCall, type Usage } from './providers/types.ts'

export interface GatewayDeps {
  providers: Map<string, Provider>
  catalog: Catalog
  routes: Routes
  recorder: Recorder
}

/** Split a public model id at the first slash: `openrouter/anthropic/x` → [`openrouter`, `anthropic/x`]. */
export function splitModelId(id: string): [provider: string, model: string] | undefined {
  const at = id.indexOf('/')
  if (at <= 0 || at === id.length - 1) return undefined
  return [id.slice(0, at), id.slice(at + 1)]
}

export function sendError(res: ServerResponse, status: number, message: string, type = 'invalid_request_error', code?: string): void {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message, type, code: code ?? null } }))
}

/** Header names whose values never reach a record. The name is kept, so a client that sends auth is still visible. */
const SECRET_HEADER = /authorization|api[-_]?key|token|secret|password|credential|signature|cookie/i

function clientHeaders(headers: IncomingHttpHeaders): Record<string, string | string[]> {
  const client: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue
    client[name] = SECRET_HEADER.test(name) ? '[redacted]' : value
  }
  return client
}

/** The client's conversation id. Capped so a bad header cannot bloat every record and stats row. */
function sessionIdOf(headers: IncomingHttpHeaders): string | undefined {
  const raw = headers['x-session-id']
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim()
  return value ? value.slice(0, 128) : undefined
}

/** One /v1/chat/completions call: route, proxy, and record exactly once. */
export async function handleChat(deps: GatewayDeps, req: IncomingMessage, res: ServerResponse, body: ChatRequest): Promise<void> {
  const id = randomUUID()
  const started = performance.now()
  const ts = Date.now()
  res.setHeader('x-infgate-call-id', id)

  if (typeof body.model !== 'string' || !Array.isArray(body.messages)) {
    return sendError(res, 400, '`model` and `messages` are required')
  }
  const routed = deps.routes.get(body.model)
  if (routed) {
    const status = routeStatus(routed, deps.providers, deps.catalog)
    if (!status.served) {
      return sendError(res, 404, `route "${body.model}" is not served: ${status.reason}`, 'invalid_request_error', 'model_not_found')
    }
  }
  const route = routed ? ([routed.provider, routed.model] as const) : splitModelId(body.model)
  const provider = route && deps.providers.get(route[0])
  if (!route || !provider) {
    const known = [...deps.providers.keys()].join(', ')
    return sendError(res, 404, `unknown model "${body.model}"; use a route id or <provider>/<model> with provider one of: ${known}`, 'invalid_request_error', 'model_not_found')
  }
  const [providerId, model] = route
  if (!routed && deps.catalog.isProviderDisabled(providerId)) {
    return sendError(res, 404, `provider "${providerId}" is disabled`, 'invalid_request_error', 'model_not_found')
  }
  if (!routed && deps.catalog.isDisabled(providerId, model)) {
    return sendError(res, 404, `model "${body.model}" is disabled`, 'invalid_request_error', 'model_not_found')
  }

  const record: CallRecord = {
    id,
    ts,
    provider: providerId,
    model,
    sessionId: sessionIdOf(req.headers),
    stream: body.stream === true,
    client: { headers: clientHeaders(req.headers) },
    request: body,
    status: 0,
    timing: { totalMs: 0 },
  }

  const abort = new AbortController()
  res.on('close', () => {
    if (!res.writableFinished) abort.abort(new Error('client disconnected'))
  })

  let call: UpstreamCall | undefined
  try {
    call = await provider.chat(body, { model, signal: abort.signal, headers: req.headers })
    record.upstream = call.upstream
    if (call.upstreamRequestId) record.upstreamRequestId = call.upstreamRequestId
    record.status = call.status
    const relayed = await relay(call, res, abort.signal, () => {
      record.timing.ttftMs ??= Math.round(performance.now() - started)
    })
    record.response = relayed.response
    if (relayed.error !== undefined) record.error = relayed.error
    if (relayed.usage) {
      const usage = call.normalizeUsage(relayed.usage)
      record.usage = usage
      const cost = usage.costUsd ?? estimateCost(deps.catalog, providerId, model, usage, new Date(ts))
      if (cost !== undefined) record.costUsd = cost
    }
  } catch (error) {
    if (error instanceof UpstreamError) {
      record.status = error.status
      record.error = error.body ?? error.message
      if (error.requestId) record.upstreamRequestId = error.requestId
      if (error.status === 404 || error.code === 'model_not_found') deps.catalog.noteModelNotFound(providerId)
      if (error.retryAfterMs !== undefined) res.setHeader('retry-after', Math.ceil(error.retryAfterMs / 1000))
      if (!res.headersSent) {
        res.writeHead(error.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(openAiError(error)))
      }
    } else {
      const message = error instanceof Error ? error.message : String(error)
      record.status = abort.signal.aborted ? 499 : 502
      record.error = message
      sendError(res, 502, message, 'upstream_error')
    }
  } finally {
    record.timing.totalMs = Math.round(performance.now() - started)
    deps.recorder.write(record)
  }
}

interface Relayed {
  response: unknown
  usage?: Record<string, unknown>
  error?: unknown
}

/** Copy upstream bytes to the client unchanged while assembling the final response off to the side. */
async function relay(call: UpstreamCall, res: ServerResponse, signal: AbortSignal, onFirstByte: () => void): Promise<Relayed> {
  const reader = call.body.getReader()
  res.writeHead(call.status, call.stream
    ? { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' }
    : { 'content-type': 'application/json' })
  res.flushHeaders()

  const parser = call.stream ? new SseParser() : undefined
  const acc = new StreamAccumulator()
  const chunks: Uint8Array[] = []
  let error: unknown
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      onFirstByte()
      if (!res.write(value)) await waitDrain(res, signal)
      if (parser) for (const data of parser.push(value)) acc.pushData(data)
      else chunks.push(value)
    }
    if (parser) for (const data of parser.end()) acc.pushData(data)
  } catch (cause) {
    // Clients stop reading as soon as they have the answer, so a close after the final
    // chunk is normal; only a close before it leaves the client with an incomplete response.
    if (!(signal.aborted && acc.finished)) {
      error = signal.aborted ? 'client disconnected' : cause instanceof Error ? cause.message : String(cause)
      if (call.stream && !signal.aborted) res.write(sseData({ error: { message: String(error), type: 'upstream_error' } }))
    }
  } finally {
    reader.releaseLock()
    if (!res.writableEnded) res.end()
  }

  if (parser) {
    if (acc.error !== undefined) error ??= acc.error
    return { response: acc.result(), ...(acc.usage ? { usage: acc.usage } : {}), ...(error !== undefined ? { error } : {}) }
  }
  const text = Buffer.concat(chunks).toString('utf8')
  let response: unknown = text
  try {
    response = JSON.parse(text)
  } catch {}
  const usage = (response as { usage?: Record<string, unknown> } | null)?.usage
  return { response, ...(usage ? { usage } : {}), ...(error !== undefined ? { error } : {}) }
}

function waitDrain(res: ServerResponse, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const done = () => {
      signal.removeEventListener('abort', done)
      res.off('drain', done)
      signal.aborted ? reject(signal.reason) : resolve()
    }
    res.once('drain', done)
    signal.addEventListener('abort', done)
  })
}

function openAiError(error: UpstreamError): unknown {
  const body = error.body as { error?: unknown } | undefined
  if (body && typeof body === 'object' && body.error && typeof body.error === 'object') return body
  return { error: { message: error.message, type: 'upstream_error', code: error.code } }
}

/** Catalogue price × tokens × time-of-call factor; cached input is billed at the cache rate when known. */
function estimateCost(catalog: Catalog, provider: string, model: string, usage: Usage, at: Date): number | undefined {
  const pricing = catalog.get(provider, model)?.pricing
  if (!pricing || usage.estimated) return undefined
  const cached = usage.cacheRead ?? 0
  const cacheRate = pricing.cacheRead ?? pricing.input
  const base = (usage.input - cached) * pricing.input + cached * cacheRate + usage.output * pricing.output
  return (base * priceFactor(pricing.multipliers, at)) / 1e6
}
