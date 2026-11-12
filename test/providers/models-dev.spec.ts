import { describe, expect, it } from 'vitest'
import { enrich, type ModelsDevIndex } from '../../src/models-dev.ts'
import type { CatalogModel } from '../../src/providers/types.ts'

const index: ModelsDevIndex = {
  deepseek: {
    models: {
      'deepseek-flash': {
        limit: { context: 1048576, output: 393216 },
        modalities: { input: ['text', 'image'] },
        reasoning_options: [{ type: 'toggle' }, { type: 'effort', values: ['low', 'high', 'max'] }],
        cost: { input: 0.15, output: 0.6, cache_read: 0.003 },
      },
    },
  },
}

const bare = (id: string): CatalogModel => ({ id, name: id, input: ['text'], supported: true, protocol: 'chat-completions' })

describe('enrich', () => {
  it('fills missing fields from models.dev', () => {
    expect(enrich('deepseek', [bare('deepseek-flash')], index)).toEqual([
      {
        ...bare('deepseek-flash'),
        contextWindow: 1048576,
        maxOutput: 393216,
        input: ['text', 'image'],
        reasoning: { efforts: ['low', 'high', 'max'] },
        pricing: { input: 0.15, output: 0.6, cacheRead: 0.003 },
      },
    ])
  })

  it('keeps provider values, unknown models and the model list as-is', () => {
    const own: CatalogModel = { ...bare('deepseek-flash'), contextWindow: 1, reasoning: { efforts: [] }, pricing: { input: 9, output: 9 } }
    const out = enrich('deepseek', [own, bare('other')], index)
    expect(out).toHaveLength(2)
    expect(out[0]).toMatchObject({ contextWindow: 1, maxOutput: 393216, reasoning: { efforts: [] }, pricing: { input: 9, output: 9 } })
    expect(out[1]).toEqual(bare('other'))
    expect(enrich('unknown-type', [bare('deepseek-flash')], index)).toEqual([bare('deepseek-flash')])
  })
})
