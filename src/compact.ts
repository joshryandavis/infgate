import { once } from 'node:events'
import { createReadStream, createWriteStream, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { finished } from 'node:stream/promises'
import type { DatabaseSync } from 'node:sqlite'
import type { Blobs } from './blobs.ts'
import type { Paths } from './config.ts'
import { encodeCall, type CallRecord } from './record.ts'

export interface CompactedDay {
  day: string
  records: number
  before: number
  after: number
}

/**
 * Rewrite every stored day through the encoder, so records written before the blob store
 * stop carrying the whole conversation. Safe to repeat: an encoded record re-encodes to
 * the same bytes. The gateway must not be appending while this runs, because offsets move.
 */
export async function compact(p: Paths, db: DatabaseSync, blobs: Blobs): Promise<CompactedDay[]> {
  const update = db.prepare('UPDATE calls SET byte_offset = ?, byte_length = ? WHERE id = ?')
  const days: CompactedDay[] = []
  for (const day of dayFiles(p.calls)) {
    const path = join(p.calls, `${day}.jsonl`)
    const before = statSync(path).size
    const tmp = `${path}.tmp`
    const positions: Array<[id: string, offset: number, length: number]> = []
    const out = createWriteStream(tmp)
    let offset = 0
    try {
      const reader = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
      for await (const line of reader) {
        if (!line) continue
        const record = JSON.parse(line) as CallRecord
        const encoded = Buffer.from(JSON.stringify(encodeCall(record, blobs)) + '\n')
        positions.push([record.id, offset, encoded.length])
        offset += encoded.length
        if (!out.write(encoded)) await once(out, 'drain')
      }
      out.end()
      await finished(out)
    } catch (error) {
      out.destroy()
      rmSync(tmp, { force: true })
      throw new Error(`${day}: ${error instanceof Error ? error.message : String(error)}`)
    }
    // The day is only replaced once it is fully written, so a failure leaves the original intact.
    renameSync(tmp, path)
    db.exec('BEGIN')
    try {
      for (const [id, byteOffset, byteLength] of positions) update.run(byteOffset, byteLength, id)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    days.push({ day, records: positions.length, before, after: offset })
  }
  return days
}

function dayFiles(dir: string): string[] {
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {}
  return names.filter(name => name.endsWith('.jsonl')).sort().map(name => name.slice(0, -'.jsonl'.length))
}
