import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUserMessage, IMAGE_OFFLOAD_REQUIRED_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { AttachmentId, AttachmentStore, ImageAttachmentRef, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import { InfgateAdapter } from '../src/adapter.ts'
import type { InfgateConnection } from '../src/adapter.ts'

const connection: InfgateConnection = { baseURL: 'http://infgate.test/v1', streamIdleTimeoutMs: 1000, retryPolicy: {} as InfgateConnection['retryPolicy'] }

const shot = (bytes: number): ImageAttachmentRef => ({
  attachmentId: 'sha256:' + 'a'.repeat(64) as AttachmentId,
  mediaType: 'image/png',
  bytes,
  width: 4096,
  height: 2048,
})

/** An attachment store whose one image re-encodes to `bytes`, recording the target it was asked for. */
function store(bytes: number, target: { calls: unknown[] }): AttachmentStore {
  return {
    readImageRequest: async (_ref: ImageAttachmentRef, request: unknown) => {
      target.calls.push(request)
      return { mediaType: 'image/png', data: new Uint8Array(bytes), bytes } as RequestImageAttachment
    },
  } as unknown as AttachmentStore
}

const sse = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'

function options(image: ImageAttachmentRef): GenerateOptions {
  return {
    provider: 'infgate',
    model: 'auto',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'what is this?' }, { type: 'image', attachment: image }], source: { kind: 'user' } })],
  }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('InfgateAdapter images', () => {
  it('sends a re-encoded data URL at the request budget', async () => {
    const target = { calls: [] as unknown[] }
    const adapter = new InfgateAdapter({ connection: () => connection, catalog: { models: [], find: () => undefined } as never, resolveAttachments: () => store(4, target) })
    let body: { messages: { content: unknown }[] } | undefined
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      body = JSON.parse(init.body)
      return new Response(sse, { status: 200 })
    })
    const chunks = []
    for await (const chunk of adapter.stream(options(shot(9000)))) chunks.push(chunk)
    expect(target.calls).toEqual([{ width: 2896, height: 1448, maxBytes: 1024 * 1024 }])
    expect(body?.messages[0]?.content).toEqual([
      { type: 'text', text: 'what is this?' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.alloc(4).toString('base64')}` } },
    ])
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('asks for an offload instead of sending an over-budget request', async () => {
    const target = { calls: [] as unknown[] }
    const adapter = new InfgateAdapter({ connection: () => connection, catalog: { models: [], find: () => undefined } as never, resolveAttachments: () => store(16 * 1024 * 1024, target) })
    vi.stubGlobal('fetch', async () => { throw new Error('must not send') })
    const error = await adapter.stream(options(shot(16 * 1024 * 1024)))[Symbol.asyncIterator]().next().catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).code).toBe(IMAGE_OFFLOAD_REQUIRED_CODE)
    expect((error as LlmError).failure).toMatchObject({ code: IMAGE_OFFLOAD_REQUIRED_CODE, offloadImages: 1 })
  })
})
