/**
 * OpenAI Chat Completions SSE → harness StreamChunks. Reasoning and text are
 * sequential blocks (a change of kind closes the open one); tool calls are
 * one block per wire `index` and close at the end. Usage and the finish
 * reason are emitted after the stream ends, because the usage frame follows
 * the frame carrying `finish_reason`.
 * @module dsh-llm-infgate/translate
 */

import { EMPTY_RESPONSE_CODE, LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, FinishReason, ProviderRequestId, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { errorCode } from './errors.ts'

/** The subset of one streamed `chat.completion.chunk` this adapter reads. */
export interface ChatChunk {
  choices?: {
    delta?: {
      content?: string | null
      reasoning_content?: string | null
      reasoning?: string | null
      tool_calls?: {
        index: number
        id?: string
        function?: { name?: string; arguments?: string }
      }[]
    }
    finish_reason?: string | null
  }[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    prompt_tokens_details?: { cached_tokens?: number }
    completion_tokens_details?: { reasoning_tokens?: number }
  } | null
  error?: { message?: string; type?: string; code?: string | number | null }
}

/** Split an SSE byte stream into `data:` payloads; `[DONE]` is passed through. */
export async function* sseData(body: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let buffer = ''
  let data: string[] = []
  const lines = function* (text: string): Generator<string> {
    for (const raw of text.split('\n')) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (line === '') {
        if (data.length > 0) yield data.join('\n')
        data = []
      } else if (line.startsWith('data:')) {
        data.push(line.slice(line.startsWith('data: ') ? 6 : 5))
      }
    }
  }
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true })
    const end = buffer.lastIndexOf('\n')
    if (end < 0) continue
    yield* lines(buffer.slice(0, end))
    buffer = buffer.slice(end + 1)
  }
  yield* lines(buffer + decoder.decode() + '\n')
}

interface OpenBlock {
  index: number
  kind: 'text' | 'reasoning' | 'tool-call'
  text: string
  id?: string
  name?: string
}

function finalBlock(block: OpenBlock): ContentBlock {
  switch (block.kind) {
    case 'text': return { type: 'text', text: block.text }
    case 'reasoning': return { type: 'reasoning', text: block.text }
    case 'tool-call': return {
      type: 'tool-call',
      id: ToolCallId(block.id ?? ''),
      name: block.name ?? '',
      arguments: block.text,
    }
  }
}

function toUsage(usage: NonNullable<ChatChunk['usage']>): TokenUsage {
  const prompt = usage.prompt_tokens ?? 0
  const output = usage.completion_tokens ?? 0
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0
  const reasoning = usage.completion_tokens_details?.reasoning_tokens
  return {
    // TokenUsage counts are disjoint: cached input is reported separately.
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: output,
    totalTokens: usage.total_tokens ?? prompt + output,
    ...cached > 0 ? { cacheReadTokens: cached } : {},
    ...reasoning !== undefined ? { reasoningTokens: reasoning } : {},
  }
}

/**
 * Translate parsed SSE payloads into harness chunks.
 * @param payloads - `data:` payloads in wire order.
 * @param requestId - the infgate call id, attached to mid-stream failures.
 * @returns the harness chunk stream, ending with usage (when sent) and finish.
 */
export async function* translate(payloads: AsyncIterable<string>, requestId?: ProviderRequestId): AsyncGenerator<StreamChunk> {
  const facts = requestId !== undefined ? { requestId } : {}
  let nextIndex = 0
  let current: OpenBlock | undefined
  const tools = new Map<number, OpenBlock>()
  let usage: TokenUsage | undefined
  let wireFinish: string | undefined
  let done = false
  let sawContent = false

  function* closeCurrent(): Generator<StreamChunk> {
    if (current === undefined) return
    yield { type: 'block-end', index: current.index, block: finalBlock(current) }
    current = undefined
  }
  function* append(kind: 'text' | 'reasoning', text: string): Generator<StreamChunk> {
    if (text.length === 0) return
    sawContent = true
    if (current?.kind !== kind) {
      yield* closeCurrent()
      current = { index: nextIndex++, kind, text: '' }
      yield { type: 'block-start', index: current.index, blockType: kind }
    }
    current.text += text
    yield kind === 'text'
      ? { type: 'text-delta', index: current.index, text }
      : { type: 'reasoning-delta', index: current.index, text }
  }

  for await (const payload of payloads) {
    if (payload === '[DONE]') {
      done = true
      break
    }
    let chunk: ChatChunk
    try {
      chunk = JSON.parse(payload) as ChatChunk
    } catch (error) {
      throw new LlmError('infgate sent a malformed stream frame', 'MALFORMED_RESPONSE', { ...facts, cause: error })
    }
    if (chunk.error !== undefined) {
      const message = chunk.error.message ?? 'unknown error'
      throw new LlmError(`infgate stream error: ${message}`, errorCode(undefined, chunk.error.type, message), facts)
    }
    if (chunk.usage) usage = toUsage(chunk.usage)
    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta
      if (delta !== undefined) {
        // Upstreams spell reasoning either way; at most one is set per frame.
        yield* append('reasoning', delta.reasoning_content ?? delta.reasoning ?? '')
        yield* append('text', delta.content ?? '')
        for (const call of delta.tool_calls ?? []) {
          sawContent = true
          let block = tools.get(call.index)
          if (block === undefined) {
            yield* closeCurrent()
            block = {
              index: nextIndex++,
              kind: 'tool-call',
              text: '',
              id: call.id ?? `call_${call.index}`,
              ...call.function?.name !== undefined ? { name: call.function.name } : {},
            }
            tools.set(call.index, block)
            yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
          } else if (block.name === undefined && call.function?.name !== undefined) {
            block.name = call.function.name
          }
          const argumentsDelta = call.function?.arguments ?? ''
          block.text += argumentsDelta
          yield {
            type: 'tool-call-delta',
            index: block.index,
            id: ToolCallId(block.id ?? ''),
            ...block.name !== undefined ? { name: block.name } : {},
            argumentsDelta,
          }
        }
      }
      if (choice.finish_reason) wireFinish = choice.finish_reason
    }
  }

  if (!done && wireFinish === undefined) {
    throw new LlmError('infgate stream ended before completion', 'TRANSPORT', facts)
  }
  yield* closeCurrent()
  for (const block of tools.values()) yield { type: 'block-end', index: block.index, block: finalBlock(block) }
  if (usage !== undefined) yield { type: 'usage', usage }
  yield { type: 'finish', reason: finishReason(wireFinish, tools.size > 0, sawContent) }
}

function finishReason(wire: string | undefined, hasTools: boolean, sawContent: boolean): FinishReason {
  if (wire === 'length') return { kind: 'max-tokens' }
  if (wire === 'content_filter') {
    return { kind: 'error', failure: { message: 'response blocked by the provider content filter', code: 'CONTENT_FILTER' } }
  }
  if (!sawContent) {
    return { kind: 'error', failure: { message: 'model returned a completed response with no content', code: EMPTY_RESPONSE_CODE } }
  }
  return hasTools || wire === 'tool_calls' ? { kind: 'tool-calls' } : { kind: 'stop' }
}
