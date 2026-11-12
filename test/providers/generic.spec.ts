import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createGenericProvider, modelsDevKey, parseGenericCatalog } from '../../src/providers/generic.ts'

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'))

describe('generic OpenAI-compatible catalogues', () => {
  it('maps the captured Groq catalogue, marking speech-only models unsupported', () => {
    const models = parseGenericCatalog(fixture('groq-models.json'))
    expect(models.find(m => m.id === 'openai/gpt-oss-20b')).toEqual({
      id: 'openai/gpt-oss-20b',
      name: 'GPT OSS 20B',
      contextWindow: 131072,
      maxOutput: 65536,
      input: ['text'],
      pricing: { input: 0.075, output: 0.3, cacheRead: 0.0375 },
      supported: true,
      protocol: 'chat-completions',
    })
    expect(models.find(m => m.id === 'qwen/qwen3.8-27b')?.input).toEqual(['text', 'image'])
    expect(models.find(m => m.id === 'canopylabs/orpheus-v1-english')?.supported).toBe(false)
  })

  it('maps the captured Fireworks catalogue, excluding embedding models', () => {
    const models = parseGenericCatalog(fixture('fireworks-models.json'))
    expect(models.find(m => m.id === 'accounts/fireworks/models/gpt-oss-120b')).toMatchObject({ contextWindow: 131072, supported: true })
    expect(models.find(m => m.id === 'accounts/fireworks/models/qwen3-embedding-8b')?.supported).toBe(false)
    expect(models.find(m => m.id === 'auto')?.input).toEqual(['text', 'image'])
  })

  it('uses presets for known endpoints and requires baseURL otherwise', () => {
    expect(() => createGenericProvider('groq', { type: 'groq', apiKey: 'k' })).not.toThrow()
    expect(() => createGenericProvider('local', { type: 'openai', apiKey: 'k' })).toThrow(/baseURL/)
    expect(modelsDevKey({ type: 'fireworks' })).toBe('fireworks-ai')
    expect(modelsDevKey({ type: 'openai', modelsDev: 'together' })).toBe('together')
  })
})
