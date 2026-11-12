import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { parseDeepseekCatalog, patchDeepseekRequest } from '../../src/providers/deepseek.ts'
import { createOpencodeGoProvider, parseOpencodeGoCatalog, sessionId } from '../../src/providers/opencode.ts'
import { parseOpenrouterCatalog, patchOpenrouterRequest } from '../../src/providers/openrouter.ts'

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'))

describe('deepseek', () => {
  it('parses the bare /models list', () => {
    expect(parseDeepseekCatalog({ object: 'list', data: [{ id: 'deepseek-flash', object: 'model', owned_by: 'deepseek' }] })).toEqual([
      { id: 'deepseek-flash', name: 'deepseek-flash', input: ['text'], supported: true, protocol: 'chat-completions' },
    ])
  })

  it('passes reasoning_effort through and maps none to thinking disabled', () => {
    const base = { model: 'm', messages: [] }
    expect(patchDeepseekRequest({ ...base, reasoning_effort: 'max' })).toEqual({ ...base, reasoning_effort: 'max' })
    expect(patchDeepseekRequest({ ...base, reasoning_effort: 'none' })).toEqual({ ...base, thinking: { type: 'disabled' } })
  })

  it('sends developer messages as system, which is the only form DeepSeek accepts', () => {
    const patched = patchDeepseekRequest({
      model: 'm',
      messages: [
        { role: 'developer', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ],
    })
    expect(patched.messages).toEqual([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
    ])
  })
})

describe('opencode-go', () => {
  const catalog = parseOpencodeGoCatalog(fixture('opencode-go-models.json'))

  it('maps the captured catalogue', () => {
    expect(catalog.models.find(m => m.id === 'deepseek-v4.1-flash')).toEqual({
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      contextWindow: 1000000,
      maxOutput: 384000,
      input: ['text', 'image'],
      reasoning: { efforts: ['low', 'high', 'max'] },
      pricing: {
        input: 0.15,
        output: 0.6,
        cacheRead: 0.003,
        multipliers: [expect.objectContaining({ factor: 2 })],
      },
      supported: true,
      protocol: 'chat-completions',
    })
    expect(catalog.models.find(m => m.id === 'claude-haiku-5-5')).toMatchObject({ supported: false, protocol: 'messages' })
    expect(catalog.chatBaseURLs.get('deepseek-v4.1-flash')).toBe('https://opencode.ai/inference/go/openai/v1')
    expect(catalog.chatBaseURLs.has('claude-haiku-5-5')).toBe(false)
  })

  it('posts chat to the catalogue base_url and rejects unsupported protocols', async () => {
    const paths: string[] = []
    const server = createServer((req, res) => {
      paths.push(req.url!)
      if (req.url === '/zen/models') {
        const port = (server.address() as AddressInfo).port
        res.end(
          JSON.stringify({
            data: [
              { id: 'chat-model', api: { 'chat-completions': { base_url: `http://127.0.0.1:${port}/inference` } } },
              { id: 'msg-model', api: { messages: { base_url: 'unused' } } },
            ],
          }),
        )
      } else res.end('{}')
    })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    try {
      const port = (server.address() as AddressInfo).port
      const provider = createOpencodeGoProvider('go', { type: 'opencode-go', apiKey: 'k', baseURL: `http://127.0.0.1:${port}/zen` })
      const signal = new AbortController().signal
      // No listModels first: the first chat must load the catalogue to route.
      const call = await provider.chat({ model: 'go/chat-model', messages: [] }, { model: 'chat-model', signal, headers: {} })
      await call.body.cancel()
      expect(paths).toEqual(['/zen/models', '/inference/chat/completions'])
      await expect(provider.chat({ model: 'x', messages: [] }, { model: 'msg-model', signal, headers: {} })).rejects.toMatchObject({
        status: 400,
        code: 'unsupported_protocol',
      })
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it('derives a stable session id per conversation unless the client sends one', () => {
    const turn1 = { model: 'm', messages: [{ role: 'system' as const, content: 's' }, { role: 'user' as const, content: 'hi' }] }
    const turn2 = { ...turn1, messages: [...turn1.messages, { role: 'assistant' as const, content: 'yo' }, { role: 'user' as const, content: 'more' }] }
    const ctx = { model: 'm', signal: new AbortController().signal, headers: {} }
    expect(sessionId(turn2, ctx)).toBe(sessionId(turn1, ctx))
    expect(sessionId({ ...turn1, messages: [{ role: 'user', content: 'other' }] }, ctx)).not.toBe(sessionId(turn1, ctx))
    expect(sessionId(turn1, { ...ctx, headers: { 'x-session-id': 'abc' } })).toBe('abc')
  })
})

describe('openrouter', () => {
  const models = parseOpenrouterCatalog(fixture('openrouter-models.json'))

  it('maps the captured catalogue', () => {
    expect(models).toHaveLength(20)
    expect(models.find(m => m.id === 'deepseek/deepseek-v4.1-flash-1017')).toMatchObject({
      input: ['text', 'image'],
      reasoning: { efforts: ['max', 'high', 'low'] },
      supported: true,
      protocol: 'chat-completions',
    })
    const lfm = models.find(m => m.id === 'liquid/lfm-3-1.7b')
    expect(lfm).toEqual({
      id: 'liquid/lfm-3-1.7b',
      name: 'LiquidAI: LFM3-1.7B',
      contextWindow: 262144,
      maxOutput: 8192,
      input: ['text'],
      reasoning: { efforts: ['low', 'medium', 'high'] },
      pricing: { input: 0.08, output: 0.2, cacheRead: 0.02 },
      supported: true,
      protocol: 'chat-completions',
    })
    expect(models.find(m => m.id === 'google/gemini-omni-1.2-flash')?.input).toContain('image')
    expect(models.find(m => m.id === 'scaledown/summarize')?.reasoning).toBeUndefined()
  })

  it('maps reasoning_effort to reasoning.effort', () => {
    expect(patchOpenrouterRequest({ model: 'm', messages: [], reasoning_effort: 'high' })).toEqual({
      model: 'm',
      messages: [],
      reasoning: { effort: 'high' },
    })
  })
})
