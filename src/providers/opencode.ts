import { createHash } from 'node:crypto'
import type { PriceMultiplier } from '../pricing.ts'
import { openaiCompatible, optionalString, requireString } from './openai-compatible.ts'
import { UpstreamError } from './types.ts'
import type { Account, CallContext, CatalogModel, ChatRequest, Modality, Provider, ProviderFactory } from './types.ts'


interface OpencodeModel {
  id: string
  name?: string
  modalities?: { input?: string[] }
  capabilities?: { reasoning?: { supported?: boolean; effort?: string[] } }
  limit?: { context?: number; output?: number }
  cost?: {
    text?: { input?: { price?: number; cache?: { read?: number } }; output?: { price?: number } }
    multipliers?: PriceMultiplier[]
  }
  api?: Record<string, { base_url?: string }>
}

export interface OpencodeCatalog {
  models: CatalogModel[]
  /** Chat-completions base URL per model id. */
  chatBaseURLs: Map<string, string>
}

export function parseOpencodeGoCatalog(json: unknown): OpencodeCatalog {
  const data = (json as { data?: OpencodeModel[] }).data ?? []
  const chatBaseURLs = new Map<string, string>()
  const models = data.map(m => {
    const api = m.api ?? {}
    const chatURL = api['chat-completions']?.base_url
    if (chatURL) chatBaseURLs.set(m.id, chatURL)
    const input: Modality[] = ['text']
    if (m.modalities?.input?.some(x => x.startsWith('image'))) input.push('image')
    const model: CatalogModel = {
      id: m.id,
      name: m.name ?? m.id,
      input,
      supported: 'chat-completions' in api,
      protocol: Object.keys(api)[0] ?? 'chat-completions',
    }
    if (m.limit?.context) model.contextWindow = m.limit.context
    if (m.limit?.output) model.maxOutput = m.limit.output
    const reasoning = m.capabilities?.reasoning
    if (reasoning?.supported) model.reasoning = { efforts: reasoning.effort ?? [] }
    const text = m.cost?.text
    if (text?.input?.price !== undefined && text.output?.price !== undefined) {
      model.pricing = { input: text.input.price, output: text.output.price }
      if (text.input.cache?.read !== undefined) model.pricing.cacheRead = text.input.cache.read
      if (m.cost?.multipliers?.length) model.pricing.multipliers = m.cost.multipliers
    }
    return model
  })
  return { models, chatBaseURLs }
}

/**
 * OpenCode Go requires `x-opencode-session` to route a conversation to one backend (and its cache).
 * Clients may send it (or `x-session-id`); otherwise the first message stands in for the conversation.
 */
export function sessionId(body: ChatRequest, ctx: CallContext): string {
  const given = ctx.headers['x-opencode-session'] ?? ctx.headers['x-session-id']
  if (typeof given === 'string' && given) return given
  const first = body.messages.find(m => m.role !== 'system' && m.role !== 'developer') ?? body.messages[0]
  return createHash('sha256').update(JSON.stringify(first ?? null)).digest('hex').slice(0, 32)
}

const WINDOWS = [
  ['rolling', '5 hours'],
  ['weekly', 'Weekly'],
  ['monthly', 'Monthly'],
] as const

interface OpencodeUsage {
  usage?: Partial<Record<(typeof WINDOWS)[number][0], { status?: string; percent?: number; resetsAt?: string }>>
}

/** Fallback: `GET /zen/go/v1/usage` gives percent used and reset per window, nothing else. */
export function mapOpencodeGoUsage(raw: unknown, now = new Date()): Account {
  const usage = (raw as OpencodeUsage).usage ?? {}
  return {
    billing: 'subscription',
    plan: 'OpenCode Go',
    balances: [],
    windows: WINDOWS.flatMap(([id, label]) => {
      const w = usage[id]
      if (!w || typeof w.percent !== 'number') return []
      return [{
        id,
        label,
        usedPercent: w.percent,
        ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
        exhausted: w.status !== undefined && w.status !== 'ok',
      }]
    }),
    manageUrl: CONSOLE_URL,
    fetchedAt: now.toISOString(),
  }
}

const CONSOLE_URL = 'https://opencode.ai/auth'
/** Console money is in micro-cents: 1e8 per dollar. */
const usd = (microCents: string | null | undefined) => (microCents == null ? undefined : Number(microCents) / 1e8)

interface Meter {
  resetsAt?: string | null
  limitMicroCents?: string
  usedMicroCents?: string
}
interface GoStatus {
  product?: string
  useBalance?: boolean
  cancelAtPeriodEnd?: boolean
  access?: { endsAt?: string; meters?: { fiveHour?: Meter; week?: Meter; month?: Meter } } | null
}
interface BillingStatus {
  mode?: string
  balanceMicroCents?: string
}

