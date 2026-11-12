import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Blobs } from '../src/blobs.ts'
import { paths, type Paths } from '../src/config.ts'
import { openDb } from '../src/db.ts'
import { Recorder, decodeCall, encodeCall, type CallRecord } from '../src/record.ts'

let home: string
let p: Paths
let db: DatabaseSync
let blobs: Blobs
let recorder: Recorder

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'infgate-record-'))
  p = paths({ INFGATE_HOME: home })
  db = openDb(p.db)
  blobs = new Blobs(p.blobs, db)
  recorder = new Recorder(db, p.calls, blobs)
})

afterEach(() => {
  db.close()
  rmSync(home, { recursive: true, force: true })
})

const user = { role: 'user', content: 'hello there' }
const tools = [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }]

function call(id: string, request: unknown, extra: Partial<CallRecord> = {}): CallRecord {
  return { id, ts: Date.now(), provider: 'p', model: 'm', stream: true, client: { headers: {} }, request, status: 200, timing: { totalMs: 1 }, ...extra }
}

function stored(): Array<Record<string, any>> {
  const file = readdirSync(p.calls).find(name => name.endsWith('.jsonl'))!
  return readFileSync(join(p.calls, file), 'utf8').trim().split('\n').map(line => JSON.parse(line))
}

/** Blobs on disk, counted the way a caller would see them. */
function blobCount(): number {
  return readdirSync(p.blobs).reduce((total, shard) => total + readdirSync(join(p.blobs, shard)).length, 0)
}

it('writes a repeated message once and keeps ids in the log', () => {
  recorder.write(call('a', { model: 'm', messages: [user] }))
  recorder.write(call('b', { model: 'm', messages: [user, { role: 'assistant', content: 'hi' }] }))

  const [first, second] = stored()
  expect(second?.request.messages[0]).toBe(first?.request.messages[0])
  expect(JSON.stringify(second)).not.toContain('hello there')
  expect(blobCount()).toBe(2)
})

it('shares blobs between the request and the upstream body, then resolves both', () => {
  const original = call(
    'a',
    { model: 'm', messages: [user], tools },
    { upstream: { url: 'https://example.test/chat', body: { model: 'm', messages: [user] } } },
  )
  recorder.write(original)

  const [line] = stored()
  expect(line?.upstream.body.messages[0]).toBe(line?.request.messages[0])
  expect(decodeCall(line, blobs)).toEqual(original)
})

it('stores the tool list once, however many calls send it', () => {
  recorder.write(call('a', { model: 'm', messages: [user], tools }))
  recorder.write(call('b', { model: 'm', messages: [user], tools }))

  const [first, second] = stored()
  expect(typeof first?.request.tools).toBe('string')
  expect(second?.request.tools).toBe(first?.request.tools)
  expect(blobCount()).toBe(2)
})

it('encodes an already encoded record to the same thing', () => {
  const original = call('a', { model: 'm', messages: [user], tools })
  const once = encodeCall(original, blobs)
  const twice = encodeCall(once, blobs)

  expect(twice).toEqual(once)
  expect(blobCount()).toBe(2)
})

it('leaves a path a client put where a blob id belongs as it was sent', () => {
  writeFileSync(join(home, 'secret.json'), JSON.stringify({ token: 'x' }))
  const original = call('a', { model: 'm', messages: ['../../secret.json'] })

  recorder.write(original)
  const [line] = stored()

  expect(decodeCall(line, blobs)).toEqual(original)
})

it('leaves a record written before the blob store alone when reading it', () => {
  const original = call('a', { model: 'm', messages: [user] })
  expect(decodeCall(original, blobs)).toEqual(original)
})
