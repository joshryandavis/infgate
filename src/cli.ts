#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { Blobs } from './blobs.ts'
import { compact as compactDays } from './compact.ts'
import { loadConfig, paths } from './config.ts'
import { openDb } from './db.ts'
import * as launchd from './launchd.ts'

const USAGE = `infgate — local LLM gateway

Usage: infgate <command> [options]

  serve                         run the gateway in the foreground
  install | uninstall           register / remove the launchd agent
  start | stop | restart        control the launchd agent
  status                        launchd state and gateway health
  log                           follow the service log
  tail [--json]                 follow today's calls
  models [provider] [--refresh] list models (a provider shows its full catalogue)
  stats [--since 24h]           usage per provider/model (s, m, h, d, w)
  accounts [--refresh]          balances and subscription quotas
  compact                       rewrite stored calls to deduplicate them (stop the service first)
  config path | edit            show or edit the config file
`

type Json = Record<string, any>

function baseUrl(p = paths()): string {
  const { host, port } = loadConfig(p)
  return `http://${host}:${port}`
}

async function api(path: string, init?: RequestInit): Promise<Json> {
  const res = await fetch(baseUrl() + path, init).catch((err: Error) => {
    throw new Error(`gateway not reachable at ${baseUrl()} (${err.cause instanceof Error ? err.cause.message : err.message})`)
  })
  const body = (await res.json().catch(() => ({}))) as Json
  if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${path}: HTTP ${res.status} ${JSON.stringify(body.error ?? body)}`)
  return body
}

const post = (path: string) => api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })

/** Print rows as a padded table; columns whose header starts with '>' are right-aligned. */
function table(headers: string[], rows: (string | number)[][]): void {
  const cells = rows.map((r) => r.map(String))
  const names = headers.map((h) => h.replace(/^>/, ''))
  const widths = names.map((h, i) => Math.max(h.length, ...cells.map((r) => r[i]?.length ?? 0)))
  const line = (r: string[]) =>
    r.map((c, i) => (headers[i]?.startsWith('>') ? c.padStart(widths[i]!) : c.padEnd(widths[i]!))).join('  ').trimEnd()
  console.log(line(names))
  for (const r of cells) console.log(line(r))
}

const num = (n: number | null | undefined) =>
  n == null ? '-' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n)
const usd = (n: number | null | undefined) => (n == null ? '-' : `$${n.toFixed(n < 1 ? 4 : 2)}`)
const ms = (n: number | null | undefined) => (n == null ? '-' : n >= 10_000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`)
const bytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${(n / 1e3).toFixed(0)} kB` : `${n} B`)

function sinceMs(value: string): number {
  const match = /^(\d+)([smhdw])$/.exec(value)
  if (!match) throw new Error(`invalid --since "${value}" (use e.g. 30m, 24h, 7d)`)
  const unit = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[match[2] as 's']
  return Date.now() - Number(match[1]) * unit
}

async function serve(): Promise<void> {
  const { startServer } = await import('./server.ts')
  const server = await startServer()
  console.log(`infgate listening on ${server.url}`)
  const shutdown = () => {
    server.close().then(
      () => process.exit(0),
      (err: unknown) => {
        console.error(err)
        process.exit(1)
      },
    )
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

async function status(): Promise<number> {
  const s = launchd.status()
  console.log(`launchd  ${!s.loaded ? 'not loaded' : s.running ? `running (pid ${s.pid ?? '?'})` : 'loaded, not running'}`)
  try {
    const h = await api('/health')
    console.log(`gateway  ok  ${baseUrl()}  v${h.version}  up ${ms(h.uptimeMs)}`)
    console.log(`providers ${(h.providers as string[]).join(', ') || '(none)'}`)
    return 0
  } catch (err) {
    console.log(`gateway  down  ${(err as Error).message}`)
    return 1
  }
}

function follow(file: string, onLine: (line: string) => void): Promise<number> {
  const child = spawn('tail', ['-n', '100', '-F', file], { stdio: ['ignore', 'pipe', 'inherit'] })
  createInterface({ input: child.stdout }).on('line', onLine)
  return new Promise((resolve) => child.on('close', (code) => resolve(code ?? 0)))
}

function tail(json: boolean): Promise<number> {
  const file = join(paths().calls, `${new Date().toISOString().slice(0, 10)}.jsonl`)
  return follow(file, (line) => {
    if (json) return console.log(line)
    try {
      const r = JSON.parse(line) as Json
      const time = new Date(r.ts).toLocaleTimeString('en-GB', { hour12: false })
      const tokens = r.usage ? `${num(r.usage.input)}→${num(r.usage.output)}${r.usage.estimated ? '~' : ''}` : '-'
      console.log([time, `${r.provider}/${r.model}`, r.status, tokens, usd(r.costUsd), ms(r.timing?.totalMs)].join('  '))
    } catch {
      console.log(line)
    }
  })
}

async function models(provider: string | undefined, refresh: boolean): Promise<void> {
  if (refresh) {
    const { results } = await post(`/api/catalog/refresh${provider ? `?provider=${encodeURIComponent(provider)}` : ''}`)
    const show = (v: unknown) => (Array.isArray(v) ? (v.length ? v.join(', ') : '0') : String(v ?? 0))
    for (const r of results as Json[]) {
      console.log(r.error ? `${r.provider}: error ${r.error}` : `${r.provider}: +${show(r.added)}  -${show(r.removed)}  ~${show(r.changed)}`)
    }
    console.log()
  }
  if (provider) {
    const { models } = await api(`/api/catalog?provider=${encodeURIComponent(provider)}`)
    table(
      ['id', '>context', '>max out', 'input', 'supported', '>$/M in', '>$/M out'],
      (models as Json[]).map((m) => [
        m.id,
        num(m.contextWindow),
        num(m.maxOutput),
        (m.input ?? []).join(','),
        m.disabled ? 'disabled' : m.supported ? 'yes' : `no (${m.protocol})`,
        m.pricing?.input ?? '-',
        m.pricing?.output ?? '-',
      ]),
    )
    return
  }
  const { data } = await api('/v1/models')
  table(
    ['id', '>context', '>max out', 'input', 'reasoning'],
    (data as Json[]).map((m) => [m.id, num(m.context_length), num(m.max_output_tokens), (m.input_modalities ?? []).join(','), (m.reasoning_efforts ?? []).join(',') || '-']),
  )
}

async function compact(): Promise<number> {
  const p = paths()
  // Offsets are rewritten, so the gateway must not be appending while this runs.
  const running = await fetch(`${baseUrl(p)}/health`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false)
  if (running) throw new Error('the gateway is running; run `infgate stop` first')
  const db = openDb(p.db)
  try {
    const days = await compactDays(p, db, new Blobs(p.blobs, db))
    if (!days.length) return console.log('no call files to compact'), 0
    for (const d of days) console.log(`${d.day}  ${bytes(d.before)} → ${bytes(d.after)}  ${d.records} records`)
    const before = days.reduce((total, d) => total + d.before, 0)
    const after = days.reduce((total, d) => total + d.after, 0)
    console.log(`total  ${bytes(before)} → ${bytes(after)}`)
    return 0
  } finally {
    db.close()
  }
}

async function stats(since: string): Promise<void> {
  const s = await api(`/api/stats?since=${sinceMs(since)}`)
  const rows = (s.rows as Json[]).map((r) => [
    `${r.provider}/${r.model}`,
    r.calls,
    r.errors,
    num(r.input_tokens),
    num(r.output_tokens),
    num(r.cache_read_tokens),
    num(r.credits),
    usd(r.cost_usd),
    ms(r.p50_ms),
    ms(r.p95_ms),
    ms(r.p50_ttft_ms),
  ])
  const t = s.totals as Json
  rows.push(['total', t.calls, t.errors, num(t.input_tokens), num(t.output_tokens), '', '', usd(t.cost_usd), '', '', ''])
  table(['model', '>calls', '>errors', '>in', '>out', '>cached', '>credits', '>cost', '>p50', '>p95', '>ttft'], rows)
}

async function accounts(refresh: boolean): Promise<void> {
  if (refresh) await post('/api/accounts/refresh')
  const { providers } = await api('/api/providers')
  const until = (iso?: string) => {
    if (!iso) return ''
    const h = (Date.parse(iso) - Date.now()) / 36e5
    return h <= 0 ? 'resetting' : h < 48 ? `resets in ${h.toFixed(1)}h` : `resets in ${(h / 24).toFixed(1)}d`
  }
  for (const p of providers as Json[]) {
    const a = p.account as Json | null
    const kind = !a ? '' : a.billing === 'subscription' ? (a.plan ?? 'subscription') : 'pay as you go'
    console.log(`${p.id}  ${kind}${p.accountError ? `  (error: ${p.accountError})` : ''}`)
    for (const b of a?.balances ?? []) console.log(`  ${b.label.padEnd(18)} ${b.currency === 'USD' ? usd(b.amount) : `${b.amount} ${b.currency}`}`)
    for (const w of a?.windows ?? []) {
      const figures = w.limit != null ? ` ${w.unit === 'USD' ? `${usd(w.used)}/${usd(w.limit)}` : `${num(Math.round(w.used))}/${num(w.limit)}`}` : ''
      console.log(`  ${w.label.padEnd(18)} ${String(Math.round(w.usedPercent)).padStart(3)}%${figures}  ${w.exhausted ? 'LIMIT REACHED  ' : ''}${until(w.resetsAt)}`)
    }
    if (a?.overage) console.log(`  ${'overage'.padEnd(18)} ${a.overage.enabled === undefined ? 'unknown' : a.overage.enabled ? 'on' : 'off'}${a.overage.used ? ` ${usd(a.overage.used)} used` : ''}`)
  }
}

function config(sub: string | undefined): number {
  const file = paths().config
  if (sub === 'path') return console.log(file), 0
  if (sub !== 'edit') return console.error('usage: infgate config path | edit'), 2
  if (!existsSync(file)) loadConfig()
  return spawnSync(process.env.EDITOR || 'vi', [file], { stdio: 'inherit' }).status ?? 1
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { json: { type: 'boolean' }, refresh: { type: 'boolean' }, since: { type: 'string', default: '24h' }, help: { type: 'boolean', short: 'h' } },
  })
  const [command, arg] = values.help ? ['help'] : positionals
  switch (command) {
    case 'serve':
      return serve().then(() => 0) // the open server keeps the process alive
    case 'install':
      return console.log(`installed ${launchd.install()}`), 0
    case 'uninstall':
      return launchd.uninstall(), console.log('uninstalled'), 0
    case 'start':
      return launchd.start(), 0
    case 'stop':
      return launchd.stop(), 0
    case 'restart':
      return launchd.restart(), 0
    case 'status':
      return status()
    case 'log': {
      const file = launchd.logPath()
      mkdirSync(paths().logs, { recursive: true })
      if (!existsSync(file)) writeFileSync(file, '')
      return follow(file, (line) => console.log(line))
    }
    case 'tail':
      return tail(values.json ?? false)
    case 'models':
      return models(arg, values.refresh ?? false).then(() => 0)
    case 'stats':
      return stats(values.since).then(() => 0)
    case 'accounts':
      return accounts(values.refresh ?? false).then(() => 0)
    case 'config':
      return config(arg)
    case 'compact':
      return compact()
    case undefined:
    case 'help':
      return process.stdout.write(USAGE), 0
    default:
      return process.stderr.write(`unknown command "${command}"\n\n${USAGE}`), 2
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code
  },
  (err: unknown) => {
    console.error(`infgate: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  },
)
