import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { paths, type Paths } from '../src/config.ts'
import { openDb } from '../src/db.ts'
import { Recorder } from '../src/record.ts'
import { storageReport } from '../src/storage.ts'
import { Blobs } from '../src/blobs.ts'

let home: string
let p: Paths
let db: DatabaseSync
let recorder: Recorder

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'infgate-storage-'))
  p = paths({ INFGATE_HOME: home })
  db = openDb(p.db)
  recorder = new Recorder(db, p.calls, new Blobs(p.blobs, db))
})

afterEach(() => {
  db.close()
  rmSync(home, { recursive: true, force: true })
})

function write(id: string, ts: number): void {
  recorder.write({ id, ts, provider: 'p', model: 'm', stream: false, client: { headers: {} }, request: {}, status: 200, timing: { totalMs: 1 } })
}

it('adds up the files, the per-day bytes and the size of a call', () => {
  const now = Date.now()
  const yesterday = now - 86_400_000
  const dayKey = (ts: number) => new Date(ts).toISOString().slice(0, 10)

  write('a', yesterday)
  write('b', now)
  write('c', now)

  const report = storageReport(p, db)
  const calls = report.files.filter(file => file.name.startsWith('calls/'))

  expect(report.days.map(day => day.day)).toEqual([dayKey(now), dayKey(yesterday)])
  expect(report.days.map(day => day.calls)).toEqual([2, 1])
  expect(calls.map(file => file.name).sort()).toEqual([`calls/${dayKey(yesterday)}.jsonl`, `calls/${dayKey(now)}.jsonl`])
  expect(report.days[1]?.bytes).toBe(statSync(join(p.calls, `${dayKey(yesterday)}.jsonl`)).size)
  expect(report.totalBytes).toBe(report.files.reduce((total, file) => total + file.bytes, 0))
  expect(report.files.map(file => file.name)).toContain('infgate.db')

  expect(report.records).toBe(3)
  expect(report.bytesPerCall).toBe(report.days.reduce((total, day) => total + day.bytes, 0) / 3)
  expect(report.bytesPerDay).toBe(report.days[1]?.bytes)
  expect(report.volume.totalBytes).toBeGreaterThan(0)
  expect(report.volume.freeBytes).toBeGreaterThan(0)
  expect(report.volume.daysLeft).toBeGreaterThan(0)
})

it('counts the blobs a repeated conversation costs on disk', () => {
  const now = Date.now()
  const request = { messages: [{ role: 'user', content: 'x'.repeat(5000) }] }
  for (const id of ['a', 'b']) {
    recorder.write({ id, ts: now, provider: 'p', model: 'm', stream: false, client: { headers: {} }, request, status: 200, timing: { totalMs: 1 } })
  }

  const report = storageReport(p, db)
  const { bytes: recordBytes } = db.prepare('SELECT SUM(byte_length) AS bytes FROM calls').get() as { bytes: number }

  expect(report.blobs.files).toBe(1)
  expect(report.files.map(file => file.name)).toContain('blobs/')
  expect(report.bytesPerCall).toBe((recordBytes + report.blobs.bytes) / 2)
  expect(report.days[0]?.bytes).toBe(recordBytes + report.blobs.bytes)
})

it('still reports the files when nothing has been recorded', () => {
  const report = storageReport(p, db)
  expect(report.records).toBe(0)
  expect(report.bytesPerCall).toBeNull()
  expect(report.days).toEqual([])
  expect(report.volume.daysLeft).toBeNull()
  expect(report.totalBytes).toBeGreaterThan(0)
})
