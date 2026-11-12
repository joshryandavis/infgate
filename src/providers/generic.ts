import { openaiCompatible, optionalString, requireString } from './openai-compatible.ts'
import type { CatalogModel, Modality, ProviderFactory } from './types.ts'

/**
 * Any OpenAI-compatible endpoint. `/models` is parsed for the common extensions
 * (context, output cap, modalities, per-token prices); gaps are filled from
 * models.dev under the `modelsDev` key. Request bodies pass through untouched.
 */
interface GenericModel {
  id: string
  name?: string
  context_length?: number
  context_window?: number
  max_completion_tokens?: number
  max_output_length?: number
  input_modalities?: string[]
  output_modalities?: string[]
  supports_chat?: boolean
  supports_image_input?: boolean
  kind?: string
  active?: boolean
  pricing?: { prompt?: string; completion?: string; input_cache_read?: string }
}

/** Per-token price strings → USD per 1M tokens. */
const perMillion = (v: string | undefined) => (v === undefined || v === '' ? undefined : Number((Number(v) * 1e6).toPrecision(12)))

export function parseGenericCatalog(json: unknown): CatalogModel[] {
  const data = (json as { data?: GenericModel[] }).data ?? []
  return data
    .filter(m => m.active !== false)
    .map(m => {
      const input: Modality[] = ['text']
      if (m.supports_image_input || m.input_modalities?.includes('image')) input.push('image')
      // Speech, transcription and embedding models share the list; only chat models are callable here.
      const chat = m.supports_chat !== false && m.kind !== 'EMBEDDING_MODEL' && (m.output_modalities?.includes('text') ?? true)
      const model: CatalogModel = { id: m.id, name: m.name ?? m.id, input, supported: chat, protocol: chat ? 'chat-completions' : 'other' }
      const context = m.context_length ?? m.context_window
      if (context) model.contextWindow = context
      const output = m.max_completion_tokens ?? m.max_output_length
      if (output) model.maxOutput = output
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

/** Endpoints with a known base URL; anything else uses `type = "openai"` with `baseURL`. */
export const PRESETS: Record<string, { baseURL: string; modelsDev: string; manageUrl: string }> = {
  groq: { baseURL: 'https://api.groq.com/openai/v1', modelsDev: 'groq', manageUrl: 'https://console.groq.com/settings/billing' },
  fireworks: { baseURL: 'https://api.fireworks.ai/inference/v1', modelsDev: 'fireworks-ai', manageUrl: 'https://app.fireworks.ai/account/billing' },
}

export const createGenericProvider: ProviderFactory = (id, config) => {
  const preset = PRESETS[config.type]
  const baseURL = optionalString(config, 'baseURL') ?? preset?.baseURL
  if (!baseURL) throw new Error(`provider "${id}": missing "baseURL"`)
  return openaiCompatible({
    id,
    baseURL: baseURL.replace(/\/+$/, ''),
    apiKey: requireString(id, config, 'apiKey'),
    parseCatalog: parseGenericCatalog,
    // OpenAI-compatible APIs expose no balance; the card still states the billing model.
    account: async () => ({
      billing: 'usage',
      balances: [],
      windows: [],
      ...(preset ? { manageUrl: preset.manageUrl } : {}),
      fetchedAt: new Date().toISOString(),
    }),
  })
}

/** The models.dev provider key used to enrich this instance's catalogue. */
export function modelsDevKey(config: { type: string; modelsDev?: unknown }): string {
  if (typeof config.modelsDev === 'string') return config.modelsDev
  return PRESETS[config.type]?.modelsDev ?? MODELS_DEV_KEYS[config.type] ?? config.type
}

/** Non-generic types whose models.dev key differs from the type. */
const MODELS_DEV_KEYS: Record<string, string> = { 'opencode-zen': 'opencode' }
