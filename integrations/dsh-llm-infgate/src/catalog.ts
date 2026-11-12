/**
 * The infgate model catalogue: the last good `/v1/models` listing held in
 * memory and revalidated with `If-None-Match`, so reads never wait on the
 * network and an outage keeps the previous list.
 * @module dsh-llm-infgate/catalog
 */

import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'

/** The `/v1/models` entry fields this plugin reads. */
export interface InfgateModel {
  /** `<provider>/<upstreamId>`, or a route id defined in infgate; used verbatim as the harness model id. */
  id: string
  name?: string
  context_length?: number
  max_output_tokens?: number
  input_modalities?: ('text' | 'image')[]
  reasoning_efforts?: string[]
}

const FETCH_TIMEOUT_MS = 10_000

/** Fetch one `/v1/models` listing; `undefined` means 304 Not Modified. */
export async function fetchModels(
  baseURL: string,
  etag: string | undefined,
  signal?: AbortSignal,
): Promise<{ models: InfgateModel[]; etag?: string } | undefined> {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  const response = await fetch(`${baseURL}/models`, {
    headers: {
      accept: 'application/json',
      ...attributionHeaders(),
      ...etag !== undefined ? { 'if-none-match': etag } : {},
    },
    signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
  })
  if (response.status === 304) return undefined
  if (!response.ok) throw new Error(`infgate /v1/models returned HTTP ${response.status}`)
  const body = await response.json() as { data?: unknown }
  if (!Array.isArray(body.data)) throw new Error('infgate /v1/models returned no data array')
  const models = (body.data as InfgateModel[])
    .filter(model => typeof model?.id === 'string' && model.id.length > 0)
    // Only read fields count, so a `created` or pricing change alone is not a catalogue change.
    .map(({ id, name, context_length, max_output_tokens, input_modalities, reasoning_efforts }) => ({
      id,
      ...name !== undefined ? { name } : {},
      ...context_length !== undefined ? { context_length } : {},
      ...max_output_tokens !== undefined ? { max_output_tokens } : {},
      ...input_modalities !== undefined ? { input_modalities } : {},
      ...reasoning_efforts !== undefined ? { reasoning_efforts } : {},
    }))
  const next = response.headers.get('etag')
  return { models, ...next !== null ? { etag: next } : {} }
}

/** In-memory catalogue with coalesced, conditional refreshes. */
export class ModelCatalog {
  #models: readonly InfgateModel[] = []
  #etag: string | undefined
  #loaded = false
  #inflight: Promise<boolean> | undefined
  #generation = 0
  readonly #baseURL: () => string
  readonly #onChange: () => void
  readonly #onError: (error: unknown) => void

  constructor(baseURL: () => string, onChange: () => void, onError: (error: unknown) => void) {
    this.#baseURL = baseURL
    this.#onChange = onChange
    this.#onError = onError
  }

  /** The last good listing; empty until the first successful fetch. */
  get models(): readonly InfgateModel[] {
    return this.#models
  }

  /** Whether any fetch has succeeded since the last reset. */
  get loaded(): boolean {
    return this.#loaded
  }

  find(id: string): InfgateModel | undefined {
    return this.#models.find(model => model.id === id)
  }

  /** Forget the validator so the next refresh refetches (e.g. after a base URL change); keeps the list. */
  reset(): void {
    this.#etag = undefined
    this.#loaded = false
    this.#generation++
    this.#inflight = undefined
  }

  /** Revalidate once; concurrent callers share the request. Never rejects; resolves whether infgate answered. */
  refresh(): Promise<boolean> {
    if (this.#inflight !== undefined) return this.#inflight
    const inflight = this.#fetch().finally(() => {
      if (this.#inflight === inflight) this.#inflight = undefined
    })
    this.#inflight = inflight
    return inflight
  }

  async #fetch(): Promise<boolean> {
    const generation = this.#generation
    try {
      const result = await fetchModels(this.#baseURL(), this.#etag)
      if (generation !== this.#generation) return false
      this.#loaded = true
      if (result === undefined) return true
      this.#etag = result.etag
      if (!deepEqualJson(result.models, this.#models)) {
        this.#models = result.models
        this.#onChange()
      }
      return true
    } catch (error) {
      if (generation === this.#generation) this.#onError(error)
      return false
    }
  }
}
