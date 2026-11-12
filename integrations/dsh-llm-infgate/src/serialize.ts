/**
 * Harness request → OpenAI Chat Completions body. System and developer text
 * become `system` messages (not every upstream behind infgate accepts the
 * `developer` role); assistant reasoning replays as `reasoning_content`; tool
 * results become `tool` messages, with any images they carry following in one
 * user message after the tool-result run, since chat `tool` content is text.
 * @module dsh-llm-infgate/serialize
 */

import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, ImageBlock } from '@deepseek-ai/dsh-llm'

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ChatContentPart[] }
  | {
    role: 'assistant'
    content: string | null
    reasoning_content?: string
    tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
  }
  | { role: 'tool'; tool_call_id: string; content: string }

export interface ChatRequest {
  model: string
  messages: ChatMessage[]
  stream: true
  stream_options: { include_usage: true }
  tools?: { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }[]
  max_tokens?: number
  temperature?: number
  stop?: string[]
  reasoning_effort?: string
}

/** Retained (not offloaded) image blocks, in order. */
export function retainedImages(blocks: readonly ContentBlock[]): ImageBlock[] {
  return blocks.filter((block): block is ImageBlock => block.type === 'image' && block.offloaded !== true)
}

function text(blocks: readonly ContentBlock[]): string {
  return blocks.map(block => (block.type === 'text' ? block.text : '')).join('')
}

/**
 * Serialize one request.
 * @param options - the harness request, offloaded images already projected to text.
 * @param dataURLs - `data:` URLs for every retained image, keyed by attachment id.
 */
export function serializeRequest(options: GenerateOptions, dataURLs: ReadonlyMap<string, string>): ChatRequest {
  const imagePart = (block: ImageBlock): ChatContentPart => {
    const url = dataURLs.get(block.attachment.attachmentId)
    if (url === undefined) throw new LlmError(`infgate: no image bytes for attachment ${block.attachment.attachmentId}`, 'UNSUPPORTED_CONTENT')
    return { type: 'image_url', image_url: { url } }
  }
  const parts = (blocks: readonly ContentBlock[]): ChatContentPart[] => blocks.flatMap((block): ChatContentPart[] => {
    if (block.type === 'text') return block.text.length > 0 ? [{ type: 'text', text: block.text }] : []
    if (block.type === 'image' && block.offloaded !== true) return [imagePart(block)]
    return []
  })

  const messages: ChatMessage[] = []
  if (options.system !== undefined && options.system.length > 0) messages.push({ role: 'system', content: options.system })
  let toolImages: ChatContentPart[] = []
  const flushToolImages = (): void => {
    if (toolImages.length === 0) return
    messages.push({ role: 'user', content: toolImages })
    toolImages = []
  }

  for (const message of options.messages) {
    if (message.role !== 'tool') flushToolImages()
    switch (message.role) {
      case 'system':
      case 'developer': {
        // Tool-change blocks never reach this route: it declares the full tool list per request.
        const content = text(message.content)
        if (content.length > 0) messages.push({ role: 'system', content })
        break
      }
      case 'user': {
        const content = parts(message.content)
        if (content.length === 0) break
        messages.push({ role: 'user', content: content.every(part => part.type === 'text') ? content.map(part => part.text).join('') : content })
        break
      }
      case 'assistant': {
        let content = ''
        let reasoning = ''
        const calls: NonNullable<Extract<ChatMessage, { role: 'assistant' }>['tool_calls']> = []
        for (const block of message.content) {
          if (block.type === 'text') content += block.text
          else if (block.type === 'reasoning') reasoning += block.text
          else if (block.type === 'tool-call') {
            calls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: block.arguments || '{}' } })
          }
        }
        if (content.length === 0 && reasoning.length === 0 && calls.length === 0) break
        messages.push({
          role: 'assistant',
          content: content.length > 0 || calls.length === 0 ? content : null,
          ...reasoning.length > 0 ? { reasoning_content: reasoning } : {},
          ...calls.length > 0 ? { tool_calls: calls } : {},
        })
        break
      }
      case 'tool': {
        const images = retainedImages(message.content)
        let content = text(message.content)
        if (images.length > 0) {
          content += `${content ? '\n' : ''}[${images.length} image(s) attached in the next message]`
          toolImages.push(...images.map(imagePart))
        }
        messages.push({ role: 'tool', tool_call_id: message.toolCallId, content })
        break
      }
    }
  }
  flushToolImages()

  return {
    model: options.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...options.tools !== undefined && options.tools.length > 0
      ? {
          tools: options.tools.map(tool => ({
            type: 'function' as const,
            function: { name: tool.name, description: tool.description, parameters: tool.parameters },
          })),
        }
      : {},
    ...options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {},
    ...options.temperature !== undefined ? { temperature: options.temperature } : {},
    ...options.stop !== undefined && options.stop.length > 0 ? { stop: options.stop } : {},
    ...options.reasoningEffort !== undefined ? { reasoning_effort: options.reasoningEffort } : {},
  }
}
