import { describe, expect, it } from 'vitest'
import { BlockAssembler, LlmError } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { sseData, translate } from '../src/translate.ts'

function sse(...frames: unknown[]): string {
  return frames.map(frame => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`).join('')
}

/** Feed the SSE text in awkward 7-byte slices to exercise frame reassembly. */
async function* bytes(text: string): AsyncGenerator<Uint8Array> {
  const encoded = new TextEncoder().encode(text)
  for (let at = 0; at < encoded.length; at += 7) yield encoded.slice(at, at + 7)
}

async function run(text: string): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of translate(sseData(bytes(text)))) chunks.push(chunk)
  return chunks
}

function assemble(chunks: StreamChunk[]): BlockAssembler {
  const assembler = new BlockAssembler()
  for (const chunk of chunks) assembler.push(chunk)
  return assembler
}

const delta = (value: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta: value, finish_reason: finish }] })

describe('translate', () => {
  it('splits both reasoning spellings and text into ordered blocks with usage', async () => {
    const chunks = await run(sse(
      delta({ role: 'assistant', reasoning_content: 'think ' }),
      delta({ reasoning: 'more' }),
      delta({ content: 'hel' }),
      delta({ content: 'lo' }, 'stop'),
      {
        choices: [],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
          prompt_tokens_details: { cached_tokens: 60 },
          completion_tokens_details: { reasoning_tokens: 8 },
          estimated: true,
          cost: 0.01,
        },
      },
      '[DONE]',
    ))
    const assembler = assemble(chunks)
    expect(assembler.blocks()).toEqual([
      { type: 'reasoning', text: 'think more' },
      { type: 'text', text: 'hello' },
    ])
    expect(assembler.usage).toEqual({ inputTokens: 40, outputTokens: 20, totalTokens: 120, cacheReadTokens: 60, reasoningTokens: 8 })
    expect(assembler.finish).toEqual({ kind: 'stop' })
    // Usage precedes finish and nothing follows it.
    expect(chunks.slice(-2).map(chunk => chunk.type)).toEqual(['usage', 'finish'])
  })

  it('assembles interleaved indexed tool-call deltas', async () => {
    const chunks = await run(sse(
      delta({ content: 'running' }),
      delta({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read', arguments: '' } }] }),
      delta({ tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'grep', arguments: '{"q":' } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '{"path":"a"}' } }] }),
      delta({ tool_calls: [{ index: 1, function: { arguments: '"x"}' } }] }, 'tool_calls'),
      '[DONE]',
    ))
    const assembler = assemble(chunks)
    expect(assembler.blocks()).toEqual([
      { type: 'text', text: 'running' },
      { type: 'tool-call', id: 'call_a', name: 'read', arguments: '{"path":"a"}' },
      { type: 'tool-call', id: 'call_b', name: 'grep', arguments: '{"q":"x"}' },
    ])
    expect(assembler.finish).toEqual({ kind: 'tool-calls' })
  })

  it('maps length to max-tokens', async () => {
    const assembler = assemble(await run(sse(delta({ content: 'cut' }, 'length'), '[DONE]')))
    expect(assembler.finish).toEqual({ kind: 'max-tokens' })
  })

  it('throws a classified LlmError on a mid-stream error frame', async () => {
    const error = await run(sse(
      delta({ content: 'partial' }),
      { error: { message: 'upstream overloaded', type: 'rate_limit_error', code: null } },
    )).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).failure.code).toBe('RATE_LIMIT')
    expect((error as LlmError).message).toContain('upstream overloaded')
  })

  it('treats a stream cut before any finish as a transport failure', async () => {
    const error = await run(sse(delta({ content: 'partial' }))).catch((caught: unknown) => caught)
    expect((error as LlmError).failure.code).toBe('TRANSPORT')
  })
})
