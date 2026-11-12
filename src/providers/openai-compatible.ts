import { UpstreamError } from './types.ts'
import type { Account, CallContext, CatalogModel, ChatRequest, Provider, UpstreamCall, Usage } from './types.ts'

export type FetchJson = (path: string) => Promise<unknown>

export interface OpenAICompatibleOptions {
  id: string
  baseURL: string
  apiKey: string
  headers?: Record<string, string>
  parseCatalog(json: unknown): CatalogModel[]
  patchRequest?(body: ChatRequest): ChatRequest
  normalizeUsage?(raw: Record<string, unknown>): Usage
  account?(fetchJson: FetchJson): Promise<Account>
  modelsPath?: string
  /** Base URL for chat calls when it differs per model; defaults to `baseURL`. */
  chatBaseURL?(model: string): string
  /** Extra headers for one chat call. */
  chatHeaders?(body: ChatRequest, ctx: CallContext): Record<string, string>
}

/** Usage in the OpenAI shape, plus DeepSeek `prompt_cache_hit_tokens` and OpenRouter `cost` (USD). */
export function normalizeOpenAIUsage(raw: Record<string, unknown>): Usage {
  const num = (v: unknown) => (typeof v === 'number' ? v : undefined)
  const prompt = (raw.prompt_tokens_details ?? {}) as Record<string, unknown>
  const completion = (raw.completion_tokens_details ?? {}) as Record<string, unknown>
  const usage: Usage = { input: num(raw.prompt_tokens) ?? 0, output: num(raw.completion_tokens) ?? 0 }
  const cacheRead = num(prompt.cached_tokens) ?? num(raw.prompt_cache_hit_tokens)
  if (cacheRead !== undefined) usage.cacheRead = cacheRead
  const cacheWrite = num(prompt.cache_write_tokens)
  if (cacheWrite !== undefined) usage.cacheWrite = cacheWrite
  const reasoning = num(completion.reasoning_tokens)
  if (reasoning !== undefined) usage.reasoning = reasoning
  const cost = num(raw.cost)
  if (cost !== undefined) usage.costUsd = cost
  return usage
}

export function openaiCompatible(opts: OpenAICompatibleOptions): Provider {
  const auth = { authorization: `Bearer ${opts.apiKey}`, ...opts.headers }

  async function send(url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
    let res: Response
    try {
      res = await fetch(url, { ...init, signal })
    } catch (err) {
      if (signal.aborted) throw err
      throw new UpstreamError(`${opts.id}: ${(err as Error).message}`, { status: 502, code: 'upstream_unreachable' })
    }
    if (!res.ok) throw await toError(opts.id, res)
    return res
  }

  const fetchJson = (signal: AbortSignal) => async (path: string) =>
    (await send(`${opts.baseURL}${path}`, { headers: auth }, signal)).json()

  const provider: Provider = {
    id: opts.id,

    async listModels(signal) {
      return opts.parseCatalog(await fetchJson(signal)(opts.modelsPath ?? '/models'))
    },

    async chat(body, ctx) {
      let sent: ChatRequest = { ...body, model: ctx.model }
      // Usage is always requested; the usage-only final chunk is forwarded as-is (clients ignore empty-choices chunks).
      if (sent.stream) sent.stream_options = { ...sent.stream_options, include_usage: true }
      if (opts.patchRequest) sent = opts.patchRequest(sent)
      const stream = sent.stream === true
      const url = `${opts.chatBaseURL?.(ctx.model) ?? opts.baseURL}/chat/completions`
      const res = await send(
        url,
        {
          method: 'POST',
          headers: {
            ...auth,
            'content-type': 'application/json',
            ...(stream ? { accept: 'text/event-stream' } : {}),
            ...opts.chatHeaders?.(sent, ctx),
          },
          body: JSON.stringify(sent),
        },
        ctx.signal,
      )
      const call: UpstreamCall = {
        status: res.status,
        stream,
        body: res.body ?? new Response('').body!,
        upstream: { url, body: sent },
        normalizeUsage: opts.normalizeUsage ?? normalizeOpenAIUsage,
      }
      const requestId = requestIdOf(res.headers)
      if (requestId) call.upstreamRequestId = requestId
      return call
    },
  }
  const account = opts.account
  if (account) provider.account = signal => account(fetchJson(signal))
  return provider
}

function requestIdOf(headers: Headers): string | undefined {
  return headers.get('x-request-id') ?? headers.get('request-id') ?? headers.get('x-generation-id') ?? undefined
}

async function toError(id: string, res: Response): Promise<UpstreamError> {
  const text = await res.text().catch(() => '')
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {}
  const err = (body as { error?: { message?: unknown; code?: unknown } } | null)?.error
  const message = typeof err?.message === 'string' ? err.message : text || res.statusText
  const opts: ConstructorParameters<typeof UpstreamError>[1] = { status: res.status, body }
  if (typeof err?.code === 'string') opts.code = err.code
  const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'))
  if (retryAfterMs !== undefined) opts.retryAfterMs = retryAfterMs
  const requestId = requestIdOf(res.headers)
  if (requestId) opts.requestId = requestId
  return new UpstreamError(`${id}: HTTP ${res.status}: ${message}`, opts)
}

/** `Retry-After` is either delay-seconds or an HTTP date. */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const at = Date.parse(value)
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now())
}

/** Read a required string option from provider config. */
export function requireString(id: string, config: Record<string, unknown>, key: string): string {
  const value = config[key]
  if (typeof value !== 'string' || !value) throw new Error(`provider "${id}": missing "${key}"`)
  return value
}

export function optionalString(config: Record<string, unknown>, key: string): string | undefined {
  const value = config[key]
  return typeof value === 'string' && value ? value : undefined
}
