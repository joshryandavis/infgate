import { readdirSync, statfsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Paths } from './config.ts'

const DAY_MS = 86_400_000
const HISTORY_DAYS = 14
/** Complete days averaged for the runway estimate; today is still filling. */
const RATE_DAYS = 7

export interface StorageReport {
  data: string
  totalBytes: number
  files: Array<{ name: string; bytes: number }>
  records: number
  blobs: { files: number; bytes: number }
  bytesPerCall: number | null
  days: Array<{ day: string; calls: number; bytes: number }>
  bytesPerDay: number | null
  volume: { freeBytes: number; totalBytes: number; daysLeft: number | null }
}

/** What infgate occupies: the call records, the blobs they point at, the database with its WAL, and the log. */
export function storageReport(p: Paths, db: DatabaseSync): StorageReport {
  const calls = callFiles(p.calls)
  const blobTotals = db.prepare('SELECT COUNT(*) AS files, COALESCE(SUM(bytes), 0) AS bytes FROM blobs').get() as {
    files: number
    bytes: number
  }
  const blobs: Array<{ name: string; bytes: number }> = blobTotals.bytes > 0 ? [{ name: 'blobs/', bytes: blobTotals.bytes }] : []
  const files = [...calls, ...blobs, ...stateFiles(p)].sort((a, b) => b.bytes - a.bytes)
  const totalBytes = files.reduce((total, file) => total + file.bytes, 0)
  const callBytes = calls.reduce((total, file) => total + file.bytes, 0)

  // The JSONL files are one per UTC day and every record's byte length is in the stats row,
  // so the per-day history is a query over the ts index, not a sampling job. A day's cost on
  // disk is its records plus the blobs first written that day.
  const since = Date.now() - HISTORY_DAYS * DAY_MS
  const callDays = db
    .prepare(`SELECT date(ts / 1000, 'unixepoch') AS day, COUNT(*) AS calls, SUM(byte_length) AS bytes
      FROM calls WHERE ts >= ? GROUP BY day`)
    .all(since) as unknown as Array<{ day: string; calls: number; bytes: number }>
  const blobDays = db
    .prepare(`SELECT date(created / 1000, 'unixepoch') AS day, SUM(bytes) AS bytes FROM blobs WHERE created >= ? GROUP BY day`)
    .all(since) as unknown as Array<{ day: string; bytes: number }>
  const byDay = new Map<string, { day: string; calls: number; bytes: number }>()
  for (const day of callDays) byDay.set(day.day, { ...day })
  for (const blob of blobDays) {
    const day = byDay.get(blob.day) ?? { day: blob.day, calls: 0, bytes: 0 }
    day.bytes += blob.bytes
    byDay.set(blob.day, day)
  }
  const days = [...byDay.values()].sort((a, b) => b.day.localeCompare(a.day)).slice(0, HISTORY_DAYS)
  const { records } = db.prepare('SELECT COUNT(*) AS records FROM calls').get() as { records: number }

  const today = new Date()
  const todayKey = today.toISOString().slice(0, 10)
  const complete = days.filter(day => day.day !== todayKey).slice(0, RATE_DAYS)
  const elapsed = (today.getTime() - Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())) / DAY_MS
  const todayBytes = days.find(day => day.day === todayKey)?.bytes ?? 0
  // No complete day yet: today's rate, once an hour has passed, still gives a runway.
  const bytesPerDay = complete.length
    ? complete.reduce((total, day) => total + day.bytes, 0) / complete.length
    : elapsed >= 1 / 24 ? todayBytes / elapsed : 0

  const fs = statfsSync(p.data)
  const freeBytes = fs.bavail * fs.bsize
  const totalVolume = fs.blocks * fs.bsize

  return {
    data: p.data,
    totalBytes,
    files,
    records,
    blobs: blobTotals,
    bytesPerCall: records ? (callBytes + blobTotals.bytes) / records : null,
    days,
    bytesPerDay: bytesPerDay || null,
    volume: {
      freeBytes,
      totalBytes: totalVolume,
      daysLeft: bytesPerDay ? freeBytes / bytesPerDay : null,
    },
  }
}

function callFiles(dir: string): Array<{ name: string; bytes: number }> {
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {}
  return names.filter(name => name.endsWith('.jsonl')).map(name => ({ name: `calls/${name}`, bytes: sizeOf(join(dir, name)) }))
}

function stateFiles(p: Paths): Array<{ name: string; bytes: number }> {
  const candidates: Array<[string, string]> = [
    ['infgate.db', p.db],
    ['infgate.db-wal', `${p.db}-wal`],
    ['infgate.db-shm', `${p.db}-shm`],
    ['infgate.log', join(p.logs, 'infgate.log')],
  ]
  return candidates.map(([name, path]) => ({ name, bytes: sizeOf(path) })).filter(file => file.bytes > 0)
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}