const METERS = [
  ['fiveHour', 'rolling', '5 hours'],
  ['week', 'weekly', 'Weekly'],
  ['month', 'monthly', 'Monthly'],
] as const

/**
 * The console API (same API key) has the Go meters in dollars, the "Use balance" setting,
 * and the Zen balance that pays for usage beyond the Go limits.
 */
export function mapOpencodeConsole(go: unknown, billing: unknown, now = new Date()): Account {
  const status = (go ?? {}) as GoStatus
  const balance = usd((billing as BillingStatus | undefined)?.balanceMicroCents)
  const access = status.access
  const windows = METERS.flatMap(([key, id, label]) => {
    const meter = access?.meters?.[key]
    const used = usd(meter?.usedMicroCents)
    const limit = usd(meter?.limitMicroCents)
    if (used === undefined || !limit) return []
    const resetsAt = meter?.resetsAt ?? (key === 'month' ? access?.endsAt : undefined)
    return [{ id, label, usedPercent: Math.min(100, (used / limit) * 100), used, limit, unit: 'USD', ...(resetsAt ? { resetsAt } : {}), exhausted: used >= limit }]
  })
  const account: Account = {
    billing: access ? 'subscription' : 'usage',
    balances: balance === undefined ? [] : [{ label: 'Zen balance', amount: balance, currency: 'USD' }],
    windows,
    manageUrl: CONSOLE_URL,
    fetchedAt: now.toISOString(),
  }
  if (access) {
    account.plan = status.product === 'go-plus' ? 'OpenCode Go+' : 'OpenCode Go'
    if (status.cancelAtPeriodEnd && access.endsAt) account.plan += ` (ends ${access.endsAt.slice(0, 10)})`
    account.overage = {
      ...(status.useBalance !== undefined ? { enabled: status.useBalance } : {}),
      currency: 'USD',
      note: status.useBalance ? 'Zen balance pays once a limit is reached' : 'Requests stop at the limit',
    }
  }
  return account
}

/** Go (subscription) and Zen (pay as you go) share one account, API key and catalogue format. */
const PRODUCTS = {
  go: { models: 'https://opencode.ai/zen/go/v1', chat: 'https://opencode.ai/inference/go/openai/v1' },
  zen: { models: 'https://opencode.ai/zen/v1', chat: 'https://opencode.ai/inference/openai/v1' },
} as const

async function consoleJson(path: string, apiKey: string, signal: AbortSignal): Promise<unknown> {
  const res = await fetch(`https://opencode.ai/console/api${path}`, { headers: { authorization: `Bearer ${apiKey}` }, signal })
  if (!res.ok) throw new UpstreamError(`opencode console ${path}: HTTP ${res.status}`, { status: res.status })
  return res.json()
}

function createOpencodeProvider(product: keyof typeof PRODUCTS): ProviderFactory {
  return (id, config) => {
    const urls = PRODUCTS[product]
    const apiKey = requireString(id, config, 'apiKey')
    let latest: OpencodeCatalog | undefined
    let loading: Promise<unknown> | undefined
    const base = openaiCompatible({
      id,
      baseURL: optionalString(config, 'baseURL') ?? urls.models,
      apiKey,
      parseCatalog: json => (latest = parseOpencodeGoCatalog(json)).models,
      chatBaseURL: model => latest?.chatBaseURLs.get(model) ?? urls.chat,
      chatHeaders: (body, ctx) => ({ 'x-opencode-session': sessionId(body, ctx) }),
      account: async fetchJson => mapOpencodeGoUsage(await fetchJson('/usage')),
    })
    const provider: Provider = {
      ...base,
      async account(signal) {
        if (product === 'zen') return mapOpencodeConsole(null, await consoleJson('/billing/status', apiKey, signal))
        try {
          const [go, billing] = await Promise.all([
            consoleJson('/go/status', apiKey, signal),
            consoleJson('/billing/status', apiKey, signal).catch(() => undefined),
          ])
          return mapOpencodeConsole(go, billing)
        } catch {
          // The public usage endpoint is the documented surface; the console is richer but unofficial.
          return base.account!(signal)
        }
      },
      async chat(body, ctx) {
        // Routing depends on the catalogue; calls that beat the first refresh share one load.
        if (!latest) await (loading ??= base.listModels(ctx.signal).catch(() => undefined).finally(() => (loading = undefined)))
        const model = latest?.models.find(m => m.id === ctx.model)
        if (model && !model.supported) {
          throw new UpstreamError(`${id}: model "${ctx.model}" uses the unsupported "${model.protocol}" protocol`, {
            status: 400,
            code: 'unsupported_protocol',
          })
        }
        return base.chat(body, ctx)
      },
    }
    return provider
  }
}

export const createOpencodeGoProvider = createOpencodeProvider('go')
export const createOpencodeZenProvider = createOpencodeProvider('zen')
