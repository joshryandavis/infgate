import type { PriceMultiplier } from '../pricing.ts'
import { openaiCompatible, optionalString, requireString } from './openai-compatible.ts'
import type { Account, CatalogModel, ChatMessage, ChatRequest, ProviderFactory } from './types.ts'

/**
 * https://api-docs.deepseek.com/quick_start/pricing: catalogue prices are off-peak;
 * peak (01:00–04:00 and 06:00–10:00 UTC, Mon–Fri) costs double. Chinese public
 * holidays are off-peak too; they are not modelled, so those days over-estimate.
 */
export const DEEPSEEK_PEAK: PriceMultiplier[] = [
  {
    when: {
      utc_days: { in: ['mon', 'tue', 'wed', 'thu', 'fri'] },
      any: [{ utc_hours: { gte: '01:00', lt: '04:00' } }, { utc_hours: { gte: '06:00', lt: '10:00' } }],
    },
    factor: 2,
  },
]

export function parseDeepseekCatalog(json: unknown): CatalogModel[] {
  const data = (json as { data?: Array<{ id: string }> }).data ?? []
  return data.map(m => ({ id: m.id, name: m.id, input: ['text'], supported: true, protocol: 'chat-completions' }))
}

/**
 * DeepSeek accepts only system/user/assistant/tool roles and rejects the whole
 * request over an OpenAI `developer` message, so send that text as a system message.
 */
function withoutDeveloperRole(messages: ChatMessage[]): ChatMessage[] {
  return messages.map(message => (message.role === 'developer' ? { ...message, role: 'system' } : message))
}

/**
 * DeepSeek accepts `reasoning_effort` natively (and maps minimal/medium/xhigh/ultra itself);
 * thinking is only switched off via `thinking: { type: 'disabled' }`.
 */
export function patchDeepseekRequest(body: ChatRequest): ChatRequest {
  const patched = body.messages.some(message => message.role === 'developer')
    ? { ...body, messages: withoutDeveloperRole(body.messages) }
    : body
  if (patched.reasoning_effort !== 'none') return patched
  const { reasoning_effort: _, ...rest } = patched
  return { ...rest, thinking: { type: 'disabled' } }
}

interface DeepseekBalance {
  balance_infos?: Array<{ currency: string; total_balance: string; granted_balance?: string; topped_up_balance?: string }>
}

/** `GET /user/balance`: prepaid credit per currency. */
export function mapDeepseekBalance(raw: unknown, now = new Date()): Account {
  const infos = (raw as DeepseekBalance).balance_infos ?? []
  return {
    billing: 'usage',
    balances: infos.map(b => ({ label: 'Balance', amount: Number(b.total_balance), currency: b.currency })),
    windows: [],
    manageUrl: 'https://platform.deepseek.com/usage',
    fetchedAt: now.toISOString(),
  }
}

export const createDeepseekProvider: ProviderFactory = (id, config) => ({
  ...openaiCompatible({
    id,
    baseURL: optionalString(config, 'baseURL') ?? 'https://api.deepseek.com',
    apiKey: requireString(id, config, 'apiKey'),
    parseCatalog: parseDeepseekCatalog,
    patchRequest: patchDeepseekRequest,
    account: async fetchJson => mapDeepseekBalance(await fetchJson('/user/balance')),
  }),
  priceMultipliers: DEEPSEEK_PEAK,
})
