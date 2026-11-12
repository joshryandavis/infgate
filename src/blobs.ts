import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { privateDir } from './config.ts'

/** Ids reach a reader through a stored record, which a client can put a path in; only ours resolve. */
const BLOB_ID = /^[0-9a-f]{16}$/

/**
 * Content-addressed store for the parts of a call that repeat: every message and
 * tool definition in a conversation is written once, and records hold its id.
 */
export class Blobs {
  readonly #dir: string
  readonly #known = new Set<string>()
  readonly #insert: StatementSync

  constructor(dir: string, db: DatabaseSync) {
    this.#dir = dir
    this.#insert = db.prepare('INSERT OR IGNORE INTO blobs (id, bytes, created) VALUES (?, ?, ?)')
    privateDir(dir)
  }

  /** The id of a value, writing it only when it is new. */
  put(value: unknown): string {
    const json = JSON.stringify(value)
    if (json === undefined) throw new Error('blob value is not JSON')
    const id = createHash('sha256').update(json).digest('hex').slice(0, 16)
    if (this.#known.has(id)) return id
    const path = this.#path(id)
    if (!existsSync(path)) {
      // Rename so a crash never leaves a partial blob behind for a later call to find.
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(`${path}.tmp`, json, { mode: 0o600 })
      renameSync(`${path}.tmp`, path)
      this.#insert.run(id, Buffer.byteLength(json), Date.now())
    }
    this.#known.add(id)
    // Bound the hot cache. Dropping it only costs an existsSync per lookup, never a lost blob.
    if (this.#known.size > 100_000) this.#known.clear()
    return id
  }

  /** The value behind an id, or undefined when the id is not one of ours. */
  get(id: string): unknown {
    if (!BLOB_ID.test(id)) return undefined
    return JSON.parse(readFileSync(this.#path(id), 'utf8'))
  }

  #path(id: string): string {
    return join(this.#dir, id.slice(0, 2), id)
  }
}
