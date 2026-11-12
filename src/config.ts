import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import type { ProviderConfig } from './providers/types.ts'

export interface Paths {
  config: string
  data: string
  db: string
  calls: string
  blobs: string
  logs: string
}

/** INFGATE_HOME relocates everything under one directory (tests, experiments). */
export function paths(env = process.env): Paths {
  const home = env.INFGATE_HOME
  const config = home ? join(home, 'config.toml') : join(homedir(), '.config', 'infgate', 'config.toml')
  const data = home ? join(home, 'data') : join(homedir(), '.local', 'share', 'infgate')
  const logs = home ? join(home, 'logs') : join(homedir(), 'Library', 'Logs', 'infgate')
  return { config, data, db: join(data, 'infgate.db'), calls: join(data, 'calls'), blobs: join(data, 'blobs'), logs }
}

/** Create a directory only its owner can enter. Call records and blobs hold full prompts. */
export function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
}

export interface Config {
  host: string
  port: number
  catalog: { refreshIntervalMs: number }
  providers: Record<string, ProviderConfig>
}

const TEMPLATE = `# infgate configuration. Keep this file private (mode 600).
port = 8484

[catalog]
refreshInterval = "1h"

# [providers.deepseek]
# apiKey = ""

# [providers.opencode-go]
# apiKey = ""

# [providers.openrouter]
# apiKey = ""
`

/** Parse a duration like "90s", "15m", "1h" into milliseconds. */
export function parseDuration(value: string): number {
  const match = /^(\d+)(ms|s|m|h)$/.exec(value.trim())
  if (!match) throw new Error(`invalid duration "${value}" (use e.g. 30s, 15m, 1h)`)
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[match[2] as 'ms' | 's' | 'm' | 'h']
  return Number(match[1]) * unit
}

export function parseConfig(text: string): Config {
  const raw = parse(text) as Record<string, unknown>
  const port = raw.port ?? 8484
  if (typeof port !== 'number' || !Number.isInteger(port)) throw new Error('config: port must be an integer')
  const host = raw.host ?? '127.0.0.1'
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error('config: host must be 127.0.0.1 or localhost; the gateway has no authentication, so it will not listen elsewhere')
  }
  const catalog = (raw.catalog ?? {}) as Record<string, unknown>
  const interval = catalog.refreshInterval ?? '1h'
  if (typeof interval !== 'string') throw new Error('config: catalog.refreshInterval must be a string')
  const providers: Record<string, ProviderConfig> = {}
  for (const [id, value] of Object.entries((raw.providers ?? {}) as Record<string, unknown>)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`config: provider id "${id}" must be lowercase [a-z0-9-]`)
    if (typeof value !== 'object' || value === null) throw new Error(`config: providers.${id} must be a table`)
    const entry = value as Record<string, unknown>
    providers[id] = { ...entry, type: typeof entry.type === 'string' ? entry.type : id }
  }
  return { host, port, catalog: { refreshIntervalMs: parseDuration(interval) }, providers }
}

/** Load the config, creating a commented template (mode 600) on first run. */
export function loadConfig(p = paths()): Config {
  if (!existsSync(p.config)) {
    privateDir(join(p.config, '..'))
    writeFileSync(p.config, TEMPLATE, { mode: 0o600 })
  }
  if ((statSync(p.config).mode & 0o077) !== 0) chmodSync(p.config, 0o600)
  return parseConfig(readFileSync(p.config, 'utf8'))
}
