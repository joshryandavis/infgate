import { openaiCompatible, optionalString, requireString } from './openai-compatible.ts'
import type { Account, CatalogModel, ChatRequest, Modality, ProviderFactory } from './types.ts'

interface OpenrouterModel {
  id: string
  name?: string
  context_length?: number
  architecture?: { input_modalities?: string[] }
  pricing?: { prompt?: string; completion?: string; input_cache_read?: string }
  top_provider?: { max_completion_tokens?: number | null }
  supported_parameters?: string[]
  reasoning?: { supported_efforts?: string[] } | null
}

/** OpenRouter prices are USD per token, as strings. */
const perMillion = (v: string | undefined) => (v === undefined ? undefined : Number((Number(v) * 1e6).toPrecision(12)))

export function parseOpenrouterCatalog(json: unknown): CatalogModel[] {
  const data = (json as { data?: OpenrouterModel[] }).data ?? []
  return data.map(m => {
    const input: Modality[] = ['text']
    if (m.architecture?.input_modalities?.includes('image')) input.push('image')
    const model: CatalogModel = { id: m.id, name: m.name ?? m.id, input, supported: true, protocol: 'chat-completions' }
    if (m.context_length) model.contextWindow = m.context_length
    if (m.top_provider?.max_completion_tokens) model.maxOutput = m.top_provider.max_completion_tokens
    if (m.supported_parameters?.includes('reasoning')) {
      model.reasoning = { efforts: m.reasoning?.supported_efforts?.filter(e => e !== 'none') ?? ['low', 'medium', 'high'] }
    }
    const inputPrice = perMillion(m.pricing?.prompt)
    const outputPrice = perMillion(m.pricing?.completion)
    if (inputPrice !== undefined && outputPrice !== undefined) {
      model.pricing = { input: inputPrice, output: outputPrice }
      const cacheRead = perMillion(m.pricing?.input_cache_read)
      if (cacheRead !== undefined) model.pricing.cacheRead = cacheRead
    }
    return model
  })
}

/** OpenRouter takes `reasoning: { effort }`; usage (with `cost`) is always returned, so no `usage.include`. */
export function patchOpenrouterRequest(body: ChatRequest): ChatRequest {
  if (body.reasoning_effort === undefined) return body
  const { reasoning_effort: effort, ...rest } = body
  const reasoning = (rest.reasoning ?? {}) as Record<string, unknown>
  return { ...rest, reasoning: { ...reasoning, effort } }
}

interface OpenrouterCredits {
  data?: { total_credits?: number; total_usage?: number }
}
interface OpenrouterKey {
  data?: { limit?: number | null; limit_remaining?: number | null; limit_reset?: string | null; usage?: number }
}

/** `/credits` is the account's prepaid balance; `/key` adds this key's own spend cap, if one is set. */
export function mapOpenrouterAccount(credits: unknown, key: unknown, now = new Date()): Account {
  const c = (credits as OpenrouterCredits).data ?? {}
  const k = (key as OpenrouterKey).data ?? {}
  const account: Account = {
    billing: 'usage',
    balances: [{ label: 'Credits', amount: Number(((c.total_credits ?? 0) - (c.total_usage ?? 0)).toFixed(6)), currency: 'USD' }],
    windows: [],
    manageUrl: 'https://openrouter.ai/settings/credits',
    fetchedAt: now.toISOString(),
  }
  if (typeof k.limit === 'number' && k.limit > 0) {
    const used = k.limit - (k.limit_remaining ?? k.limit)
    account.windows.push({
      id: 'key-limit',
      label: k.limit_reset ? `Key limit (${k.limit_reset})` : 'Key limit',
      usedPercent: Math.min(100, (used / k.limit) * 100),
      used,
      limit: k.limit,
      unit: 'USD',
      exhausted: (k.limit_remaining ?? 1) <= 0,
    })
  }
  return account
}

export const createOpenrouterProvider: ProviderFactory = (id, config) =>
  openaiCompatible({
    id,
    baseURL: optionalString(config, 'baseURL') ?? 'https://openrouter.ai/api/v1',
    apiKey: requireString(id, config, 'apiKey'),
    headers: { 'HTTP-Referer': 'http://127.0.0.1', 'X-Title': 'infgate' },
    parseCatalog: parseOpenrouterCatalog,
    patchRequest: patchOpenrouterRequest,
    account: async fetchJson => {
      const [credits, key] = await Promise.all([fetchJson('/credits'), fetchJson('/key')])
      return mapOpenrouterAccount(credits, key)
    },
  })
