/**
 * `InfgateAdapter`: one provider route over infgate's OpenAI-compatible
 * endpoint. Connection facts are read once per operation through a thunk;
 * the model catalogue is the plugin-owned {@link ModelCatalog}.
 * @module dsh-llm-infgate/adapter
 */

import {
  attributionHeaders,
  contentHasImage,
  IMAGE_OFFLOAD_REQUIRED_CODE,
  LlmAdapter,
  LlmError,
  offloadedImageText,
  projectOffloadedImages,
  ReasoningEffortId,
  requiredImageOffload,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmModelReasoningInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  ModelModality,
  RequestMessage,
  ResolvedRetryPolicy,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { requestImageDimensions } from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout'
import type { InfgateModel, ModelCatalog } from './catalog.ts'
import { httpError, requestIdOf } from './errors.ts'
import { retainedImages, serializeRequest } from './serialize.ts'
import { sseData, translate } from './translate.ts'

export const PROVIDER = 'infgate'
export const DISPLAY_NAME = 'infgate'
export const DEFAULT_BASE_URL = 'http://127.0.0.1:8484/v1'
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000

const IDLE_TIMEOUT_CODE = 'LLM_STREAM_IDLE_TIMEOUT'

/**
 * Image request budget, matching pi-ai's defaults: each image is re-encoded for
 * the request, and a session whose images outgrow the total is asked to offload
 * its oldest ones instead of sending an ever-larger body.
 */
const IMAGE_MAX_PIXELS = 2048 * 2048
const IMAGE_MAX_BYTES = 1024 * 1024
const REQUEST_IMAGE_MAX_BYTES = 20 * 1024 * 1024
const REQUEST_IMAGE_MAX_COUNT = 50
const REQUEST_IMAGE_COUNT_QUANTUM = 10

/** Validated connection facts for one operation. */
export interface InfgateConnection {
  /** Base URL without a trailing slash. */
  baseURL: string
  /** Upper bound on the per-request output cap; also the default when infgate lists none. */
  maxTokens?: number
  streamIdleTimeoutMs: number
  retryPolicy: ResolvedRetryPolicy
}

export interface InfgateAdapterOptions {
  connection: () => InfgateConnection
  catalog: ModelCatalog
  resolveAttachments: () => AttachmentStore | undefined
}

function modalities(model: InfgateModel | undefined): ModelModality[] {
  const listed = model?.input_modalities?.filter(item => item === 'text' || item === 'image') ?? []
  return listed.length > 0 ? [...new Set(listed)] : ['text']
}

/** The part of an infgate id after the `<provider>/` prefix. */
function upstreamId(id: string): string {
  const slash = id.indexOf('/')
  return slash < 0 ? id : id.slice(slash + 1)
}

/**
 * `<provider> · <name>`: the picker lists every infgate model under one
 * provider heading, so the label has to carry the upstream that keeps
 * `deepseek` and `deepseek-2` apart.
 */
function modelLabel(id: string, name: string): string {
  const slash = id.indexOf('/')
  return slash < 0 ? name : `${id.slice(0, slash)} · ${name}`
}

function modelInfo(provider: string, model: InfgateModel): LlmModelInfo {
  return {
    provider,
    id: model.id,
    name: modelLabel(model.id, model.name ?? model.id),
    inputModalities: modalities(model),
  }
}

function positive(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function reasoningInfo(model: InfgateModel | undefined): LlmModelReasoningInfo | undefined {
  const efforts = [...new Set(model?.reasoning_efforts?.filter(effort => typeof effort === 'string' && effort.length > 0) ?? [])]
  if (efforts.length === 0) return undefined
  return { efforts: efforts.map(effort => ({ id: ReasoningEffortId(effort), name: effort })) }
}

export class InfgateAdapter extends LlmAdapter {
  readonly #options: InfgateAdapterOptions

  constructor(options: InfgateAdapterOptions) {
    super()
    this.#options = options
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: DISPLAY_NAME }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return this.#options.connection().retryPolicy
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const { catalog } = this.#options
    // Stale-while-revalidate: only the very first read waits for infgate.
    if (catalog.loaded) void catalog.refresh()
    else await catalog.refresh()
    return catalog.models.map(model => modelInfo(provider, model))
  }

  override resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const entry = this.#options.catalog.find(model)
    const cap = this.#options.connection().maxTokens
    const listed = positive(entry?.max_output_tokens)
    const defaultMaxTokens = listed !== undefined && cap !== undefined ? Math.min(listed, cap) : listed ?? cap
    const contextWindow = positive(entry?.context_length)
    const reasoning = reasoningInfo(entry)
    return Promise.resolve({
      ...entry === undefined
        ? { provider, id: model, name: modelLabel(model, upstreamId(model)), inputModalities: ['text' as const] }
        : modelInfo(provider, entry),
      ...contextWindow !== undefined ? { context: { contextWindow } } : {},
      ...defaultMaxTokens !== undefined ? { defaultMaxTokens } : {},
      ...reasoning !== undefined ? { reasoning } : {},
    })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const connection = this.#options.connection()
    const consumer = new AbortController()
    const upstream = options.signal === undefined ? consumer.signal : AbortSignal.any([options.signal, consumer.signal])
    using watchdog = idleWatchdog(upstream, connection.streamIdleTimeoutMs, IDLE_TIMEOUT_CODE)
    const iterator = this.#request(options, connection, watchdog.signal)[Symbol.asyncIterator]()
    let exhausted = false
    try {
      while (true) {
        const result = await watchdog.next(iterator)
        if (result.done) {
          exhausted = true
          return
        }
        yield result.value
      }
    } catch (error: unknown) {
      if (timeoutOf(watchdog.signal, IDLE_TIMEOUT_CODE) !== undefined) {
        throw new LlmError(`infgate stream idle timeout after ${connection.streamIdleTimeoutMs}ms`, 'TIMEOUT', { cause: error })
      }
      if (options.signal?.aborted) throw new LlmError('infgate request aborted by caller', 'ABORTED', { cause: error })
      if (error instanceof LlmError) throw error
      throw new LlmError(`infgate request failed: ${error instanceof Error ? error.message : String(error)}`, 'TRANSPORT', { cause: error })
    } finally {
      consumer.abort('infgate stream consumer stopped')
      if (!exhausted && iterator.return !== undefined) {
        // The abort above ends the transport; the generator's return can only echo it.
        iterator.return(undefined).catch(() => {})
      }
    }
  }

  /**
   * One `data:` URL per retained image, after re-encoding each to the request
   * budget. A request over the total budget throws `IMAGE_OFFLOAD_REQUIRED`
   * with the count to offload, which the harness's image-offload compaction
   * applies before this route is asked again.
   */
  async #imageURLs(messages: readonly RequestMessage[], signal: AbortSignal): Promise<Map<string, string>> {
    const urls = new Map<string, string>()
    if (!messages.some(message => contentHasImage(message.content))) return urls
    const attachments = this.#options.resolveAttachments()
    if (attachments === undefined) {
      throw new LlmError('infgate image input requires the attachment service', 'UNSUPPORTED_CONTENT')
    }
    const prepared = new Map<string, RequestImageAttachment>()
    for (const message of messages) {
      for (const block of retainedImages(message.content)) {
        const id = block.attachment.attachmentId
        if (prepared.has(id)) continue
        const { width, height } = requestImageDimensions(block.attachment.width, block.attachment.height, IMAGE_MAX_PIXELS)
        prepared.set(id, await attachments.readImageRequest(block.attachment, { width, height, maxBytes: IMAGE_MAX_BYTES }, signal))
      }
    }
    const offload = requiredImageOffload(messages, {
      representation: 'base64',
      maxBytes: REQUEST_IMAGE_MAX_BYTES,
      maxImages: REQUEST_IMAGE_MAX_COUNT,
      countQuantum: REQUEST_IMAGE_COUNT_QUANTUM,
    }, block => prepared.get(block.attachment.attachmentId)?.bytes ?? 0)
    if (offload > 0) {
      throw new LlmError(`infgate image request is over budget; offload ${offload} older image(s) first`, IMAGE_OFFLOAD_REQUIRED_CODE, { offloadImages: offload })
    }
    for (const [id, image] of prepared) {
      urls.set(id, `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`)
    }
    return urls
  }

  async * #request(options: GenerateOptions, connection: InfgateConnection, signal: AbortSignal): AsyncGenerator<StreamChunk> {
    const messages = [...projectOffloadedImages(options.messages, ref => offloadedImageText(ref))]
    const dataURLs = await this.#imageURLs(messages, signal)
    const body = serializeRequest({ ...options, messages }, dataURLs)

    const response = await fetch(`${connection.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        // Lets infgate pin a conversation to one upstream route (and its prompt cache).
        ...(options.sessionId !== undefined ? { 'x-session-id': options.sessionId } : {}),
        ...attributionHeaders(),
      },
      body: JSON.stringify(body),
      signal,
    })
    if (!response.ok) throw await httpError(response)
    if (response.body === null) throw new LlmError('infgate returned no response body', 'EMPTY_RESPONSE')
    yield* translate(sseData(response.body), requestIdOf(response.headers))
  }
}
