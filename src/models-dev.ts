/** Fills gaps in provider catalogues from https://models.dev. */
import type { CatalogModel } from './providers/types.ts'

interface ModelsDevModel {
  limit?: { context?: number; output?: number }
  modalities?: { input?: string[] }
  reasoning_options?: Array<{ type: string; values?: string[] }>
  cost?: { input?: number; output?: number; cache_read?: number }
}

export type ModelsDevIndex = Record<string, { models?: Record<string, ModelsDevModel> }>

export async function fetchModelsDev(signal: AbortSignal): Promise<ModelsDevIndex> {
  const res = await fetch('https://models.dev/api.json', { signal })
  if (!res.ok) throw new Error(`models.dev: HTTP ${res.status}`)
  return (await res.json()) as ModelsDevIndex
}

/** Fill only fields the provider left empty; never adds or removes models. `key` is the models.dev provider key. */
export function enrich(key: string, models: CatalogModel[], index: ModelsDevIndex): CatalogModel[] {
  const known = index[key]?.models
  if (!known) return models
  return models.map(model => {
    const dev = known[model.id]
    if (!dev) return model
    const out = { ...model }
    if (out.contextWindow === undefined && dev.limit?.context) out.contextWindow = dev.limit.context
    if (out.maxOutput === undefined && dev.limit?.output) out.maxOutput = dev.limit.output
    if (dev.modalities?.input?.includes('image') && !out.input.includes('image')) {
      out.input = [...out.input, 'image']
    }
    const efforts = dev.reasoning_options?.find(o => o.type === 'effort')?.values
    if (!out.reasoning && efforts) out.reasoning = { efforts }
    const cost = dev.cost
    if (!out.pricing && cost?.input !== undefined && cost.output !== undefined) {
      out.pricing = { input: cost.input, output: cost.output }
      if (cost.cache_read !== undefined) out.pricing.cacheRead = cost.cache_read
    }
    return out
  })
}
