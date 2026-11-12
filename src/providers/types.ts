import type { PriceMultiplier } from '../pricing.ts'

/** OpenAI Chat Completions request body; typed loosely because providers pass most fields through. */
export interface ChatRequest {
  model: string
  messages: ChatMessage[]
  stream?: boolean
  stream_options?: { include_usage?: boolean }
  tools?: Array<{ type: 'function'; function: { name: string; description?: string; parameters?: Record<string, unknown> } }>
  tool_choice?: unknown
  max_tokens?: number
  max_completion_tokens?: number
  reasoning_effort?: string
  [key: string]: unknown
}

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: string } }

export interface ChatToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface ChatMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  content?: string | ContentPart[] | null
  name?: string
  tool_calls?: ChatToolCall[]
  tool_call_id?: string
  reasoning_content?: string
  [key: string]: unknown
}

/** Provider-neutral token usage. `estimated` marks values not reported by the upstream. */
export interface Usage {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
  costUsd?: number
  /** Billing credits the upstream reports for the call. */
  credits?: number
  estimated?: boolean
}

export type Modality = 'text' | 'image'

/** One model as the provider currently offers it. */
export interface CatalogModel {
  /** Upstream model id, unprefixed. */
  id: string
  name: string
  contextWindow?: number
  maxOutput?: number
  input: Modality[]
  reasoning?: { efforts: string[] }
  /** USD per 1M tokens at the base rate; `multipliers` scale it by time of call (peak hours, scheduled changes). */
  pricing?: { input: number; output: number; cacheRead?: number; multipliers?: PriceMultiplier[] }
  /** Whether infgate can serve this model (false: listed upstream, but its protocol is not implemented). */
  supported: boolean
  /** Upstream wire protocol, e.g. 'chat-completions', 'messages'. */
  protocol: string
}

/** Per-call facts the gateway hands a provider. */
export interface CallContext {
  /** Upstream model id (prefix removed). */
  model: string
  signal: AbortSignal
  /** Client request headers (lower-case names), for providers that honour pass-through hints. */
  headers: Readonly<Record<string, string | string[] | undefined>>
}

/**
 * The provider's answer to one chat call. `body` is OpenAI-shaped: SSE bytes
 * (`data: {chunk}\n\n` ... `data: [DONE]\n\n`) when `stream` is true, else one
 * chat.completion JSON document.
 */
export interface UpstreamCall {
  status: number
  stream: boolean
  body: ReadableStream<Uint8Array>
  /** The exact request sent upstream, for the call record. Never includes auth headers. */
  upstream: { url: string; body: unknown }
  upstreamRequestId?: string
  /** Map a provider usage object (from the final chunk or completion) to neutral usage. */
  normalizeUsage(raw: Record<string, unknown>): Usage
}

/** A quota window of a subscription (5-hour, weekly, monthly, credits per period). */
export interface QuotaWindow {
  id: string
  label: string
  /** 0–100. */
  usedPercent: number
  /** Absolute figures, when the provider discloses them. */
  used?: number
  limit?: number
  unit?: string
  /** ISO timestamp. */
  resetsAt?: string
  /** True when this window is currently blocking requests. */
  exhausted: boolean
}

/** Money held with a provider: prepaid API credit, or credit that pays for subscription overage. */
export interface Balance {
  label: string
  amount: number
  currency: string
}

/**
 * Billing state of one account. `usage`: pay per token from `balances`.
 * `subscription`: a plan with quota `windows`, optionally overflowing to `overage`.
 */
export interface Account {
  billing: 'usage' | 'subscription'
  plan?: string
  balances: Balance[]
  windows: QuotaWindow[]
  /** Spill-over once windows are exhausted; `enabled` is absent when the provider does not report it. */
  overage?: { enabled?: boolean; used?: number; currency?: string; note?: string }
  manageUrl?: string
  /** ISO timestamp. */
  fetchedAt: string
}

export interface Provider {
  /** Instance id; also the public model prefix. */
  readonly id: string
  listModels(signal: AbortSignal): Promise<CatalogModel[]>
  chat(body: ChatRequest, ctx: CallContext): Promise<UpstreamCall>
  account?(signal: AbortSignal): Promise<Account>
  /** Published time-of-day pricing applied to models whose catalogue pricing carries no multipliers. */
  readonly priceMultipliers?: PriceMultiplier[]
}

/** An upstream failure carrying its HTTP status; `body` is the upstream error payload when one was read. */
export class UpstreamError extends Error {
  readonly status: number
  readonly code: string
  readonly body: unknown
  readonly retryAfterMs: number | undefined
  readonly requestId: string | undefined
  constructor(
    message: string,
    opts: { status: number; code?: string; body?: unknown; retryAfterMs?: number; requestId?: string },
  ) {
    super(message)
    this.name = 'UpstreamError'
    this.status = opts.status
    this.code = opts.code ?? 'upstream_error'
    this.body = opts.body
    this.retryAfterMs = opts.retryAfterMs
    this.requestId = opts.requestId
  }
}

/** Configuration for one provider instance, as read from `[providers.<id>]`. */
export interface ProviderConfig {
  type: string
  [key: string]: unknown
}

export type ProviderFactory = (id: string, config: ProviderConfig) => Provider
