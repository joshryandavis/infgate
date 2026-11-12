/**
 * Register an {@link InfgateAdapter} for the `infgate` provider route. The
 * model catalogue comes from infgate's `/v1/models` alone: it loads at
 * startup, revalidates every minute with its ETag, and a changed listing is
 * announced through the route registration so model pickers re-read it.
 * Every config field is volatile, so a settings edit reaches the next request.
 * @module dsh-llm-infgate
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-attachment'
import z from '@deepseek-ai/schemastery'
import { resolveRetryPolicy, RetryPolicySchema } from '@deepseek-ai/dsh-llm'
import type { LlmConfigurableProvider, LlmDiscoveredModel, ModelModality, RetryPolicyConfig } from '@deepseek-ai/dsh-llm'
import { isVolatile } from '@deepseek-ai/cosmokit'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'
import { DEFAULT_BASE_URL, DEFAULT_STREAM_IDLE_TIMEOUT_MS, InfgateAdapter, PROVIDER, DISPLAY_NAME } from './adapter.ts'
import type { InfgateConnection } from './adapter.ts'
import { fetchModels, ModelCatalog } from './catalog.ts'
import type { InfgateModel } from './catalog.ts'

export { InfgateAdapter, PROVIDER, DEFAULT_BASE_URL } from './adapter.ts'
export type { InfgateConnection } from './adapter.ts'

export const name = 'llm-infgate'
export const inject = ['llm']

/** Catalogue revalidation interval. */
export const POLL_INTERVAL_MS = 60_000

export interface Config {
  /** infgate's OpenAI-compatible base URL (default http://127.0.0.1:8484/v1). */
  baseURL?: string
  /** Default per-request output cap, and upper bound on the cap infgate lists per model. */
  maxTokens?: number
  /** Maximum provider idle time while one stream read is outstanding (default five minutes). */
  streamIdleTimeoutMs?: number
  /** Model-request retry policy; omission uses the harness defaults. */
  retryPolicy?: RetryPolicyConfig
}

export const Config: z<Config> = z.object({
  baseURL: z.string().default(DEFAULT_BASE_URL).volatile(),
  maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).volatile(),
  streamIdleTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS).volatile(),
  retryPolicy: RetryPolicySchema.volatile(),
}) as unknown as z<Config>

/** Snapshot volatile config references; they must be re-read on every use. */
function plainConfig(config: Config): Config {
  return Object.fromEntries(Object.entries(config as unknown as Record<string, unknown>).map(([key, value]) => [
    key,
    isVolatile(value) ? (value as { get(): unknown }).get() : value,
  ])) as Config
}

/** Validate raw config into connection facts; programmatic callers may bypass the schema. */
export function resolveConnection(config: Config): InfgateConnection {
  const baseURL = (config.baseURL ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  if (!/^https?:\/\/[^/]/.test(baseURL)) throw new Error('llm-infgate: baseURL must be an http(s) URL')
  if (config.maxTokens !== undefined && (!Number.isSafeInteger(config.maxTokens) || config.maxTokens <= 0)) {
    throw new Error('llm-infgate: maxTokens must be a positive safe integer')
  }
  const streamIdleTimeoutMs = config.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
  if (!Number.isFinite(streamIdleTimeoutMs) || streamIdleTimeoutMs <= 0 || streamIdleTimeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`llm-infgate: streamIdleTimeoutMs must be positive and at most ${MAX_TIMER_DELAY_MS}`)
  }
  return {
    baseURL,
    ...config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {},
    streamIdleTimeoutMs,
    retryPolicy: resolveRetryPolicy(config.retryPolicy, 'llm-infgate: retryPolicy'),
  }
}

function discovered(models: readonly InfgateModel[]): LlmDiscoveredModel[] {
  return models.map(model => {
    const inputModalities = model.input_modalities?.filter((item): item is ModelModality => item === 'text' || item === 'image')
    return {
      id: model.id,
      ...model.name !== undefined ? { name: model.name } : {},
      ...model.context_length !== undefined ? { contextWindow: model.context_length } : {},
      ...model.max_output_tokens !== undefined ? { maxTokens: model.max_output_tokens } : {},
      ...inputModalities !== undefined && inputModalities.length > 0 ? { inputModalities } : {},
    }
  })
}

export function apply(ctx: Context, config: Config): void {
  const settingsNs = ctx.fiber.entry?.options.id ?? name
  let lastPlain: Config | undefined
  let lastGood: InfgateConnection | undefined
  const connection = (): InfgateConnection => {
    const plain = plainConfig(config)
    if (lastGood !== undefined && deepEqualJson(plain, lastPlain)) return lastGood
    try {
      lastGood = resolveConnection(plain)
      lastPlain = plain
    } catch (error) {
      if (lastGood === undefined) throw error
      ctx.logger.error('llm-infgate: keeping the last good configuration after an invalid settings section')
      ctx.logger.error(error)
    }
    return lastGood
  }
  connection()

  let registration: ReturnType<typeof ctx.llm.registerAdapter> | undefined
  let reportedDown = false
  const catalog = new ModelCatalog(
    () => connection().baseURL,
    // Re-committing the same route publishes `llm/adapters-updated` through the runtime's contained emitter.
    () => { registration?.replace([PROVIDER]) },
    error => {
      if (reportedDown) return
      reportedDown = true
      ctx.logger.warn(`llm-infgate: model list refresh from ${connection().baseURL} failed; keeping the last good list`)
      ctx.logger.warn(error)
    },
  )
  const refresh = async (): Promise<void> => {
    if (await catalog.refresh()) reportedDown = false
  }

  const adapter = new InfgateAdapter({
    connection,
    catalog,
    resolveAttachments: () => ctx.get('attachments'),
  })
  const configurable = (): LlmConfigurableProvider => ({
    provider: PROVIDER,
    displayName: DISPLAY_NAME,
    settingsNs,
    settingsPath: [],
    declared: false,
    defaultBaseURL: connection().baseURL,
  })
  const directory = ctx.llm.registerConfigurableProviders([configurable()])
  registration = ctx.llm.registerAdapter([PROVIDER], adapter)

  ctx.effect(() => {
    void refresh()
    const timer = setInterval(() => { void refresh() }, POLL_INTERVAL_MS)
    timer.unref()
    return () => { clearInterval(timer) }
  }, 'llm-infgate catalogue poll')

  let registeredPolicy = connection().retryPolicy
  let registeredBaseURL = connection().baseURL
  ctx.on('loader/volatile-update', () => {
    let next: InfgateConnection
    try {
      next = connection()
    } catch (error) {
      ctx.logger.warn(error)
      return
    }
    if (next.baseURL !== registeredBaseURL) {
      registeredBaseURL = next.baseURL
      catalog.reset()
      void refresh()
    }
    if (!deepEqualJson(next.retryPolicy, registeredPolicy)) {
      registeredPolicy = next.retryPolicy
      registration?.replace([PROVIDER])
    }
    directory.replace([configurable()])
  })

  ctx.llm.registerModelDiscovery(settingsNs, async (request, signal) => {
    if (request.provider === PROVIDER || request.baseURL === undefined) {
      await refresh()
      return discovered(catalog.models)
    }
    const listing = await fetchModels(request.baseURL.replace(/\/+$/, ''), undefined, signal)
    return discovered(listing?.models ?? [])
  })
}
