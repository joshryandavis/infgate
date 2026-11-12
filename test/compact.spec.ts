import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Blobs } from '../src/blobs.ts'
import { compact } from '../src/compact.ts'
import { paths, type Paths } from '../src/config.ts'
import { openDb } from '../src/db.ts'
import { decodeCall } from '../src/record.ts'

let home: string
let p: Paths
let db: DatabaseSync
let blobs: Blobs

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'infgate-compact-'))
  p = paths({ INFGATE_HOME: home })
  db = openDb(p.db)
  blobs = new Blobs(p.blobs, db)
  mkdirSync(p.calls, { recursive: true })
})

afterEach(() => {
  db.close()
  rmSync(home, { recursive: true, force: true })
})

const request = {
  model: 'm',
  messages: Array.from({ length: 20 }, (_, i) => ({ role: 'user', content: `turn ${i} `.repeat(50) })),
}

/** Write a record in the old format: the whole conversation inline. */
function seed(id: string): { file: string; path: string } {
  const ts = Date.now()
  const file = `${new Date(ts).toISOString().slice(0, 10)}.jsonl`
  const path = join(p.calls, file)
  const line = JSON.stringify({ id, ts, provider: 'p', model: 'm', stream: false, client: { headers: {} }, request, status: 200, timing: { totalMs: 1 } }) + '\n'
  writeFileSync(path, line)
  db.prepare(`INSERT INTO calls (id, ts, provider, model, stream, status, total_ms, file, byte_offset, byte_length)
    VALUES (?, ?, 'p', 'm', 0, 200, 1, ?, 0, ?)`).run(id, ts, file, Buffer.byteLength(line))
  return { file, path }
}

async function read(id: string): Promise<unknown> {
  const row = db.prepare('SELECT file, byte_offset, byte_length FROM calls WHERE id = ?').get(id) as {
    file: string
    byte_offset: number
    byte_length: number
  }
  const handle = await open(join(p.calls, row.file))
  try {
    const buffer = Buffer.alloc(row.byte_length)
    await handle.read(buffer, 0, row.byte_length, row.byte_offset)
    return decodeCall(JSON.parse(buffer.toString('utf8')), blobs)
  } finally {
    await handle.close()
  }
}

it('rewrites old records to ids and keeps them readable', async () => {
  const { path } = seed('a')
  const before = statSync(path).size

  const [day] = (await compact(p, db, blobs))!
  expect(day?.records).toBe(1)
  expect(day?.before).toBe(before)
  expect(day?.after).toBeLessThan(before / 10)
  expect(statSync(path).size).toBe(day?.after)

  const record = (await read('a')) as Record<string, any>
  expect(record.request).toEqual(request)
})

it('leaves the file untouched when nothing needs rewriting', async () => {
  seed('a')
  const [first] = (await compact(p, db, blobs))!
  const [second] = (await compact(p, db, blobs))!
  expect(second?.before).toBe(first?.after)
  expect(second?.after).toBe(first?.after)
  expect(readFileSync(join(p.calls, `${first?.day}.jsonl`), 'utf8')).not.toContain('turn 3')
})
