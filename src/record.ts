import { appendFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { privateDir } from './config.ts'
import type { Blobs } from './blobs.ts'
import type { Usage } from './providers/types.ts'

/** One call record: a JSONL line plus its stats row. */
export interface CallRecord {
  id: string
  ts: number
  provider: string
  model: string
  /** Conversation id from the client's `x-session-id` header, when it sends one. */
  sessionId?: string
  stream: boolean
  /** Request headers as received (lower-case names), with secret values redacted. */
  client: { headers: Record<string, string | string[]> }
  request: unknown
  upstream?: { url: string; body: unknown }
  response?: unknown
  status: number
  error?: unknown
  usage?: Usage
  costUsd?: number
  timing: { ttftMs?: number; totalMs: number }
  upstreamRequestId?: string
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** Swap a chat body's messages and tools for blob ids. Ids already in place are left alone. */
function encodeBody(value: unknown, blobs: Blobs): unknown {
  if (!isObject(value)) return value
  const body = { ...value }
  if (Array.isArray(body.messages)) {
    body.messages = body.messages.map(message => (isObject(message) ? blobs.put(message) : message))
  }
  if (Array.isArray(body.tools) && body.tools.length) body.tools = blobs.put(body.tools)
  return body
}

/** The inverse: ids back to the values they stand for. A body without ids is returned as it is. */
function decodeBody(value: unknown, blobs: Blobs): unknown {
  if (!isObject(value)) return value
  const body = { ...value }
  const resolve = (entry: unknown) => (typeof entry === 'string' ? (blobs.get(entry) ?? entry) : entry)
  if (Array.isArray(body.messages)) body.messages = body.messages.map(resolve)
  if (typeof body.tools === 'string') body.tools = resolve(body.tools)
  return body
}

/**
 * Store the parts of a call that repeat — the message history the client sends again on
 * every turn, and the tool definitions — once each, as blob ids.
 */
export function encodeCall(record: CallRecord, blobs: Blobs): CallRecord {
  const encoded: CallRecord = { ...record, request: encodeBody(record.request, blobs) }
  if (record.upstream) encoded.upstream = { url: record.upstream.url, body: encodeBody(record.upstream.body, blobs) }
  return encoded
}

/** Resolve the ids in a stored record, so a reader sees the call as it was sent. */
export function decodeCall(record: unknown, blobs: Blobs): unknown {
  if (!isObject(record)) return record
  const decoded: Record<string, unknown> = { ...record, request: decodeBody(record.request, blobs) }
  if (isObject(record.upstream)) decoded.upstream = { ...record.upstream, body: decodeBody(record.upstream.body, blobs) }
  return decoded
}

export class Recorder {
  readonly #dir: string
  readonly #blobs: Blobs
  readonly #insert: StatementSync

  constructor(db: DatabaseSync, callsDir: string, blobs: Blobs) {
    this.#dir = callsDir
    this.#blobs = blobs
    privateDir(callsDir)
    this.#insert = db.prepare(`INSERT INTO calls (id, ts, provider, model, session_id, stream, status, error, input_tokens,
      output_tokens, cache_read_tokens, reasoning_tokens, usage_estimated, cost_usd, credits, ttft_ms, total_ms, file,
      byte_offset, byte_length) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  }

  /** Append the JSONL line and insert the stats row. Synchronous so a record is never half-written. */
  write(record: CallRecord): void {
    const file = `${new Date(record.ts).toISOString().slice(0, 10)}.jsonl`
    const path = join(this.#dir, file)
    const line = Buffer.from(JSON.stringify(encodeCall(record, this.#blobs)) + '\n')
    let offset = 0
    try {
      offset = statSync(path).size
    } catch {}
    appendFileSync(path, line, { mode: 0o600 })
    const u = record.usage
    const error = record.error === undefined ? null : typeof record.error === 'string' ? record.error : JSON.stringify(record.error)
    this.#insert.run(
      record.id,
      record.ts,
      record.provider,
      record.model,
      record.sessionId ?? null,
      record.stream ? 1 : 0,
      record.status,
      error,
      u?.input ?? null,
      u?.output ?? null,
      u?.cacheRead ?? null,
      u?.reasoning ?? null,
      u?.estimated ? 1 : 0,
      record.costUsd ?? null,
      u?.credits ?? null,
      record.timing.ttftMs ?? null,
      record.timing.totalMs,
      file,
      offset,
      line.length,
    )
  }
}
