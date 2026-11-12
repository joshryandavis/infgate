import { describe, expect, it } from 'vitest'
import {
  createAssistantMessage,
  createDeveloperMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { AttachmentId, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { serializeRequest } from '../src/serialize.ts'

const image = (id: string): ImageAttachmentRef => ({
  attachmentId: `sha256:${id.repeat(64)}` as AttachmentId,
  mediaType: 'image/png',
  bytes: 3,
  width: 1,
  height: 1,
})

describe('serializeRequest', () => {
  it('serializes every role, tools, images and reasoning replay', () => {
    const shot = image('a')
    const toolShot = image('b')
    const options: GenerateOptions = {
      provider: 'infgate',
      model: 'openrouter/anthropic/claude-sonnet-4.6',
      reasoningEffort: 'high' as GenerateOptions['reasoningEffort'] & string,
      maxTokens: 1024,
      tools: [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
      messages: [
        createSystemMessage('You are terse.'),
        createUserMessage({ content: [{ type: 'text', text: 'what is this?' }, { type: 'image', attachment: shot }], source: { kind: 'user' } }),
        createAssistantMessage({
          content: [
            { type: 'reasoning', text: 'look at the file' },
            { type: 'text', text: 'Reading.' },
            { type: 'tool-call', id: ToolCallId('call_1'), name: 'read', arguments: '{"path":"a.png"}' },
          ],
          source: { provider: 'infgate', model: 'openrouter/anthropic/claude-sonnet-4.6' },
        }),
        createToolResultMessage({ callId: ToolCallId('call_1'), content: [{ type: 'text', text: 'binary' }, { type: 'image', attachment: toolShot }], isError: false }),
        createDeveloperMessage({ content: [{ type: 'text', text: 'Be careful.' }], source: { kind: 'user' } }),
        createUserMessage({ content: [{ type: 'text', text: 'go on' }], source: { kind: 'user' } }),
      ],
    }
    const urls = new Map([
      [shot.attachmentId as string, 'data:image/png;base64,AAAA'],
      [toolShot.attachmentId as string, 'data:image/png;base64,BBBB'],
    ])
    expect(serializeRequest(options, urls)).toEqual({
      model: 'openrouter/anthropic/claude-sonnet-4.6',
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 1024,
      reasoning_effort: 'high',
      tools: [{ type: 'function', function: { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }],
      messages: [
        { role: 'system', content: 'You are terse.' },
        { role: 'user', content: [{ type: 'text', text: 'what is this?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
        {
          role: 'assistant',
          content: 'Reading.',
          reasoning_content: 'look at the file',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"a.png"}' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'binary\n[1 image(s) attached in the next message]' },
        { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } }] },
        { role: 'system', content: 'Be careful.' },
        { role: 'user', content: 'go on' },
      ],
    })
  })
})
