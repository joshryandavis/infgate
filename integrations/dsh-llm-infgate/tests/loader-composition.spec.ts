/**
 * Real-composition guard: LlmRuntime and llm-infgate boot from a test-only
 * cordis.yml through the actual Loader + Include path, against a node:http
 * stand-in for infgate serving /v1/models and a streamed completion.
 */
import { createServer } from 'node:http'
import type { IncomingHttpHeaders, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import LlmRuntime, { attributionHeaders, BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as LlmInfgate from '../src/index.ts'

interface MockInfgate {
  baseURL: string
  models: unknown[]
  modelRequests: IncomingHttpHeaders[]
  chatRequests: { headers: IncomingHttpHeaders; body: Record<string, unknown> }[]
}

let root: string | undefined
let context: Context | undefined
let server: Server | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
  server?.closeAllConnections()
  await new Promise(resolve => server?.close(resolve) ?? resolve(undefined))
  server = undefined
  vi.unstubAllEnvs()
})

async function mockInfgate(extra: unknown[] = []): Promise<MockInfgate> {
  const mock: MockInfgate = {
    baseURL: '',
    models: [...extra,
      {
        id: 'opencode-go/deepseek-v4.1-flash',
        object: 'model',
        created: 1,
        owned_by: 'opencode-go',
        name: 'DeepSeek V4.1 Flash',
        context_length: 1_000_000,
        max_output_tokens: 384_000,
        input_modalities: ['text', 'image'],
        reasoning_efforts: ['low', 'high', 'max'],
        pricing: { input: 0.15, output: 0.6 },
      },
      { id: 'openrouter/anthropic/claude-haiku-5.5', object: 'model', created: 1, owned_by: 'openrouter', name: 'Claude Haiku 5.5', input_modalities: ['text'] },
    ],
    modelRequests: [],
    chatRequests: [],
  }
  server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      mock.modelRequests.push(req.headers)
      const etag = `"${JSON.stringify(mock.models).length}"`
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { etag }).end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', etag })
      res.end(JSON.stringify({ object: 'list', data: mock.models }))
      return
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      let raw = ''
      req.on('data', (chunk: Buffer) => { raw += chunk.toString() })
      req.on('end', () => {
        const body = JSON.parse(raw) as Record<string, unknown>
        mock.chatRequests.push({ headers: req.headers, body })
        if (body.model === 'nope') {
          res.writeHead(404, { 'content-type': 'application/json', 'x-infgate-call-id': 'call-404' })
          res.end(JSON.stringify({ error: { message: 'unknown model "nope"', type: 'invalid_request_error', code: 'model_not_found' } }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'x-infgate-call-id': 'call-123' })
        const frames = [
          { choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'hm' } }] },
          { choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: 'stop' }] },
          { choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 2 } } },
        ]
        for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`)
        res.end('data: [DONE]\n\n')
      })
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  mock.baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  return mock
}

async function loadComposition(baseURL: string): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-llm-infgate-composition-'))
  vi.stubEnv('DSH_HOME', root)
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    '- id: llm',
    "  name: 'test-llm-service'",
    '- id: llm-infgate',
    "  name: 'llm-infgate'",
    '  config:',
    '    baseURL: ' + JSON.stringify(baseURL),
    '    maxTokens: 8192',
    '',
  ].join('\n'))

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['test-llm-service', LlmRuntime],
    ['llm-infgate', LlmInfgate],
  ])
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error('unexpected Loader import: ' + specifier)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  return ctx
}

describe('llm-infgate real dynamic composition', () => {
  it('lists the infgate catalogue and streams a round trip', async () => {
    const mock = await mockInfgate()
    const ctx = await loadComposition(mock.baseURL)

    expect(ctx.llm.listProviders()).toContainEqual({ id: 'infgate', name: 'infgate' })
    expect(ctx.llm.listConfigurableProviders().find(entry => entry.provider === 'infgate')).toMatchObject({
      settingsNs: 'llm-infgate',
      defaultBaseURL: mock.baseURL,
    })
    const models = await ctx.llm.listModels('infgate')
    expect(models.map(model => model.id)).toEqual(['opencode-go/deepseek-v4.1-flash', 'openrouter/anthropic/claude-haiku-5.5'])

    const info = await ctx.llm.resolveModelInfo('infgate', 'opencode-go/deepseek-v4.1-flash')
    expect(info).toMatchObject({
      context: { contextWindow: 1_000_000 },
      defaultMaxTokens: 8192,
      inputModalities: ['text', 'image'],
      reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
    })
    expect((await ctx.llm.resolveModelInfo('infgate', 'openrouter/anthropic/claude-haiku-5.5')).reasoning).toBeUndefined()

    const assembler = new BlockAssembler()
    for await (const chunk of ctx.llm.stream({
      provider: 'infgate',
      model: 'opencode-go/deepseek-v4.1-flash',
      reasoningEffort: 'high' as never,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
    })) assembler.push(chunk)

    expect(assembler.blocks()).toEqual([{ type: 'reasoning', text: 'hm' }, { type: 'text', text: 'hello' }])
    expect(assembler.usage).toEqual({ inputTokens: 10, outputTokens: 3, totalTokens: 15, cacheReadTokens: 2 })
    expect(assembler.finish).toEqual({ kind: 'stop' })
    const request = mock.chatRequests[0]!
    expect(request.headers['user-agent']).toBe(attributionHeaders()['user-agent'])
    expect(request.body).toMatchObject({
      model: 'opencode-go/deepseek-v4.1-flash',
      stream: true,
      stream_options: { include_usage: true },
      reasoning_effort: 'high',
      max_tokens: 8192,
      messages: [{ role: 'user', content: 'hi' }],
    })
  })

  it('labels same-named models with their infgate provider', async () => {
    const flash = { object: 'model', created: 1, name: 'deepseek-flash', input_modalities: ['text'] }
    const mock = await mockInfgate([
      { ...flash, id: 'deepseek/deepseek-flash', owned_by: 'deepseek' },
      { ...flash, id: 'deepseek-2/deepseek-flash', owned_by: 'deepseek-2' },
    ])
    const ctx = await loadComposition(mock.baseURL)

    const names = (await ctx.llm.listModels('infgate')).map(model => model.name)
    expect(names).toContain('deepseek · deepseek-flash')
    expect(names).toContain('deepseek-2 · deepseek-flash')
    // A model infgate no longer lists still shows which upstream it belongs to.
    expect((await ctx.llm.resolveModelInfo('infgate', 'deepseek-2/deepseek-flash-outdated')).name)
      .toBe('deepseek-2 · deepseek-flash-outdated')
  })

  it('revalidates with the ETag and announces a changed catalogue', async () => {
    const mock = await mockInfgate()
    const ctx = await loadComposition(mock.baseURL)
    await ctx.llm.listModels('infgate')
    const updated = vi.fn()
    ctx.on('llm/adapters-updated', updated)

    // Unchanged listing: conditional request, 304, no announcement.
    await ctx.llm.discoverModels('llm-infgate', { provider: 'infgate' })
    expect(mock.modelRequests.at(-1)?.['if-none-match']).toBeDefined()
    expect(updated).not.toHaveBeenCalled()

    mock.models.push({ id: 'openrouter/deepseek/deepseek-v4.1-flash-1017', object: 'model', created: 2, owned_by: 'openrouter', input_modalities: ['text'] })
    await ctx.llm.discoverModels('llm-infgate', { provider: 'infgate' })
    expect(updated).toHaveBeenCalled()
    expect((await ctx.llm.listModels('infgate')).map(model => model.id)).toContain('openrouter/deepseek/deepseek-v4.1-flash-1017')
  })

  it('maps a pre-stream HTTP error with status and request id', async () => {
    const mock = await mockInfgate()
    const ctx = await loadComposition(mock.baseURL)
    const assembler = new BlockAssembler()
    for await (const chunk of ctx.llm.stream({ provider: 'infgate', model: 'nope', messages: [] })) assembler.push(chunk)
    expect(assembler.finish).toMatchObject({ kind: 'error', failure: { status: 404, code: 'MODEL_NOT_FOUND', requestId: 'call-404' } })
  })
})
