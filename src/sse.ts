/**
 * SSE framing and the OpenAI stream accumulator. The accumulator rebuilds one
 * chat.completion from streamed chunks so the call record holds the final
 * response rather than raw frames.
 */

const encoder = new TextEncoder()

/** Encode one OpenAI SSE data frame. */
export function sseData(value: unknown): Uint8Array {
  return encoder.encode(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`)
}

export const SSE_DONE = encoder.encode('data: [DONE]\n\n')

/** Incremental SSE parser: feed bytes, receive each event's `data` payload. */
export class SseParser {
  #buffer = ''
  readonly #decoder = new TextDecoder()

  push(bytes: Uint8Array): string[] {
    this.#buffer += this.#decoder.decode(bytes, { stream: true })
    return this.#drain(false)
  }

  end(): string[] {
    this.#buffer += this.#decoder.decode()
    return this.#drain(true)
  }

  #drain(final: boolean): string[] {
    const out: string[] = []
    const events = this.#buffer.replace(/\r\n?/g, '\n').split('\n\n')
    this.#buffer = final ? '' : (events.pop() ?? '')
    for (const event of events) {
      const data = event
        .split('\n')
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(line.startsWith('data: ') ? 6 : 5))
      if (data.length) out.push(data.join('\n'))
    }
    return out
  }
}

interface ToolCallAcc {
  id?: string
  type: 'function'
  function: { name: string; arguments: string }
}

interface ChoiceAcc {
  index: number
  message: { role: string; content: string | null; reasoning_content?: string; tool_calls?: ToolCallAcc[] }
  finish_reason: string | null
}

/** Rebuilds a chat.completion from OpenAI stream chunks. */
export class StreamAccumulator {
  id: string | undefined
  model: string | undefined
  created: number | undefined
  usage: Record<string, unknown> | undefined
  error: unknown
  readonly #choices = new Map<number, ChoiceAcc>()
  /** Extra top-level chunk fields (e.g. OpenRouter `provider`), last value wins. */
  readonly #extra: Record<string, unknown> = {}

  /** Feed one parsed chunk; returns false for non-JSON data such as [DONE]. */
  pushData(data: string): boolean {
    if (data === '[DONE]') return false
    let chunk: Record<string, unknown>
    try {
      chunk = JSON.parse(data) as Record<string, unknown>
    } catch {
      return false
    }
    this.push(chunk)
    return true
  }

  push(chunk: Record<string, unknown>): void {
    if (chunk.error !== undefined) this.error = chunk.error
    if (typeof chunk.id === 'string') this.id ??= chunk.id
    if (typeof chunk.model === 'string') this.model = chunk.model
    if (typeof chunk.created === 'number') this.created ??= chunk.created
    if (chunk.usage && typeof chunk.usage === 'object') this.usage = chunk.usage as Record<string, unknown>
    for (const [key, value] of Object.entries(chunk)) {
      if (!['id', 'object', 'model', 'created', 'choices', 'usage', 'error'].includes(key)) this.#extra[key] = value
    }
    for (const raw of (chunk.choices as Array<Record<string, unknown>> | undefined) ?? []) {
      const index = typeof raw.index === 'number' ? raw.index : 0
      let choice = this.#choices.get(index)
      if (!choice) {
        choice = { index, message: { role: 'assistant', content: null }, finish_reason: null }
        this.#choices.set(index, choice)
      }
      if (typeof raw.finish_reason === 'string') choice.finish_reason = raw.finish_reason
      const delta = (raw.delta ?? {}) as Record<string, unknown>
      if (typeof delta.role === 'string') choice.message.role = delta.role
      if (typeof delta.content === 'string') choice.message.content = (choice.message.content ?? '') + delta.content
      const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : delta.reasoning
      if (typeof reasoning === 'string') choice.message.reasoning_content = (choice.message.reasoning_content ?? '') + reasoning
      for (const tc of (delta.tool_calls as Array<Record<string, unknown>> | undefined) ?? []) {
        const calls = (choice.message.tool_calls ??= [])
        const at = typeof tc.index === 'number' ? tc.index : calls.length
        const call = (calls[at] ??= { type: 'function', function: { name: '', arguments: '' } })
        if (typeof tc.id === 'string') call.id = tc.id
        const fn = (tc.function ?? {}) as Record<string, unknown>
        if (typeof fn.name === 'string') call.function.name += fn.name
        if (typeof fn.arguments === 'string') call.function.arguments += fn.arguments
      }
    }
  }

  /** True once a choice reported a finish reason: the response the client asked for is complete. */
  get finished(): boolean {
    for (const choice of this.#choices.values()) if (choice.finish_reason !== null) return true
    return false
  }

  /** The assembled chat.completion. */
  result(): Record<string, unknown> {
    return {
      id: this.id,
      object: 'chat.completion',
      created: this.created,
      model: this.model,
      choices: [...this.#choices.values()].sort((a, b) => a.index - b.index),
      ...(this.usage ? { usage: this.usage } : {}),
      ...this.#extra,
    }
  }
}
